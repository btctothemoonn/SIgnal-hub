"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AreaSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { ProbeCase, ProbeChain, ProbeSnapshot, ProbeTag } from "@/lib/altcoin-probe-types";
import { SymbolSearchInput } from "@/components/symbol-search-input";
import { matchesSymbolQuery } from "@/lib/symbol-search";

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Shanghai",
});

const timeOnlyFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Shanghai",
});

const dayKeyFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "Asia/Shanghai",
});

const CHAIN_LABELS: Record<ProbeChain, string> = {
  ethereum: "ETH",
  bsc: "BSC",
  base: "BASE",
};

const EXPLORERS: Record<ProbeChain, string> = {
  ethereum: "https://etherscan.io", bsc: "https://bscscan.com", base: "https://basescan.org",
};

function tokenUnits(raw: string, decimals: number) {
  if (!decimals) return raw;
  const value = raw.padStart(decimals + 1, "0");
  const fraction = value.slice(-decimals).replace(/0+$/, "");
  return value.slice(0, -decimals) + (fraction ? "." + fraction : "");
}

const TAG_STYLE: Record<ProbeTag, string> = {
  大额转入: "border border-line bg-workspace-surface-raised text-foreground",
  项目方充值: "border border-danger/25 bg-danger-soft text-danger",
  大户充值: "border border-danger/25 bg-danger-soft text-danger",
  名人买入: "border border-success/25 bg-success-soft text-success",
  提币新地址: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  量化空军: "border border-warning/25 bg-warning-soft text-warning",
  做市商: "border border-line bg-workspace-surface-raised text-foreground",
  囤币: "border border-success/25 bg-success-soft text-success",
  交易所内部归集: "border border-line bg-workspace-surface-raised text-muted",
  集中提币后批量分发: "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400",
  批量分发: "border border-line bg-workspace-surface-raised text-foreground",
  多签集中提币: "border border-success/25 bg-success-soft text-success",
};

const AMOUNT_TONE_CLASS: Record<ProbeCase["amountTone"], string> = {
  sell: "text-danger",
  buy: "text-success",
  neutral: "text-blue-600 dark:text-blue-400",
};

const STAT_TONE_CLASS: Record<ProbeCase["stats"][number]["tone"], string> = {
  up: "text-success",
  down: "text-danger",
  warn: "text-warning",
  info: "text-info",
};

function trimTrailingZero(text: string): string {
  return text.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${trimTrailingZero((value / 1e8).toFixed(2))} 亿枚`;
  if (abs >= 1e4) return `${trimTrailingZero((value / 1e4).toFixed(abs >= 1e6 ? 0 : 1))} 万枚`;
  return `${Math.round(value).toLocaleString("en-US")} 枚`;
}

function formatApproxUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (value < 1_000) return `≈ $${Math.round(value).toLocaleString("en-US")}`;
  const wan = value / 10_000;
  const formatted = wan >= 100 ? Math.round(wan).toString() : trimTrailingZero(wan.toFixed(wan >= 1 ? 1 : 2));
  return `≈ ${formatted} 万美元`;
}

function formatPct(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function formatRatio(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(2);
}

function formatPrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value >= 100) return `$${value.toFixed(2)}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${Number(value.toPrecision(4)).toString()}`;
}

function formatPathTime(fromMs: number, toMs: number): string {
  if (!Number.isFinite(fromMs)) return "—";
  const start = dateTimeFormatter.format(fromMs);
  if (!Number.isFinite(toMs) || Math.abs(toMs - fromMs) < 60_000) return start;
  const sameDay = dayKeyFormatter.format(fromMs) === dayKeyFormatter.format(toMs);
  return `${start}–${sameDay ? timeOnlyFormatter.format(toMs) : dateTimeFormatter.format(toMs)}`;
}

function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function pctToneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-success" : "text-danger";
}

/** Renders inline **bold** segments safely as React elements. */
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
  new Date(Number(time) * 1000).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).slice(6);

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
    <div className="flex min-w-0 flex-col rounded-lg border border-line bg-workspace-surface p-3" data-probe-chart={symbol}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-bold text-foreground">价格走势与资金气泡</h4>
        <span className="text-[11px] text-muted">1h 收盘 · 气泡大小按数量 · UTC+8</span>
      </div>
      {normalizedSeries.length ? (
        <div
          ref={containerRef}
          className="h-[210px] w-full min-w-0"
          role="img"
          aria-label={`${symbol} 小时价格线与链上异动标记`}
        />
      ) : (
        <p className="flex h-[140px] items-center justify-center text-xs text-muted">暂无价格序列</p>
      )}
      {sortedMarkers.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5 border-t border-line pt-2" data-probe-chart-markers>
          {sortedMarkers.map((marker, index) => {
            const dotPx = Math.round(7 + 7 * Math.sqrt(Math.min(1, Math.max(0, Math.abs(marker.amount) / maxMarkerAmount))));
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
                <span className="font-mono tabular-nums">{dateTimeFormatter.format(marker.atMs)}</span>
                <span className="truncate font-medium text-foreground">{marker.text}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function CaseCard({
  item,
  expanded,
  onToggle,
}: {
  item: ProbeCase;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <li
      data-probe-case={item.id}
      className="min-w-0 overflow-hidden rounded-xl border border-line bg-workspace-surface"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-3.5 py-3 text-left transition-colors hover:bg-workspace-surface-raised/60 sm:grid-cols-[7.25rem_minmax(0,1fr)_auto] sm:items-center sm:gap-x-4 sm:px-4 sm:py-3.5"
      >
        {/* Left: symbol + 24h change */}
        <div className="col-start-1 row-start-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-base font-extrabold tracking-tight text-foreground">{item.symbol}</span>
            <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
              {CHAIN_LABELS[item.chain]}
            </span>
          </div>
          <div className="mt-0.5 flex items-baseline gap-1.5 font-mono text-xs tabular-nums">
            <span className={`font-bold ${pctToneClass(item.change24hPct)}`}>
              {formatPct(item.change24hPct)}
            </span>
            <span className="text-[11px] text-muted">{formatPrice(item.price)}</span>
          </div>
        </div>

        {/* Middle: tag + headline + detail */}
        <div className="col-span-2 row-start-2 min-w-0 sm:col-span-1 sm:col-start-2 sm:row-start-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              data-probe-tag={item.tag}
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold leading-tight ${TAG_STYLE[item.tag]}`}
            >
              {item.tag}
            </span>
            <span className="min-w-0 break-words text-sm font-bold leading-snug text-foreground">
              {item.headline}
            </span>
          </div>
          <p className="mt-1 break-words text-xs leading-relaxed text-muted">{item.detail}</p>
          {item.coverage?.length ? (
            <p data-probe-coverage className="mt-0.5 break-words text-[11px] leading-relaxed text-muted">
              {item.coverage.join(" · ")}
            </p>
          ) : null}
        </div>

        {/* Right: amountTokens + approx USD + chevron */}
        <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-2 sm:col-start-3 sm:row-start-1">
          <div className="text-right font-mono tabular-nums">
            <div className={`text-sm font-extrabold sm:text-base ${AMOUNT_TONE_CLASS[item.amountTone]}`}>
              {formatTokens(item.amountTokens)}
            </div>
            <div className="text-[11.5px] text-muted">{formatApproxUsd(item.amountUsd)}</div>
          </div>
          <ChevronDown
            aria-hidden
            className={`size-4 shrink-0 text-muted transition-transform duration-200 ${expanded ? "rotate-180 text-foreground" : ""}`}
          />
        </div>
      </button>

      {expanded ? (
        <div
          data-probe-detail={item.id}
          className="grid min-w-0 gap-3.5 border-t border-line bg-workspace-surface-raised/35 px-3.5 py-3.5 sm:px-4 sm:py-4"
        >
          {/* 4 stats cards */}
          {item.stats.length > 0 ? (
            <div className="grid min-w-0 grid-cols-2 gap-2.5 lg:grid-cols-4" data-probe-stats>
              {item.stats.slice(0, 4).map((stat, index) => (
                <div
                  key={`${stat.label}-${index}`}
                  className="min-w-0 rounded-lg border border-line bg-workspace-surface px-3 py-2.5"
                >
                  <div className="truncate text-[11px] font-semibold text-muted">{stat.label}</div>
                  <div className={`mt-0.5 truncate font-mono text-base font-extrabold tabular-nums ${STAT_TONE_CLASS[stat.tone]}`}>
                    {stat.value}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-snug text-muted">{stat.sub}</div>
                </div>
              ))}
            </div>
          ) : null}

          {/* Money path table + Price chart with markers */}
          <div className="grid min-w-0 items-start gap-3.5 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
            <div className="min-w-0 rounded-lg border border-line bg-workspace-surface p-3" data-probe-path>
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h4 className="text-xs font-bold text-foreground">资金路径</h4>
                <span className="text-[11px] text-muted">路径时间 UTC+8 · 数量按可追溯资金计算</span>
              </div>
              {item.path.length > 0 ? (
                <div className="min-w-0">
                  <div
                    aria-hidden
                    className="hidden border-b border-line pb-1.5 text-[11px] font-semibold text-muted sm:grid sm:grid-cols-[8.75rem_minmax(0,1fr)_auto] sm:gap-x-3"
                  >
                    <span>时间</span>
                    <span>路径</span>
                    <span className="text-right">归因数量</span>
                  </div>
                  <ol className="divide-y divide-line">
                    {item.path.map((row, index) => (
                      <li
                        key={`${row.fromMs}-${index}`}
                        data-path-highlight={row.highlight ? "true" : undefined}
                        className={`grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1 px-2 py-2 text-xs sm:grid-cols-[8.75rem_minmax(0,1fr)_auto] sm:gap-x-3 ${
                          row.highlight
                            ? "rounded-md bg-workspace-surface-raised font-semibold text-foreground"
                            : "text-foreground/90"
                        }`}
                      >
                        <span className="col-start-1 row-start-1 font-mono text-[11px] tabular-nums text-muted">
                          {formatPathTime(row.fromMs, row.toMs)}
                        </span>
                        <span className="col-span-2 row-start-2 min-w-0 break-words leading-snug sm:col-span-1 sm:col-start-2 sm:row-start-1">
                          <span>{row.from}</span>
                          <span className="mx-1 text-muted" aria-hidden>→</span>
                          <span className={row.highlight ? "font-bold text-foreground" : ""}>{row.to}</span>
                        </span>
                        <span
                          className={`col-start-2 row-start-1 text-right font-mono text-[11.5px] tabular-nums whitespace-nowrap sm:col-start-3 sm:row-start-1 ${
                            row.highlight ? AMOUNT_TONE_CLASS[item.amountTone] : "text-foreground"
                          }`}
                        >
                          {row.amountText}
                        </span>
                        {row.transfers?.length ? (
                          <details className="col-span-full min-w-0 text-[11px] font-normal text-muted">
                            <summary className="cursor-pointer">查看链上记录（{row.transfers.length} 笔）</summary>
                            <ul className="mt-1 space-y-1 break-all">
                              {row.transfers.map(t => (
                                <li key={t.tx + ":" + t.logIndex}>
                                  {/* Unknown block time is stored as NaN/null: say so instead of rendering 1970. */}
                                  {!t.timeUnknown && typeof t.atMs === "number" && Number.isFinite(t.atMs) && t.atMs > 0
                                    ? <time dateTime={new Date(t.atMs).toISOString()}>{new Date(t.atMs).toISOString().replace("T", " ").slice(0, 19)} UTC</time>
                                    : <span>时间未知</span>}
                                  {" · "}{tokenUnits(t.rawAmount, t.decimals)} {item.symbol}
                                  {t.creditedAmount < t.amount && <> · 其中按路径归因约 {t.creditedAmount.toLocaleString("zh-CN", {maximumSignificantDigits: 12})} 枚</>}
                                  {" · 区块 "}{t.blockNumber}
                                  {" · "}<a href={`${EXPLORERS[t.chain ?? item.chain]}/tx/${t.tx}#eventlog`} className="underline" target="_blank" rel="noreferrer">{t.tx}</a>
                                  {" · 交易序号 "}{t.transactionIndex}{" · 日志 "}{t.logIndex}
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
                <p className="py-6 text-center text-xs text-muted">暂无资金路径记录</p>
              )}
            </div>

            <ProbePriceChart
              symbol={item.symbol}
              priceSeries={item.priceSeries}
              markers={item.markers}
              amountTone={item.amountTone}
            />
          </div>

          {/* Why / Next two columns */}
          <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
            <div className="min-w-0 rounded-lg border border-line bg-workspace-surface p-3" data-probe-why>
              <h4 className="mb-1.5 text-xs font-bold text-foreground">为什么</h4>
              {item.why.length > 0 ? (
                <ul className="grid gap-1.5 text-xs leading-relaxed text-muted">
                  {item.why.map((line, index) => (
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

            <div className="min-w-0 rounded-lg border border-line bg-workspace-surface p-3" data-probe-next>
              <h4 className="mb-1.5 text-xs font-bold text-foreground">接下来看</h4>
              {item.next.length > 0 ? (
                <ul className="grid gap-1.5 text-xs leading-relaxed text-muted">
                  {item.next.map((line, index) => (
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

          {/* Case verdict + Sources & AI badge */}
          {item.verdict.trim() ? (
            <p className="rounded-lg border border-line bg-workspace-surface px-3 py-2 text-xs leading-relaxed text-foreground">
              <span className="mr-2 font-bold text-muted">一句话判断</span>
              {item.verdict}
            </p>
          ) : null}

          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-[11px] text-muted">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {item.sources.length > 0 ? (
                <span data-probe-sources className="break-words">
                  来源：{item.sources.join(" · ")}
                </span>
              ) : null}
              <span className="font-mono text-[10.5px]">
                {CHAIN_LABELS[item.chain]} {shortAddress(item.contract)}
              </span>
            </div>
            {item.verdictSource === "minimax" ? (
              <span
                data-ai-verdict="true"
                className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[10.5px] font-semibold text-accent"
              >
                AI 判断
              </span>
            ) : null}
          </footer>
        </div>
      ) : null}
    </li>
  );
}

export function AltcoinProbePanel({ snapshot }: { snapshot: ProbeSnapshot }) {
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");

  const toggleCase = (id: string) => {
    setExpandedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;
  const filteredCases = hasSearch
    ? snapshot.cases.filter((item) =>
        matchesSymbolQuery(searchQuery, [item.symbol, item.contract, CHAIN_LABELS[item.chain]]),
      )
    : snapshot.cases;
  const filteredCalendar = hasSearch
    ? snapshot.calendar.filter((entry) => matchesSymbolQuery(searchQuery, [entry.text]))
    : snapshot.calendar;

  const dayVerdict = snapshot.dayVerdict?.trim() || null;

  return (
    <section
      aria-label="山寨尽调"
      data-altcoin-probe
      className="mt-6 grid min-w-0 gap-3 border-t border-line pt-5"
    >
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <span aria-hidden className="size-2 shrink-0 self-center rounded-full bg-accent" />
          <h2 className="text-base font-bold text-foreground">山寨尽调</h2>
          <span className="text-xs font-semibold text-muted">
            {hasSearch ? `${filteredCases.length} / ${snapshot.cases.length} 个案例` : `${snapshot.cases.length} 个案例`}
          </span>
          <span className="text-xs text-muted">链上资金流与筹码异动追踪，点击展开详情</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SymbolSearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="搜索币种，如 EDEN、STRK"
            ariaLabel="搜索山寨尽调币种"
            matchSummary={hasSearch ? (filteredCases.length ? `匹配 ${filteredCases.length} 个案例` : "无匹配案例") : null}
          />
          <time
            dateTime={new Date(snapshot.generatedAtMs).toISOString()}
            className="font-mono text-[11px] tabular-nums text-muted"
          >
            更新 {dateTimeFormatter.format(snapshot.generatedAtMs)} UTC+8
          </time>
        </div>
      </header>

      {snapshot.errors.length > 0 ? (
        <p data-probe-errors className="text-xs text-warning">
          部分尽调数据源异常：{snapshot.errors.join("；")}
        </p>
      ) : null}
      {snapshot.coverage?.length ? (
        <p data-probe-coverage className="text-xs text-muted">
          未覆盖：{snapshot.coverage.join("；")}
        </p>
      ) : null}

      {dayVerdict ? (
        <div
          data-day-verdict
          className="min-w-0 rounded-xl border border-line border-l-4 border-l-orange-500 bg-workspace-surface px-4 py-3 dark:border-l-orange-400"
        >
          <div className="text-xs font-bold text-orange-600 dark:text-orange-400">今日判断</div>
          <p className="mt-1 break-words text-sm leading-relaxed text-foreground">{dayVerdict}</p>
        </div>
      ) : null}

      {filteredCases.length > 0 ? (
        <ul className="grid min-w-0 gap-2.5">
          {filteredCases.map((item) => (
            <CaseCard
              key={item.id}
              item={item}
              expanded={expandedIds.includes(item.id)}
              onToggle={() => toggleCase(item.id)}
            />
          ))}
        </ul>
      ) : (
        <p
          data-probe-empty
          className="rounded-xl border border-dashed border-line bg-workspace-surface px-4 py-10 text-center text-sm text-muted"
        >
          {hasSearch ? `没有匹配「${trimmedQuery}」的尽调案例` : "暂无尽调"}
        </p>
      )}

      {/* Bottom two columns: Derivatives & Upcoming Calendar */}
      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
        <div
          data-probe-derivatives
          className="min-w-0 rounded-xl border border-line bg-workspace-surface p-3.5 sm:p-4"
        >
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-foreground">合约面</h3>
            <span className="text-[11px] text-muted">OI 24h · 散户/大户多空 · Hyperliquid</span>
          </div>
          {filteredCases.length > 0 ? (
            <ul className="divide-y divide-line">
              {filteredCases.map((item) => {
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
                          {formatPct(d.oiChange24hPct)}
                        </b>
                      </span>
                      <span>
                        散户多空 <b className="text-foreground">{formatRatio(d.retailLongShort)}</b>
                      </span>
                      <span>
                        大户多空 <b className="text-foreground">{formatRatio(d.topLongShort)}</b>
                      </span>
                      <span>
                        HL <b className="font-sans font-semibold text-foreground">{d.hlPosition ?? "—"}</b>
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
          className="min-w-0 rounded-xl border border-line bg-workspace-surface p-3.5 sm:p-4"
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
                    className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap text-muted"
                  >
                    {dateTimeFormatter.format(entry.atMs)}
                  </time>
                  <span className="min-w-0 break-words leading-snug text-foreground">{entry.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-4 text-center text-xs text-muted">
              {hasSearch ? `没有匹配「${trimmedQuery}」的近期节点` : "暂无近期节点"}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
