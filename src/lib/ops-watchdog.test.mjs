import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateWatchdog } from './ops-watchdog.ts';

const minute = 60000;
const item = (id, status = 'error', meta) => ({ id, status, label: id, detail: '原因', meta });
const round = (state, time, items, deploying = false) =>
  evaluateWatchdog({ state, nowMs: time * minute, items, deploying });

test('first run merges, reminds at six hours and reports recovery', () => {
  const bad = [item('storage'), item('publishing', 'warning')];
  const first = round(null, 1, bad);
  assert.deepEqual(first.alerts.map(x => x.id), ['storage', 'publishing']);
  assert.equal(round(first.state, 360, bad).alerts.length, 0);
  assert.equal(round(first.state, 361, bad).alerts.length, 2);
  assert.deepEqual(round(first.state, 2, [item('storage','ok'), item('publishing','ok')]).recovered.map(x => x.id), ['storage','publishing']);
});
test('errors require three consecutive samples and warnings require thirty minutes', () => {
  const bad = [item('disk'), item('news','warning')];
  let state = round(null, 1, []).state;
  for (const time of [2, 3]) {
    const next = round(state, time, bad);
    assert.equal(next.alerts.length, 0);
    state = next.state;
  }
  let next = round(state, 4, bad);
  assert.deepEqual(next.alerts.map(x => x.id), ['disk']);
  next = round(next.state, 32, bad);
  assert.deepEqual(next.alerts.map(x => x.id), ['news']);
  state = round(null, 1, []).state;
  state = round(state, 2, bad).state;
  state = round(state, 3, []).state;
  assert.equal(round(round(state, 4, bad).state, 5, bad).alerts.length, 0);
});
test('suppresses service exits during deployment but keeps other errors and long deployments', () => {
  const exited = item('service-web', 'error', { service: 'web' });
  const disk = item('disk');
  const long = item('ops-deploy-duration');
  const r = round(null, 1, [exited, disk], true);
  assert.deepEqual(r.alerts.map(x => x.id), ['disk']);
  assert.deepEqual(round(r.state, 32, [exited, disk, long], true).alerts.map(x => x.id), ['ops-deploy-duration']);
  assert.equal(round(r.state, 33, [exited], false).alerts.length, 0);
});
test('a reported warning that becomes a confirmed error is reported again', () => {
  let state = round(null, 1, []).state;
  state = round(state, 2, [item('disk', 'warning')]).state;
  const warned = round(state, 32, [item('disk', 'warning')]);
  assert.deepEqual(warned.alerts.map(x => x.id), ['disk']);
  state = warned.state;
  for (const time of [33, 34]) {
    const next = round(state, time, [item('disk')]);
    assert.equal(next.alerts.length, 0);
    state = next.state;
  }
  const escalated = round(state, 35, [item('disk')]);
  assert.deepEqual(escalated.alerts.map(x => x.id), ['disk']);
  assert.equal(round(escalated.state, 36, [item('disk')]).alerts.length, 0);
  // Back to a warning: no new alert until the reminder is due.
  assert.equal(round(escalated.state, 37, [item('disk', 'warning')]).alerts.length, 0);
});
test('a check that flaps after a reported recovery must stay down thirty minutes before it is reported again', () => {
  // Production 12-10: holding-monitor failed 3 minutes every half hour and sent an alert plus a recovery each time.
  const down = [item('holding')];
  const up = [item('holding', 'ok')];
  let state = round(null, 0, []).state;
  const sent = [];
  for (let time = 1; time <= 150; time += 1) {
    // Fails 3 minutes every half hour until minute 120, then stays down.
    const result = round(state, time, time >= 120 || time % 30 < 3 ? down : up);
    sent.push(...result.alerts.map(() => `alert@${time}`), ...result.recovered.map(() => `recovered@${time}`));
    state = result.state;
  }
  assert.deepEqual(sent, ['alert@32', 'recovered@33', 'alert@150'],
    'later flaps stay silent; a failure that lasts thirty minutes is still reported');
  // Two hours after the last recovery a new failure is again reported after three samples.
  state = round(round(null, 0, []).state, 1, up).state;
  state = { ...state, recoveries: [{ id: 'holding', at: 0 }] };
  for (const time of [121, 122]) state = round(state, time, down).state;
  assert.deepEqual(round(state, 123, down).alerts.map(x => x.id), ['holding']);
});
