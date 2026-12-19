import assert from "node:assert/strict";
import { parseNewsMarketSymbol } from "./news-terminal-client.ts";

assert.equal(parseNewsMarketSymbol(" solusdt "), "SOL");
assert.equal(parseNewsMarketSymbol("1000PEPEUSDT"), "1000PEPE");
assert.equal(parseNewsMarketSymbol("eth"), "ETH");
assert.equal(parseNewsMarketSymbol(["SOL", "ETH"]), undefined);
assert.equal(parseNewsMarketSymbol("SOL/USDT"), undefined);
import {
  mergeNewsItems,
  chartNewsMarkers,
  formatNewsPrice,
  tradeConfirmationKey,
  newsPriceMinMove,
  newsExecutionSymbol,
  normalizeNewsOrder,
  tradeAmountPresets,
  tradeAvailable,
} from "./news-terminal-client.ts";

const small = tradeAmountPresets(20, 4303.81, 5);
assert.equal(small.capped, true);
assert.deepEqual(small.fixed, []);
assert.deepEqual(small.percentages, [
  { percent: 25, amount: 5 },
  { percent: 50, amount: 10 },
  { percent: 75, amount: 15 },
  { percent: 100, amount: 20 },
]);
const standard = tradeAmountPresets(500, 500, 3);
assert.deepEqual(standard.fixed, [50, 100, 200]);
assert.deepEqual(standard.percentages.map(p => p.amount), [125, 250, 375, 500]);
const raised = tradeAmountPresets(5000, 4303.81, 5);
assert.deepEqual(raised.fixed, [50, 100, 200, 500]);
assert.deepEqual(raised.percentages.map(p => p.amount), [1250, 2500, 3750, 5000]);
assert.deepEqual(tradeAmountPresets(5000, 4303.81, 1).percentages.map(p => p.amount), [1075, 2151, 3227, 4303]);
const limitedByBalance = tradeAmountPresets(500, 4.9, 2);
assert.equal(limitedByBalance.capped, false);
assert.deepEqual(limitedByBalance.percentages.map(p => p.amount), [2, 4, 7, 9]);
assert.deepEqual(tradeAmountPresets(20, 0.6, 2).percentages, [{ percent: 100, amount: 1 }]);
for (const balance of [0, -1, NaN, 0.1]) {
  assert.deepEqual(tradeAmountPresets(20, balance, 5).percentages, []);
}

const item = (id, ts) => ({ id, publishedAt: ts });
assert.deepEqual(
  mergeNewsItems([item("old", 10)], [item("new", 20), item("old", 10)]).map(
    (x) => x.id,
  ),
  ["new", "old"],
);
assert.equal(
  mergeNewsItems(
    [],
    Array.from({ length: 600 }, (_, i) => item(String(i), i)),
  ).length,
  500,
);
assert.deepEqual(
  chartNewsMarkers(
    [
      { ...item("1", 1700000040000), score: 80, coins: [{ symbol: "BTC" }] },
      { ...item("2", 1700000050000), score: 90, coins: [{ symbol: "BTC" }] },
      { ...item("3", 1700000050000), score: 50, coins: [{ symbol: "BTC" }] },
    ],
    "BTC",
    [{ time: 1700000000 }, { time: 1700000060 }],
  ).map((m) => ({ time: m.time, text: m.text })),
  [{ time: 1700000000, text: "新闻 ×2" }],
);
assert.equal(formatNewsPrice(null), "--");
assert.equal(formatNewsPrice(0.00000123), "0.00000123");
assert.equal(newsPriceMinMove(150), .001);
assert.equal(newsPriceMinMove(.00000123), 1e-10);
assert.equal(newsExecutionSymbol("1000PEPEUSDT", "binance"), "1000PEPE");
assert.equal(newsExecutionSymbol("kPEPE", "hyperliquid"), "kPEPE");
assert.equal(newsExecutionSymbol("xyz:NVDA", "hyperliquid"), "xyz:NVDA");
assert.equal(newsExecutionSymbol("龙虾USDT", "binance"), "龙虾");
assert.equal(newsExecutionSymbol("XAUUSDT", "binance"), "XAU");
assert.equal(tradeAvailable({ availableBalance: 850, availableByDex: { "": 800, xyz: 50 } }, "hyperliquid", "xyz:NVDA"), 50, "xyz margin is its own");
assert.equal(tradeAvailable({ availableBalance: 850, availableByDex: { "": 800, xyz: 50 } }, "hyperliquid", "BTC"), 800);
assert.equal(tradeAvailable({ availableBalance: 850, availableByDex: { "": 800 } }, "hyperliquid", "xyz:NVDA"), null, "unknown dex balance never borrows the native one");
assert.equal(tradeAvailable({ availableBalance: 900, availableByDex: null }, "binance", "NVDA"), 900);
const close = normalizeNewsOrder({ type: "market", reduceOnly: true, limitPrice: 1, stopLossPct: 3, takeProfitPct: 5 });
assert.equal(close.limitPrice, undefined);
assert.equal(close.stopLossPct, undefined);
assert.equal(close.takeProfitPct, undefined);
assert.notEqual(
  tradeConfirmationKey({
    venue: "binance",
    symbol: "BTC",
    side: "buy",
    notional: 200,
  }),
  tradeConfirmationKey({
    venue: "hyperliquid",
    symbol: "BTC",
    side: "buy",
    notional: 200,
  }),
);
assert.notEqual(
  tradeConfirmationKey({
    venue: "binance",
    symbol: "BTC",
    side: "buy",
    notional: 200,
  }),
  tradeConfirmationKey({
    venue: "binance",
    symbol: "BTC",
    side: "sell",
    notional: 200,
  }),
);
console.log(
  "ok - news client merge, candle markers, tiny prices and exact order confirmation",
);

// PM #79 r1: the xyz dex prefix survives search, prefs and position jumps.
{
  const { normalizeNewsSymbol, newsPositionSymbol, NEWS_SYMBOL_INPUT } = await import("./news-terminal-client.ts");
  assert.equal(normalizeNewsSymbol(" xyz:stx "), "xyz:STX");
  assert.equal(normalizeNewsSymbol("XYZ:stx"), "xyz:STX");
  assert.equal(normalizeNewsSymbol("stx"), "STX");
  assert.equal(normalizeNewsSymbol("龙虾"), "龙虾");
  assert.equal(parseNewsMarketSymbol("xyz:stx"), "xyz:STX");
  assert.equal(parseNewsMarketSymbol("STXUSDT"), "STX");
  assert.equal(parseNewsMarketSymbol("flx:STX"), undefined);
  assert.equal(newsPositionSymbol("xyz:STX", "hyperliquid"), "xyz:STX", "a stock position never opens the STX coin chart");
  assert.equal(newsPositionSymbol("kPEPE", "hyperliquid"), "PEPE");
  assert.equal(newsPositionSymbol("STX", "hyperliquid"), "STX");
  assert.equal(newsPositionSymbol("1000PEPE", "binance"), "1000PEPE");
  assert.ok(NEWS_SYMBOL_INPUT.test("xyz:STX") && !NEWS_SYMBOL_INPUT.test("xyz:stx"));
  const { parseNewsMarketVenue } = await import("./news-terminal-client.ts");
  assert.equal(parseNewsMarketVenue("hyperliquid"), "hyperliquid");
  assert.equal(parseNewsMarketVenue(" BINANCE "), "binance");
  assert.equal(parseNewsMarketVenue("bybit"), undefined);
  assert.equal(parseNewsMarketVenue(["hyperliquid"]), undefined);
}
