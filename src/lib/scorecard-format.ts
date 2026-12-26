import type { ScorecardGroup } from "./signal-ledger.ts";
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

export function liveSummaryText(live: BoardLive) {
  const n = live?.n ?? 0;
  if (!n) return "实盘尚无已平仓样本";
  const wr = live?.winRatePct === null || live?.winRatePct === undefined ? "—" : `${Math.round(live.winRatePct)}%`;
  const pf = live?.profitFactor === null || live?.profitFactor === undefined ? "—" : String(live.profitFactor);
  return `实盘 ${n} 笔 · 胜率 ${wr} · 盈亏比 ${pf}`;
}

type SummaryGroup = Pick<ScorecardGroup, "trade" | "horizons" | "counts" | "backtest">;

/** Watched groups that settle as simulated trades (主升, 启动观察, 庄撤退 · 中); older snapshots lack counts.tradeOpen. */
export const isSimulated = (group: SummaryGroup) =>
  group.counts.tradeOpen !== undefined || group.trade !== null || group.backtest?.trades !== undefined;

const signedPct = (value: number | null | undefined) =>
  value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;

/** Win rate and mean for a watched group: trade stats only for simulated groups (— before the first close), else the first horizon. */
export function observeSummary(group: SummaryGroup) {
  if (isSimulated(group)) {
    const t = group.trade;
    return { win: t && t.n > 0 ? `${t.winRatePct.toFixed(0)}%` : "—", mean: signedPct(t?.meanGrossPct), meanValue: t?.meanGrossPct ?? null };
  }
  const row = group.horizons.find(h => h.subset === "all" && h.n > 0) ?? group.horizons.find(h => h.subset === "all");
  return { win: row?.hitPct === null || row?.hitPct === undefined ? "—" : `${Math.round(row.hitPct)}%`, mean: signedPct(row?.meanPct), meanValue: row?.meanPct ?? null };
}

/** The count cell: closed / running simulated trades, or horizon settled / open for groups without trades. */
export function progressCell(group: SummaryGroup) {
  if (!isSimulated(group)) return { label: "已结算 / 进行中", short: "结算/进行", done: String(group.counts.settled), open: String(group.counts.open) };
  return { label: "模拟交易 已平仓 / 进行中", short: "模拟 平仓/进行", done: String(group.trade?.n ?? 0), open: tradeOpenText(group) };
}

/** Running simulated trades. Snapshots written before counts.tradeOpen show —, never counts.open (closed trades still tracking windows). */
export const tradeOpenText = (group: Pick<ScorecardGroup, "counts">) =>
  group.counts.tradeOpen === undefined ? "—" : String(group.counts.tradeOpen);
