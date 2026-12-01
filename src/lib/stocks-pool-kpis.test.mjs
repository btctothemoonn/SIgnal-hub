import assert from "node:assert/strict";
import { hasMeasuredSevenDay, isLiveQuote, STOCKS_LIVE_QUOTE_MAX_AGE_MS, summarizeStocksPool } from "./stocks-pool-kpis.ts";

const now = Date.parse("2026-12-01T06:19:00.000Z");
const fresh = new Date(now - 5 * 60_000).toISOString();
const monthOld = new Date(now - 30 * 24 * 3_600_000).toISOString();
const stock = (ticker, day, week, opts = {}) => ({ ticker, market: {
  dayChangePct: day, sevenDayChangePct: week, earningsStatus: opts.earnings ?? "watch",
  source: opts.source ?? "live", freshness: opts.freshness ?? "realtime",
  candlesSource: opts.candles ?? "live", updatedAt: opts.updatedAt ?? fresh,
} });

assert.equal(isLiveQuote(stock("A", 1, 1), now), true);
assert.equal(isLiveQuote(stock("B", 1, 1, { source: "mock" }), now), false);
assert.equal(isLiveQuote(stock("C", 1, 1, { freshness: "mock" }), now), false);
assert.equal(isLiveQuote(stock("D", 1, 1, { updatedAt: monthOld }), now), false, "month-old browser cache is not live");
assert.equal(isLiveQuote(stock("E", 1, 1, { updatedAt: new Date(now - STOCKS_LIVE_QUOTE_MAX_AGE_MS - 1).toISOString() }), now), false);
assert.equal(isLiveQuote(stock("F", 1, 1, { updatedAt: "" }), now), false, "quotes without a timestamp are not live");
assert.equal(hasMeasuredSevenDay(stock("G", 1, 0, { candles: "mock" })), false, "missing candles leave a 0 placeholder");

// Codex 2026-12-01 14:19 CST: 33 live quotes, no candles -> every 7-day value was 0.
const noCandles = Array.from({ length: 33 }, (_, i) => stock(i ? `T${i}` : "NVDA", i < 28 ? 1 : -1, 0, { candles: "mock" }));
const noCandleSummary = summarizeStocksPool(noCandles, now);
assert.equal(noCandleSummary.up, 28);
assert.equal(noCandleSummary.down, 5);
assert.equal(noCandleSummary.strongest, null, "no measured 7-day data -> no strongest");
assert.equal(noCandleSummary.weakest, null, "no measured 7-day data -> no weakest");

// Stale browser cache must not count as live.
const stale = summarizeStocksPool(noCandles.map(s => ({ ...s, market: { ...s.market, updatedAt: monthOld } })), now);
assert.equal(stale.live, 0);
assert.equal(stale.staleLive, 33);
assert.equal(stale.up, 0);

const mixed = summarizeStocksPool([
  stock("NVDA", 1.2, 8.5, { earnings: "upcoming" }),
  stock("TSM", -0.4, 2.1, { earnings: "recent" }),
  stock("AMD", 0, -3.2),
  stock("NOCANDLE", 2, 0, { candles: "mock" }),
  stock("MOCK", 9, 40, { earnings: "upcoming", source: "mock" }),
], now);
assert.equal(mixed.live, 4);
assert.equal(mixed.measuredSevenDay, 3);
assert.deepEqual(mixed.strongest, { ticker: "NVDA", pct: 8.5 });
assert.deepEqual(mixed.weakest, { ticker: "AMD", pct: -3.2 });
assert.equal(mixed.upcomingEarnings, 2);

const single = summarizeStocksPool([stock("ONLY", 1, 4)], now);
assert.deepEqual(single.strongest, { ticker: "ONLY", pct: 4 });
assert.equal(single.weakest, null, "one measured stock is not shown as both extremes");

console.log("ok - stocks pool KPIs ignore stale caches and unmeasured 7-day changes");
