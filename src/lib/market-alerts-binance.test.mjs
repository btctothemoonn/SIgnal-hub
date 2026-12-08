import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  buildVolatilityInputFromKlines,
  createBinanceFuturesClient,
  includeTrackedMarkets,
  refreshTriggeredMarketValuations,
  runSqueezeScan,
  runVolatilityRestScan,
  selectFuturesUniverse,
  startVolatilityWebSocketWorker,
  acceptTickerFrame,
} = await import("./market-alerts-binance.ts");
const { MarketAlertDeliveryError } = await import("./market-alerts-delivery.ts");
const { openMarketAlertsStore } = await import("./market-alerts-store.ts");

const exchangeInfo = {
  symbols: [
    {
      symbol: "BTCUSDT",
      status: "TRADING",
      quoteAsset: "USDT",
      baseAsset: "BTC",
      contractType: "PERPETUAL",
      underlyingType: "COIN",
    },
    {
      symbol: "SOLUSDT",
      status: "TRADING",
      quoteAsset: "USDT",
      baseAsset: "SOL",
      contractType: "PERPETUAL",
      underlyingType: "COIN",
    },
    {
      symbol: "USDCUSDT",
      status: "TRADING",
      quoteAsset: "USDT",
      baseAsset: "USDC",
      contractType: "PERPETUAL",
      underlyingType: "COIN",
    },
    {
      symbol: "AAPLUSDT",
      status: "TRADING",
      quoteAsset: "USDT",
      baseAsset: "AAPL",
      contractType: "TRADIFI_PERPETUAL",
      underlyingType: "EQUITY",
    },
  ],
};

const tickers = [
  { symbol: "USDCUSDT", quoteVolume: "9000", lastPrice: "1", priceChangePercent: "0" },
  { symbol: "AAPLUSDT", quoteVolume: "8000", lastPrice: "200", priceChangePercent: "3" },
  { symbol: "BTCUSDT", quoteVolume: "7000", lastPrice: "107", priceChangePercent: "12" },
  { symbol: "SOLUSDT", quoteVolume: "6000", lastPrice: "150", priceChangePercent: "2" },
];

assert.deepEqual(
  selectFuturesUniverse(exchangeInfo, tickers, { topN: 3, excludeTradFi: false }).map(
    (item) => item.symbol,
  ),
  ["AAPLUSDT", "BTCUSDT", "SOLUSDT"],
);
assert.deepEqual(
  selectFuturesUniverse(exchangeInfo, tickers, { topN: 3, excludeTradFi: true }).map(
    (item) => item.symbol,
  ),
  ["BTCUSDT", "SOLUSDT"],
);
const allMarkets = selectFuturesUniverse(exchangeInfo, tickers, {
  topN: 10,
  excludeTradFi: false,
});
assert.deepEqual(
  includeTrackedMarkets(allMarkets.slice(0, 1), allMarkets, new Set(["SOLUSDT"]))
    .map((item) => item.symbol),
  ["AAPLUSDT", "SOLUSDT"],
);

{
  const received = [];
  const stored = [];
  const refreshed = await refreshTriggeredMarketValuations({
    client: {
      getMarketValuations: async (markets) => {
        received.push(...markets);
        return [{
          symbol: "BTCUSDT",
          marketCapUsd: 120_000_000,
          fdvUsd: 140_000_000,
        }];
      },
    },
    store: {
      getMarketValuationRefreshCandidates: () => [
        { symbol: "BTCUSDT", price: 68_000 },
      ],
      upsertMarketValuations: (values, updatedAt) => stored.push({ values, updatedAt }),
    },
    nowMs: Date.parse("2026-08-31T04:00:00.000Z"),
  });
  assert.equal(refreshed, 1);
  assert.deepEqual(received, [{ symbol: "BTCUSDT", price: 68_000 }]);
  assert.deepEqual(stored, [{
    values: [{
      symbol: "BTCUSDT",
      marketCapUsd: 120_000_000,
      fdvUsd: 140_000_000,
    }],
    updatedAt: "2026-08-31T04:00:00.000Z",
  }]);
}

function kline(index, open, close, volume = 10, intervalMs = 300_000) {
  const openTime = 1_700_000_000_000 + index * intervalMs;
  return [
    openTime,
    String(open),
    String(Math.max(open, close) * 1.002),
    String(Math.min(open, close) * 0.998),
    String(close),
    String(volume),
    openTime + intervalMs - 1,
    String(volume * close),
  ];
}

const TEST_NOW_MS = 1_700_011_000_000;

{
  let nowMs = 0;
  let calls = 0;
  const waits = [];
  const client = createBinanceFuturesClient(
    {
      requestSpacingMs: 75,
      requestRetryBaseMs: 100,
      requestTimeoutMs: 1_000,
    },
    {
      now: () => nowMs,
      sleep: async (ms) => {
        waits.push(ms);
        nowMs += ms;
      },
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "2" },
          });
        }
        return Response.json([]);
      },
    },
  );
  assert.deepEqual(await client.getTickers24h(), []);
  assert.equal(calls, 2);
  assert.ok(waits.includes(2_000), "429 retries must honor Retry-After");
}

{
  let nowMs = 0;
  const starts = [];
  const waits = [];
  const client = createBinanceFuturesClient(
    { requestSpacingMs: 75, requestTimeoutMs: 1_000 },
    {
      now: () => nowMs,
      sleep: async (ms) => {
        waits.push(ms);
        nowMs += ms;
      },
      fetch: async () => {
        starts.push(nowMs);
        return Response.json([]);
      },
    },
  );
  await Promise.all([client.getTickers24h(), client.getPremiumIndex()]);
  assert.equal(starts.length, 2);
  assert.deepEqual(waits, [75]);
}

function pumpKlines5m() {
  const rows = Array.from({ length: 31 }, (_, index) => kline(index, 100, 100, 10));
  rows.push(kline(31, 100, 100.5, 10));
  rows.push(kline(32, 100.5, 101.5, 10));
  rows.push(kline(33, 101.5, 103, 10));
  rows.push(kline(34, 103, 105, 10));
  rows.push(kline(35, 105, 107, 30));
  return rows;
}

function flatKlines(intervalMs, count) {
  return Array.from({ length: count }, (_, index) => kline(index, 100, 100, 10, intervalMs));
}

const pump1m = flatKlines(60_000, 40);
pump1m[pump1m.length - 1] = kline(39, 100, 104, 30, 60_000);
const built = buildVolatilityInputFromKlines({
  symbol: "BTCUSDT",
  fiveMinuteKlines: pumpKlines5m(),
  oneMinuteKlines: pump1m,
  ticker: tickers.find((ticker) => ticker.symbol === "BTCUSDT"),
  nowMs: TEST_NOW_MS,
});
assert.equal(Math.round(built.pct25m), 7);
assert.equal(built.streakGreen, 5);
assert.ok(built.volRatio5m >= 2.9);

{
  const baselineVolumes = [
    ...Array.from({ length: 27 }, () => 10),
    100,
    200,
    300,
  ];
  const fiveMinuteKlines = baselineVolumes.map((volume, index) =>
    kline(index, 100, 100, volume, 300_000));
  const oneMinuteKlines = baselineVolumes.map((volume, index) =>
    kline(index, 100, 100, volume, 60_000));
  fiveMinuteKlines.push(kline(30, 100, 100, 270, 300_000));
  oneMinuteKlines.push(kline(30, 100, 100, 270, 60_000));

  const metrics = buildVolatilityInputFromKlines({
    symbol: "TRIMUSDT",
    fiveMinuteKlines,
    oneMinuteKlines,
    ticker: undefined,
    nowMs: TEST_NOW_MS,
  });

  assert.equal(metrics.volRatio1m, 27);
  assert.equal(metrics.volRatio5m, 27);
  const rolling = buildVolatilityInputFromKlines({
    symbol: "BTCUSDT", fiveMinuteKlines: pumpKlines5m(), oneMinuteKlines, ticker: undefined, nowMs: TEST_NOW_MS,
  });
  assert.equal(rolling.pct5m, rolling.candle5mPct);
  assert.notEqual(rolling.pct5m, rolling.pct25m);

  assert.throws(() => buildVolatilityInputFromKlines({
    symbol: "SHORTUSDT",
    fiveMinuteKlines: fiveMinuteKlines.slice(0, 30),
    oneMinuteKlines: oneMinuteKlines.slice(0, 30),
    ticker: undefined,
    nowMs: TEST_NOW_MS,
  }), /Kline data not enough/);
}

const directory = mkdtempSync(join(tmpdir(), "market-alerts-binance-"));
let store;
try {
  store = openMarketAlertsStore(join(directory, "alerts.sqlite"));
  const chartWrites = [];
  const chartPrunes = [];
  let chartRefetches = 0;
  const client = {
    getExchangeInfo: async () => exchangeInfo,
    getTickers24h: async () => tickers.filter((ticker) => ticker.symbol !== "AAPLUSDT"),
    getKlines: async (symbol, interval, limit) => {
      if (symbol === "BTCUSDT") {
        if (interval === "15m" && limit === 120) {
          chartRefetches += 1;
          return flatKlines(900_000, 120);
        }
        return interval === "5m" ? pumpKlines5m() : pump1m;
      }
      return flatKlines(interval === "5m" ? 300_000 : 60_000, interval === "5m" ? 36 : 40);
    },
    getFullyDilutedValuation: async () => 20_000_000,
  };
  const result = await runVolatilityRestScan({
    client,
    store,
    nowMs: TEST_NOW_MS,
    config: { restTopN: 2, restCoreN: 2, minFdvUsd: 10_000_000, minQuoteVolumeUsd: 0 },
    writeChart: async (input) => {
      chartWrites.push(input);
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
        pruneOlder: async (sourceKey) => chartPrunes.push(sourceKey),
      };
    },
  });
  assert.equal(result.scanned, 2);
  assert.equal(result.alerts, 1);
  const snapshot = store.getMarketAlertsSnapshot({
    now: new Date(TEST_NOW_MS).toISOString(),
  });
  assert.equal(snapshot.events[0].symbol, "BTCUSDT");
  assert.equal(
    snapshot.events[0].chartUrl,
    `/api/market-alerts/charts/BTCUSDT?v=${encodeURIComponent(chartWrites[0].sourceKey)}&i=${encodeURIComponent(chartWrites[0].interval)}&u=${encodeURIComponent(chartWrites[0].generatedAt)}`,
  );
  assert.ok(
    Date.parse(snapshot.events[0].chartUpdatedAt) >=
      Date.parse(snapshot.events[0].createdAt),
    "chart registration must advance the live snapshot after event insertion",
  );
  assert.equal(chartWrites.length, 1);
  assert.equal(chartWrites[0].symbol, "BTCUSDT");
  assert.equal(chartWrites[0].interval, "15m");
  assert.equal(chartWrites[0].klines.length, 120);
  assert.equal(chartRefetches, 1);
  assert.match(chartWrites[0].sourceKey, /^\d{13}_\d{13}_[a-f0-9]{12}$/);
  assert.deepEqual(chartPrunes, [chartWrites[0].sourceKey]);
  assert.deepEqual(snapshot.marketRanking.map((item) => item.symbol), ["BTCUSDT"]);
} finally {
  store?.close();
  rmSync(directory, { recursive: true, force: true });
}

// Search covers every active US-equity quote. REST monitoring only extends the
// existing ranked/active universe with sufficiently liquid US perpetuals.
{
  const dir = mkdtempSync(join(tmpdir(), "market-alerts-equity-"));
  const equityStore = openMarketAlertsStore(join(dir, "alerts.sqlite"));
  try {
    const contracts = [
      ["SNDK", "EQUITY", "TRADIFI_PERPETUAL", 5_000],
      ["MU", "EQUITY", "TRADIFI_PERPETUAL", 4_999],
      // Not on the AI watchlist: neither scanned nor quoted, however liquid (2026-12-08).
      ["SONY", "EQUITY", "TRADIFI_PERPETUAL", 6_000],
      // Asian AI contracts on the list: quoted every scan even far below Top N.
      ["ASE", "TW_EQUITY", "TRADIFI_PERPETUAL", 4_000],
      ["ZHIPU", "PREMARKET", "TRADIFI_PERPETUAL", 4_000],
      ["XPT", "COMMODITY", "TRADIFI_PERPETUAL", 6_000],
      ["HK", "HK_EQUITY", "TRADIFI_PERPETUAL", 6_000],
      ["DATED", "EQUITY", "CURRENT_QUARTER", 6_000],
    ];
    const metadata = contracts.map(([baseAsset, underlyingType, contractType]) => ({
      symbol: baseAsset + "USDT", baseAsset, underlyingType, contractType, status: "TRADING", quoteAsset: "USDT",
    }));
    const quotes = contracts.map(([symbol, , , quoteVolume]) => ({
      symbol: symbol + "USDT", quoteVolume, lastPrice: 10, priceChangePercent: 0,
    }));
    const requests = [];
    const deliveries = [];
    let pump = 0;
    const clientAt = (nowMs) => ({
        getExchangeInfo: async () => ({ symbols: [exchangeInfo.symbols[0], ...metadata] }),
        getTickers24h: async () => [tickers.find(row => row.symbol === "BTCUSDT"), ...quotes],
        getKlines: async (symbol, interval, limit) => {
          requests.push([symbol, interval]);
          const duration = interval === "5m" ? 300_000 : 60_000;
          const pumping = symbol === "SNDKUSDT" && pump > 0;
          const rows = pumping && interval === "5m" ? pumpKlines5m() : flatKlines(duration, limit);
          if (pumping && interval === "5m") rows[rows.length - 1] = kline(35, 105, 100 + pump, 30);
          const end = Math.floor(nowMs / duration) * duration;
          return rows.map((row, index) => {
            const at = end - (rows.length - index) * duration;
            return [at, ...row.slice(1, 6), at + duration - 1, row[7]];
          });
        },
    });
    const scan = (nowMs) => runVolatilityRestScan({
      client: clientAt(nowMs),
      store: equityStore,
      deliverAlert: async event => { deliveries.push(event.symbol); return { status: "sent" }; },
      config: { restTopN: 1, restCoreN: 1, restExtendedIntervalMin: 2, minQuoteVolumeUsd: 5_000 },
      nowMs,
    });
    await scan(TEST_NOW_MS);
    await scan(TEST_NOW_MS + 60_000);
    assert.deepEqual(requests.filter(([symbol]) => symbol === "SNDKUSDT").sort(), [
      ["SNDKUSDT", "1m"], ["SNDKUSDT", "5m"],
    ], "a liquid equity below Top N is scanned once per rotation");
    assert.equal(requests.filter(([symbol]) => symbol === "BTCUSDT").length, 4);
    assert.deepEqual(new Set(requests.map(([symbol]) => symbol)), new Set(["BTCUSDT", "SNDKUSDT"]));
    assert.deepEqual(equityStore.getMarketTickers().map(row => row.symbol).sort(), ["ASEUSDT", "BTCUSDT", "MUUSDT", "SNDKUSDT", "ZHIPUUSDT"]);
    assert.ok(!requests.some(([symbol]) => symbol === "SONYUSDT"), "an unlisted equity is not scanned");
    assert.deepEqual(equityStore.getMarketAlertsSnapshot({ now: new Date(TEST_NOW_MS).toISOString() }).marketRanking, []);
    requests.length = 0;
    quotes[0].quoteVolume = 4_999;
    await scan(TEST_NOW_MS + 120_000);
    await scan(TEST_NOW_MS + 180_000);
    assert.deepEqual(new Set(requests.map(([symbol]) => symbol)), new Set(["BTCUSDT"]));
    assert.equal(equityStore.getMarketTickers().find(row => row.symbol === "SNDKUSDT").quoteVolume, 4_999);

    const startedAt = Math.floor(Date.now() / 120_000) * 120_000 - 600_000;
    quotes[0].quoteVolume = 5_000;
    pump = 7;
    assert.equal((await scan(startedAt)).alerts, 1);
    pump = 14;
    assert.equal((await scan(startedAt + 120_000)).alerts, 1);
    const since = new Date(startedAt - 3_600_000).toISOString();
    const observed = equityStore.getBoardAlerts(since, new Date().toISOString()).events;
    assert.deepEqual(observed.map(event => event.level), [2, 1]);
    assert.ok(observed.every(event => event.metrics.equityBoardOnly));
    assert.deepEqual(deliveries, []);
    assert.deepEqual(equityStore.getOpportunitySeedData({ since }), []);
    assert.deepEqual(equityStore.getMarketAlertsSnapshot().marketRanking, []);
    assert.ok(equityStore.getCardMinuteCloses(["SNDKUSDT"], 0, startedAt + 120_000).SNDKUSDT.length >= 40);
    let subscription;
    await assert.rejects(startVolatilityWebSocketWorker({
      store: equityStore, client: clientAt(startedAt), config: { wsTopN: 1 },
      createWebSocket(url) { subscription = url; throw new Error("captured subscriptions"); },
    }), /captured subscriptions/);
    assert.match(subscription, /btcusdt@ticker/);
    assert.doesNotMatch(subscription, /sndkusdt/i, "board-only upgrades must not enroll full or chart-only WS streams");
    quotes[0].quoteVolume = 8_000;
    pump = 23;
    assert.equal((await scan(startedAt + 240_000)).alerts, 1);
    assert.deepEqual(deliveries, ["SNDKUSDT"], "a later upgrade in the original ranked universe retains delivery");
  } finally {
    equityStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Liquidity gate: the same BTC pump (fixture 24h turnover 7,000 USDT) must be
// skipped below the minimum quote volume and alert once the floor is met.
for (const [minQuoteVolumeUsd, expectedAlerts] of [[10_000_000, 0], [5_000, 1]]) {
  const liquidityDirectory = mkdtempSync(join(tmpdir(), "market-alerts-liquidity-"));
  let liquidityStore;
  try {
    liquidityStore = openMarketAlertsStore(join(liquidityDirectory, "alerts.sqlite"));
    let deliveries = 0;
    const result = await runVolatilityRestScan({
      client: {
        getExchangeInfo: async () => exchangeInfo,
        getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
        getKlines: async (_symbol, interval) => interval === "5m" ? pumpKlines5m() : pump1m,
        getFullyDilutedValuation: async () => 20_000_000,
      },
      store: liquidityStore,
      nowMs: TEST_NOW_MS,
      config: { restTopN: 1, restCoreN: 1, minFdvUsd: 10_000_000, minQuoteVolumeUsd },
      deliverAlert: async () => {
        deliveries += 1;
        return { status: "sent", messageId: 7 };
      },
    });
    assert.equal(result.alerts, expectedAlerts, `min quote volume ${minQuoteVolumeUsd}`);
    assert.equal(deliveries, expectedAlerts, "a liquidity-blocked pump must not be delivered");
    const events = liquidityStore.getMarketAlertsSnapshot({
      now: new Date(TEST_NOW_MS).toISOString(),
    }).events;
    assert.equal(events.length, expectedAlerts, "a liquidity-blocked pump must not be stored");
  } finally {
    liquidityStore?.close();
    rmSync(liquidityDirectory, { recursive: true, force: true });
  }
}

const chartOrderingDirectory = mkdtempSync(join(tmpdir(), "market-alerts-chart-order-"));
let chartOrderingStore;
try {
  chartOrderingStore = openMarketAlertsStore(join(chartOrderingDirectory, "alerts.sqlite"));
  let releaseChart;
  let announceChartStart;
  let deliveries = 0;
  const chartStarted = new Promise((resolve) => {
    announceChartStart = resolve;
  });
  const chartReleased = new Promise((resolve) => {
    releaseChart = resolve;
  });
  const scan = runVolatilityRestScan({
    client: {
      getExchangeInfo: async () => exchangeInfo,
      getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
      getKlines: async (_symbol, interval, limit) =>
        interval === "5m" && limit === 120
          ? flatKlines(300_000, 120)
          : interval === "5m" ? pumpKlines5m() : pump1m,
      getFullyDilutedValuation: async () => 20_000_000,
    },
    store: chartOrderingStore,
    nowMs: TEST_NOW_MS,
    config: { restTopN: 1, restCoreN: 1, minFdvUsd: 10_000_000, minQuoteVolumeUsd: 0 },
    deliverAlert: async () => {
      deliveries += 1;
      return { status: "sent", messageId: 41 };
    },
    writeChart: async (input) => {
      announceChartStart();
      await chartReleased;
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
      };
    },
  });
  await chartStarted;
  const deliveriesBeforeChartCompleted = deliveries;
  releaseChart();
  const result = await scan;
  assert.equal(result.alerts, 1);
  assert.equal(deliveriesBeforeChartCompleted, 1);
} finally {
  chartOrderingStore?.close();
  rmSync(chartOrderingDirectory, { recursive: true, force: true });
}

const chartFailureDirectory = mkdtempSync(join(tmpdir(), "market-alerts-chart-failure-"));
let chartFailureStore;
const originalConsoleError = console.error;
try {
  chartFailureStore = openMarketAlertsStore(join(chartFailureDirectory, "alerts.sqlite"));
  let deliveries = 0;
  console.error = () => {};
  let chartAttempts = 0;
  const scanInput = {
    client: {
      getExchangeInfo: async () => exchangeInfo,
      getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
      getKlines: async (_symbol, interval) =>
        interval === "5m" ? pumpKlines5m() : pump1m,
      getFullyDilutedValuation: async () => 20_000_000,
    },
    store: chartFailureStore,
    nowMs: TEST_NOW_MS,
    config: { restTopN: 1, restCoreN: 1, minFdvUsd: 10_000_000, minQuoteVolumeUsd: 0 },
    writeChart: async (input) => {
      chartAttempts += 1;
      if (chartAttempts === 1) throw new Error("chart disk unavailable");
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
      };
    },
    deliverAlert: async () => {
      deliveries += 1;
      return { status: "sent", messageId: 42 };
    },
  };
  const result = await runVolatilityRestScan(scanInput);
  const snapshot = chartFailureStore.getMarketAlertsSnapshot({ limit: 10 });
  assert.equal(result.alerts, 1);
  assert.equal(deliveries, 1);
  assert.equal(snapshot.events[0].deliveryStatus, "sent");
  assert.equal(snapshot.events[0].chartUrl, null);
  await runVolatilityRestScan({ ...scanInput, nowMs: TEST_NOW_MS + 60_000 });
  const repaired = chartFailureStore.getMarketAlertsSnapshot({ limit: 10 });
  assert.equal(chartAttempts, 2);
  assert.match(repaired.events[0].chartUrl ?? "", /\/api\/market-alerts\/charts\/BTCUSDT/);
} finally {
  console.error = originalConsoleError;
  chartFailureStore?.close();
  rmSync(chartFailureDirectory, { recursive: true, force: true });
}

const squeezeDirectory = mkdtempSync(join(tmpdir(), "market-alerts-squeeze-"));
let squeezeStore;
try {
  squeezeStore = openMarketAlertsStore(join(squeezeDirectory, "alerts.sqlite"));
  const squeezeChartWrites = [];
  const squeezeKlines = flatKlines(300_000, 25);
  squeezeKlines[21] = kline(21, 100, 100, 10);
  squeezeKlines[22] = kline(22, 100, 101, 10);
  squeezeKlines[23] = kline(23, 101, 103, 30);
  squeezeKlines[24] = kline(24, 103, 106, 35);
  const client = {
    getExchangeInfo: async () => exchangeInfo,
    getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
    getPremiumIndex: async () => [
      { symbol: "BTCUSDT", markPrice: "106", indexPrice: "107", lastFundingRate: "-0.0012" },
    ],
    getOpenInterestHistory: async () => [
      { sumOpenInterestValue: "6000000" },
      { sumOpenInterestValue: "6500000" },
      { sumOpenInterestValue: "7000000" },
      { sumOpenInterestValue: "7500000" },
      { sumOpenInterestValue: "8000000" },
    ],
    getKlines: async (_symbol, _interval, limit) =>
      limit === 120 ? flatKlines(300_000, 120) : squeezeKlines,
    getGlobalLongShortRatio: async () => 0.72,
    getTopTraderPositionRatio: async () => 0.81,
    getTakerBuySellRatio: async () => 1.35,
  };
  const result = await runSqueezeScan({
    client,
    store: squeezeStore,
    nowMs: TEST_NOW_MS,
    config: { squeezeTopN: 1, squeezeWorkers: 1, minOiNotional: 2_000_000 },
    writeChart: async (input) => {
      squeezeChartWrites.push(input);
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
      };
    },
  });
  assert.equal(result.scanned, 1);
  assert.equal(result.alerts, 1);
  const snapshot = squeezeStore.getMarketAlertsSnapshot({
    now: new Date(TEST_NOW_MS).toISOString(),
  });
  assert.equal(snapshot.events[0].type, "short_squeeze");
  assert.equal(snapshot.events[0].level, 3);
  assert.equal(
    snapshot.events[0].chartUrl,
    `/api/market-alerts/charts/BTCUSDT?v=${encodeURIComponent(squeezeChartWrites[0].sourceKey)}&i=${encodeURIComponent(squeezeChartWrites[0].interval)}&u=${encodeURIComponent(squeezeChartWrites[0].generatedAt)}`,
  );
  assert.equal(squeezeChartWrites.length, 1);
  assert.equal(squeezeChartWrites[0].klines.length, 120);
} finally {
  squeezeStore?.close();
  rmSync(squeezeDirectory, { recursive: true, force: true });
}

function qualifyingSqueezeClient() {
  const squeezeKlines = flatKlines(300_000, 25);
  squeezeKlines[21] = kline(21, 100, 100, 10);
  squeezeKlines[22] = kline(22, 100, 101, 10);
  squeezeKlines[23] = kline(23, 101, 103, 30);
  squeezeKlines[24] = kline(24, 103, 106, 35);
  return {
    getExchangeInfo: async () => exchangeInfo,
    getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
    getPremiumIndex: async () => [
      { symbol: "BTCUSDT", markPrice: "106", indexPrice: "107", lastFundingRate: "-0.0012" },
    ],
    getOpenInterestHistory: async () => [
      { sumOpenInterestValue: "6000000" },
      { sumOpenInterestValue: "6500000" },
      { sumOpenInterestValue: "7000000" },
      { sumOpenInterestValue: "7500000" },
      { sumOpenInterestValue: "8000000" },
    ],
    getKlines: async () => squeezeKlines,
    getGlobalLongShortRatio: async () => 0.72,
    getTopTraderPositionRatio: async () => 0.81,
    getTakerBuySellRatio: async () => 1.35,
  };
}

for (const uncertain of [false, true]) {
  const deliveryDirectory = mkdtempSync(join(tmpdir(), `market-alerts-delivery-${uncertain}-`));
  let deliveryStore;
  try {
    deliveryStore = openMarketAlertsStore(join(deliveryDirectory, "alerts.sqlite"));
    await assert.rejects(
      runSqueezeScan({
        client: qualifyingSqueezeClient(),
        store: deliveryStore,
        nowMs: TEST_NOW_MS,
        config: { squeezeTopN: 1, squeezeWorkers: 1, minOiNotional: 2_000_000 },
        deliverAlert: async () => {
          throw new MarketAlertDeliveryError("delivery test failure", { uncertain });
        },
      }),
      /delivery test failure/,
    );
    const snapshot = deliveryStore.getMarketAlertsSnapshot({
      now: new Date(TEST_NOW_MS).toISOString(),
    });
    assert.equal(snapshot.events[0].deliveryStatus, uncertain ? "uncertain" : "failed");
    assert.equal(
      deliveryStore.beginSqueezeDelivery("BTCUSDT", 3, TEST_NOW_MS + 1),
      !uncertain,
    );
    if (!uncertain) deliveryStore.releaseSqueezeDelivery("BTCUSDT", 3);
  } finally {
    deliveryStore?.close();
    rmSync(deliveryDirectory, { recursive: true, force: true });
  }
}

const trackedDirectory = mkdtempSync(join(tmpdir(), "market-alerts-tracked-"));
let trackedStore;
try {
  trackedStore = openMarketAlertsStore(join(trackedDirectory, "alerts.sqlite"));
  trackedStore.insertMarketAlertEvent({
    id: "volatility:LONG:SOLUSDT:tracked",
    type: "volatility",
    symbol: "SOLUSDT",
    side: "LONG",
    level: 1,
    stage: "暴涨预警",
    trigger: "fixture",
    source: "rest",
    price: 150,
    changePct: 6,
    volumeRatio: 2,
    score: null,
    metrics: {},
    reasons: [],
    occurredAt: new Date(TEST_NOW_MS - 60_000).toISOString(),
  });
  const result = await runVolatilityRestScan({
    client: {
      getExchangeInfo: async () => exchangeInfo,
      getTickers24h: async () => tickers.filter((ticker) =>
        ticker.symbol === "BTCUSDT" || ticker.symbol === "SOLUSDT"),
      getKlines: async (_symbol, interval) =>
        flatKlines(interval === "5m" ? 300_000 : 60_000, interval === "5m" ? 36 : 40),
    },
    store: trackedStore,
    nowMs: TEST_NOW_MS,
    config: {
      restTopN: 1,
      restCoreN: 1,
      restExtendedIntervalMin: 1,
      minQuoteVolumeUsd: 0,
    },
  });
  assert.equal(result.universe, 2);
  assert.equal(result.scanned, 2);
  assert.deepEqual(
    trackedStore
      .getMarketAlertsSnapshot({ now: new Date(TEST_NOW_MS).toISOString() })
      .marketRanking.map((item) => item.symbol),
    ["SOLUSDT"],
  );

  trackedStore.beginSqueezeDelivery("SOLUSDT", 1, TEST_NOW_MS);
  trackedStore.commitSqueezeDeliverySuccess("SOLUSDT", 1, 60, TEST_NOW_MS);
  const recoveryClient = {
    getExchangeInfo: async () => exchangeInfo,
    getTickers24h: async () => tickers.filter((ticker) =>
      ticker.symbol === "BTCUSDT" || ticker.symbol === "SOLUSDT"),
    getPremiumIndex: async () => [
      { symbol: "BTCUSDT", markPrice: "100", indexPrice: "100", lastFundingRate: "0" },
      { symbol: "SOLUSDT", markPrice: "100", indexPrice: "100", lastFundingRate: "0" },
    ],
    getOpenInterestHistory: async () => Array.from(
      { length: 5 },
      () => ({ sumOpenInterestValue: "5000000" }),
    ),
    getKlines: async () => flatKlines(300_000, 25),
    getGlobalLongShortRatio: async () => 1,
    getTopTraderPositionRatio: async () => 1,
    getTakerBuySellRatio: async () => 1,
  };
  for (let index = 0; index < 3; index += 1) {
    const recovery = await runSqueezeScan({
      client: recoveryClient,
      store: trackedStore,
      nowMs: TEST_NOW_MS + index + 1,
      config: { squeezeTopN: 1, squeezeWorkers: 1 },
    });
    assert.equal(recovery.scanned, 2);
  }
  assert.equal(
    trackedStore
      .getMarketAlertsSnapshot({ now: new Date(TEST_NOW_MS + 4).toISOString() })
      .activeSignals.some((signal) =>
        signal.kind === "short_squeeze" && signal.symbol === "SOLUSDT"),
    false,
  );

  assert.equal(trackedStore.beginSqueezeDelivery("SOLUSDT", 1, TEST_NOW_MS + 10), true);
  trackedStore.markSqueezeDeliveryUncertain("SOLUSDT", 1, "timeout");
  for (let index = 0; index < 3; index += 1) {
    await runSqueezeScan({
      client: recoveryClient,
      store: trackedStore,
      nowMs: TEST_NOW_MS + 11 + index,
      config: { squeezeTopN: 1, squeezeWorkers: 1 },
    });
  }
  assert.equal(
    trackedStore.beginSqueezeDelivery("SOLUSDT", 1, TEST_NOW_MS + 20),
    true,
  );
  trackedStore.releaseSqueezeDelivery("SOLUSDT", 1);
} finally {
  trackedStore?.close();
  rmSync(trackedDirectory, { recursive: true, force: true });
}

class FakeWebSocket {
  listeners = new Map();
  constructor(message) {
    this.messages = Array.isArray(message) ? message : message ? [message] : [];
    queueMicrotask(() => {
      this.emit("open", {});
      for (const data of this.messages) this.emit("message", { data });
    });
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  close(code = 1000, reason = "") {
    this.emit("close", { code, reason });
  }
  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class ReasonlessCloseWebSocket extends FakeWebSocket {
  close(code = 1000) {
    this.emit("close", { code, reason: "" });
  }
}

class TimedMessagesWebSocket {
  listeners = new Map();
  closed = false;
  constructor(messages) {
    queueMicrotask(() => this.emit("open", {}));
    messages.forEach((data, index) => {
      setTimeout(() => this.emit("message", { data }), 20 + index * 50);
    });
    setTimeout(() => this.close(1000, "complete"), 40 + messages.length * 50);
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code, reason });
  }
  emit(type, event) {
    if (this.closed && type !== "close") return;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function websocketClient() {
  return {
    getExchangeInfo: async () => exchangeInfo,
    getTickers24h: async () => tickers.filter((ticker) => ticker.symbol === "BTCUSDT"),
    getKlines: async (_symbol, interval) =>
      flatKlines(interval === "5m" ? 300_000 : 60_000, interval === "5m" ? 36 : 40),
  };
}

{
  let releaseHydration;
  let markSocketCreated;
  const hydrationGate = new Promise((resolve) => {
    releaseHydration = resolve;
  });
  const socketCreated = new Promise((resolve) => {
    markSocketCreated = resolve;
  });
  const earlySocketDirectory = mkdtempSync(join(tmpdir(), "market-alerts-ws-early-"));
  const earlySocketStore = openMarketAlertsStore(join(earlySocketDirectory, "alerts.sqlite"));
  try {
    const worker = startVolatilityWebSocketWorker({
      client: {
        ...websocketClient(),
        getKlines: async (_symbol, interval) => {
          await hydrationGate;
          return flatKlines(
            interval === "5m" ? 300_000 : 60_000,
            interval === "5m" ? 36 : 40,
          );
        },
      },
      store: earlySocketStore,
      once: true,
      config: { wsTopN: 1, wsFirstMessageTimeoutMs: 100, wsRankRefreshMs: 1_000, minQuoteVolumeUsd: 0 },
      createWebSocket: () => {
        markSocketCreated();
        return new FakeWebSocket(JSON.stringify({
          stream: "btcusdt@ticker",
          data: { s: "BTCUSDT", c: "107", P: "12", q: "7000" },
        }));
      },
    });
    const connectedBeforeHydration = await Promise.race([
      socketCreated.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    assert.equal(connectedBeforeHydration, true);
    releaseHydration();
    await worker;
  } finally {
    earlySocketStore.close();
    rmSync(earlySocketDirectory, { recursive: true, force: true });
  }
}

const wsDirectory = mkdtempSync(join(tmpdir(), "market-alerts-ws-"));
let wsStore;
try {
  wsStore = openMarketAlertsStore(join(wsDirectory, "alerts.sqlite"));
  await startVolatilityWebSocketWorker({
    client: websocketClient(),
    store: wsStore,
    config: {
      wsTopN: 1,
      wsFirstMessageTimeoutMs: 100,
      wsRankRefreshMs: 10,
      minQuoteVolumeUsd: 0,
    },
    createWebSocket: () =>
      new ReasonlessCloseWebSocket(
        JSON.stringify({
          stream: "btcusdt@ticker",
          data: { s: "BTCUSDT", c: "107", P: "12", q: "7000" },
        }),
      ),
  });
  assert.equal(wsStore.getMarketAlertsSnapshot({ limit: 1 }).health.volatilityWs?.status, "live");

  await assert.rejects(startVolatilityWebSocketWorker({
    client: websocketClient(), store: wsStore, silenceTimeoutMs: 15,
    config: { wsTopN: 1, wsFirstMessageTimeoutMs: 100, wsRankRefreshMs: 1_000 },
    createWebSocket: () => new FakeWebSocket(JSON.stringify({
      stream: "btcusdt@ticker", data: { s: "BTCUSDT", c: "107", P: "12", q: "7000" },
    })),
  }), /went silent/);

  const liquidationTime = Date.now();
  const liquidation = (order, symbolType = 1) => JSON.stringify({
    stream: "!forceOrder@arr",
    data: { e: "forceOrder", E: liquidationTime, o: {
      s: "PIEVERSEUSDT", S: "BUY", X: "FILLED", ap: "2.50", z: "8", T: liquidationTime, st: symbolType,
      ...order,
    } },
  });
  const liquidationMessages = [
    liquidation({}),
    liquidation({}),
    liquidation({ S: "SELL", X: "EXPIRED", ap: "2", z: "3" }),
    liquidation({ X: "EXPIRED", z: "0" }),
    liquidation({ z: "100" }, 2),
  ];
  let liquidationUrl;
  await startVolatilityWebSocketWorker({
    client: websocketClient(),
    store: wsStore,
    config: { wsTopN: 1, wsRankRefreshMs: 10 },
    createWebSocket(url) {
      liquidationUrl = url;
      return new FakeWebSocket([
        ...liquidationMessages,
        JSON.stringify({ stream: "btcusdt@ticker", data: { s: "BTCUSDT", c: "107", P: "12", q: "7000" } }),
      ]);
    },
  });
  assert.ok(new URL(liquidationUrl).searchParams.get("streams").split("/").includes("!forceOrder@arr"));
  const liquidationReader = new DatabaseSync(join(wsDirectory, "alerts.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(liquidationReader.prepare(`
      SELECT symbol, minute_at, short_notional_usdt, long_notional_usdt, short_snapshots, long_snapshots
      FROM market_liquidation_minutes
    `).all().map((row) => ({ ...row })), [{
      symbol: "PIEVERSEUSDT",
      minute_at: Math.floor(liquidationTime / 60_000) * 60_000,
      short_notional_usdt: 20,
      long_notional_usdt: 6,
      short_snapshots: 1,
      long_snapshots: 1,
    }]);
  } finally {
    liquidationReader.close();
  }

  const probe = await startVolatilityWebSocketWorker({
    client: websocketClient(),
    store: wsStore,
    once: true,
    config: {
      wsTopN: 1,
      wsFirstMessageTimeoutMs: 100,
      wsRankRefreshMs: 1_000,
      minQuoteVolumeUsd: 0,
    },
    createWebSocket: () =>
      new FakeWebSocket(
        JSON.stringify({
          stream: "btcusdt@ticker",
          data: { s: "BTCUSDT", c: "107", P: "12", q: "7000" },
        }),
      ),
  });
  assert.equal(probe.probe, true);
  assert.match(
    wsStore.getMarketAlertsSnapshot({ limit: 1 }).health.volatilityWs?.detail ?? "",
    /验证成功/,
  );

  let releaseFdv;
  let notifyFdvStarted;
  const fdvGate = new Promise((resolve) => {
    releaseFdv = resolve;
  });
  const fdvStarted = new Promise((resolve) => {
    notifyFdvStarted = resolve;
  });
  let fdvCalls = 0;
  let burstSocket;
  const burstChartWrites = [];
  const burstBaseClient = websocketClient();
  const fiveMinuteOpenTime = 1_700_000_000_000 + 35 * 300_000;
  const oneMinuteOpenTime = 1_700_000_000_000 + 39 * 60_000;
  const burstMessages = [
    JSON.stringify({
      stream: "btcusdt@kline_5m",
      data: {
        s: "BTCUSDT",
        k: {
          t: fiveMinuteOpenTime,
          o: "100",
          h: "104",
          l: "99",
          c: "103",
          v: "50",
          T: fiveMinuteOpenTime + 299_999,
          q: "5150",
        },
      },
    }),
    ...Array.from({ length: 2 }, () => JSON.stringify({
      stream: "btcusdt@kline_1m",
      data: {
        s: "BTCUSDT",
        k: {
          t: oneMinuteOpenTime,
          o: "100",
          h: "107",
          l: "99",
          c: "106",
          v: "50",
          T: oneMinuteOpenTime + 59_999,
          q: "5300",
        },
      },
    })),
  ];
  const burstWorker = startVolatilityWebSocketWorker({
    client: {
      ...burstBaseClient,
      getKlines: async (symbol, interval, limit) => {
        if (interval === "15m" && limit === 120) {
          return flatKlines(900_000, 120);
        }
        return burstBaseClient.getKlines(symbol, interval, limit);
      },
      getFullyDilutedValuation: async () => {
        fdvCalls += 1;
        notifyFdvStarted();
        await fdvGate;
        return 20_000_000;
      },
    },
    store: wsStore,
    config: {
      wsTopN: 1,
      wsFirstMessageTimeoutMs: 100,
      wsRankRefreshMs: 1_000,
      minFdvUsd: 10_000_000,
      minQuoteVolumeUsd: 0,
    },
    writeChart: async (input) => {
      burstChartWrites.push(input);
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
      };
    },
    createWebSocket: () => {
      burstSocket = new FakeWebSocket(burstMessages);
      return burstSocket;
    },
  });
  await fdvStarted;
  burstSocket.close(1000, "refresh-universe");
  let burstSettled = false;
  void burstWorker.then(
    () => {
      burstSettled = true;
    },
    () => {
      burstSettled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(burstSettled, false);
  releaseFdv();
  await burstWorker;
  assert.equal(fdvCalls, 1);
  assert.equal(burstChartWrites.length, 1);
  assert.equal(burstChartWrites[0].interval, "15m");
  assert.equal(burstChartWrites[0].klines.length, 120);
  assert.equal(
    wsStore.getMarketAlertsSnapshot({ limit: 10 }).events.some(
      (event) => event.symbol === "BTCUSDT" && event.type === "volatility",
    ),
    true,
  );

  await assert.rejects(
    startVolatilityWebSocketWorker({
      client: websocketClient(),
      store: wsStore,
      config: {
        wsTopN: 1,
        wsFirstMessageTimeoutMs: 5,
        wsRankRefreshMs: 1_000,
        minQuoteVolumeUsd: 0,
      },
      createWebSocket: () => new FakeWebSocket(null),
    }),
    /first market message/i,
  );
  assert.equal(wsStore.getMarketAlertsSnapshot({ limit: 1 }).health.volatilityWs?.status, "error");
} finally {
  wsStore?.close();
  rmSync(wsDirectory, { recursive: true, force: true });
}

const wsUpgradeDirectory = mkdtempSync(join(tmpdir(), "market-alerts-ws-upgrade-"));
const wsUpgradeStore = openMarketAlertsStore(join(wsUpgradeDirectory, "alerts.sqlite"));
try {
  const chartWrites = [];
  const oneMinuteOpenTime = 1_700_000_000_000 + 39 * 60_000;
  const fiveMinuteOpenTime = 1_700_000_000_000 + 35 * 300_000;
  const trendMessage = JSON.stringify({
    stream: "btcusdt@kline_5m",
    data: {
      s: "BTCUSDT",
      k: {
        t: fiveMinuteOpenTime,
        o: "100",
        h: "103",
        l: "99",
        c: "102",
        v: "10",
        T: fiveMinuteOpenTime + 299_999,
        q: "1020",
      },
    },
  });
  const accelerationMessage = (close, volume) => JSON.stringify({
    stream: "btcusdt@kline_1m",
    data: {
      s: "BTCUSDT",
      k: {
        t: oneMinuteOpenTime,
        o: "100",
        h: String(close + 1),
        l: "99",
        c: String(close),
        v: String(volume),
        T: oneMinuteOpenTime + 59_999,
        q: String(close * volume),
      },
    },
  });
  await startVolatilityWebSocketWorker({
    client: websocketClient(),
    store: wsUpgradeStore,
    config: {
      wsTopN: 1,
      wsFirstMessageTimeoutMs: 200,
      wsRankRefreshMs: 1_000,
      minQuoteVolumeUsd: 0,
    },
    writeChart: async (input) => {
      chartWrites.push(input);
      if (chartWrites.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return {
        symbol: input.symbol,
        interval: input.interval,
        updatedAt: input.generatedAt,
        sourceKey: input.sourceKey,
      };
    },
    createWebSocket: () => new TimedMessagesWebSocket([
      trendMessage,
      accelerationMessage(106, 50),
      accelerationMessage(113, 100),
    ]),
  });
  assert.equal(chartWrites.length, 2);
  assert.deepEqual(chartWrites.map((write) => write.interval), ["15m", "15m"]);
  assert.equal(new Set(chartWrites.map((write) => write.sourceKey)).size, 2);
} finally {
  wsUpgradeStore.close();
  rmSync(wsUpgradeDirectory, { recursive: true, force: true });
}

console.log("ok - Binance market alert workers and fixtures");

// Ticker frames out of order for one symbol (2026-12-08): an older frame never rolls the quote back.
{
  const seen = new Map();
  assert.equal(acceptTickerFrame(seen, "NVDAUSDT", 2_000, 5_000), 2_000);
  assert.equal(acceptTickerFrame(seen, "NVDAUSDT", 1_000, 6_000), null, "older event time: dropped");
  assert.equal(acceptTickerFrame(seen, "BTCUSDT", 1_000, 6_000), 1_000, "per symbol");
  assert.equal(acceptTickerFrame(seen, "NVDAUSDT", undefined, 7_000), 7_000, "no E: receive time");

  const dir = mkdtempSync(join(tmpdir(), "market-alerts-ws-order-"));
  const store = openMarketAlertsStore(join(dir, "alerts.sqlite"));
  try {
    const e1 = Date.now() + 60_000;
    await startVolatilityWebSocketWorker({
      client: websocketClient(), store, config: { wsTopN: 1, wsRankRefreshMs: 10 },
      createWebSocket: () => new FakeWebSocket([
        JSON.stringify({ stream: "btcusdt@ticker", data: { s: "BTCUSDT", E: e1, c: "120", P: "20", q: "7000" } }),
        JSON.stringify({ stream: "btcusdt@ticker", data: { s: "BTCUSDT", E: e1 - 20_000, c: "90", P: "-10", q: "7000" } }),
      ]),
    });
    const row = store.getMarketTickers().find(t => t.symbol === "BTCUSDT");
    assert.deepEqual([row.price, row.updatedAt], [120, new Date(e1).toISOString()], "the 20 s older 90 frame is ignored");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("ok - out-of-order ticker frames never roll a quote back");
}
