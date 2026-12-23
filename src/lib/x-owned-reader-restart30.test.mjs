// PM #100 round 2 at Hong Kong's real 30-minute interval (X_OWNED_READER_INTERVAL_MS=1800000):
// restart slack only for authors that were fresh when the round was cut off (review item 2), PM #98 during a
// restart wait (item 4), and the restore fixes for normal restarts and rollback/re-upgrade (follow-ups 1–2).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initXPipelineDb, setXPipelineHealth } from "./x-pipeline-store.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb } from "./x-owned-reader-state.ts";
import { readXOwnedReaderSchedule, recordXOwnedReaderNextStart, recordXOwnedReaderRoundEnd, recordXOwnedReaderRoundStart, restoreXOwnedReaderSchedule } from "./x-owned-reader-schedule.ts";
import { currentHkNeed, readHkEvidence, recordHkRound } from "./x-mutual-backup.ts";
import { evaluateOwnedReaderReadiness } from "../../scripts/owned-reader-readiness.mjs";

const MIN = 60_000;
const INTERVAL = 30 * MIN;
const T0 = Date.parse("2026-12-22T10:00:00Z");
const iso = ms => new Date(ms).toISOString();
const env = { X_OWNED_READER_ENABLED: "true", X_OWNED_READER_ACTIVITY_TIERS: "false", X_OWNED_READER_INTERVAL_MS: String(INTERVAL), X_OWNED_READER_USERNAMES: "a,b,c,d,e", X_OWNED_READER_SESSION_DB: "/private/session.db", X_OWNED_READER_COOLDOWN_FILE: "/private/cooldown.json" };
const fresh = () => { const db = new DatabaseSync(":memory:"); initXPipelineDb(db); initXOwnedReaderStateDb(db); return db; };
const put = (db, name, { attempt, success, status = "complete" }) => db.prepare(`insert into x_owned_reader_state(username_key,username,covered_through_at,last_attempt_at,last_successful_check_at,status,reply_coverage_complete,updated_at) values(?,?,?,?,?,?,1,?)
  on conflict(username_key) do update set covered_through_at=excluded.covered_through_at,last_attempt_at=excluded.last_attempt_at,last_successful_check_at=excluded.last_successful_check_at,status=excluded.status`).run(name, name, iso(success), iso(attempt), iso(success), status, iso(attempt));
const hkOk = (db, start, end, evidence) => recordHkRound(db, { result: { status: "live", reason: null, nextRetryAt: null, attempted: 2, completed: 2 }, startedMs: start, endedMs: end, intervalMs: INTERVAL, evidence });

// ── Item 2: restart slack never hides authors that were already overdue when the round was cut off ──
{
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0 - 15_000);
  // a–c: last checked 60 minutes ago (already overdue, staleAfter is 42 minutes). d–e: checked by the previous round.
  for (const name of ["a", "b", "c"]) put(db, name, { attempt: T0 - 15_000, success: T0 - 60 * MIN, status: "connecting" });
  for (const name of ["d", "e"]) put(db, name, { attempt: T0 - 15_000, success: T0 - 30 * MIN - 15_000, status: "connecting" });
  assert.equal(restoreXOwnedReaderSchedule(db, T0 + 2_000, INTERVAL).interruptedAt, iso(T0 - 15_000));
  recordXOwnedReaderNextStart(db, T0 + 30 * MIN - 15_000, T0 + 2_000);
  const early = getXAccountCoverageSnapshot(["a", "b", "c", "d", "e"], db, env, T0 + 5_000);
  for (const name of ["a", "b", "c"]) {
    const account = early.accounts.find(item => item.username === name);
    assert.equal(account.stale, true, `${name} was overdue before the restart and stays overdue`);
    assert.notEqual(account.restartGrace, true);
  }
  // 20 minutes into the wait, d–e are 50 minutes old: covered by the slack, and marked as such.
  const later = getXAccountCoverageSnapshot(["a", "b", "c", "d", "e"], db, env, T0 + 20 * MIN);
  for (const name of ["d", "e"]) {
    const account = later.accounts.find(item => item.username === name);
    assert.equal(account.stale, false, `${name} keeps the one-interval restart slack`);
    assert.equal(account.restartGrace, true);
  }
  // The gate does not count slack as fresh: 0 of 5 truly fresh, so no scheduled_wait.
  const gate = evaluateOwnedReaderReadiness(early, iso(T0));
  assert.equal(gate.ready, false, JSON.stringify(gate));
}

// ── Item 4: PM #98 during a 30-minute restart wait ──
function interruptedReader() {
  const db = fresh();
  // Round 1 at T0-30 finished at T0-28; round 2 started at T0 and was cut off before any author finished.
  recordXOwnedReaderRoundStart(db, T0 - 30 * MIN);
  put(db, "a", { attempt: T0 - 30 * MIN, success: T0 - 29 * MIN }); put(db, "b", { attempt: T0 - 30 * MIN, success: T0 - 28 * MIN });
  hkOk(db, T0 - 30 * MIN, T0 - 28 * MIN);
  recordXOwnedReaderRoundEnd(db, T0 - 28 * MIN, "live", "ok");
  recordXOwnedReaderRoundStart(db, T0);
  put(db, "a", { attempt: T0, success: T0 - 29 * MIN, status: "connecting" }); put(db, "b", { attempt: T0, success: T0 - 28 * MIN, status: "connecting" });
  restoreXOwnedReaderSchedule(db, T0 + 15_000, INTERVAL);
  recordXOwnedReaderNextStart(db, T0 + 30 * MIN, T0 + 15_000);
  return db;
}
{
  // The wait itself and the next round never ask LA to take over.
  const db = interruptedReader();
  for (const offset of [17 * MIN, 25 * MIN, 29 * MIN, 31 * MIN, 34 * MIN]) assert.equal(currentHkNeed(db, T0 + offset).needed, false, `+${offset / MIN} min`);
  // Round 3 runs on time and succeeds: no need is recorded, nothing is locked for the hand-back.
  recordXOwnedReaderRoundStart(db, T0 + 30 * MIN);
  const evidence = readHkEvidence(db);
  put(db, "a", { attempt: T0 + 30 * MIN, success: T0 + 31 * MIN }); put(db, "b", { attempt: T0 + 30 * MIN, success: T0 + 31 * MIN });
  const recorded = hkOk(db, T0 + 30 * MIN, T0 + 32 * MIN, evidence);
  assert.equal(recorded.started, null, "no takeover starts");
  assert.equal(recorded.state.need, null, "no hand-back lock");
  recordXOwnedReaderRoundEnd(db, T0 + 32 * MIN, "live", "ok");
  for (const offset of [33 * MIN, 62 * MIN]) assert.equal(currentHkNeed(db, T0 + offset).needed, false);
}
{
  // The worker never comes back: the slack ends five minutes after the scheduled start.
  const db = interruptedReader();
  assert.equal(currentHkNeed(db, T0 + 36 * MIN).needed, true, "a stalled worker is not hidden");
}
{
  // The round after the restart fails: no slack for it.
  const db = interruptedReader();
  recordXOwnedReaderRoundStart(db, T0 + 30 * MIN);
  const evidence = readHkEvidence(db);
  const failed = recordHkRound(db, { result: { status: "error", reason: "bridge_failed", nextRetryAt: null }, startedMs: T0 + 30 * MIN, endedMs: T0 + 31 * MIN, intervalMs: INTERVAL, evidence });
  assert.ok(failed.started, "a failed round after the wait asks for cover at once");
  recordXOwnedReaderRoundEnd(db, T0 + 31 * MIN, "error", "fail");
  assert.equal(currentHkNeed(db, T0 + 32 * MIN).needed, true);
}
{
  // A second restart cuts the next round off too: the slack is used up, cover is needed.
  const db = interruptedReader();
  recordXOwnedReaderRoundStart(db, T0 + 30 * MIN);
  put(db, "a", { attempt: T0 + 30 * MIN, success: T0 - 29 * MIN, status: "connecting" }); put(db, "b", { attempt: T0 + 30 * MIN, success: T0 - 28 * MIN, status: "connecting" });
  restoreXOwnedReaderSchedule(db, T0 + 30 * MIN + 15_000, INTERVAL);
  recordXOwnedReaderNextStart(db, T0 + 60 * MIN, T0 + 30 * MIN + 15_000);
  assert.equal(currentHkNeed(db, T0 + 31 * MIN).needed, true, "repeated restarts are not hidden");
}
{
  // 403 or a login challenge left by the cut-off round: no slack (the restarted worker also runs its no-request
  // paused round at once, which records the stop; see scripts/x-owned-reader-release30.test.mjs).
  const db = interruptedReader();
  db.prepare("insert into x_owned_reader_control(id,paused,reason,next_retry_at,updated_at) values(1,1,'login_or_access_challenge',null,?)").run(iso(T0 + 10_000));
  assert.equal(readHkEvidence(db).restartWaitUntil, null);
  const stopped = recordHkRound(db, { result: { status: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, startedMs: T0 + 20_000, endedMs: T0 + 21_000, intervalMs: INTERVAL, evidence: readHkEvidence(db) });
  assert.equal(stopped.started?.reason, "stopped");
  assert.equal(currentHkNeed(db, T0 + 22_000).needed, true);
}
{
  // Last success was already older than 45 minutes when the round was cut off: no slack.
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0 - 60 * MIN);
  put(db, "a", { attempt: T0 - 60 * MIN, success: T0 - 59 * MIN });
  hkOk(db, T0 - 60 * MIN, T0 - 58 * MIN);
  recordXOwnedReaderRoundEnd(db, T0 - 58 * MIN, "live", "ok");
  recordXOwnedReaderRoundStart(db, T0);
  put(db, "a", { attempt: T0, success: T0 - 59 * MIN, status: "connecting" });
  restoreXOwnedReaderSchedule(db, T0 + 15_000, INTERVAL); recordXOwnedReaderNextStart(db, T0 + 30 * MIN, T0 + 15_000);
  assert.equal(readHkEvidence(db).restartWaitUntil, null);
  assert.equal(currentHkNeed(db, T0 + MIN).needed, true);
}

// ── Follow-up 1: a normal restart keeps the saved record and does not rewind the finish time ──
{
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0);
  put(db, "a", { attempt: T0 + 15, success: T0 + MIN });
  recordXOwnedReaderRoundEnd(db, T0 + 2 * MIN, "live", "ok");
  const restored = restoreXOwnedReaderSchedule(db, T0 + 5 * MIN, INTERVAL);
  assert.equal(restored.source, "saved");
  assert.equal(restored.lastStartedAt, T0);
  const saved = readXOwnedReaderSchedule(db);
  assert.equal(saved.lastFinishedAt, iso(T0 + 2 * MIN), "the finish time is kept");
  assert.equal(saved.lastKind, "ok");
  assert.equal(saved.intervalMs, INTERVAL);
}

// ── Follow-up 2: cut off, rolled back, the old code finished a round, then upgraded again ──
{
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0);
  // Old code after the rollback: round at T0+10 finished normally (no schedule writes, health row "live").
  put(db, "a", { attempt: T0 + 10 * MIN, success: T0 + 11 * MIN });
  setXPipelineHealth({ scope: "owned-reader", status: "live", detail: "1/1 posts-and-quotes checks complete; 0 feed items committed" }, db);
  const restored = restoreXOwnedReaderSchedule(db, T0 + 20 * MIN, INTERVAL);
  assert.equal(restored.source, "derived");
  assert.equal(restored.lastStartedAt, T0 + 10 * MIN);
  assert.equal(restored.interruptedAt, null, "the old interruption mark is not revived");
  const saved = readXOwnedReaderSchedule(db);
  assert.ok(Date.parse(saved.lastFinishedAt) >= T0 + 10 * MIN);
  assert.equal(saved.lastKind, "ok", "the old code's last result is read from its health row");
}
{
  // First deploy from old code: the last round's result comes from the health row; unknown or failed is not "ok".
  for (const [status, detail, kind] of [["live", "2/2 posts-and-quotes checks complete; 0 feed items committed", "ok"], ["paused", "request_budget_reached", "ok"], ["error", "bridge_failed", "fail"], ["error", "36/37 posts-and-quotes checks complete; 0 feed items committed", "ok"], ["paused", "rate_limited", "rate_limit"], ["connecting", "checking 2 trial accounts", null]]) {
    const db = fresh();
    put(db, "a", { attempt: T0 - 2 * MIN, success: T0 - 3 * MIN });
    setXPipelineHealth({ scope: "owned-reader", status, detail }, db);
    restoreXOwnedReaderSchedule(db, T0, INTERVAL);
    assert.equal(readXOwnedReaderSchedule(db).lastKind, kind, `${status} ${detail}`);
  }
}
console.log("Owned reader restart (30 min): slack only for authors fresh at the cut-off, no false LA takeover during one valid restart wait, saved record kept, no revived interruption.");
