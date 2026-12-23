// PM #100: deploy readiness while the restarted reader waits for its saved schedule, and with activity tiers.
import assert from "node:assert/strict";
import { evaluateOwnedReaderReadiness } from "./owned-reader-readiness.mjs";

const activated = Date.parse("2026-12-22T10:00:00Z");
const at = offsetMs => new Date(activated + offsetMs).toISOString();
const MIN = 60_000;
const INTERVAL = 16 * MIN;
// Authors are not seed authors, so only the 80% rule applies.
const author = (name, overrides = {}) => ({ username: name, route: "owned-reader", status: "complete", stale: false, checkRounds: 1, lastAttemptAt: at(-2 * MIN), lastSuccessfulCheckAt: at(-MIN), ...overrides });
const authors = (count, overrides = {}) => Array.from({ length: count }, (_, index) => author(`restart_author_${index}`, overrides));
const waitSchedule = (overrides = {}) => ({ processStartedAt: at(5_000), lastStartedAt: at(-2 * MIN), lastFinishedAt: at(-MIN), lastStatus: "live", lastKind: "ok", nextStartAt: at(14 * MIN), interruptedAt: null, intervalMs: INTERVAL, ...overrides });
const evaluate = (accounts, schedule, generatedOffset = 30_000) => evaluateOwnedReaderReadiness({ enabled: true, trial: true, generatedAt: at(generatedOffset), accounts, ...(schedule === undefined ? {} : { schedule }) }, at(0));

// 1. The restarted worker waits for its saved schedule and the earlier checks are fresh: ready, with a warning.
{
  const outcome = evaluate(authors(10), waitSchedule());
  assert.equal(outcome.ready, true);
  assert.equal(outcome.fatal, false);
  assert.equal(outcome.reason, "scheduled_wait");
  assert.ok(outcome.warnings.includes(`next_round:${at(14 * MIN)}`), outcome.warnings.join());
}
// A round cut off by the restart leaves "connecting" authors with fresh earlier checks: still a scheduled wait.
assert.equal(evaluate(authors(10, { status: "connecting" }), waitSchedule({ interruptedAt: at(-2 * MIN) })).reason, "scheduled_wait");

// 2. Without proof that the new process is up and waiting, keep waiting for real checks.
assert.equal(evaluate(authors(10), undefined).reason, "waiting_for_first_checks", "no schedule record (old web or old worker)");
assert.equal(evaluate(authors(10), waitSchedule({ processStartedAt: at(-30 * MIN) })).ready, false, "worker not restarted after activation");
assert.equal(evaluate(authors(10), waitSchedule({ processStartedAt: null })).ready, false);
assert.equal(evaluate(authors(10), waitSchedule({ nextStartAt: at(20_000) })).ready, false, "the next start is already due");
assert.equal(evaluate(authors(10), waitSchedule({ nextStartAt: null })).ready, false, "the new process has not scheduled yet");
assert.equal(evaluate(authors(10), waitSchedule({ nextStartAt: at(3 * 60 * MIN) })).ready, false, "a wait longer than one interval is not a schedule wait");
assert.equal(evaluate(authors(10), waitSchedule({ lastStartedAt: at(10_000), nextStartAt: at(10_000 + INTERVAL) })).ready, false, "a round started after activation must finish its checks");
assert.equal(evaluate(authors(10), waitSchedule({ intervalMs: undefined })).ready, false);
// The old process started a round just after the activation time and was then restarted: still the old schedule.
assert.equal(evaluate(authors(10), waitSchedule({ lastStartedAt: at(2_000), processStartedAt: at(8_000), nextStartAt: at(2_000 + INTERVAL) })).reason, "scheduled_wait");

// 3. Stale, failed or never-checked authors still block a scheduled wait (80% must be fresh).
assert.equal(evaluate([...authors(7), ...authors(3, { stale: true }).map((a, i) => ({ ...a, username: `stale_${i}` }))], waitSchedule()).ready, false);
assert.equal(evaluate([...authors(7), ...authors(3, { status: "incomplete" }).map((a, i) => ({ ...a, username: `inc_${i}` }))], waitSchedule()).ready, false);
assert.equal(evaluate(authors(10, { stale: undefined }), waitSchedule()).ready, false, "older coverage without stale flags is not trusted");
assert.equal(evaluate(authors(10, { lastSuccessfulCheckAt: null }), waitSchedule()).ready, false);
assert.equal(evaluate([...authors(8), ...authors(2, { stale: true }).map((a, i) => ({ ...a, username: `stale_${i}` }))], waitSchedule()).reason, "scheduled_wait", "80% fresh is enough, like the checked sample");

// 4. A real stop or an unusable session is still fatal during the wait.
for (const reason of ["login_or_access_challenge", "session_unavailable", "authentication_required"]) {
  const outcome = evaluate(authors(10, { status: "paused", reason }), waitSchedule());
  assert.equal(outcome.fatal, true, reason);
  assert.equal(outcome.reason, "session_unavailable", reason);
}
assert.equal(evaluate(authors(10, { status: "error", reason: "bridge_failed" }), waitSchedule()).reason, "process_down");
assert.equal(evaluate(authors(10, { status: "paused", reason: "configuration_missing" }), waitSchedule()).reason, "configuration_missing");
assert.equal(evaluate(authors(10, { status: "paused", reason: "unexpected_api_response" }), waitSchedule()).ready, false, "an unexplained pause still waits");

// 5. Activity tiers: quiet authors this round did not have to check are left out of the sample.
{
  const busy = authors(10, { lastAttemptAt: at(20_000), lastSuccessfulCheckAt: at(40_000) });
  const quiet = Array.from({ length: 4 }, (_, i) => author(`quiet_${i}`, { checkRounds: 3, lastAttemptAt: at(-17 * MIN), lastSuccessfulCheckAt: at(-16 * MIN) }));
  const afterRound = waitSchedule({ lastStartedAt: at(20_000), lastFinishedAt: at(60_000), nextStartAt: at(20_000 + INTERVAL) });
  const outcome = evaluate([...busy, ...quiet], afterRound, 70_000);
  assert.equal(outcome.ready, true, JSON.stringify(outcome));
  assert.equal(outcome.reason, "authors_checked");
  // Deferral only covers quiet authors that are complete and within their own freshness window.
  assert.equal(evaluate([...busy.slice(0, 7), ...busy.slice(7).map(a => ({ ...a, lastAttemptAt: at(-2 * MIN), lastSuccessfulCheckAt: at(-MIN) })), ...quiet], afterRound, 70_000).ready, false, "every-round authors still need 80%");
  assert.equal(evaluate([...busy, ...quiet.map(a => ({ ...a, stale: true }))], afterRound, 70_000).ready, false, "stale quiet authors stay in the sample");
  assert.equal(evaluate([...busy, ...quiet.map(a => ({ ...a, status: "incomplete" }))], afterRound, 70_000).ready, false, "incomplete quiet authors stay in the sample");
  assert.equal(evaluate([...busy, ...quiet.map(a => ({ ...a, checkRounds: 1 }))], afterRound, 70_000).ready, false, "every-round authors stay in the sample");
  // Only quiet authors and no round yet: keep waiting. After a finished post-activation round with nothing due: ready.
  assert.equal(evaluate(quiet, waitSchedule({ nextStartAt: at(20_000) }), 30_000).ready, false);
  assert.equal(evaluate(quiet, afterRound, 70_000).reason, "quiet_authors_not_due");
  assert.equal(evaluate(quiet, { ...afterRound, lastStatus: "error" }, 70_000).ready, false);
}
console.log("Owned readiness restart: scheduled waits pass only for a restarted, waiting, fresh reader; stops and sessions stay fatal; deferred quiet authors leave the sample.");
