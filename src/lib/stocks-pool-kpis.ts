// Pure summary behind the STOCKS KPI strip. Only live quotes count toward
// up/down and strength, so cached or mock prices never look like real moves.

type PoolStock = {
  ticker: string;
  market: {
    dayChangePct: number;
    sevenDayChangePct: number;
    earningsStatus: string;
    source?: "live" | "mock";
    freshness?: "realtime" | "delayed" | "mock";
  };
};

export function isLiveQuote(stock: PoolStock) {
  return stock.market.source === "live" && stock.market.freshness !== "mock";
}

export function summarizeStocksPool(stocks: readonly PoolStock[]) {
  const live = stocks.filter(isLiveQuote);
  const finite = (value: number) => Number.isFinite(value);
  let strongest: { ticker: string; pct: number } | null = null;
  let weakest: { ticker: string; pct: number } | null = null;
  for (const stock of live) {
    const pct = stock.market.sevenDayChangePct;
    if (!finite(pct)) continue;
    if (!strongest || pct > strongest.pct) strongest = { ticker: stock.ticker, pct };
    if (!weakest || pct < weakest.pct) weakest = { ticker: stock.ticker, pct };
  }
  return {
    total: stocks.length,
    live: live.length,
    up: live.filter(stock => finite(stock.market.dayChangePct) && stock.market.dayChangePct > 0).length,
    down: live.filter(stock => finite(stock.market.dayChangePct) && stock.market.dayChangePct < 0).length,
    upcomingEarnings: stocks.filter(stock => stock.market.earningsStatus === "upcoming").length,
    recentEarnings: stocks.filter(stock => stock.market.earningsStatus === "recent").length,
    strongest,
    weakest,
  };
}
