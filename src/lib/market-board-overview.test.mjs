import assert from "node:assert/strict";
import { aggregateWinRate, rankMovers, signalGrade, summarizeBoardRows } from "./market-board-overview.ts";

assert.equal(signalGrade(3), "S");
assert.equal(signalGrade(4), "S");
assert.equal(signalGrade(2), "A");
assert.equal(signalGrade(1), "B");
assert.equal(signalGrade(0), null);
assert.equal(signalGrade(undefined), null);
assert.equal(signalGrade(Number.NaN), null);

const card = (side, level) => ({ focus: { side, level } });
const summary = summarizeBoardRows([card("LONG", 3), card("SHORT", 2), card("SHORT", 1), card("LONG", 3)]);
assert.deepEqual(summary, { total: 4, up: 2, down: 2, grades: { S: 2, A: 1, B: 1 } });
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
