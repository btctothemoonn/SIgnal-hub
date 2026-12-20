"use client";

import {
  Activity,
  BarChart3,
  Clock,
  Eye,
  EyeOff,
  FileText,
  Info,
  ShieldAlert,
  Star,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AreaSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { ProbeCase, ProbeSnapshot, ProbeTag } from "@/lib/altcoin-probe-types";
import type { OnchainSnapshot } from "@/lib/onchain-scan-types";
import {
  AddressExplorerLink,
  OnchainEventAuditDetails,
  OnchainHealthDetails,
  OnchainProfileList,
  TxExplorerLink,
} from "@/components/onchain-scan-panel";
import { ProbeDailyPoster } from "@/components/probe-daily-poster";
import {
  ProbeCaseFlowSummary,
  ProbeExchangeBars,
  ProbeSankeyFlow,
} from "@/components/probe-flow-visuals";
import { SymbolSearchInput } from "@/components/symbol-search-input";
import {
  buildOverviewMetrics,
  CHAIN_LABELS,
  EXPLORER_BASES,
  filterProbeItems,
  filterProfiles,
  formatPathTimeWindow,
  formatPctSigned,
  formatRatio,
  formatShanghaiDateTime,
  formatTokensZh,
  getScanHealthSummary,
  normalizeProbeItems,
  profilesForItem,
  tokenUnitsFromRaw,
  type ProbeCategoryFilter,
  type ProbeMarketSummary,
  type ProbeStatusPill,
  type ProbeStructuredFact,
  type UnifiedProbeItem,
} from "@/lib/probe-board-model";
import { matchesSymbolQuery } from "@/lib/symbol-search";

const STAR_STORAGE_KEY = "signal-hub:probe-stars:v1";
const STAR_EVENT_NAME = "signal-hub:probe-stars-change";
let memoryStarredRaw = "[]";

function readStoredStarsRaw(): string {
  if (typeof window === "undefined") return memoryStarredRaw;
  try {
    return window.localStorage.getItem(STAR_STORAGE_KEY) ?? "[]";
  } catch {
    return memoryStarredRaw;
  }
}

function subscribeStoredStars(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener(STAR_EVENT_NAME, handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener(STAR_EVENT_NAME, handler);
  };
}

function writeStoredStars(ids: ReadonlySet<string>) {
  const serialized = JSON.stringify([...ids]);
  memoryStarredRaw = serialized;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STAR_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota / private mode failures.
    }
    window.dispatchEvent(new Event(STAR_EVENT_NAME));
  }
}

const TAG_STYLE_BY_TAG: Partial<Record<ProbeTag | string, string>> = {
  大额转入: "border border-line bg-workspace-surface-raised text-foreground",
  项目方充值: "border border-danger/25 bg-danger-soft text-danger",
  大户充值: "border border-danger/25 bg-danger-soft text-danger",
  名人买入: "border border-success/25 bg-success-soft text-success",
  提币新地址: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  提币拆分: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  批量分发: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  多签提币: "border border-success/25 bg-success-soft text-success",
  多签收币: "border border-success/25 bg-success-soft text-success",
  量化空军: "border border-warning/25 bg-warning-soft text-warning",
  做市商: "border border-line bg-workspace-surface-raised text-foreground",
  囤币: "border border-success/25 bg-success-soft text-success",
  交易所内部归集: "border border-line bg-workspace-surface-raised text-muted",
};

const TONE_AMOUNT_CLASS: Record<UnifiedProbeItem["tone"], string> = {
  sell: "text-danger",
  buy: "text-success",
  blue: "text-blue-600 dark:text-blue-400",
  neutral: "text-muted",
};

const PILL_TONE_CLASS: Record<ProbeStatusPill["tone"], string> = {
  accent: "border border-accent/30 bg-accent-soft text-accent",
  blue: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  success: "border border-success/25 bg-success-soft text-success",
  danger: "border border-danger/25 bg-danger-soft text-danger",
  warning: "border border-warning/30 bg-warning-soft text-warning",
  muted: "border border-line bg-workspace-surface-raised text-muted",
};

const STAT_TONE_CLASS: Record<ProbeCase["stats"][number]["tone"], string> = {
  up: "text-success",
  down: "text-danger",
  warn: "text-warning",
  info: "text-info",
};

const AMOUNT_TONE_CLASS: Record<ProbeCase["amountTone"], string> = {
  sell: "text-danger",
  buy: "text-success",
  neutral: "text-blue-600 dark:text-blue-400",
};

function pctToneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-success" : "text-danger";
}

function renderInlineBold(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={index} className="font-semibold text-foreground">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part;
  });
}

function FactIcon({ icon }: { icon: ProbeStructuredFact["icon"] }) {
  switch (icon) {
    case "time":
      return <Clock aria-hidden className="size-3.5 shrink-0" />;
    case "bars":
      return <BarChart3 aria-hidden className="size-3.5 shrink-0" />;
    case "shield":
      return <ShieldAlert aria-hidden className="size-3.5 shrink-0" />;
    case "eye":
      return <Eye aria-hidden className="size-3.5 shrink-0" />;
    default:
      return <Info aria-hidden className="size-3.5 shrink-0" />;
  }
}

// ── Retained Phase-1 1h Price Line + Flow Bubble Chart (only mounted for the selected item) ──

function readChartTheme(amountTone: ProbeCase["amountTone"]) {
  const styles = getComputedStyle(document.documentElement);
  const isDark = document.documentElement.classList.contains("dark");
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const line = token("--accent", isDark ? "#c6f432" : "#446d0d");
  const sellColor = isDark ? "#fb923c" : "#ea580c";
  const buyColor = token("--success", isDark ? "#4ade80" : "#15803d");
  const neutralColor = isDark ? "#60a5fa" : "#2563eb";
  const markerColor = amountTone === "sell" ? sellColor : amountTone === "buy" ? buyColor : neutralColor;
  return {
    surface: token("--workspace-surface", isDark ? "#1d2026" : "#ffffff"),
    muted: token("--muted", isDark ? "#8b929e" : "#646a73"),
    line,
    topFill: isDark ? "rgba(198, 244, 50, 0.22)" : "rgba(68, 109, 13, 0.16)",
    bottomFill: isDark ? "rgba(198, 244, 50, 0.01)" : "rgba(68, 109, 13, 0.01)",
    grid: isDark ? "rgba(139, 146, 158, 0.08)" : "rgba(100, 106, 115, 0.1)",
    markerColor,
  };
}

const formatChartTime = (time: Time) =>
  new Date(Number(time) * 1000).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

const formatChartTick = (time: Time) =>
  new Date(Number(time) * 1000)
    .toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .slice(6);

function computeMarkerRadiusScale(amount: number, maxAmount: number): number {
  const ratio = Math.min(1, Math.max(0, Math.abs(amount) / Math.max(1, maxAmount)));
  return Number((0.9 + 1.5 * Math.sqrt(ratio)).toFixed(2));
}

function ProbePriceChart({
  symbol,
  priceSeries,
  markers,
  amountTone,
}: {
  symbol: string;
  priceSeries: ProbeCase["priceSeries"];
  markers: ProbeCase["markers"];
  amountTone: ProbeCase["amountTone"];
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  const normalizedSeries = useMemo(() => {
    const bySec = new Map<number, number>();
    for (const [ms, price] of priceSeries) {
      if (!Number.isFinite(ms) || !Number.isFinite(price)) continue;
      bySec.set(Math.floor(ms / 1000), price);
    }
    return [...bySec.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([sec, value]) => ({ time: sec as UTCTimestamp, value }));
  }, [priceSeries]);

  const sortedMarkers = useMemo(
    () => markers.filter((marker) => Number.isFinite(marker.atMs)).sort((a, b) => a.atMs - b.atMs),
    [markers],
  );

  const hasCrowdedMarkers = useMemo(() => {
    for (let i = 1; i < sortedMarkers.length; i += 1) {
      if (sortedMarkers[i].atMs - sortedMarkers[i - 1].atMs < 6 * 3_600_000) return true;
    }
    return false;
  }, [sortedMarkers]);

  const maxMarkerAmount = useMemo(
    () => Math.max(1, ...sortedMarkers.map((marker) => Math.abs(marker.amount))),
    [sortedMarkers],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !normalizedSeries.length) return;

    const palette = readChartTheme(amountTone);
    const minPrice = Math.min(...normalizedSeries.map((point) => point.value));
    const precision = minPrice < 0.01 ? 6 : minPrice < 1 ? 4 : 2;
    const minMove = Number((10 ** -precision).toFixed(precision));

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: palette.surface },
        textColor: palette.muted,
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: palette.grid },
        horzLines: { color: palette.grid },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: { top: 0.18, bottom: 0.14 },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderVisible: false,
        rightOffset: 2,
        tickMarkFormatter: formatChartTick,
      },
      localization: {
        locale: "zh-CN",
        timeFormatter: formatChartTime,
      },
    });

    const series = chart.addSeries(AreaSeries, {
      lineColor: palette.line,
      topColor: palette.topFill,
      bottomColor: palette.bottomFill,
      lineWidth: 2,
      priceFormat: { type: "price", precision, minMove },
    });
    series.setData(normalizedSeries);

    const snapTime = (atMs: number): UTCTimestamp => {
      const targetSec = Math.floor(atMs / 1000);
      let closest = normalizedSeries[0].time;
      let bestDiff = Math.abs(Number(closest) - targetSec);
      for (const point of normalizedSeries) {
        const diff = Math.abs(Number(point.time) - targetSec);
        if (diff < bestDiff) {
          bestDiff = diff;
          closest = point.time;
        }
      }
      return closest;
    };

    const seriesMarkers: SeriesMarker<Time>[] = sortedMarkers
      .map((marker, index) => ({
        time: snapTime(marker.atMs),
        position: hasCrowdedMarkers && index % 2 === 1 ? ("belowBar" as const) : ("aboveBar" as const),
        shape: "circle" as const,
        color: palette.markerColor,
        size: computeMarkerRadiusScale(marker.amount, maxMarkerAmount),
        text: hasCrowdedMarkers ? `#${index + 1}` : marker.text,
      }))
      .sort((a, b) => Number(a.time) - Number(b.time));

    const markersPlugin = createSeriesMarkers(series, seriesMarkers, { autoScale: true });
    chart.timeScale().fitContent();

    const observer = new MutationObserver(() => {
      const next = readChartTheme(amountTone);
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: next.surface },
          textColor: next.muted,
        },
        grid: {
          vertLines: { color: next.grid },
          horzLines: { color: next.grid },
        },
      });
      series.applyOptions({
        lineColor: next.line,
        topColor: next.topFill,
        bottomColor: next.bottomFill,
      });
      markersPlugin.setMarkers(
        seriesMarkers.map((marker) => ({ ...marker, color: next.markerColor })),
      );
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [normalizedSeries, sortedMarkers, hasCrowdedMarkers, maxMarkerAmount, amountTone]);

  const dotBg =
    amountTone === "sell"
      ? "bg-orange-500 dark:bg-orange-400"
      : amountTone === "buy"
        ? "bg-success"
        : "bg-blue-500 dark:bg-blue-400";

  return (
    <div
      className="flex min-w-0 flex-col rounded-xl border border-line bg-workspace-surface p-3"
      data-probe-chart={symbol}
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-bold text-foreground">价格走势与资金气泡</h4>
        <span className="text-[11px] text-muted">1h 收盘 · 气泡大小按数量 · UTC+8</span>
      </div>
      {normalizedSeries.length ? (
        <div
          ref={containerRef}
          className="h-[205px] w-full min-w-0"
          role="img"
          aria-label={`${symbol} 小时价格线与链上异动标记`}
        />
      ) : (
        <p className="flex h-[130px] items-center justify-center text-xs text-muted">暂无价格序列</p>
      )}
      {sortedMarkers.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5 border-t border-line pt-2" data-probe-chart-markers>
          {sortedMarkers.map((marker, index) => {
            const dotPx = Math.round(
              7 + 7 * Math.sqrt(Math.min(1, Math.max(0, Math.abs(marker.amount) / maxMarkerAmount))),
            );
            return (
              <li
                key={`${marker.atMs}-${index}`}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[11px] text-muted"
              >
                <span
                  aria-hidden
                  className={`shrink-0 rounded-full ${dotBg}`}
                  style={{ width: `${dotPx}px`, height: `${dotPx}px` }}
                />
                {hasCrowdedMarkers ? (
                  <span className="font-mono text-[10.5px] font-bold text-foreground">#{index + 1}</span>
                ) : null}
                <span className="font-mono tabular-nums">{formatShanghaiDateTime(marker.atMs)}</span>
                <span className="truncate font-medium text-foreground">{marker.text}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

// ── Unified Master List Card ──

function UnifiedListCard({
  item,
  selected,
  starred,
  onSelect,
  onToggleStar,
}: {
  item: UnifiedProbeItem;
  selected: boolean;
  starred: boolean;
  onSelect: () => void;
  onToggleStar: () => void;
}) {
  const tagClass =
    TAG_STYLE_BY_TAG[item.tag] ?? "border border-line bg-workspace-surface-raised text-foreground";

  return (
    <li
      data-unified-item={item.id}
      data-probe-case={item.probeCase ? item.id : undefined}
      data-onchain-event={item.onchainEvent ? item.onchainEvent.kind : undefined}
      data-noise-item={item.isNoise ? "true" : undefined}
      className={`relative min-w-0 overflow-hidden rounded-2xl border transition-colors ${
        selected
          ? "border-accent/70 bg-accent-soft/20 shadow-xs dark:bg-gradient-to-br dark:from-[#1c2818] dark:to-workspace-surface"
          : item.isNoise
            ? "border-line/80 bg-workspace-surface/75 hover:border-foreground/25"
            : "border-line bg-workspace-surface hover:border-accent/40"
      }`}
    >
      <button
        type="button"
        aria-expanded={selected}
        onClick={onSelect}
        className="block w-full cursor-pointer px-3.5 py-3.5 pr-11 text-left sm:px-4"
      >
        {/* Top row: symbol, chain, 24h change, tag */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-lg font-extrabold tracking-tight text-foreground">{item.symbol}</span>
          <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
            {CHAIN_LABELS[item.chain]}
          </span>
          {item.change24hPct !== null ? (
            <span
              className={`font-mono text-sm font-bold tabular-nums ${pctToneClass(item.change24hPct)}`}
            >
              {formatPctSigned(item.change24hPct)}
            </span>
          ) : null}
          <span
            data-probe-tag={item.tag}
            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold leading-tight ${tagClass}`}
          >
            {item.tag}
          </span>
        </div>

        {/* Title + prominent amount */}
        <div className="mt-2 flex items-baseline justify-between gap-3">
          <span className="min-w-0 break-words text-sm font-bold leading-snug text-foreground">
            {item.title}
          </span>
          <div className="shrink-0 text-right font-mono tabular-nums">
            <div className={`text-sm font-extrabold sm:text-[15px] ${TONE_AMOUNT_CLASS[item.tone]}`}>
              {item.amountDisplay}
            </div>
            <div className="text-[11px] text-muted">{item.amountSubDisplay}</div>
          </div>
        </div>

        {/* Compact path line */}
        <p className="mt-1 truncate text-xs text-muted">{item.pathSummary}</p>

        {/* Surfaced tracking / rigor pills */}
        {item.statusPills.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {item.statusPills.slice(0, 3).map((pill) => (
              <span
                key={pill.label}
                className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold leading-tight ${PILL_TONE_CLASS[pill.tone]}`}
              >
                {pill.label}
              </span>
            ))}
          </div>
        ) : null}

        {/* Persistent watch point */}
        <div className="mt-2.5 flex items-start gap-1.5 border-t border-line/70 pt-2 text-[11.5px] leading-snug text-muted">
          <Eye aria-hidden className={`mt-0.5 size-3.5 shrink-0 ${TONE_AMOUNT_CLASS[item.tone]}`} />
          <span className="line-clamp-2 min-w-0 break-words">{item.watchPoint}</span>
        </div>
      </button>

      {/* Local-only star toggle */}
      <button
        type="button"
        aria-pressed={starred}
        aria-label={starred ? `取消关注 ${item.symbol}` : `关注 ${item.symbol}`}
        title="本地看板收藏筛选（不触发推送提醒）"
        onClick={(event) => {
          event?.stopPropagation();
          onToggleStar();
        }}
        data-probe-star={item.id}
        className={`absolute right-2 top-2.5 inline-flex size-8 items-center justify-center rounded-lg transition-colors ${
          starred
            ? "text-accent"
            : "text-muted hover:bg-workspace-surface-raised hover:text-accent"
        }`}
      >
        <Star aria-hidden className="size-4" fill={starred ? "currentColor" : "none"} />
      </button>
    </li>
  );
}

// ── Unified Detail Panel ──

function UnifiedDetailPanel({
  item,
  starred,
  allProfiles,
  onToggleStar,
  onClose,
}: {
  item: UnifiedProbeItem;
  starred: boolean;
  allProfiles: readonly NonNullable<OnchainSnapshot>["profiles"][number][];
  onToggleStar: () => void;
  onClose: () => void;
}) {
  const probeCase = item.probeCase;
  const onchainEvent = item.onchainEvent;
  const linkedProfiles = useMemo(
    () => profilesForItem(allProfiles, item.symbol, item.chain),
    [allProfiles, item.symbol, item.chain],
  );
  const tagClass =
    TAG_STYLE_BY_TAG[item.tag] ?? "border border-line bg-workspace-surface-raised text-foreground";

  return (
    <article
      data-probe-detail={item.id}
      className="min-w-0 rounded-2xl border border-line bg-workspace-surface p-4 sm:p-5 min-[1090px]:sticky min-[1090px]:top-4"
    >
      {/* Detail header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className="text-2xl font-extrabold tracking-tight text-foreground">
            {item.symbol}
          </span>
          <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold text-muted">
            {CHAIN_LABELS[item.chain]}
          </span>
          {item.change24hPct !== null ? (
            <span
              className={`font-mono text-base font-bold tabular-nums ${pctToneClass(item.change24hPct)}`}
            >
              {formatPctSigned(item.change24hPct)}
            </span>
          ) : null}
          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold leading-tight ${tagClass}`}
          >
            {item.tag}
          </span>
          <span className="rounded-full border border-line px-2 py-0.5 text-[10.5px] font-medium text-muted">
            {item.sourceKind === "onchain" ? "独立链上扫描" : "山寨尽调"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={starred}
            aria-label={starred ? `取消关注 ${item.symbol}` : `关注 ${item.symbol}`}
            onClick={onToggleStar}
            className={`inline-flex size-8 items-center justify-center rounded-lg transition-colors ${
              starred
                ? "text-accent"
                : "text-muted hover:bg-workspace-surface-raised hover:text-accent"
            }`}
          >
            <Star aria-hidden className="size-4" fill={starred ? "currentColor" : "none"} />
          </button>
          <button
            type="button"
            aria-label="关闭详情"
            data-probe-close-detail
            onClick={onClose}
            className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-workspace-surface-raised hover:text-foreground"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
      </div>

      {/* Heading & subtitle */}
      <h3 className="mt-2.5 break-words text-lg font-extrabold leading-snug text-foreground">
        {item.heading}
      </h3>
      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted">
        <span>{item.subtitle}</span>
        <span>·</span>
        <span className="font-mono text-[11px] tabular-nums">
          更新 {formatShanghaiDateTime(item.updatedAtMs)} UTC+8
        </span>
      </div>

      {/* Surfaced status pills */}
      {item.statusPills.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {item.statusPills.map((pill) => (
            <span
              key={pill.label}
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${PILL_TONE_CLASS[pill.tone]}`}
            >
              {pill.label}
            </span>
          ))}
        </div>
      ) : null}

      {/* Layer-1 Primary Visual */}
      <div className="mt-4 grid gap-3.5">
        {item.sankey ? <ProbeSankeyFlow data={item.sankey} /> : null}

        {item.exchangeBars.length > 0 || (onchainEvent && onchainEvent.kind === "multisig") ? (
          <ProbeExchangeBars
            symbol={item.symbol}
            chain={item.chain}
            slices={item.exchangeBars}
            totalTokens={item.amountTokens}
            inferredSigner={onchainEvent?.facts.signerSource !== "event_block"}
            sourceConfidence={item.sourceConfidence}
          />
        ) : null}

        {probeCase ? (
          <>
            <ProbeCaseFlowSummary item={probeCase} />

            {probeCase.stats.length > 0 ? (
              <div className="grid min-w-0 grid-cols-2 gap-2.5 sm:grid-cols-4" data-probe-stats>
                {probeCase.stats.slice(0, 4).map((stat, index) => (
                  <div
                    key={`${stat.label}-${index}`}
                    className="min-w-0 rounded-xl border border-line bg-workspace-surface-raised/45 px-3 py-2.5"
                  >
                    <div className="truncate text-[11px] font-semibold text-muted">{stat.label}</div>
                    <div
                      className={`mt-0.5 truncate font-mono text-base font-extrabold tabular-nums ${STAT_TONE_CLASS[stat.tone]}`}
                    >
                      {stat.value}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-muted">{stat.sub}</div>
                  </div>
                ))}
              </div>
            ) : null}

            <ProbePriceChart
              symbol={probeCase.symbol}
              priceSeries={probeCase.priceSeries}
              markers={probeCase.markers}
              amountTone={probeCase.amountTone}
            />
          </>
        ) : null}
      </div>

      {/* Layer-2 Structured Facts (explicitly separates facts vs inferences) */}
      <div className="mt-4 divide-y divide-line border-t border-line">
        {item.structuredFacts.map((fact) => (
          <div
            key={`${fact.label}-${fact.text.slice(0, 12)}`}
            className="grid grid-cols-1 gap-1 py-2.5 text-[13px] leading-relaxed sm:grid-cols-[6.75rem_minmax(0,1fr)] sm:items-baseline sm:gap-3"
          >
            <b
              className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                fact.emphasize
                  ? "text-accent"
                  : fact.warn
                    ? "text-warning"
                    : "text-muted"
              }`}
            >
              <FactIcon icon={fact.icon} />
              {fact.label}
            </b>
            <span className={`min-w-0 break-words ${fact.warn ? "text-warning" : "text-foreground/95"}`}>
              {fact.text}
            </span>
          </div>
        ))}
      </div>

      {/* Phase-1 Deep Sections: Money path table, Why/Next, Verdict */}
      {probeCase ? (
        <div className="mt-4 grid gap-3.5 border-t border-line pt-4">
          <div className="min-w-0 rounded-xl border border-line bg-workspace-surface-raised/35 p-3" data-probe-path>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="text-xs font-bold text-foreground">资金路径</h4>
              <span className="text-[11px] text-muted">路径时间 UTC+8 · 数量按可追溯资金计算</span>
            </div>
            {probeCase.path.length > 0 ? (
              <div className="min-w-0">
                <div
                  aria-hidden
                  className="hidden border-b border-line pb-1.5 text-[11px] font-semibold text-muted sm:grid sm:grid-cols-[8.5rem_minmax(0,1fr)_auto] sm:gap-x-3"
                >
                  <span>时间</span>
                  <span>路径</span>
                  <span className="text-right">归因数量</span>
                </div>
                <ol className="divide-y divide-line">
                  {probeCase.path.map((row, index) => (
                    <li
                      key={`${row.fromMs}-${index}`}
                      data-path-highlight={row.highlight ? "true" : undefined}
                      className={`grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1 px-2 py-2 text-xs sm:grid-cols-[8.5rem_minmax(0,1fr)_auto] sm:gap-x-3 ${
                        row.highlight
                          ? "rounded-md bg-workspace-surface font-semibold text-foreground"
                          : "text-foreground/90"
                      }`}
                    >
                      <span className="col-start-1 row-start-1 font-mono text-[11px] tabular-nums text-muted">
                        {formatPathTimeWindow(row.fromMs, row.toMs)}
                      </span>
                      <span className="col-span-2 row-start-2 min-w-0 break-words leading-snug sm:col-span-1 sm:col-start-2 sm:row-start-1">
                        <span>{row.from}</span>
                        <span className="mx-1 text-muted" aria-hidden>
                          →
                        </span>
                        <span className={row.highlight ? "font-bold text-foreground" : ""}>
                          {row.to}
                        </span>
                      </span>
                      <span
                        className={`col-start-2 row-start-1 text-right font-mono text-[11.5px] tabular-nums whitespace-nowrap sm:col-start-3 sm:row-start-1 ${
                          row.highlight ? AMOUNT_TONE_CLASS[probeCase.amountTone] : "text-foreground"
                        }`}
                      >
                        {row.amountText}
                      </span>
                      {row.transfers?.length ? (
                        <details className="col-span-full min-w-0 text-[11px] font-normal text-muted">
                          <summary className="cursor-pointer hover:text-foreground">
                            查看链上记录（{row.transfers.length} 笔）
                          </summary>
                          <ul className="mt-1 space-y-1 break-all">
                            {row.transfers.map((t) => (
                              <li key={`${t.tx}:${t.logIndex}`}>
                                <time dateTime={new Date(t.atMs).toISOString()}>
                                  {new Date(t.atMs).toISOString().replace("T", " ").slice(0, 19)} UTC
                                </time>
                                {" · "}
                                {tokenUnitsFromRaw(t.rawAmount, t.decimals)} {probeCase.symbol}
                                {t.creditedAmount < t.amount && (
                                  <>
                                    {" · 其中按路径归因约 "}
                                    {t.creditedAmount.toLocaleString("zh-CN", {
                                      maximumSignificantDigits: 12,
                                    })}
                                    {" 枚"}
                                  </>
                                )}
                                {" · 区块 "}
                                {t.blockNumber}
                                {" · "}
                                <a
                                  href={`${EXPLORER_BASES[t.chain ?? probeCase.chain]}/tx/${t.tx}#eventlog`}
                                  className="underline hover:text-accent"
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {t.tx}
                                </a>
                                {" · 交易序号 "}
                                {t.transactionIndex}
                                {" · 日志 "}
                                {t.logIndex}
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </div>
            ) : (
              <p className="py-5 text-center text-xs text-muted">暂无资金路径记录</p>
            )}
          </div>

          <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
            <div className="min-w-0 rounded-xl border border-line bg-workspace-surface-raised/35 p-3" data-probe-why>
              <h4 className="mb-1.5 text-xs font-bold text-foreground">为什么</h4>
              {probeCase.why.length > 0 ? (
                <ul className="grid gap-1.5 text-xs leading-relaxed text-muted">
                  {probeCase.why.map((line, index) => (
                    <li key={index} className="flex items-start gap-2 break-words">
                      <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-accent" />
                      <span className="min-w-0">{renderInlineBold(line)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted">—</p>
              )}
            </div>

            <div className="min-w-0 rounded-xl border border-line bg-workspace-surface-raised/35 p-3" data-probe-next>
              <h4 className="mb-1.5 text-xs font-bold text-foreground">接下来看</h4>
              {probeCase.next.length > 0 ? (
                <ul className="grid gap-1.5 text-xs leading-relaxed text-muted">
                  {probeCase.next.map((line, index) => (
                    <li key={index} className="flex items-start gap-2 break-words">
                      <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" />
                      <span className="min-w-0">{renderInlineBold(line)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted">—</p>
              )}
            </div>
          </div>

          {probeCase.verdict.trim() ? (
            <p className="rounded-xl border border-line bg-workspace-surface-raised/45 px-3 py-2.5 text-xs leading-relaxed text-foreground">
              <span className="mr-2 font-bold text-muted">一句话判断</span>
              {probeCase.verdict}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Layer-3 Progressive Evidence & Linked 90d Address Archive Drawer */}
      <details
        data-probe-evidence-drawer
        className="mt-4 rounded-xl border border-line bg-workspace-surface-raised/35 px-3.5 py-2.5"
      >
        <summary className="cursor-pointer text-xs font-semibold text-foreground">
          链上核验明细与关联 90 天地址档案
          <span className="ml-2 font-normal text-muted">
            {onchainEvent
              ? `交易 ${item.txHashes.length} 笔 · 关联档案 ${linkedProfiles.length} 个`
              : `内部归集 ${probeCase?.internalSweeps?.length ?? 0} 笔 · 关联档案 ${linkedProfiles.length} 个`}
          </span>
        </summary>
        <div className="mt-3 grid gap-3.5 border-t border-line pt-3">
          {onchainEvent ? (
            <OnchainEventAuditDetails event={onchainEvent} profiles={allProfiles} />
          ) : null}

          {probeCase?.internalSweeps?.length ? (
            <div className="grid gap-1.5">
              <div className="text-[11px] font-semibold text-muted">
                交易所内部归集记录（不计入外部流入，共 {probeCase.internalSweeps.length} 笔）
              </div>
              <ul className="grid gap-1.5">
                {probeCase.internalSweeps.map((sweep) => (
                  <li
                    key={`${sweep.transfer.tx}:${sweep.transfer.logIndex}`}
                    className="rounded-lg border border-line bg-workspace-surface px-2.5 py-2 text-[11.5px] text-muted"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                      <span className="font-semibold">
                        {sweep.exchange}：{sweep.from.label} → {sweep.to.label}
                      </span>
                      <span className="font-mono font-bold">{formatTokensZh(sweep.amount)}</span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                      <span
                        className={
                          sweep.from.status === "跨链推断" ? "font-semibold text-warning" : ""
                        }
                      >
                        标签状态：{sweep.from.status}
                      </span>
                      <span>· 来源：{sweep.from.source}</span>
                      <span>
                        · 交易 <TxExplorerLink chain={probeCase.chain} tx={sweep.transfer.tx} eventLog />
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {probeCase?.pending ? (
            <div
              data-probe-pending
              className="rounded-lg border border-warning/25 bg-warning-soft px-3 py-2 text-[11.5px] text-warning"
            >
              待核实 {probeCase.pending.amount.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 枚（
              {probeCase.pending.reasons.join("、")}），不计入外部流入。
            </div>
          ) : null}

          {probeCase?.coverage?.length ? (
            <p data-probe-coverage className="text-[11.5px] text-muted">
              本案覆盖提示：{probeCase.coverage.join(" · ")}
            </p>
          ) : null}

          {linkedProfiles.length > 0 ? (
            <div className="grid gap-1.5 border-t border-line pt-2.5">
              <div className="text-[11px] font-semibold text-muted">
                同币关联 90 天重点地址档案（{linkedProfiles.length} 个）
              </div>
              <OnchainProfileList rows={linkedProfiles} compact />
            </div>
          ) : null}
        </div>
      </details>

      {/* Detail footer: sources + contract + AI badge */}
      <footer className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-[11px] text-muted">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          {probeCase?.sources.length ? (
            <span data-probe-sources className="break-words">
              来源：{probeCase.sources.join(" · ")}
            </span>
          ) : (
            <span>来源：独立 EVM 链上扫描（保存 90 天档案）</span>
          )}
          <span className="font-mono text-[10.5px]">
            合约{" "}
            <AddressExplorerLink
              chain={item.chain}
              address={item.contract}
              label={CHAIN_LABELS[item.chain]}
            />
          </span>
        </div>
        {probeCase?.verdictSource === "minimax" || probeCase?.verdictSource === "gemini" ? (
          <span
            data-ai-verdict="true"
            className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[10.5px] font-semibold text-accent"
          >
            AI 判断
          </span>
        ) : null}
      </footer>
    </article>
  );
}

// ── Main Unified Board ──

export function AltcoinProbePanel({
  snapshot,
  onchainSnapshot = null,
  marketSummary = null,
}: {
  snapshot: ProbeSnapshot;
  onchainSnapshot?: OnchainSnapshot | null;
  marketSummary?: ProbeMarketSummary | null;
}) {
  const allItems = useMemo(
    () => normalizeProbeItems(snapshot, onchainSnapshot),
    [snapshot, onchainSnapshot],
  );
  const allProfiles = useMemo(
    () => onchainSnapshot?.profiles ?? [],
    [onchainSnapshot],
  );

  const [selectedId, setSelectedId] = useState<string | null>(() => allItems[0]?.id ?? null);
  const [detailClosed, setDetailClosed] = useState(false);
  const [starVersion, setStarVersion] = useState(0);
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [category, setCategory] = useState<ProbeCategoryFilter>("all");
  const [hideNoise, setHideNoise] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showDailyPoster, setShowDailyPoster] = useState(false);
  const [showOpsDrawer, setShowOpsDrawer] = useState(false);

  const storedStarsRaw = useSyncExternalStore(subscribeStoredStars, readStoredStarsRaw, () => "[]");
  const starredIds = useMemo(() => {
    void starVersion;
    const raw = typeof window === "undefined" ? memoryStarredRaw : storedStarsRaw;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((v): v is string => typeof v === "string"));
      }
    } catch {
      // Ignore malformed stored JSON.
    }
    return new Set<string>();
  }, [storedStarsRaw, starVersion]);

  const toggleStar = (id: string) => {
    const next = new Set(starredIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    writeStoredStars(next);
    setStarVersion((v) => v + 1);
  };

  // Escape closes Daily Poster or Detail Panel.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (showDailyPoster) {
        setShowDailyPoster(false);
      } else if (!detailClosed && selectedId !== null) {
        setDetailClosed(true);
        setSelectedId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showDailyPoster, detailClosed, selectedId]);

  const filteredItems = useMemo(
    () =>
      filterProbeItems(allItems, {
        query: searchQuery,
        onlyStarred,
        starredIds,
        category,
        hideNoise,
      }),
    [allItems, searchQuery, onlyStarred, starredIds, category, hideNoise],
  );

  // Active selected item: preserves user selection if visible, else auto-picks first item unless closed.
  const activeItem = useMemo(() => {
    if (detailClosed || filteredItems.length === 0) return null;
    if (selectedId) {
      const found = filteredItems.find((item) => item.id === selectedId);
      if (found) return found;
    }
    return filteredItems[0] ?? null;
  }, [detailClosed, filteredItems, selectedId]);

  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;

  const filteredProbeCases = useMemo(
    () =>
      hasSearch
        ? snapshot.cases.filter((item) =>
            matchesSymbolQuery(searchQuery, [item.symbol, item.contract, CHAIN_LABELS[item.chain]]),
          )
        : snapshot.cases,
    [snapshot.cases, hasSearch, searchQuery],
  );

  const filteredCalendar = useMemo(
    () =>
      hasSearch
        ? snapshot.calendar.filter((entry) => matchesSymbolQuery(searchQuery, [entry.text]))
        : snapshot.calendar,
    [snapshot.calendar, hasSearch, searchQuery],
  );

  const filteredProfiles = useMemo(
    () => filterProfiles(allProfiles, searchQuery).slice(0, 30),
    [allProfiles, searchQuery],
  );

  const metrics = useMemo(
    () => buildOverviewMetrics(snapshot, onchainSnapshot, allItems, marketSummary),
    [snapshot, onchainSnapshot, allItems, marketSummary],
  );

  const health = useMemo(
    () => getScanHealthSummary(onchainSnapshot, snapshot),
    [onchainSnapshot, snapshot],
  );

  const latestUpdateMs = Math.max(
    snapshot.generatedAtMs,
    onchainSnapshot?.receivedAtMs ?? 0,
  );
  const dayVerdict = snapshot.dayVerdict?.trim() || null;
  const noiseCount = allItems.filter((item) => item.isNoise).length;
  const starredVisibleCount = allItems.filter((item) => starredIds.has(item.id)).length;
  const categoryCounts = useMemo(() => {
    const counts = { dispersal: 0, multisig: 0, inflow: 0, outflow: 0 };
    for (const item of allItems) {
      if (item.category in counts) {
        counts[item.category as keyof typeof counts] += 1;
      }
    }
    return counts;
  }, [allItems]);

  const firstNoiseIndex = useMemo(
    () => filteredItems.findIndex((item) => item.isNoise),
    [filteredItems],
  );

  const handleSelectItem = (id: string) => {
    if (activeItem?.id === id) {
      setDetailClosed(true);
      setSelectedId(null);
    } else {
      setDetailClosed(false);
      setSelectedId(id);
    }
  };

  if (showDailyPoster) {
    return (
      <section aria-label="山寨异动日报长图" data-altcoin-probe className="mt-2 grid min-w-0 gap-3">
        <ProbeDailyPoster
          generatedAtMs={latestUpdateMs}
          metrics={metrics}
          items={allItems}
          dayVerdict={dayVerdict}
          onClose={() => setShowDailyPoster(false)}
        />
      </section>
    );
  }

  return (
    <section
      aria-label="山寨尽调"
      data-altcoin-probe
      className="mt-2 grid min-w-0 gap-4 pb-20 md:pb-6"
    >
      {/* Top Bar: Title + Health Pill + Daily Poster CTA */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <span aria-hidden className="size-2.5 shrink-0 self-center rounded-full bg-brand" />
          <h2 className="text-lg font-extrabold tracking-tight text-foreground">山寨异动</h2>
          <span className="text-xs font-semibold text-muted">
            {hasSearch || onlyStarred || category !== "all" || hideNoise
              ? `${filteredItems.length} / ${allItems.length} 条异动`
              : `${allItems.length} 条异动`}
          </span>
          <time
            dateTime={new Date(latestUpdateMs).toISOString()}
            className="font-mono text-[11.5px] tabular-nums text-muted"
          >
            更新 {formatShanghaiDateTime(latestUpdateMs)} UTC+8
          </time>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-expanded={showOpsDrawer}
            data-probe-ops-toggle
            onClick={() => setShowOpsDrawer((open) => !open)}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3 text-xs font-semibold text-foreground transition-colors hover:border-foreground/30"
          >
            <span
              aria-hidden
              className={`size-2 rounded-full ${
                health.level === "normal"
                  ? "bg-success"
                  : health.level === "warn"
                    ? "bg-warning"
                    : "bg-muted"
              }`}
            />
            <span>{health.label}</span>
          </button>

          <button
            type="button"
            data-probe-daily-btn
            onClick={() => setShowDailyPoster(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-brand px-3.5 text-xs font-bold text-brand-contrast transition-opacity hover:opacity-90"
          >
            <FileText aria-hidden className="size-3.5" />
            <span>日报长图</span>
          </button>
        </div>
      </header>

      {/* Compact inline error / stale notices (never bury real failures) */}
      {snapshot.errors.length > 0 ? (
        <p
          data-probe-errors
          className="rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2 text-xs text-warning"
        >
          部分尽调数据源异常：{snapshot.errors.join("；")}
        </p>
      ) : null}

      {onchainSnapshot?.stale ? (
        <p
          data-onchain-stale
          className="rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2 text-xs text-warning"
        >
          独立扫描计算节点超过 2 小时没有推送，以下为最后一次结果。
        </p>
      ) : null}

      {/* Collapsible Operational Health & Coverage Drawer */}
      {showOpsDrawer ? (
        <div
          data-probe-ops-drawer
          className="grid gap-3 rounded-2xl border border-line bg-workspace-surface p-3.5 sm:p-4"
        >
          {onchainSnapshot ? (
            <OnchainHealthDetails snapshot={onchainSnapshot} />
          ) : (
            <div className="flex items-center gap-2 text-xs text-muted">
              <Activity aria-hidden className="size-4" />
              <span>当前仅载入一期山寨尽调快照，尚未收到独立 EVM 扫描推送。</span>
            </div>
          )}
          {snapshot.coverage?.length ? (
            <p data-probe-coverage className="border-t border-line pt-2 text-[11.5px] text-muted">
              一期未覆盖范围：{snapshot.coverage.join("；")}
            </p>
          ) : null}
        </div>
      ) : snapshot.coverage?.length ? (
        <p data-probe-coverage className="text-[11.5px] text-muted">
          未覆盖：{snapshot.coverage.join("；")}
        </p>
      ) : null}

      {/* Top 4-Tile Overview Strip (2x2 on mobile, 4-col on desktop) */}
      <section
        aria-label="异动概览"
        data-probe-overview-strip
        className="grid grid-cols-2 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-workspace-surface lg:grid-cols-4 lg:divide-x lg:divide-y-0"
      >
        {metrics.map((tile, index) => (
          <div
            key={tile.id}
            className={`min-w-0 px-3.5 py-3 sm:px-4 sm:py-3.5 ${
              index % 2 === 1 ? "border-l border-line lg:border-l-0" : ""
            }`}
          >
            <div className="truncate text-[11.5px] font-medium text-muted">{tile.label}</div>
            <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
              <span
                className={`font-mono text-xl font-extrabold tracking-tight tabular-nums sm:text-2xl ${
                  tile.tone === "danger"
                    ? "text-danger"
                    : tile.tone === "success"
                      ? "text-success"
                      : tile.tone === "blue"
                        ? "text-blue-600 dark:text-blue-400"
                        : tile.tone === "warning"
                          ? "text-warning"
                          : "text-foreground"
                }`}
              >
                {tile.value}
              </span>
              {tile.badge ? (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold ${
                    tile.badgeTone === "success"
                      ? "bg-success-soft text-success"
                      : tile.badgeTone === "danger"
                        ? "bg-danger-soft text-danger"
                        : tile.badgeTone === "warning"
                          ? "bg-warning-soft text-warning"
                          : "bg-workspace-surface-raised text-muted"
                  }`}
                >
                  {tile.badge}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted">{tile.sub}</p>
          </div>
        ))}
      </section>

      {/* Optional Day Verdict */}
      {dayVerdict ? (
        <div
          data-day-verdict
          className="min-w-0 rounded-2xl border border-line border-l-4 border-l-orange-500 bg-workspace-surface px-4 py-3 dark:border-l-orange-400"
        >
          <div className="text-xs font-bold text-orange-600 dark:text-orange-400">今日判断</div>
          <p className="mt-1 break-words text-sm leading-relaxed text-foreground">{dayVerdict}</p>
        </div>
      ) : null}

      {/* Unified Toolbar: Tabs + Category Filters + Noise Toggle + Search */}
      <div className="grid gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line pb-2">
          <div className="flex flex-wrap items-center gap-5" role="tablist" aria-label="异动视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={!onlyStarred}
              data-probe-tab-all
              onClick={() => {
                setOnlyStarred(false);
                setDetailClosed(false);
              }}
              className={`relative inline-flex items-center gap-1.5 pb-1.5 text-sm font-bold transition-colors ${
                !onlyStarred ? "text-accent" : "text-muted hover:text-foreground"
              }`}
            >
              <span>全部异动</span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                  !onlyStarred ? "bg-accent-soft text-accent" : "bg-workspace-surface-raised text-muted"
                }`}
              >
                {allItems.length}
              </span>
              {!onlyStarred ? (
                <span aria-hidden className="absolute inset-x-0 -bottom-[9px] h-0.5 rounded-full bg-accent" />
              ) : null}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={onlyStarred}
              data-probe-tab-starred
              onClick={() => {
                setOnlyStarred(true);
                setDetailClosed(false);
              }}
              className={`relative inline-flex items-center gap-1.5 pb-1.5 text-sm font-bold transition-colors ${
                onlyStarred ? "text-accent" : "text-muted hover:text-foreground"
              }`}
            >
              <Star aria-hidden className="size-3.5" fill={onlyStarred ? "currentColor" : "none"} />
              <span>关注</span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                  onlyStarred ? "bg-accent-soft text-accent" : "bg-workspace-surface-raised text-muted"
                }`}
              >
                {starredVisibleCount}
              </span>
              {onlyStarred ? (
                <span aria-hidden className="absolute inset-x-0 -bottom-[9px] h-0.5 rounded-full bg-accent" />
              ) : null}
            </button>

            <span className="hidden text-[11px] text-muted sm:inline">
              本地关注筛选 · 不触发推送 · 涨跌幅按滚动 24h
            </span>
          </div>

          <SymbolSearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="搜索币种 / 合约 / 地址..."
            ariaLabel="搜索山寨异动币种"
            matchSummary={
              hasSearch
                ? filteredItems.length
                  ? `匹配 ${filteredItems.length} 条异动`
                  : "无匹配异动"
                : null
            }
          />
        </div>

        {/* Category Filter Pills & One-Click Noise Toggle */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { key: "all", label: "全部类型", count: allItems.length },
              { key: "dispersal", label: "批量拆分", count: categoryCounts.dispersal },
              { key: "multisig", label: "多签提币", count: categoryCounts.multisig },
              { key: "inflow", label: "进所抛压", count: categoryCounts.inflow },
              { key: "outflow", label: "买入/提币", count: categoryCounts.outflow },
            ] as const
          ).map((chip) => {
            const active = category === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                aria-pressed={active}
                data-probe-filter={chip.key}
                onClick={() => {
                  setCategory(chip.key);
                  setDetailClosed(false);
                }}
                className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold transition-colors ${
                  active
                    ? "border-accent/60 bg-accent-soft text-accent"
                    : "border-line bg-workspace-surface text-muted hover:text-foreground"
                }`}
              >
                <span>{chip.label}</span>
                {chip.key !== "all" ? (
                  <span className="font-mono text-[10.5px] opacity-80">{chip.count}</span>
                ) : null}
              </button>
            );
          })}

          <button
            type="button"
            aria-pressed={hideNoise}
            data-probe-hide-noise
            onClick={() => setHideNoise((prev) => !prev)}
            className={`ml-auto inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold transition-colors ${
              hideNoise
                ? "border-warning/40 bg-warning-soft text-warning"
                : "border-line bg-workspace-surface text-muted hover:text-foreground"
            }`}
          >
            <EyeOff aria-hidden className="size-3.5" />
            <span>
              {hideNoise
                ? `已隐藏归集/待核实${noiseCount > 0 ? ` (${noiseCount})` : ""}`
                : `隐藏归集与待核实${noiseCount > 0 ? ` (${noiseCount})` : ""}`}
            </span>
          </button>
        </div>
      </div>

      {/* Main Master-Detail Workspace */}
      {filteredItems.length > 0 ? (
        <div className="grid min-w-0 gap-3">
          {/* Mobile Horizontal Symbol Quick-Switch Strip (< 1090px) */}
          <div
            data-probe-mobile-tabs
            className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 min-[1090px]:hidden"
          >
            {filteredItems.map((item) => {
              const isSelected = activeItem?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => {
                    setDetailClosed(false);
                    setSelectedId(item.id);
                  }}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-bold transition-colors ${
                    isSelected
                      ? "border-accent bg-accent-soft text-foreground"
                      : "border-line bg-workspace-surface text-muted hover:text-foreground"
                  }`}
                >
                  <span>{item.symbol}</span>
                  {item.change24hPct !== null ? (
                    <span className={`font-mono text-[11px] ${pctToneClass(item.change24hPct)}`}>
                      {formatPctSigned(item.change24hPct)}
                    </span>
                  ) : (
                    <span className="text-[10.5px] font-medium text-muted">{item.tag}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div
            className={
              activeItem
                ? "grid min-w-0 grid-cols-1 gap-4 min-[1090px]:grid-cols-[minmax(340px,38fr)_minmax(0,62fr)] min-[1090px]:items-start"
                : "grid min-w-0 grid-cols-1 gap-3"
            }
          >
            {/* Detail Panel: top on mobile (order-1), right column on desktop (order-2) */}
            {activeItem ? (
              <div className="order-1 min-w-0 min-[1090px]:order-2">
                <UnifiedDetailPanel
                  item={activeItem}
                  starred={starredIds.has(activeItem.id)}
                  allProfiles={allProfiles}
                  onToggleStar={() => toggleStar(activeItem.id)}
                  onClose={() => {
                    setDetailClosed(true);
                    setSelectedId(null);
                  }}
                />
              </div>
            ) : null}

            {/* Unified Card List: below detail on mobile (order-2), left column on desktop (order-1) */}
            <ul
              className={
                activeItem
                  ? "order-2 grid min-w-0 gap-2.5 min-[1090px]:order-1"
                  : "grid min-w-0 grid-cols-1 gap-2.5 md:grid-cols-2"
              }
            >
              {filteredItems.map((item, idx) => (
                <Fragment key={item.id}>
                  {firstNoiseIndex > 0 && idx === firstNoiseIndex ? (
                    <li className="col-span-full flex items-center gap-2 pt-2 text-[11px] font-semibold text-muted">
                      <span className="h-px flex-1 bg-line" />
                      <span>以下为交易所内部归集 / 待核实条目（已自动降权至末尾）</span>
                      <span className="h-px flex-1 bg-line" />
                    </li>
                  ) : null}
                  <UnifiedListCard
                    item={item}
                    selected={activeItem?.id === item.id}
                    starred={starredIds.has(item.id)}
                    onSelect={() => handleSelectItem(item.id)}
                    onToggleStar={() => toggleStar(item.id)}
                  />
                </Fragment>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div
          data-probe-empty
          className="grid justify-items-center gap-2.5 rounded-2xl border border-dashed border-line bg-workspace-surface px-4 py-12 text-center text-sm text-muted"
        >
          <p>
            {onlyStarred
              ? "还没有关注的异动（点击卡片右上角星标即可本地收藏筛选）"
              : hasSearch
                ? `没有匹配「${trimmedQuery}」的尽调案例`
                : category !== "all" || hideNoise
                  ? "当前筛选条件下暂无异动"
                  : "暂无尽调"}
          </p>
          {onlyStarred || hasSearch || category !== "all" || hideNoise ? (
            <button
              type="button"
              onClick={() => {
                setOnlyStarred(false);
                setCategory("all");
                setHideNoise(false);
                setSearchQuery("");
                setDetailClosed(false);
              }}
              className="rounded-full bg-brand px-4 py-1.5 text-xs font-bold text-brand-contrast"
            >
              重置筛选，查看全部
            </button>
          ) : null}
        </div>
      )}

      {/* Bottom Unified Reference Row: Derivatives + Upcoming Calendar */}
      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
        <div
          data-probe-derivatives
          className="min-w-0 rounded-2xl border border-line bg-workspace-surface p-3.5 sm:p-4"
        >
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-foreground">合约面</h3>
            <span className="text-[11px] text-muted">OI 24h · 散户/大户多空 · Hyperliquid</span>
          </div>
          {filteredProbeCases.length > 0 ? (
            <ul className="divide-y divide-line">
              {filteredProbeCases.map((item) => {
                const d = item.derivatives;
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-xs"
                  >
                    <span className="font-bold text-foreground">{item.symbol}</span>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-[11.5px] tabular-nums text-muted">
                      <span>
                        OI 24h{" "}
                        <b className={pctToneClass(d.oiChange24hPct)}>
                          {formatPctSigned(d.oiChange24hPct)}
                        </b>
                      </span>
                      <span>
                        散户多空 <b className="text-foreground">{formatRatio(d.retailLongShort)}</b>
                      </span>
                      <span>
                        大户多空 <b className="text-foreground">{formatRatio(d.topLongShort)}</b>
                      </span>
                      <span>
                        HL{" "}
                        <b className="font-sans font-semibold text-foreground">
                          {d.hlPosition ?? "—"}
                        </b>
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="py-4 text-center text-xs text-muted">
              {hasSearch ? `没有匹配「${trimmedQuery}」的合约数据` : "暂无合约数据"}
            </p>
          )}
        </div>

        <div
          data-probe-calendar
          className="min-w-0 rounded-2xl border border-line bg-workspace-surface p-3.5 sm:p-4"
        >
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-foreground">接下来看</h3>
            <span className="text-[11px] text-muted">宏观日程与代币解锁 · UTC+8</span>
          </div>
          {filteredCalendar.length > 0 ? (
            <ul className="divide-y divide-line">
              {filteredCalendar.map((entry, index) => (
                <li
                  key={`${entry.atMs}-${index}`}
                  className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-3 py-2 text-xs"
                >
                  <time
                    dateTime={new Date(entry.atMs).toISOString()}
                    className="font-mono text-[11.5px] tabular-nums text-muted"
                  >
                    {formatShanghaiDateTime(entry.atMs)}
                  </time>
                  <span className="min-w-0 break-words leading-snug text-foreground">
                    {entry.text}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-4 text-center text-xs text-muted">
              {hasSearch ? `没有匹配「${trimmedQuery}」的后续日程` : "暂无近期宏观或解锁日程"}
            </p>
          )}
        </div>
      </div>

      {/* 90-day Focus Address Archive (Responsive Table on Desktop / 2-Row Cards on Mobile) */}
      {allProfiles.length > 0 ? (
        <div
          data-onchain-profiles
          className="min-w-0 rounded-2xl border border-line bg-workspace-surface p-3.5 sm:p-4"
        >
          <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h3 className="text-sm font-bold text-foreground">重点地址档案</h3>
              <span className="font-mono text-[11px] text-muted">
                {hasSearch ? `${filteredProfiles.length} / ${allProfiles.length}` : `${allProfiles.length} 个`}
              </span>
            </div>
            <span className="text-[11px] text-muted">
              分发源、同签名人多签、大额提币与充值地址 · 保存 90 天
            </span>
          </div>
          <OnchainProfileList
            rows={filteredProfiles}
            emptyText={hasSearch ? `没有匹配「${trimmedQuery}」的地址档案` : "暂无重点地址档案"}
          />
        </div>
      ) : null}

      {/* Honest Data Boundary Footer */}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-[11.5px] text-muted">
        <span>
          提币与充值仅反映链上资金流向，无法确认买卖或买入成本；来源待核实、跨链推断与按当前状态推断的签名人均已标注。
        </span>
        <span>不含 Sui 等非 EVM 链 · 星标仅本地筛选</span>
      </footer>
    </section>
  );
}
