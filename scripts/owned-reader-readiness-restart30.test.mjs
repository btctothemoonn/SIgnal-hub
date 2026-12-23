// PM #100 round 2: deploy readiness at Hong Kong's real 30-minute interval (X_OWNED_READER_INTERVAL_MS=1800000).
// Review r1 items 1–3: no scheduled_wait after a failed round, never on restart slack, and only with 80% fresh.
import assert from "node:assert/strict";
import { X_OWNED_READER_DEFAULT_USERNAMES } from "../src/lib/x-owned-reader-config.ts";
import { evaluateOwnedReaderReadiness } from "./owned-reader-readiness.mjs";

const activated = Date.parse("2026-12-22T10:00:00Z");
const at = offsetMs => new Date(activated + offsetMs).toISOString();
const MIN = 60_000;
const INTERVAL = 30 * MIN;
const SEEDS = X_OWNED_READER_DEFAULT_USERNAMES.slice(0, 7);
assert.equal(SEEDS.length, 7);
const author = (name, overrides = {}) => ({ username: name, route: "owned-reader", status: "complete", stale: false, checkRounds: 1, lastAttemptAt: at(-2 * MIN), lastSuccessfulCheckAt: at(-MIN), ...overrides });
const authors = (count, overrides = {}, prefix = "r30_author") => Array.from({ length: count }, (_, index) => author(`${prefix}_${index}`, overrides));
// The previous round started 2 minutes before the deploy and finished; the restarted worker waits 28 minutes.
const waitSchedule = (overrides = {}) => ({ processStartedAt: at(5_000), lastStartedAt: at(-2 * MIN), lastFinishedAt: at(-MIN), lastStatus: "live", lastKind: "ok", nextStartAt: at(28 * MIN), interruptedAt: null, intervalMs: INTERVAL, ...overrides });
const evaluate = (accounts, schedule, generatedOffset = 30_000) => evaluateOwnedReaderReadiness({ enabled: true, trial: true, generatedAt: at(generatedOffset), accounts, ...(schedule === undefined ? {} : { schedule }) }, at(0));

// Baseline: a healthy wait passes.
assert.equal(evaluate(authors(10), waitSchedule()).reason, "scheduled_wait");

// Item 1: the last finished round failed, or its result is unknown: keep waiting for real checks.
for (const schedule of [
  waitSchedule({ lastStatus: "error", lastKind: "fail" }),
  waitSchedule({ lastStatus: "paused", lastKind: "rate_limit" }),
  waitSchedule({ lastStatus: "paused", lastKind: "stopped" }),
  waitSchedule({ lastStatus: null, lastKind: null }),
  waitSchedule({ lastKind: undefined }),
]) assert.equal(evaluate(authors(10), schedule).ready, false, JSON.stringify(schedule));
// An author left incomplete by a process failure blocks the wait even when 80% are fresh.
for (const reason of ["bridge_failed", "bridge_timeout", "protocol_invalid", "bridge_missing_completion"]) {
  const accounts = [...authors(9), author("r30_failed", { status: "incomplete", reason })];
  assert.equal(evaluate(accounts, waitSchedule()).ready, false, reason);
}

// Item 2: authors that only look fresh because of the restart slack are not fresh for the gate.
assert.equal(evaluate([...authors(7), ...authors(3, { restartGrace: true }, "r30_grace")], waitSchedule()).ready, false);
assert.equal(evaluate([...authors(8), ...authors(2, { restartGrace: true }, "r30_grace")], waitSchedule()).reason, "scheduled_wait", "80% truly fresh still passes");

// Item 3, scene A: 7 fresh seed authors cannot carry 30 stale, failed authors through a scheduled wait.
{
  const seeds = SEEDS.map(name => author(name));
  const failed = authors(30, { stale: true, status: "incomplete", reason: "page_limit_reached", lastSuccessfulCheckAt: at(-120 * MIN) }, "r30_stale");
  assert.equal(evaluate([...seeds, ...failed], waitSchedule()).ready, false, "scheduled_wait needs 80% fresh");
}
// Item 3, scene B: tiers defer six quiet seed authors; one checked seed cannot pass for 11 failed authors.
{
  const afterRound = waitSchedule({ lastStartedAt: at(20_000), lastFinishedAt: at(80_000), nextStartAt: at(20_000 + INTERVAL) });
  const quietSeeds = SEEDS.slice(0, 6).map(name => author(name, { checkRounds: 3, lastAttemptAt: at(-31 * MIN), lastSuccessfulCheckAt: at(-30 * MIN) }));
  const checkedSeed = author(SEEDS[6], { lastAttemptAt: at(20_000), lastSuccessfulCheckAt: at(40_000) });
  const failed = authors(11, { status: "incomplete", reason: "page_limit_reached", lastAttemptAt: at(20_000) }, "r30_busy");
  assert.equal(evaluate([...quietSeeds, checkedSeed, ...failed], afterRound, 90_000).ready, false, "a shrunken seed set does not replace the 80% rule");
  // With every seed in the sample and checked, the seed rule still works as before.
  const allSeeds = SEEDS.map(name => author(name, { lastAttemptAt: at(20_000), lastSuccessfulCheckAt: at(40_000) }));
  assert.equal(evaluate([...allSeeds, ...authors(10, { lastAttemptAt: at(-31 * MIN), lastSuccessfulCheckAt: at(-30 * MIN), status: "connecting" }, "r30_pending")], afterRound, 90_000).reason, "authors_checked");
  // 80% of the sample checked still passes even when seeds were deferred.
  const busy = authors(10, { lastAttemptAt: at(20_000), lastSuccessfulCheckAt: at(40_000) }, "r30_ok");
  assert.equal(evaluate([...quietSeeds, checkedSeed, ...busy], afterRound, 90_000).reason, "authors_checked");
}
console.log("Owned readiness restart (30 min): failed or unknown last rounds, restart slack and seed-only samples no longer pass.");
