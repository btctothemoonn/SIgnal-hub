import assert from "node:assert/strict";
import test from "node:test";
import { buildProbePush } from "./altcoin-probe-worker.ts";
import { openMarketSignalsStore } from "./market-signals.ts";

test("probe outbox deduplicates amount changes within a case and tag", () => {
  const store = openMarketSignalsStore(":memory:");
  const now = Date.UTC(2026, 11, 9);
  const card = { id: "EDEN-1", symbol: "EDEN", tag: "项目方充值", amountTokens: 100, headline: "headline", verdict: "verdict", path: [] };
  try {
    store.queueWatchCoinPush(buildProbePush(card, now));
    store.queueWatchCoinPush(buildProbePush({ ...card, amountTokens: 101 }, now));
    store.queueWatchCoinPush(buildProbePush({ ...card, tag: "大户充值" }, now));
    assert.deepEqual(store.readAfter(0, 10).map(row => row.event.title), ["EDEN 尽调：项目方充值", "EDEN 尽调：大户充值"]);
  } finally {
    store.close();
  }
});
