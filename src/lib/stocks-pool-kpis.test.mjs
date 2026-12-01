import assert from "node:assert/strict";
import { isLiveQuote, summarizeStocksPool } from "./stocks-pool-kpis.ts";

const stock = (ticker, day, week, earningsStatus = "watch", source = "live", freshness = "realtime") =>
  ({ ticker, market: { dayChangePct: day, sevenDayChangePct: week, earningsStatus, source, freshness } });

assert.equal(isLiveQuote(stock("A", 1, 1)), true);
assert.equal(isLiveQuote(stock("B", 1, 1, "watch", "mock")), false);
assert.equal(isLiveQuote(stock("C", 1, 1, "watch", "live", "mock")), false);

const summary = summarizeStocksPool([
  stock("NVDA", 1.2, 8.5, "upcoming"),
  stock("TSM", -0.4, 2.1, "recent"),
  stock("AMD", 0, -3.2),
  stock("MOCK", 9, 40, "upcoming", "mock"),
]);
assert.deepEqual(summary, {
  total: 4, live: 3, up: 1, down: 1, upcomingEarnings: 2, recentEarnings: 1,
  strongest: { ticker: "NVDA", pct: 8.5 }, weakest: { ticker: "AMD", pct: -3.2 },
});
assert.deepEqual(summarizeStocksPool([]).strongest, null);

console.log("ok - stocks pool KPIs count only live quotes and summarize earnings windows");
