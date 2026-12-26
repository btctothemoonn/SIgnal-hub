// PM #107: earlier takeover inside the unchanged rounds, and what the health page and watchdog make of it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'x985-cycle-'));
mkdirSync(join(dir, '.signal-hub'));
process.chdir(dir);
writeFileSync(join(dir, '.signal-hub', 'runtime-config.json'), JSON.stringify({ twitterAccounts: ['owned', 'a', 'b', 'c', 'd', 'e', 'f'].map(ref => ({ ref, tags: [] })) }));
Object.assign(process.env, { SIGNAL_HUB_RUNTIME_DIR: dir, X_PIPELINE_DB: join(dir, 'x.sqlite'), MONITOR985_ENABLED: 'true', X_985_DETECT_ENABLED: 'true',
  X_OWNED_READER_ENABLED: 'true', X_OWNED_READER_USERNAMES: 'owned', X_OWNED_READER_INTERVAL_MS: '1800000', X_OWNED_READER_SESSION_DB: '/private/session.db', X_OWNED_READER_COOLDOWN_FILE: '/private/absent.json',
  X_WATCH_ACCOUNTS: '', X_985_AUDIT_ENABLED: 'false' });
const { getXPipelineDb, closeXPipelineDb, setXPipelineHealth, upsertXPipelineAccount } = await import('./x-pipeline-store.ts');
const { getXOwnedReaderConfig } = await import('./x-owned-reader-config.ts');
const { getXAccountCoverageSnapshot, pauseXOwnedReader } = await import('./x-owned-reader-state.ts');
const { runXOwnedReaderCycle } = await import('./x-owned-reader-cycle.ts');
const { create985Detector } = await import('./x-985-detect.ts');
const { record985StreamState } = await import('./x-985-audit.ts');
const { getSystemHealthSnapshot } = await import('./system-health.ts');
const { evaluateWatchdog } = await import('./ops-watchdog.ts');

// The machine's own clock runs with the test's time, but does not follow a changed wall clock.
let elapsed = 0;
os.uptime = () => 1000 + elapsed / 1000; syncBuiltinESMExports();
const { hostClock } = await import('./x-985-detect.ts');
const { ensureLaTables } = await import('./x-reader-la-ingest.ts');
const { evaluateLaDown, observeLaStatus } = await import('./x-mutual-backup.ts');

const MIN = 60_000, BASE = Date.parse('2026-12-25T17:52:00Z');
const env = process.env, config = getXOwnedReaderConfig(env), db = getXPipelineDb();
assert.equal(config.detect985, true);
assert.equal(getXOwnedReaderConfig({ ...env, X_985_DETECT_ENABLED: undefined }).detect985, false, 'off by default');
assert.equal(getXOwnedReaderConfig({ ...env, MONITOR985_ENABLED: 'false' }).detect985, false);
const { is985DetectEnabled } = await import('./x-pipeline-config.ts');
for (const value of [undefined, '', 'false', '0', 'true', '1', 'on', ' TRUE ', 'x']) for (const on of ['true', 'false']) {
  const flags = { X_985_DETECT_ENABLED: value, MONITOR985_ENABLED: on };
  assert.equal(getXOwnedReaderConfig(flags).detect985, is985DetectEnabled(flags), 'one switch for every process');
}
const accounts = ['owned', 'a', 'b', 'c', 'd', 'e', 'f'];
for (const username of accounts) upsertXPipelineAccount({ username, name: username, profileUrl: '', avatar: '', note: '', tags: [] }, db);
let now = BASE;
const tasks = [];
const round = (useConfig = config) => runXOwnedReaderCycle({ accounts, config: useConfig, db, nowMs: now, clock: () => now, async bridgeRunner(task, _, emit) {
  tasks.push(task);
  for (const a of task.accounts) await emit({ version: 1, runId: task.runId, type: 'account_complete', username: a.username, userId: '321', complete: true, throughAt: a.throughAt, checkedAt: a.throughAt,
    pages: 1, accepted: 0, quarantined: 0, reason: null, coverageKind: 'posts-and-quotes', replyCoverageComplete: true, replyReason: null });
  await emit({ version: 1, runId: task.runId, type: 'cycle_complete', requests: 10 });
} });
const covered = () => tasks.at(-1).accounts.filter(a => a.purpose === 'failover').map(a => a.username);
const detector = create985Detector(db, { now: () => now, mono: () => elapsed + 1, host: hostClock });
const both = state => { record985StreamState(state, db, now); detector[state === 'heartbeat' ? 'bytes' : state](); };
const pass = (minutes, beating, rest = false) => { for (let i = 0; i < minutes * 2; i += 1) { now += MIN / 2; elapsed += MIN / 2; if (rest) detector.restOk(new Set(), null); if (beating) both('heartbeat'); detector.tick(); } };

let state = null; const sent = [];
const services = (active, reader) => [{ name: 'signal-hub-monitor985', activeState: active }, { name: 'signal-hub-x-owned-reader', activeState: reader }];
async function health(active = 'active', reader = 'active') {
  const snapshot = await getSystemHealthSnapshot({ env, now: new Date(now), serviceStates: services(active, reader) });
  return Object.fromEntries(snapshot.items.map(item => [item.id, item]));
}
async function watch(minutes, { beating, active, rest, reader, each = () => {} }) {
  for (let i = 0; i < minutes; i += 1) {
    pass(1, beating, rest); each(i);
    const items = await health(active, reader);
    const out = evaluateWatchdog({ state, items: ['x', 'x-985', 'x-owned-reader', 'service-signal-hub-monitor985'].map(id => items[id]), nowMs: now, deploying: false });
    state = JSON.parse(JSON.stringify(out.state));
    sent.push(...out.alerts.map(a => `alert ${a.id}`), ...out.recovered.map(a => `ok ${a.id}`));
  }
}

try {
  both('connected'); pass(12, true); await round();
  // Quiet: hours without a post and a collector line that is long out of date.
  setXPipelineHealth({ scope: 'collector', status: 'error', detail: 'an old REST error' }, db);
  db.exec("update x_health set updated_at='2026-12-25T10:00:00.000Z'; update x_accounts set updated_at='2026-12-25T10:00:00.000Z'");
  for (let i = 0; i < 4; i += 1) { await watch(29, { beating: true }); pass(1, true); await round(); assert.deepEqual(covered(), []); }
  let items = await health();
  assert.equal(items.x.status, 'ok'); assert.equal(items['x-985'].status, 'ok');
  assert.deepEqual(sent, [], 'quiet for two hours: nothing pushed, nothing taken over');

  // Disconnected 4 minutes before the round: takes part in this round, not in an extra one.
  both('disconnected'); await watch(4, {});
  const rounds = tasks.length;
  assert.equal(getXAccountCoverageSnapshot(accounts, db, env, now).failover.active, true);
  assert.equal(tasks.length, rounds, 'recognising an outage schedules nothing');
  const first = await round();
  assert.equal(first.failoverActive, true);
  assert.deepEqual(covered(), ['a', 'b', 'c', 'd'], 'still four authors');
  const { maxRequests, deadlineMs, minIntervalMs } = tasks.at(-1);
  assert.deepEqual([maxRequests, deadlineMs, minIntervalMs], [80, 180_000, 2_000]);
  assert.equal(db.prepare("select count(*) n from x_owned_reader_routes where route='owned-reader'").get().n, 1, 'ownership unchanged');
  items = await health(); assert.equal(items['x-985'].status, 'error'); assert.equal(items.x.status, 'ok', 'one cause, one item');
  // With the switch off the same moment is judged as before.
  await round({ ...config, detect985: false }); assert.deepEqual(covered(), []);
  await watch(26, {}); await round(); assert.deepEqual(covered(), ['e', 'f', 'a', 'b'], 'turns go on');
  assert.deepEqual(sent, ['alert x-985']);
  // A cooldown still stops everything.
  pauseXOwnedReader('rate_limited', new Date(now + 40 * MIN).toISOString(), db, now);
  const before = tasks.length; await round(); assert.equal(tasks.length, before);
  db.prepare('update x_owned_reader_control set paused=0 where id=1').run();
  // Back, but observed for ten minutes: a round in between still helps out, the next does not.
  both('connected'); await watch(5, { beating: true }); await round(); assert.equal(covered().length, 4);
  await watch(8, { beating: true }); await round(); assert.deepEqual(covered(), []);
  assert.deepEqual(sent, ['alert x-985', 'ok x-985']); sent.length = 0;

  // The process stops: only the service item speaks up, at once.
  await watch(20, { active: 'failed' });
  assert.deepEqual(sent, ['alert service-signal-hub-monitor985']);
  items = await health('failed'); assert.equal(items['x-985'].meta.pushMuted, true); assert.equal(items.x.status, 'ok', 'Hong Kong still reads');
  both('disconnected'); both('connected'); await watch(25, { beating: true }); await round(); sent.length = 0;

  // The clock jumps an hour ahead before the worker writes again: no round may take that for an outage.
  now += 60 * MIN; await round(); assert.deepEqual(covered(), []); both('heartbeat');
  await watch(15, { beating: true }); sent.length = 0;

  // The owner has to log in while 985 is down and LA never reported: urgent, and without a separate 985 push.
  pauseXOwnedReader('login_or_access_challenge', null, db, now);
  both('disconnected'); await watch(30, {});
  assert.deepEqual(sent, ['alert x-owned-reader', 'alert x']);
  items = await health(); assert.match(items.x.detail, /全部来源失效/); assert.match(items['x-985'].detail, /全部来源失效/);

  // REST still answers, or the stream is back with heartbeats: 985 works, so not everything is down.
  const all = async (...args) => (await health(...args)).x.meta.allSourcesDown === true;
  assert.equal(await all(), true);
  detector.restOk(new Set(), null); assert.equal(await all(), false); assert.match((await health())['x-985'].detail, /定时补查仍可用/);
  pass(4); assert.equal(await all(), true);
  both('connected'); assert.equal(await all(), true, 'ready alone proves nothing yet');
  pass(1, true); assert.equal(await all(), false); assert.equal((await health())['x-985'].meta.state, 'disconnected', 'still observed');
  both('disconnected'); pass(4); assert.equal(await all(), true);

  // Los Angeles reports every 30 minutes but has not finished a round for 95: as good as stopped.
  ensureLaTables(db);
  const la = lastReason => {
    const status = { lastReadAt: new Date(now).toISOString(), lastReason, requests: 1, pause: null, outboxDepth: 0, intervalMs: 30 * MIN, authors: ['e'] };
    db.prepare("insert or replace into x_reader_la_status (node,status_json,generated_at,received_at) values ('la-1',?,?,?)").run(JSON.stringify(status), new Date(now + 1000).toISOString(), new Date(now).toISOString());
    observeLaStatus(db, 'la-1', status, new Date(now + 1000).toISOString(), now);
  };
  la(null); assert.equal(await all(), false, 'Los Angeles reads');
  for (let i = 0; i < 4; i += 1) { pass(30); la('outbox_full'); }
  assert.deepEqual([evaluateLaDown(db, 'la-1', now).down, await all()], [true, true]);

  // Hong Kong's service has failed although its last round is still recent.
  db.prepare('update x_owned_reader_control set paused=0 where id=1').run(); await round();
  assert.equal(await all(), false); assert.equal(await all('active', 'failed'), true);
  // Both readers stopped: the backup item must not say 985 is left when it is not.
  pauseXOwnedReader('login_or_access_challenge', null, db, now);
  const backup = async () => (await getSystemHealthSnapshot({ env: { ...env, X_MUTUAL_BACKUP_ENABLED: 'true' }, now: new Date(now), serviceStates: [] })).items.find(item => item.id === 'x-mutual-backup').detail;
  assert.match(await backup(), /985 也不可用/);
  detector.restOk(new Set(), null); assert.match(await backup(), /只剩 985/);
  pass(4);

  // Switch off: no new item, and the X item follows the previous rules.
  const off = await getSystemHealthSnapshot({ env: { ...env, X_985_DETECT_ENABLED: 'false' }, now: new Date(now), serviceStates: [] });
  assert.ok(!off.items.some(item => item.id === 'x-985')); assert.equal(off.items.find(item => item.id === 'x').status, 'error');
  console.log('985 detection: quiet periods, earlier takeover inside the same limits, one push per cause passed');
} finally { closeXPipelineDb(); rmSync(dir, { recursive: true, force: true }); }
