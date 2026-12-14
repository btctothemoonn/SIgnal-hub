import { readHeldEquitySymbols } from "./equity-holdings-reader.ts";
import { equityBoardScanned } from "./equity-watchlist.ts";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readHoldingMonitoredSymbols } from "./holding-monitor-store.ts";
import { readRunnerBoardSymbols } from "./market-signals.ts";
import { contractUnit, fillAlphaValuations, pickByPrice } from "./market-valuations-alpha.ts";
import { getMarketAlertsConfig } from "./market-alerts-config.ts";
import type { MarketAlertsConfig } from "./market-alerts-config.ts";
import {
  evaluateRestVolatilitySignal,
  evaluateWsVolatilitySignal,
  isStableOrFiatBase,
  isTradFiContract,
  isVolatilityRecoveryCalm,
  scoreShortSqueeze,
  squeezeRecoveryDecision,
} from "./market-alerts-core.ts";
import type { VolatilityRules, VolatilitySignal } from "./market-alerts-core.ts";
import { qualifySqueeze, qualifySqueezeRecovery } from "./important-push-policy.ts";
import { buildPushCandleWindow } from "./market-push-freshness.ts";
import type { MarketPushObservation } from "./important-push-types.ts";
import { isUncertainMarketAlertDeliveryError } from "./market-alerts-delivery.ts";
import { CARD_CANDLE_MS, CARD_WINDOW_MS } from "./market-card-window.ts";
import { closedCardMinute } from "./market-volume-observations.ts";
import type { MarketCardMinute } from "./market-volume-observations.ts";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { dayOpenFromKlines, sgtDayChangePct, sgtDayStartMs, type DayOpen } from "./sgt-day.ts";

type Store = ReturnType<typeof openMarketAlertsStore>;
type JsonRecord = Record<string, unknown>;
type KlineRow = unknown[];
type TimedSqueezeRatio = { value: number | null; observedAt: string | null };
export type SqueezePositioning = { global: TimedSqueezeRatio; top: TimedSqueezeRatio; taker: TimedSqueezeRatio };

export type MarketValuation = {
  symbol: string;
  marketCapUsd: number | null;
  fdvUsd: number | null;
};

type MarketValuationRequest = {
  symbol: string;
  price: number;
};

export interface BinanceMarketClient {
  getExchangeInfo(): Promise<{ symbols?: JsonRecord[] }>;
  getTickers24h(): Promise<JsonRecord[]>;
  getKlines(symbol: string, interval: "1m" | "5m" | "15m", limit: number): Promise<KlineRow[]>;
  getFullyDilutedValuation?(symbol: string, price: number): Promise<number | null>;
  getMarketValuations?(markets: MarketValuationRequest[]): Promise<MarketValuation[]>;
  getPremiumIndex?(): Promise<JsonRecord[]>;
  getOpenInterestHistory?(symbol: string): Promise<JsonRecord[]>;
  getKlinesSince?(symbol: string, interval: "5m" | "15m" | "1h" | "1d", startTime: number, limit: number): Promise<KlineRow[]>;
  /** The 1h candle opening at `startTime`, in exactly one HTTP request (no retries). */
  getDayOpenKline?(symbol: string, startTime: number): Promise<KlineRow[]>;
  getHourlyOpenInterest?(symbol: string, limit: number): Promise<JsonRecord[]>;
  /** Settled funding rates of one contract in [startTime, endTime], oldest first (at most 1000 rows). */
  getFundingRateHistory?(symbol: string, startTime: number, endTime: number): Promise<JsonRecord[]>;
  getGlobalLongShortRatio?(symbol: string): Promise<number | null>;
  getTopTraderPositionRatio?(symbol: string): Promise<number | null>;
  getTakerBuySellRatio?(symbol: string): Promise<number | null>;
  getSqueezePositioning?(symbol: string): Promise<SqueezePositioning>;
  getSpotContext?(symbol: string): Promise<{
    ticker: JsonRecord | null;
    klines5m: KlineRow[];
  } | null>;
}

type DeliverAlert = (
  event: ReturnType<Store["insertMarketAlertEvent"]>,
) => Promise<{ status?: string; messageId?: number | null } | void>;

export type MarketAlertChartWriter = (input: {
  symbol: string;
  interval: "1m" | "5m" | "15m";
  klines: KlineRow[];
  generatedAt: string;
  sourceKey: string;
}) => Promise<{
  symbol: string;
  interval: string;
  updatedAt: string;
  sourceKey: string;
  removeSource?: (sourceKey: string) => Promise<void>;
  pruneOlder?: (sourceKey: string) => Promise<void>;
}>;

const MARKET_ALERT_CHART_INTERVAL = "15m" as const;
const LIQUIDATION_STREAM = "!forceOrder@arr";

function numberValue(value: unknown, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function nullableNumber(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeError(error: unknown) {
  return String((error as { message?: unknown })?.message ?? error ?? "unknown error")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .slice(0, 800);
}

function reportDeliveryError(callback: ((error: unknown) => void) | undefined, error: unknown) {
  if (!callback) return;
  try {
    callback(error);
  } catch (reportError) {
    console.error(`[MARKET-ALERT-ERROR-REPORT] ${safeError(reportError)}`);
  }
}

async function mapLimit<T, R>(
  values: T[],
  limit: number,
  operation: (value: T, index: number) => Promise<R>,
) {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), Math.max(1, values.length)) },
    async () => {
      while (cursor < values.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await operation(values[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function mergeConfig(overrides: Partial<MarketAlertsConfig> = {}): MarketAlertsConfig {
  return { ...getMarketAlertsConfig(), ...overrides };
}

export function createBinanceFuturesClient(
  configOverrides: Partial<MarketAlertsConfig> = {},
  runtime: {
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    signal?: AbortSignal;
    rateLimitStore?: Pick<
      Store,
      "reserveBinanceRequestSlot" | "deferBinanceRequests" | "getBinanceRequestDelay"
    >;
  } = {},
): BinanceMarketClient {
  const config = mergeConfig(configOverrides);
  const fetchImpl = runtime.fetch ?? fetch;
  const sleepImpl = runtime.sleep ?? ((ms: number) => delay(ms, undefined, { signal: runtime.signal }));
  const now = runtime.now ?? Date.now;
  const rateLimitStore = runtime.rateLimitStore;
  let requestGate = Promise.resolve();
  let nextRequestAt = 0;
  let blockedUntil = 0;

  async function reserveRequestSlot() {
    runtime.signal?.throwIfAborted();
    if (rateLimitStore) {
      while (true) {
        runtime.signal?.throwIfAborted();
        const waitMs = rateLimitStore.reserveBinanceRequestSlot({
          nowMs: now(),
          spacingMs: config.requestSpacingMs,
        });
        if (waitMs > 0) await sleepImpl(waitMs);
        const cooldownMs = Math.max(
          rateLimitStore.getBinanceRequestDelay(now()),
          blockedUntil - now(),
        );
        if (cooldownMs <= 0) return;
        await sleepImpl(cooldownMs);
      }
    }
    let release = () => {};
    const previous = requestGate;
    requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      let waitMs = Math.max(0, nextRequestAt - now(), blockedUntil - now());
      while (waitMs > 0) {
        await sleepImpl(waitMs);
        waitMs = Math.max(0, nextRequestAt - now(), blockedUntil - now());
      }
      nextRequestAt = now() + config.requestSpacingMs;
    } finally {
      release();
    }
  }

  function rateLimitDelay(response: Response, attempt: number) {
    const value = response.headers.get("retry-after")?.trim() ?? "";
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
    const retryAt = Date.parse(value);
    if (Number.isFinite(retryAt)) return Math.max(0, retryAt - now());
    return config.requestRetryBaseMs * 2 ** attempt;
  }

  async function requestJson(
    path: string,
    params?: Record<string, string | number>,
    baseUrl = config.restBaseUrl,
    attempts = 3,
  ) {
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, String(value));
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await reserveRequestSlot();
        const response = await fetchImpl(url, {
          headers: { "user-agent": "SignalHubMarketAlerts/1.0" },
          signal: runtime.signal
            ? AbortSignal.any([runtime.signal, AbortSignal.timeout(config.requestTimeoutMs)])
            : AbortSignal.timeout(config.requestTimeoutMs),
        });
        if (!response.ok) {
          const error = new Error(`HTTP ${response.status} ${response.statusText}`) as Error & {
            rateLimited?: boolean;
            retryAt?: number;
          };
          if (response.status === 429 || response.status === 418) {
            error.rateLimited = true;
            const retryAt = now() + rateLimitDelay(response, attempt);
            error.retryAt = retryAt;
            blockedUntil = Math.max(
              blockedUntil,
              retryAt,
            );
            rateLimitStore?.deferBinanceRequests(retryAt);
          }
          throw error;
        }
        const body = await response.json();
        if (
          body &&
          typeof body === "object" &&
          "code" in body &&
          numberValue((body as JsonRecord).code) < 0
        ) {
          throw new Error(`Binance API ${(body as JsonRecord).code}: ${(body as JsonRecord).msg}`);
        }
        return body;
      } catch (error) {
        runtime.signal?.throwIfAborted();
        lastError = error;
        if (attempt < attempts - 1 && !(error as { rateLimited?: boolean })?.rateLimited) {
          await sleepImpl(config.requestRetryBaseMs * 2 ** attempt);
        }
      }
    }
    throw Object.assign(new Error(`Binance request failed: ${safeError(lastError)}`),
      { rateLimited: Boolean((lastError as { rateLimited?: boolean })?.rateLimited), retryAt: (lastError as { retryAt?: number })?.retryAt });
  }

  async function getCoinGeckoValuations(
    markets: MarketValuationRequest[],
  ): Promise<MarketValuation[]> {
    const requested = markets
      .slice(0, 50)
      .map((market) => ({
        ...market,
        base: contractUnit(market.symbol).base.toLowerCase(),
        multiplier: contractUnit(market.symbol).multiplier,
      }));
    if (!requested.length) return [];
    try {
      const url = new URL("https://api.coingecko.com/api/v3/coins/markets");
      url.searchParams.set("vs_currency", "usd");
      url.searchParams.set("symbols", [...new Set(requested.map((item) => item.base))].join(","));
      url.searchParams.set("per_page", "50");
      url.searchParams.set("sparkline", "false");
      const response = await fetch(url, {
        headers: { "user-agent": "SignalHubMarketAlerts/1.0" },
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      });
      if (!response.ok) throw new Error(`CoinGecko HTTP ${response.status}`);
      const rows = (await response.json()) as JsonRecord[];
      return requested.map((market) => {
        // Several coins can share a ticker; keep the single one priced like the contract.
        const coin = Array.isArray(rows)
          ? pickByPrice(rows.filter((row) => stringValue(row.symbol).toLowerCase() === market.base),
            (row) => nullableNumber(row.current_price), market.price / market.multiplier,
            (row) => nullableNumber(row.market_cap)) ?? undefined
          : undefined;
        const marketCapUsd = nullableNumber(coin?.market_cap);
        const directFdv = nullableNumber(coin?.fully_diluted_valuation);
        const supply = nullableNumber(coin?.total_supply) ?? nullableNumber(coin?.max_supply);
        const fallbackFdv = supply && supply > 0 ? supply * market.price / market.multiplier : null;
        return {
          symbol: market.symbol,
          marketCapUsd: marketCapUsd && marketCapUsd > 0 ? marketCapUsd : null,
          fdvUsd: directFdv && directFdv > 0 ? directFdv : fallbackFdv,
        };
      });
    } catch {
      return requested.map((market) => ({
        symbol: market.symbol,
        marketCapUsd: null,
        fdvUsd: null,
      }));
    }
  }

  async function getMarketValuations(markets: MarketValuationRequest[]): Promise<MarketValuation[]> {
    const requested = markets.slice(0, 50);
    // CoinGecko first, then Binance Alpha's token list (perpetual-only coins), then CoinMarketCap.
    const geckoValues = await getCoinGeckoValuations(requested);
    const alphaValues = await fillAlphaValuations(requested, geckoValues, { timeoutMs: config.requestTimeoutMs });
    const { fillCmcValuations } = await import("./market-valuations-cmc.ts");
    return fillCmcValuations(requested, alphaValues, { timeoutMs: config.requestTimeoutMs });
  }

  return {
    getExchangeInfo: () => requestJson("/fapi/v1/exchangeInfo") as Promise<{ symbols?: JsonRecord[] }>,
    getTickers24h: () => requestJson("/fapi/v1/ticker/24hr") as Promise<JsonRecord[]>,
    getKlines: (symbol, interval, limit) =>
      requestJson("/fapi/v1/klines", { symbol, interval, limit }) as Promise<KlineRow[]>,
    getMarketValuations,
    getPremiumIndex: () => requestJson("/fapi/v1/premiumIndex") as Promise<JsonRecord[]>,
    getOpenInterestHistory: (symbol) =>
      requestJson("/futures/data/openInterestHist", {
        symbol,
        period: "5m",
        limit: 5,
      }) as Promise<JsonRecord[]>,
    // One HTTP request, no retries: the day-open refresher counts its own budget and backs off itself.
    getDayOpenKline: (symbol, startTime) =>
      requestJson("/fapi/v1/klines", { symbol, interval: "1h", startTime, limit: 1 }, config.restBaseUrl, 1) as Promise<KlineRow[]>,
    getKlinesSince: (symbol, interval, startTime, limit) =>
      requestJson("/fapi/v1/klines", { symbol, interval, startTime, limit }) as Promise<KlineRow[]>,
    getHourlyOpenInterest: (symbol, limit) =>
      requestJson("/futures/data/openInterestHist", { symbol, period: "1h", limit }) as Promise<JsonRecord[]>,
    getFundingRateHistory: (symbol, startTime, endTime) =>
      requestJson("/fapi/v1/fundingRate", { symbol, startTime, endTime, limit: 1000 }) as Promise<JsonRecord[]>,
    async getSqueezePositioning(symbol) {
      const read = async (path: string, field: string): Promise<TimedSqueezeRatio> => {
        const rows = await requestJson(path, { symbol, period: "5m", limit: 2 }) as JsonRecord[];
        const latest = rows.at(-1);
        const observedAt = path === "/futures/data/takerlongshortRatio"
          ? takerPeriodEndIso(latest?.timestamp, now())
          : sourceTimestampIso(latest?.timestamp);
        return { value: nullableNumber(latest?.[field]), observedAt };
      };
      const [global, top, taker] = await Promise.all([
        read("/futures/data/globalLongShortAccountRatio", "longShortRatio"),
        read("/futures/data/topLongShortPositionRatio", "longShortRatio"),
        read("/futures/data/takerlongshortRatio", "buySellRatio"),
      ]);
      return { global, top, taker };
    },
    async getGlobalLongShortRatio(symbol) {
      const rows = (await requestJson("/futures/data/globalLongShortAccountRatio", {
        symbol,
        period: "5m",
        limit: 2,
      })) as JsonRecord[];
      return nullableNumber(rows.at(-1)?.longShortRatio);
    },
    async getTopTraderPositionRatio(symbol) {
      const rows = (await requestJson("/futures/data/topLongShortPositionRatio", {
        symbol,
        period: "5m",
        limit: 2,
      })) as JsonRecord[];
      return nullableNumber(rows.at(-1)?.longShortRatio);
    },
    async getTakerBuySellRatio(symbol) {
      const rows = (await requestJson("/futures/data/takerlongshortRatio", {
        symbol,
        period: "5m",
        limit: 2,
      })) as JsonRecord[];
      return nullableNumber(rows.at(-1)?.buySellRatio);
    },
    async getSpotContext(symbol) {
      try {
        const [ticker, klines5m] = await Promise.all([
          requestJson("/api/v3/ticker/24hr", { symbol }, config.spotBaseUrl),
          requestJson(
            "/api/v3/klines",
            { symbol, interval: "5m", limit: 288 },
            config.spotBaseUrl,
          ),
        ]);
        return {
          ticker: ticker && typeof ticker === "object" && !Array.isArray(ticker)
            ? ticker as JsonRecord
            : null,
          klines5m: Array.isArray(klines5m) ? klines5m as KlineRow[] : [],
        };
      } catch {
        return null;
      }
    },
    async getFullyDilutedValuation(symbol, price) {
      const [valuation] = await getMarketValuations([{ symbol, price }]);
      return valuation?.fdvUsd ?? null;
    },
  };
}

export async function refreshTriggeredMarketValuations(input: {
  client: Pick<BinanceMarketClient, "getMarketValuations">;
  store: Pick<
    Store,
    "getMarketValuationRefreshCandidates" | "upsertMarketValuations"
  >;
  nowMs?: number;
  refreshIntervalMs?: number;
  extraSymbols?: string[];
}) {
  if (!input.client.getMarketValuations) return 0;
  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const candidates = input.store.getMarketValuationRefreshCandidates({
    triggeredSince: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
    staleBefore: new Date(nowMs - (input.refreshIntervalMs ?? 60 * 60 * 1000)).toISOString(),
    limit: 50,
    extraSymbols: input.extraSymbols,
  });
  if (!candidates.length) return 0;
  const received = await input.client.getMarketValuations(candidates);
  const bySymbol = new Map(received.map((valuation) => [valuation.symbol, valuation]));
  input.store.upsertMarketValuations(
    candidates.map((candidate) => bySymbol.get(candidate.symbol) ?? {
      symbol: candidate.symbol,
      marketCapUsd: null,
      fdvUsd: null,
    }),
    now,
  );
  return candidates.length;
}

export type SelectedMarket = {
  symbol: string;
  baseAsset: string;
  price: number;
  pct24h: number;
  quoteVolume: number;
  /** Binance's own time of this quote (ticker closeTime, or the WebSocket statistics close time). */
  quotedAtMs: number | null;
  meta: JsonRecord;
};

export function isActiveUsdtPerpetual(meta: JsonRecord) {
  return meta.status === "TRADING" && meta.quoteAsset === "USDT" &&
    stringValue(meta.symbol).endsWith("USDT") &&
    (meta.contractType === "PERPETUAL" || meta.contractType === "TRADIFI_PERPETUAL");
}

export function selectFuturesUniverse(
  exchangeInfo: { symbols?: JsonRecord[] },
  tickers: JsonRecord[],
  options: { topN: number; excludeTradFi: boolean },
) {
  const metaBySymbol = new Map(
    (exchangeInfo.symbols ?? []).map((meta) => [stringValue(meta.symbol), meta]),
  );
  return tickers
    .map((ticker) => {
      const symbol = stringValue(ticker.symbol).toUpperCase();
      const meta = metaBySymbol.get(symbol) ?? {};
      const contractType = stringValue(meta.contractType);
      const baseAsset = stringValue(meta.baseAsset).toUpperCase();
      const eligibleContract = contractType === "PERPETUAL" || isTradFiContract(meta);
      if (
        !symbol.endsWith("USDT") ||
        stringValue(meta.status) !== "TRADING" ||
        stringValue(meta.quoteAsset) !== "USDT" ||
        !eligibleContract ||
        isStableOrFiatBase(baseAsset) ||
        (options.excludeTradFi && isTradFiContract(meta))
      ) {
        return null;
      }
      return {
        symbol,
        baseAsset,
        price: numberValue(ticker.lastPrice),
        pct24h: numberValue(ticker.priceChangePercent),
        quoteVolume: numberValue(ticker.quoteVolume),
        quotedAtMs: nullableNumber(ticker.closeTime),
        meta,
      } satisfies SelectedMarket;
    })
    .filter((item): item is SelectedMarket => Boolean(item))
    .sort((left, right) => right.quoteVolume - left.quoteVolume)
    .slice(0, Math.max(1, options.topN));
}

export function includeTrackedMarkets(
  primary: SelectedMarket[],
  allMarkets: SelectedMarket[],
  trackedSymbols: Set<string>,
) {
  const included = new Set(primary.map((market) => market.symbol));
  const result = [...primary];
  for (const market of allMarkets) {
    if (!trackedSymbols.has(market.symbol) || included.has(market.symbol)) continue;
    included.add(market.symbol);
    result.push(market);
  }
  return result;
}

function klineOpen(row: KlineRow) {
  return numberValue(row?.[1]);
}

function klineHigh(row: KlineRow) {
  return numberValue(row?.[2]);
}

function klineClose(row: KlineRow) {
  return numberValue(row?.[4]);
}

function klineVolume(row: KlineRow) {
  return numberValue(row?.[5]);
}

function klineQuoteVolume(row: KlineRow) {
  return numberValue(row?.[7]);
}

function klineCloseTime(row: KlineRow) {
  return numberValue(row?.[6]);
}

function percentChange(current: number, previous: number) {
  return current && previous ? ((current / previous) - 1) * 100 : 0;
}

function average(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function volumeBaseline(rows: KlineRow[]) {
  const volumes = rows
    .slice(-30)
    .map(klineVolume)
    .sort((left, right) => left - right);
  const trimCount = Math.floor(volumes.length * 0.1);
  return average(trimCount > 0 ? volumes.slice(0, -trimCount) : volumes);
}

function candleStreak(rows: KlineRow[], direction: "green" | "red") {
  let count = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const open = klineOpen(rows[index]);
    const close = klineClose(rows[index]);
    if (direction === "green" ? close > open : close < open) count += 1;
    else break;
  }
  return count;
}

export function buildVolatilityInputFromKlines(input: {
  symbol: string;
  fiveMinuteKlines: KlineRow[];
  oneMinuteKlines: KlineRow[];
  ticker: JsonRecord | undefined;
  nowMs?: number;
}) {
  if (input.fiveMinuteKlines.length < 31 || input.oneMinuteKlines.length < 31) {
    throw new Error(`Kline data not enough for ${input.symbol}`);
  }
  const nowMs = input.nowMs ?? Date.now();
  const five = input.fiveMinuteKlines;
  const one = input.oneMinuteKlines;
  const latest5m = five.at(-1)!;
  const latest1m = one.at(-1)!;
  const rollingStart = five[Math.max(0, five.length - 5)];
  const average5m = volumeBaseline(five.slice(-31, -1));
  const average1m = volumeBaseline(one.slice(-31, -1));
  const pct25m = percentChange(klineClose(latest5m), klineOpen(rollingStart));
  return {
    symbol: input.symbol,
    price: numberValue(input.ticker?.lastPrice, klineClose(latest1m) || klineClose(latest5m)),
    pct1m: percentChange(klineClose(latest1m), klineOpen(latest1m)),
    pct5m: percentChange(klineClose(latest5m), klineOpen(latest5m)),
    pct25m,
    pct24h: numberValue(input.ticker?.priceChangePercent),
    candle5mPct: percentChange(klineClose(latest5m), klineOpen(latest5m)),
    streakGreen: candleStreak(five, "green"),
    streakRed: candleStreak(five, "red"),
    volRatio1m: average1m ? klineVolume(latest1m) / average1m : 0,
    volRatio5m: average5m ? klineVolume(latest5m) / average5m : 0,
    k1Closed: klineCloseTime(latest1m) <= nowMs,
    k5Closed: klineCloseTime(latest5m) <= nowMs,
    kTime: numberValue(latest5m[0]),
  };
}

/**
 * Event time of a ticker frame to accept, or null for a frame older than the last one accepted for the symbol.
 * Frames without a usable E fall back to the receive time.
 */
export function acceptTickerFrame(lastEventAt: Map<string, number>, symbol: string, eventMs: number | null | undefined, receivedMs: number) {
  const at = typeof eventMs === "number" && Number.isFinite(eventMs) && eventMs > 0 ? eventMs : receivedMs;
  const last = lastEventAt.get(symbol);
  if (last !== undefined && at < last) return null;
  lastEventAt.set(symbol, at);
  return at;
}

/** HTTP requests per scan for day opens (every attempt counts, failures and 429s included). */
export const DAY_OPEN_REQUEST_BUDGET = 60;
const DAY_OPEN_BACKOFF_MS = 60_000;
const DAY_OPEN_BACKOFF_MAX_MS = 15 * 60_000;

export type DayOpenRefreshState = { cursor: number; backoffUntil: number; rateLimitStreak: number };
const dayOpenState: DayOpenRefreshState = { cursor: 0, backoffUntil: 0, rateLimitStreak: 0 };

/** The change since today's 00:00 SGT at alert time, for the alert text; null when the open is unknown. */
export function dayPctAt(store: { getDayOpens?(nowMs?: number): Map<string, DayOpen> }, symbol: string, price: number, nowMs: number, quotedAtMs: number | null | undefined) {
  try {
    // Judged on the exchange's quote time: a 23:59:59 quote scanned at 00:00:01 gets no change ("今日 —").
    return sgtDayChangePct({ price, priceAtMs: quotedAtMs ?? 0, open: store.getDayOpens?.(nowMs).get(symbol), nowMs });
  } catch {
    return null;
  }
}

/**
 * Fills today's 00:00 SGT open (src/lib/sgt-day.ts) for symbols that lack one: the 1h candle opening at
 * 16:00 UTC, one HTTP request each. At most `budget` requests per call, each counted whether it succeeds,
 * fails or is rate-limited. BTC/ETH go first; the rest rotate from where the last call stopped, so failures
 * at the front never starve the tail. A 429/418 stops the round and backs off (doubling, up to 15 minutes).
 */
export async function refreshDayOpens(input: {
  client: Pick<BinanceMarketClient, "getDayOpenKline">;
  store: { getDayOpens(nowMs?: number): Map<string, DayOpen>; upsertDayOpens(rows: Array<{ symbol: string } & DayOpen>): void };
  symbols: readonly string[];
  nowMs: number;
  budget?: number;
  concurrency?: number;
  state?: DayOpenRefreshState;
  /** No request is started at or after this time (the caller's next scan). */
  deadlineMs?: number;
  now?: () => number;
}) {
  const clock = input.now ?? Date.now;
  const state = input.state ?? dayOpenState;
  const fetchOpen = input.client.getDayOpenKline;
  const result = { found: 0, requests: 0, rateLimited: false, skipped: false, deadline: false };
  if (!fetchOpen) return result;
  if (Math.max(input.nowMs, clock()) < state.backoffUntil) return { ...result, skipped: true };
  if (input.deadlineMs !== undefined && clock() >= input.deadlineMs) return { ...result, skipped: true, deadline: true };
  const have = input.store.getDayOpens(input.nowMs);
  const priority = ["BTCUSDT", "ETHUSDT"];
  const missing = [...new Set(input.symbols)].filter(symbol => !have.has(symbol));
  const first = priority.filter(symbol => missing.includes(symbol));
  const rest = missing.filter(symbol => !priority.includes(symbol));
  const start = rest.length ? state.cursor % rest.length : 0;
  const queue = [...first, ...rest.slice(start), ...rest.slice(0, start)].slice(0, input.budget ?? DAY_OPEN_REQUEST_BUDGET);
  const dayStart = sgtDayStartMs(input.nowMs);
  const found: Array<{ symbol: string } & DayOpen> = [];
  let next = 0;
  let restTried = 0;
  let retryAt = 0;
  let limitedAt = 0;
  const worker = async () => {
    while (next < queue.length && !result.rateLimited) {
      if (input.deadlineMs !== undefined && clock() >= input.deadlineMs) { result.deadline = true; break; }
      // Checked right before every send: once any request saw a 429 no further one goes out.
      if (clock() < state.backoffUntil) { result.rateLimited = true; break; }
      const symbol = queue[next++];
      result.requests += 1;
      if (!priority.includes(symbol)) restTried += 1;
      try {
        const open = dayOpenFromKlines(await fetchOpen(symbol, dayStart), input.nowMs);
        if (open) found.push({ symbol, ...open });
      } catch (error) {
        if ((error as { rateLimited?: boolean })?.rateLimited) {
          result.rateLimited = true;
          // Back off from when the 429 actually arrived, and never sooner than Binance's Retry-After.
          limitedAt = Math.max(limitedAt, clock());
          retryAt = Math.max(retryAt, Number((error as { retryAt?: number }).retryAt) || 0);
          state.backoffUntil = Math.max(state.backoffUntil, limitedAt + DAY_OPEN_BACKOFF_MS, retryAt);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(input.concurrency ?? 4, queue.length) }, worker));
  state.cursor = rest.length ? (start + restTried) % rest.length : 0;
  if (result.rateLimited) {
    state.rateLimitStreak += 1;
    const backoff = Math.min(DAY_OPEN_BACKOFF_MAX_MS, DAY_OPEN_BACKOFF_MS * 2 ** (state.rateLimitStreak - 1));
    state.backoffUntil = Math.max(state.backoffUntil, limitedAt + backoff, retryAt);
  } else {
    state.rateLimitStreak = 0;
  }
  if (found.length) input.store.upsertDayOpens(found);
  result.found = found.length;
  return result;
}

/**
 * The day-open refresher as its own background loop (PM #34): its own store connection, Binance client,
 * request budget and 429 backoff, one request at a time. It never runs inside the regular scan, so that scan
 * keeps its 60-second rhythm, and it is never starved by a slow scan. Symbols are every quote written in the
 * last hour by any scan (REST, squeeze, WebSocket).
 */
export async function runDayOpenLoop(input: {
  config?: MarketAlertsConfig;
  signal?: AbortSignal;
  intervalMs?: number;
  budget?: number;
  client?: Pick<BinanceMarketClient, "getDayOpenKline">;
  store?: ReturnType<typeof openMarketAlertsStore>;
  state?: DayOpenRefreshState;
  once?: boolean;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}) {
  const config = input.config ?? getMarketAlertsConfig();
  const store = input.store ?? openMarketAlertsStore();
  const ownsStore = !input.store;
  const client = input.client ?? createBinanceFuturesClient(config, { rateLimitStore: store, signal: input.signal });
  const clock = input.now ?? Date.now;
  const intervalMs = input.intervalMs ?? 60_000;
  const wait = input.wait ?? ((ms: number, signal?: AbortSignal) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
  }));
  const results = [];
  try {
    do {
      const startedAt = clock();
      try {
        const symbols = store.getMarketTickers(startedAt)
          .filter(t => startedAt - Date.parse(t.updatedAt) < 3_600_000).map(t => t.symbol);
        results.push(await refreshDayOpens({ client, store, symbols, nowMs: startedAt, budget: input.budget,
          concurrency: 1, state: input.state, now: clock }));
      } catch { /* next round */ }
      if (input.once || input.signal?.aborted) break;
      await wait(Math.max(1_000, intervalMs - (clock() - startedAt)), input.signal);
    } while (!input.signal?.aborted);
  } finally {
    if (ownsStore) store.close();
  }
  return results;
}

function tickerInputs(markets: SelectedMarket[], updatedAt: string) {
  return markets.map((market) => ({
    symbol: market.symbol,
    price: market.price,
    pct24h: market.pct24h,
    quoteVolume: market.quoteVolume,
    updatedAt,
    // The SGT day of the displayed change is judged on this exchange time, never on when we scanned.
    quotedAt: market.quotedAtMs ? new Date(market.quotedAtMs).toISOString() : null,
  }));
}

function volatilityReasons(signal: VolatilitySignal) {
  const direction = signal.side === "LONG" ? "上涨" : "下跌";
  return [
    `近25m${direction}${Math.abs(signal.changePct).toFixed(2)}%`,
    `成交量比${signal.volumeRatio.toFixed(2)}x`,
    signal.statusText,
  ];
}

type FdvCache = Map<string, { value: number | null; expiresAt: number }>;
const restFdvCache: FdvCache = new Map();
const injectedFdvCaches = new WeakMap<BinanceMarketClient, FdvCache>();

async function isFdvEligible(
  market: SelectedMarket,
  client: BinanceMarketClient,
  minFdvUsd: number,
  minQuoteVolumeUsd = 0,
  cache?: FdvCache,
) {
  // A thin contract can spike on a single taker order; require real 24h
  // turnover before FDV/CMC checks so low-liquidity wicks never alert.
  if (
    minQuoteVolumeUsd > 0 &&
    Number.isFinite(market.quoteVolume) &&
    market.quoteVolume < minQuoteVolumeUsd
  ) {
    return false;
  }
  if (isTradFiContract(market.meta) || !client.getFullyDilutedValuation) return true;
  const now = Date.now();
  const cached = cache?.get(market.symbol);
  const fdv = cached && cached.expiresAt > now
    ? cached.value
    : await client.getFullyDilutedValuation(market.symbol, market.price);
  if (cache && (!cached || cached.expiresAt <= now)) {
    if (cache.size >= 2048) cache.delete(cache.keys().next().value!);
    cache.set(market.symbol, { value: fdv, expiresAt: now + (fdv === null ? 60_000 : 600_000) });
  }
  return fdv === null || !Number.isFinite(fdv) || fdv <= 0 || fdv >= minFdvUsd;
}

async function persistMarketAlertChart(input: {
  event: ReturnType<Store["insertMarketAlertEvent"]>;
  client: BinanceMarketClient;
  store: Store;
  writeChart?: MarketAlertChartWriter;
  nowMs?: number;
}) {
  if (!input.writeChart) return;
  try {
    const interval = MARKET_ALERT_CHART_INTERVAL;
    const klines = await input.client.getKlines(input.event.symbol, interval, 120);
    const occurredAtMs = Date.parse(input.event.occurredAt);
    const createdAtMs = Date.parse(input.event.createdAt);
    const sourceKey = [
      Math.max(0, Number.isFinite(occurredAtMs) ? occurredAtMs : 0)
        .toString()
        .padStart(13, "0"),
      Math.max(0, Number.isFinite(createdAtMs) ? createdAtMs : 0)
        .toString()
        .padStart(13, "0"),
      createHash("sha256").update(input.event.id).digest("hex").slice(0, 12),
    ].join("_");
    const generatedAt = new Date().toISOString();
    const result = await input.writeChart({
      symbol: input.event.symbol,
      interval,
      klines,
      generatedAt,
      sourceKey,
    });
    const registration = input.store.upsertMarketAlertChart({
      symbol: input.event.symbol,
      eventId: input.event.id,
      interval: result.interval,
      updatedAt: result.updatedAt,
      sourceKey: result.sourceKey,
    });
    if (!registration.accepted) {
      await result.removeSource?.(result.sourceKey);
    } else if (result.pruneOlder) {
      await result.pruneOlder(result.sourceKey);
    } else if (registration.replacedSourceKey) {
      await result.removeSource?.(registration.replacedSourceKey);
    }
    input.store.clearMarketAlertChartRetry(input.event.symbol);
  } catch (error) {
    input.store.markMarketAlertChartRetry(input.event.symbol, input.nowMs ?? Date.now());
    console.error(`[MARKET-ALERT-CHART] ${input.event.symbol}: ${safeError(error)}`);
  }
}

const MARKET_ALERT_CHART_IN_FLIGHT = 2;

function createMarketAlertChartQueue(input: {
  client: BinanceMarketClient;
  store: Store;
  writeChart?: MarketAlertChartWriter;
  now?: () => number;
}) {
  const pending = new Set<Promise<void>>();
  const waiting: Array<{ event: ReturnType<Store["insertMarketAlertEvent"]>; nowMs: number }> = [];
  const pump = () => {
    while (pending.size < MARKET_ALERT_CHART_IN_FLIGHT && waiting.length > 0) {
      const next = waiting.shift();
      if (!next) break;
      const task = persistMarketAlertChart({
        ...input,
        event: next.event,
        nowMs: next.nowMs,
      });
      pending.add(task);
      const release = () => {
        pending.delete(task);
        pump();
      };
      void task.then(release, release);
    }
  };
  const enqueue = (event: ReturnType<Store["insertMarketAlertEvent"]>) => {
    if (!input.writeChart) return;
    waiting.push({ event, nowMs: input.now?.() ?? Date.now() });
    pump();
  };
  const drain = async () => {
    while (pending.size > 0 || waiting.length > 0) {
      pump();
      if (pending.size === 0) break;
      await Promise.allSettled([...pending]);
    }
  };
  return { enqueue, drain };
}

async function persistVolatilitySignal(input: {
  metrics: ReturnType<typeof buildVolatilityInputFromKlines>;
  fetchedAt: string;
  signal: VolatilitySignal;
  market: SelectedMarket;
  store: Store;
  owner: string;
  nowMs: number;
  deliverAlert?: DeliverAlert;
  scheduleChart?: (event: ReturnType<Store["insertMarketAlertEvent"]>) => void;
  onDeliveryError?: (error: unknown) => void;
  isEligible?: () => Promise<boolean>;
  rules: VolatilityRules;
  equityBoardOnly?: boolean;
}) {
  const key = `${input.signal.side}:${input.signal.symbol}`;
  const reservation = input.store.reserveVolatilityAlert({
    key,
    strength: input.signal.strengthPct,
    nowMs: input.nowMs,
    owner: input.owner,
    rules: input.rules,
  });
  if (!reservation.send || !reservation.next) return false;
  let event: ReturnType<Store["insertMarketAlertEvent"]> | null = null;
  let chartScheduled = false;
  const scheduleChart = () => {
    if (!event || chartScheduled) return;
    chartScheduled = true;
    input.scheduleChart?.(event);
  };
  try {
    if (input.isEligible && !(await input.isEligible())) {
      input.store.releaseVolatilityAlert(key, input.owner);
      return false;
    }
    const occurredAt = new Date(input.signal.occurredAtMs || input.nowMs).toISOString();
    event = input.store.insertMarketAlertEvent({
      id: `volatility:${input.signal.side}:${input.signal.symbol}:${input.signal.occurredAtMs || input.nowMs}:${input.signal.level}`,
      type: "volatility",
      symbol: input.signal.symbol,
      side: input.signal.side,
      level: input.signal.level,
      stage: input.signal.stage,
      trigger: input.signal.trigger,
      source: input.owner.startsWith("ws:") ? "ws" : "rest",
      price: input.signal.price,
      changePct: input.signal.changePct,
      volumeRatio: input.signal.volumeRatio,
      score: null,
      triggerInputs: { ...input.metrics, rules: input.rules, fetchedAt: input.fetchedAt },
      metrics: {
        strengthPct: input.signal.strengthPct,
        pct24h: input.market.pct24h,
        dayPct: dayPctAt(input.store, input.signal.symbol, input.signal.price, input.nowMs, input.market.quotedAtMs),
        quoteVolume: input.market.quoteVolume,
        statusText: input.signal.statusText,
        ...(input.equityBoardOnly ? { equityBoardOnly: true } : {}),
      },
      reasons: volatilityReasons(input.signal),
      occurredAt,
    });
    if (input.deliverAlert && !input.equityBoardOnly) {
      try {
        const receipt = await input.deliverAlert(event);
        if (receipt?.status === "sent") {
          input.store.updateMarketAlertDelivery(
            event.id,
            "sent",
            receipt.messageId ?? null,
          );
        }
      } catch (error) {
        const uncertain = isUncertainMarketAlertDeliveryError(error);
        if (uncertain) {
          if (!input.store.commitVolatilityAlertUncertain(
            key,
            input.owner,
            reservation.next,
            event.id,
          )) {
            throw new Error(`volatility state commit lost ownership for ${key}`);
          }
          reportDeliveryError(input.onDeliveryError, error);
          console.error(`[MARKET-ALERT-DELIVERY] ${event.symbol}: ${safeError(error)}`);
          scheduleChart();
          return true;
        }
        input.store.updateMarketAlertDelivery(event.id, "failed");
        reportDeliveryError(input.onDeliveryError, error);
        throw error;
      }
    }
    if (!input.store.commitVolatilityAlert(key, input.owner, reservation.next)) {
      throw new Error(`volatility state commit lost ownership for ${key}`);
    }
    scheduleChart();
    return true;
  } catch (error) {
    input.store.releaseVolatilityAlert(key, input.owner);
    scheduleChart();
    throw error;
  }
}

function restScanSymbols(
  markets: SelectedMarket[],
  config: MarketAlertsConfig,
  nowMs: number,
  prioritySymbols = new Set<string>(),
) {
  const core = markets.slice(0, config.restCoreN);
  const coreSymbols = new Set(core.map((market) => market.symbol));
  const priority = markets.filter(
    (market) => prioritySymbols.has(market.symbol) && !coreSymbols.has(market.symbol),
  );
  const extended = markets.slice(config.restCoreN).filter(
    (market) => !prioritySymbols.has(market.symbol),
  );
  const groups = Math.max(1, config.restExtendedIntervalMin);
  const group = Math.floor(nowMs / 60_000) % groups;
  return [
    ...core,
    ...priority,
    ...extended.filter((_, index) => index % groups === group),
  ];
}

export async function runVolatilityRestScan(input: {
  client?: BinanceMarketClient;
  store?: Store;
  nowMs?: number;
  config?: Partial<MarketAlertsConfig>;
  deliverAlert?: DeliverAlert;
  writeChart?: MarketAlertChartWriter;
} = {}) {
  const config = mergeConfig(input.config);
  const store = input.store ?? openMarketAlertsStore();
  const client = input.client ?? createBinanceFuturesClient(config, { rateLimitStore: store });
  const ownsStore = !input.store;
  const nowMs = input.nowMs ?? Date.now();
  const scanIso = new Date(nowMs).toISOString();
  const fdvCache = input.client ? injectedFdvCaches.get(client) ?? new Map() : restFdvCache;
  if (input.client) injectedFdvCaches.set(client, fdvCache);
  const chartQueue = createMarketAlertChartQueue({
    client,
    store,
    writeChart: input.writeChart,
    now: () => nowMs,
  });
  try {
    store.setMarketAlertsHeartbeat({
      worker: "volatility-rest",
      status: "starting",
      detail: "正在读取 Binance 合约行情",
      now: scanIso,
    });
    store.pruneMarketAlertsRetention?.(nowMs);
    const [exchangeInfo, tickers] = await Promise.all([
      client.getExchangeInfo(),
      client.getTickers24h(),
    ]);
    const allMarkets = selectFuturesUniverse(exchangeInfo, tickers, {
      topN: Math.max(1, tickers.length),
      excludeTradFi: false,
    });
    const activeVolatilitySymbols = new Set(store.getActiveVolatilitySymbols());
    const triggeredSince = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const trackedSymbols = new Set([
      ...readHoldingMonitoredSymbols(),
      ...store.getRecentlyTriggeredSymbols(triggeredSince),
      ...activeVolatilitySymbols,
    ]);
    const rankedAndTracked = includeTrackedMarkets(
      allMarkets.slice(0, config.restTopN),
      allMarkets,
      trackedSymbols,
    );
    const included = new Set(rankedAndTracked.map(market => market.symbol));
    // Stock contracts for the US board: its AI watchlist, the Asian AI 24h contracts and any held stock
    // contract (src/lib/equity-watchlist.ts). Other stock perpetuals are not scanned.
    const typeOf = (market: { meta: JsonRecord }) => String(market.meta.underlyingType ?? "");
    const stockMarkets = allMarkets.filter(market => typeOf(market) !== "" && typeOf(market) !== "COIN");
    const heldStocks = readHeldEquitySymbols(new Set(stockMarkets.map(market => market.symbol)));
    const additionalEquities = stockMarkets.filter(market => !included.has(market.symbol) && isActiveUsdtPerpetual(market.meta) &&
      equityBoardScanned(market.symbol, typeOf(market), heldStocks));
    // All equity quotes are already in ticker/24hr. Only liquid additions need K-line requests.
    // Run-board coins outside the scan still need a quote row for their card's volume and market cap; no extra request.
    const runnerSymbols = new Set(readRunnerBoardSymbols());
    const runnerQuotes = allMarkets.filter(market => runnerSymbols.has(market.symbol) && !included.has(market.symbol));
    store.upsertMarketTickers(tickerInputs([...rankedAndTracked, ...additionalEquities, ...runnerQuotes], scanIso));
    const liquidEquities = additionalEquities.filter(market => market.quoteVolume >= config.minQuoteVolumeUsd);
    const markets = [...rankedAndTracked, ...liquidEquities];
    const valuationRefreshes = await refreshTriggeredMarketValuations({
      client,
      store,
      nowMs,
      extraSymbols: [...runnerSymbols],
    });
    const selected = restScanSymbols(
      markets,
      config,
      nowMs,
      activeVolatilitySymbols,
    );
    const chartBackfills = input.writeChart
      ? store.getMarketAlertChartBackfillEvents({
          since: new Date(
            nowMs - config.chartBackfillHours * 60 * 60 * 1_000,
          ).toISOString(),
          symbols: allMarkets.map((market) => market.symbol),
          limit: config.chartBackfillPerScan,
          nowMs,
        })
      : [];
    let latestError: string | null = null;
    const results = await mapLimit(selected, 12, async (market) => {
      try {
        const [fiveMinuteKlines, oneMinuteKlines] = await Promise.all([
          client.getKlines(market.symbol, "5m", 36),
          client.getKlines(market.symbol, "1m", 40),
        ]);
        const fetchedAt = new Date().toISOString();
        const equityBoardOnly = !included.has(market.symbol);
        if (equityBoardOnly) {
          const minutes = oneMinuteKlines.map(row => closedCardMinute(market.symbol, row, false, nowMs))
            .filter((minute): minute is MarketCardMinute => minute !== null);
          store.recordCardMinutes(minutes, nowMs);
        }
        const metrics = buildVolatilityInputFromKlines({
          symbol: market.symbol,
          fiveMinuteKlines: fiveMinuteKlines.slice(-36),
          oneMinuteKlines,
          ticker: tickers.find((ticker) => stringValue(ticker.symbol) === market.symbol),
          nowMs,
        });
        const signal = evaluateRestVolatilitySignal(metrics, config.volatilityRules);
        const recoveryCalm = isVolatilityRecoveryCalm(metrics);
        if (signal?.side !== "LONG" && recoveryCalm) {
          store.recoverVolatilityAlert(`LONG:${market.symbol}`, nowMs);
        } else if (!recoveryCalm) {
          store.resetVolatilityRecovery(`LONG:${market.symbol}`, nowMs);
        }
        if (signal?.side !== "SHORT" && recoveryCalm) {
          store.recoverVolatilityAlert(`SHORT:${market.symbol}`, nowMs);
        } else if (!recoveryCalm) {
          store.resetVolatilityRecovery(`SHORT:${market.symbol}`, nowMs);
        }
        if (!signal) return false;
        return persistVolatilitySignal({
          metrics, fetchedAt,
          signal,
          market,
          store,
          owner: `rest:${process.pid}:${market.symbol}:${nowMs}`,
          equityBoardOnly,
          rules: config.volatilityRules,
          nowMs,
          deliverAlert: input.deliverAlert,
          scheduleChart: chartQueue.enqueue,
          onDeliveryError: (error) => {
            latestError = safeError(error);
          },
          isEligible: () =>
            isFdvEligible(
              market,
              client,
              config.minFdvUsd,
              config.minQuoteVolumeUsd,
              fdvCache,
            ),
        });
      } catch (error) {
        latestError = safeError(error);
        console.error(`[VOLATILITY-REST] ${market.symbol}: ${safeError(error)}`);
        return false;
      }
    });
    for (const event of chartBackfills) chartQueue.enqueue(event);
    const alerts = results.filter(Boolean).length;
    store.setMarketAlertsHeartbeat({
      worker: "volatility-rest",
      status: "live",
      detail: `扫描 ${selected.length} 个合约，新增 ${alerts} 条预警`,
      meta: {
        primaryUniverse: Math.min(config.restTopN, allMarkets.length),
        tracked: rankedAndTracked.length - Math.min(config.restTopN, allMarkets.length),
        additionalEquityQuotes: additionalEquities.length,
        additionalEquityScans: liquidEquities.length,
        universe: markets.length,
        scanned: selected.length,
        alerts,
        valuationRefreshes,
        chartBackfills: chartBackfills.length,
      },
      lastError: latestError,
      now: new Date().toISOString(),
    });
    return { universe: markets.length, scanned: selected.length, alerts };
  } catch (error) {
    store.setMarketAlertsHeartbeat({
      worker: "volatility-rest",
      status: "error",
      detail: safeError(error),
      now: new Date().toISOString(),
    });
    throw error;
  } finally {
    await chartQueue.drain();
    if (ownsStore) store.close();
  }
}

function sourceTimestampIso(value: unknown): string | null {
  const timestamp = nullableNumber(value);
  if (timestamp === null || timestamp <= 0 || timestamp > 8.64e15) return null;
  return new Date(timestamp).toISOString();
}

function takerPeriodEndIso(value: unknown, collectedAtMs: number): string | null {
  if ((typeof value !== "number" && typeof value !== "string") || !Number.isFinite(collectedAtMs)) return null;
  const startedAt = nullableNumber(value);
  if (startedAt === null || startedAt <= 0) return null;
  // Binance taker timestamps mark the start of the requested 5m period.
  // Unclosed periods keep their ratio value but cannot supply push freshness evidence.
  const completedAt = startedAt + 300_000;
  return completedAt <= collectedAtMs ? sourceTimestampIso(completedAt) : null;
}

function oldestCompleteSourceTime(values: Array<string | null>): string {
  if (values.some(value => !value || !Number.isFinite(Date.parse(value)))) return "";
  return new Date(Math.min(...values.map(value => Date.parse(value!)))).toISOString();
}

function openInterestMetrics(rows: JsonRecord[]) {
  if (!Array.isArray(rows) || rows.length < 4) return null;
  const latest = nullableNumber(rows.at(-1)?.sumOpenInterestValue);
  const prior = nullableNumber(rows.at(-4)?.sumOpenInterestValue);
  if (!latest || !prior) return null;
  return {
    oiNotional: latest,
    oiGrowth15m: ((latest / prior) - 1) * 100,
    observedAt: sourceTimestampIso(rows.at(-1)?.timestamp),
  };
}

async function enrichSqueezeMetrics(
  symbol: string,
  base: {
    funding: number;
    basis: number;
    oiNotional: number;
    oiGrowth15m: number;
    premiumAt: string | null;
    openInterestAt: string | null;
  },
  client: BinanceMarketClient,
) {
  if (!client.getSqueezePositioning && (
    !client.getGlobalLongShortRatio ||
    !client.getTopTraderPositionRatio ||
    !client.getTakerBuySellRatio
  )) {
    return null;
  }
  const [klines, positioning] =
    await Promise.all([
      client.getKlines(symbol, "5m", 25),
      client.getSqueezePositioning ? client.getSqueezePositioning(symbol) : Promise.all([
        client.getGlobalLongShortRatio!(symbol), client.getTopTraderPositionRatio!(symbol), client.getTakerBuySellRatio!(symbol),
      ]).then(([global, top, taker]): SqueezePositioning => ({
        global: { value: global, observedAt: null }, top: { value: top, observedAt: null }, taker: { value: taker, observedAt: null },
      })),
    ]);
  if (klines.length < 22) return null;
  const latest = klines.at(-1)!;
  const old = klines.at(-4)!;
  const priorHigh = Math.max(...klines.slice(-21, -1).map(klineHigh));
  const priorQuoteVolumes = klines.slice(-22, -2).map(klineQuoteVolume);
  const averageQuoteVolume = average(priorQuoteVolumes);
  return {
    ...base,
    price: klineClose(latest),
    priceChange15m: percentChange(klineClose(latest), klineClose(old)),
    volRatio: averageQuoteVolume
      ? klineQuoteVolume(klines.at(-2)!) / averageQuoteVolume
      : 0,
    breakout20: klineClose(latest) > priorHigh,
    globalLongShortRatio: positioning.global.value,
    topTraderLongShortRatio: positioning.top.value,
    takerBuySellRatio: positioning.taker.value,
    observedAt: oldestCompleteSourceTime([base.premiumAt, base.openInterestAt, positioning.global.observedAt, positioning.top.observedAt, positioning.taker.observedAt]),
    candleWindow: buildPushCandleWindow(klines, 300000, 22),
    sourceTimes: { premiumAt: base.premiumAt, openInterestAt: base.openInterestAt,
      globalPositionAt: positioning.global.observedAt, topPositionAt: positioning.top.observedAt, takerAt: positioning.taker.observedAt,
      priceCandleOpenAt: sourceTimestampIso(latest[0]), priceCandleCloseAt: sourceTimestampIso(latest[6]),
      volumeCandleCloseAt: sourceTimestampIso(klines.at(-2)?.[6]) },
  };
}

export async function runSqueezeScan(input: {
  client?: BinanceMarketClient;
  store?: Store;
  nowMs?: number;
  now?: () => number;
  config?: Partial<MarketAlertsConfig>;
  deliverAlert?: DeliverAlert;
  writeChart?: MarketAlertChartWriter;
} = {}) {
  const config = mergeConfig(input.config);
  const store = input.store ?? openMarketAlertsStore();
  const client = input.client ?? createBinanceFuturesClient(config, { rateLimitStore: store });
  const ownsStore = !input.store;
  const clock = input.now ?? Date.now;
  const nowMs = input.nowMs ?? clock();
  const scanIso = new Date(nowMs).toISOString();
  const chartQueue = createMarketAlertChartQueue({
    client,
    store,
    writeChart: input.writeChart,
    now: () => nowMs,
  });
  try {
    if (!client.getPremiumIndex || !client.getOpenInterestHistory) {
      throw new Error("Binance client does not support squeeze metrics");
    }
    store.setMarketAlertsHeartbeat({
      worker: "squeeze",
      status: "starting",
      detail: "正在扫描轧空条件",
      now: scanIso,
    });
    store.pruneMarketAlertsRetention?.(nowMs);
    const [exchangeInfo, tickers, premiums] = await Promise.all([
      client.getExchangeInfo(),
      client.getTickers24h(),
      client.getPremiumIndex(),
    ]);
    const active = store.getTrackedSqueezeSignals();
    const allMarkets = selectFuturesUniverse(exchangeInfo, tickers, {
      topN: Math.max(1, tickers.length),
      excludeTradFi: true,
    });
    const markets = includeTrackedMarkets(
      allMarkets.slice(0, config.squeezeTopN),
      allMarkets,
      new Set([...active.map((signal) => signal.symbol), ...readHoldingMonitoredSymbols()]),
    );
    store.upsertMarketTickers(tickerInputs(markets, scanIso));
    const premiumBySymbol = new Map(
      premiums.map((row) => [stringValue(row.symbol), row]),
    );
    const oiRows = await mapLimit(markets, config.squeezeWorkers, async (market) => {
      try {
        const rows = await client.getOpenInterestHistory!(market.symbol);
        return { market, oi: openInterestMetrics(rows) };
      } catch (error) {
        console.error(`[SQUEEZE-OI] ${market.symbol}: ${safeError(error)}`);
        return { market, oi: null };
      }
    });
    const covered = oiRows.filter((item) => item.oi).length;
    const minimumCoverage = Math.max(1, Math.ceil(markets.length * 0.7));
    if (covered < minimumCoverage) {
      throw new Error(`OI coverage too low: ${covered}/${markets.length}`);
    }
    const coarse = new Map<
      string,
      { funding: number; basis: number; oiNotional: number; oiGrowth15m: number; premiumAt: string | null; openInterestAt: string | null }
    >();
    const candidates: SelectedMarket[] = [];
    for (const item of oiRows) {
      if (!item.oi) continue;
      const premium = premiumBySymbol.get(item.market.symbol);
      const funding = nullableNumber(premium?.lastFundingRate);
      const mark = nullableNumber(premium?.markPrice);
      const index = nullableNumber(premium?.indexPrice);
      if (funding === null || mark === null || index === null || !index) continue;
      const base = {
        funding,
        basis: (mark / index) - 1,
        oiNotional: item.oi.oiNotional,
        oiGrowth15m: item.oi.oiGrowth15m,
        premiumAt: sourceTimestampIso(premium?.time),
        openInterestAt: item.oi.observedAt,
      };
      coarse.set(item.market.symbol, base);
      if (
        funding <= -0.0003 &&
        base.oiGrowth15m >= 4 &&
        base.oiNotional >= config.minOiNotional * 0.5
      ) {
        candidates.push(item.market);
      }
    }
    const detailed = await mapLimit(
      candidates,
      Math.min(config.squeezeWorkers, 8),
      async (market) => {
        try {
          const metrics = await enrichSqueezeMetrics(
            market.symbol,
            coarse.get(market.symbol)!,
            client,
          );
          return metrics ? { market, metrics } : null;
        } catch (error) {
          console.error(`[SQUEEZE-DETAIL] ${market.symbol}: ${safeError(error)}`);
          return null;
        }
      },
    );
    const scored = detailed
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((item) => ({
        ...item,
        result: scoreShortSqueeze(item.metrics, {
          minOiNotional: config.minOiNotional,
        }),
      }))
      .sort((left, right) => right.result.score - left.result.score);

    const completedAtMs = clock();
    const fetchedAt = new Date(completedAtMs).toISOString();
    const detailedBySymbol = new Map(scored.map(item => [item.market.symbol, item]));
    const pushObservations: MarketPushObservation[] = [];
    for (const [symbol, base] of coarse) {
      const item = detailedBySymbol.get(symbol);
      let observation = item ? qualifySqueeze({ symbol, metrics: item.metrics, minOiNotional: config.minOiNotional,
        observedAt: item.metrics.observedAt, fetchedAt, scanId: `squeeze:${nowMs}`, recovered: false, candleWindow: item.metrics.candleWindow }, completedAtMs) : null;
      if (observation?.classification !== "qualified") {
        const recovery = qualifySqueezeRecovery({ symbol, funding: base.funding, oiGrowth15m: base.oiGrowth15m,
          observedAt: oldestCompleteSourceTime([base.premiumAt, base.openInterestAt]), fetchedAt,
          sampleId: base.openInterestAt ?? "", scanId: `squeeze:${nowMs}` }, completedAtMs);
        observation = { ...recovery, ...observation, classification: recovery.classification, recoveryEvidence: recovery.recoveryEvidence,
          squeezeMetrics: item?.metrics, minOiNotional: config.minOiNotional };
      }
      observation.sourceTimes = item?.metrics.sourceTimes ?? { premiumAt: base.premiumAt, openInterestAt: base.openInterestAt };
      pushObservations.push(observation);
    }
    store.commitSqueezePushScan({ pushObservations, scannedAt: fetchedAt });

    const eligibleSymbols = new Set(
      scored.filter((item) => item.result.eligible).map((item) => item.market.symbol),
    );
    for (const signal of active) {
      if (eligibleSymbols.has(signal.symbol)) {
        store.updateSqueezeRecovery(signal.symbol, false);
        continue;
      }
      const base = coarse.get(signal.symbol);
      const recovered = squeezeRecoveryDecision(
        base
          ? { funding: base.funding, oiGrowth15m: base.oiGrowth15m }
          : null,
      );
      if (recovered !== null) store.updateSqueezeRecovery(signal.symbol, recovered);
    }

    let alerts = 0;
    for (const item of scored) {
      if (!item.result.eligible) continue;
      const level = item.result.level;
      if (!store.beginSqueezeDelivery(item.market.symbol, level, nowMs)) continue;
      let event: ReturnType<Store["insertMarketAlertEvent"]> | null = null;
      let chartScheduled = false;
      const scheduleChart = () => {
        if (!event || chartScheduled) return;
        chartScheduled = true;
        chartQueue.enqueue(event);
      };
      try {
        event = store.insertMarketAlertEvent({
          id: `short_squeeze:LONG:${item.market.symbol}:${nowMs}:${level}`,
          type: "short_squeeze",
          symbol: item.market.symbol,
          side: "LONG",
          level,
          stage: item.result.stage,
          trigger: item.result.stage,
          source: "squeeze",
          price: item.metrics.price,
          changePct: item.metrics.priceChange15m,
          volumeRatio: item.metrics.volRatio,
          score: item.result.score,
          triggerInputs: { fetchedAt, minOiNotional: config.minOiNotional, breakout20: item.metrics.breakout20 },
          metrics: {
            funding: item.metrics.funding,
            basis: item.metrics.basis,
            oiGrowth15m: item.metrics.oiGrowth15m,
            oiNotional: item.metrics.oiNotional,
            priceChange15m: item.metrics.priceChange15m,
            globalLongShortRatio: item.metrics.globalLongShortRatio,
            topTraderLongShortRatio: item.metrics.topTraderLongShortRatio,
            takerBuySellRatio: item.metrics.takerBuySellRatio,
            observedAt: item.metrics.observedAt,
            sourceTimes: item.metrics.sourceTimes,
            candleWindow: item.metrics.candleWindow,
            pct24h: item.market.pct24h,
            dayPct: dayPctAt(store, item.market.symbol, item.metrics.price, nowMs, item.market.quotedAtMs),
            quoteVolume: item.market.quoteVolume,
          },
          reasons: item.result.reasons,
          occurredAt: scanIso,
        });
        if (input.deliverAlert) {
          try {
            const receipt = await input.deliverAlert(event);
            if (receipt?.status === "sent") {
              store.updateMarketAlertDelivery(
                event.id,
                "sent",
                receipt.messageId ?? null,
              );
            }
          } catch (error) {
            const uncertain = isUncertainMarketAlertDeliveryError(error);
            if (uncertain) {
              if (!store.commitSqueezeDeliveryUncertain(
                item.market.symbol,
                level,
                event.id,
                safeError(error),
              )) {
                throw new Error(
                  `squeeze delivery guard lost ownership for ${item.market.symbol}:${level}`,
                );
              }
            } else {
              store.updateMarketAlertDelivery(event.id, "failed");
            }
            throw error;
          }
        }
        store.commitSqueezeDeliverySuccess(
          item.market.symbol,
          level,
          item.result.score,
          nowMs,
        );
        scheduleChart();
        alerts += 1;
      } catch (error) {
        store.releaseSqueezeDelivery(item.market.symbol, level);
        scheduleChart();
        throw error;
      }
    }
    store.setMarketAlertsHeartbeat({
      worker: "squeeze",
      status: "live",
      detail: `扫描 ${markets.length} 个合约，候选 ${candidates.length} 个，新增 ${alerts} 条预警`,
      meta: { scanned: markets.length, candidates: candidates.length, alerts, oiCoverage: covered },
      now: new Date().toISOString(),
    });
    return { scanned: markets.length, candidates: candidates.length, alerts, oiCoverage: covered };
  } catch (error) {
    store.setMarketAlertsHeartbeat({
      worker: "squeeze",
      status: "error",
      detail: safeError(error),
      now: new Date().toISOString(),
    });
    throw error;
  } finally {
    await chartQueue.drain();
    if (ownsStore) store.close();
  }
}

function wsKlineToRow(kline: JsonRecord): KlineRow {
  return [
    numberValue(kline.t),
    stringValue(kline.o),
    stringValue(kline.h),
    stringValue(kline.l),
    stringValue(kline.c),
    stringValue(kline.v),
    numberValue(kline.T),
    stringValue(kline.q),
  ];
}

function upsertKline(rows: KlineRow[], next: KlineRow, maxLength: number) {
  const openTime = numberValue(next[0]);
  const index = rows.findIndex((row) => numberValue(row[0]) === openTime);
  if (index >= 0) rows[index] = next;
  else rows.push(next);
  rows.sort((left, right) => numberValue(left[0]) - numberValue(right[0]));
  while (rows.length > maxLength) rows.shift();
}

export function createMarketWebSocketUrl(baseUrl: string, symbols: string[], includeLiquidations = false, chartOnlySymbols: string[] = []) {
  const streams = symbols.flatMap((symbol) => [
    `${symbol.toLowerCase()}@kline_1m`,
    `${symbol.toLowerCase()}@kline_5m`,
    `${symbol.toLowerCase()}@ticker`,
  ]);
  for (const symbol of chartOnlySymbols) streams.push(`${symbol.toLowerCase()}@kline_1m`);
  if (includeLiquidations) streams.push(LIQUIDATION_STREAM);
  return `${baseUrl.replace(/\/$/, "")}/stream?streams=${streams.join("/")}`;
}

function createLiquidationCollector(store: Store) {
  const recentSnapshots = new Map<number, Set<string>>();
  return (payload: JsonRecord, nowMs: number) => {
    if (payload.e !== "forceOrder" || !payload.o || typeof payload.o !== "object") return;
    const order = payload.o as JsonRecord;
    const symbolType = order.st ?? payload.st;
    if (symbolType !== undefined && symbolType !== 1) return;
    const symbol = stringValue(order.s);
    const side = order.S;
    if (!symbol.endsWith("USDT") || symbol.length <= 4 || (side !== "BUY" && side !== "SELL")) return;
    if (order.X !== "FILLED" && order.X !== "EXPIRED") return;
    const tradedAt = nullableNumber(order.T);
    const quantity = nullableNumber(order.z);
    const price = nullableNumber(order.ap);
    if (!tradedAt || !Number.isSafeInteger(tradedAt) || !quantity || quantity < 0 || !price || price < 0) return;
    const notionalUsdt = quantity * price;
    const earliestTrade = nowMs - 5 * 60_000;
    if (!Number.isFinite(notionalUsdt) || notionalUsdt <= 0 || tradedAt < earliestTrade || tradedAt > nowMs + 60_000) return;

    const minuteAt = Math.floor(tradedAt / 60_000) * 60_000;
    for (const minute of recentSnapshots.keys()) {
      if (minute + 60_000 <= earliestTrade) recentSnapshots.delete(minute);
    }
    const key = JSON.stringify([symbol, tradedAt, side, quantity, price]);
    const seen = recentSnapshots.get(minuteAt) ?? new Set<string>();
    if (seen.has(key)) return;
    store.recordMarketLiquidation({ symbol, minuteAt, side, notionalUsdt });
    seen.add(key);
    recentSnapshots.set(minuteAt, seen);
  };
}

export async function startVolatilityWebSocketWorker(input: {
  client?: BinanceMarketClient;
  store?: Store;
  config?: Partial<MarketAlertsConfig>;
  deliverAlert?: DeliverAlert;
  writeChart?: MarketAlertChartWriter;
  createWebSocket?: (url: string) => Pick<WebSocket, "addEventListener" | "close">;
  once?: boolean;
  signal?: AbortSignal;
  silenceTimeoutMs?: number;
} = {}) {
  const config = mergeConfig(input.config);
  const store = input.store ?? openMarketAlertsStore();
  const client = input.client ?? createBinanceFuturesClient(config, { rateLimitStore: store });
  const ownsStore = !input.store;
  const chartQueue = createMarketAlertChartQueue({
    client,
    store,
    writeChart: input.writeChart,
  });
  try {
    const [exchangeInfo, tickers] = await Promise.all([
      client.getExchangeInfo(),
      client.getTickers24h(),
    ]);
    let activeKeys = new Set(store.getActiveVolatilityKeys());
    const activeVolatilitySymbols = new Set([...activeKeys].map(key => key.split(":").at(-1)!));
    const allMarkets = selectFuturesUniverse(exchangeInfo, tickers, {
      topN: Math.max(1, tickers.length),
      excludeTradFi: false,
    });
    const markets = includeTrackedMarkets(
      allMarkets.slice(0, config.wsTopN),
      allMarkets,
      new Set([...activeVolatilitySymbols, ...readHoldingMonitoredSymbols()]),
    );
    const now = new Date().toISOString();
    store.upsertMarketTickers(tickerInputs(markets, now));
    const subscribedMarkets = input.once ? markets.slice(0, 5) : markets;
    const subscribedSymbols = new Set(subscribedMarkets.map((m) => m.symbol));
    const nowMs = Date.now();
    const since = nowMs - 24 * 60 * 60_000;
    // Minute charts for the run board's coins come first, then for recently alerted symbols.
    const runnerSymbols = new Set(input.once ? [] : readRunnerBoardSymbols());
    const cardSymbols = input.once ? new Set<string>()
      : new Set([...runnerSymbols, ...store.getRecentlyTriggeredSymbols(new Date(since).toISOString())]);
    const spareStreams = Math.max(0, 1024 - subscribedMarkets.length * 3 - 1);
    const chartOnlyMarkets = allMarkets.filter((m) => cardSymbols.has(m.symbol) && !subscribedSymbols.has(m.symbol))
      .sort((a, b) => Number(runnerSymbols.has(b.symbol)) - Number(runnerSymbols.has(a.symbol)))
      .slice(0, Math.min(32, spareStreams));
    const minuteMarkets = [...subscribedMarkets, ...chartOnlyMarkets];
    const volumeEligibility = new Map(minuteMarkets.map((m) => [
      m.symbol, m.meta.contractType === "PERPETUAL" && m.meta.underlyingType === "COIN" && !isTradFiContract(m.meta),
    ]));
    const pendingMinutes = new Map<string, MarketCardMinute>();
    const flushMinutes = () => {
      if (!pendingMinutes.size) return;
      store.recordCardMinutes([...pendingMinutes.values()], Date.now());
      pendingMinutes.clear();
    };
    const queueMinute = (symbol: string, row: KlineRow, closedBy: number) => {
      const eligible = volumeEligibility.get(symbol);
      if (input.once || eligible === undefined) return;
      const minute = closedCardMinute(symbol, row, eligible, closedBy);
      if (!minute) return;
      const key = `${symbol}:${minute.at}`;
      if (!pendingMinutes.has(key)) pendingMinutes.set(key, minute);
      if (pendingMinutes.size >= 1024) flushMinutes();
    };

    const cache = new Map<
      string,
      { one: KlineRow[]; five: KlineRow[]; ticker: JsonRecord; market: SelectedMarket }
    >();
    for (const market of subscribedMarkets) {
      cache.set(market.symbol, {
        one: [],
        five: [],
        ticker: {
          symbol: market.symbol,
          lastPrice: market.price,
          priceChangePercent: market.pct24h,
          quoteVolume: market.quoteVolume,
        },
        market,
      });
    }

    store.setMarketAlertsHeartbeat({
      worker: "volatility-ws",
      status: "connecting",
      detail: input.once
        ? `正在验证 WebSocket 实时链路`
        : `正在订阅 ${subscribedMarkets.length} 个合约`,
      meta: { universe: markets.length, subscribed: subscribedMarkets.length, probe: input.once },
    });
    const url = createMarketWebSocketUrl(
      config.wsBaseUrl,
      subscribedMarkets.map((market) => market.symbol),
      !input.once,
      chartOnlyMarkets.map((m) => m.symbol),
    );
    const collectLiquidation = createLiquidationCollector(store);
    const pendingAlerts = new Map<string, Promise<unknown>>();
    let cacheHydration: Promise<void> = Promise.resolve();
    const fdvCache: FdvCache = new Map();
    const recordWsError = (error: unknown) => {
      store.setMarketAlertsHeartbeat({
        worker: "volatility-ws",
        status: "live",
        detail: `实时接收 ${subscribedMarkets.length} 个合约`,
        meta: { universe: markets.length, subscribed: subscribedMarkets.length },
        lastError: safeError(error),
      });
    };
    let nextCoverageAt: number | null = null;
    const persistCoverage = () => {
      if (nextCoverageAt === null) return;
      const end = Math.floor(Date.now() / 60_000) * 60_000;
      if (end <= nextCoverageAt) return;
      store.recordLiquidationCoverage(nextCoverageAt, end);
      nextCoverageAt = end;
    };
    const stopCoverage = () => {
      try { persistCoverage(); } finally { nextCoverageAt = null; }
    };
    const minuteTimer = setInterval(() => {
      try {
        flushMinutes();
        persistCoverage();
      } catch (error) { recordWsError(error); }
    }, 2000);
    try {
      await new Promise<void>((resolve, reject) => {
      const socket = input.createWebSocket?.(url) ?? new WebSocket(url);
      let lastHeartbeatAt = 0;
      // The first ticker is written at once, then at most every 30 seconds.
      let lastTickerPersistAt = 0;
      const tickerReceivedAt = new Map<string, number>();
      const tickerEventAt = new Map<string, number>();
      let receivedFirstMessage = false;
      let transportEnded = false;
      let cacheReady = false;
      const bufferedKlines = new Map<string, unknown>();
      // Compare before replacing even a buffered frame. A closed candle is final,
      // and cumulative base volume cannot shrink within a Binance candle.
      const latestKline = new Map<string, { t: number; event: number; volume: number; closed: boolean }>();
      let firstMessageTimer: ReturnType<typeof setTimeout> | null = null;
      const silenceMs = input.silenceTimeoutMs ?? 60_000;
      let lastMessageAt = Date.now();
      let refreshActiveKeysAt = lastMessageAt + 10_000;
      const watchdog = setInterval(() => {
        if (!receivedFirstMessage || Date.now() - lastMessageAt < silenceMs) return;
        if (finishTransport()) {
          socket.close(4001, "market-message-timeout");
          reject(new Error("Binance WebSocket market messages went silent"));
        }
      }, Math.min(1000, silenceMs));
      const refreshTimer = setTimeout(() => socket.close(1000, "refresh-universe"), config.wsRankRefreshMs);
      const onAbort = () => socket.close(1000, "shutdown");
      input.signal?.addEventListener("abort", onAbort, { once: true });
      // An error is often followed by a close, sometimes after this worker has already returned.
      const finishTransport = () => {
        if (transportEnded) return false;
        transportEnded = true;
        bufferedKlines.clear();
        clearTimeout(refreshTimer);
        clearInterval(watchdog);
        if (firstMessageTimer) clearTimeout(firstMessageTimer);
        input.signal?.removeEventListener("abort", onAbort);
        try {
          stopCoverage();
        } catch (error) {
          reject(error);
        }
        return true;
      };
      const startFirstMessageTimeout = () => setTimeout(() => {
        if (receivedFirstMessage) return;
        if (finishTransport()) {
          socket.close(4000, "first-message-timeout");
          reject(new Error("Binance WebSocket did not deliver the first market message in time"));
        }
      }, config.wsFirstMessageTimeoutMs);
      firstMessageTimer = startFirstMessageTimeout();
      socket.addEventListener("open", () => {
        if (transportEnded) return;
        if (!input.once) nextCoverageAt = Math.ceil(Date.now() / 60_000) * 60_000;
        if (receivedFirstMessage) return;
        store.setMarketAlertsHeartbeat({
          worker: "volatility-ws",
          status: "connecting",
          detail: `连接已建立，等待 ${subscribedMarkets.length} 个合约的首帧行情`,
          meta: { universe: markets.length, subscribed: subscribedMarkets.length, probe: input.once },
        });
        if (firstMessageTimer) clearTimeout(firstMessageTimer);
        firstMessageTimer = startFirstMessageTimeout();
      });
      const handleMessage = (rawData: unknown, replay = false) => {
        if (transportEnded || input.signal?.aborted) return;
        try {
          const envelope = JSON.parse(String(rawData)) as JsonRecord;
          const stream = stringValue(envelope.stream);
          const payload = (envelope.data ?? {}) as JsonRecord;
          if (stream === LIQUIDATION_STREAM) {
            if (!input.once) collectLiquidation(payload, Date.now());
            return;
          }
          const symbol = stringValue(payload.s).toUpperCase();
          const kline = payload.k as JsonRecord | undefined;
          if (!symbol || !(kline || (stream.endsWith("@ticker") && cache.has(symbol)))) return;
          if (!replay) lastMessageAt = Date.now();
          if (!receivedFirstMessage) {
            receivedFirstMessage = true;
            if (firstMessageTimer) clearTimeout(firstMessageTimer);
            firstMessageTimer = null;
            store.setMarketAlertsHeartbeat({
              worker: "volatility-ws",
              status: "live",
              detail: input.once
                ? "WebSocket 实时链路验证成功"
                : `实时接收 ${subscribedMarkets.length} 个合约`,
              meta: {
                universe: markets.length,
                subscribed: subscribedMarkets.length,
                latestStream: stream,
                probe: input.once,
              },
            });
            if (input.once) socket.close(1000, "probe-complete");
          }
          if (!replay && kline?.x === true && stream === `${symbol.toLowerCase()}@kline_1m`) {
            // Binance marks the final frame even when the local clock is slightly behind.
            queueMinute(symbol, wsKlineToRow(kline), Number.POSITIVE_INFINITY);
          }
          const item = cache.get(symbol);
          if (!item) return;
          if (stream.endsWith("@ticker")) {
            // Frames can arrive out of order: keep only one newer (by the exchange's event time E) than the
            // last accepted for this symbol, and stamp the quote with that time, not with when it arrived.
            const eventMs = acceptTickerFrame(tickerEventAt, symbol, numberValue(payload.E), Date.now());
            if (eventMs === null) return;
            item.ticker = {
              symbol,
              lastPrice: payload.c,
              priceChangePercent: payload.P,
              quoteVolume: payload.q,
            };
            item.market.price = numberValue(payload.c);
            item.market.pct24h = numberValue(payload.P);
            item.market.quoteVolume = numberValue(payload.q);
            item.market.quotedAtMs = nullableNumber(payload.C) ?? nullableNumber(payload.E);
            const tickerNowMs = Date.now();
            // Only symbols that got a ticker since the last write, each stamped with its own event time: an
            // unrelated update must not re-stamp (or roll back) another symbol's quote.
            tickerReceivedAt.set(symbol, eventMs);
            if (tickerNowMs - lastTickerPersistAt >= 30_000) {
              lastTickerPersistAt = tickerNowMs;
              const fresh = [...tickerReceivedAt].flatMap(([dirty, at]) => {
                const market = cache.get(dirty)?.market;
                return market ? tickerInputs([market], new Date(at).toISOString()) : [];
              });
              tickerReceivedAt.clear();
              store.upsertMarketTickers(fresh);
            }
            return;
          }
          if (!kline) return;
          const minute = stream === symbol.toLowerCase() + "@kline_1m";
          if (!minute && stream !== symbol.toLowerCase() + "@kline_5m") return;
          const t = numberValue(kline.t);
          const volume = numberValue(kline.v);
          if (!replay) {
            const previous = latestKline.get(stream);
            const event = numberValue(payload.E);
            if (previous && (t < previous.t || (t === previous.t && (
              previous.closed || volume < previous.volume ||
              (event > 0 && event < previous.event)
            )))) return;
            latestKline.set(stream, {
              t, volume, closed: kline.x === true,
              event: event || (previous?.t === t ? previous.event : 0),
            });
          }
          if (!cacheReady) {
            bufferedKlines.set(stream, rawData);
            return;
          }
          const rows = minute ? item.one : item.five;
          const last = rows.at(-1);
          if (last && (numberValue(last[0]) > t ||
              (numberValue(last[0]) === t && klineVolume(last) > volume))) return;
          upsertKline(rows, wsKlineToRow(kline), minute ? 40 : 36);
          if (item.one.length < 31 || item.five.length < 31) return;
          const nowMs = Date.now();
          const metrics = buildVolatilityInputFromKlines({
            symbol,
            fiveMinuteKlines: item.five,
            oneMinuteKlines: item.one,
            ticker: item.ticker,
            nowMs,
          });
          const signal = evaluateWsVolatilitySignal(metrics, config.volatilityRules);
          const recoveryCalm = isVolatilityRecoveryCalm(metrics);
          if (nowMs >= refreshActiveKeysAt) {
            activeKeys = new Set(store.getActiveVolatilityKeys());
            refreshActiveKeysAt = nowMs + 10_000;
          }
          for (const side of ["LONG", "SHORT"] as const) {
            const key = side + ":" + symbol;
            if (!activeKeys.has(key) || pendingAlerts.has(key)) continue;
            if (signal?.side !== side && recoveryCalm) {
              if (store.recoverVolatilityAlert(key, nowMs)) activeKeys.delete(key);
            } else if (!recoveryCalm) {
              store.resetVolatilityRecovery(key, nowMs);
            }
          }
          if (signal) {
            const taskKey = `${signal.side}:${symbol}`;
            if (!pendingAlerts.has(taskKey)) {
              const task = persistVolatilitySignal({
                metrics, fetchedAt: new Date(nowMs).toISOString(),
                signal,
                market: item.market,
                store,
                owner: `ws:${process.pid}:${symbol}:${nowMs}`,
                nowMs,
                rules: config.volatilityRules,
                deliverAlert: input.deliverAlert,
                scheduleChart: chartQueue.enqueue,
                onDeliveryError: recordWsError,
                isEligible: () => isFdvEligible(item.market, client, config.minFdvUsd, config.minQuoteVolumeUsd, fdvCache),
              })
                .then((accepted) => { if (accepted) activeKeys.add(taskKey); })
                .catch((error) => {
                  recordWsError(error);
                  console.error(`[VOLATILITY-WS] ${symbol}: ${safeError(error)}`);
                });
              pendingAlerts.set(taskKey, task);
              void task.then(
                () => {
                  if (pendingAlerts.get(taskKey) === task) pendingAlerts.delete(taskKey);
                },
                () => {
                  if (pendingAlerts.get(taskKey) === task) pendingAlerts.delete(taskKey);
                },
              );
            }
          }
          if (nowMs - lastHeartbeatAt >= 30_000) {
            lastHeartbeatAt = nowMs;
            store.setMarketAlertsHeartbeat({
              worker: "volatility-ws",
              status: "live",
              detail: `实时接收 ${subscribedMarkets.length} 个合约`,
              meta: {
                universe: markets.length,
                subscribed: subscribedMarkets.length,
                latestSymbol: symbol,
              },
            });
          }
        } catch (error) {
          console.error(`[VOLATILITY-WS-MESSAGE] ${safeError(error)}`);
        }
      };
      socket.addEventListener("message", (event) => {
        if (!transportEnded) handleMessage(event.data);
      });
      socket.addEventListener("error", () => {
        if (finishTransport()) reject(new Error("Binance WebSocket connection failed"));
      });
      socket.addEventListener("close", (event) => {
        if (!finishTransport()) return;
        if (input.signal?.aborted) resolve();
        else if (event.reason === "refresh-universe") resolve();
        else if (event.reason === "probe-complete") resolve();
        else if (event.code === 1000 && receivedFirstMessage) resolve();
        else if (event.reason === "first-message-timeout" || event.code === 4000) {
          reject(new Error("Binance WebSocket did not deliver the first market message in time"));
        }
        else reject(new Error(`Binance WebSocket closed: ${event.code} ${event.reason}`));
      });
      if (input.signal?.aborted) onAbort();
      cacheHydration = mapLimit(minuteMarkets, 10, async (market) => {
        if (transportEnded || input.signal?.aborted) return;
        try {
          // Capture before requesting. A slow response may contain a partial candle which has since closed.
          const seedClosedBy = Date.now();
          const subscribed = subscribedSymbols.has(market.symbol);
          // Chart-only markets have no native 5m subscription or seed; use their existing minute request.
          const minuteLimit = subscribed ? 81 : (CARD_WINDOW_MS + CARD_CANDLE_MS) / 60_000;
          const [one, five] = await Promise.all([
            client.getKlines(market.symbol, "1m", input.once ? 40 : minuteLimit).then((rows) => {
              if (!transportEnded && !input.signal?.aborted && !input.once) for (const row of rows) queueMinute(market.symbol, row, seedClosedBy);
              return rows;
            }),
            subscribed ? client.getKlines(market.symbol, "5m", 36) : Promise.resolve([]),
          ]);
          if (transportEnded || input.signal?.aborted) return;
          const item = cache.get(market.symbol);
          if (!item) return;
          item.one = one.slice(-40);
          item.five = five.slice(-36);
        } catch (error) {
          console.error(`[VOLATILITY-WS-CACHE] ${market.symbol}: ${safeError(error)}`);
        }
      }).then(() => {
        if (transportEnded || input.signal?.aborted) return;
        cacheReady = true;
        for (const rawData of bufferedKlines.values()) handleMessage(rawData, true);
        bufferedKlines.clear();
      });
      });
    } finally {
      clearInterval(minuteTimer);
      await cacheHydration;
      try {
        flushMinutes();
      } finally {
        await Promise.allSettled([...pendingAlerts.values()]);
      }
    }
    return { universe: markets.length, probe: Boolean(input.once) };
  } catch (error) {
    store.setMarketAlertsHeartbeat({
      worker: "volatility-ws",
      status: "error",
      detail: safeError(error),
    });
    throw error;
  } finally {
    await chartQueue.drain();
    if (ownsStore) store.close();
  }
}

export async function runWorkerLoop(
  operation: () => Promise<unknown>,
  intervalMs: number,
  signal?: AbortSignal,
) {
  while (!signal?.aborted) {
    const startedAt = Date.now();
    try {
      await operation();
    } catch (error) {
      console.error(`[MARKET-WORKER] ${safeError(error)}`);
    }
    const waitMs = Math.max(1_000, intervalMs - (Date.now() - startedAt));
    await Promise.race([
      sleep(waitMs),
      new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true })),
    ]);
  }
}
