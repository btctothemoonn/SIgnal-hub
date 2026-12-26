import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateWatchdog, watchdogUrgency } from './ops-watchdog.ts';

const minute = 60000;
const item = (id, status = 'error', meta, extra = {}) => ({ id, status, label: id, detail: '原因', meta, updatedAt: null, stale: false, ...extra });
const ok = (id, meta) => item(id, 'ok', meta);

/** Runs one sample a minute; `at(time)` returns the items. State goes through JSON like the real file. */
function run(at, { from = 1, to, state = null, deploying = () => false, down = () => false } = {}) {
  const sent = [];
  for (let time = from; time <= to; time += 1) {
    if (down(time)) continue;
    const result = evaluateWatchdog({ state, nowMs: time * minute, items: at(time), deploying: deploying(time) });
    state = JSON.parse(JSON.stringify(result.state));
    sent.push(...result.alerts.map(x => `alert ${x.id}@${time}`), ...result.recovered.map(x => `ok ${x.id}@${time}`));
  }
  return { sent, state };
}

test('ordinary errors wait ten minutes, warnings thirty, and short ones leave no trace', () => {
  assert.deepEqual(run(() => [item('disk'), item('news', 'warning')], { to: 40 }).sent, ['alert disk@11', 'alert news@31']);
  assert.deepEqual(run(t => [t <= 9 ? item('disk') : ok('disk')], { to: 60 }).sent, [], 'no recovery without an alert');
  // The first run follows the same rules instead of reporting everything at once.
  assert.deepEqual(run(() => [item('disk')], { to: 1 }).sent, []);
});

test('a reported problem recovers once, after ten steady minutes', () => {
  assert.deepEqual(run(t => [t < 20 ? item('disk') : ok('disk')], { to: 60 }).sent, ['alert disk@11', 'ok disk@30']);
});

test('flapping is one incident', () => {
  // Down 20 minutes, then up 5 / down 5 for two hours, then healthy.
  const sent = run(t => [t < 20 || (t < 140 && t % 10 < 5) ? item('disk') : ok('disk')], { to: 200 }).sent;
  assert.deepEqual(sent, ['alert disk@11', 'ok disk@145']);
  // Production 12-10: the holding monitor failed 3 minutes every half hour.
  assert.deepEqual(run(t => [t % 30 < 3 ? item('holding') : ok('holding')], { to: 600 }).sent, []);
});

test('an ordinary problem that comes back stays silent for six hours, recovery included', () => {
  const down = t => t < 20 || (t >= 60 && t < 90) || t >= 300;
  const sent = run(t => [down(t) ? item('disk') : ok('disk')], { to: 380 }).sent;
  assert.deepEqual(sent, ['alert disk@11', 'ok disk@30', 'alert disk@371']);
});

test('an ongoing ordinary problem is repeated once a day', () => {
  assert.deepEqual(run(() => [item('disk')], { to: 11 + 1440 }).sent, ['alert disk@11', 'alert disk@1451']);
});

test('a reported warning that becomes a lasting error is reported again', () => {
  const sent = run(t => [item('disk', t < 40 ? 'warning' : 'error')], { to: 120 }).sent;
  assert.deepEqual(sent, ['alert disk@31', 'alert disk@50']);
});

test('switching between warning and error does not restart the timer', () => {
  assert.deepEqual(run(t => [item('disk', t % 2 ? 'warning' : 'error')], { to: 31 }).sent, ['alert disk@31']);
});

test('a check refreshed every N minutes is confirmed by its next refresh', () => {
  const summary = status => item('summary-signals', status, { refreshIntervalMs: 35 * minute });
  assert.deepEqual(run(t => [summary(t <= 35 ? 'error' : 'ok')], { to: 100 }).sent, [], 'one failed refresh');
  assert.deepEqual(run(() => [summary('error')], { to: 100 }).sent, ['alert summary-signals@46'], 'the next one failed too');
});

test('urgent problems need two samples', () => {
  const urgent = [
    item('service-signal-hub-web', 'error', { service: 'signal-hub-web' }),
    item('x-owned-reader', 'error', { stopReason: 'login_or_access_challenge', refreshIntervalMs: 30 * minute }),
    item('x-mutual-backup', 'error', { bothStopped: true }),
    item('x-reader-la', 'error', { pauseReason: 'http_403' }),
    item('ops-release', 'error', { failedCommit: 'a' }),
    item('ops-deploy-duration', 'error', { deploying: true }),
    item('web-push', 'warning', undefined, { stale: true }),
  ];
  const { sent } = run(() => urgent, { to: 30 });
  assert.deepEqual(sent.sort(), urgent.map(x => `alert ${x.id}@2`).sort());
  const { alerts } = evaluateWatchdog({ state: run(() => urgent, { to: 1 }).state, nowMs: 2 * minute, items: urgent, deploying: false });
  assert.match(alerts.find(x => x.id === 'x-owned-reader').detail, /403/);
});

test('everything else is ordinary', () => {
  for (const id of ['telegram', 'x', 'summary-signals', 'tiger-holdings', 'market-squeeze', 'holding-monitor', 'eqn-news', 'apewire-news', 'ops-disk']) {
    assert.equal(watchdogUrgency(item(id)).urgent, false, id);
  }
  assert.equal(watchdogUrgency(item('x-owned-reader', 'error', { failedCount: 1 })).urgent, false, 'one author failing');
  assert.equal(watchdogUrgency(item('x-owned-reader')).urgent, true, 'unreadable state');
});

test('an ordinary incident that turns urgent is reported at once, and its end too', () => {
  const x = stop => item('x-owned-reader', 'error', { failedCount: 1, ...(stop ? { stopReason: 'http_403' } : {}) });
  const { sent, state } = run(t => [x(t >= 60 && t < 100)], { to: 130 });
  assert.deepEqual(sent, ['alert x-owned-reader@11', 'alert x-owned-reader@61', 'ok x-owned-reader@110']);
  // The end of the first stop was announced, so a second stop is news again.
  assert.deepEqual(run(() => [x(true)], { from: 131, to: 135, state }).sent, ['alert x-owned-reader@132']);
});

test('a lasting urgent problem is repeated every six hours', () => {
  const web = () => [item('service-web', 'error', { service: 'web' })];
  assert.deepEqual(run(web, { to: 730 }).sent, ['alert service-web@2', 'alert service-web@362', 'alert service-web@722']);
});

test('a service that keeps crashing is not reported on every crash', () => {
  // Down 3 minutes, up 12, over and over.
  const { sent } = run(t => [t % 15 < 3 ? item('service-web', 'error', { service: 'web' }) : ok('service-web')], { from: 15, to: 134 });
  assert.deepEqual(sent.filter(x => x.startsWith('alert')), ['alert service-web@16', 'alert service-web@76']);
  // Back within the hour and staying down: reported after ten minutes.
  assert.deepEqual(run(t => [t < 5 || t >= 30 ? item('service-web', 'error', { service: 'web' }) : ok('service-web')], { to: 50 }).sent,
    ['alert service-web@2', 'ok service-web@15', 'alert service-web@40']);
});

test('one failed commit is reported once, however often it is retried', () => {
  const release = commit => commit ? item('ops-release', 'error', { failedCommit: commit }) : ok('ops-release');
  const deploying = t => t >= 30 && t < 50;
  const at = t => [deploying(t) ? item('ops-release', 'unknown', { deploying: true })
    : t >= 2000 && t < 2020 ? release(null) : release(t < 3000 ? 'a' : 'b')];
  assert.deepEqual(run(at, { to: 4500, deploying }).sent,
    ['alert ops-release@2', 'ok ops-release@2010', 'alert ops-release@3001']);
});

test('suppresses service exits during deployment but keeps other errors and long deployments', () => {
  const at = t => [item('service-web', t < 40 ? 'error' : 'ok', { service: 'web' }), item('web-push', 'warning', undefined, { stale: true }),
    item('disk'), item('ops-deploy-duration', t >= 30 ? 'error' : 'ok')];
  assert.deepEqual(run(at, { to: 39, deploying: () => true }).sent, ['alert disk@11', 'alert ops-deploy-duration@31']);
});

test('restarts keep running timers and never report a false recovery', () => {
  // A short restart changes nothing.
  assert.deepEqual(run(() => [item('disk')], { to: 30, down: t => t >= 5 && t < 8 }).sent, ['alert disk@11']);
  // After a long stop the timer is kept, but one more sample confirms it.
  assert.deepEqual(run(() => [item('disk')], { to: 200, down: t => t >= 5 && t < 100 }).sent, ['alert disk@101']);
  // A reported problem that is still there after the restart is not announced again or cleared.
  assert.deepEqual(run(() => [item('disk')], { to: 200, down: t => t >= 20 && t < 100 }).sent, ['alert disk@11']);
  // Unknown readings neither clear nor confirm.
  assert.deepEqual(run(t => [item('disk', t >= 5 && t < 60 ? 'unknown' : 'error')], { to: 90 }).sent, ['alert disk@61']);
  // A check that recovered while the watchdog was stopped is confirmed for ten minutes first.
  assert.deepEqual(run(t => [t < 20 ? item('disk') : ok('disk')], { to: 200, down: t => t >= 15 && t < 100 }).sent, ['alert disk@11', 'ok disk@110']);
});

test('disabled checks close silently; an unreadable market database is one incident', () => {
  assert.deepEqual(run(t => t < 20 ? [item('eqn-news')] : [], { to: 60 }).sent, ['alert eqn-news@11']);
  const market = status => [item('market-volatility-ws', status), item('market-squeeze', 'ok')];
  const at = t => t >= 5 && t < 30 ? [item('market-alerts')] : market(t < 5 ? 'error' : 'ok');
  assert.deepEqual(run(at, { to: 60 }).sent, ['alert market-alerts@15', 'ok market-alerts@40']);
  // The hidden check keeps its timer.
  const hidden = t => t >= 5 && t < 8 ? [item('market-alerts')] : market('error');
  assert.deepEqual(run(hidden, { to: 12 }).sent, ['alert market-volatility-ws@11']);
});

test('state of the previous release is taken over without new alerts', () => {
  const old = (id, status, lastAlert) => ({ id, label: id, detail: '提交 a 发布失败', status, since: 0, rounds: 200, lastAlert, alertedStatus: lastAlert === null ? undefined : status });
  const state = { observations: [old('ops-release', 'error', 190 * minute), old('service-web', 'error', 190 * minute),
    old('x-owned-reader', 'warning', 190 * minute), old('x', 'warning', null)], recoveries: [{ id: 'disk', at: 1 }], pending: [] };
  const at = () => [item('ops-release', 'error', { failedCommit: 'a' }), item('service-web', 'error', { service: 'web' }),
    item('x-owned-reader', 'warning', { staleCount: 1 }), item('x', 'warning')];
  assert.deepEqual(run(at, { from: 201, to: 260, state }).sent, ['alert x@201']);
});

/** State as cd25f58 wrote it: no level, key or history. */
const legacy = (id, extra) => ({ at: undefined, observations: [{ id, label: id, detail: '', status: 'error', since: 100 * minute, rounds: 90,
  lastAlert: 102 * minute, alertedStatus: 'error', ...extra }], recoveries: [], pending: [] });

test('taking over old state never hides a new X stop', () => {
  const x = stop => item('x-owned-reader', 'error', { failedCount: 1, ...(stop ? { stopReason: 'login_or_access_challenge' } : {}) });
  assert.deepEqual(run(t => [x(t >= 210)], { from: 200, to: 300, state: legacy('x-owned-reader') }).sent, ['alert x-owned-reader@211']);
  // Already stopped when the new release starts: reported once more rather than hidden.
  assert.deepEqual(run(() => [x(true)], { from: 200, to: 300, state: legacy('x-owned-reader') }).sent, ['alert x-owned-reader@201']);
});

test('taking over old state never hides another failed commit or deployment', () => {
  const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
  const failed = commit => () => [item('ops-release', 'error', { failedCommit: commit })];
  const state = legacy('ops-release', { detail: `提交 ${a.slice(0, 12)} 发布失败或中断，当前版本 ${'c'.repeat(12)}` });
  assert.deepEqual(run(failed(a), { from: 200, to: 900, state }).sent, [], 'the commit that was reported');
  assert.deepEqual(run(failed(b), { from: 200, to: 900, state }).sent, ['alert ops-release@201']);
  const overrun = started => () => [item('ops-deploy-duration', 'error', undefined, { updatedAt: new Date(started * minute).toISOString() })];
  assert.deepEqual(run(overrun(70), { from: 200, to: 300, state: legacy('ops-deploy-duration') }).sent, []);
  assert.deepEqual(run(overrun(170), { from: 200, to: 300, state: legacy('ops-deploy-duration') }).sent, ['alert ops-deploy-duration@201']);
});

test('broken fields in the state are ignored', () => {
  const web = () => [item('service-web', 'error', { service: 'web' })];
  for (const broken of [{ observations: null }, { observations: 'x', history: {} }, { observations: [null, 1, {}, { id: 'service-web' }], history: [null, { id: 'service-web' }] },
    { observations: [{ id: 'service-web', status: 'error', since: 'x', lastAlert: 'x', rounds: null, level: 9 }], history: 'x', at: 'x' }]) {
    assert.deepEqual(run(web, { to: 5, state: broken }).sent, ['alert service-web@2'], JSON.stringify(broken));
  }
});

test('a clock set back does not hold alerts, reminders or recoveries', () => {
  const web = item('service-web', 'error', { service: 'web' });
  const later = 2000;
  // Closed incidents from the "future" no longer silence new ones.
  const closed = run(t => [t < later + 20 ? item('disk') : ok('disk'), t < later + 20 ? web : ok('service-web')], { from: later, to: later + 60 }).state;
  assert.equal(closed.history.length, 2);
  assert.deepEqual(run(() => [item('disk'), web], { from: 1000, to: 1030, state: closed }).sent, ['alert service-web@1001', 'alert disk@1010']);
  // A running timer, a reminder and a recovery count from the new time.
  const timing = run(() => [item('disk')], { from: later, to: later + 5 }).state;
  assert.deepEqual(run(() => [item('disk')], { from: 1000, to: 1030, state: timing }).sent, ['alert disk@1010']);
  const open = run(() => [item('disk')], { from: later, to: later + 30 }).state;
  assert.deepEqual(run(() => [item('disk')], { from: 1000, to: 2500, state: open }).sent, ['alert disk@2440']);
  const clearing = run(t => [t < later + 20 ? item('disk') : ok('disk')], { from: later, to: later + 25 }).state;
  assert.deepEqual(run(() => [ok('disk')], { from: 1000, to: 1030, state: clearing }).sent, ['ok disk@1010']);
  // A reported commit stays reported.
  const release = () => [item('ops-release', 'error', { failedCommit: 'a' })];
  const reported = run(t => t < later + 20 ? release() : [ok('ops-release')], { from: later, to: later + 60 }).state;
  assert.deepEqual(run(release, { from: 1000, to: 1100, state: reported }).sent, []);
});

test('after a long stop an urgent problem needs a fresh confirmation', () => {
  const web = () => [item('service-web', 'error', { service: 'web' })];
  assert.deepEqual(run(web, { to: 60, down: t => t > 1 && t < 31 }).sent, ['alert service-web@32']);
  // The six-hour reminder waits for the second sample as well.
  assert.deepEqual(run(web, { to: 510, down: t => t > 10 && t < 500 }).sent, ['alert service-web@2', 'alert service-web@501']);
});

test('PM #107: a 985 outage counts from its own start, is told once and recovers without a second wait', () => {
  const outage = (t, extra = {}) => item('x-985', 'error', { incidentId: 'a', openIncidents: 'a', impactMs: t * minute, ...extra });
  const fine = ok('x-985', { incidentId: null, openIncidents: '' });
  // Down since minute 0, first seen as an error at minute 3, steady again (and ok) from minute 60.
  assert.deepEqual(run(t => [t < 3 ? item('x-985', 'unknown') : t < 60 ? outage(t) : fine], { to: 1600 }).sent, ['alert x-985@10', 'ok x-985@60']);
  assert.deepEqual(run(t => [outage(t)], { to: 3 * 1440 }).sent, ['alert x-985@10'], 'no daily reminder');
  // Brief outages never add up to an alert: the check itself reports how long this one lasted.
  assert.deepEqual(run(t => [t < 9 ? outage(t) : item('x-985', 'warning', { incidentId: 'a', openIncidents: 'a', impactMs: 8 * minute })], { to: 200 }).sent, []);
  // Watchdog restarted in the middle: same incident, no second alert.
  const first = run(t => [outage(t)], { to: 20 });
  assert.deepEqual(run(t => [outage(t)], { from: 40, to: 200, state: first.state }).sent, []);
  // The next one, minutes later and never seen as normal, is a new alert; the first one's end is told as well.
  assert.deepEqual(run(t => [t < 20 ? outage(t) : outage(t - 20, { incidentId: 'b', openIncidents: 'b' })], { to: 600 }).sent, ['alert x-985@10', 'ok x-985@20', 'alert x-985@30']);
  // A storage failure that outlasts the outage shown in front of it has not ended.
  assert.deepEqual(run(t => [t < 15 ? outage(t) : outage(t - 15, { incidentId: 'b', openIncidents: 'b,a' })], { to: 100 }).sent, ['alert x-985@10', 'alert x-985@25']);
});

test('PM #107: a muted item neither alerts nor ends an incident, the process stop is still urgent', () => {
  const s = 'service-signal-hub-monitor985';
  const outage = (t, extra = {}) => item('x-985', 'error', { incidentId: 'a', openIncidents: 'a', impactMs: t * minute, ...extra });
  const muted = t => outage(t, { pushMuted: true, coveredBy: s });
  assert.deepEqual(run(t => [muted(t), item(s)], { to: 60 }).sent, [`alert ${s}@2`]);
  // The outage goes on after the process is back: ten more minutes, then it is told once.
  assert.deepEqual(run(t => t <= 15 ? [muted(t), item(s)] : [outage(t), ok(s)], { to: 600 }).sent, [`alert ${s}@2`, 'alert x-985@25', `ok ${s}@26`]);
  // A process that crashes and restarts every other minute: neither item may keep the other quiet for good.
  assert.deepEqual(run(t => t % 2 ? [muted(t), item(s)] : [outage(t), ok(s)], { to: 60 }).sent, ['alert x-985@10']);
  assert.deepEqual(run(t => [t < 20 || t > 40 ? outage(t) : muted(t)], { to: 200 }).sent, ['alert x-985@10']);
});

test('PM #107: no working X source at all is urgent, an ordinary X problem is not', () => {
  assert.deepEqual(run(() => [item('x', 'error', { allSourcesDown: true })], { to: 5 }).sent, ['alert x@2']);
  assert.equal(watchdogUrgency(item('x', 'error', { accountCount: 3 })).urgent, false);
});
