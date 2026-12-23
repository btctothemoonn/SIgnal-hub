// PM #100: the first round of a new worker process keeps the activity tiers it had before the restart.
// Each test file runs in a fresh process, so the first cycle here is "the first round after a restart".
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initXPipelineDb, upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";
import { getXOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { initXOwnedReaderStateDb } from "./x-owned-reader-state.ts";
import { runXOwnedReaderCycle } from "./x-owned-reader-cycle.ts";
import { restoreXOwnedReaderSchedule } from "./x-owned-reader-schedule.ts";

const interval = 960000;
const env = { X_OWNED_READER_ACTIVITY_TIERS: "true", X_OWNED_READER_ENABLED: "true", X_OWNED_READER_SESSION_DB: "/private/session.db", X_OWNED_READER_COOLDOWN_FILE: "/private/cooldown.json", X_OWNED_READER_INTERVAL_MS: String(interval), X_OWNED_READER_USERNAMES: "busy,quiet,never" };
const config = getXOwnedReaderConfig(env);
const start = Date.parse("2026-12-22T10:00:00Z");
const db = new DatabaseSync(":memory:"); initXPipelineDb(db); initXOwnedReaderStateDb(db);

function post(username, id, createdAt) {
  const feedItem = { id, text: "post " + id, createdAt, username, displayName: username, profileUrl: `https://x.com/${username}`, userAvatar: "", tweetUrl: `https://x.com/${username}/status/${id}`, hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null, origin: "watch", queryLabel: "test", translation: null, contentSource: "owned-reader", contentComplete: true };
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: username, displayName: username, createdAt, profileUrl: feedItem.profileUrl, remark: "owned-reader", feedItem }, db);
}
for (let index = 0; index < 30; index++) post("busy", String(1990000000000000000n + BigInt(index)), new Date(start - index * 3 * 60 * 60_000).toISOString());
post("quiet", "1980000000000000001", new Date(start - 3 * 24 * 60 * 60_000).toISOString());

// State left by the previous process: both authors were checked one interval ago; "never" was never checked.
const previous = new Date(start - interval).toISOString();
for (const name of ["busy", "quiet"]) {
  db.prepare("insert into x_owned_reader_state(username_key,username,covered_through_at,last_attempt_at,last_successful_check_at,status,updated_at) values(?,?,?,?,?,'complete',?)")
    .run(name, name, previous, previous, previous, previous);
}

async function round(nowMs, respond = "complete") {
  let seen = [];
  const result = await runXOwnedReaderCycle({ accounts: ["busy", "quiet", "never"], config, db, nowMs, clock: () => nowMs, auditEvidenceProvider: async () => ({ healthy: false, monitored: [], tweetIds: [] }), bridgeRunner: async (task, _config, onEvent) => {
    seen = task.accounts.map(account => account.username).sort();
    if (respond === "rate_limited") {
      await onEvent({ version: 1, runId: task.runId, type: "paused", reason: "rate_limited", nextRetryAt: new Date(nowMs + 5 * 60_000).toISOString() });
      await onEvent({ version: 1, runId: task.runId, type: "cycle_complete", requests: 1 });
      return;
    }
    for (const account of task.accounts) await onEvent({ version: 1, runId: task.runId, type: "account_complete", username: account.username, userId: String(account.username.length), complete: true, throughAt: account.throughAt, checkedAt: new Date(nowMs).toISOString(), pages: 1, accepted: 0, quarantined: 0, reason: null, coverageKind: "posts-and-quotes", replyCoverageComplete: true, replyReason: null, subscriberContentExcluded: 0, subscriberExcludedTweetIds: [] });
    await onEvent({ version: 1, runId: task.runId, type: "cycle_complete", requests: task.accounts.length });
  } });
  return { result, seen };
}

// First round of this process, rate limited by X: still only the authors that are due (no full re-read).
let outcome = await round(start, "rate_limited");
assert.deepEqual(outcome.seen, ["busy", "never"], "the first round after a restart defers the quiet author");
assert.equal(outcome.result.deferredQuiet, 1);
assert.equal(outcome.result.status, "paused");
db.prepare("update x_owned_reader_control set paused=0 where id=1").run();

// The next round after the cooldown keeps the tiers too (the old code re-read everyone until a full round succeeded).
outcome = await round(start + interval);
assert.deepEqual(outcome.seen, ["busy", "never"], "a failed first round does not turn later rounds into full reads");
assert.equal(outcome.result.deferredQuiet, 1);

// The quiet author comes back on its own third round.
outcome = await round(start + 2 * interval);
assert.deepEqual(outcome.seen, ["busy", "quiet"]);

// A round cut off by the restart: the author it never finished reads up to now next time, not up to the cut-off.
{
  const cut = new DatabaseSync(":memory:"); initXPipelineDb(cut); initXOwnedReaderStateDb(cut);
  const cutAt = new Date(start - 30_000).toISOString(); const earlier = new Date(start - interval).toISOString(); const backlog = new Date(start - 2 * interval).toISOString();
  const insert = cut.prepare("insert into x_owned_reader_state(username_key,username,covered_through_at,pending_through_at,last_attempt_at,last_successful_check_at,status,updated_at) values(?,?,?,?,?,?,?,?)");
  insert.run("busy", "busy", earlier, cutAt, cutAt, earlier, "connecting", cutAt);
  insert.run("quiet", "quiet", backlog, backlog, cutAt, backlog, "connecting", cutAt);
  let windows = {};
  const now = start + interval;
  // The restarted worker marks the cut-off round when it starts (daemon mode only).
  assert.equal(restoreXOwnedReaderSchedule(cut, start).interruptedAt, cutAt);
  await runXOwnedReaderCycle({ accounts: ["busy", "quiet"], config, db: cut, nowMs: now, clock: () => now, auditEvidenceProvider: async () => ({ healthy: false, monitored: [], tweetIds: [] }), bridgeRunner: async (task, _config, onEvent) => {
    windows = Object.fromEntries(task.accounts.map(account => [account.username, [account.fromAt, account.throughAt]]));
    await onEvent({ version: 1, runId: task.runId, type: "cycle_complete", requests: 0 });
  } });
  assert.deepEqual(windows.busy, [new Date(Date.parse(earlier) - 15 * 60_000).toISOString(), new Date(now).toISOString()], "the cut-off window is read through now");
  assert.equal(windows.quiet[1], backlog, "an older backlog window keeps its end");
  cut.close();
}
db.close();
console.log("Owned reader restart tiers: the first round after a restart and the rounds after a failed first round keep activity tiers.");
