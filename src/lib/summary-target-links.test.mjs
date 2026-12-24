import assert from "node:assert/strict";
import { test } from "node:test";
import { createEqnMarketClient } from "./eqn-news-market.ts";
import {
  extractSummaryTargetCandidates,
  resolveSummaryTargetMarket,
  withSummaryTargetSymbols,
} from "./summary-target-links.ts";

const BINANCE_METADATA = [
  { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "ETHUSDT", baseAsset: "ETH", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "SOLUSDT", baseAsset: "SOL", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "DOGEUSDT", baseAsset: "DOGE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "MEMEUSDT", baseAsset: "MEME", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "GASUSDT", baseAsset: "GAS", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "PEOPLEUSDT", baseAsset: "PEOPLE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "WLDUSDT", baseAsset: "WLD", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "STXUSDT", baseAsset: "STX", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "1000PEPEUSDT", baseAsset: "1000PEPE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "龙虾USDT", baseAsset: "龙虾", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "NVDAUSDT", baseAsset: "NVDA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "TSLAUSDT", baseAsset: "TSLA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "ONUSDT", baseAsset: "ON", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "GOOGLUSDT", baseAsset: "GOOGL", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "AAPLUSDT", baseAsset: "AAPL", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "BABAUSDT", baseAsset: "BABA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "METAUSDT", baseAsset: "META", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "BRKBUSDT", baseAsset: "BRKB", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "JNJUSDT", baseAsset: "JNJ", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "KLACUSDT", baseAsset: "KLAC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "TSMUSDT", baseAsset: "TSM", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SKHYNIXUSDT", baseAsset: "SKHYNIX", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SAMSUNGUSDT", baseAsset: "SAMSUNG", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SAMSUNGEMUSDT", baseAsset: "SAMSUNGEM", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "XAUUSDT", baseAsset: "XAU", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SETTLINGUSDT", baseAsset: "SETTLING", quoteAsset: "USDT", marginAsset: "USDT", status: "SETTLING", contractType: "PERPETUAL" },
];

const HYPERLIQUID_MAIN = [{ name: "BTC" }, { name: "STX" }, { name: "HYPE" }, { name: "kPEPE" }, { name: "DELIST", isDelisted: true }];
const HYPERLIQUID_XYZ = [{ name: "xyz:NVDA" }, { name: "xyz:COHR" }, { name: "xyz:STX" }, { name: "xyz:GOLD" }];
const HYPERLIQUID_ALL = [...HYPERLIQUID_MAIN, ...HYPERLIQUID_XYZ];

function makeSnapshot(stocks, crypto) {
  return {
    success: true,
    status: "cached",
    configured: true,
    period: {
      key: "signals-12h",
      scope: "12h",
      audience: "signals",
      inputBudgetVersion: 4,
      signalContentVersion: 4,
      label: "最近 12 小时",
      startAt: "2026-12-18T00:00:00Z",
      endAt: "2026-12-18T12:00:00Z",
      timeZone: "Asia/Shanghai",
    },
    generatedAt: "2026-12-18T12:00:00Z",
    model: "test-model",
    itemCount: 10,
    sourceCounts: { telegram: 2, x: 8 },
    summary: {
      headline: "测试总结",
      stocks,
      crypto,
      authors: [],
      consensus: [],
      risks: [],
      watchlist: [],
    },
    error: null,
  };
}

test("extractSummaryTargetCandidates respects section boundaries, explicit xyz: prefixes, and #79 symbol spellings", () => {
  // Stocks section always scopes candidates with xyz: TradFi prefix.
  assert.deepEqual(extractSummaryTargetCandidates("NVDA（英伟达）", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("COHR（Coherent）", "stocks"), ["xyz:COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("COHR (Coherent)", "stocks"), ["xyz:COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("xyz:STX", "stocks"), ["xyz:STX"]);
  assert.deepEqual(extractSummaryTargetCandidates("xyz:stx", "stocks"), ["xyz:STX"]);
  assert.deepEqual(extractSummaryTargetCandidates("xyz:NVDA（英伟达）", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("希捷（xyz:STX）", "stocks"), ["xyz:STX"]);
  assert.deepEqual(extractSummaryTargetCandidates("希捷", "stocks"), ["xyz:STX", "xyz:STXX"]);
  assert.deepEqual(extractSummaryTargetCandidates("三星电子（SAMSUNGEM）", "stocks"), ["xyz:SAMSUNGEM"]);
  assert.deepEqual(extractSummaryTargetCandidates("英伟达（NVDA）", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("英伟达（NVIDIA）", "stocks"), ["xyz:NVIDIA", "xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("NVIDIA", "stocks"), ["xyz:NVIDIA", "xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("TSMC", "stocks"), ["xyz:TSMC", "xyz:TSM"]);
  assert.deepEqual(extractSummaryTargetCandidates("HOYA（苹果供应商）", "stocks"), ["xyz:HOYA"]);

  // Crypto section keeps bare crypto tickers, supports kPEPE / 1000PEPE / 龙虾, and rejects explicit xyz:.
  assert.deepEqual(extractSummaryTargetCandidates("BTC（比特币）", "crypto"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("WLD", "crypto"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("$WLD", "crypto"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("BTC/USDT（比特币）", "crypto"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("1000PEPE（佩佩）", "crypto"), ["PEPE"]);
  assert.deepEqual(extractSummaryTargetCandidates("kPEPE", "crypto"), ["PEPE"]);
  assert.deepEqual(extractSummaryTargetCandidates("kPEPE（佩佩）", "crypto"), ["PEPE"]);
  assert.deepEqual(extractSummaryTargetCandidates("龙虾", "crypto"), ["龙虾"]);
  assert.deepEqual(extractSummaryTargetCandidates("龙虾USDT", "crypto"), ["龙虾"]);
  assert.deepEqual(extractSummaryTargetCandidates("比特币 (BTC)", "crypto"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("世界币（WLD）", "crypto"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("xyz:STX", "crypto"), []);
  assert.deepEqual(extractSummaryTargetCandidates("希捷（xyz:STX）", "crypto"), []);
});

test("extractSummaryTargetCandidates resolves full-name Chinese/company aliases and rejects partial mentions", () => {
  assert.deepEqual(extractSummaryTargetCandidates("英伟达", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("辉达", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("英偉達", "stocks"), ["xyz:NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("台积电", "stocks"), ["xyz:TSM"]);
  assert.deepEqual(extractSummaryTargetCandidates("特斯拉", "stocks"), ["xyz:TSLA"]);
  assert.deepEqual(extractSummaryTargetCandidates("美光", "stocks"), ["xyz:MU"]);
  assert.deepEqual(extractSummaryTargetCandidates("苹果", "stocks"), ["xyz:AAPL"]);
  assert.deepEqual(extractSummaryTargetCandidates("苹果公司", "stocks"), ["xyz:AAPL"]);
  assert.deepEqual(extractSummaryTargetCandidates("微软", "stocks"), ["xyz:MSFT"]);
  assert.deepEqual(extractSummaryTargetCandidates("SK海力士", "stocks"), ["xyz:SKHYNIX"]);
  assert.deepEqual(extractSummaryTargetCandidates("SK 海力士", "stocks"), ["xyz:SKHYNIX"]);
  assert.deepEqual(extractSummaryTargetCandidates("微策略", "stocks"), ["xyz:MSTR"]);
  assert.deepEqual(extractSummaryTargetCandidates("超微半导体", "stocks"), ["xyz:AMD"]);
  assert.deepEqual(extractSummaryTargetCandidates("超微", "stocks"), ["xyz:SMCI"]);
  assert.deepEqual(extractSummaryTargetCandidates("Coherent", "stocks"), ["xyz:COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("现货黄金", "stocks"), ["xyz:XAU"]);
  assert.deepEqual(extractSummaryTargetCandidates("黄金", "stocks"), ["xyz:XAU"]);

  // English primary names for Chinese-labeled stocks (both word orders & standalone).
  for (const label of [
    "Alphabet（谷歌）",
    "Alphabet（Google）",
    "谷歌（Alphabet）",
    "Google（Alphabet）",
    "Alphabet",
    "Google",
    "谷歌",
  ]) {
    assert.deepEqual(extractSummaryTargetCandidates(label, "stocks"), ["xyz:GOOGL"], label);
  }
  assert.deepEqual(extractSummaryTargetCandidates("ALPHABET", "stocks"), ["xyz:ALPHABET", "xyz:GOOGL"]);
  assert.deepEqual(extractSummaryTargetCandidates("Meta Platforms", "stocks"), ["xyz:META"]);
  assert.deepEqual(extractSummaryTargetCandidates("Meta Platforms（Meta）", "stocks"), ["xyz:META"]);
  assert.deepEqual(extractSummaryTargetCandidates("Berkshire", "stocks"), ["xyz:BRKB"]);
  assert.deepEqual(extractSummaryTargetCandidates("Berkshire Hathaway（伯克希尔）", "stocks"), ["xyz:BRKB"]);
  assert.deepEqual(extractSummaryTargetCandidates("伯克希尔（Berkshire Hathaway）", "stocks"), ["xyz:BRKB"]);
  assert.deepEqual(extractSummaryTargetCandidates("Amazon（亚马逊）", "stocks"), ["xyz:AMZN"]);
  assert.deepEqual(extractSummaryTargetCandidates("Broadcom（博通）", "stocks"), ["xyz:AVGO"]);
  assert.deepEqual(extractSummaryTargetCandidates("Micron（美光）", "stocks"), ["xyz:MU"]);
  assert.deepEqual(extractSummaryTargetCandidates("Intel（英特尔）", "stocks"), ["xyz:INTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("Qualcomm（高通）", "stocks"), ["xyz:QCOM"]);
  assert.deepEqual(extractSummaryTargetCandidates("Oracle（甲骨文）", "stocks"), ["xyz:ORCL"]);
  assert.deepEqual(extractSummaryTargetCandidates("Alibaba（阿里巴巴）", "stocks"), ["xyz:BABA"]);
  assert.deepEqual(extractSummaryTargetCandidates("Seagate（希捷）", "stocks"), ["xyz:STX"]);
  assert.deepEqual(extractSummaryTargetCandidates("Western Digital（西部数据）", "stocks"), ["xyz:WDC"]);
  assert.deepEqual(extractSummaryTargetCandidates("SanDisk（闪迪）", "stocks"), ["xyz:SNDK"]);
  assert.deepEqual(extractSummaryTargetCandidates("Corning（康宁）", "stocks"), ["xyz:GLW"]);
  assert.deepEqual(extractSummaryTargetCandidates("Cisco（思科）", "stocks"), ["xyz:CSCO"]);
  assert.deepEqual(extractSummaryTargetCandidates("Supermicro（超微）", "stocks"), ["xyz:SMCI"]);
  assert.deepEqual(extractSummaryTargetCandidates("Dell（戴尔）", "stocks"), ["xyz:DELL"]);
  assert.deepEqual(extractSummaryTargetCandidates("Vertiv（维谛）", "stocks"), ["xyz:VRT"]);
  assert.deepEqual(extractSummaryTargetCandidates("Eli Lilly（礼来）", "stocks"), ["xyz:LLY"]);
  assert.deepEqual(extractSummaryTargetCandidates("Walmart（沃尔玛）", "stocks"), ["xyz:WMT"]);
  assert.deepEqual(extractSummaryTargetCandidates("JPMorgan（摩根大通）", "stocks"), ["xyz:JPM"]);
  assert.deepEqual(extractSummaryTargetCandidates("ExxonMobil（埃克森美孚）", "stocks"), ["xyz:XOM"]);
  assert.deepEqual(extractSummaryTargetCandidates("Johnson & Johnson（强生）", "stocks"), ["xyz:JNJ"]);
  assert.deepEqual(extractSummaryTargetCandidates("KLA", "stocks"), ["xyz:KLA", "xyz:KLAC"]);
  assert.deepEqual(extractSummaryTargetCandidates("SK Hynix（SK海力士）", "stocks"), ["xyz:SKHYNIX"]);
  assert.deepEqual(extractSummaryTargetCandidates("Samsung Electronics", "stocks"), ["xyz:SAMSUNG"]);
  assert.deepEqual(extractSummaryTargetCandidates("MediaTek（联发科）", "stocks"), ["xyz:MEDIATEK"]);
  assert.deepEqual(extractSummaryTargetCandidates("Foxconn（鸿海）", "stocks"), ["xyz:FOXCONN"]);

  assert.deepEqual(extractSummaryTargetCandidates("比特币", "crypto"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("以太坊", "crypto"), ["ETH"]);
  assert.deepEqual(extractSummaryTargetCandidates("Hyperliquid", "crypto"), ["HYPE"]);

  // Partial mentions, leveraged descriptions, stopwords, multi-target or sector headings never match.
  for (const [label, section] of [
    ["", "stocks"],
    ["英伟达供应商", "stocks"],
    ["英伟达 2x", "stocks"],
    ["英伟达合作方", "stocks"],
    ["英伟达供应链", "stocks"],
    ["Alphabet供应商", "stocks"],
    ["Alphabet 2x", "stocks"],
    ["Alphabet生态", "stocks"],
    ["Alphabet / Meta", "stocks"],
    ["NVDA & AMD", "stocks"],
    ["Alphabet", "crypto"],
    ["Google", "crypto"],
    ["Meta Platforms", "crypto"],
    ["Berkshire", "crypto"],
    ["Seagate", "crypto"],
    ["特斯拉概念", "stocks"],
    ["泡泡玛特", "stocks"],
    ["泡泡玛特（9992.HK）", "stocks"],
    ["Bitget", "crypto"],
    ["NVDA / AMD", "stocks"],
    ["BTC、ETH", "crypto"],
    ["比特币生态", "crypto"],
    ["AI", "stocks"],
    ["AI（人工智能）", "stocks"],
    ["ETF", "stocks"],
    ["半导体 ETF", "stocks"],
    ["Trading Strategy", "stocks"],
  ]) {
    assert.deepEqual(
      extractSummaryTargetCandidates(label, section),
      [],
      `expected no candidate for ${section}:${JSON.stringify(label)}`,
    );
  }
});

test("resolveSummaryTargetMarket isolates stocks (TradFi xyz:) from same-named crypto coins and honors venue", () => {
  const both = { binance: BINANCE_METADATA, hyperliquid: HYPERLIQUID_ALL };

  // Dual-listed STX: Binance has STX coin, Hyperliquid has STX coin + xyz:STX stock.
  assert.deepEqual(resolveSummaryTargetMarket("希捷", "stocks", both), { symbol: "xyz:STX", venue: "hyperliquid" });
  assert.deepEqual(resolveSummaryTargetMarket("Seagate（希捷）", "stocks", both), { symbol: "xyz:STX", venue: "hyperliquid" });
  assert.deepEqual(resolveSummaryTargetMarket("STX", "stocks", both), { symbol: "xyz:STX", venue: "hyperliquid" });
  assert.deepEqual(resolveSummaryTargetMarket("xyz:STX", "stocks", both), { symbol: "xyz:STX", venue: "hyperliquid" });
  assert.deepEqual(resolveSummaryTargetMarket("STX", "crypto", both), { symbol: "STX", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("xyz:STX", "crypto", both), null);

  // Coin-only STX (no TradFi STX anywhere): stocks "希捷", "Seagate" and "STX" must stay plain text.
  const coinOnly = {
    binance: BINANCE_METADATA,
    hyperliquid: HYPERLIQUID_ALL.filter((row) => row.name !== "xyz:STX"),
  };
  assert.equal(resolveSummaryTargetMarket("希捷", "stocks", coinOnly), null);
  assert.equal(resolveSummaryTargetMarket("Seagate", "stocks", coinOnly), null);
  assert.equal(resolveSummaryTargetMarket("STX", "stocks", coinOnly), null);
  assert.deepEqual(resolveSummaryTargetMarket("STX", "crypto", coinOnly), { symbol: "STX", venue: "binance" });

  // English primary names resolve cleanly on Binance TradFi without leaking into crypto.
  for (const label of ["Alphabet（谷歌）", "Alphabet（Google）", "谷歌（Alphabet）", "Google（Alphabet）", "Alphabet", "ALPHABET", "ALPHABET（谷歌）", "ALPHABET（Google）", "ALPHABET（GOOGL）"]) {
    assert.deepEqual(resolveSummaryTargetMarket(label, "stocks", both), { symbol: "xyz:GOOGL", venue: "binance" }, label);
  }
  assert.equal(resolveSummaryTargetMarket("Alphabet（谷歌）", "crypto", both), null);

  // Explicit parenthetical code takes precedence (case-insensitively) over company aliases and never falls back across share classes.
  const googCaseVariants = [
    "ALPHABET（GOOG）",
    "Alphabet（GOOG）",
    "alphabet（GOOG）",
    "ALPHABET（goog）",
    "Alphabet（GooG）",
    "GOOGLE（GOOG）",
    "GOOG（ALPHABET）",
    "ALPHABET（xyz:goog）",
  ];
  for (const label of googCaseVariants) {
    assert.deepEqual(extractSummaryTargetCandidates(label, "stocks"), ["xyz:GOOG"], label);
    assert.equal(resolveSummaryTargetMarket(label, "stocks", both), null, `${label} must stay plain text when GOOG has no contract`);
  }
  const withGoog = {
    binance: [
      ...BINANCE_METADATA,
      { symbol: "GOOGUSDT", baseAsset: "GOOG", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
    ],
    hyperliquid: HYPERLIQUID_ALL,
  };
  const googOnly = {
    binance: [{ symbol: "GOOGUSDT", baseAsset: "GOOG", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" }],
    hyperliquid: [],
  };
  for (const label of googCaseVariants) {
    assert.deepEqual(resolveSummaryTargetMarket(label, "stocks", withGoog), { symbol: "xyz:GOOG", venue: "binance" }, label);
    assert.deepEqual(resolveSummaryTargetMarket(label, "stocks", googOnly), { symbol: "xyz:GOOG", venue: "binance" }, label);
  }
  assert.deepEqual(resolveSummaryTargetMarket("NVDA（NVIDIA）", "stocks", both), { symbol: "xyz:NVDA", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("NVIDIA（NVDA）", "stocks", both), { symbol: "xyz:NVDA", venue: "binance" });

  // Standalone / prefix dotted exchange-suffix codes (e.g. GOOG.L, xyz:GOOG.L) stay plain text.
  for (const label of ["GOOG.L", "xyz:GOOG.L", "GOOG.L（Alphabet）", "GOOG.L（ALPHABET）", "goog.l", "GOOG.O", "GOOG-A"]) {
    assert.deepEqual(extractSummaryTargetCandidates(label, "stocks"), [], label);
    assert.equal(resolveSummaryTargetMarket(label, "stocks", both), null, `${label} must stay plain text`);
    assert.equal(resolveSummaryTargetMarket(label, "stocks", withGoog), null, `${label} must stay plain text even with GOOG+GOOGL`);
  }

  // Company name comes first when parentheses hold local exchange codes or ordinary words (not known codes).
  for (const [label, expectedSymbol] of [
    ["SK海力士（000660.KS）", "xyz:SKHYNIX"],
    ["台积电（2330.TW）", "xyz:TSM"],
    ["阿里巴巴（9988.HK）", "xyz:BABA"],
    ["英伟达（nasdaq）", "xyz:NVDA"],
    ["英伟达（NASDAQ）", "xyz:NVDA"],
    ["台积电（adr）", "xyz:TSM"],
    ["台积电（ADR）", "xyz:TSM"],
    ["苹果（Earnings）", "xyz:AAPL"],
    ["苹果（EARNINGS）", "xyz:AAPL"],
    ["Alphabet（GOOG.L）", "xyz:GOOGL"],
    ["ALPHABET（GOOG.L）", "xyz:GOOGL"],
  ]) {
    assert.deepEqual(resolveSummaryTargetMarket(label, "stocks", both), { symbol: expectedSymbol, venue: "binance" }, label);
  }
  assert.equal(resolveSummaryTargetMarket("泡泡玛特（9992.HK）", "stocks", both), null);
  assert.deepEqual(resolveSummaryTargetMarket("比特币（spot）", "crypto", both), { symbol: "BTC", venue: "binance" });

  // Lowercase/mixed-case parenthetical words never hijack company/coin names even when a same-named live contract exists.
  for (const [label, section, expectedSymbol] of [
    ["狗狗币（meme）", "crypto", "DOGE"],
    ["狗狗币（Meme）", "crypto", "DOGE"],
    ["Solana（meme）", "crypto", "SOL"],
    ["以太坊（gas）", "crypto", "ETH"],
    ["以太坊（Gas）", "crypto", "ETH"],
    ["比特币（people）", "crypto", "BTC"],
    ["特斯拉（on）", "stocks", "xyz:TSLA"],
    ["特斯拉（On）", "stocks", "xyz:TSLA"],
    ["苹果（on）", "stocks", "xyz:AAPL"],
  ]) {
    assert.deepEqual(
      resolveSummaryTargetMarket(label, section, both),
      { symbol: expectedSymbol, venue: "binance" },
      `${label} must resolve to company/coin name, not lowercase parenthetical word`,
    );
  }

  // Only original UPPERCASE parenthetical codes match live contracts outside the static watchlist; lowercase/mixed-case do not.
  const withNewListing = {
    binance: [
      ...BINANCE_METADATA,
      { symbol: "NEWIPOUSDT", baseAsset: "NEWIPO", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
    ],
    hyperliquid: HYPERLIQUID_ALL,
  };
  assert.deepEqual(resolveSummaryTargetMarket("英伟达（NEWIPO）", "stocks", withNewListing), { symbol: "xyz:NEWIPO", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("英伟达（newipo）", "stocks", withNewListing), { symbol: "xyz:NVDA", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("英伟达（NewIpo）", "stocks", withNewListing), { symbol: "xyz:NVDA", venue: "binance" });

  // Existing crypto behavior for "希捷（stx）" stays untouched.
  assert.deepEqual(resolveSummaryTargetMarket("希捷（stx）", "crypto", both), { symbol: "STX", venue: "binance" });

  // Dot/hyphen share-class tickers stay pinned to the specified class and never fall back to another share class.
  for (const label of [
    "Berkshire Hathaway（BRK.A）",
    "Berkshire Hathaway（BRK-A）",
    "Berkshire Hathaway（brk.a）",
    "Berkshire Hathaway（Brk-a）",
    "BERKSHIRE HATHAWAY（BRK.A）",
    "BERKSHIRE（BRK.A）",
    "BERKSHIRE（BRK-A）",
    "伯克希尔（BRK.A）",
    "伯克希尔（BRK-A）",
    "BRK.A",
    "BRK-A",
    "BRK.A（伯克希尔 A）",
    "xyz:BRK.A",
  ]) {
    assert.deepEqual(extractSummaryTargetCandidates(label, "stocks"), ["xyz:BRKA"], label);
    assert.equal(resolveSummaryTargetMarket(label, "stocks", both), null, `${label} must not fall back to BRKB`);
  }
  for (const label of [
    "Berkshire Hathaway（BRK.B）",
    "Berkshire Hathaway（BRK-B）",
    "Berkshire Hathaway（brk.b）",
    "BERKSHIRE（BRK.B）",
    "伯克希尔（BRK.B）",
    "BRK.B",
    "BRK-B",
    "BRK.B（伯克希尔 B）",
  ]) {
    assert.deepEqual(extractSummaryTargetCandidates(label, "stocks"), ["xyz:BRKB"], label);
    assert.deepEqual(resolveSummaryTargetMarket(label, "stocks", both), { symbol: "xyz:BRKB", venue: "binance" }, label);
  }
  assert.equal(resolveSummaryTargetMarket("Berkshire Hathaway（BRK.A）", "crypto", both), null);
  assert.equal(resolveSummaryTargetMarket("BRK.A", "crypto", both), null);

  assert.deepEqual(resolveSummaryTargetMarket("Meta Platforms", "stocks", both), { symbol: "xyz:META", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("Berkshire Hathaway（伯克希尔）", "stocks", both), { symbol: "xyz:BRKB", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("Johnson & Johnson（强生）", "stocks", both), { symbol: "xyz:JNJ", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("KLA（科磊）", "stocks", both), { symbol: "xyz:KLAC", venue: "binance" });

  // Stock-only xyz:STX (no crypto STX anywhere): crypto "STX" must stay plain text.
  const stockOnly = {
    binance: BINANCE_METADATA.filter((row) => row.symbol !== "STXUSDT"),
    hyperliquid: [{ name: "xyz:STX" }],
  };
  assert.deepEqual(resolveSummaryTargetMarket("希捷", "stocks", stockOnly), { symbol: "xyz:STX", venue: "hyperliquid" });
  assert.equal(resolveSummaryTargetMarket("STX", "crypto", stockOnly), null);

  // Binance TradFi stock preferred over Hyperliquid when both list it; HL-only carries venue: "hyperliquid".
  assert.deepEqual(resolveSummaryTargetMarket("NVDA（英伟达）", "stocks", both), { symbol: "xyz:NVDA", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("COHR（Coherent）", "stocks", both), { symbol: "xyz:COHR", venue: "hyperliquid" });
  assert.deepEqual(resolveSummaryTargetMarket("Hyperliquid", "crypto", both), { symbol: "HYPE", venue: "hyperliquid" });

  // Explicit parenthetical code wins over Chinese alias; ambiguous bare name degrades when multiple contracts exist.
  assert.deepEqual(resolveSummaryTargetMarket("三星电子（SAMSUNGEM）", "stocks", both), { symbol: "xyz:SAMSUNGEM", venue: "binance" });
  assert.equal(resolveSummaryTargetMarket("三星电子", "stocks", both), null, "ambiguous SAMSUNG vs SAMSUNGEM degrades");
  const singleSamsung = {
    binance: BINANCE_METADATA.filter((row) => row.symbol !== "SAMSUNGEMUSDT"),
    hyperliquid: [],
  };
  assert.equal(
    resolveSummaryTargetMarket("三星电子（SAMSUNGEM）", "stocks", singleSamsung),
    null,
    "explicit missing SAMSUNGEM must not silently fall back to SAMSUNG",
  );
  assert.deepEqual(resolveSummaryTargetMarket("三星电子", "stocks", singleSamsung), { symbol: "xyz:SAMSUNG", venue: "binance" });

  // #79 Han and k-scaled crypto spellings work, while ordinary Han company names in crypto stay unlinked.
  assert.deepEqual(resolveSummaryTargetMarket("龙虾", "crypto", both), { symbol: "龙虾", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("龙虾USDT", "crypto", both), { symbol: "龙虾", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("kPEPE", "crypto", both), { symbol: "PEPE", venue: "binance" });
  assert.deepEqual(resolveSummaryTargetMarket("kPEPE", "crypto", { binance: [], hyperliquid: HYPERLIQUID_ALL }), {
    symbol: "PEPE",
    venue: "hyperliquid",
  });
  assert.equal(resolveSummaryTargetMarket("泡泡玛特", "crypto", both), null);
  assert.equal(resolveSummaryTargetMarket("英伟达", "crypto", both), null);
  assert.equal(resolveSummaryTargetMarket("HOYA", "stocks", both), null);
  assert.equal(resolveSummaryTargetMarket("AGC", "stocks", both), null);
  assert.equal(resolveSummaryTargetMarket("Bitget", "crypto", both), null);
  assert.equal(resolveSummaryTargetMarket("SETTLING", "crypto", both), null);
  assert.equal(resolveSummaryTargetMarket("DELIST", "crypto", both), null);
});

test("withSummaryTargetSymbols keeps same title independent across stocks/crypto and caches metadata for 5 minutes", async () => {
  let clock = 1_766_100_000_000;
  let binanceFetches = 0;
  let hlMainFetches = 0;
  let hlXyzFetches = 0;

  const market = createEqnMarketClient({
    now: () => clock,
    rateLimit: null,
    fetch: async (url, init) => {
      if (String(url).includes("exchangeInfo")) {
        binanceFetches += 1;
        return Response.json({ symbols: BINANCE_METADATA });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") {
        hlXyzFetches += 1;
        return Response.json([{ universe: HYPERLIQUID_XYZ }, HYPERLIQUID_XYZ.map(() => ({ markPx: "100" }))]);
      }
      if (body.type === "metaAndAssetCtxs") {
        hlMainFetches += 1;
        return Response.json([{ universe: HYPERLIQUID_MAIN }, HYPERLIQUID_MAIN.map(() => ({ markPx: "100" }))]);
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    },
  });

  const input = makeSnapshot(
    [
      { target: "NVDA（英伟达）", opinions: [{ author: "Alice", view: "算力强劲" }] },
      { target: "COHR（Coherent）", opinions: [{ author: "Alice", view: "光模块扩产" }] },
      { target: "希捷", opinions: [{ author: "Alice", view: "硬盘景气" }] },
      { target: "STX", opinions: [{ author: "Alice", view: "同名股票" }] },
      { target: "三星电子（SAMSUNGEM）", opinions: [{ author: "Alice", view: "MLCC" }] },
      { target: "英伟达供应商", opinions: [{ author: "Bob", view: "供应链提及" }] },
      { target: "英伟达 2x", opinions: [{ author: "Bob", view: "杠杆提及" }] },
      { target: "HOYA", opinions: [{ author: "Bob", view: "日股无合约" }] },
    ],
    [
      { target: "STX", opinions: [{ author: "Carol", view: "同名币" }] },
      { target: "BTC（比特币）", opinions: [{ author: "Carol", view: "ETF 净流入" }] },
      { target: "Hyperliquid", opinions: [{ author: "Carol", view: "手续费新高" }] },
      { target: "龙虾", opinions: [{ author: "Carol", view: "中文合约" }] },
      { target: "kPEPE", opinions: [{ author: "Carol", view: "缩放合约" }] },
      { target: "Bitget", opinions: [{ author: "Carol", view: "交易所活动" }] },
    ],
  );

  const first = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.deepEqual(
    first.summary.stocks.map((item) => [item.target, item.symbol ?? null, item.venue ?? null]),
    [
      ["NVDA（英伟达）", "xyz:NVDA", null],
      ["COHR（Coherent）", "xyz:COHR", "hyperliquid"],
      ["希捷", "xyz:STX", "hyperliquid"],
      ["STX", "xyz:STX", "hyperliquid"],
      ["三星电子（SAMSUNGEM）", "xyz:SAMSUNGEM", null],
      ["英伟达供应商", null, null],
      ["英伟达 2x", null, null],
      ["HOYA", null, null],
    ],
  );
  assert.deepEqual(
    first.summary.crypto.map((item) => [item.target, item.symbol ?? null, item.venue ?? null]),
    [
      ["STX", "STX", null],
      ["BTC（比特币）", "BTC", null],
      ["Hyperliquid", "HYPE", "hyperliquid"],
      ["龙虾", "龙虾", null],
      ["kPEPE", "PEPE", null],
      ["Bitget", null, null],
    ],
  );
  assert.equal(binanceFetches, 1);
  assert.equal(hlMainFetches, 1);
  assert.equal(hlXyzFetches, 1);

  // Subsequent reads within 5 minutes hit cache with zero network requests (even past HL 15s live TTL).
  clock += 60_000;
  const second = await withSummaryTargetSymbols(input, { market, now: () => clock });
  clock += 180_000;
  const third = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.deepEqual(second.summary.stocks, first.summary.stocks);
  assert.deepEqual(third.summary.crypto, first.summary.crypto);
  assert.equal(binanceFetches, 1);
  assert.equal(hlMainFetches, 1);
  assert.equal(hlXyzFetches, 1);
});

test("withSummaryTargetSymbols shares one cold deadline across both venues and skips waiting on immediate retry", async () => {
  let binanceCalls = 0;
  let hlCalls = 0;
  let releaseBinance;
  let releaseHl;
  const binanceGate = new Promise((resolve) => { releaseBinance = resolve; });
  const hlGate = new Promise((resolve) => { releaseHl = resolve; });

  const market = createEqnMarketClient({
    rateLimit: null,
    fetch: async (url, init) => {
      if (String(url).includes("exchangeInfo")) {
        binanceCalls += 1;
        await binanceGate;
        return Response.json({ symbols: BINANCE_METADATA });
      }
      hlCalls += 1;
      await hlGate;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const rows = body.dex === "xyz" ? HYPERLIQUID_XYZ : HYPERLIQUID_MAIN;
      return Response.json([{ universe: rows }, rows.map(() => ({ markPx: "100" }))]);
    },
  });

  const input = makeSnapshot(
    [{ target: "COHR（Coherent）", opinions: [{ author: "A", view: "v" }] }],
    [{ target: "BTC", opinions: [{ author: "B", view: "v" }] }],
  );

  // Call 1: both venues hang -> total wait bounded by ONE shared 120ms deadline (never 240ms+).
  const start1 = performance.now();
  const first = await withSummaryTargetSymbols(input, { market, waitMs: 120 });
  const elapsed1 = performance.now() - start1;
  assert.equal(first.summary.stocks[0].symbol, undefined);
  assert.equal(first.summary.crypto[0].symbol, undefined);
  assert.ok(elapsed1 < 220, `shared cold deadline must not stack across two venues (took ${elapsed1.toFixed(1)}ms)`);

  // Call 2 immediately after timeout: skips cold wait while in-flight fetches continue warming cache.
  const start2 = performance.now();
  const second = await withSummaryTargetSymbols(input, { market, waitMs: 120 });
  const elapsed2 = performance.now() - start2;
  assert.equal(second.summary.stocks[0].symbol, undefined);
  assert.ok(elapsed2 < 60, `immediate retry after cold timeout must skip waiting (took ${elapsed2.toFixed(1)}ms)`);
  assert.equal(binanceCalls, 1, "in-flight Binance fetch must be reused");

  // Release both hanging fetches -> in-flight tasks populate cache; Call 3 immediately resolves links.
  releaseBinance();
  releaseHl();
  // Let both microtask chains (including HL main -> xyz sequential read) settle.
  for (let i = 0; i < 15; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));

  const start3 = performance.now();
  const third = await withSummaryTargetSymbols(input, { market, waitMs: 120 });
  const elapsed3 = performance.now() - start3;
  assert.ok(elapsed3 < 60, `warmed cache read must be immediate (took ${elapsed3.toFixed(1)}ms)`);
  assert.equal(third.summary.stocks[0].symbol, "xyz:COHR");
  assert.equal(third.summary.stocks[0].venue, "hyperliquid");
  assert.equal(third.summary.crypto[0].symbol, "BTC");
  assert.equal(third.summary.crypto[0].venue, undefined);
  assert.equal(binanceCalls, 1);
  assert.ok(hlCalls >= 1);
});

test("stale cache refresh failures back off for 60s without affecting interactive news/HL 15s quotes", async () => {
  let clock = 1_766_100_000_000;
  let binanceFetches = 0;
  let hlMainFetches = 0;
  let binanceDown = false;

  const market = createEqnMarketClient({
    now: () => clock,
    rateLimit: null,
    fetch: async (url, init) => {
      if (String(url).includes("exchangeInfo")) {
        binanceFetches += 1;
        if (binanceDown) return new Response("down", { status: 503 });
        return Response.json({ symbols: BINANCE_METADATA });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") {
        return Response.json([{ universe: HYPERLIQUID_XYZ }, HYPERLIQUID_XYZ.map(() => ({ markPx: "100" }))]);
      }
      if (body.type === "metaAndAssetCtxs") {
        hlMainFetches += 1;
        return Response.json([{ universe: HYPERLIQUID_MAIN }, HYPERLIQUID_MAIN.map(() => ({ markPx: "100" }))]);
      }
      return Response.json([]);
    },
  });

  const input = makeSnapshot([], [{ target: "BTC", opinions: [{ author: "A", view: "v" }] }]);

  // 1. First read populates Binance metadata.
  const first = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.equal(first.summary.crypto[0].symbol, "BTC");
  assert.equal(binanceFetches, 1);

  // 2. After 5m TTL, Binance starts returning 503; stale read triggers ONE background refresh that fails.
  clock += 300_001;
  binanceDown = true;
  const staleRead = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.equal(staleRead.summary.crypto[0].symbol, "BTC");
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(binanceFetches, 2);

  // 3. Repeated reads every 2 seconds within 60s serve stale rows with ZERO additional exchangeInfo requests.
  for (let i = 0; i < 3; i += 1) {
    clock += 2_000;
    const repeat = await withSummaryTargetSymbols(input, { market, now: () => clock });
    assert.equal(repeat.summary.crypto[0].symbol, "BTC");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(binanceFetches, 2, "failed stale refresh must back off for 60s instead of hitting exchange every read");

  // 4. After 60s backoff expires and Binance recovers, the next read refreshes cleanly.
  clock += 61_000;
  binanceDown = false;
  await withSummaryTargetSymbols(input, { market, now: () => clock });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(binanceFetches, 3);

  // 5. News page Hyperliquid 15s quote refresh stays completely independent of summary's 5m metadataRows TTL.
  await market.resolve({ symbol: "HYPE", venue: "hyperliquid", interval: "1m" });
  assert.equal(hlMainFetches, 1);
  clock += 16_000;
  await market.resolve({ symbol: "HYPE", venue: "hyperliquid", interval: "1m" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(hlMainFetches, 2, "interactive Hyperliquid 15s refresh must remain unaffected");
});

test("withSummaryTargetSymbols skips exchange calls when no target yields candidates or all resolve on Binance", async () => {
  let binanceFetches = 0;
  let hlFetches = 0;
  const market = createEqnMarketClient({
    rateLimit: null,
    fetch: async (url) => {
      if (String(url).includes("exchangeInfo")) {
        binanceFetches += 1;
        return Response.json({ symbols: BINANCE_METADATA });
      }
      hlFetches += 1;
      return Response.json([{ universe: [] }, []]);
    },
  });

  const noCandidates = makeSnapshot(
    [{ target: "泡泡玛特", opinions: [{ author: "A", view: "v" }] }],
    [{ target: "Bitget", opinions: [{ author: "B", view: "v" }] }],
  );
  await withSummaryTargetSymbols(noCandidates, { market });
  assert.equal(binanceFetches, 0);
  assert.equal(hlFetches, 0);

  const binanceOnly = makeSnapshot(
    [{ target: "NVDA（英伟达）", opinions: [{ author: "A", view: "v" }] }],
    [{ target: "BTC（比特币）", opinions: [{ author: "B", view: "v" }] }],
  );
  const decorated = await withSummaryTargetSymbols(binanceOnly, { market });
  assert.equal(decorated.summary.stocks[0].symbol, "xyz:NVDA");
  assert.equal(decorated.summary.stocks[0].venue, undefined);
  assert.equal(decorated.summary.crypto[0].symbol, "BTC");
  assert.equal(binanceFetches, 1);
  assert.equal(hlFetches, 0, "Hyperliquid should be skipped when Binance resolves all candidates");
});
