import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { evaluateOwnedReaderReadiness } from "../../scripts/owned-reader-readiness.mjs";
import { summarizeXOwnedReaderCoverage } from "./system-health.ts";
import { getXOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { runXOwnedReaderCycle } from "./x-owned-reader-cycle.ts";
import { getXAccountCoverageSnapshot, pauseXOwnedReader } from "./x-owned-reader-state.ts";
import { initXPipelineDb, getXPipelineHealth } from "./x-pipeline-store.ts";

const start = Date.parse("2026-10-04T00:00:00Z");
const hour = 3600000;
const iso = h => new Date(start + h * hour).toISOString();
function fixture(t, settings = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  initXPipelineDb(db);
  const env = { X_OWNED_READER_ENABLED: "true", X_OWNED_READER_SESSION_DB: "/unused/session",
    X_OWNED_READER_COOLDOWN_FILE: "/unused/cooldown", X_OWNED_READER_USERNAMES: "alice,bob", ...settings };
  const config = getXOwnedReaderConfig(env);
  const coverage = (h, names = ["alice"]) => getXAccountCoverageSnapshot(names, db, env, start + h * hour);
  const tasks = [];
  async function run(h, outcome, names = ["alice"]) {
    const nowMs = start + h * hour;
    return runXOwnedReaderCycle({ db, config, accounts: names, nowMs, clock: () => nowMs,
      bridgeRunner: async (task, _, emit) => {
        tasks.push(task.accounts);
        const base = { version: 1, runId: task.runId };
        for (const a of task.accounts) {
          const result = a.username === "alice" ? outcome : null;
          if (result === "no_budget") continue;
          const missing = result === "not_found";
          const unavailable = ["protected", "not_found", "unknown"].includes(result);
          await emit({ ...base, type: "account_complete", username: a.username,
            ...(missing ? {} : { userId: a.username === "alice" ? "7" : "8" }),
            checkedAt: iso(h), throughAt: a.throughAt, pages: missing ? 0 : 1,
            accepted: 0, quarantined: 0, complete: !result,
            reason: unavailable ? "account_unavailable" : result,
            ...(unavailable ? { unavailableReason: result } : {}),
            coverageKind: "posts-and-quotes", replyCoverageComplete: !result, replyReason: result ? "reply_page_budget_unavailable" : null });
        }
        await emit({ ...base, type: "cycle_complete" });
      } });
  }
  return { db, tasks, run, coverage };
}

test("unavailable author keeps the checkpoint and retries only with spare budget, then catches up", async t => {
  const { db, tasks, run, coverage } = fixture(t);
  await run(0, null);
  const unavailable = await run(1, "protected");
  assert.equal(unavailable.status, "live");
  assert.equal(unavailable.completed, 0);
  assert.equal(unavailable.incomplete, 0);
  assert.equal(getXPipelineHealth("owned-reader", db).status, "live");
  await run(6, "protected");
  assert.equal(tasks.length, 2);
  const snap = coverage(6);
  const a = snap.accounts[0];
  assert.equal(a.reason, "account_unavailable");
  assert.equal(a.unavailableSinceAt, iso(1));
  assert.equal(a.unavailableReason, "protected");
  assert.equal(a.nextRetryAt, iso(7));
  assert.equal(a.coveredThroughAt, iso(0));
  assert.equal(a.lastSuccessfulCheckAt, iso(0));
  assert.equal(a.structuralIsolated, false);
  assert.equal(snap.counts.unavailable, 1);
  assert.equal(snap.counts.stale + snap.counts.incomplete + snap.counts.structuralIncomplete, 0);
  assert.equal(snap.counts.covered, 0);
  const health = summarizeXOwnedReaderCoverage({ snapshot: snap });
  assert.equal(health.status, "ok");
  assert.match(health.detail, /@alice/);
  assert.match(health.detail, /受保护/);
  assert.match(health.detail, /10-04/);
  assert.equal(evaluateOwnedReaderReadiness(snap, iso(2)).reason, "account_unavailable");
  await run(7, "unknown", ["alice","bob"]);
  assert.deepEqual(tasks.at(-1).map(a => [a.username,a.purpose]), [["bob",undefined],["alice","retry"]]);
  assert.equal(coverage(7).accounts[0].unavailableSinceAt, iso(1));
  const noBudget = await run(13, "no_budget", ["alice","bob"]);
  assert.equal(noBudget.status, "live");
  assert.equal(coverage(13).accounts[0].reason, "account_unavailable");
  await run(14, null);
  assert.equal(tasks.at(-1)[0].fromAt, "2026-10-03T23:45:00.000Z");
  assert.equal(tasks.at(-1)[0].throughAt, iso(14));
  const recovered = coverage(14).accounts[0];
  assert.equal(recovered.coveredThroughAt, iso(14));
  assert.equal(recovered.unavailableSinceAt, null);
  assert.equal(recovered.nextRetryAt, null);
  assert.equal(recovered.status, "complete");
});

test("first lookup can be unavailable without inventing a user ID, and preserves expired gaps", async t => {
  const { tasks, run, coverage } = fixture(t, { X_OWNED_READER_UNAVAILABLE_RETRY_MS: String(60 * hour) });
  await run(0, "not_found");
  assert.equal(coverage(0).accounts[0].nextRetryAt, iso(60));
  await run(50, "not_found");
  assert.equal(tasks.length, 1, "48h expiry must not override backoff");
  await run(60, null);
  assert.equal(tasks.at(-1)[0].userId, undefined);
  assert.equal(tasks.at(-1)[0].fromAt, iso(12));
  const a = coverage(60).accounts[0];
  assert.equal(a.coveredThroughAt, iso(60));
  assert.equal(a.historyGapFromAt, iso(-48));
  assert.equal(a.historyGapThroughAt, iso(12));
});

test("unavailable authors do not mask broken timelines or authentication pauses", async t => {
  const { run, db, coverage } = fixture(t, { X_OWNED_READER_STRUCTURAL_ISOLATE_AFTER: "1" });
  await run(0, "timeline_structure_unrecognized");
  assert.equal(coverage(0).accounts[0].structuralIsolated, true);
  assert.equal(summarizeXOwnedReaderCoverage({snapshot: coverage(0)}).status, "warning");
  await run(6, "unknown");
  assert.equal(coverage(6).accounts[0].structuralIsolated, false);
  pauseXOwnedReader("rate_limited", iso(8), db, start + 7 * hour);
  assert.equal(summarizeXOwnedReaderCoverage({snapshot: coverage(7)}).status, "ok");
  assert.equal(coverage(7).accounts[0].nextRetryAt, iso(12));
  pauseXOwnedReader("login_or_access_challenge", null, db, start + 7 * hour);
  assert.equal(summarizeXOwnedReaderCoverage({snapshot: coverage(7)}).status, "error");
  assert.equal(evaluateOwnedReaderReadiness(coverage(7), iso(5)).fatal, true);
});

test("unavailable and normal authors remain separate during cooldown and after a broken recheck", async t => {
  const { run, coverage, db } = fixture(t);
  await run(0, "protected", ["alice", "bob"]);
  await run(5, "protected", ["alice", "bob"]);
  pauseXOwnedReader("rate_limited", iso(5.1), db, start + 5 * hour);
  const mixed = coverage(5, ["alice","bob"]);
  assert.equal(mixed.counts.unavailable, 1);
  assert.equal(mixed.counts.cooling, 1);
  const health = summarizeXOwnedReaderCoverage({ snapshot: mixed });
  assert.equal(health.status, "ok");
  assert.equal(health.updatedAt, iso(5));
  assert.equal(evaluateOwnedReaderReadiness(mixed, iso(4)).reason, "rate_limited_cooldown");
  await run(6, "timeline_structure_unrecognized");
  const a = coverage(6).accounts[0];
  assert.equal(a.unavailableSinceAt, null);
  assert.equal(a.incompleteCount, 1);
  assert.equal(a.structuralIncomplete, true);
  assert.equal(a.coveredThroughAt, null);
  assert.equal(summarizeXOwnedReaderCoverage({ snapshot: coverage(6) }).status, "warning");
});

test("a foreign author or a paused GraphQL response cannot pass as an unavailable target", async t => {
  const { run, coverage, db } = fixture(t);
  await run(0, null);
  await run(1, "author_mismatch");
  const mismatch = coverage(1);
  assert.equal(mismatch.counts.unavailable, 0);
  assert.equal(mismatch.accounts[0].nextRetryAt, null);
  assert.equal(mismatch.accounts[0].coveredThroughAt, iso(0));
  assert.equal(mismatch.accounts[0].structuralIncomplete, false);
  assert.equal(summarizeXOwnedReaderCoverage({ snapshot: mismatch }).status, "warning");
  assert.equal(evaluateOwnedReaderReadiness(mismatch, iso(1)).ready, false);

  pauseXOwnedReader("unexpected_api_response", iso(2), db, start + hour);
  const paused = coverage(1);
  assert.equal(paused.accounts[0].reason, "unexpected_api_response");
  assert.equal(summarizeXOwnedReaderCoverage({ snapshot: paused }).status, "error");
  assert.equal(evaluateOwnedReaderReadiness(paused, iso(1)).ready, false);
});
