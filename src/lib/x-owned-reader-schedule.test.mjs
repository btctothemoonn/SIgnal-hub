// PM #100: the saved owned-reader schedule, and how coverage, health and mutual backup read a restart wait.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initXPipelineDb } from "./x-pipeline-store.ts";
import { getXOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb } from "./x-owned-reader-state.ts";
import { readXOwnedReaderSchedule, recordXOwnedReaderNextStart, recordXOwnedReaderRoundEnd, recordXOwnedReaderRoundStart, restoreXOwnedReaderSchedule } from "./x-owned-reader-schedule.ts";
import { summarizeXOwnedReaderCoverage } from "./system-health.ts";
import { currentHkNeed, recordHkRound, readHkEvidence } from "./x-mutual-backup.ts";

const MIN = 60_000;
const INTERVAL = 16 * MIN;
const T0 = Date.parse("2026-12-22T10:00:00Z");
const iso = ms => new Date(ms).toISOString();
const fresh = () => { const db = new DatabaseSync(":memory:"); initXPipelineDb(db); return db; };
const seed = (db, name, lastAttemptMs, status = "complete", lastSuccessMs = lastAttemptMs) => {
  initXOwnedReaderStateDb(db);
  db.prepare("insert into x_owned_reader_state(username_key,username,covered_through_at,last_attempt_at,last_successful_check_at,status,reply_coverage_complete,updated_at) values(?,?,?,?,?,?,1,?)")
    .run(name, name, iso(lastSuccessMs), iso(lastAttemptMs), iso(lastSuccessMs), status, iso(lastAttemptMs));
};

// Restore: nothing saved and nothing derivable (first install) runs at once.
{
  const db = fresh();
  const restored = restoreXOwnedReaderSchedule(db, T0);
  assert.equal(restored.lastStartedAt, null);
  assert.equal(restored.source, "none");
  assert.equal(readXOwnedReaderSchedule(db).processStartedAt, iso(T0), "the new process is recorded");
}
// Saved start wins and is kept across restarts; end, status and next start are recorded.
{
  const db = fresh();
  restoreXOwnedReaderSchedule(db, T0);
  recordXOwnedReaderRoundStart(db, T0);
  recordXOwnedReaderRoundEnd(db, T0 + 2 * MIN, "live");
  recordXOwnedReaderNextStart(db, T0 + INTERVAL);
  const restored = restoreXOwnedReaderSchedule(db, T0 + 5 * MIN);
  assert.equal(restored.lastStartedAt, T0);
  assert.equal(restored.source, "saved");
  assert.equal(restored.interruptedAt, null, "a finished round was not interrupted");
  const saved = readXOwnedReaderSchedule(db);
  assert.equal(saved.lastStartedAt, iso(T0));
  assert.equal(saved.lastFinishedAt, iso(T0 + 2 * MIN));
  assert.equal(saved.lastStatus, "live");
  assert.equal(saved.processStartedAt, iso(T0 + 5 * MIN));
  assert.equal(saved.nextStartAt, null, "the previous process's next start is cleared until this one schedules");
}
// A round that started and never finished was interrupted by the restart.
{
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0);
  const restored = restoreXOwnedReaderSchedule(db, T0 + MIN);
  assert.equal(restored.lastStartedAt, T0);
  assert.equal(restored.interruptedAt, iso(T0));
  assert.equal(readXOwnedReaderSchedule(db).interruptedAt, iso(T0));
  // Restarting again before the next round keeps the interruption mark.
  assert.equal(restoreXOwnedReaderSchedule(db, T0 + 2 * MIN).interruptedAt, iso(T0));
  recordXOwnedReaderRoundStart(db, T0 + INTERVAL);
  recordXOwnedReaderRoundEnd(db, T0 + INTERVAL + MIN, "live");
  assert.equal(restoreXOwnedReaderSchedule(db, T0 + INTERVAL + 2 * MIN).interruptedAt, null, "a finished round clears the mark");
}
// First deploy of this code: no saved record, so the start is read from the existing per-author attempts.
{
  const db = fresh();
  seed(db, "a", T0 - 3 * MIN); seed(db, "b", T0 - 20 * MIN);
  const restored = restoreXOwnedReaderSchedule(db, T0);
  assert.equal(restored.source, "derived");
  assert.equal(restored.lastStartedAt, T0 - 3 * MIN);
  assert.equal(restored.interruptedAt, null);
  const saved = readXOwnedReaderSchedule(db);
  assert.equal(saved.lastStartedAt, iso(T0 - 3 * MIN), "the derived start is saved for the web and deploy readiness");
  assert.equal(saved.lastFinishedAt, iso(T0 - 3 * MIN), "a derived round that left no author connecting is not marked interrupted");
  const again = restoreXOwnedReaderSchedule(db, T0 + MIN);
  assert.equal(again.source, "saved");
  assert.equal(again.interruptedAt, null);
  const cut = fresh(); seed(cut, "a", T0 - MIN, "connecting", T0 - 17 * MIN);
  assert.equal(restoreXOwnedReaderSchedule(cut, T0).interruptedAt, iso(T0 - MIN), "authors left connecting mark an interrupted round");
  assert.equal(readXOwnedReaderSchedule(cut).lastFinishedAt, null);
  assert.equal(restoreXOwnedReaderSchedule(cut, T0 + MIN).interruptedAt, iso(T0 - MIN), "the mark survives another restart");
}
// Corrupt or future values: never wait more than one interval, never run at once because of them.
{
  const db = fresh();
  restoreXOwnedReaderSchedule(db, T0);
  db.prepare("update x_owned_reader_schedule set last_started_at='not a time' where id=1").run();
  seed(db, "a", T0 - 4 * MIN);
  const corrupt = restoreXOwnedReaderSchedule(db, T0);
  assert.equal(corrupt.source, "derived", "a corrupt saved value falls back to the author attempts");
  assert.equal(corrupt.lastStartedAt, T0 - 4 * MIN);

  const future = fresh();
  recordXOwnedReaderRoundStart(future, T0 + 24 * 60 * MIN);
  const ahead = restoreXOwnedReaderSchedule(future, T0);
  assert.equal(ahead.source, "future");
  assert.equal(ahead.lastStartedAt, T0, "a future start waits one interval from now");

  const mixed = fresh();
  recordXOwnedReaderRoundStart(mixed, T0 + 24 * 60 * MIN); seed(mixed, "a", T0 - 5 * MIN);
  assert.equal(restoreXOwnedReaderSchedule(mixed, T0).lastStartedAt, T0 - 5 * MIN, "a valid past start beats a future one");

  const slight = fresh();
  recordXOwnedReaderRoundStart(slight, T0 + 30_000);
  assert.equal(restoreXOwnedReaderSchedule(slight, T0).lastStartedAt, T0, "small clock steps are clamped to now");
}
// The web reads the schedule without creating tables (read-only database).
{
  const db = fresh();
  assert.equal(readXOwnedReaderSchedule(db), null);
  assert.equal(db.prepare("select 1 from sqlite_master where name='x_owned_reader_schedule'").get(), undefined);
}

// Coverage, health and mutual backup during a restart wait.
const env = { X_OWNED_READER_ENABLED: "true", X_OWNED_READER_ACTIVITY_TIERS: "false", X_OWNED_READER_INTERVAL_MS: String(INTERVAL), X_OWNED_READER_USERNAMES: "a,b", X_OWNED_READER_SESSION_DB: "/private/session.db", X_OWNED_READER_COOLDOWN_FILE: "/private/cooldown.json" };
const staleAfter = getXOwnedReaderConfig(env).staleAfterMs;
{
  // Previous round at T0-16 finished; the round at T0 was cut off after checking "a"; "b" still holds T0-16's check.
  const db = fresh();
  recordXOwnedReaderRoundStart(db, T0 - INTERVAL); recordXOwnedReaderRoundEnd(db, T0 - INTERVAL + 2 * MIN, "live");
  recordHkRound(db, { result: { status: "live", reason: null, attempted: 2, completed: 2, incomplete: 0 }, startedMs: T0 - INTERVAL, endedMs: T0 - INTERVAL + 2 * MIN, intervalMs: INTERVAL });
  seed(db, "a", T0, "complete", T0 + 30_000);
  seed(db, "b", T0, "connecting", T0 - INTERVAL + MIN);
  recordXOwnedReaderRoundStart(db, T0);
  const restored = restoreXOwnedReaderSchedule(db, T0 + MIN);
  recordXOwnedReaderNextStart(db, T0 + INTERVAL);
  assert.equal(restored.interruptedAt, iso(T0));

  // Through the whole wait and the next round, the interrupted author is not reported overdue.
  for (const offset of [2 * MIN, 12 * MIN, INTERVAL - 1, INTERVAL + 3 * MIN]) {
    const now = T0 + offset;
    const snapshot = getXAccountCoverageSnapshot(["a", "b"], db, env, now);
    assert.equal(snapshot.schedule.interruptedAt, iso(T0));
    assert.equal(snapshot.schedule.nextStartAt, iso(T0 + INTERVAL));
    assert.equal(snapshot.schedule.intervalMs, INTERVAL);
    assert.equal(snapshot.counts.stale, 0, `no overdue author at +${offset / MIN} min`);
    const health = summarizeXOwnedReaderCoverage({ snapshot, now: new Date(now), staleAfterMs: staleAfter });
    assert.equal(health.status === "error", false, `health is not an error at +${offset / MIN} min`);
    assert.equal(health.meta.staleCount, 0);
    assert.equal(health.meta.failedCount, 0);
    assert.equal(currentHkNeed(db, now).needed, false, `no request for LA to take over at +${offset / MIN} min`);
  }
  // The slack is one interval and ends two intervals after the interruption: a reader that never comes back is overdue.
  const late = getXAccountCoverageSnapshot(["a", "b"], db, env, T0 + 2 * INTERVAL + MIN);
  assert.equal(late.accounts.find(account => account.username === "b").stale, true);
  // Once the next round finishes, the normal window applies again.
  recordXOwnedReaderRoundStart(db, T0 + INTERVAL); recordXOwnedReaderRoundEnd(db, T0 + INTERVAL + 2 * MIN, "live");
  const after = getXAccountCoverageSnapshot(["a", "b"], db, env, T0 + INTERVAL + 3 * MIN);
  assert.equal(after.accounts.find(account => account.username === "b").stale, true, "an author the next round still missed is overdue");
  // A restart wait alone (no interruption) changes no freshness: mutual backup still sees the real last success.
  assert.equal(readHkEvidence(db).lastSuccessMs, T0 + 30_000);
}
{
  // A real stop is still reported during a restart wait.
  const db = fresh();
  seed(db, "a", T0 - 2 * MIN); seed(db, "b", T0 - 2 * MIN);
  restoreXOwnedReaderSchedule(db, T0); recordXOwnedReaderNextStart(db, T0 + 14 * MIN);
  db.prepare("insert into x_owned_reader_control(id,paused,reason,next_retry_at,updated_at) values(1,1,'login_or_access_challenge',null,?)").run(iso(T0 - MIN));
  const snapshot = getXAccountCoverageSnapshot(["a", "b"], db, env, T0 + MIN);
  assert.equal(snapshot.counts.paused, 2);
  assert.equal(summarizeXOwnedReaderCoverage({ snapshot, now: new Date(T0 + MIN), staleAfterMs: staleAfter }).status, "error");
  assert.equal(currentHkNeed(db, T0 + MIN).needed, true, "an indefinite stop still asks LA to take over");
}
console.log("Owned reader schedule: saved/derived/corrupt/future restore, interruption mark, and no false overdue, failure or takeover during a restart wait.");
