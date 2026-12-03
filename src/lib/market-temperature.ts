// Market temperature for the top of /alerts: BTC trend, breadth of the liquid altcoin perpetuals and BTC
// dominance. Data only: research/market-regime found no stable link between these and the radar signals
// (the effect flipped between May–Aug and Sep–Nov), so the board shows no "risk-on/off" verdict.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const TEMPERATURE_RULES = {
  smaDays: 50,
  shortSmaDays: 20,
  breadthHours: 168,
  minBreadthCoins: 30,
  /** Shown late after this long without a recompute, stale after `staleMs`. */
  warnMs: 75 * 60_000,
  staleMs: 3 * HOUR_MS,
  /** BTC dominance (CoinMarketCap) is refreshed hourly; older than this it is not shown. */
  dominanceMaxAgeMs: 6 * HOUR_MS,
} as const;

/** Findings of research/market-regime (2026-12-03), shown next to the strip. */
export const REGIME_RESEARCH = {
  run: { firstHalf: { above: 0.82, below: 1.35 }, validation: { above: 1.16, below: 0.63 } },
  breadth: { firstHalf: { wide: 0.9, narrow: 1.27 }, validation: { wide: 0.98, narrow: 0.93 } },
} as const;

export type KlineLike = readonly unknown[];
export type MarketTemperature = {
  /** Open time of the latest hourly bar used (UTC ms). */
  hourMs: number;
  computedAt: string;
  btc: {
    price: number;
    sma20: number | null;
    sma50: number | null;
    change24hPct: number | null;
    change7dPct: number | null;
  } | null;
  breadth: {
    coins: number;
    up7d: number;
    pct7d: number;
    coins24h: number;
    up24h: number;
    pct24h: number;
  } | null;
  dominance: {
    btcPct: number;
    ethPct: number | null;
    btcChange24hPct: number | null;
    updatedAt: string;
  } | null;
};

const num = (value: unknown) => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Closed bars of Binance kline rows as [openMs, close], oldest first. */
export function closedCloses(rows: readonly KlineLike[], intervalMs: number, nowMs: number) {
  const out: Array<[number, number]> = [];
  for (const row of rows) {
    const open = num(row[0]), close = num(row[4]);
    if (open === null || close === null || close <= 0 || open + intervalMs > nowMs) continue;
    out.push([open, close]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/**
 * BTC against its 20- and 50-day averages of completed UTC daily closes, plus 24h and 7-day change, all at
 * the last closed hourly bar (the same definition as the regime research).
 */
export function btcTrend(daily: Array<[number, number]>, hourly: Array<[number, number]>) {
  const last = hourly.at(-1);
  if (!last) return null;
  const [hourOpen, price] = last;
  const at = hourOpen + HOUR_MS;
  const done = daily.filter(([open]) => open + DAY_MS <= at).map(([, close]) => close);
  const byHour = new Map(hourly);
  const ago = (hours: number) => {
    const then = byHour.get(hourOpen - hours * HOUR_MS);
    return then ? 100 * (price / then - 1) : null;
  };
  return {
    price,
    sma20: done.length >= TEMPERATURE_RULES.shortSmaDays ? mean(done.slice(-TEMPERATURE_RULES.shortSmaDays)) : null,
    sma50: done.length >= TEMPERATURE_RULES.smaDays ? mean(done.slice(-TEMPERATURE_RULES.smaDays)) : null,
    change24hPct: ago(24),
    change7dPct: ago(TEMPERATURE_RULES.breadthHours),
  };
}

/**
 * Share of the stored liquid perpetuals (24h volume ≥ the positioning floor, no BTC/ETH/stablecoins) whose
 * close at `hourMs` is above the close 7 days and 24 hours earlier.
 */
export function marketBreadth(series: ReadonlyMap<string, ReadonlyArray<{ hourMs: number; close: number }>>, hourMs: number) {
  let coins = 0, up7d = 0, coins24h = 0, up24h = 0;
  for (const bars of series.values()) {
    const at = new Map(bars.map(bar => [bar.hourMs, bar.close]));
    const now = at.get(hourMs);
    if (now === undefined) continue;
    const week = at.get(hourMs - TEMPERATURE_RULES.breadthHours * HOUR_MS);
    const day = at.get(hourMs - 24 * HOUR_MS);
    if (week !== undefined) { coins++; if (now > week) up7d++; }
    if (day !== undefined) { coins24h++; if (now > day) up24h++; }
  }
  if (coins < TEMPERATURE_RULES.minBreadthCoins) return null;
  return {
    coins, up7d, pct7d: 100 * up7d / coins,
    coins24h, up24h, pct24h: coins24h ? 100 * up24h / coins24h : 0,
  };
}

/** BTC and ETH dominance from CoinMarketCap /v1/global-metrics/quotes/latest. */
export function parseCmcDominance(payload: unknown, nowMs: number): NonNullable<MarketTemperature["dominance"]> {
  const data = (payload as { data?: Record<string, unknown> })?.data;
  const btcPct = num(data?.btc_dominance);
  if (btcPct === null || btcPct <= 0 || btcPct >= 100) throw new Error("global metrics have no BTC dominance");
  const updated = Date.parse(String(data?.last_updated ?? ""));
  return {
    btcPct,
    ethPct: num(data?.eth_dominance),
    btcChange24hPct: num(data?.btc_dominance_24h_percentage_change),
    updatedAt: new Date(Number.isFinite(updated) ? updated : nowMs).toISOString(),
  };
}
