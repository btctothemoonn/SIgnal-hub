import assert from "node:assert/strict";
import test from "node:test";
import { simulateLaReader } from "./x-reader-la.ts";

const fromAt = "2026-01-01T00:00:00Z";
const throughAt = "2026-01-02T00:00:00Z";
const alpha = { username: "alpha", userId: "7", fromAt, throughAt };
const beta = { ...alpha, username: "beta", userId: "8" };
const idle = { readerRunning: false, lockHeld: false, coolingDown: false };
const doctor = {
  type: "doctor", protocolVersion: 1, sdkVersion: "0.20.1", sessionAvailable: true,
  coolingDown: false, nextRetryAt: null,
};
const endDoctor = { type: "cycle_complete", requests: 0, completedAccounts: 0 };
const endRead = { type: "cycle_complete", requests: 3, completedAccounts: 1 };
const tweet = {
  type: "tweet", account: { username: "alpha", userId: "7" },
  feedItem: {
    id: "123", text: "fixture", username: "alpha", displayName: "Alpha", createdAt: fromAt,
    profileUrl: "https://x.com/alpha", tweetUrl: "https://x.com/alpha/status/123", userAvatar: "",
    hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null,
    origin: "watch", contentComplete: true, contentSource: "owned-reader", queryLabel: "owned-reader / full",
  },
  evidence: {
    entryId: "tweet-123", entryType: "TimelineTimelineItem", selection: "standalone",
    tweetId: "123", userId: "7", pinned: false,
  },
};
const done = {
  type: "account_complete", username: "alpha", userId: "7", throughAt, checkedAt: throughAt,
  complete: true, pages: 1, accepted: 1, quarantined: 0, reason: null, coverageKind: "posts-and-quotes",
  replyCoverageComplete: false, replyReason: "reply_focal_unverified",
};
const retry = "2099-01-01T00:00:00Z";
const success = [tweet, done, endRead];

function replay({
  accounts = [alpha], preflight = [doctor, endDoctor], read = success,
  doctorExit = 0, readExit = 0, localState = () => idle,
} = {}) {
  const calls = [];
  const result = simulateLaReader({
    enabled: true, accounts, localState,
    transport(task) {
      calls.push(task);
      const checking = task.mode === "doctor";
      return {
        exit: checking ? doctorExit : readExit,
        events: (checking ? preflight : read).map(event => ({ version: 1, runId: task.runId, ...event })),
      };
    },
  });
  return { result, calls };
}

function stopped({ result, calls }, reason, attempts = 2, nextRetryAt = null) {
  assert.equal(calls.length, attempts);
  assert.deepEqual(result, { status: "stopped", reason, nextRetryAt, coverage: [], uniqueTweets: 0 });
}

test("off by default, even before checking local state", () => {
  let checks = 0;
  const result = simulateLaReader({ localState() { checks++; } });
  assert.equal(result.reason, "disabled");
  assert.equal(checks, 0);
});

test("distinct path-free tasks with fixed budgets, independent reply coverage and no body in summary", () => {
  const { result, calls } = replay({ accounts: [{ ...alpha, command: "ignored", sessionDbPath: "ignored" }] });
  const [first, second] = calls;
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(first, {
    version: 1, runId: first.runId, mode: "doctor", minIntervalMs: 2000,
    maxRequests: 0, deadlineMs: 10000, maxPages: 0, accounts: [],
  });
  assert.deepEqual(second, {
    version: 1, runId: second.runId, minIntervalMs: 2000,
    maxRequests: 80, deadlineMs: 180000, maxPages: 5, accounts: [alpha],
  });
  assert.deepEqual(result, {
    status: "complete", reason: null, nextRetryAt: null, uniqueTweets: 1,
    coverage: [{ username: "alpha", throughAt, replyCoverageComplete: false }],
  });
});

test("reject empty, duplicate, ambiguous or oversized windows before transport", () => {
  for (const accounts of [[], [alpha, alpha], [alpha, { ...beta, userId: "7" }],
    [{ ...alpha, fromAt: throughAt }], [{ ...alpha, fromAt: "2025-12-20T00:00:00Z" }]]) {
    stopped(replay({ accounts }), "protocol_invalid", 0);
  }
});

test("running reader, held lock and cooldown stop before either task", () => {
  for (const key of Object.keys(idle)) {
    for (const after of [0, 1]) {
      let checks = 0;
      const localState = () => checks++ < after ? idle : { ...idle, [key]: true };
      stopped(replay({ localState }), key === "coolingDown" ? "session_cooldown" : "in_progress", after);
    }
  }
});

test("doctor requires v1, pinned SDK, one active session and a clean terminal", () => {
  for (const [patch, reason] of [
    [{ protocolVersion: 2 }, "protocol_invalid"], [{ version: 2 }, "protocol_invalid"],
    [{ sdkVersion: "0.21.0" }, "sdk_unavailable"], [{ sessionAvailable: false }, "session_unavailable"],
    [{ nextRetryAt: undefined }, "protocol_invalid"],
  ]) stopped(replay({ preflight: [{ ...doctor, ...patch }, endDoctor] }), reason, 1);
  stopped(replay({ preflight: [doctor] }), "bridge_missing_completion", 1);
  for (const preflight of [[endDoctor], [doctor, doctor, endDoctor], [doctor, { ...endDoctor, requests: 1 }]]) {
    stopped(replay({ preflight }), "protocol_invalid", 1);
  }
});

test("doctor ok cannot override indefinite cooldown or a retry timestamp alone", () => {
  for (const patch of [{ coolingDown: true }, { nextRetryAt: retry }, { coolingDown: true, nextRetryAt: retry }]) {
    stopped(replay({ preflight: [{ ...doctor, ok: true, ...patch }, endDoctor] }),
      "session_cooldown", 1, patch.nextRetryAt ?? null);
  }
});

test("timeout, interruption and missing terminal discard tentative completions", () => {
  for (const [exit, reason] of [["timeout", "bridge_timeout"], ["interrupted", "bridge_interrupted"], [1, "bridge_interrupted"]]) {
    stopped(replay({ doctorExit: exit }), reason, 1);
    stopped(replay({ readExit: exit }), reason);
  }
  stopped(replay({ read: [tweet, done] }), "bridge_missing_completion");
});

test("NoAccountError follows the SDK exception path, exits 0 and discards even earlier coverage without retry", () => {
  const reason = "network_error_paused";
  for (const completed of [false, true]) {
    const read = [
      ...(completed ? [tweet, done] : []),
      { type: "paused", reason, nextRetryAt: retry },
      { type: "error", reason: "library_or_network_error" },
      { type: "cycle_complete", requests: completed ? 3 : 0, completedAccounts: completed ? 1 : 0, reason },
    ];
    stopped(replay({ accounts: [alpha, beta], readExit: 0, read }), reason, 2, retry);
  }
});

test("an explicit login challenge pauses indefinitely even when the bridge exits 0", () => {
  const reason = "login_or_access_challenge";
  stopped(replay({ read: [
    tweet, done, { type: "paused", reason, nextRetryAt: null }, { ...endRead, reason },
  ] }), reason);
  stopped(replay({ read: [{ type: "error", reason: "sensitive fixture" }, endRead] }), "bridge_failed");
});

test("429 pause wins over completed author and the next preflight checks cooldown again", () => {
  const paused = { type: "paused", reason: "rate_limited", nextRetryAt: retry };
  stopped(replay({ read: [tweet, done, paused, endRead] }), "rate_limited", 2, retry);
  stopped(replay({ preflight: [{ ...doctor, coolingDown: true, nextRetryAt: retry }, endDoctor] }),
    "session_cooldown", 1, retry);
});

test("only optional reply exhaustion can accompany a successful primary cycle", () => {
  const reason = "request_budget_reached";
  const read = [tweet, { ...done, replyReason: reason }, { ...endRead, requests: 80, reason }];
  assert.deepEqual(replay({ read }).result, replay().result);
  stopped(replay({ accounts: [alpha, beta], read }), "protocol_invalid");
  stopped(replay({ read: [tweet, done, { ...endRead, reason: "rate_limited" }] }), "protocol_invalid");
});

test("duplicate IDs count once, conflicting owners or missing accepted tweets invalidate coverage", () => {
  assert.deepEqual(replay({ read: [tweet, ...success] }).result, replay().result);
  const conflicting = {
    ...tweet, account: { username: "beta", userId: "8" }, evidence: { ...tweet.evidence, userId: "8" },
    feedItem: { ...tweet.feedItem, username: "beta", tweetUrl: "https://x.com/beta/status/123" },
  };
  stopped(replay({ accounts: [alpha, beta], read: [tweet, conflicting, done, endRead] }), "protocol_invalid");
  stopped(replay({ read: [done, endRead] }), "protocol_invalid");
});

test("zero tweets requires explicit window completion", () => {
  const empty = replay({ read: [{ ...done, accepted: 0 }, endRead] }).result;
  assert.equal(empty.status, "complete");
  assert.equal(empty.uniqueTweets, 0);
  assert.equal(empty.coverage.length, 1);
  const missing = replay({ read: [{ ...endRead, completedAccounts: 0 }] }).result;
  assert.equal(missing.status, "incomplete");
  assert.deepEqual(missing.coverage, []);
});

test("explicitly incomplete or missing authors never advance", () => {
  const partial = { ...done, username: "beta", userId: "8", accepted: 0, complete: false, reason: "page_limit_reached" };
  for (const read of [success, [tweet, done, partial, endRead]]) {
    const { result } = replay({ accounts: [alpha, beta], read });
    assert.equal(result.status, "incomplete");
    assert.deepEqual(result.coverage, replay().result.coverage);
  }
});

test("an optional v1 total cannot replace individual author confirmations", () => {
  const end = { type: "cycle_complete", requests: 3 };
  const { result } = replay({ accounts: [alpha, beta], read: [tweet, done, end] });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.coverage, replay().result.coverage);
});

test("reject foreign runs, late events, duplicate completion and budget violations", () => {
  for (const read of [
    [{ ...tweet, runId: "other" }, done, endRead], [tweet, done, tweet, endRead], [...success, endRead],
    [tweet, done, done, endRead], [tweet, { ...done, pages: 6 }, endRead], [tweet, done, { ...endRead, requests: 81 }],
    [tweet, done, { ...endRead, completedAccounts: 0 }], [tweet, done, { ...endRead, requests: 0 }],
  ]) stopped(replay({ read }), "protocol_invalid");
});
