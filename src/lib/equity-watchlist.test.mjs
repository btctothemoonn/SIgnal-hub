import assert from "node:assert/strict";
import {
  ASIA_WATCH_SYMBOLS, US_TOP20_BY_MARKET_CAP, US_WATCH_SYMBOLS, US_WATCHLIST, WATCH_CATEGORIES,
  ASIA_LEVERAGED, UNFOLDED_LEVERAGED, asiaWatchSymbols, usWatchSymbols, watchInfo,
} from "./equity-watchlist.ts";
import { LEVERAGED } from "./market-equities.ts";

// Every category is on the board's order list, and no ticker sits in two categories.
assert.deepEqual(Object.keys(US_WATCHLIST).sort(), [...WATCH_CATEGORIES].sort());
const all = WATCH_CATEGORIES.flatMap(c => US_WATCHLIST[c].map(([t]) => t));
assert.equal(new Set(all).size, all.length, "no duplicates");
// 107 AI + 28 edge + INTW + ANT + 8 top-20 non-AI = 145 listed EQUITY contracts, plus STX (no contract yet).
assert.equal(US_WATCH_SYMBOLS.size, 146);

// The owner's calls: kept and removed names.
for (const t of ["INTC", "STX", "WDC", "INTW", "ANT", "MSTR", "SPCX", "IONQ", "WEN", "LLY", "BRKB", "JPM", "V", "WMT", "XOM", "JNJ", "ABBV"]) assert.ok(US_WATCH_SYMBOLS.has(`${t}USDT`), t);
for (const t of ["SONY", "TTWO", "MP", "USAR", "RUM", "EIDO", "SPY", "COST", "NFLX", "UVXY", "GME", "MA"]) assert.ok(!US_WATCH_SYMBOLS.has(`${t}USDT`), t);
// The top 20 by market cap are all kept, except those with no Binance contract.
for (const t of US_TOP20_BY_MARKET_CAP.tickers) assert.equal(US_WATCH_SYMBOLS.has(`${t}USDT`), !US_TOP20_BY_MARKET_CAP.noContract.includes(t), t);

// INTW folds into INTC; leveraged products take their stock's category.
assert.deepEqual(LEVERAGED.INTWUSDT, { base: "INTCUSDT", multiple: 2 });
assert.equal(watchInfo("SOXLUSDT").category, "ETF");
assert.equal(watchInfo("NVDLUSDT").category, "AI 芯片");
assert.equal(watchInfo("SKUUUSDT").category, "存储 HBM/DRAM");
assert.equal(watchInfo("CSOPSKHYNIX2LUSDT").category, "存储 HBM/DRAM");
assert.deepEqual(watchInfo("SKHYNIXUSDT"), { name: "SK海力士", category: "存储 HBM/DRAM" });
assert.deepEqual(watchInfo("COSTUSDT"), { name: "COST", category: "其他" }, "an unlisted holding falls to 其他");

// The board takes listed names plus holdings; removed names are dropped unless held.
assert.deepEqual(usWatchSymbols(["NVDAUSDT", "SONYUSDT", "COSTUSDT", "STXXUSDT"], new Set(["COSTUSDT"])), ["NVDAUSDT", "COSTUSDT", "STXXUSDT"]);
assert.ok(ASIA_WATCH_SYMBOLS.has("ANTHROPICUSDT"));
assert.deepEqual(asiaWatchSymbols(["SKHYNIXUSDT", "TENCENTUSDT", "XIAOMIUSDT"], new Set(["XIAOMIUSDT"])), ["SKHYNIXUSDT", "XIAOMIUSDT"]);

console.log("ok - equity watchlist");

// Every watchlist name labelled as leveraged or inverse is either folded or listed as unfolded, so none shows up
// as its own row on the day-change ranking.
for (const category of WATCH_CATEGORIES) for (const [ticker, name] of US_WATCHLIST[category]) {
  if (!/\d+(\.\d+)?x|反向|杠杆/.test(name)) continue;
  const symbol = `${ticker}USDT`;
  assert.ok(symbol in LEVERAGED || symbol in ASIA_LEVERAGED || UNFOLDED_LEVERAGED.has(symbol), `${symbol} (${name}) must be folded or unfolded-leveraged`);
}
