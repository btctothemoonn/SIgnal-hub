"use client";

import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useHoldingRefresh, type HoldingRefreshMode } from "./use-holding-refresh";
import {
  analyzeFuturesPositions,
} from "@/lib/holding-analytics";
import { getBinanceDisplayTotalEquity } from "@/lib/holding-display";
import {
  buildFuturesExposureRows,
  summarizeFuturesExposure,
} from "@/lib/holding-layout";
import { USStockHoldingPanel } from "@/components/us-stock-holding-panel";
import { HoldingMonitorPanel } from "@/components/holding-monitor-panel";
import {
  PortfolioRiskCard,
  PositionRiskLine,
  buildRiskRows,
  useHoldingRisk,
  type HoldingRiskData,
} from "@/components/holding-risk";
import { writeBrowserStorage } from "@/lib/browser-storage-store";
import type {
  BinanceFuturesEquityPoint,
  BinanceFuturesPosition,
  BinanceHoldingSnapshot,
  BinanceSpotBalance,
} from "@/lib/binance-holdings";
import type {
  TrackedHoldingPosition,
  TrackedHoldingSnapshot,
} from "@/lib/tracked-holdings";

type BinanceHoldingResponse =
  | {
      success: true;
      snapshot: BinanceHoldingSnapshot;
      equityHistory?: BinanceFuturesEquityPoint[];
    }
  | { success: false; error: string; upstreamStatus?: number };

type BinanceCredentialResponse =
  | { success: true }
  | { success: false; error: string };

type TrackedHoldingResponse =
  | {
      success: true;
      snapshot: TrackedHoldingSnapshot;
    }
  | { success: false; error: string; upstreamStatus?: number };

type LoadState = "idle" | "loading" | "refreshing" | "ready" | "error";
type SaveState = "idle" | "saving";
type HoldingView = "us-stocks" | "binance" | "tracked-accounts";

const HOLDING_SNAPSHOT_STORAGE_KEY = "signal-hub.binance-holding-snapshot.v1";

function formatNumber(value: number, options: Intl.NumberFormatOptions = {}) {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 4,
    ...options,
  }).format(value);
}

function formatUsd(value: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatSignedUsd(value: number) {
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${formatUsd(value)}`;
}

function formatCompactUsd(value: number) {
  const prefix = value > 0 ? "+" : "";
  const formatted = new Intl.NumberFormat("en-US", {
    notation: "compact",
    compactDisplay: "short",
    maximumFractionDigits: 2,
    style: "currency",
    currency: "USD",
  }).format(Math.abs(value));
  return value < 0 ? `-${formatted}` : `${prefix}${formatted}`;
}

function formatPercent(value: number) {
  return `${formatNumber(value, { maximumFractionDigits: 1 })}%`;
}

function formatSignedPercent(value: number) {
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${formatPercent(value)}`;
}

function formatTime(raw: string | null) {
  if (!raw) return "n/a";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "n/a";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function shortAddress(address: string) {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

function formatChartTime(raw: string) {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function pnlTone(value: number) {
  if (value > 0) return "text-success";
  if (value < 0) return "text-danger";
  return "text-muted";
}

function biasTone(label: string) {
  if (label.includes("Bullish") || label.includes("看多")) return "text-success";
  if (label.includes("Bearish") || label.includes("看空")) return "text-danger";
  return "text-muted";
}

function biasLabelText(label: string) {
  const labels: Record<string, string> = {
    "Extremely Bullish": "极强看多",
    Bullish: "看多",
    "Slightly Bullish": "轻微看多",
    Neutral: "中性",
    "Slightly Bearish": "轻微看空",
    Bearish: "看空",
    "Extremely Bearish": "极强看空",
  };
  return labels[label] ?? label;
}

function marginTypeText(marginType: string) {
  const normalized = marginType.toLowerCase();
  if (normalized === "cross") return "全仓";
  if (normalized === "isolated") return "逐仓";
  return marginType;
}

function peakTrackingSourceText(
  source: NonNullable<BinanceFuturesPosition["peakTracking"]>["openedAtSource"],
) {
  return source === "trades" ? "成交回填" : "本地统计";
}

function isEquityPoint(value: unknown): value is BinanceFuturesEquityPoint {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<BinanceFuturesEquityPoint>;
  return (
    typeof point.at === "string" &&
    !Number.isNaN(new Date(point.at).getTime()) &&
    typeof point.walletBalance === "number" &&
    Number.isFinite(point.walletBalance) &&
    typeof point.unrealizedPnl === "number" &&
    Number.isFinite(point.unrealizedPnl) &&
    typeof point.marginBalance === "number" &&
    Number.isFinite(point.marginBalance) &&
    typeof point.availableBalance === "number" &&
    Number.isFinite(point.availableBalance)
  );
}

function isBinanceHoldingSnapshot(value: unknown): value is BinanceHoldingSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<BinanceHoldingSnapshot>;
  return (
    snapshot.exchange === "binance" &&
    typeof snapshot.updatedAt === "string" &&
    Array.isArray(snapshot.spotBalances) &&
    Array.isArray(snapshot.futuresPositions) &&
    Boolean(snapshot.summary)
  );
}

function equityPointFromSnapshot(
  snapshot: BinanceHoldingSnapshot,
): BinanceFuturesEquityPoint {
  return {
    at: snapshot.updatedAt,
    walletBalance: snapshot.summary.futuresWalletBalance,
    unrealizedPnl: snapshot.summary.futuresUnrealizedPnl,
    marginBalance: snapshot.summary.futuresMarginBalance,
    availableBalance: snapshot.summary.futuresAvailableBalance,
  };
}

function equityHistoryWithCurrent({
  history,
  snapshot,
}: {
  history: BinanceFuturesEquityPoint[];
  snapshot: BinanceHoldingSnapshot;
}) {
  const points = new Map<string, BinanceFuturesEquityPoint>();
  for (const point of history) {
    if (isEquityPoint(point)) points.set(point.at, point);
  }
  const current = equityPointFromSnapshot(snapshot);
  if (isEquityPoint(current)) points.set(current.at, current);
  return [...points.values()]
    .sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime())
    .slice(-240);
}

function readBrowserCachedSnapshot(): BinanceHoldingSnapshot | null {
  if (typeof window === "undefined") return null;

  try {
    const raw = window.localStorage.getItem(HOLDING_SNAPSHOT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isBinanceHoldingSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeBrowserCachedSnapshot(snapshot: BinanceHoldingSnapshot) {
  const serialized = JSON.stringify(snapshot);
  if (serialized) writeBrowserStorage(HOLDING_SNAPSHOT_STORAGE_KEY, serialized);
}

function clearBrowserCachedSnapshot() {
  if (typeof window === "undefined") return;

  try {
    window.localStorage.removeItem(HOLDING_SNAPSHOT_STORAGE_KEY);
  } catch {
    // Local cache is only a speed optimization.
  }
}

function RefreshIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6v5h-5" />
      <path d="M4 18v-5h5" />
      <path d="M18 9a7 7 0 0 0-11.8-2.2L4 9" />
      <path d="M6 15a7 7 0 0 0 11.8 2.2L20 15" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function SummaryTile({
  label,
  value,
  detail,
  tone = "text-foreground",
  hero = false,
}: {
  label: string;
  value: ReactNode;
  detail: ReactNode;
  tone?: string;
  hero?: boolean;
}) {
  return (
    <div
      data-holding-summary-tile={hero ? "hero" : undefined}
      className={`min-w-0 rounded-lg px-4 py-3 ${hero ? "col-span-2 bg-[linear-gradient(135deg,var(--brand-soft),var(--workspace-surface-raised)_72%)] lg:col-span-1" : "bg-workspace-surface-raised"}`}
    >
      <div className="text-xs font-semibold tracking-normal text-muted">
        {label}
      </div>
      <div
        className={`mt-1 min-w-0 font-extrabold tabular-nums leading-tight tracking-tight [overflow-wrap:anywhere] ${hero ? "text-2xl sm:text-[1.75rem]" : "text-xl sm:text-2xl"} ${tone}`}
      >
        {value}
      </div>
      <div className="mt-1 min-w-0 text-xs leading-snug text-muted [overflow-wrap:anywhere]">
        {detail}
      </div>
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-[12rem] items-center justify-center rounded-lg border border-dashed border-line/80 bg-panel/50 px-4 py-8 text-sm text-muted">
      {children}
    </div>
  );
}

function FuturesEquityCurve({
  snapshot,
  history,
}: {
  snapshot: BinanceHoldingSnapshot;
  history: BinanceFuturesEquityPoint[];
}) {
  const points = equityHistoryWithCurrent({ history, snapshot });
  const width = 320;
  const height = 132;
  const padX = 10;
  const padY = 12;
  const chartWidth = width - padX * 2;
  const chartHeight = height - padY * 2;
  const values = points.flatMap((point) => [
    point.marginBalance,
    point.walletBalance,
  ]);
  const minValue = Math.min(...values);
  const maxValue = Math.max(...values);
  const range = Math.max(1, maxValue - minValue);
  const paddedMin = minValue - range * 0.12;
  const paddedMax = maxValue + range * 0.12;
  const paddedRange = Math.max(1, paddedMax - paddedMin);
  const xForIndex = (index: number) =>
    points.length <= 1
      ? padX + chartWidth / 2
      : padX + (index / (points.length - 1)) * chartWidth;
  const yForValue = (value: number) =>
    padY + ((paddedMax - value) / paddedRange) * chartHeight;
  const equityPolyline = points
    .map((point, index) => `${xForIndex(index)},${yForValue(point.marginBalance)}`)
    .join(" ");
  const walletPolyline = points
    .map((point, index) => `${xForIndex(index)},${yForValue(point.walletBalance)}`)
    .join(" ");
  const firstPoint = points[0] ?? equityPointFromSnapshot(snapshot);
  const lastPoint = points[points.length - 1] ?? firstPoint;
  const equityChange = lastPoint.marginBalance - firstPoint.marginBalance;
  const equityChangePercent =
    firstPoint.marginBalance > 0
      ? (equityChange / firstPoint.marginBalance) * 100
      : 0;
  const hasTrend = points.length >= 2;

  return (
    <section
      data-binance-equity-compact
      className="min-w-0 rounded-md border border-line/70 bg-panel-strong p-3"
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-normal text-muted">
            合约账户权益
          </div>
          <div className="mt-1 font-mono text-lg font-bold leading-none text-foreground [overflow-wrap:anywhere]">
            {formatUsd(lastPoint.marginBalance)}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className={`font-mono text-xs font-bold ${pnlTone(equityChange)}`}>
            {formatSignedUsd(equityChange)}
          </div>
          <div className={`mt-1 font-mono text-[11px] font-semibold ${pnlTone(equityChange)}`}>
            {formatSignedPercent(equityChangePercent)}
          </div>
        </div>
      </div>

      <svg
        className="mt-2 h-32 w-full overflow-hidden"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="合约账户权益历史曲线"
        preserveAspectRatio="none"
      >
        {[0, 0.5, 1].map((ratio) => {
          const y = padY + ratio * chartHeight;
          return (
            <line
              key={ratio}
              x1={padX}
              y1={y}
              x2={width - padX}
              y2={y}
              stroke="var(--line)"
              strokeOpacity="0.7"
              strokeWidth="1"
              strokeDasharray={ratio === 0.5 ? "4 6" : undefined}
            />
          );
        })}
        <polyline
          points={walletPolyline}
          fill="none"
          stroke="var(--info)"
          strokeOpacity="0.55"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          points={equityPolyline}
          fill="none"
          stroke="var(--success)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        {points.map((point, index) => (
          <circle
            key={point.at}
            cx={xForIndex(index)}
            cy={yForValue(point.marginBalance)}
            r={index === points.length - 1 ? 3.5 : 2}
            fill="var(--success)"
          />
        ))}
      </svg>

      <div className="flex items-center justify-between gap-3 text-[10px] font-semibold text-muted">
        <span>{formatChartTime(firstPoint.at)}</span>
        <span>{points.length} 个本地快照</span>
        <span>{formatChartTime(lastPoint.at)}</span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded bg-line/70">
        <div className="bg-background/55 px-2.5 py-2">
          <div className="text-[10px] font-semibold text-muted">钱包余额</div>
          <div className="mt-1 font-mono text-xs font-bold text-foreground">
            {formatUsd(lastPoint.walletBalance)}
          </div>
        </div>
        <div className="bg-background/55 px-2.5 py-2">
          <div className="text-[10px] font-semibold text-muted">可用余额</div>
          <div className="mt-1 font-mono text-xs font-bold text-foreground">
            {formatUsd(lastPoint.availableBalance)}
          </div>
        </div>
      </div>
      {!hasTrend ? (
        <div className="mt-2 text-[10px] font-semibold text-muted">
          已保存首个权益点，后续刷新将形成曲线。
        </div>
      ) : null}
    </section>
  );
}

function spotSharePercent(balance: BinanceSpotBalance, totalUsdtValue: number) {
  const value = balance.usdtValue ?? 0;
  return totalUsdtValue > 0 ? (value / totalUsdtValue) * 100 : 0;
}

function assetLogoTone(asset: string) {
  const normalized = asset.toUpperCase();
  if (["BTC", "BNB", "SOL"].includes(normalized)) {
    return "border-warning/25 bg-warning-soft text-warning";
  }
  if (["ETH", "ARB", "OP", "LINK"].includes(normalized)) {
    return "border-info/25 bg-info-soft text-info";
  }
  if (["USDT", "USDC", "FDUSD", "BUSD"].includes(normalized)) {
    return "border-success/25 bg-success-soft text-success";
  }
  return "border-line bg-panel text-foreground";
}

function AssetLogo({
  asset,
  compact = false,
}: {
  asset: string;
  compact?: boolean;
}) {
  return (
    <div
      className={[
        "flex shrink-0 items-center justify-center rounded-md border font-mono font-bold uppercase shadow-sm",
        compact ? "h-9 w-9 text-[10px]" : "h-12 w-12 text-sm",
        assetLogoTone(asset),
      ].join(" ")}
    >
      {asset.slice(0, 4)}
    </div>
  );
}

function HoldingMetricCell({
  label,
  value,
  detail,
  tone = "text-foreground",
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone?: string;
}) {
  return (
    <div className="min-w-0 border-t border-line/70 pt-3">
      <div className="text-xs font-semibold text-muted">{label}</div>
      <div
        className={[
          "mt-1 min-w-0 font-mono text-sm font-bold leading-tight tracking-normal [overflow-wrap:anywhere] sm:text-base",
          tone,
        ].join(" ")}
      >
        {value}
      </div>
      {detail ? (
        <div className="mt-1 min-w-0 text-xs font-semibold leading-snug text-muted [overflow-wrap:anywhere]">
          {detail}
        </div>
      ) : null}
    </div>
  );
}

function BinanceSummaryGrid({ snapshot }: { snapshot: BinanceHoldingSnapshot }) {
  const summary = snapshot.summary;
  const analytics = analyzeFuturesPositions({
    positions: snapshot.futuresPositions,
    summary,
  });
  const spotTotal = snapshot.spotBalances.reduce(
    (total, balance) => total + (balance.usdtValue ?? 0),
    0,
  );
  const pnlPercent =
    summary.futuresMarginBalance > 0
      ? (summary.futuresUnrealizedPnl / summary.futuresMarginBalance) * 100
      : 0;
  const totalEquity = getBinanceDisplayTotalEquity({
    accountMode: snapshot.accountMode,
    futuresMarginBalance: summary.futuresMarginBalance,
    spotTotal,
  });
  const accountMode =
    snapshot.accountMode === "portfolioMargin" ? "统一账户" : "U本位合约";

  return (
    <div
      data-holding-metric-strip
      className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-5"
    >
      <SummaryTile
        hero
        label="总权益"
        value={formatUsd(totalEquity)}
        detail={`合约 ${formatCompactUsd(summary.futuresMarginBalance).replace("+", "")} · 现货 ${formatCompactUsd(spotTotal).replace("+", "")}`}
      />
      <SummaryTile
        label="未实现盈亏"
        value={formatSignedUsd(summary.futuresUnrealizedPnl)}
        detail={`钱包 ${formatUsd(summary.futuresWalletBalance)}`}
        tone={pnlTone(summary.futuresUnrealizedPnl)}
      />
      <SummaryTile
        label="浮盈 / 合约权益"
        value={formatSignedPercent(pnlPercent)}
        detail={`${summary.futuresPositionCount} 条合约持仓`}
        tone={pnlTone(summary.futuresUnrealizedPnl)}
      />
      <SummaryTile
        label="敞口风险"
        value={formatSignedUsd(summary.futuresNetNotional)}
        detail={`${biasLabelText(analytics.biasLabel)} · ${formatNumber(
          analytics.netExposureLeverage,
          { maximumFractionDigits: 2 },
        )}x · 名义 ${formatCompactUsd(
          summary.futuresGrossNotional,
        ).replace("+", "")}`}
        tone={biasTone(analytics.biasLabel)}
      />
      <SummaryTile
        label="最后更新"
        value={formatTime(snapshot.updatedAt)}
        detail={`${accountMode} · ${snapshot.summary.spotAssetCount} 个现货币种`}
      />
    </div>
  );
}

function FuturesPositionCards({
  positions,
  snapshot,
  history,
  risk = null,
  riskError = null,
  onSaveTrail,
}: {
  positions: BinanceFuturesPosition[];
  snapshot: BinanceHoldingSnapshot;
  history: BinanceFuturesEquityPoint[];
  risk?: HoldingRiskData | null;
  riskError?: string | null;
  onSaveTrail?: (symbol: string, side: "LONG" | "SHORT", trailPct: number | null) => Promise<void>;
}) {
  if (positions.length === 0) {
    return <EmptyState>暂无合约持仓</EmptyState>;
  }

  const rows = buildFuturesExposureRows(positions);
  const exposure = summarizeFuturesExposure(rows);
  // Holding risk (holding-risk.tsx): trail line, liquidation order and loss to stop per position.
  const riskRows = buildRiskRows(positions, snapshot, risk);
  const riskRowOf = new Map(riskRows.map((row) => [`${row.symbol}:${row.side}`, row]));
  const saveTrail = onSaveTrail ?? (async () => {});

  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-foreground">合约持仓</h3>
          <p className="mt-1 text-xs font-semibold text-muted">
            按名义金额排序 · {positions.length} 条
          </p>
        </div>
        <span className="w-fit rounded-md border border-line/70 bg-background px-2 py-1 text-xs font-semibold text-muted">
          总名义 {formatCompactUsd(exposure.totalNotional).replace("+", "")}
        </span>
      </div>

      <div className="grid min-w-0 gap-3 2xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div
          data-binance-futures-exposure-list
          data-holding-position-grid
          className="min-w-0 overflow-hidden rounded-md border border-line/70 bg-panel-strong"
        >
          <div className="hidden min-h-9 border-b border-line/70 bg-background/60 px-3 text-[10px] font-bold uppercase tracking-normal text-muted lg:grid lg:grid-cols-[minmax(9rem,1.15fr)_minmax(5rem,.55fr)_minmax(7rem,.75fr)_minmax(7rem,.8fr)_minmax(8rem,.9fr)_minmax(7rem,.7fr)] lg:items-center lg:gap-3">
            <span>合约</span>
            <span>占比</span>
            <span>名义金额</span>
            <span>未实现盈亏</span>
            <span>开仓 / 标记</span>
            <span className="text-right">峰值回撤 / 强平</span>
          </div>

          {rows.map((row) => {
            const position = row.position;
            const directionTone =
              position.side === "LONG"
                ? "border-success/30 bg-success-soft text-success"
                : "border-danger/30 bg-danger-soft text-danger";
            const liquidationTone =
              row.liquidationDistancePercent !== null &&
              row.liquidationDistancePercent < 20
                ? "text-danger"
                : row.liquidationDistancePercent !== null &&
                    row.liquidationDistancePercent < 35
                  ? "text-warning"
                  : "text-muted";
            const peakTracking = position.peakTracking;
            const peakDrawdownTone =
              !peakTracking
                ? "text-muted"
                : peakTracking.drawdownPercent >= 20
                  ? "text-danger"
                  : peakTracking.drawdownPercent >= 10
                    ? "text-warning"
                    : "text-success";

            return (
              <article
                key={`${position.symbol}-${position.side}`}
                data-binance-futures-exposure-row
                className={[
                  "grid min-w-0 grid-cols-3 gap-2.5 border-b border-line/60 px-3 py-2.5 last:border-b-0 lg:min-h-[4.25rem] lg:grid-cols-[minmax(9rem,1.15fr)_minmax(5rem,.55fr)_minmax(7rem,.75fr)_minmax(7rem,.8fr)_minmax(8rem,.9fr)_minmax(7rem,.7fr)] lg:items-center lg:gap-3",
                  row.isTopExposure ? "bg-warning-soft/10" : "bg-panel-strong",
                ].join(" ")}
              >
                <div className="col-span-3 flex min-w-0 items-center gap-2 lg:col-span-1">
                  <span className="w-4 shrink-0 text-right font-mono text-[10px] font-bold text-muted">
                    {row.rank}
                  </span>
                  <AssetLogo asset={row.asset} compact />
                  <div className="min-w-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <h4 className="font-mono text-sm font-bold leading-tight text-foreground [overflow-wrap:anywhere]">
                        {row.asset}
                      </h4>
                      <span
                        className={[
                          "rounded border px-1 py-0.5 text-[9px] font-bold leading-none",
                          directionTone,
                        ].join(" ")}
                      >
                        {row.direction}
                      </span>
                      {row.isTopExposure ? (
                        <span className="rounded border border-warning/35 bg-warning-soft px-1 py-0.5 text-[9px] font-bold leading-none text-warning">
                          Top {row.rank}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 font-mono text-[10px] font-semibold text-muted [overflow-wrap:anywhere]">
                      {position.symbol} · {marginTypeText(position.marginType)}{" "}
                      {formatNumber(position.leverage, { maximumFractionDigits: 0 })}x
                    </div>
                  </div>
                </div>

                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold text-muted">
                    <span>占比</span>
                    <span className="font-mono text-foreground">
                      {formatPercent(row.exposurePercent)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-background">
                    <div
                      className={[
                        "h-full rounded-full",
                        position.side === "LONG" ? "bg-success" : "bg-danger",
                      ].join(" ")}
                      style={{ width: `${Math.min(100, row.exposurePercent)}%` }}
                    />
                  </div>
                </div>

                <div className="min-w-0">
                  <div>
                    <div className="text-[11px] font-semibold text-muted">名义金额</div>
                    <div className="mt-1 font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                      {formatUsd(row.absNotional)}
                    </div>
                  </div>
                  <div className="mt-1">
                    <div className="text-[11px] font-semibold text-muted">数量</div>
                    <div className="mt-1 font-mono text-xs font-bold text-muted [overflow-wrap:anywhere]">
                      {formatNumber(Math.abs(position.amount), {
                        maximumFractionDigits: 6,
                      })}
                    </div>
                  </div>
                </div>

                <div className="min-w-0">
                  <div>
                    <div className="text-[11px] font-semibold text-muted">盈亏</div>
                    <div
                      className={[
                        "mt-1 font-mono text-sm font-bold [overflow-wrap:anywhere]",
                        pnlTone(position.unrealizedPnl),
                      ].join(" ")}
                    >
                      {formatSignedUsd(position.unrealizedPnl)}
                    </div>
                  </div>
                  <div className="mt-1">
                    <div className="text-[11px] font-semibold text-muted">收益率</div>
                    <div
                      className={[
                        "mt-1 font-mono text-xs font-bold [overflow-wrap:anywhere]",
                        pnlTone(position.unrealizedPnl),
                      ].join(" ")}
                    >
                      {formatSignedPercent(row.pnlPercent)}
                    </div>
                  </div>
                </div>

                <div className="col-span-2 grid min-w-0 grid-cols-2 gap-2 lg:col-span-1 lg:block">
                  <div>
                    <div className="text-[10px] font-semibold text-muted">开仓价</div>
                    <div className="mt-1 font-mono text-xs font-bold text-foreground [overflow-wrap:anywhere]">
                      {formatUsd(position.entryPrice)}
                    </div>
                  </div>
                  <div className="lg:mt-1">
                    <div className="text-[10px] font-semibold text-muted">标记价</div>
                    <div className="mt-1 font-mono text-xs font-bold text-foreground [overflow-wrap:anywhere]">
                      {formatUsd(position.markPrice)}
                    </div>
                  </div>
                </div>

                <div className="min-w-0 text-left lg:text-right">
                  <div
                    data-position-peak-drawdown
                    title={peakTracking?.error}
                  >
                    <div className="text-[10px] font-semibold text-muted">
                      峰值回撤
                    </div>
                    <div
                      className={`mt-1 font-mono text-xs font-bold ${peakDrawdownTone}`}
                    >
                      {peakTracking
                        ? formatPercent(peakTracking.drawdownPercent)
                        : "计算中"}
                    </div>
                    <div className="mt-1 font-mono text-[10px] font-semibold text-muted [overflow-wrap:anywhere]">
                      {peakTracking
                        ? `${position.side === "SHORT" ? "最低" : "最高"} ${formatUsd(
                            peakTracking.favorablePrice,
                          )}`
                        : "等待历史回填"}
                    </div>
                    {peakTracking ? (
                      <div className="mt-1 text-[9px] font-semibold text-muted">
                        {peakTrackingSourceText(peakTracking.openedAtSource)}
                        {peakTracking.trusted === false ? " · 历史不完整" : peakTracking.status === "cached" ? " · 缓存" : ""}
                        {` · ${formatTime(peakTracking.checkedAt)}`}
                      </div>
                    ) : null}
                  </div>
                  <div className="mt-2 border-t border-line/60 pt-2">
                    <div className="text-[10px] font-semibold text-muted">
                      强平距离
                    </div>
                    <div
                      className={`mt-1 font-mono text-xs font-bold ${liquidationTone}`}
                    >
                      {row.liquidationDistancePercent === null
                        ? "--"
                        : formatPercent(row.liquidationDistancePercent)}
                    </div>
                    <div className="mt-1 font-mono text-[10px] font-semibold text-muted [overflow-wrap:anywhere]">
                      {position.liquidationPrice > 0
                        ? formatUsd(position.liquidationPrice)
                        : "无有效强平价"}
                    </div>
                  </div>
                </div>
                {riskRowOf.get(`${position.symbol}:${position.side}`) ? (
                  <PositionRiskLine
                    row={riskRowOf.get(`${position.symbol}:${position.side}`)!}
                    risk={risk}
                    onSaveTrail={(trailPct) => saveTrail(position.symbol, position.side, trailPct)}
                  />
                ) : null}
              </article>
            );
          })}
        </div>

        <div className="min-w-0 space-y-3">
          <FuturesEquityCurve snapshot={snapshot} history={history} />
          <aside
          data-binance-exposure-compact
          className="min-w-0 rounded-md border border-line/70 bg-panel-strong p-3"
          >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-normal text-muted">
                多空名义敞口
              </div>
              <div
                className={[
                  "mt-1 font-mono text-base font-bold",
                  exposure.bias === "净多头"
                    ? "text-success"
                    : exposure.bias === "净空头"
                      ? "text-danger"
                      : "text-foreground",
                ].join(" ")}
              >
                {exposure.bias}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] font-semibold text-muted">总名义</div>
              <div className="mt-1 font-mono text-xs font-bold text-foreground">
                {formatCompactUsd(exposure.totalNotional).replace("+", "")}
              </div>
            </div>
          </div>
          <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-background">
            <div className="h-full bg-success" style={{ width: `${exposure.longPercent}%` }} />
            <div className="h-full bg-danger" style={{ width: `${exposure.shortPercent}%` }} />
          </div>
          <div className="mt-2 flex items-center justify-between gap-3 font-mono text-[11px] font-bold">
            <span className="text-success">多 {formatPercent(exposure.longPercent)}</span>
            <span className="text-danger">空 {formatPercent(exposure.shortPercent)}</span>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded bg-line/70">
            <div className="bg-background/55 px-2.5 py-2">
              <div className="text-[10px] font-semibold text-muted">多头名义</div>
              <div className="mt-1 font-mono text-xs font-bold text-foreground">
                {formatCompactUsd(exposure.longNotional).replace("+", "")}
              </div>
            </div>
            <div className="bg-background/55 px-2.5 py-2 text-right">
              <div className="text-[10px] font-semibold text-muted">空头名义</div>
              <div className="mt-1 font-mono text-xs font-bold text-foreground">
                {formatCompactUsd(exposure.shortNotional).replace("+", "")}
              </div>
            </div>
          </div>
          {rows[0] ? (
            <div className="mt-3 border-t border-line/70 pt-2.5">
              <div className="text-[10px] font-semibold text-muted">最大单仓</div>
              <div className="mt-1 flex items-baseline justify-between gap-3">
                <span className="font-mono text-sm font-bold text-foreground">
                  {rows[0].asset} {rows[0].direction}
                </span>
                <span className="font-mono text-xs font-bold text-warning">
                  {formatPercent(rows[0].exposurePercent)}
                </span>
              </div>
            </div>
          ) : null}
          </aside>
          <PortfolioRiskCard rows={riskRows} snapshot={snapshot} risk={risk} error={riskError} />
        </div>
      </div>
    </section>
  );
}

function SpotBalanceCards({ balances }: { balances: BinanceSpotBalance[] }) {
  const valuedBalances = [...balances]
    .filter((balance) => (balance.usdtValue ?? 0) > 0)
    .sort(
      (left, right) =>
        (right.usdtValue ?? 0) - (left.usdtValue ?? 0) ||
        left.asset.localeCompare(right.asset),
    );
  const totalUsdtValue = valuedBalances.reduce(
    (total, balance) => total + (balance.usdtValue ?? 0),
    0,
  );

  if (valuedBalances.length === 0) {
    return <EmptyState>暂无估值超过 500 USDT 的现货资产</EmptyState>;
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-foreground">现货资产</h3>
        <span className="rounded border border-line/70 bg-background px-2 py-1 text-[11px] font-semibold text-muted">
          {valuedBalances.length} 个币种 · {formatUsd(totalUsdtValue)}
        </span>
      </div>
      <div
        data-binance-spot-strip
        data-holding-position-grid
        className="grid min-w-0 gap-px overflow-hidden rounded-md border border-line/70 bg-line/70 sm:grid-cols-2 xl:grid-cols-4"
      >
        {valuedBalances.map((balance) => {
          const value = balance.usdtValue ?? 0;
          const share = spotSharePercent(balance, totalUsdtValue);

          return (
            <article
              key={balance.asset}
              className="min-w-0 bg-panel-strong px-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <AssetLogo asset={balance.asset} compact />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                    <h4 className="truncate font-mono text-sm font-bold leading-tight text-foreground">
                      {balance.asset}
                    </h4>
                    <span className="shrink-0 font-mono text-xs font-bold text-foreground">
                      {formatUsd(value)}
                    </span>
                  </div>
                  <div className="mt-1 flex min-w-0 items-center justify-between gap-2 text-[10px] font-semibold text-muted">
                    <span className="truncate font-mono">
                      {formatNumber(balance.total, { maximumFractionDigits: 6 })} ·{" "}
                      {balance.usdtPrice ? formatUsd(balance.usdtPrice) : "--"}
                    </span>
                    <span className="shrink-0 font-mono">{formatPercent(share)}</span>
                  </div>
                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-background">
                    <div
                      className="h-full rounded-full bg-info"
                      style={{ width: `${Math.min(100, share)}%` }}
                    />
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function trackedSideText(side: TrackedHoldingPosition["side"]) {
  return side === "LONG" ? "多头" : "空头";
}

function trackedLeverageText(position: TrackedHoldingPosition) {
  const type =
    position.leverageType === "cross"
      ? "全仓"
      : position.leverageType === "isolated"
        ? "逐仓"
        : position.leverageType;
  if (!position.leverageValue) return type || "n/a";
  return `${type ? `${type} ` : ""}${formatNumber(position.leverageValue, {
    maximumFractionDigits: 0,
  })}x`;
}

function TrackedPositionCards({
  positions,
}: {
  positions: TrackedHoldingPosition[];
}) {
  if (positions.length === 0) {
    return <EmptyState>当前无公开合约持仓</EmptyState>;
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-foreground">公开合约持仓</h3>
        <span className="rounded-md border border-line/70 bg-background px-2 py-1 text-xs font-semibold text-muted">
          {positions.length} 条
        </span>
      </div>
      <div
        data-holding-position-grid
        className="grid min-w-0 gap-3 xl:grid-cols-2"
      >
        {positions.map((position) => {
          const positive = position.unrealizedPnl >= 0;

          return (
            <article
              key={`${position.coin}-${position.side}`}
              className="min-w-0 overflow-hidden rounded-md border border-line/75 bg-panel-strong p-4 shadow-sm"
            >
              <div className="grid min-w-0 gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <AssetLogo asset={position.coin} />
                  <div className="min-w-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h4 className="truncate font-mono text-2xl font-bold leading-tight text-foreground">
                        {position.coin}
                      </h4>
                      <span
                        className={[
                          "rounded-md border px-2 py-0.5 text-xs font-bold",
                          position.side === "LONG"
                            ? "border-success/30 bg-success-soft text-success"
                            : "border-danger/30 bg-danger-soft text-danger",
                        ].join(" ")}
                      >
                        {trackedSideText(position.side)}
                      </span>
                    </div>
                    <div className="mt-1 truncate text-xs font-semibold text-muted">
                      Hyperliquid Perps
                    </div>
                  </div>
                </div>

                <div className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
                  <HoldingMetricCell
                    label="数量"
                    value={formatNumber(Math.abs(position.size), {
                      maximumFractionDigits: 6,
                    })}
                    detail={trackedLeverageText(position)}
                  />
                  <HoldingMetricCell
                    label="开仓价"
                    value={formatUsd(position.entryPrice)}
                    detail="成本"
                  />
                  <HoldingMetricCell
                    label="标记价"
                    value={position.markPrice ? formatUsd(position.markPrice) : "--"}
                    detail="当前"
                  />
                  <HoldingMetricCell
                    label="强平价"
                    value={
                      position.liquidationPrice
                        ? formatUsd(position.liquidationPrice)
                        : "--"
                    }
                    detail="风险线"
                  />
                  <HoldingMetricCell
                    label="盈亏"
                    value={formatSignedUsd(position.unrealizedPnl)}
                    detail={formatSignedPercent(position.roePercent)}
                    tone={pnlTone(position.unrealizedPnl)}
                  />
                  <HoldingMetricCell
                    label="资金费"
                    value={formatSignedUsd(-position.fundingAllTime)}
                    detail="累计"
                    tone={pnlTone(-position.fundingAllTime)}
                  />
                </div>

                <div className="border-t border-line/70 pt-3 text-right">
                  <div className="text-xs font-semibold text-muted">名义金额</div>
                  <div className="mt-1 font-mono text-2xl font-bold text-foreground">
                    {formatUsd(position.notional)}
                  </div>
                  <div
                    className={[
                      "mt-1 text-xs font-bold",
                      positive ? "text-success" : "text-danger",
                    ].join(" ")}
                  >
                    {positive ? "浮盈中" : "浮亏中"}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function TrackedAccountsPanel({
  snapshot,
  error,
  isBusy,
  onRefresh,
}: {
  snapshot: TrackedHoldingSnapshot | null;
  error: string | null;
  isBusy: boolean;
  onRefresh: () => void;
}) {
  const profile = snapshot?.profile ?? {
    id: "alex",
    name: "Alex",
    source: "Hyperdash / Hyperliquid",
    address: "0x87d76b68d81a3cec086e6c34afed49dbf378af8b",
    externalUrl:
      "https://hyperdash.com/explore/track/s7owivu6si4f0qkmzsbkj1mm?previewAddress=0x87d76b68d81a3cec086e6c34afed49dbf378af8b&previewFrom=tracking",
  };
  const pnlPercent =
    snapshot && snapshot.summary.accountValue > 0
      ? (snapshot.summary.unrealizedPnl / snapshot.summary.accountValue) * 100
      : 0;

  return (
    <section className="min-w-0 overflow-hidden rounded-md border border-line/70 bg-panel">
      <div className="flex flex-col gap-3 border-b border-line/70 px-4 py-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="text-xs font-semibold uppercase tracking-normal text-info">
            Tracked Accounts
          </div>
          <h2 className="mt-1 text-2xl font-semibold leading-tight text-foreground">
            跟踪账户
          </h2>
          <p className="mt-1 text-sm font-semibold text-muted">
            监控公开 Hyperliquid 地址持仓，第一版接入 Alex 的 Hyperdash 跟踪页。
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>{profile.name}</span>
            <span className="h-1 w-1 rounded-full bg-line" />
            <span>{profile.source}</span>
            <span className="h-1 w-1 rounded-full bg-line" />
            <span>{shortAddress(profile.address)}</span>
            <span className="h-1 w-1 rounded-full bg-line" />
            <span>更新 {formatTime(snapshot?.updatedAt ?? null)}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={profile.externalUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-9 items-center justify-center rounded-md border border-line/70 bg-panel px-3 text-xs font-semibold text-foreground shadow-sm transition-colors hover:bg-panel-strong"
          >
            打开 Hyperdash
          </a>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isBusy}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-line/70 bg-panel px-3 text-xs font-semibold text-foreground shadow-sm transition-colors hover:bg-panel-strong disabled:cursor-not-allowed disabled:opacity-60"
          >
            <RefreshIcon />
            {isBusy ? "刷新中" : "刷新"}
          </button>
        </div>
      </div>

      <div className="space-y-4 p-4">
        {error ? (
          <div className="rounded-md border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
            {error}
          </div>
        ) : null}

        {isBusy && !snapshot ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            {["tracked-a", "tracked-b", "tracked-c", "tracked-d", "tracked-e"].map(
              (key) => (
                <div
                  key={key}
                  className="h-28 animate-pulse rounded-md border border-line/70 bg-panel"
                />
              ),
            )}
          </div>
        ) : null}

        {snapshot ? (
          <>
            <div
              data-holding-metric-strip
              className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-5"
            >
              <SummaryTile
                hero
                label="账户权益"
                value={formatUsd(snapshot.summary.accountValue)}
                detail={`可提现 ${formatUsd(snapshot.summary.withdrawable)}`}
              />
              <SummaryTile
                label="未实现盈亏"
                value={formatSignedUsd(snapshot.summary.unrealizedPnl)}
                detail="公开合约汇总"
                tone={pnlTone(snapshot.summary.unrealizedPnl)}
              />
              <SummaryTile
                label="浮盈 / 账户权益"
                value={formatSignedPercent(pnlPercent)}
                detail={`${snapshot.summary.positionCount} 条公开持仓`}
                tone={pnlTone(snapshot.summary.unrealizedPnl)}
              />
              <SummaryTile
                label="保证金 / 名义"
                value={formatUsd(snapshot.summary.totalMarginUsed)}
                detail={`名义 ${formatCompactUsd(snapshot.summary.totalNotional).replace("+", "")} · 多 ${formatCompactUsd(snapshot.summary.longNotional).replace("+", "")} / 空 ${formatCompactUsd(snapshot.summary.shortNotional).replace("+", "")}`}
              />
              <SummaryTile
                label="最后更新"
                value={formatTime(snapshot.updatedAt)}
                detail={`现金 ${formatUsd(snapshot.summary.totalRawUsd)}`}
              />
            </div>
            <TrackedPositionCards positions={snapshot.positions} />
            <div className="rounded-md border border-line/70 bg-background/45 px-4 py-3 text-xs font-semibold leading-5 text-muted">
              注：该模块读取公开地址数据，仅用于观察别人持仓变化，不代表可复制交易建议。
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}

export function HoldingPanel() {
  const [activeHoldingView, setActiveHoldingView] =
    useState<HoldingView>("binance");
  const [snapshot, setSnapshot] = useState<BinanceHoldingSnapshot | null>(() =>
    readBrowserCachedSnapshot(),
  );
  const [equityHistory, setEquityHistory] = useState<BinanceFuturesEquityPoint[]>([]);
  const [state, setState] = useState<LoadState>(() =>
    readBrowserCachedSnapshot() ? "ready" : "idle",
  );
  const [error, setError] = useState<string | null>(null);
  const [apiDialogOpen, setApiDialogOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [trackedSnapshot, setTrackedSnapshot] =
    useState<TrackedHoldingSnapshot | null>(null);
  const [trackedState, setTrackedState] = useState<LoadState>("idle");
  const [trackedError, setTrackedError] = useState<string | null>(null);
  const holdingRisk = useHoldingRisk(activeHoldingView === "binance");

  const { reload: reloadRisk } = holdingRisk;

  const load = useCallback(async (signal: AbortSignal, mode: HoldingRefreshMode) => {
    if (mode !== "automatic") {
      setState((current) => (current === "ready" ? "refreshing" : "loading"));
      setError(null);
    }

    try {
      const response = await fetch(
        `/api/holdings/binance${mode === "manual" ? "?refresh=1" : ""}`,
        { cache: "no-store", signal },
      );
      const payload = (await response.json()) as BinanceHoldingResponse;
      if (signal.aborted) return;
      if (!payload.success) {
        throw new Error(payload.error || "持仓数据刷新失败。");
      }
      setSnapshot(payload.snapshot);
      setEquityHistory(payload.equityHistory ?? []);
      writeBrowserCachedSnapshot(payload.snapshot);
      setError(null);
      setState("ready");
      if (mode === "manual") void reloadRisk();
    } catch (loadError) {
      if (signal.aborted) return;
      setError(
        loadError instanceof Error ? loadError.message : "持仓数据刷新失败。",
      );
      setState("error");
    }
  }, [reloadRisk]);
  const refreshBinance = useHoldingRefresh(activeHoldingView === "binance", load);

  const closeApiDialog = useCallback(() => {
    setApiKey("");
    setApiSecret("");
    setSaveError(null);
    setApiDialogOpen(false);
  }, []);

  useEffect(() => {
    if (!apiDialogOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeApiDialog();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [apiDialogOpen, closeApiDialog]);

  const saveApiCredentials = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSaveState("saving");
      setSaveError(null);

      try {
        const response = await fetch("/api/holdings/binance", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ apiKey, apiSecret }),
        });
        let payload: BinanceCredentialResponse | null = null;
        try {
          payload = (await response.json()) as BinanceCredentialResponse;
        } catch {
          payload = null;
        }
        if (!response.ok || !payload?.success) {
          throw new Error((payload && !payload.success ? payload.error : null) || "API 保存失败。");
        }
        clearBrowserCachedSnapshot();
        closeApiDialog();
        await refreshBinance();
      } catch (saveErrorValue) {
        setSaveError(
          saveErrorValue instanceof Error
            ? saveErrorValue.message
            : "API 保存失败。",
        );
      } finally {
        setSaveState("idle");
      }
    },
    [apiKey, apiSecret, closeApiDialog, refreshBinance],
  );

  const loadTracked = useCallback(
    async (signal: AbortSignal, mode: HoldingRefreshMode) => {
      if (mode !== "automatic") {
        setTrackedState((current) => (current === "ready" ? "refreshing" : "loading"));
        setTrackedError(null);
      }

      try {
        const response = await fetch(
          `/api/holdings/tracked?profile=alex${mode === "manual" ? "&refresh=1" : ""}`,
          {
            cache: "no-store",
            signal,
          },
        );
        const payload = (await response.json()) as TrackedHoldingResponse;
        if (signal.aborted) return;
        if (!payload.success) {
          throw new Error(payload.error || "跟踪账户数据刷新失败。");
        }
        setTrackedSnapshot(payload.snapshot);
        setTrackedError(null);
        setTrackedState("ready");
      } catch (loadError) {
        if (signal.aborted) return;
        setTrackedError(
          loadError instanceof Error
            ? loadError.message
            : "跟踪账户数据刷新失败。",
        );
        setTrackedState("error");
      }
    },
    [],
  );

  const refreshTracked = useHoldingRefresh(activeHoldingView === "tracked-accounts", loadTracked);

  const isBusy = state === "loading" || state === "refreshing";
  const isUnconfigured =
    state === "error" &&
    !snapshot &&
    Boolean(error && /请先配置.*API Key|未配置.*API/i.test(error));
  const hasWarnings = Boolean(snapshot?.warnings.length);
  const statusTone = isUnconfigured
    ? "border-line/70 bg-workspace-surface-raised text-muted"
    : state === "error"
      ? "border-danger/30 bg-danger-soft text-danger"
      : hasWarnings
        ? "border-warning/30 bg-warning-soft text-warning"
        : "border-success/30 bg-success-soft text-success";
  const statusLabel = isUnconfigured
    ? "待配置"
    : state === "error"
      ? "异常"
      : isBusy
        ? "同步中"
        : hasWarnings
          ? "部分数据"
          : "已同步";
  const accountModeLabel =
    snapshot?.accountMode === "portfolioMargin"
      ? "统一账户 U本位合约"
      : "U本位合约";

  return (
    <div data-holding-workspace className="min-w-0 space-y-3 sm:space-y-4">
      <div
        data-holding-command-bar
        className="flex min-w-0 items-center gap-2 rounded-lg border border-line/70 bg-panel-strong p-1.5 shadow-[0_16px_40px_-32px_rgba(15,23,42,0.28)] sm:justify-between sm:p-2"
      >
        <div className="hidden min-w-0 sm:block">
          <h2 className="px-2 text-sm font-semibold text-foreground">持仓账户</h2>
        </div>
        <div
          data-holding-view-tabs
          className="grid w-full min-w-0 grid-cols-3 gap-1 rounded-md bg-workspace-canvas p-1 sm:max-w-[30rem]"
          role="tablist"
          aria-label="持仓账户视图"
        >
          {[
            { id: "binance" as const, label: "Binance" },
            { id: "us-stocks" as const, label: "美股证券" },
            { id: "tracked-accounts" as const, label: "跟踪账户" },
          ].map((item) => {
            const selected = activeHoldingView === item.id;
            return (
              <button
                key={item.id}
                id={`holding-tab-${item.id}`}
                type="button"
                onClick={() => setActiveHoldingView(item.id)}
                role="tab"
                aria-selected={selected}
                aria-controls={`holding-panel-${item.id}`}
                className={[
                  "h-9 min-w-0 rounded-lg border px-2 text-xs font-semibold transition-colors",
                  selected
                    ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                    : "border-transparent text-muted hover:bg-panel hover:text-foreground",
                ].join(" ")}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {activeHoldingView === "us-stocks" ? (
        <div
          id="holding-panel-us-stocks"
          className="min-w-0"
          role="tabpanel"
          aria-labelledby="holding-tab-us-stocks"
        >
          <USStockHoldingPanel />
        </div>
      ) : null}

      {activeHoldingView === "tracked-accounts" ? (
        <div
          id="holding-panel-tracked-accounts"
          className="min-w-0"
          role="tabpanel"
          aria-labelledby="holding-tab-tracked-accounts"
        >
          <TrackedAccountsPanel
            snapshot={trackedSnapshot}
            error={trackedError}
            isBusy={trackedState === "loading" || trackedState === "refreshing"}
            onRefresh={() => void refreshTracked()}
          />
        </div>
      ) : null}

      {activeHoldingView === "binance" ? (
        <section
          id="holding-panel-binance"
          className="min-w-0 overflow-hidden rounded-md border border-line/70 bg-panel"
          role="tabpanel"
          aria-labelledby="holding-tab-binance"
        >
      <div className="flex flex-col gap-2.5 border-b border-line/70 px-3 py-3 sm:px-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="hidden text-xs font-semibold uppercase tracking-normal text-info sm:block">
            Binance
          </div>
          <h2 className="text-lg font-semibold leading-tight text-foreground sm:mt-1 sm:text-2xl">
            Binance 持仓状况
          </h2>
          <p className="hidden mt-1 text-sm font-semibold text-muted sm:block">
            实时跟踪 Binance 现货与合约表现，页面可见时每 30 秒刷新一次
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted sm:mt-2 sm:text-xs">
            <span>现货 + {accountModeLabel}</span>
            <span className="h-1 w-1 rounded-full bg-line" />
            <span>更新 {formatTime(snapshot?.updatedAt ?? null)}</span>
            <span
              className={[
                "inline-flex rounded-md border px-2 py-0.5 font-semibold",
                statusTone,
              ].join(" ")}
            >
              {statusLabel}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setSaveError(null);
              setApiDialogOpen(true);
            }}
            className="inline-flex h-8 items-center justify-center gap-2 rounded-md border border-info/30 bg-info-soft px-3 text-xs font-semibold text-info shadow-sm transition-colors hover:border-info/50 hover:bg-info-soft/80 sm:h-9"
          >
            <PlusIcon />
            添加 API
          </button>
          <button
            type="button"
            onClick={() => void refreshBinance()}
            disabled={isBusy}
            className="inline-flex h-8 items-center justify-center gap-2 rounded-md border border-line/70 bg-panel px-3 text-xs font-semibold text-foreground shadow-sm transition-colors hover:bg-panel-strong disabled:cursor-not-allowed disabled:opacity-60 sm:h-9"
          >
            <RefreshIcon />
            {isBusy ? "刷新中" : "刷新"}
          </button>
        </div>
      </div>

      <div className="space-y-3 p-3 sm:space-y-4 sm:p-4">

      {isUnconfigured ? (
        <div className="rounded-lg border border-line/70 bg-workspace-surface px-4 py-5">
          <p className="text-sm font-semibold text-foreground">
            尚未配置 Binance 只读 API Key
          </p>
          <p className="mt-1 text-xs leading-5 text-muted">
            绑定只读密钥后可自动同步现货与 U 本位合约仓位、成本线和风控预警（仅需读取权限，无需交易或提现权限）。
          </p>
          <button
            type="button"
            onClick={() => {
              setSaveError(null);
              setApiDialogOpen(true);
            }}
            className="mt-3 inline-flex h-9 items-center justify-center rounded-md bg-brand px-3.5 text-xs font-semibold text-brand-contrast transition-opacity hover:opacity-90"
          >
            立即配置只读 API
          </button>
        </div>
      ) : error ? (
        <div role="alert" className="rounded-md border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
          {error}
        </div>
      ) : null}

      {snapshot?.warnings.length ? (
        <div className="rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-sm text-warning">
          <div className="font-semibold">部分数据</div>
          <div className="mt-1 space-y-1 text-xs leading-5">
            {snapshot.warnings.map((warning) => (
              <div
                key={`${warning.scope}-${warning.endpoint}-${warning.status ?? "network"}`}
              >
                {warning.message}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {state === "loading" && !snapshot ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          {["a", "b", "c", "d", "e"].map((key) => (
            <div
              key={key}
              className="h-28 animate-pulse rounded-md border border-line/70 bg-panel"
            />
          ))}
        </div>
      ) : null}

      {snapshot ? (
        <div className="space-y-4">
          <BinanceSummaryGrid snapshot={snapshot} />
          <HoldingMonitorPanel />
          <FuturesPositionCards
            positions={snapshot.futuresPositions}
            snapshot={snapshot}
            history={equityHistory}
            risk={holdingRisk.risk}
            riskError={holdingRisk.error}
            onSaveTrail={holdingRisk.saveTrail}
          />
          <SpotBalanceCards balances={snapshot.spotBalances} />
          <div className="rounded-md border border-line/70 bg-background/45 px-4 py-3 text-xs font-semibold leading-5 text-muted">
            注：以上数据仅用于持仓观察；币安接口可能存在延迟，交易和风控以交易所账户为准。
          </div>
        </div>
      ) : null}

      {apiDialogOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="holding-api-dialog-title"
              onKeyDown={(event) => {
                if (event.key === "Escape") closeApiDialog();
              }}
              onClick={(event) => {
                if (event.target === event.currentTarget) closeApiDialog();
              }}
              className="fixed inset-0 z-[90] flex items-center justify-center bg-background/72 p-2 sm:p-4"
            >
              <form
                onSubmit={saveApiCredentials}
                className="flex max-h-[calc(100dvh-16px)] w-full max-w-lg flex-col overflow-hidden rounded-md border border-line/80 bg-panel-strong shadow-2xl"
              >
                <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line/70 px-4 py-2.5">
                  <div>
                    <div className="text-xs font-semibold uppercase tracking-normal text-accent">
                      Binance
                    </div>
                    <h3 id="holding-api-dialog-title" className="text-base font-semibold text-foreground">
                      添加 API
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={closeApiDialog}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line/70 bg-panel text-muted transition-colors hover:bg-panel-strong hover:text-foreground"
                    aria-label="关闭"
                  >
                    <CloseIcon />
                  </button>
                </div>

                <div
                  data-holding-api-dialog-body
                  className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3"
                >
                  <label className="block space-y-1.5 text-xs font-semibold text-muted">
                    <span>API Key（密钥）</span>
                    <input
                      value={apiKey}
                      onChange={(event) => setApiKey(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      className="selectable-text h-10 w-full rounded-md border border-line/80 bg-background px-3 font-mono text-base font-normal text-foreground outline-none transition-colors focus:border-info/60 sm:text-sm"
                      placeholder="输入 Binance API Key"
                    />
                  </label>
                  <label className="block space-y-1.5 text-xs font-semibold text-muted">
                    <span>API Secret（私钥）</span>
                    <input
                      value={apiSecret}
                      onChange={(event) => setApiSecret(event.target.value)}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="selectable-text h-10 w-full rounded-md border border-line/80 bg-background px-3 font-mono text-base font-normal text-foreground outline-none transition-colors focus:border-info/60 sm:text-sm"
                      placeholder="输入 Binance API Secret"
                    />
                  </label>

                  <div className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning">
                    建议只开启读取权限，不开启交易和提现。密钥会保存到本机
                    .signal-hub/binance-api.json。
                  </div>

                  {saveError ? (
                    <div className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                      {saveError}
                    </div>
                  ) : null}
                </div>

                <div
                  data-holding-api-dialog-footer
                  className="flex shrink-0 items-center justify-end gap-2 border-t border-line/70 bg-panel-strong px-4 py-2.5"
                >
                  <button
                    type="button"
                    onClick={closeApiDialog}
                    className="inline-flex h-9 items-center justify-center rounded-md border border-line/70 bg-panel px-3 text-xs font-semibold text-muted transition-colors hover:bg-panel-strong hover:text-foreground"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={saveState === "saving"}
                    className="inline-flex h-9 items-center justify-center rounded-md bg-brand px-3.5 text-xs font-semibold text-brand-contrast shadow-sm transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {saveState === "saving" ? "保存中..." : "保存并刷新"}
                  </button>
                </div>
              </form>
            </div>,
            document.body,
          )
        : null}
      </div>
        </section>
      ) : null}
    </div>
  );
}
