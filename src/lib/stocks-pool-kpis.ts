// Pure summary behind the STOCKS KPI strip.
// - Up/down counts use only fresh live quotes: a cached snapshot from the
//   browser can keep source "live" long after it was fetched.
// - 7-day strength uses only quotes that came with real candles. Without
//   candles the 7-day change is a 0 placeholder, not a measurement.

export const STOCKS_LIVE_QUOTE_MAX_AGE_MS = 2 * 60 * 60_000;

type PoolStock = {
  ticker: string;
  market: {
    dayChangePct: number;
    sevenDayChangePct: number;
    earningsStatus: string;
    source?: "live" | "mock";
    freshness?: "realtime" | "delayed" | "mock";
    candlesSource?: "live" | "mock";
    updatedAt?: string;
  };
};

export function isLiveQuote(stock: PoolStock, nowMs: number) {
  if (stock.market.source !== "live" || stock.market.freshness === "mock") return false;
  const at = Date.parse(stock.market.updatedAt ?? "");
  return Number.isFinite(at) && nowMs - at <= STOCKS_LIVE_QUOTE_MAX_AGE_MS;
}

export function hasMeasuredSevenDay(stock: PoolStock) {
  return stock.market.candlesSource === "live" && Number.isFinite(stock.market.sevenDayChangePct);
}

export function summarizeStocksPool(stocks: readonly PoolStock[], nowMs: number) {
  const live = stocks.filter(stock => isLiveQuote(stock, nowMs));
  const staleLive = stocks.filter(stock => stock.market.source === "live" && !isLiveQuote(stock, nowMs)).length;
  const finite = (value: number) => Number.isFinite(value);
  let strongest: { ticker: string; pct: number } | null = null;
  let weakest: { ticker: string; pct: number } | null = null;
  const measured = live.filter(hasMeasuredSevenDay);
  for (const stock of measured) {
    const pct = stock.market.sevenDayChangePct;
    if (!strongest || pct > strongest.pct) strongest = { ticker: stock.ticker, pct };
    if (!weakest || pct < weakest.pct) weakest = { ticker: stock.ticker, pct };
  }
  // A single measured stock is both extremes; show it once as strongest only.
  if (measured.length < 2) weakest = null;
  return {
    total: stocks.length,
    live: live.length,
    staleLive,
    measuredSevenDay: measured.length,
    up: live.filter(stock => finite(stock.market.dayChangePct) && stock.market.dayChangePct > 0).length,
    down: live.filter(stock => finite(stock.market.dayChangePct) && stock.market.dayChangePct < 0).length,
    upcomingEarnings: stocks.filter(stock => stock.market.earningsStatus === "upcoming").length,
    recentEarnings: stocks.filter(stock => stock.market.earningsStatus === "recent").length,
    strongest,
    weakest,
  };
}
