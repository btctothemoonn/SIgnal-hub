import assert from "node:assert/strict";
import { aggregateWinRate, rankMovers, signalGrade, summarizeBoardRows } from "./market-board-overview.ts";

assert.equal(signalGrade(3), "S");
assert.equal(signalGrade(4), "S");
assert.equal(signalGrade(2), "A");
assert.equal(signalGrade(1), "B");
assert.equal(signalGrade(0), null);
assert.equal(signalGrade(undefined), null);
assert.equal(signalGrade(Number.NaN), null);

const special = (type, side, level) => ({ focus: { kind: "special", event: { type, side, level } } });
const summary = summarizeBoardRows([
  special("volatility", "LONG", 3),
  special("volatility", "SHORT", 2),
  special("volatility", "SHORT", 1),
  special("short_squeeze", "LONG", 3),
  { focus: { kind: "startup" } },
  { focus: { kind: "weakening" } },
]);
assert.deepEqual(summary, {
  total: 6, special: 4, up: 1, down: 2, squeeze: 1, startup: 1, weakening: 1,
  grades: { S: 2, A: 1, B: 1 },
});
assert.deepEqual(summarizeBoardRows([]).grades, { S: 0, A: 0, B: 0 });

const rates = [
  { horizons: { "1h": { wins: 6, settled: 10 }, "4h": { wins: 1, settled: 2 } } },
  { horizons: { "1h": { wins: 3, settled: 5 }, "4h": { wins: 0, settled: 0 } } },
];
assert.deepEqual(aggregateWinRate(rates, "1h"), { wins: 9, settled: 15, rate: 0.6 });
assert.deepEqual(aggregateWinRate(rates, "24h"), { wins: 0, settled: 0, rate: null });

const tickers = [
  { symbol: "BTCUSDT", price: 1, pct24h: 1.8 },
  { symbol: "PEPEUSDT", price: 1, pct24h: 21.6 },
  { symbol: "ORDIUSDT", price: 1, pct24h: -17.3 },
  { symbol: "NOPEUSDT", price: 1, pct24h: 90 },
  { symbol: "NULLUSDT", price: 1, pct24h: null },
];
assert.deepEqual(
  rankMovers(tickers, ["BTCUSDT", "PEPEUSDT", "ORDIUSDT", "NULLUSDT"], 2).map(t => t.symbol),
  ["PEPEUSDT", "ORDIUSDT"],
  "ineligible and missing moves are excluded, strongest absolute move first",
);

console.log("ok - market board overview summaries, grades, pooled win rate and movers");
