import assert from "node:assert/strict";
import { test } from "node:test";
import { createEqnMarketClient } from "./eqn-news-market.ts";
import {
  extractSummaryTargetCandidates,
  resolveSummaryTargetSymbol,
  withSummaryTargetSymbols,
} from "./summary-target-links.ts";

const BINANCE_METADATA = [
  { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "ETHUSDT", baseAsset: "ETH", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "WLDUSDT", baseAsset: "WLD", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "1000PEPEUSDT", baseAsset: "1000PEPE", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "NVDAUSDT", baseAsset: "NVDA", quoteAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "TSMUSDT", baseAsset: "TSM", quoteAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SKHYNIXUSDT", baseAsset: "SKHYNIX", quoteAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SETTLINGUSDT", baseAsset: "SETTLING", quoteAsset: "USDT", status: "SETTLING", contractType: "PERPETUAL" },
];

const HYPERLIQUID_MAIN = [{ name: "BTC" }, { name: "HYPE" }, { name: "kPEPE" }, { name: "DELIST", isDelisted: true }];
const HYPERLIQUID_XYZ = [{ name: "xyz:NVDA" }, { name: "xyz:COHR" }];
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

test("extractSummaryTargetCandidates handles leading tickers, parenthetical tickers, and scaled prefixes", () => {
  assert.deepEqual(extractSummaryTargetCandidates("NVDA（英伟达）"), ["NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("COHR（Coherent）"), ["COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("COHR (Coherent)"), ["COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("BTC（比特币）"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("WLD"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("$WLD"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("BTC/USDT（比特币）"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("1000PEPE（佩佩）"), ["PEPE"]);
  assert.deepEqual(extractSummaryTargetCandidates("HOYA"), ["HOYA"]);
  assert.deepEqual(extractSummaryTargetCandidates("AGC"), ["AGC"]);
  assert.deepEqual(extractSummaryTargetCandidates("英伟达（NVDA）"), ["NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("比特币 (BTC)"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("世界币（WLD）"), ["WLD"]);
  assert.deepEqual(extractSummaryTargetCandidates("英伟达（NVIDIA）"), ["NVDA", "NVIDIA"]);
  assert.deepEqual(extractSummaryTargetCandidates("NVIDIA"), ["NVIDIA", "NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("TSMC"), ["TSMC", "TSM"]);
  assert.deepEqual(extractSummaryTargetCandidates("HOYA（苹果供应商）"), ["HOYA"]);
});

test("extractSummaryTargetCandidates resolves Chinese and company aliases via existing project tables", () => {
  assert.deepEqual(extractSummaryTargetCandidates("英伟达"), ["NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("辉达"), ["NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("英偉達"), ["NVDA"]);
  assert.deepEqual(extractSummaryTargetCandidates("台积电"), ["TSM"]);
  assert.deepEqual(extractSummaryTargetCandidates("特斯拉"), ["TSLA"]);
  assert.deepEqual(extractSummaryTargetCandidates("美光"), ["MU"]);
  assert.deepEqual(extractSummaryTargetCandidates("苹果"), ["AAPL"]);
  assert.deepEqual(extractSummaryTargetCandidates("苹果公司"), ["AAPL"]);
  assert.deepEqual(extractSummaryTargetCandidates("微软"), ["MSFT"]);
  assert.deepEqual(extractSummaryTargetCandidates("SK海力士"), ["SKHYNIX"]);
  assert.deepEqual(extractSummaryTargetCandidates("SK 海力士"), ["SKHYNIX"]);
  assert.deepEqual(extractSummaryTargetCandidates("微策略"), ["MSTR"]);
  assert.deepEqual(extractSummaryTargetCandidates("超微半导体"), ["AMD"]);
  assert.deepEqual(extractSummaryTargetCandidates("超微"), ["SMCI"]);
  assert.deepEqual(extractSummaryTargetCandidates("Coherent"), ["COHR"]);
  assert.deepEqual(extractSummaryTargetCandidates("比特币"), ["BTC"]);
  assert.deepEqual(extractSummaryTargetCandidates("以太坊"), ["ETH"]);
  assert.deepEqual(extractSummaryTargetCandidates("Hyperliquid"), ["HYPE"]);
  assert.deepEqual(extractSummaryTargetCandidates("现货黄金"), ["XAU"]);
});

test("extractSummaryTargetCandidates ignores non-contract names, stopwords, and multi-target or sector headings", () => {
  for (const label of [
    "",
    "泡泡玛特",
    "泡泡玛特（9992.HK）",
    "Bitget",
    "NVDA / AMD",
    "BTC、ETH",
    "英伟达供应链",
    "比特币生态",
    "AI",
    "AI（人工智能）",
    "ETF",
    "半导体 ETF",
    "Trading Strategy",
  ]) {
    assert.deepEqual(extractSummaryTargetCandidates(label), [], `expected no candidate for ${JSON.stringify(label)}`);
  }
});

test("resolveSummaryTargetSymbol requires an active contract on Binance or Hyperliquid", () => {
  const metadata = { binance: BINANCE_METADATA, hyperliquid: HYPERLIQUID_ALL };
  assert.equal(resolveSummaryTargetSymbol("NVDA（英伟达）", metadata), "NVDA");
  assert.equal(resolveSummaryTargetSymbol("COHR（Coherent）", metadata), "COHR");
  assert.equal(resolveSummaryTargetSymbol("WLD", metadata), "WLD");
  assert.equal(resolveSummaryTargetSymbol("BTC（比特币）", metadata), "BTC");
  assert.equal(resolveSummaryTargetSymbol("1000PEPE（佩佩）", metadata), "PEPE");
  assert.equal(resolveSummaryTargetSymbol("英伟达", metadata), "NVDA");
  assert.equal(resolveSummaryTargetSymbol("台积电", metadata), "TSM");
  assert.equal(resolveSummaryTargetSymbol("SK 海力士", metadata), "SKHYNIX");
  assert.equal(resolveSummaryTargetSymbol("比特币", metadata), "BTC");
  assert.equal(resolveSummaryTargetSymbol("Hyperliquid", metadata), "HYPE");
  assert.equal(resolveSummaryTargetSymbol("英伟达（NVIDIA）", metadata), "NVDA");

  // No contract on either venue -> must not link.
  assert.equal(resolveSummaryTargetSymbol("HOYA", metadata), null);
  assert.equal(resolveSummaryTargetSymbol("AGC", metadata), null);
  assert.equal(resolveSummaryTargetSymbol("泡泡玛特", metadata), null);
  assert.equal(resolveSummaryTargetSymbol("Bitget", metadata), null);
  assert.equal(resolveSummaryTargetSymbol("SETTLING", metadata), null);
  assert.equal(resolveSummaryTargetSymbol("DELIST", metadata), null);
});

test("withSummaryTargetSymbols reuses cached Binance and Hyperliquid metadata without refetching on every render", async () => {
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
      { target: "英伟达", opinions: [{ author: "Bob", view: "指引乐观" }] },
      { target: "HOYA", opinions: [{ author: "Bob", view: "光掩模供需紧" }] },
      { target: "AGC", opinions: [{ author: "Bob", view: "玻璃基板" }] },
      { target: "泡泡玛特", opinions: [{ author: "Bob", view: "海外门店扩张" }] },
    ],
    [
      { target: "WLD", opinions: [{ author: "Carol", view: "链上活跃" }] },
      { target: "BTC（比特币）", opinions: [{ author: "Carol", view: "ETF 净流入" }] },
      { target: "Hyperliquid", opinions: [{ author: "Carol", view: "手续费新高" }] },
      { target: "Bitget", opinions: [{ author: "Carol", view: "交易所活动" }] },
    ],
  );

  const first = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.deepEqual(
    first.summary.stocks.map((item) => [item.target, item.symbol ?? null]),
    [
      ["NVDA（英伟达）", "NVDA"],
      ["COHR（Coherent）", "COHR"],
      ["英伟达", "NVDA"],
      ["HOYA", null],
      ["AGC", null],
      ["泡泡玛特", null],
    ],
  );
  assert.deepEqual(
    first.summary.crypto.map((item) => [item.target, item.symbol ?? null]),
    [
      ["WLD", "WLD"],
      ["BTC（比特币）", "BTC"],
      ["Hyperliquid", "HYPE"],
      ["Bitget", null],
    ],
  );
  assert.equal(binanceFetches, 1);
  assert.equal(hlMainFetches, 1);
  assert.equal(hlXyzFetches, 1);

  // Subsequent renders — even well past Hyperliquid's 15s live quote TTL — hit cache with zero network requests.
  clock += 60_000;
  const second = await withSummaryTargetSymbols(input, { market, now: () => clock });
  clock += 180_000;
  const third = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.deepEqual(second.summary.stocks, first.summary.stocks);
  assert.deepEqual(third.summary.crypto, first.summary.crypto);
  assert.equal(binanceFetches, 1, "Binance metadata must stay cached within 5 minutes");
  assert.equal(hlMainFetches, 1, "Hyperliquid contract metadata must not refresh every 15s");
  assert.equal(hlXyzFetches, 1, "Hyperliquid xyz metadata must not refresh every 15s");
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
  assert.equal(decorated.summary.stocks[0].symbol, "NVDA");
  assert.equal(decorated.summary.crypto[0].symbol, "BTC");
  assert.equal(binanceFetches, 1);
  assert.equal(hlFetches, 0, "Hyperliquid should be skipped when Binance resolves all candidates");
});

test("withSummaryTargetSymbols fails closed and backs off when exchange metadata is unavailable", async () => {
  let clock = 1_766_100_000_000;
  let calls = 0;
  const market = createEqnMarketClient({
    now: () => clock,
    rateLimit: null,
    fetch: async () => {
      calls += 1;
      return new Response("down", { status: 503 });
    },
  });
  const input = makeSnapshot(
    [{ target: "NVDA（英伟达）", opinions: [{ author: "A", view: "v" }] }],
    [],
  );

  const first = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.equal(first.summary.stocks[0].symbol, undefined);
  const callsAfterFailure = calls;
  assert.ok(callsAfterFailure >= 1);

  // Within 60s backoff, cold-cache retries are suppressed.
  clock += 10_000;
  const second = await withSummaryTargetSymbols(input, { market, now: () => clock });
  assert.equal(second.summary.stocks[0].symbol, undefined);
  assert.equal(calls, callsAfterFailure, "cold failure backoff must avoid hammering failing upstream");
});
