// PM #107: earlier takeover inside the unchanged rounds, and the health page with and without the switch.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'x985-cycle-'));
mkdirSync(join(dir, '.signal-hub')); process.chdir(dir);
const accounts = ['owned', 'a', 'b', 'c', 'd', 'e', 'f'];
writeFileSync(join(dir, '.signal-hub', 'runtime-config.json'), JSON.stringify({ twitterAccounts: accounts.map(ref => ({ ref, tags: [] })) }));
Object.assign(process.env, { SIGNAL_HUB_RUNTIME_DIR: dir, X_PIPELINE_DB: join(dir, 'x.sqlite'), MONITOR985_ENABLED: 'true', X_985_DETECT_ENABLED: 'true',
  X_OWNED_READER_ENABLED: 'true', X_OWNED_READER_USERNAMES: 'owned', X_OWNED_READER_INTERVAL_MS: '1800000', X_OWNED_READER_SESSION_DB: '/private/session.db', X_OWNED_READER_COOLDOWN_FILE: '/private/absent.json',
  X_WATCH_ACCOUNTS: '', X_985_AUDIT_ENABLED: 'false' });
// The machine's own clock runs with the test's time, but does not follow a changed system time.
let elapsed = 0;
os.uptime = () => 1000 + elapsed / 1000; syncBuiltinESMExports();
const { getXPipelineDb, closeXPipelineDb, upsertXPipelineAccount } = await import('./x-pipeline-store.ts');
const { getXOwnedReaderConfig } = await import('./x-owned-reader-config.ts');
const { is985DetectEnabled } = await import('./x-pipeline-config.ts');
const { getXAccountCoverageSnapshot, pauseXOwnedReader } = await import('./x-owned-reader-state.ts');
const { runXOwnedReaderCycle } = await import('./x-owned-reader-cycle.ts');
const { create985Monitor } = await import('./x-985-outage.ts');
const { record985StreamState } = await import('./x-985-audit.ts');
const { getSystemHealthSnapshot } = await import('./system-health.ts');

const MIN = 60_000, env = process.env, config = getXOwnedReaderConfig(env), db = getXPipelineDb();
let now = Date.parse('2026-12-25T17:52:00Z');
const tasks = [];
const round = (useConfig = config) => runXOwnedReaderCycle({ accounts, config: useConfig, db, nowMs: now, clock: () => now, async bridgeRunner(task, _, emit) {
  tasks.push(task);
  for (const a of task.accounts) await emit({ version: 1, runId: task.runId, type: 'account_complete', username: a.username, userId: '321', complete: true, throughAt: a.throughAt, checkedAt: a.throughAt,
    pages: 1, accepted: 0, quarantined: 0, reason: null, coverageKind: 'posts-and-quotes', replyCoverageComplete: true, replyReason: null });
  await emit({ version: 1, runId: task.runId, type: 'cycle_complete', requests: 10 });
} });
const covered = () => tasks.at(-1).accounts.filter(a => a.purpose === 'failover').map(a => a.username);
let monitor;
const both = state => { record985StreamState(state, db, now); monitor[{ connected: 'ready', disconnected: 'lost', heartbeat: 'bytes' }[state]](); };
const pass = (minutes, beating = false) => { for (let i = 0; i < minutes * 2; i += 1) { now += MIN / 2; elapsed += MIN / 2; if (beating) both('heartbeat'); monitor.tick(); } };
const health = async (extra = {}) => (await getSystemHealthSnapshot({ env: { ...env, ...extra }, now: new Date(now), serviceStates: [] })).items;
const line = async () => (await health()).find(item => item.id === 'x-985').detail;

try {
  for (const value of [undefined, '', 'false', '0', 'true', '1', 'on', ' TRUE ', 'x']) for (const on of ['true', 'false']) {
    const flags = { X_985_DETECT_ENABLED: value, MONITOR985_ENABLED: on };
    const expected = on === 'true' && ['true', '1', 'on', ' TRUE '].includes(value);
    assert.deepEqual([getXOwnedReaderConfig(flags).detect985, is985DetectEnabled(flags)], [expected, expected], 'one switch for every process, off by default');
  }
  for (const username of accounts) upsertXPipelineAccount({ username, name: username, profileUrl: '', avatar: '', note: '', tags: [] }, db);
  // Before the worker has written anything the previous rule decides.
  await round(); assert.deepEqual(covered(), []); assert.match(await line(), /状态未知/);
  monitor = create985Monitor(db); both('connected'); pass(20, true);
  assert.equal(await line(), '连接正常');
  assert.deepEqual((await health()).filter(item => item.id !== 'x-985'), await health({ X_985_DETECT_ENABLED: 'false' }), 'one line more, nothing else');

  // Down for 4 minutes at the time of the next round: taken over in that round, four authors, same limits.
  both('disconnected'); pass(4);
  assert.equal(await line(), '已断开 4 分钟');
  assert.equal(getXAccountCoverageSnapshot(accounts, db, env, now).failover.active, true);
  assert.equal(getXAccountCoverageSnapshot(accounts, db, { ...env, X_985_DETECT_ENABLED: 'false' }, now).failover.active, false);
  assert.equal(tasks.length, 1, 'recognising an outage schedules nothing');
  await round({ ...config, detect985: false }); assert.deepEqual(covered(), [], 'switch off: judged as before');
  await round(); assert.deepEqual(covered(), ['a', 'b', 'c', 'd']);
  const { maxRequests, deadlineMs, minIntervalMs } = tasks.at(-1);
  assert.deepEqual([maxRequests, deadlineMs, minIntervalMs], [80, 180_000, 2_000]);
  assert.equal(db.prepare("select count(*) n from x_owned_reader_routes where route='owned-reader'").get().n, 1, 'ownership unchanged');
  // A cooldown still stops everything.
  pauseXOwnedReader('rate_limited', new Date(now + 40 * MIN).toISOString(), db, now);
  const before = tasks.length; await round(); assert.equal(tasks.length, before);
  db.prepare('update x_owned_reader_control set paused=0 where id=1').run();
  // Back, but observed for ten minutes: a round in between still helps out, the next does not.
  both('connected'); pass(5, true); await round(); assert.deepEqual(covered(), ['e', 'f', 'a', 'b']);
  pass(6, true); await round(); assert.deepEqual(covered(), []);
  // The system time jumps an hour ahead before the worker writes again: no round may take that for an outage.
  now += 60 * MIN; await round(); assert.deepEqual(covered(), []); assert.equal(await line(), '连接正常');
  console.log('985 outage: earlier takeover inside the same limits, one line on the health page');
} finally { closeXPipelineDb(); rmSync(dir, { recursive: true, force: true }); }
