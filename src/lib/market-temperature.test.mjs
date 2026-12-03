import assert from "node:assert/strict";
import { TEMPERATURE_RULES, btcTrend, closedCloses, marketBreadth, parseCmcDominance } from "./market-temperature.ts";

const H = 3_600_000, D = 24 * H;
const T0 = Date.parse("2026-10-01T00:00:00Z");

// Only closed bars count: the day (or hour) still running is dropped.
const kline = (open, close) => [open, "0", "0", "0", String(close), "0", open + D - 1];
assert.deepEqual(closedCloses([kline(T0 + D, 2), kline(T0, 1), kline(T0 + 2 * D, 3)], D, T0 + 2 * D + H), [[T0, 1], [T0 + D, 2]]);
assert.deepEqual(closedCloses([["x", "1"], kline(T0, -1)], D, T0 + 2 * D), [], "bad rows are skipped");

// BTC: 60 completed days closing at 100..159, then the hourly price at the latest closed hour.
const daily = Array.from({ length: 60 }, (_, i) => [T0 + i * D, 100 + i]);
const lastHour = T0 + 60 * D + 5 * H;
const hourly = Array.from({ length: 169 }, (_, i) => [lastHour - (168 - i) * H, 150 + i * 0.1]);
const trend = btcTrend(daily, hourly);
assert.equal(trend.price, 150 + 168 * 0.1);
assert.equal(trend.sma50, (110 + 159) / 2, "the last 50 completed days");
assert.equal(trend.sma20, (140 + 159) / 2);
assert.ok(Math.abs(trend.change24hPct - 100 * (trend.price / (150 + 144 * 0.1) - 1)) < 1e-9);
assert.ok(Math.abs(trend.change7dPct - 100 * (trend.price / 150 - 1)) < 1e-9);
// The day containing the latest hour is not complete yet, so it never enters the average.
assert.equal(btcTrend([...daily, [T0 + 60 * D, 1_000]], hourly).sma50, trend.sma50);
assert.equal(btcTrend(daily.slice(0, 30), hourly).sma50, null, "fewer than 50 days");
assert.equal(btcTrend(daily, []), null);

// Breadth: share of stored coins above their close 7 days (and 24 hours) ago, at one hour.
const hourMs = T0 + 10 * D;
const series = new Map();
for (let i = 0; i < 40; i++) {
  const up = i < 30;
  series.set(`C${i}USDT`, [
    { hourMs: hourMs - TEMPERATURE_RULES.breadthHours * H, close: 10 },
    { hourMs: hourMs - 24 * H, close: i < 10 ? 12 : 9 },
    { hourMs, close: up ? 11 : 9 },
  ]);
}
series.set("NEWUSDT", [{ hourMs, close: 5 }]);
series.set("GONEUSDT", [{ hourMs: hourMs - H, close: 5 }]);
const breadth = marketBreadth(series, hourMs);
assert.deepEqual([breadth.coins, breadth.up7d, breadth.pct7d], [40, 30, 75], "coins without a close 7 days ago, or now, are left out");
assert.deepEqual([breadth.coins24h, breadth.up24h], [40, 20]);
assert.equal(marketBreadth(new Map([...series].slice(0, 20)), hourMs), null, "fewer than 30 coins");

// Dominance from CoinMarketCap global metrics.
const dominance = parseCmcDominance({ data: { btc_dominance: 56.62, eth_dominance: 10.15, btc_dominance_24h_percentage_change: -1.8, last_updated: "2026-12-03T13:48:59.999Z" } }, 0);
assert.deepEqual(dominance, { btcPct: 56.62, ethPct: 10.15, btcChange24hPct: -1.8, updatedAt: "2026-12-03T13:48:59.999Z" });
assert.throws(() => parseCmcDominance({ status: { error_message: "plan" } }, 0), /no BTC dominance/);
console.log("ok - market temperature: BTC trend, breadth and dominance");
