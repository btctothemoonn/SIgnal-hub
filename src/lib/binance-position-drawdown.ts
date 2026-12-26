import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createBinanceFuturesHistoryClient } from "./binance-holdings.ts";
import type {
  BinanceFuturesHistoryClient,
  BinanceFuturesPosition,
  BinanceHoldingSnapshot,
} from "./binance-holdings";

const BINANCE_POSITION_PEAK_TRACKING_PATH = resolve(
  /* turbopackIgnore: true */ process.cwd(),
  ".signal-hub",
  "binance-position-peak-tracking.json",
);

export type BinanceFuturesUserTrade = {
  time: number;
  side: "BUY" | "SELL";
  positionSide: "BOTH" | "LONG" | "SHORT";
  qty: number;
};

export type BinanceMarkPriceCandle = {
  openTime: number;
  closeTime: number;
  high: number;
  low: number;
};

export type BinancePositionPeakTracking = {
  symbol: string;
  side: BinanceFuturesPosition["side"];
  openedAt: string;
  openedAtSource: "trades" | "position-update" | "first-seen";
  favorablePrice: number;
  drawdownPercent: number;
  checkedAt: string;
  status: "live" | "cached";
  /**
   * False when the history since the position opened could not be read, so `favorablePrice` rests on
   * recent prices only. Absent in files written before 2026-12.
   */
  trusted?: boolean;
  /** An untrusted peak: full reads so far, and when the next one is due (epoch ms). */
  retries?: number;
  retryAt?: number;
  error?: string;
};

type PositionWithUpdateTime = BinanceFuturesPosition & {
  positionUpdatedAt?: string | null;
};

function isPositionPeakTracking(
  value: unknown,
): value is BinancePositionPeakTracking {
  if (!value || typeof value !== "object") return false;
  const tracking = value as Partial<BinancePositionPeakTracking>;
  return (
    typeof tracking.symbol === "string" &&
    (tracking.side === "LONG" || tracking.side === "SHORT") &&
    validTime(tracking.openedAt) !== null &&
    (tracking.openedAtSource === "trades" ||
      tracking.openedAtSource === "position-update" ||
      tracking.openedAtSource === "first-seen") &&
    typeof tracking.favorablePrice === "number" &&
    Number.isFinite(tracking.favorablePrice) &&
    tracking.favorablePrice > 0 &&
    typeof tracking.drawdownPercent === "number" &&
    Number.isFinite(tracking.drawdownPercent) &&
    validTime(tracking.checkedAt) !== null &&
    (tracking.status === "live" || tracking.status === "cached") &&
    (tracking.trusted === undefined || typeof tracking.trusted === "boolean") &&
    [tracking.retries, tracking.retryAt].every((value) => value === undefined || (typeof value === "number" && Number.isFinite(value))) &&
    (tracking.error === undefined || typeof tracking.error === "string")
  );
}

export async function readPersistedBinancePositionPeakTrackings({
  path = BINANCE_POSITION_PEAK_TRACKING_PATH,
}: {
  path?: string;
} = {}): Promise<BinancePositionPeakTracking[] | null> {
  try {
    const content = await readFile(/* turbopackIgnore: true */ path, "utf8");
    const parsed = JSON.parse(content) as { trackings?: unknown };
    return Array.isArray(parsed.trackings)
      ? parsed.trackings.filter(isPositionPeakTracking)
      : null;
  } catch {
    return null;
  }
}

export async function writePersistedBinancePositionPeakTrackings(
  trackings: BinancePositionPeakTracking[],
  {
    path = BINANCE_POSITION_PEAK_TRACKING_PATH,
  }: {
    path?: string;
  } = {},
): Promise<void> {
  await mkdir(dirname(/* turbopackIgnore: true */ path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(
    /* turbopackIgnore: true */ temporaryPath,
    JSON.stringify({ trackings, savedAt: new Date().toISOString() }),
    "utf8",
  );
  await rename(
    /* turbopackIgnore: true */ temporaryPath,
    /* turbopackIgnore: true */ path,
  );
}

function validTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isTradeForPosition(
  trade: BinanceFuturesUserTrade,
  position: BinanceFuturesPosition,
) {
  return (
    trade.positionSide === "BOTH" || trade.positionSide === position.side
  );
}

export function inferCurrentPositionOpenedAt({
  position,
  trades,
}: {
  position: BinanceFuturesPosition;
  trades: BinanceFuturesUserTrade[];
}): number | null {
  const direction = Math.sign(position.amount);
  if (direction === 0) return null;

  let remaining = position.amount;
  const tolerance = Math.max(1, Math.abs(position.amount)) * 1e-8;
  const relevantTrades = trades
    .filter((trade) => isTradeForPosition(trade, position))
    .filter(
      (trade) =>
        Number.isFinite(trade.time) &&
        trade.time > 0 &&
        Number.isFinite(trade.qty) &&
        trade.qty > 0,
    )
    .sort((left, right) => right.time - left.time);

  for (const trade of relevantTrades) {
    const delta = trade.side === "BUY" ? trade.qty : -trade.qty;
    const previous = remaining - delta;
    if (
      Math.abs(previous) <= tolerance ||
      (Math.sign(previous) !== 0 && Math.sign(previous) !== direction)
    ) {
      return trade.time;
    }
    remaining = previous;
  }

  return null;
}

/** Older files do not say; their failed refreshes may have started from the current price. */
export function isTrustedPeak(tracking: Pick<BinancePositionPeakTracking, "trusted" | "status">) {
  return tracking.trusted ?? tracking.status === "live";
}

function peakDrawdownPercent({
  side,
  favorablePrice,
  markPrice,
}: {
  side: BinanceFuturesPosition["side"];
  favorablePrice: number;
  markPrice: number;
}) {
  if (favorablePrice <= 0 || markPrice <= 0) return 0;
  const value =
    side === "SHORT"
      ? ((markPrice - favorablePrice) / favorablePrice) * 100
      : ((favorablePrice - markPrice) / favorablePrice) * 100;
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function buildBinancePositionPeakTracking({
  position,
  trades,
  candles,
  previous,
  now,
  status = "live",
  error,
}: {
  position: PositionWithUpdateTime;
  trades: BinanceFuturesUserTrade[];
  candles: BinanceMarkPriceCandle[];
  previous: BinancePositionPeakTracking | null;
  now: number;
  status?: BinancePositionPeakTracking["status"];
  error?: string;
}): BinancePositionPeakTracking {
  const inferredOpenedAt = inferCurrentPositionOpenedAt({ position, trades });
  const previousOpenedAt =
    previous?.symbol === position.symbol && previous.side === position.side
      ? validTime(previous.openedAt)
      : null;
  const positionUpdatedAt = validTime(position.positionUpdatedAt);
  const openedAt = inferredOpenedAt ?? previousOpenedAt ?? positionUpdatedAt ?? now;
  const openedAtSource: BinancePositionPeakTracking["openedAtSource"] =
    inferredOpenedAt !== null
      ? "trades"
      : previousOpenedAt !== null && previous
        ? previous.openedAtSource
        : positionUpdatedAt !== null
          ? "position-update"
          : "first-seen";
  const openedAtIso = new Date(openedAt).toISOString();
  const canReusePrevious =
    previous?.symbol === position.symbol &&
    previous.side === position.side &&
    previous.openedAt === openedAtIso &&
    Number.isFinite(previous.favorablePrice) &&
    previous.favorablePrice > 0;
  const validCandles = candles.filter(
    (candle) =>
      candle.closeTime >= openedAt &&
      Number.isFinite(candle.high) &&
      candle.high > 0 &&
      Number.isFinite(candle.low) &&
      candle.low > 0,
  );
  const priceCandidates = [position.markPrice];
  if (canReusePrevious && previous) {
    priceCandidates.push(previous.favorablePrice);
  }
  for (const candle of validCandles) {
    priceCandidates.push(position.side === "SHORT" ? candle.low : candle.high);
  }
  const positivePrices = priceCandidates.filter(
    (price) => Number.isFinite(price) && price > 0,
  );
  const favorablePrice =
    positivePrices.length === 0
      ? 0
      : position.side === "SHORT"
        ? Math.min(...positivePrices)
        : Math.max(...positivePrices);

  // Without a known opening time the peak before the first sighting is unknown. A position opened a moment
  // ago has no closed candle yet; its current price is the whole history.
  const trusted =
    openedAtSource !== "first-seen" &&
    ((canReusePrevious && previous !== null && isTrustedPeak(previous)) ||
      (status === "live" && (validCandles.length > 0 || now - openedAt < 2 * 60_000)));

  return {
    symbol: position.symbol,
    side: position.side,
    openedAt: openedAtIso,
    openedAtSource,
    favorablePrice,
    drawdownPercent: peakDrawdownPercent({
      side: position.side,
      favorablePrice,
      markPrice: position.markPrice,
    }),
    checkedAt: new Date(now).toISOString(),
    status,
    trusted,
    ...(error ? { error } : {}),
  };
}

type PeakCandleRequest = Parameters<
  BinanceFuturesHistoryClient["getMarkPriceCandles"]
>[0];

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAILY_CANDLES = 1500;

function utcDayStart(time: number) {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

function dailyCandleRequests({
  symbol,
  startTime,
  endTime,
}: {
  symbol: string;
  startTime: number;
  endTime: number;
}): PeakCandleRequest[] {
  const requests: PeakCandleRequest[] = [];
  let cursor = startTime;
  const maxSpan = MAX_DAILY_CANDLES * DAY_MS - 1;
  while (cursor <= endTime) {
    const windowEnd = Math.min(endTime, cursor + maxSpan);
    requests.push({
      symbol,
      interval: "1d",
      startTime: cursor,
      endTime: windowEnd,
    });
    cursor = windowEnd + 1;
  }
  return requests;
}

function buildPeakCandleRequests({
  symbol,
  openedAt,
  previousCheckedAt,
  endTime,
}: {
  symbol: string;
  openedAt: number;
  previousCheckedAt: number | null;
  endTime: number;
}): PeakCandleRequest[] {
  if (openedAt > endTime) return [];

  if (previousCheckedAt !== null && previousCheckedAt >= openedAt) {
    return dailyCandleRequests({
      symbol,
      startTime: utcDayStart(previousCheckedAt),
      endTime,
    });
  }

  const nextDay = utcDayStart(openedAt) + DAY_MS;
  if (endTime < nextDay) {
    return [
      {
        symbol,
        interval: "1m",
        startTime: openedAt,
        endTime,
      },
    ];
  }

  return [
    {
      symbol,
      interval: "1m",
      startTime: openedAt,
      endTime: nextDay - 1,
    },
    ...dailyCandleRequests({
      symbol,
      startTime: nextDay,
      endTime,
    }),
  ];
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Binance 历史行情获取失败";
}

const MINUTE_MS = 60_000;
const MAX_RETRY_MS = 30 * MINUTE_MS;
/** Positions read at the same time; the requests of one position run one after another. */
const PEAK_CONCURRENCY = 3;

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}

/** The Binance cooldown shared by the workers (market-alerts-store.ts). */
export type PeakRequestLimit = {
  getBinanceRequestDelay(nowMs: number): number;
  deferBinanceRequests(untilMs: number): void;
};

export function limitPeakRequests(client: BinanceFuturesHistoryClient, limit: PeakRequestLimit): BinanceFuturesHistoryClient {
  const run = async <T>(request: () => Promise<T>) => {
    if (limit.getBinanceRequestDelay(Date.now()) > 0) throw new Error("Binance 请求冷却中");
    try {
      return await request();
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 429 || status === 418) limit.deferBinanceRequests(Date.now() + MINUTE_MS);
      throw error;
    }
  };
  return {
    getUserTrades: (symbol) => run(() => client.getUserTrades(symbol)),
    getMarkPriceCandles: (request) => run(() => client.getMarkPriceCandles(request)),
  };
}

export async function refreshBinancePositionPeakTrackings({
  snapshot,
  previous,
  client,
  now,
}: {
  snapshot: BinanceHoldingSnapshot;
  previous: BinancePositionPeakTracking[];
  client: BinanceFuturesHistoryClient;
  now: number;
}): Promise<BinancePositionPeakTracking[]> {
  const previousByPosition = new Map(
    previous.map((tracking) => [
      `${tracking.symbol}:${tracking.side}`,
      tracking,
    ]),
  );

  return await mapLimited(
    snapshot.futuresPositions, PEAK_CONCURRENCY, async (position) => {
      const previousTracking =
        previousByPosition.get(`${position.symbol}:${position.side}`) ?? null;
      let trades: BinanceFuturesUserTrade[] = [];
      try {
        trades = await client.getUserTrades(position.symbol);
      } catch {
        trades = [];
      }

      const preliminary = buildBinancePositionPeakTracking({
        position,
        trades,
        candles: [],
        previous: previousTracking,
        now,
      });
      const openedAt = Date.parse(preliminary.openedAt);
      const canContinuePrevious =
        previousTracking?.openedAt === preliminary.openedAt;
      // An untrusted peak must be rebuilt from the opening time, or the missing history is never read. Files
      // from older releases cannot tell, so their positions are read in full once. While that keeps failing the
      // full read is repeated after 1, 2, 4 ... 30 minutes, with only the recent candles in between.
      const known = canContinuePrevious && previousTracking.trusted === true;
      const wait = canContinuePrevious ? (previousTracking.retryAt ?? 0) - now : 0;
      const waiting = !known && wait > 0 && wait <= MAX_RETRY_MS;
      const previousCheckedAt = known || waiting
        ? Math.min(validTime(previousTracking!.checkedAt) ?? now, now)
        : null;
      const finish = (tracking: BinancePositionPeakTracking): BinancePositionPeakTracking => {
        if (known) return tracking;
        if (waiting) return { ...tracking, trusted: false, retries: previousTracking!.retries, retryAt: previousTracking!.retryAt };
        if (tracking.trusted) return tracking;
        const retries = ((canContinuePrevious && previousTracking.retries) || 0) + 1;
        // A little early, so that a refresh every minute does not miss it by a moment.
        return { ...tracking, retries, retryAt: now + Math.min(MAX_RETRY_MS, 2 ** (retries - 1) * MINUTE_MS) - 5_000 };
      };
      const requests = buildPeakCandleRequests({
        symbol: position.symbol,
        openedAt,
        previousCheckedAt,
        endTime: now,
      });

      try {
        const candles: BinanceMarkPriceCandle[] = [];
        for (const request of requests) candles.push(...await client.getMarkPriceCandles(request));
        return finish(buildBinancePositionPeakTracking({
          position,
          trades,
          candles,
          previous: canContinuePrevious ? previousTracking : null,
          now,
        }));
      } catch (error) {
        const fallback = buildBinancePositionPeakTracking({
          position,
          trades,
          candles: [],
          previous: canContinuePrevious ? previousTracking : null,
          now,
          status: "cached",
          error: errorMessage(error),
        });
        return finish({
          ...fallback,
          checkedAt: previousTracking?.checkedAt ?? fallback.checkedAt,
        });
      }
    },
  );
}

export type PeakRefreshOptions = {
  force?: boolean;
  /** With `force`: read only these positions (`SYMBOL:SIDE`) and keep the rest. */
  only?: ReadonlySet<string>;
  limit?: PeakRequestLimit;
};
const trackingKey = (value: { symbol: string; side: string }) => `${value.symbol}:${value.side}`;

export type BinancePositionPeakTrackingCache = {
  get: (
    snapshot: BinanceHoldingSnapshot,
    options?: PeakRefreshOptions,
  ) => Promise<BinancePositionPeakTracking[]>;
  invalidate: (clear?: () => Promise<void>) => Promise<void>;
};

export function createBinancePositionPeakTrackingCache({
  refresh,
  read,
  write,
  ttlMs,
  now = Date.now,
}: {
  refresh: (
    snapshot: BinanceHoldingSnapshot,
    previous: BinancePositionPeakTracking[],
    limit?: PeakRequestLimit,
  ) => Promise<BinancePositionPeakTracking[]>;
  read: () => Promise<BinancePositionPeakTracking[] | null>;
  write: (trackings: BinancePositionPeakTracking[]) => Promise<void>;
  ttlMs: number;
  now?: () => number;
}): BinancePositionPeakTrackingCache {
  let value: BinancePositionPeakTracking[] | null = null;
  let fetchedAt = 0;
  let pending: Promise<BinancePositionPeakTracking[]> | null = null;
  let generation = 0;
  let persistence: Promise<void> = Promise.resolve();
  let resetPromise: Promise<void> | null = null;

  const refreshValue = (
    snapshot: BinanceHoldingSnapshot,
    previous: BinancePositionPeakTracking[],
    { only, limit }: PeakRefreshOptions = {},
  ) => {
    if (pending) return pending;
    const requestGeneration = generation;
    const wanted = only ? { ...snapshot, futuresPositions: snapshot.futuresPositions.filter((position) => only.has(trackingKey(position))) } : snapshot;
    const request = refresh(wanted, previous, limit).then(
      async (read) => {
        if (requestGeneration !== generation) return [];
        const next = only ? [...previous.filter((tracking) => !only.has(trackingKey(tracking))), ...read] : read;
        value = next;
        if (!only) fetchedAt = now();
        const persisted = persistence.then(async () => {
          if (requestGeneration === generation) await write(next);
        });
        persistence = persisted.catch(() => undefined);
        await persisted;
        return requestGeneration === generation ? next : [];
      },
      (error) => {
        throw error;
      },
    ).finally(() => {
      if (pending === request) pending = null;
    });
    pending = request;
    return pending;
  };

  return {
    async get(snapshot, options = {}) {
      // A caller may still hold the previous account's snapshot during a switch.
      if (resetPromise) return [];
      const requestGeneration = generation;
      if (options.force) {
        return await refreshValue(snapshot, value ?? [], options);
      }

      if (value !== null) {
        // Also when the clock was set back: do not wait for it to catch up.
        if (Math.abs(now() - fetchedAt) >= ttlMs) {
          void refreshValue(snapshot, value, { limit: options.limit }).catch(() => undefined);
        }
        return value;
      }

      const persisted = await read();
      if (requestGeneration !== generation) return [];
      if (persisted !== null) {
        value = persisted;
        fetchedAt = now();
        return persisted;
      }

      return await refreshValue(snapshot, [], { limit: options.limit });
    },
    invalidate(clear) {
      generation += 1;
      value = null;
      fetchedAt = 0;
      pending = null;
      const reset = (resetPromise ?? Promise.resolve())
        .then(() => persistence)
        .then(clear)
        .finally(() => {
          if (resetPromise === reset) resetPromise = null;
        });
      resetPromise = reset;
      return reset;
    },
  };
}

export function attachBinancePositionPeakTrackings(
  snapshot: BinanceHoldingSnapshot,
  trackings: BinancePositionPeakTracking[],
): BinanceHoldingSnapshot {
  const byPosition = new Map(
    trackings.map((tracking) => [
      `${tracking.symbol}:${tracking.side}`,
      tracking,
    ]),
  );
  return {
    ...snapshot,
    futuresPositions: snapshot.futuresPositions.map((position) => ({
      ...position,
      peakTracking: byPosition.get(`${position.symbol}:${position.side}`),
    })),
  };
}

function getBinancePositionPeakTrackingTtlMs(
  env: NodeJS.ProcessEnv = process.env,
) {
  const parsed = Number(env.BINANCE_POSITION_DRAWDOWN_TTL_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
}

function buildCachedFallbackTrackings({
  snapshot,
  previous,
  now,
  error,
}: {
  snapshot: BinanceHoldingSnapshot;
  previous: BinancePositionPeakTracking[];
  now: number;
  error: unknown;
}) {
  const previousByPosition = new Map(
    previous.map((tracking) => [
      `${tracking.symbol}:${tracking.side}`,
      tracking,
    ]),
  );
  return snapshot.futuresPositions.map((position) => {
    const previousTracking =
      previousByPosition.get(`${position.symbol}:${position.side}`) ?? null;
    const fallback = buildBinancePositionPeakTracking({
      position,
      trades: [],
      candles: [],
      previous: previousTracking,
      now,
      status: "cached",
      error: errorMessage(error),
    });
    return {
      ...fallback,
      checkedAt: previousTracking?.checkedAt ?? fallback.checkedAt,
    };
  });
}

const sharedBinancePositionPeakTrackingCache =
  createBinancePositionPeakTrackingCache({
    refresh: async (snapshot, previous, limit) => {
      const now = Date.now();
      if (snapshot.futuresPositions.length === 0) return [];
      try {
        const client = await createBinanceFuturesHistoryClient({
          accountMode: snapshot.accountMode,
        });
        return await refreshBinancePositionPeakTrackings({
          snapshot,
          previous,
          client: limit ? limitPeakRequests(client, limit) : client,
          now,
        });
      } catch (error) {
        return buildCachedFallbackTrackings({
          snapshot,
          previous,
          now,
          error,
        });
      }
    },
    read: readPersistedBinancePositionPeakTrackings,
    write: writePersistedBinancePositionPeakTrackings,
    ttlMs: getBinancePositionPeakTrackingTtlMs(),
  });

export function getCachedBinancePositionPeakTrackings(
  snapshot: BinanceHoldingSnapshot,
  options?: PeakRefreshOptions,
) {
  return sharedBinancePositionPeakTrackingCache.get(snapshot, options);
}

export async function clearPersistedBinancePositionPeakTrackings() {
  await sharedBinancePositionPeakTrackingCache.invalidate(async () => {
    await unlink(
      /* turbopackIgnore: true */ BINANCE_POSITION_PEAK_TRACKING_PATH,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  });
}
