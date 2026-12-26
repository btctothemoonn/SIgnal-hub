import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { create985Monitor, get985Outage, hostTime, x985HealthItem } from './x-985-outage.ts';
import { get985FailoverStatus } from './x-985-failover.ts';
import { record985StreamState } from './x-985-audit.ts';
import { getXPipelineLatestUpdatedAt, initXPipelineDb } from './x-pipeline-store.ts';
import { evaluateWatchdog } from './ops-watchdog.ts';

const SEC = 1000, MIN = 60 * SEC;
const BASE = Date.parse('2026-12-25T17:52:00Z');

/** The worker's records, the reader's takeover rule and the watchdog on one database. `wall` can be set; `host` cannot. */
function rig() {
  const db = new DatabaseSync(':memory:');
  initXPipelineDb(db);
  const time = { wall: BASE, host: 1e7, boot: 'boot-one-1' };
  const clock = () => ({ boot: time.boot, ms: time.host });
  const r = {
    db, time, clock, monitor: null, up: false, watch: null, sent: [], takeovers: [], minute: 0,
    legacy: state => record985StreamState(state, db, time.wall),
    boot() { r.monitor = create985Monitor(db, { clock }); r.legacy('disconnected'); r.monitor.tick(); r.up = false; },
    ready() { r.legacy('connected'); r.monitor.ready(); r.up = true; },
    drop(silent = false) { r.legacy('disconnected'); r.monitor.lost(silent); r.up = false; },
    beat() { r.legacy('heartbeat'); r.monitor.bytes(); },
    item: () => x985HealthItem(db, clock),
    takeover: () => get985FailoverStatus(db, time.wall, true, clock).active,
    /** 20-second steps: heartbeat while up, worker save, one watchdog round a minute. */
    run(minutes, { beats = () => r.up, alive = true, watch = true, each = () => {}, extra = [] } = {}) {
      for (let step = 0; step < minutes * 3; step += 1) {
        time.wall += 20 * SEC; time.host += 20 * SEC;
        each(step);
        if (alive && beats()) r.beat();
        if (alive && r.monitor) r.monitor.tick();
        if (step % 3 < 2) continue;
        r.minute += 1;
        if (r.takeover()) r.takeovers.push(r.minute);
        if (watch) r.round(extra);
      }
    },
    round(extra = [], items = [r.item(), ...extra]) {
      const out = evaluateWatchdog({ state: r.watch, items, nowMs: time.wall, deploying: false });
      r.watch = JSON.parse(JSON.stringify(out.state));
      r.sent.push(...out.alerts.map(a => `alert ${a.id}@${r.minute}`), ...out.recovered.map(a => `ok ${a.id}@${r.minute}`));
    },
  };
  return r;
}
const steady = () => { const r = rig(); r.boot(); r.ready(); r.run(15); assert.equal(r.item().detail, '连接正常'); r.minute = 0; assert.deepEqual([r.sent, r.takeovers], [[], []]); return r; };
const service = status => ({ id: 'service-signal-hub-monitor985', label: 's', status, detail: '', updatedAt: null, stale: false, meta: { service: true } });

test('12-25 17:52-22:25Z: 4.5 hours of heartbeats without a post is no outage', () => {
  for (const every of [1, 3, 8]) { // a byte every 20 s, minute, or 2 min 40 s
    const r = rig(); r.boot(); r.ready();
    let n = 0;
    r.run(273, { beats: () => (n += 1) % every === 0 });
    assert.deepEqual([r.sent, r.takeovers, r.item().status], [[], [], 'ok']);
  }
});

test('a disconnect is recognised after 3 minutes, told once at 10, and over after 10 steady minutes', () => {
  const r = steady();
  r.drop(); r.run(2);
  assert.deepEqual([r.item().detail, r.takeover()], ['正在连接', false]);
  r.run(1);
  assert.deepEqual([r.item().detail, r.takeover()], ['已断开 3 分钟', true]);
  assert.equal(get985FailoverStatus(r.db, r.time.wall).active, false, 'the previous rule still waits');
  r.run(2997);
  assert.deepEqual(r.sent, ['alert x-985@10'], 'no reminder in two days');
  r.ready(); r.run(9);
  assert.match(r.item().detail, /已重连，稳定 10 分钟后算恢复/); assert.equal(r.takeover(), true);
  r.run(2);
  assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@3010']); assert.equal(r.takeover(), false); assert.equal(r.item().detail, '连接正常');
});

test('a connection without a byte counts from the last byte, and "ready" alone does not end that', () => {
  const r = steady();
  // Every connection says ready and then nothing: given up after 3 minutes, back 5 seconds later.
  const cycle = () => { r.run(3, { beats: () => false }); r.drop(true); r.time.wall += 5 * SEC; r.time.host += 5 * SEC; r.ready(); };
  cycle();
  assert.equal(r.takeover(), true, 'recognised with the first silence'); assert.equal(r.item().meta.downMs, 180_000 + 5000);
  for (let i = 0; i < 9; i += 1) cycle();
  assert.deepEqual(r.sent, ['alert x-985@13'], 'the silence of each connection is added when it is given up');
  r.run(12); assert.deepEqual(r.sent, ['alert x-985@13', 'ok x-985@40'], 'recovery counts from the connection that delivers again');
});

test('waiting for the first heartbeat after a reconnect is not time spent down', () => {
  const r = steady();
  const wait = seconds => { r.time.wall += seconds * SEC; r.time.host += seconds * SEC; };
  for (const gap of [5, 10]) { r.run(3, { beats: () => false }); r.drop(true); wait(gap); r.ready(); }
  // 75 s without a byte, a plain drop of 20 s, then a good connection whose first heartbeat takes 2 min 40 s.
  wait(75); r.drop(); wait(20); r.ready();
  const atReady = r.item().meta.downMs; assert.ok(atReady > 7 * MIN && atReady < 10 * MIN && atReady + 160 * SEC > 10 * MIN, `${atReady}`);
  for (let i = 0; i < 10; i += 1) { wait(15); r.monitor.tick(); r.round(); assert.equal(r.item().meta.downMs, atReady); }
  wait(10); r.beat(); r.monitor.tick(); assert.equal(r.item().meta.downMs, atReady, 'the page never counts back');
  r.run(12, { beats: () => true }); assert.deepEqual(r.sent, []);

  // No byte ever comes on that connection: the whole time is added once it is given up.
  const dead = steady();
  dead.run(3, { beats: () => false }); dead.drop(true); dead.time.host += 5 * SEC; dead.ready();
  const first = dead.item().meta.downMs; dead.run(3, { beats: () => false }); assert.equal(dead.item().meta.downMs, first);
  dead.drop(true); assert.equal(dead.item().meta.downMs, first + 3 * MIN);
  // The worker is killed while it waits: what was shown stays.
  dead.time.host += 5 * SEC; dead.ready(); const shownThen = dead.item().meta.downMs; dead.run(1, { beats: () => false }); dead.boot();
  assert.equal(dead.item().meta.downMs, shownThen);
});

test('flapping: short blips are nothing, frequent ones are one outage', () => {
  const blips = steady();
  for (let i = 0; i < 40; i += 1) { blips.drop(); blips.time.wall += 5 * SEC; blips.time.host += 5 * SEC; blips.ready(); blips.run(2); }
  assert.deepEqual([blips.sent, blips.takeovers], [[], []]);

  const r = steady();
  for (let i = 0; i < 30; i += 1) { r.drop(); r.run(2); r.ready(); r.run(2); }
  assert.equal(r.sent.length, 1); r.run(15); assert.equal(r.sent.length, 2, `${r.sent}`);
  assert.match(r.sent[1], /^ok/);

  // Down 8 minutes, then good again: never ten, so nothing is said, not even a recovery.
  const short = steady(); short.drop(); short.run(8); short.ready(); short.run(30); assert.deepEqual(short.sent, []);
});

test('every later outage is told again, however soon after the recovery', () => {
  for (const normal of [0, 1, 2, 5]) {
    const r = steady();
    r.drop(); r.run(12); r.ready();
    for (let i = 0; r.item().status !== 'ok'; i += 1) { assert.ok(i < 40); r.run(1 / 3, { watch: false }); }
    // `normal` watchdog rounds see the good state before it breaks again for 25 hours.
    r.minute = 100; for (let i = 0; i < normal; i += 1) r.run(1);
    r.drop(); r.run(1500);
    const alert = `alert x-985@${110 + normal}`;
    assert.deepEqual(r.sent.slice(0, 1).concat(r.sent.slice(-1)), ['alert x-985@10', alert]);
    assert.equal(r.sent.filter(s => s.startsWith('ok')).length, 1, `${r.sent}`); assert.equal(r.sent.length, 3);
  }
});

test('changing the system time neither starts, hides nor lengthens an outage', () => {
  for (const jump of [60 * MIN, -60 * MIN, 26 * 60 * MIN]) {
    const good = steady();
    good.time.wall += jump; // read before the worker writes again
    assert.deepEqual([good.takeover(), good.item().detail], [false, '连接正常'], `jump ${jump}`);
    good.run(30); assert.deepEqual([good.sent, good.takeovers], [[], []]);

    const bad = steady();
    bad.drop(); bad.run(2); bad.time.wall += jump; assert.equal(bad.takeover(), false);
    bad.run(1); assert.equal(bad.takeover(), true); assert.equal(bad.item().detail, '已断开 3 分钟');
    bad.time.wall -= 2 * jump; bad.run(9); assert.deepEqual(bad.sent, ['alert x-985@10']);
    // Also across a restart of the worker.
    bad.time.wall += jump; bad.boot(); bad.run(5); bad.ready(); bad.run(12);
    assert.deepEqual(bad.sent, ['alert x-985@10', 'ok x-985@27']);
  }
});

test('a stopped worker: taken over early, told by the service item only', () => {
  const r = steady();
  r.run(2, { alive: false }); assert.equal(r.takeover(), false);
  r.run(10, { alive: false, extra: [service('error')] });
  assert.equal(r.takeover(), true); assert.deepEqual([r.item().status, r.item().meta], ['unknown', undefined]);
  // Back and connected at once: no late word about the time it was not running.
  r.boot(); r.ready(); r.run(15, { extra: [service('ok')] });
  assert.deepEqual(r.sent, ['alert service-signal-hub-monitor985@4', 'ok service-signal-hub-monitor985@23']);
  // Back but still without 985: ten minutes from there.
  const still = steady(); still.run(12, { alive: false }); still.boot(); still.run(30);
  assert.deepEqual(still.sent, ['alert x-985@22']);
  // A quick restart is nothing.
  const quick = steady(); quick.run(1, { alive: false }); quick.boot(); quick.ready(); quick.run(30); assert.deepEqual([quick.sent, quick.takeovers], [[], []]);
});

test('an outage survives a restart of the worker and of the machine', () => {
  for (const reboot of [false, true]) {
    const r = steady(); r.drop(); r.run(7);
    if (reboot) { r.time.boot = 'boot-two-2'; r.time.host = 60 * SEC; assert.equal(get985Outage(r.db, r.clock), null, 'not known until the worker writes'); }
    r.boot(); r.run(2); assert.deepEqual(r.sent, []); r.run(30); assert.deepEqual(r.sent, ['alert x-985@10']);
    r.ready(); r.run(12); assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@49']);
  }
});

/** The switched-off worker or an older version: only the old tables move, and the watchdog has no 985 item. */
function away(r, minutes, { up = false } = {}) {
  r.legacy('disconnected'); if (up) r.legacy('connected');
  for (let i = 0; i < minutes; i += 1) { r.time.wall += MIN; r.time.host += MIN; r.minute += 1; r.legacy(up ? 'heartbeat' : 'disconnected'); r.round([], [service('ok')]); }
  r.legacy('disconnected');
}
test('switching off and on, or rolling back and forth', () => {
  // Still down all the time: not told again; the recovery is.
  let r = steady(); r.drop(); r.run(12); away(r, 380); r.boot(); r.run(380);
  assert.deepEqual(r.sent, ['alert x-985@10']); r.ready(); r.run(12);
  assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@782']);
  // Recovered while away: the recovery is still told, ten minutes after the first connection here.
  r = steady(); r.drop(); r.run(12); away(r, 60, { up: true }); r.boot(); assert.equal(r.takeover(), false, 'the old outage takes nothing over');
  r.ready(); r.run(30); assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@82']); assert.deepEqual(r.takeovers.at(-1), 12);
  // Recovered while away and down again: a new outage, told in its own right.
  r = steady(); r.drop(); r.run(12); away(r, 60, { up: true }); r.boot(); r.run(30);
  assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@75', 'alert x-985@82']);
  // The detector saw the end, but the watchdog only after the switch was back.
  r = steady(); r.drop(); r.run(12); r.ready(); r.run(12, { watch: false }); away(r, 380); r.boot(); r.ready(); r.run(5);
  assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@405']);
  // While an older worker runs, readers go by the previous rule.
  r = steady(); r.run(2, { alive: false }); r.legacy('connected'); r.time.host += 60 * MIN; r.time.wall += 60 * MIN; r.legacy('heartbeat');
  assert.deepEqual([get985Outage(r.db, r.clock), r.takeover()], [null, false]);
});

test('killed again right after a restart: still the same outage', () => {
  const r = steady(); r.drop(); r.run(12); r.ready(); r.run(2);
  r.boot(); r.time.host += 5 * SEC; r.time.wall += 5 * SEC; r.boot(); r.run(2, { alive: false }); assert.equal(r.takeover(), true);
  r.boot(); r.run(30); assert.deepEqual(r.sent, ['alert x-985@10']);
  r.ready(); r.run(12); assert.deepEqual(r.sent, ['alert x-985@10', 'ok x-985@56']);
});

test('the overall X item is not pushed for the same outage, but for anything else as before', () => {
  const x = status => ({ id: 'x', label: 'X 采集', status, detail: '', updatedAt: null, stale: false });
  let r = steady(); r.drop(); r.run(30, { extra: [x('error')] }); assert.deepEqual(r.sent, ['alert x-985@10']);
  r = steady(); r.run(30, { extra: [x('error')] }); assert.deepEqual(r.sent, ['alert x@11']);
  // Connected again, while the end of an outage from before the switch was off is still being confirmed.
  r = steady(); r.drop(); r.run(12); away(r, 60, { up: true }); r.boot(); r.ready(); r.sent.length = 0;
  for (let i = 0; i < 2; i += 1) r.round([x('error')]); assert.equal(r.item().status, 'ok');
  assert.equal(r.watch.observations.find(o => o.id === 'x')?.rounds, 2, 'the X item is timed as usual');
  r = steady(); r.time.host += 1; const items = [x('error')];
  for (let i = 0; i < 12; i += 1) { r.time.wall += MIN; r.minute += 1; r.round([], items); }
  assert.deepEqual(r.sent, ['alert x@11'], 'switch off: no 985 item, nothing changes');
});

test('state that cannot be written or read is "not known"', () => {
  const r = steady(); const before = r.item().detail; let failing = true, tries = 0;
  const monitor = create985Monitor(r.db, { clock: r.clock, write: action => { tries += 1; if (!failing) action(); } });
  monitor.ready(); monitor.bytes(); monitor.tick(); monitor.lost();
  assert.ok(tries > 0); assert.equal(r.item().detail, before);
  for (let i = 0; i < 12; i += 1) { r.time.host += MIN; monitor.tick(); }
  assert.equal(r.item().meta, undefined, 'the watchdog is told nothing');
  failing = false; monitor.tick(); assert.equal(r.item().detail, '已断开 12 分钟', 'one successful write is enough');
  for (const bad of ['', '{', 'null', '[]', '{"boot":"boot-one-1","ms":"x"}', '{"boot":"boot-one-1","marker":"","ms":1,"upSince":null,"downFrom":null,"downs":[{}],"outage":null}']) {
    r.db.prepare("update x_health set detail=? where scope='985-outage'").run(bad);
    assert.equal(get985Outage(r.db, r.clock), null); assert.equal(get985FailoverStatus(r.db, r.time.wall, true, r.clock).active, get985FailoverStatus(r.db, r.time.wall).active);
    r.boot(); assert.equal(r.item().status, 'ok');
  }
  assert.equal(get985Outage(new DatabaseSync(':memory:'), r.clock), null);
});

test('one row in an existing table that does not make old X data look fresh, and no growth', () => {
  const r = steady(); const tables = () => r.db.prepare("select name from sqlite_master where type='table' order by name").all().map(t => t.name).join();
  const before = tables(); r.db.exec("update x_accounts set updated_at='2026-12-25T10:00:00.000Z'");
  assert.equal(getXPipelineLatestUpdatedAt(r.db), '1970-01-01T00:00:00.000Z');
  let longest = 0;
  for (let i = 0; i < 3000; i += 1) { r.drop(); r.time.host += SEC; r.ready(); r.time.host += 7 * SEC; r.beat(); longest = Math.max(longest, r.db.prepare("select length(detail) n from x_health where scope='985-outage'").get().n); }
  assert.equal(tables(), before); assert.ok(longest < 8000, `${longest}`);
});

test('the host clock is the same in every process and does not need the wall clock', () => {
  const a = hostTime(), b = hostTime(); assert.equal(a.boot, b.boot); assert.ok(a.boot && b.ms >= a.ms);
});
