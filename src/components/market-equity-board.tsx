"use client";

import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { KpiStrip, KpiTile } from "@/components/kpi-tile";
import { CalendarHoldingsStrip, EventCalendarStrip } from "@/components/event-calendar";
import { EarningsTag, FreshnessBadge } from "@/components/market-context";
import { SymbolSearchInput } from "@/components/symbol-search-input";
import type { AlertWave } from "@/lib/market-alert-flow";
import { CALENDAR_ZONE_LABEL, dayKey, formatTime } from "@/lib/calendar-display";
import { holdingLabel, holdingsFor, type EquityHolding } from "@/lib/equity-holdings";
import type { CalendarEvent } from "@/lib/market-calendar";
import { getMarketAlertWorkerView } from "@/lib/market-alerts-health";
import { EQUITY_BACKTEST, EQUITY_RULES } from "@/lib/market-equities";
import type { MarketEquityBoardData } from "@/lib/market-equities-view";
import { categoryStats, type CategoryStat } from "@/lib/equity-categories";
import { watchInfo, type WatchCategory } from "@/lib/equity-watchlist";
import { matchesSymbolQuery } from "@/lib/symbol-search";
import { usMarketState, type UsMarketPhase } from "@/lib/us-market-calendar";

type Leveraged = { symbol: string; multiple: number }[];
type Row = MarketEquityBoardData["offHours"][number];
type GapRow = MarketEquityBoardData["gaps"][number];
type BreakdownRow = MarketEquityBoardData["breakdowns"][number];
type StrongRow = MarketEquityBoardData["strong"][number];
type AsiaRow = MarketEquityBoardData["asia"][number];
type MoverRow = MarketEquityBoardData["movers"][number];

const HOUR_MS = 3_600_000;
const REFRESH_MIN_GAP_MS = 15_000;
const OFF_HOURS_LIMIT = 12;
const GAP_LIMIT = 8;
const MOVER_LIMIT = 10;
const FLOW_LIMIT = 40;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Singapore" });
// The newest quote is normally under 30 s old and the board reloads each minute; the session snapshot is
// recomputed a few minutes after each hour.
const QUOTES_LATE_MS = 3 * 60_000;
const QUOTES_STALE_MS = 10 * 60_000;
const SNAPSHOT_LATE_MS = 75 * 60_000;
const SNAPSHOT_STALE_MS = 3 * HOUR_MS;

// Earnings of the board's names and the user's holdings, for the tags next to each symbol.
const CalendarContext = createContext<{ events: readonly CalendarEvent[]; nowMs: number; holdings: readonly EquityHolding[] }>({ events: [], nowMs: 0, holdings: [] });

/** Rows of held names first (they stay in their own order), so a holding is never hidden behind 「更多」. */
function heldFirst<T extends { symbol: string }>(rows: readonly T[], holdings: readonly EquityHolding[]) {
  if (!holdings.length) return [...rows];
  const held = rows.filter(row => holdingsFor(row.symbol, holdings).length);
  return [...held, ...rows.filter(row => !held.includes(row))];
}

/** The 23/5 trading day as night, pre-market, regular and post-market segments, with a marker at now. */
function SessionBar({ nowMs }: { nowMs: number }) {
  const market = usMarketState(nowMs);
  const { day } = market;
  const start = day.nightStart ?? day.preStart;
  const span = day.postEnd - start;
  const segments = ([["night", day.nightStart, day.preStart], ["pre", day.preStart, day.open], ["open", day.open, day.close], ["post", day.close, day.postEnd]] as const)
    .flatMap(([kind, from, to]) => (from === null ? [] : [{ kind, from, to }]));
  const marker = Math.max(0, Math.min(1, (nowMs - start) / span));
  const running = market.phase !== "pause" && market.phase !== "closed";
  const tone = market.phase === "open" ? "text-success" : running ? "text-warning" : "text-muted";
  return (
    <div role="status" aria-label="美股时段" data-phase={market.phase} className="rounded-xl bg-workspace-surface px-4 py-2.5 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b className={tone}>{PHASE_LABEL[market.phase]}</b>
        <span className="text-xs text-muted">
          交易日 {day.key.slice(5)}{day.early ? "（提前收盘）" : ""} · 上一常规收盘 {dayKey(market.lastClosed.close).slice(5)} {formatTime(market.lastClosed.close)} · 时间为 {CALENDAR_ZONE_LABEL}
        </span>
        <span className="ml-auto flex flex-wrap gap-x-3 text-xs">
          <span>距{PHASE_NEXT[market.phase]} <b className="text-sm">{duration(market.phaseEnd - nowMs)}</b> <span className="font-mono text-muted">{formatTime(market.phaseEnd)}</span></span>
          {market.phase !== "open" && market.phase !== "pre" ? <span className="text-muted">距常规开盘 {duration(market.next.open - nowMs)} <span className="font-mono">{formatTime(market.next.open)}</span></span> : null}
        </span>
      </div>
      <div className="relative mt-2">
        <div className="flex h-2.5 overflow-hidden rounded-full bg-workspace-surface-raised">
          {segments.map(segment => (
            <span key={segment.kind} data-segment={segment.kind} title={`${SEGMENT_LABEL[segment.kind]} ${formatTime(segment.from)}–${formatTime(segment.to)}`}
              className={`${SEGMENT_STYLE[segment.kind]} ${market.phase === segment.kind ? "" : "opacity-60"} border-r border-workspace-surface last:border-r-0`}
              style={{ width: `${(100 * (segment.to - segment.from)) / span}%` }} />
          ))}
        </div>
        {running ? <span aria-hidden className="absolute -top-1 h-4.5 w-0.5 rounded bg-foreground" style={{ left: `calc(${(100 * marker).toFixed(2)}% - 1px)` }} /> : null}
        <div className="relative mt-1 h-4 text-[10.5px] text-muted">
          {segments.map(segment => (
            <span key={segment.kind} className="absolute whitespace-nowrap" style={{ left: `${(100 * (segment.from - start)) / span}%` }}>
              <span className="font-bold">{SEGMENT_LABEL[segment.kind]}</span> <span className="font-mono">{formatTime(segment.from)}</span>
            </span>
          ))}
          <span className="absolute right-0 hidden font-mono sm:inline">{formatTime(day.postEnd)}</span>
        </div>
      </div>
    </div>
  );
}

const PHASE_LABEL: Record<UsMarketPhase, string> = {
  night: "美股夜盘", pre: "美股盘前", open: "美股常规交易", post: "美股盘后", pause: "美股每晚暂停", closed: "美股休市（周末或假日）",
};
const PHASE_NEXT: Record<UsMarketPhase, string> = {
  night: "盘前", pre: "常规开盘", open: "收盘", post: "暂停", pause: "夜盘", closed: "夜盘",
};
const SEGMENT_STYLE = { night: "bg-info/45", pre: "bg-warning/40", open: "bg-success/70", post: "bg-warning/40" } as const;
const SEGMENT_LABEL = { night: "夜盘", pre: "盘前", open: "常规", post: "盘后" } as const;

function base(symbol: string) {
  return symbol.replace(/USDT$/, "");
}

function price(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value >= 100) return value.toFixed(2);
  if (value >= 1) return value.toFixed(3);
  return Number(value.toPrecision(4)).toString();
}

function pct(value: number | null | undefined, digits = 1) {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function money(value: number) {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  return `$${Math.round(value / 1e3)}K`;
}

function tone(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-success" : "text-danger";
}

function duration(ms: number) {
  const hours = Math.floor(ms / HOUR_MS), minutes = Math.floor((ms % HOUR_MS) / 60_000);
  return hours >= 24 ? `${Math.floor(hours / 24)} 天 ${hours % 24} 小时` : `${hours} 小时 ${minutes} 分`;
}

function SymbolCell({ symbol, leveraged, wrapName = false }: { symbol: string; leveraged: Leveraged; wrapName?: boolean }) {
  const { events, nowMs, holdings } = useContext(CalendarContext);
  const held = holdingsFor(symbol, holdings);
  return (
    <span className="min-w-0">
      {held.length ? <span data-holding-tag className="mb-0.5 flex flex-wrap gap-1">{held.map(h => (
        <span key={h.instrument} className="rounded-full bg-warning px-1.5 text-[10.5px] font-extrabold text-background">持仓 {holdingLabel(h)}</span>
      ))}</span> : null}
      <Link href={`/news?symbol=${encodeURIComponent(symbol)}`} prefetch={false} aria-label={`查看 ${base(symbol)} 实时行情`}
        className="block truncate font-extrabold text-foreground hover:text-accent hover:underline">{base(symbol)}</Link>
      <span data-category-tag className={wrapName ? "block whitespace-normal break-words text-[10.5px] leading-tight text-muted" : "block truncate text-[10.5px] text-muted"}>{watchInfo(symbol).name} · {watchInfo(symbol).category}</span>
      {leveraged.length ? <span className="block truncate text-[10.5px] font-bold text-info">
        {leveraged.map(l => `${base(l.symbol)} ${l.multiple > 0 ? `${l.multiple}x` : `反向 ${-l.multiple}x`}`).join(" · ")}
      </span> : null}
      {events.length ? <span className="block empty:hidden"><EarningsTag events={events} symbol={symbol} nowMs={nowMs} /></span> : null}
    </span>
  );
}

function SessionSpark({ symbol, closes, live }: { symbol: string; closes: number[]; live: number }) {
  const W = 120, H = 34, P = 3;
  if (closes.length < 2) return <span />;
  const values = [...closes, live];
  const lo = Math.min(...values), hi = Math.max(...values);
  const x = (i: number) => P + (W - 2 * P) * i / (values.length - 1);
  const y = (v: number) => P + (H - 2 * P) * (1 - (v - lo) / (hi - lo || 1));
  const last = closes.length - 1;
  const path = closes.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${base(symbol)} 近 ${closes.length} 个交易日收盘价，现价 ${price(live)}`}
      className={`hidden h-[34px] w-[120px] sm:block ${live >= closes[last] ? "text-success" : "text-danger"}`}>
      <path d={path} fill="none" stroke="var(--muted)" strokeWidth={1.5} />
      <line x1={x(last)} y1={y(closes[last])} x2={x(last + 1)} y2={y(live)} stroke="currentColor" strokeWidth={2} strokeDasharray="3 2" />
      <circle cx={x(last + 1)} cy={y(live)} r={3} fill="currentColor" />
    </svg>
  );
}

function Num({ value, label, digits = 1 }: { value: number | null; label: string; digits?: number }) {
  return (
    <span className="text-right">
      <b className={`block text-[15px] font-extrabold tabular-nums ${tone(value)}`}>{pct(value, digits)}</b>
      <small className="text-[11px] text-muted">{label}</small>
    </span>
  );
}

function OffHoursRow({ row, idPrefix = "", wide }: { row: Row; idPrefix?: string; wide?: boolean }) {
  return (
    <li id={`${idPrefix}equity-offhours-${row.symbol}`} data-symbol={row.symbol}
      className={wide
        ? "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2.5 border-t border-line py-2 min-[1720px]:grid-cols-[minmax(0,1fr)_100px_100px_76px]"
        : "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 border-t border-line py-2 sm:grid-cols-[minmax(0,1fr)_120px_110px_90px]"}>
      <SymbolCell symbol={row.symbol} leveraged={row.leveraged} />
      <div className={wide ? "hidden min-[1720px]:block" : "contents"}>
        <SessionSpark symbol={row.symbol} closes={row.spark} live={row.price} />
      </div>
      <span className="shrink-0 text-right">
        <b className={`block text-[14px] font-extrabold tabular-nums ${tone(row.movePct)}`}>{pct(row.movePct)}</b>
        <small className="font-mono text-[10.5px] text-muted">{price(row.lastClose)} → {price(row.price)}</small>
      </span>
      <span className={`shrink-0 text-right text-xs tabular-nums ${row.thin ? "text-warning" : "text-foreground"}`}>
        {money(row.offVolume)}{row.thin ? <small className="block text-[10.5px]">成交薄</small> : null}
      </span>
    </li>
  );
}

function GapList({ rows, live, idPrefix = "" }: { rows: GapRow[]; live: boolean; idPrefix?: string }) {
  return (
    <ul>
      {rows.map(row => (
        <li key={row.symbol} id={`${idPrefix}equity-gap-${row.symbol}`} data-symbol={row.symbol}
          className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-x-2 gap-y-0.5 border-t border-line py-2 sm:gap-x-2.5">
          <SymbolCell symbol={row.symbol} leveraged={row.leveraged} wrapName />
          <span data-gap-price className="shrink-0 text-right">
            <b className="block font-mono text-[12.5px] font-extrabold tabular-nums text-foreground">{price(row.price)}</b>
            <small className="text-[10.5px] text-muted">{row.priceIsLive ? "现价" : "收盘价"}</small>
          </span>
          <Num value={row.gapPct} label={live && row.sinceOpenPct === null ? "相对昨收（实时）" : "跳空"} />
          {row.sinceOpenPct === null ? <span className="shrink-0 text-right text-[11px] text-muted">开盘 30 分钟后计算</span>
            : <Num value={row.sinceOpenPct} label={live ? "开盘后（实时）" : "开盘后到收盘"} />}
          <div data-gap-ref className="col-span-full font-mono text-[10.5px] tabular-nums text-muted">
            昨收 {price(row.refPrevClose)} · 开盘30分 {row.openPrice !== null ? price(row.openPrice) : "—"}
          </div>
        </li>
      ))}
    </ul>
  );
}

function BreakdownCard({ row, idPrefix = "" }: { row: BreakdownRow; idPrefix?: string }) {
  const b = row.breakdown!;
  return (
    <li id={`${idPrefix}equity-breakdown-${row.symbol}`} data-symbol={row.symbol} className="rounded-xl border border-danger/25 bg-workspace-surface-raised p-3.5">
      <header className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SymbolCell symbol={row.symbol} leveraged={row.leveraged} />
          <span className="rounded-full bg-danger-soft px-2.5 py-0.5 text-[11px] font-bold text-danger">大涨后破位 · {b.strong ? "强" : "中"}</span>
        </div>
        <b className="font-mono text-base font-extrabold tabular-nums text-foreground">{price(row.price)}</b>
      </header>
      <p className="mt-1.5 text-[13px] text-muted">
        前期 <b className="text-success">{pct(b.pumpPct, 0)}</b> <span className="font-mono text-[11px]">{price(b.base)} → {price(b.peak)}（{b.peakSession.slice(5)}）</span>
        {" · "}距高点 <b className="text-danger">-{row.drawdownPct.toFixed(1)}%</b>
      </p>
      <p className="mt-1.5 flex flex-wrap justify-between gap-x-3 gap-y-1 rounded-lg bg-workspace-surface px-2.5 py-1.5 text-xs text-muted">
        <span>触发 <b className="text-foreground">{b.triggerSession.slice(5)} 收盘</b> 跌破前 3 日收盘 @ <b className="font-mono text-foreground">{price(b.triggerPrice)}</b></span>
        <span>触发后 <b className={tone(-row.sincePct)}>{pct(row.sincePct)}</b></span>
      </p>
      <p className="mt-1.5 text-[11.5px] text-muted">结束条件：收盘回到高点 {price(b.peak)} 之上，或从最低收盘 {price(b.lowSince)} 反弹 {EQUITY_RULES.breakdownBouncePct}%</p>
    </li>
  );
}

function StrongList({ rows }: { rows: StrongRow[] }) {
  return (
    <ul>
      {rows.map(row => (
        <li key={row.symbol} className="grid grid-cols-[minmax(0,1fr)_100px_90px] items-center gap-3 border-t border-line py-2">
          <SymbolCell symbol={row.symbol} leveraged={row.leveraged} />
          <Num value={row.strong!.gainPct} label="5 个交易日" />
          <span className="text-right"><b className="block font-mono text-[15px] font-extrabold tabular-nums">{price(row.price)}</b><small className="text-[11px] text-muted">现价</small></span>
        </li>
      ))}
    </ul>
  );
}

function FlowRow({ wave }: { wave: AlertWave }) {
  const up = wave.direction === "up";
  return (
    <li className="grid grid-cols-[2.75rem_minmax(4rem,auto)_minmax(0,1fr)_auto] items-center gap-2 py-1.5 text-[13px]">
      <time dateTime={new Date(wave.lastAt).toISOString()} className="font-mono text-xs text-muted">{timeFormatter.format(wave.lastAt)}</time>
      <Link href={`/news?symbol=${encodeURIComponent(wave.symbol)}`} prefetch={false} aria-label={`查看 ${base(wave.symbol)} 实时行情`} className="font-extrabold text-foreground hover:text-accent">{base(wave.symbol)}</Link>
      <span className="min-w-0 truncate text-xs text-muted">
        {[`${up ? "急涨" : "急跌"} L${wave.level}`, wave.count > 1 ? `${wave.count} 条合并` : null].filter(Boolean).join(" · ")}
        {wave.changePct != null ? <> · <span className={tone(wave.changePct)}>{pct(wave.changePct)}</span></> : null}
      </span>
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${wave.choppy ? "bg-workspace-surface-raised text-foreground" : up ? "bg-success-soft text-success" : "bg-danger-soft text-danger"}`}>
        {wave.choppy ? "多空反复" : up ? "急涨" : "急跌"}
      </span>
    </li>
  );
}

function CategoryOverview({ stats, active, onPick }: { stats: CategoryStat[]; active: WatchCategory | null; onPick: (c: WatchCategory | null) => void }) {
  return (
    <section aria-label="分类涨跌" className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <header className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-base font-bold text-foreground">分类涨跌</h2>
        <span className="text-xs text-muted">今日涨跌，从新加坡时间（UTC+8）0 点起算；美股按常规时段成交额加权（09:00–10:00 那根 K 线按时间折半），亚洲合约另计 · 点分类筛选下面各板块</span>
        {active ? <button type="button" onClick={() => onPick(null)} className="ml-auto rounded-full border border-line px-2.5 py-0.5 text-xs font-semibold text-foreground hover:border-accent">显示全部</button> : null}
      </header>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 min-[1440px]:!grid-cols-1 min-[1440px]:!gap-1.5">
        {stats.map(stat => {
          const on = active === stat.category;
          return (
            <li key={stat.category} className="min-w-0">
              <button type="button" aria-pressed={on} onClick={() => onPick(on ? null : stat.category)}
                className={`block w-full min-w-0 rounded-lg border px-2.5 py-2 text-left transition-colors ${on ? "border-accent bg-workspace-surface-raised" : "border-line hover:border-accent"}`}>
                <span className="flex items-baseline justify-between gap-1">
                  <span className="truncate text-xs font-bold text-foreground">{stat.category}</span>
                  <span className="shrink-0 text-[10.5px] text-muted">{stat.n}</span>
                </span>
                <b className={`block text-lg font-extrabold tabular-nums ${tone(stat.changePct)}`}>{pct(stat.changePct, 2)}</b>
                <span className="block truncate text-[10.5px] text-muted">
                  <span className="text-success">↑{stat.up}</span> <span className="text-danger">↓{stat.down}</span>
                  {stat.asiaPct !== null ? <> · 亚洲今日 <span className={tone(stat.asiaPct)}>{pct(stat.asiaPct)}</span></> : null}
                </span>
                {stat.leader || stat.laggard ? <span className="block truncate text-[10.5px] text-muted">
                  {stat.leader ? <>领涨 {base(stat.leader.symbol)} <span className={tone(stat.leader.changePct)}>{pct(stat.leader.changePct)}</span></> : null}
                  {stat.leader && stat.laggard ? " · " : null}
                  {stat.laggard ? <>领跌 {base(stat.laggard.symbol)} <span className={tone(stat.laggard.changePct)}>{pct(stat.laggard.changePct)}</span></> : null}
                </span> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AsiaList({ rows, idPrefix = "" }: { rows: AsiaRow[]; idPrefix?: string }) {
  return (
    <ul>
      {rows.map(row => (
        <li key={row.symbol} id={`${idPrefix}equity-asia-${row.symbol}`} data-symbol={row.symbol} className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 border-t border-line py-2 sm:gap-2.5">
          <SymbolCell symbol={row.symbol} leveraged={row.leveraged} />
          {/* The price stays visible on phones too: it is the reason this list exists (it used to be hidden below sm). */}
          <span data-asia-price className="shrink-0 text-right"><b className="block font-mono text-[12.5px] font-extrabold tabular-nums text-foreground">{price(row.price)}</b><small className="text-[10.5px] text-muted">现价</small></span>
          <Num value={row.dayPct} label="今日" />
          <span className="shrink-0 text-right text-xs tabular-nums text-foreground">{row.quoteVolume !== null ? money(row.quoteVolume) : "—"}<small className="block text-[10px] text-muted">24h 成交额</small></span>
        </li>
      ))}
    </ul>
  );
}

/** Header above a day-change list: what the % is measured from (SGT midnight of today). */
function SinceHeader({ nowMs, extra }: { nowMs: number; extra?: string }) {
  return (
    <div data-since-header className="flex items-baseline justify-between gap-2 rounded-md bg-workspace-surface-raised px-2 py-1 text-[11px] text-muted">
      <span>涨跌起算 <b className="font-mono text-foreground">{dayKey(nowMs).slice(5).replace("-", "/")} 00:00</b> {CALENDAR_ZONE_LABEL}</span>
      {extra ? <span>{extra}</span> : null}
    </div>
  );
}

function MoverList({ rows, idPrefix = "" }: { rows: MoverRow[]; idPrefix?: string }) {
  return (
    <ul>
      {rows.map(row => (
        <li key={row.symbol} id={`${idPrefix}equity-mover-${row.symbol}`} data-symbol={row.symbol} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-t border-line py-2 sm:gap-2.5">
          <SymbolCell symbol={row.symbol} leveraged={[]} />
          <span data-mover-price className="shrink-0 text-right"><b className="block font-mono text-[12.5px] font-extrabold tabular-nums text-foreground">{price(row.price)}</b><small className="text-[10.5px] text-muted">现价</small></span>
          <Num value={row.changePct} label="今日" />
        </li>
      ))}
    </ul>
  );
}

function SortToggle({ label, value, onChange }: { label: string; value: "gainers" | "losers"; onChange: (v: "gainers" | "losers") => void }) {
  const item = (v: "gainers" | "losers", text: string) => (
    <button type="button" aria-pressed={value === v} onClick={() => onChange(v)}
      className={`rounded-full px-2 py-0.5 font-semibold transition-colors ${value === v ? "bg-workspace-surface text-foreground" : "text-muted hover:text-foreground"}`}>{text}</button>
  );
  return (
    <div role="group" aria-label={label} className="inline-flex gap-0.5 rounded-full border border-workspace-line-strong bg-workspace-surface-raised p-0.5 text-[11px]">
      {item("gainers", "涨幅榜")}{item("losers", "跌幅榜")}
    </div>
  );
}

function bySort<T>(rows: T[], sort: "gainers" | "losers", value: (row: T) => number | null) {
  return rows.sort((a, b) => sort === "gainers"
    ? (value(b) ?? -Infinity) - (value(a) ?? -Infinity)
    : (value(a) ?? Infinity) - (value(b) ?? Infinity));
}

function MoreButton({ total, limit, open, onToggle }: { total: number; limit: number; open: boolean; onToggle: () => void }) {
  if (total <= limit) return null;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle}
      className="mt-2 w-full rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground">
      {open ? "收起" : `显示全部 ${total} 个`}
    </button>
  );
}

function Section({ label, dot, count, action, rule, note, empty, children }: {
  label: string; dot: string; count: string; action?: ReactNode; rule: string; note?: ReactNode; empty: string; children: ReactNode;
}) {
  return (
    <section aria-label={label} className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <header className="mb-0.5 flex flex-wrap items-center gap-2">
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${dot}`} />
        <h2 className="text-base font-bold text-foreground">{label}</h2>
        <span className="text-xs font-semibold text-muted">{count}</span>
        {action ? <div className="ml-auto">{action}</div> : null}
      </header>
      <p className="mb-2 text-xs text-muted">{rule}</p>
      {children ?? <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-sm text-muted">{empty}</p>}
      {note ? <p className="mt-2 rounded-lg bg-workspace-surface-raised px-3 py-2 text-xs text-muted">{note}</p> : null}
    </section>
  );
}

export function MarketEquityBoard({ initialData }: { initialData: MarketEquityBoardData }) {
  const [data, setData] = useState(initialData);
  const [nowMs, setNowMs] = useState(() => Date.parse(initialData.generatedAt));
  const [connection, setConnection] = useState<"live" | "retrying">("live");
  const [refreshing, setRefreshing] = useState(false);
  const [allOffHours, setAllOffHours] = useState(false);
  const [allGaps, setAllGaps] = useState(false);
  const [category, setCategory] = useState<WatchCategory | null>(null);
  const [asiaSort, setAsiaSort] = useState<"gainers" | "losers">("gainers");
  const [moverSort, setMoverSort] = useState<"gainers" | "losers">("gainers");
  const [allMovers, setAllMovers] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/market-equities", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const next = (await response.json()) as MarketEquityBoardData;
      setData(next);
      setNowMs(Date.parse(next.generatedAt));
      setConnection("live");
    } catch {
      setConnection("retrying");
    }
  }, []);

  useEffect(() => {
    let lastLoad = Date.now();
    let pending = 0;
    const throttled = () => {
      if (pending) return;
      const wait = Math.max(0, lastLoad + REFRESH_MIN_GAP_MS - Date.now());
      pending = window.setTimeout(() => { pending = 0; lastLoad = Date.now(); void load(); }, wait);
    };
    const poll = window.setInterval(throttled, 60_000);
    const clock = window.setInterval(() => setNowMs(Date.now()), 30_000);
    const stream = new EventSource("/api/market-alerts/stream?updates=revision");
    stream.addEventListener("market-alerts-snapshot", throttled);
    return () => { window.clearInterval(poll); window.clearInterval(clock); window.clearTimeout(pending); stream.close(); };
  }, [load]);

  const refreshNow = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const { market } = data;
  const open = market.phase === "open";
  const workers = [data.health.volatilityWs, data.health.volatilityRest];
  const online = workers.filter(worker => getMarketAlertWorkerView(worker, nowMs).online).length;
  const R = EQUITY_RULES, B = EQUITY_BACKTEST;
  const holdings = useMemo(() => data.holdings?.positions ?? [], [data.holdings]);
  const stats = useMemo(() => categoryStats(data.movers ?? [], data.asia ?? []), [data.movers, data.asia]);
  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;
  const inCategory = <T extends { symbol: string; leveraged?: Leveraged }>(rows: readonly T[]) =>
    rows.filter(row => {
      const info = watchInfo(row.symbol);
      if (category && info.category !== category) return false;
      if (!hasSearch) return true;
      const candidates = [
        row.symbol,
        base(row.symbol),
        info.name,
        info.category,
        ...(row.leveraged ? row.leveraged.flatMap(l => [l.symbol, base(l.symbol), watchInfo(l.symbol).name]) : []),
      ];
      return matchesSymbolQuery(searchQuery, candidates);
    });
  const view = {
    offHours: inCategory(data.offHours), gaps: inCategory(data.gaps), breakdowns: inCategory(data.breakdowns),
    strong: inCategory(data.strong), allWaves: inCategory(data.flow.waves),
    asia: bySort(inCategory(data.asia ?? []), asiaSort, row => row.dayPct),
    movers: bySort(inCategory(data.movers ?? []), moverSort, row => row.changePct),
  };
  // Filter first, then cut: the server sends every wave of the last 24 hours (capped), so a quiet category
  // is not hidden behind 40 waves of another one.
  const waves = view.allWaves.slice(0, FLOW_LIMIT);
  const isFiltered = Boolean(category || hasSearch);
  const flowTotal = isFiltered ? view.allWaves.length : data.flow.total;
  const flowAlerts = isFiltered ? view.allWaves.reduce((sum, wave) => sum + wave.count, 0) : data.flow.alerts;
  const matchedTotal = (open ? 0 : view.offHours.length) + view.gaps.length + view.breakdowns.length + view.strong.length + view.asia.length + view.movers.length + view.allWaves.length;
  const holdingQuotes = useMemo(() => {
    // A held name's price: its own contract (SKHYNIXUSDT), never a same-company alias (the SKHY ADR) when the
    // own one is quoted. Rank 0 = the held instrument, 1 = the ticker's contract, 2 = an alias via holdingsFor.
    const quotes = new Map<string, { price: number | null; changePct: number | null; rank: number }>();
    const rows = [...(data.movers ?? []).map(m => ({ symbol: m.symbol, price: m.price, changePct: m.changePct })),
      ...(data.asia ?? []).map(a => ({ symbol: a.symbol, price: a.price, changePct: a.dayPct }))];
    for (const row of rows) for (const h of holdingsFor(row.symbol, holdings)) {
      const rank = row.symbol === h.instrument ? 0 : row.symbol === `${h.ticker}USDT` ? 1 : 2;
      const prev = quotes.get(h.ticker);
      if (!prev || rank < prev.rank) quotes.set(h.ticker, { price: row.price, changePct: row.changePct, rank });
    }
    return quotes;
  }, [data.movers, data.asia, holdings]);
  const calendarValue = useMemo(() => ({ events: data.context?.calendar.events ?? [], nowMs, holdings }), [data.context, nowMs, holdings]);
  const offHoursRows = heldFirst(view.offHours, holdings), gapRows = heldFirst(view.gaps, holdings);
  const renderOffHours = (idPrefix = "", wide = false) => (
    <Section label="盘外异动" dot="bg-warning" count={`${view.offHours.length} 个 · 按幅度排序${holdings.length ? "，持仓在前" : ""}`}
      rule={`常规交易时段（UTC+8 夏令时 21:30–04:00、冬令时 22:30–05:00）以外——盘后、夜盘、盘前和周末——相对上一个常规收盘价涨跌 ${R.offHoursMovePct}% 以上的标的，财报和新闻常在这时先反映出来。`}
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的盘外异动标的` : "常规收盘以来没有涨跌超过 3% 的标的"}
      note={<>回测（{B.period}）：常规时段外跌 ≥5% 的个股，当天常规时段平均再跌 <b className="text-foreground">{-B.offHours.downSessionPct}%</b>，次日再跌 <b className="text-foreground">{-B.offHours.downNextPct}%</b>；涨 ≥5% 的当天平均 +{B.offHours.upSessionPct}%，次日平均回落 <b className="text-foreground">{-B.offHours.upNextPct}%</b>。常规时段外每小时成交额只有常规时段的约 1/4，盘外成交额低于 100 万美元时价格可能失真。</>}>
      {view.offHours.length ? <>
        <ul>{(hasSearch || allOffHours ? offHoursRows : offHoursRows.slice(0, OFF_HOURS_LIMIT)).map(row => <OffHoursRow key={row.symbol} row={row} idPrefix={idPrefix} wide={wide} />)}</ul>
        {hasSearch ? null : <MoreButton total={view.offHours.length} limit={OFF_HOURS_LIMIT} open={allOffHours} onToggle={() => setAllOffHours(value => !value)} />}
      </> : null}
    </Section>
  );
  const renderGaps = (idPrefix = "") => (
    <Section label={open ? "今日开盘跳空" : "上一交易日开盘跳空"} dot="bg-info"
      count={`${open ? "实时" : market.lastClosed.key.slice(5)} · ${view.gaps.length} 个`}
      rule={`开盘后 30 分钟价格相对前一收盘 ±${R.gapPct}% 以上${open ? "；开盘 30 分钟内先用实时价相对昨收" : ""}。`}
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的跳空标的` : open ? "今天没有跳空超过 4% 的标的" : "上一交易日没有跳空超过 4% 的标的"}
      note={<>回测：大幅高开（≥8%）当天倾向延续（平均 +{B.gap.upRestPct}%），次日倾向回落；大幅低开当天小反弹，<b className="text-foreground">次日平均再跌 {-B.gap.downNextPct}%</b>。</>}>
      {view.gaps.length ? <>
        <GapList rows={hasSearch || allGaps ? gapRows : gapRows.slice(0, GAP_LIMIT)} live={open} idPrefix={idPrefix} />
        {hasSearch ? null : <MoreButton total={view.gaps.length} limit={GAP_LIMIT} open={allGaps} onToggle={() => setAllGaps(value => !value)} />}
      </> : null}
    </Section>
  );

  const renderAsia = (idPrefix = "") => (
    <Section label="亚洲 AI 合约 · 24h" dot="bg-info" count={`${view.asia.length} 个`}
      action={<SortToggle label="亚洲合约排序" value={asiaSort} onChange={setAsiaSort} />}
      rule="韩股、台股、港股、A 股和盘前名字（海力士、三星、联发科、Anthropic 等）的 Binance 合约，24 小时交易，不套美股时段、盘外异动和跳空规则；涨跌为今日口径（新加坡时间 0 点起算）。"
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的亚洲合约` : category ? "这个分类没有亚洲合约" : "暂无亚洲合约行情"}>
      {view.asia.length ? <><SinceHeader nowMs={nowMs} extra="成交额为近 24h" /><AsiaList rows={view.asia} idPrefix={idPrefix} /></> : null}
    </Section>
  );
  const renderMovers = (idPrefix = "") => (
    <Section label="美股涨跌排行 · 今日" dot="bg-success" count={`${view.movers.length} 个`}
      action={<SortToggle label="美股排行排序" value={moverSort} onChange={setMoverSort} />}
      rule="监控名单和持仓里的美股、ETF 合约，按今日涨跌排序（新加坡时间 0 点起算，含盘外）；已归并或隐藏的杠杆 ETF 不单列。"
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的美股` : category ? "这个分类没有美股合约" : "暂无美股行情"}>
      {view.movers.length ? <>
        <SinceHeader nowMs={nowMs} extra="含盘外" />
        <MoverList rows={hasSearch || allMovers ? view.movers : view.movers.slice(0, MOVER_LIMIT)} idPrefix={idPrefix} />
        {hasSearch ? null : <MoreButton total={view.movers.length} limit={MOVER_LIMIT} open={allMovers} onToggle={() => setAllMovers(value => !value)} />}
      </> : null}
    </Section>
  );
  const renderBreakdowns = (idPrefix = "") => (
    <Section label="大涨后破位" dot="bg-danger" count={`${view.breakdowns.length} 个 · ${R.breakdownShowSessions} 个交易日内触发`}
      rule={`${R.pumpSessions} 个交易日涨 ≥${R.pumpPct}%，收盘距高点回撤 ≥${R.breakdownPct}% 并跌破前 3 日收盘。触发时回撤 ≥${R.strongBreakdownPct}% 标「强」。`}
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的大涨后破位标的` : "当前没有大涨后破位的标的"}
      note={<>回测：{B.breakdown.winRatePct}% 继续下跌，平均 <b className="text-foreground">+{B.breakdown.meanPct}%</b>（做空方向，盈亏比 {B.breakdown.profitFactor}）；回撤 ≥{R.strongBreakdownPct}% 的盈亏比 <b className="text-foreground">{B.breakdown.strongProfitFactor}</b>。样本 {B.breakdown.trades} 笔，仅 8 个月数据。</>}>
      {view.breakdowns.length ? <ul className="grid gap-3">{heldFirst(view.breakdowns, holdings).map(row => <BreakdownCard key={row.symbol} row={row} idPrefix={idPrefix} />)}</ul> : null}
    </Section>
  );
  const flowSection = (
    <section aria-label="实时异动流" className="min-w-0">
      <details open={flowOpen} onToggle={event => setFlowOpen(event.currentTarget.open)} className="group rounded-xl bg-workspace-surface p-4">
        <summary className="flex cursor-pointer list-none items-baseline justify-between gap-2">
          <span className="text-sm font-bold text-foreground">实时异动流 <span className="ml-1 text-xs font-normal text-muted group-open:hidden">展开</span></span>
          <span className="text-xs text-muted">24h {flowTotal} 波 · 原始 {flowAlerts} 条预警</span>
        </summary>
        <p className="mt-1 text-xs text-muted">分钟级暴涨暴跌预警，同一波升级合并为一条；杠杆 ETF 的预警算到对应正股上。只含监控名单、持仓和亚洲 AI 合约{category ? `，当前只看「${category}」` : ""}。</p>
        {waves.length ? <ol className="mt-1 divide-y divide-line">{waves.map(wave => <FlowRow key={wave.id} wave={wave} />)}</ol>
          : <p className="py-6 text-center text-xs text-muted">{hasSearch ? `24 小时内没有匹配「${trimmedQuery}」的预警` : "24 小时内没有预警"}</p>}
      </details>
    </section>
  );
  const running = market.phase !== "pause" && market.phase !== "closed";
  const phaseTone = market.phase === "open" ? "text-success" : running ? "text-warning" : "text-muted";

  return (
    <CalendarContext.Provider value={calendarValue}>
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
          <span className={`inline-block size-2 rounded-full ${connection === "live" && online === workers.length ? "bg-success" : "bg-warning"}`} />
          <span>行情 {online}/{workers.length} 在线</span>
          <span data-quote-time>· <FreshnessBadge label="报价" atMs={data.quoteAt || null} nowMs={nowMs} warnMs={QUOTES_LATE_MS} staleMs={QUOTES_STALE_MS} /></span>
          <span>· <FreshnessBadge label="交易日数据" atMs={data.computedAt ? Date.parse(data.computedAt) : null} nowMs={nowMs}
            warnMs={SNAPSHOT_LATE_MS} staleMs={SNAPSHOT_STALE_MS} empty="尚未计算，等待下一个整点" />{data.computedAt ? " · 每小时重算" : null}</span>
          {connection === "retrying" ? <span className="text-warning">· 连接重试中</span> : null}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <SymbolSearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="搜索代码或名称，如 NVDA、英伟达"
            ariaLabel="搜索美股与 ETF 标的"
            matchSummary={hasSearch ? (matchedTotal ? `匹配 ${matchedTotal} 项` : "无匹配") : null}
          />
          <button type="button" onClick={refreshNow} disabled={refreshing} aria-label="刷新行情"
            className="inline-flex items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3 py-1.5 text-xs font-semibold text-foreground hover:border-accent disabled:opacity-60">
            <RefreshCw aria-hidden className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />{refreshing ? "刷新中" : "刷新"}
          </button>
        </div>
      </div>

      <div data-wide-layout className="hidden min-w-0 grid-cols-[280px_minmax(0,1fr)_300px] items-start gap-3 min-[1440px]:!grid">
        {data.context ? (
          <aside className="sticky top-[4.5rem] max-h-[calc(100vh-5.5rem)] min-w-0 overflow-y-auto">
            <EventCalendarStrip calendar={data.context.calendar} nowMs={nowMs} market="equities" holdings={data.holdings} rail />
          </aside>
        ) : null}

        <div className="grid min-w-0 gap-3">
          <div data-wide-compact-bar title={`交易日 ${market.day.key.slice(5)} · 上一常规收盘 ${dayKey(market.lastClosed.close).slice(5)} ${formatTime(market.lastClosed.close)} · ${CALENDAR_ZONE_LABEL}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-workspace-surface px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <b className={`text-sm ${phaseTone}`}>{PHASE_LABEL[market.phase]}</b>
              <span className="text-muted">距{PHASE_NEXT[market.phase]} <b className="text-foreground">{duration(market.phaseEnd - nowMs)}</b> <span className="font-mono">{formatTime(market.phaseEnd)}</span></span>
              {market.phase !== "open" && market.phase !== "pre" ? <span className="text-muted">· 距常规开盘 {duration(market.next.open - nowMs)}</span> : null}
              <span className="text-[11px] text-muted">· {CALENDAR_ZONE_LABEL}</span>
            </div>
            <div className="flex flex-wrap items-center gap-4 tabular-nums">
              <span className="text-muted">盘外 <b className="ml-0.5 text-sm text-foreground">{open ? "—" : data.offHours.length}</b></span>
              <span className="text-muted">跳空 <b className="ml-0.5 text-sm text-foreground">{data.gaps.length}</b></span>
              <span className="text-muted">破位 <b className="ml-0.5 text-sm text-danger">{data.breakdowns.length}</b></span>
              <span className="text-muted">强势 <b className="ml-0.5 text-sm text-foreground">{data.strong.length}</b></span>
            </div>
          </div>

          {data.context && holdings.length ? (
            <div data-wide-holdings className="min-w-0">
              <CalendarHoldingsStrip calendar={data.context.calendar} nowMs={nowMs} holdings={data.holdings} quotes={holdingQuotes} />
            </div>
          ) : null}

          {/* Three columns where there is room (US gainers, gaps, Asia on the right); below 1720px Asia drops under the two. */}
          <div className="grid min-w-0 grid-cols-2 items-start gap-3 min-[1720px]:grid-cols-3">
            {renderMovers("wide-")}
            {renderGaps("wide-")}
            <div className="col-span-2 grid min-w-0 min-[1720px]:col-span-1">{renderAsia("wide-")}</div>
          </div>

          <div className="grid min-w-0 grid-cols-2 items-start gap-3">
            {open ? null : renderOffHours("wide-", true)}
            <div className={`grid min-w-0 gap-3 ${open ? "col-span-2" : ""}`}>{renderBreakdowns("wide-")}</div>
          </div>

          <div className="grid min-w-0 grid-cols-2 items-start gap-3">
            <section aria-label="强势榜" className="min-w-0">
              <details className="group rounded-xl bg-workspace-surface p-4">
                <summary className="flex cursor-pointer list-none items-baseline justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-bold text-foreground">
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent" />
                    强势榜
                    <span className="text-xs font-normal text-muted group-open:hidden">
                      {view.strong.length ? `· ${heldFirst(view.strong, holdings).slice(0, 3).map(r => base(r.symbol)).join("、")}` : ""} 展开
                    </span>
                  </span>
                  <span className="text-xs text-muted">{view.strong.length} 个 · 只作观察</span>
                </summary>
                <p className="mt-1 mb-2 text-xs text-muted">{5} 个交易日涨 ≥{R.strongGainPct}% 且贴近 20 日高点。</p>
                {view.strong.length ? <StrongList rows={heldFirst(view.strong, holdings)} /> : <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-sm text-muted">{hasSearch ? `没有匹配「${trimmedQuery}」的强势股` : "当前没有符合条件的强势股"}</p>}
                <p className="mt-2 rounded-lg bg-workspace-surface-raised px-3 py-2 text-xs text-muted">回测里追强势股平均是亏的（12 种参数盈亏比 0.4–1.0），这里不是买点，主要用来留意之后是否演变成「大涨后破位」。</p>
              </details>
            </section>
            {flowSection}
          </div>
        </div>

        <aside className="sticky top-[4.5rem] max-h-[calc(100vh-5.5rem)] min-w-0 overflow-y-auto">
          <CategoryOverview stats={stats} active={category} onPick={setCategory} />
        </aside>
      </div>

      <div data-narrow-layout className="grid min-w-0 gap-3 min-[1440px]:!hidden">
        <SessionBar nowMs={nowMs} />
        {data.context ? <EventCalendarStrip calendar={data.context.calendar} nowMs={nowMs} market="equities" holdings={data.holdings} quotes={holdingQuotes} /> : null}
        <KpiStrip label="美股异动概览" columns="xl:grid-cols-4">
          <KpiTile label={open ? "今日跳空" : "盘外异动"} value={open ? data.gaps.length : data.offHours.length} hint={open ? `开盘 ±${R.gapPct}% 以上` : `相对上一常规收盘 ±${R.offHoursMovePct}% 以上`} />
          <KpiTile label={open ? "盘外异动" : "上一交易日跳空"} value={open ? "—" : data.gaps.length} hint={open ? "常规时段不统计" : `开盘跳空 ±${R.gapPct}% 以上`} />
          <KpiTile label="大涨后破位" value={data.breakdowns.length} valueClassName="text-danger" hint={`涨 ≥${R.pumpPct}% 后回撤 ≥${R.breakdownPct}% 破位`} />
          <KpiTile label="强势榜" value={data.strong.length} hint={`5 个交易日 ≥+${R.strongGainPct}%，仅观察`} />
        </KpiStrip>
        <CategoryOverview stats={stats} active={category} onPick={setCategory} />
        {renderAsia()}
        {renderMovers()}
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <div className="grid min-w-0 gap-4">{open ? renderGaps() : renderOffHours()}</div>
          <div className="grid min-w-0 gap-4">
            {renderBreakdowns()}
            {open ? null : renderGaps()}
            <Section label="强势榜" dot="bg-accent" count={`${view.strong.length} 个 · 只作观察`}
              rule={`${5} 个交易日涨 ≥${R.strongGainPct}% 且贴近 20 日高点。`} empty={hasSearch ? `没有匹配「${trimmedQuery}」的强势股` : "当前没有符合条件的强势股"}
              note="回测里追强势股平均是亏的（12 种参数盈亏比 0.4–1.0），这里不是买点，主要用来留意之后是否演变成「大涨后破位」。">
              {view.strong.length ? <StrongList rows={heldFirst(view.strong, holdings)} /> : null}
            </Section>
            {flowSection}
          </div>
        </div>
      </div>
    </div>
    </CalendarContext.Provider>
  );
}
