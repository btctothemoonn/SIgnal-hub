// Board KPI text for a signal's live record next to its backtest (see signal-ledger.ts).
export type BoardLive = { n: number; winRatePct: number | null; profitFactor: number | null; status: string } | undefined;

export function liveWinRate(live: BoardLive) {
  return live && live.n > 0 && live.winRatePct !== null ? `${Math.round(live.winRatePct)}%` : "—";
}

export function liveHint(live: BoardLive, backtestProfitFactor: number, minTrades = 20) {
  const n = live?.n ?? 0;
  if (!n) return `回测盈亏比 ${backtestProfitFactor} · 实盘尚无结算`;
  const pf = live?.profitFactor === null || live?.profitFactor === undefined ? "" : ` · 盈亏比 ${live.profitFactor}`;
  return `实盘 ${n} 笔${pf}${n < minTrades ? " · 样本不足" : ""}`;
}
