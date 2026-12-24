import assert from "node:assert/strict";
import {
  ASIA_WATCH_SYMBOLS, US_TOP20_BY_MARKET_CAP, US_WATCH_SYMBOLS, US_WATCHLIST, WATCH_CATEGORIES,
  ASIA_LEVERAGED, STANDALONE_LEVERAGED, UNFOLDED_LEVERAGED, asiaWatchSymbols, usWatchSymbols, watchInfo,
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
// Standalone leveraged products keep their own name/category and are not folded into ANT.
assert.deepEqual(watchInfo("ANUUUSDT"), { name: "Anthropic 2x", category: "AI 软件" });
assert.deepEqual(watchInfo("ANDDUSDT"), { name: "Anthropic 反向 2x", category: "AI 软件" });
assert.ok(STANDALONE_LEVERAGED.has("ANUUUSDT") && STANDALONE_LEVERAGED.has("ANDDUSDT"));
// STXXUSDT tracks 1x Seagate ordinary shares on Binance (Nasdaq: STX), not a leveraged ETF.
assert.deepEqual(watchInfo("STXXUSDT"), { name: "希捷", category: "硬盘" });
assert.ok(!("STXXUSDT" in LEVERAGED) && !UNFOLDED_LEVERAGED.has("STXXUSDT") && !STANDALONE_LEVERAGED.has("STXXUSDT"));
// Verified names and owner-approved categories (2026-12-24).
assert.deepEqual(watchInfo("DAMDUSDT"), { name: "AMD 反向 2x", category: "ETF" });
assert.ok(UNFOLDED_LEVERAGED.has("DAMDUSDT"));
assert.deepEqual(watchInfo("QNTXUSDT"), { name: "Quantinuum", category: "量子" });
for (const [ticker, name, category] of [
  ["AGPU", "Axe Compute", "云厂商"],
  ["SHAZ", "SharonAI", "云厂商"],
  ["LYTE", "Roundhill 光通信 ETF", "网络光模块"],
  ["KSTR", "科创50 ETF", "ETF"],
  ["ZCSH", "灰度 Zcash ETF", "加密股"],
  ["CYPH", "Cypherpunk ZEC 财库", "加密股"],
  ["FWDI", "Forward SOL 财库", "加密股"],
  ["BNC", "BNB Standard 财库", "加密股"],
  ["USDEX", "StablecoinX ENA 财库", "加密股"],
  ["SECZ", "Securitize", "加密股"],
  ["BOT", "RoboStrategy 机器人", "其他"],
  ["CRML", "Critical Metals", "其他"],
  ["BBX", "黑莓", "其他"],
  ["BSP", "Bending Spoons", "其他"],
  ["WEN", "温迪汉堡", "其他"],
]) assert.deepEqual(watchInfo(`${ticker}USDT`), { name, category }, ticker);

// The board takes listed names plus holdings; removed names are dropped unless held.
assert.deepEqual(usWatchSymbols(["NVDAUSDT", "SONYUSDT", "COSTUSDT", "STXXUSDT"], new Set(["COSTUSDT"])), ["NVDAUSDT", "COSTUSDT", "STXXUSDT"]);
assert.ok(ASIA_WATCH_SYMBOLS.has("ANTHROPICUSDT"));
assert.deepEqual(asiaWatchSymbols(["SKHYNIXUSDT", "TENCENTUSDT", "XIAOMIUSDT"], new Set(["XIAOMIUSDT"])), ["SKHYNIXUSDT", "XIAOMIUSDT"]);

console.log("ok - equity watchlist");

// Every watchlist name labelled as leveraged or inverse must belong to exactly one explicit leveraged bucket:
// folded (LEVERAGED / ASIA_LEVERAGED), unfolded-hidden (UNFOLDED_LEVERAGED), or standalone-shown (STANDALONE_LEVERAGED).
for (const symbol of STANDALONE_LEVERAGED) {
  assert.ok(!(symbol in LEVERAGED) && !UNFOLDED_LEVERAGED.has(symbol), `${symbol} must not sit in multiple leveraged sets`);
}
for (const symbol of UNFOLDED_LEVERAGED) {
  assert.ok(!(symbol in LEVERAGED), `${symbol} must not sit in both LEVERAGED and UNFOLDED_LEVERAGED`);
}
for (const category of WATCH_CATEGORIES) for (const [ticker, name] of US_WATCHLIST[category]) {
  if (!/\d+(\.\d+)?x|反向|杠杆/.test(name)) continue;
  const symbol = `${ticker}USDT`;
  assert.ok(
    symbol in LEVERAGED || symbol in ASIA_LEVERAGED || UNFOLDED_LEVERAGED.has(symbol) || STANDALONE_LEVERAGED.has(symbol),
    `${symbol} (${name}) must be folded, unfolded-leveraged, or standalone-leveraged`,
  );
}
