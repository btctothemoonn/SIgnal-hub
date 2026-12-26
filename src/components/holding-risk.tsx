"use client";

// Holding risk on the Binance tab (docs/holding-risk.md): a risk line under each futures position and a
// portfolio card. Read-only: nothing here places or changes an order. The trail % edit only changes the
// exit line Signal Hub watches and pushes for.

import { useCallback, useRef, useState } from "react";
import { useHoldingRefresh } from "./use-holding-refresh";
import { FreshnessBadge, useNow } from "@/components/market-context";
import type { BinanceFuturesPosition, BinanceHoldingSnapshot } from "@/lib/binance-holdings";
import { formatUsdtPrice } from "@/lib/holding-display";
import {
  BTC_BENCHMARK,
  HOLDING_RISK_RULES,
  portfolioRisk,
  positionRisk,
  type HoldingRiskStats,
  type PositionRisk,
  type RiskPositionInput,
} from "@/lib/holding-risk";

export type HoldingRiskData = {
  rules: { trailPct: number; minTrailPct: number; maxTrailPct: number; approachPct: number; clusterCorrelation: number; scenarioPct: number };
  settings: Record<string, number>;
  stats: HoldingRiskStats | null;
  runner: Array<{ symbol: string; stage: "running" | "topping" | "exit" | "watch"; strength?: "strong" | "medium"; trail?: number }>;
  equities: Array<{ symbol: string; strong: boolean }>;
};

export type RiskRow = RiskPositionInput & {
  risk: PositionRisk;
  /** Why there is no usable trail line although one is expected. */
  unavailable?: "peak" | "calc";
};

type RiskResponse = { success: boolean; risk?: HoldingRiskData; error?: string };
// The worker recomputes beta hourly and retries a failed fetch after ten minutes.
const STATS_LATE_MS = 2 * 60 * 60_000;
const STATS_STALE_MS = 6 * 60 * 60_000;

export function useHoldingRisk(enabled: boolean) {
  const [risk, setRisk] = useState<HoldingRiskData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savedVersion = useRef(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const version = savedVersion.current;
    try {
      const response = await fetch("/api/holdings/risk", { cache: "no-store", signal });
      const payload = (await response.json()) as RiskResponse;
      if (signal.aborted || version !== savedVersion.current) return;
      if (!payload.success || !payload.risk) throw new Error(payload.error || "持仓风控暂时不可用");
      setRisk(payload.risk);
      setError(null);
    } catch (loadError) {
      if (signal.aborted || version !== savedVersion.current) return;
      setError(loadError instanceof Error ? loadError.message : "持仓风控暂时不可用");
    }
  }, []);
  const reload = useHoldingRefresh(enabled, load);
  const saveTrail = useCallback(async (symbol: string, side: "LONG" | "SHORT", trailPct: number | null) => {
    const response = await fetch("/api/holdings/risk", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol, side, trailPct }),
    });
    const payload = (await response.json()) as RiskResponse;
    if (!payload.success || !payload.risk) throw new Error(payload.error || "保存失败");
    savedVersion.current++;
    setRisk(payload.risk);
    setError(null);
  }, []);
  return { risk, error, reload, saveTrail };
}

/** Futures equity the risk percentages are measured against. */
export function riskEquity(snapshot: BinanceHoldingSnapshot) {
  return snapshot.summary.futuresMarginBalance > 0 ? snapshot.summary.futuresMarginBalance : null;
}

export function buildRiskRows(positions: readonly BinanceFuturesPosition[], snapshot: BinanceHoldingSnapshot, risk: HoldingRiskData | null): RiskRow[] {
  const equity = riskEquity(snapshot);
  return positions.map(position => {
    // A peak that restarted from the current price would show a line that looks normal but is far too wide.
    const untrusted = position.peakTracking?.trusted === false;
    const input: RiskPositionInput = {
      symbol: position.symbol, side: position.side, amount: position.amount, markPrice: position.markPrice,
      liquidationPrice: position.liquidationPrice, notional: position.notional, favorablePrice: untrusted ? null : position.peakTracking?.favorablePrice ?? null,
    };
    const trailPct = risk?.settings[`${position.symbol}:${position.side}`] ?? HOLDING_RISK_RULES.trailPct;
    try {
      return { ...input, risk: positionRisk(input, trailPct, equity), ...(untrusted ? { unavailable: "peak" as const } : {}) };
    } catch {
      return { ...input, unavailable: "calc" as const, risk: { symbol: input.symbol, side: input.side, trailPct, trailPrice: null, trailRoomPct: null, breached: false,
        liquidationPrice: null, liquidationRoomPct: null, liquidationFirst: false, stopKind: null, stopPrice: null, lossToStopUsdt: null, lossToStopPctEquity: null } };
    }
  });
}

const usd = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: value >= 1000 ? 0 : 2 }).format(value);
const signedUsd = (value: number) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${usd(Math.abs(value))}`;
const pct = (value: number, digits = 1) => `${value.toFixed(digits)}%`;

function TrailEditor({ row, custom, onSave }: { row: RiskRow; custom: boolean; onSave: (pct: number | null) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(row.risk.trailPct));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (next: number | null) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(next);
      setEditing(false);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };
  if (!editing) {
    return (
      <button type="button" data-trail-edit onClick={() => { setValue(String(row.risk.trailPct)); setEditing(true); }}
        className="rounded border border-line/70 px-1.5 py-0.5 font-semibold text-muted hover:text-foreground" title="修改这个仓位的离场回撤（只改提醒线，不下单）">
        回撤 {row.risk.trailPct}%{custom ? "（自定义）" : ""} ✎
      </button>
    );
  }
  return (
    <form className="flex flex-wrap items-center gap-1" onSubmit={event => { event.preventDefault(); void save(Number(value)); }}>
      <label className="sr-only" htmlFor={`trail-${row.symbol}-${row.side}`}>离场回撤百分比</label>
      <input id={`trail-${row.symbol}-${row.side}`} type="number" inputMode="decimal" min={HOLDING_RISK_RULES.minTrailPct} max={HOLDING_RISK_RULES.maxTrailPct} step="0.5"
        value={value} onChange={event => setValue(event.target.value)} disabled={saving}
        className="h-6 w-16 rounded border border-line bg-background px-1 font-mono text-[11px] text-foreground" />
      <span className="text-muted">%</span>
      <button type="submit" disabled={saving} className="rounded bg-foreground px-1.5 py-0.5 font-semibold text-background">保存</button>
      {custom ? <button type="button" disabled={saving} onClick={() => void save(null)} className="rounded border border-line/70 px-1.5 py-0.5 text-muted">恢复 {HOLDING_RISK_RULES.trailPct}%</button> : null}
      <button type="button" disabled={saving} onClick={() => setEditing(false)} className="px-1 text-muted">取消</button>
      {error ? <span className="text-danger">{error}</span> : null}
    </form>
  );
}

const RUNNER_STAGE: Record<string, string> = { running: "主升中", topping: "见顶迹象", exit: "庄撤退", watch: "启动观察" };

export function PositionRiskLine({ row, risk, onSaveTrail }: { row: RiskRow; risk: HoldingRiskData | null; onSaveTrail: (pct: number | null) => Promise<void> }) {
  const r = row.risk;
  const roomTone = r.trailRoomPct === null ? "text-muted" : r.breached || r.trailRoomPct <= HOLDING_RISK_RULES.approachPct ? "text-danger" : r.trailRoomPct <= 10 ? "text-warning" : "text-muted";
  const coin = risk?.runner.find(c => c.symbol === row.symbol);
  const stock = risk?.equities.find(e => e.symbol === row.symbol);
  const custom = risk?.settings[`${row.symbol}:${row.side}`] !== undefined;
  const warnStage = coin && (coin.stage === "topping" || coin.stage === "exit");
  return (
    <div data-position-risk className="col-span-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded bg-background/55 px-2 py-1.5 text-[11px] lg:col-span-6">
      <span className="font-semibold text-muted">
        离场线{" "}
        {row.unavailable ? (
          <span data-trail-unavailable className="font-bold text-danger">暂不可用（{row.unavailable === "peak" ? "历史峰值未取到" : "计算失败"}）</span>
        ) : r.trailPrice === null ? <span className="text-muted">计算中</span> : (
          <>
            <span className="font-mono font-bold text-foreground">{formatUsdtPrice(r.trailPrice)}</span>{" "}
            <span className={`ml-1 font-mono font-bold ${roomTone}`} data-trail-room>
              {r.breached ? (row.side === "LONG" ? "已跌破" : "已升破") : `还有 ${pct(r.trailRoomPct ?? 0)}`}
            </span>
          </>
        )}
      </span>
      <TrailEditor key={`${row.symbol}:${row.side}:${r.trailPct}`} row={row} custom={custom} onSave={onSaveTrail} />
      {r.liquidationFirst && r.liquidationPrice !== null ? (
        <span data-liquidation-first className="rounded border border-danger/40 bg-danger-soft px-1.5 py-0.5 font-bold text-danger" title="强平价在离场线之前：价格还没到离场线就会被强平">
          会先爆仓 · 强平 {formatUsdtPrice(r.liquidationPrice)}
        </span>
      ) : null}
      {row.liquidationPrice > 0 ? null : <span data-liquidation-missing className="font-semibold text-warning">交易所未提供强平价</span>}
      {r.lossToStopUsdt !== null ? (
        <span className="font-semibold text-muted" data-loss-to-stop>
          打到{r.stopKind === "liquidation" ? "强平" : "离场线"}亏{" "}
          <span className="font-mono font-bold text-foreground">{usd(r.lossToStopUsdt)}</span>
          {r.lossToStopPctEquity !== null ? <span>（合约权益 {pct(r.lossToStopPctEquity)}）</span> : null}
        </span>
      ) : null}
      {coin ? (
        <a href={`/alerts#coin-${row.symbol}`} data-position-runner
          className={["rounded border px-1.5 py-0.5 font-bold", warnStage ? "border-danger/40 bg-danger-soft text-danger" : "border-line/70 text-muted"].join(" ")}>
          妖币雷达 · {RUNNER_STAGE[coin.stage]}{coin.stage === "exit" ? ` · ${coin.strength === "strong" ? "强" : "中"}` : ""}
        </a>
      ) : null}
      {stock ? (
        <a href="/alerts/equities" data-position-equity className="rounded border border-danger/40 bg-danger-soft px-1.5 py-0.5 font-bold text-danger">
          美股 · 大涨后破位{stock.strong ? " · 强" : ""}
        </a>
      ) : null}
    </div>
  );
}

export function PortfolioRiskCard({ rows, snapshot, risk, error }: { rows: RiskRow[]; snapshot: BinanceHoldingSnapshot; risk: HoldingRiskData | null; error: string | null }) {
  const book = portfolioRisk(rows, riskEquity(snapshot), risk?.stats ?? null);
  const scenario = risk?.rules.scenarioPct ?? HOLDING_RISK_RULES.scenarioPct;
  const statsAt = risk?.stats?.computedAt ? new Date(risk.stats.computedAt) : null;
  const nowMs = useNow(60_000);
  const tile = (label: string, value: string, hint?: string, tone = "text-foreground", hintTone = "text-muted") => (
    <div key={label} className="min-w-0 bg-background/55 px-2.5 py-2">
      <div className="text-[10px] font-semibold text-muted">{label}</div>
      <div className={`mt-1 font-mono text-xs font-bold ${tone}`}>{value}</div>
      {hint ? <div className={`mt-0.5 text-[10px] font-semibold ${hintTone}`}>{hint}</div> : null}
    </div>
  );
  return (
    <aside data-holding-portfolio-risk className="min-w-0 rounded-md border border-line/70 bg-panel-strong p-3">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[11px] font-semibold uppercase tracking-normal text-muted">组合风险</div>
        <div className="text-[10px] font-semibold text-muted">只读 · 不下单</div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-px overflow-hidden rounded bg-line/70">
        {tile("实际杠杆", book.effectiveLeverage === null ? "—" : `${book.effectiveLeverage.toFixed(2)}x`, "总名义 ÷ 合约权益",
          book.effectiveLeverage !== null && book.effectiveLeverage >= 3 ? "text-danger" : book.effectiveLeverage !== null && book.effectiveLeverage >= 2 ? "text-warning" : "text-foreground")}
        {tile("最大单仓 / 前三", book.top1Pct === null ? "—" : `${pct(book.top1Pct)} / ${pct(book.top3Pct ?? 0)}`, "占总名义")}
        {book.benchmarks.length ? book.benchmarks.map(b => tile(
          `${b.benchmark === BTC_BENCHMARK ? "BTC" : "QQQ"} 等值敞口`, signedUsd(b.equivalentUsdt),
          `${b.benchmark === BTC_BENCHMARK ? "BTC" : "QQQ"} 跌 ${Math.abs(scenario)}% 约 ${signedUsd(b.scenarioPnlUsdt)}`,
          "text-foreground", b.scenarioPnlUsdt < 0 ? "text-danger" : "text-success",
        )) : tile("BTC 等值敞口", "—", risk?.stats ? "缺少足够的小时数据" : "beta 计算中")}
        {tile("全部打到止损", book.worstCase.pctEquity === null ? usd(book.worstCase.lossUsdt) : `${usd(book.worstCase.lossUsdt)} · ${pct(book.worstCase.pctEquity)}`,
          book.worstCase.missing.length ? `${book.worstCase.missing.length} 个仓位离场线计算中，未计入` : "按离场线或更早的强平价",
          book.worstCase.pctEquity !== null && book.worstCase.pctEquity >= 20 ? "text-danger" : "text-foreground")}
      </div>
      <div className="mt-3 border-t border-line/70 pt-2.5" data-holding-clusters>
        <div className="text-[10px] font-semibold text-muted">相关性分组（30 天小时收益 ≥ {HOLDING_RISK_RULES.clusterCorrelation}）</div>
        {book.clusters.length ? (
          <ul className="mt-1.5 space-y-1.5">
            {book.clusters.map(cluster => (
              <li key={cluster.symbols.map(s => s.symbol).join(",")} className="text-[11px]">
                <div className="font-mono font-bold text-foreground [overflow-wrap:anywhere]">
                  {cluster.symbols.map(s => `${s.symbol.replace(/USDT$/, "")} ${s.side === "LONG" ? "多" : "空"}`).join(" · ")}
                </div>
                <div className="font-semibold text-muted">
                  名义 {usd(cluster.grossNotional)}{cluster.pctGross !== null ? `（占 ${pct(cluster.pctGross)}）` : ""} · 净 {signedUsd(cluster.netNotional)}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="mt-1 text-[11px] font-semibold text-muted">{risk?.stats ? "没有走势高度相关的持仓" : "计算中"}</div>
        )}
      </div>
      <p className="mt-2 text-[10px] leading-relaxed text-muted">
        beta 和相关性按近 30 天小时收益计算（美股合约对 QQQ），每小时重算 ·{" "}
        <FreshnessBadge label="更新" atMs={statsAt ? statsAt.getTime() : null} nowMs={nowMs} warnMs={STATS_LATE_MS} staleMs={STATS_STALE_MS} empty="计算中" />
        {book.missingBeta.length ? ` · 缺数据：${book.missingBeta.map(s => s.replace(/USDT$/, "")).join("、")}` : ""}
        {error ? ` · ${error}` : ""}
      </p>
    </aside>
  );
}
