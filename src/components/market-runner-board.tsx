"use client";

import Link from "next/link";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { KpiStrip, KpiTile } from "@/components/kpi-tile";
import { EventCalendarStrip } from "@/components/event-calendar";
import { FreshnessBadge, MacroEventTag, MarketTemperatureStrip } from "@/components/market-context";
import { SymbolSearchInput } from "@/components/symbol-search-input";
import type { AlertWave } from "@/lib/market-alert-flow";
import type { CalendarEvent } from "@/lib/market-calendar";
import { getBoardWorkerHealth } from "@/lib/market-alerts-health";
import { RUNNER_BACKTEST, RUNNER_RULES, type RunnerCoin, type RunnerExit, type RunnerRunning, type RunnerWatch } from "@/lib/market-runners";
import type { MarketRunnerBoardData } from "@/lib/market-runners-view";
import { liveHint, liveSummaryText, liveWinRate, scorecardObservationVerdict, type BoardLive } from "@/lib/scorecard-format";
import { matchesSymbolQuery } from "@/lib/symbol-search";

type Ticker = MarketRunnerBoardData["tickers"][number];
type Liquidation = { longUsdt: number; shortUsdt: number };
type EarlyData = MarketRunnerBoardData["early"];
type RunnerBoardPayload = Omit<MarketRunnerBoardData, "early"> & { early?: EarlyData };

const HOUR_MS = 3_600_000;
const REFRESH_MIN_GAP_MS = 15_000;
// The lifecycle is recomputed a few minutes after each hour; flag it once two hours pass without one.
const RUNNERS_STALE_MS = 2 * HOUR_MS;
const RUNNERS_LATE_MS = 75 * 60_000;
// The newest quote is normally under 30 s old and the board reloads each minute; 3 minutes means the feed stalled.
const QUOTES_LATE_MS = 3 * 60_000;
const QUOTES_STALE_MS = 10 * 60_000;
const NO_EVENTS: CalendarEvent[] = [];
const RUN_CARD_LIMIT = 4;
// The live zone shows at most three hours after the last hourly close.
const LIVE_ZONE_MAX_MS = 3 * HOUR_MS;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
});

function base(symbol: string) {
  return symbol.replace(/USDT$/, "");
}

function price(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value >= 100) return value.toFixed(2);
  if (value >= 1) return value.toFixed(4);
  return Number(value.toPrecision(4)).toString();
}

function pct(value: number | null | undefined, digits = 1) {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function money(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  // Below 万 the compact form keeps full digits, so drop the decimal (US$5916, not US$5915.9).
  return new Intl.NumberFormat("zh-CN", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: value < 10_000 ? 0 : 1 })
    .format(value).replace(/\.0(?=\D|$)/g, "");
}

function tone(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-success" : "text-danger";
}

function SymbolLink({ symbol, className = "" }: { symbol: string; className?: string }) {
  return (
    <Link href={`/news?symbol=${encodeURIComponent(symbol)}`} prefetch={false} aria-label={`查看 ${base(symbol)} 实时行情`}
      className={`font-extrabold text-foreground hover:text-accent hover:underline ${className}`}>
      {base(symbol)}
    </Link>
  );
}

type Mark = { at: number; label: string; className: string; below?: boolean; price?: number };

type MinuteClose = { at: number; close: number };

function hasMarketTime(at: number) {
  return Number.isFinite(at) && new Date(at).getTime() > 0;
}

function RunnerSpark({ coin, marks, line, live, minutes = [], className }: {
  coin: RunnerCoin; marks: Mark[]; line?: number; live?: { price: number; at: number }; minutes?: MinuteClose[]; className: string;
}) {
  const W = 480, H = 100, PAD = 10;
  const values = coin.spark;
  if (values.length < 2) return null;
  const last = values.length - 1;
  // After the last hourly close, the line continues through each closed minute to the live quote.
  // That stretch gets its own zone on the right so minutes stay readable next to ten days of hours.
  const recent: MinuteClose[] = minutes.filter(point => point.at > coin.asOfMs && point.at <= coin.asOfMs + LIVE_ZONE_MAX_MS);
  if (live && Number.isFinite(live.price) && live.price > 0 && live.at > (recent.at(-1)?.at ?? coin.asOfMs) &&
      live.at <= coin.asOfMs + LIVE_ZONE_MAX_MS) recent.push({ at: live.at, close: live.price });
  const zoneW = recent.length ? (W - 2 * PAD) * 0.16 : 0;
  const zoneMs = Math.max(HOUR_MS, (recent.at(-1)?.at ?? coin.asOfMs) - coin.asOfMs);
  const lo = Math.min(...values, line ?? Infinity, ...recent.map(point => point.close));
  const hi = Math.max(...values, ...recent.map(point => point.close));
  const x = (i: number) => PAD + (W - 2 * PAD - zoneW) * i / last;
  const xAt = (at: number) => x(last) + zoneW * Math.min(1, (at - coin.asOfMs) / zoneMs);
  const y = (v: number) => PAD + (H - 2 * PAD) * (1 - (v - lo) / (hi - lo || 1));
  const points = [...values.map((v, i) => [x(i), y(v)]), ...recent.map(point => [xAt(point.at), y(point.close)])];
  const path = points.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
  const endX = points.at(-1)![0];
  const index = (at: number) => Math.round((at - coin.sparkStartMs) / HOUR_MS);
  const now = recent.at(-1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`${base(coin.symbol)} 近 ${Math.round(values.length / 24)} 天小时收盘价${now ? `，现价 ${price(now.close)}` : ""}`}
      className={`my-1 block h-auto w-full ${className}`}>
      <path d={`${path}L${endX.toFixed(1)},${H}L${x(0)},${H}Z`} fill="currentColor" opacity={0.08} />
      <path d={path} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round" />
      {now ? <g data-live-price>
        <line x1={x(last)} x2={x(last)} y1={4} y2={H} stroke="currentColor" strokeWidth={1} opacity={0.25} />
        <text x={x(last) + 4} y={H - 4} fill="currentColor" fontSize={11} fontWeight={700} opacity={0.7}>实时</text>
        <circle cx={endX} cy={y(now.close)} r={4.5} fill="currentColor" stroke="var(--workspace-surface)" strokeWidth={1.5}>
          <title>{`现价 ${price(now.close)}`}</title>
        </circle>
      </g> : null}
      {line != null ? <g className="text-warning">
        <line x1={0} x2={W} y1={y(line)} y2={y(line)} stroke="currentColor" strokeDasharray="5 5" strokeWidth={1.2} />
        <text x={W - 4} y={Math.min(H - 2, y(line) + 15)} textAnchor="end" fill="currentColor" fontSize={13} fontWeight={700}>离场线</text>
      </g> : null}
      {marks.map(mark => {
        if (!hasMarketTime(mark.at)) return null;
        // A mark after the last hourly close (a 15-minute exit) sits in the live zone at its trigger price.
        const i = index(mark.at);
        const inLive = mark.at > coin.asOfMs && mark.price != null && zoneW > 0;
        if (!inLive && (i < 0 || i >= values.length)) return null;
        const cx = inLive ? xAt(mark.at) : x(i);
        const cy = y(inLive ? mark.price! : values[i]);
        return <g key={mark.label} className={mark.className}>
          <circle cx={cx} cy={cy} r={4} fill="currentColor" />
          <text x={Math.min(W - 18, Math.max(18, cx))} y={mark.below ? Math.min(H - 2, cy + 18) : Math.max(13, cy - 8)}
            textAnchor="middle" fill="currentColor" fontSize={13} fontWeight={700}>{mark.label}</text>
        </g>;
      })}
    </svg>
  );
}

function liveQuote(ticker?: Ticker) {
  return ticker ? { price: ticker.price, at: Date.parse(ticker.updatedAt) } : undefined;
}

function oiPeakNote(coin: RunnerCoin) {
  if (coin.stage === "exit") {
    return coin.strength === "medium"
      ? `触发时 OI 比本轮峰值低 ${RUNNER_RULES.oiOffPeakWarnPct}% 以上的中档撤退，回测基本打平；未回落的回测亏损`
      : "触发时持仓量（合约张数）比本轮起涨以来的峰值低多少";
  }
  return "持仓量（合约张数）比本轮起涨以来的峰值低多少；价格还在高位而 OI 已明显回落，说明有人在离场";
}

function CardMetrics({ coin, ticker, liquidation }: { coin: RunnerCoin; ticker?: Ticker; liquidation?: Liquidation | null }) {
  const offPeak = coin.oiOffPeakPct ?? null;
  return (
    <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-2 text-xs text-muted">
      <div className="flex gap-1" title="持仓量（合约张数）24 小时变化"><dt>OI 24h</dt><dd className={`font-semibold tabular-nums ${tone(coin.oi24Pct)}`}>{pct(coin.oi24Pct)}</dd></div>
      {coin.stage !== "watch" ? (
        <div className="flex gap-1" title={oiPeakNote(coin)} data-oi-off-peak>
          <dt>OI 较峰值</dt>
          <dd className={`font-semibold tabular-nums ${offPeak != null && offPeak >= RUNNER_RULES.oiOffPeakWarnPct ? "text-warning" : "text-foreground"}`}>
            {offPeak == null ? "—" : offPeak === 0 ? "峰值" : `-${offPeak.toFixed(1)}%`}</dd>
        </div>
      ) : null}
      <div className="flex gap-1"><dt>资金费率</dt><dd className={`font-semibold tabular-nums ${coin.funding != null && Math.abs(coin.funding) >= 0.0003 ? "text-warning" : "text-foreground"}`}>
        {coin.funding == null ? "—" : `${(coin.funding * 100).toFixed(3)}%`}</dd></div>
      <div className="flex gap-1" title="近 1 小时被强平的多头 / 空头仓位（币安强平推送，每秒最多一笔，偏低估）" data-liquidation>
        <dt>爆仓 1h</dt>
        <dd className="font-semibold tabular-nums text-foreground">{liquidation === undefined ? "—" : liquidation === null ? "数据不全"
          : <>多 <span className={liquidation.longUsdt > 0 ? "text-danger" : undefined}>{liquidation.longUsdt > 0 ? money(liquidation.longUsdt) : "0"}</span> · 空 <span className={liquidation.shortUsdt > 0 ? "text-success" : undefined}>{liquidation.shortUsdt > 0 ? money(liquidation.shortUsdt) : "0"}</span></>}</dd>
      </div>
      <div className="flex gap-1"><dt>24h 成交额</dt><dd className="font-semibold tabular-nums text-foreground">{money(ticker?.quoteVolume)}</dd></div>
      <div className="flex gap-1"><dt>市值</dt><dd className="font-semibold tabular-nums text-foreground">{money(ticker?.marketCapUsd)}</dd></div>
      <Link href={`/news?symbol=${encodeURIComponent(coin.symbol)}`} prefetch={false} aria-label={`打开 ${base(coin.symbol)} 实时 K 线`}
        className="ml-auto inline-flex items-center gap-0.5 font-semibold text-info hover:underline">
        实时 K 线 <ArrowUpRight aria-hidden className="size-3.5" />
      </Link>
    </dl>
  );
}

function CardHeader({ coin, ticker, pill, pillClass, tags }: { coin: RunnerCoin; ticker?: Ticker; pill: string; pillClass: string; tags?: ReactNode }) {
  const live = ticker?.price ?? coin.price;
  return (
    <header className="flex items-start justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SymbolLink symbol={coin.symbol} className="text-lg" />
        <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${pillClass}`}>{pill}</span>
        {tags}
      </div>
      <div className="shrink-0 text-right">
        <span className="block font-mono text-base font-extrabold tabular-nums text-foreground">{price(live)}</span>
        {ticker ? <span className={`text-xs font-bold tabular-nums ${tone(ticker.dayPct)}`} title="从新加坡时间（UTC+8）0 点起算">今日 {pct(ticker.dayPct)}</span> : null}
      </div>
    </header>
  );
}

/** A stage length for the pill: hours under a day, else whole days. */
function stageSpan(ms: number) {
  return ms >= 24 * HOUR_MS ? `${Math.round(ms / (24 * HOUR_MS))} 天` : `${Math.max(1, Math.round(ms / HOUR_MS))} 小时`;
}

function RunCard({ coin, ticker, minutes, liquidation, events = NO_EVENTS, nowMs, idPrefix = "" }: {
  coin: RunnerRunning; ticker?: Ticker; minutes?: MinuteClose[]; liquidation?: Liquidation | null; events?: readonly CalendarEvent[]; nowMs: number; idPrefix?: string;
}) {
  const live = ticker?.price ?? coin.price;
  const hasPeakTime = hasMarketTime(coin.peakAt);
  const drawdown = 100 * (1 - live / Math.max(coin.peak, live));
  // Topping is a display state: follow the live price so the pill agrees with the drawdown beside it.
  const topping = drawdown >= RUNNER_RULES.toppingDrawdownPct;
  let pill = topping ? "见顶迹象" : "主升中";
  if (hasPeakTime) {
    pill += ` · 上升 ${stageSpan(coin.peakAt - coin.baseAt)}`;
    if (topping) pill += ` · 见顶 ${stageSpan(Math.max(nowMs, coin.asOfMs) - coin.peakAt)}`;
  }
  const room = 100 * (1 - coin.trail / live);
  const position = Math.max(0, Math.min(100, 100 * (live - coin.trail) / (Math.max(coin.peak, live) - coin.trail || 1)));
  return (
    <li id={`${idPrefix}coin-${coin.symbol}`} data-symbol={coin.symbol} className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <CardHeader coin={coin} ticker={ticker} pill={pill}
        pillClass={topping ? "bg-warning-soft text-warning" : "bg-success-soft text-success"}
        tags={<>
          {coin.peakGainPct >= RUNNER_RULES.strongRunGainPct ? (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-bold text-accent"
              title={`本轮涨幅已达 +${RUNNER_RULES.strongRunGainPct}%。回测里这类主升表现更好，但属事后发现，正在用实盘数据验证`}>
              强主升 · 待验证
            </span>
          ) : null}
          <MacroEventTag events={events} atMs={coin.startedAt} />
        </>} />
      <p className="mt-1.5 text-[13px] text-muted">
        起涨 <b className="font-mono text-foreground">{price(coin.base)}</b> <span className="text-[11px]">{dateTimeFormatter.format(coin.baseAt)}</span>
        {" → "}现价 <b className="text-success">{pct(100 * (live / coin.base - 1), 0)}</b>
        {" · "}最高 <b className="text-foreground">{pct(coin.peakGainPct, 0)}</b>
        {" · "}距高点 <b className={drawdown >= 10 ? "text-warning" : "text-foreground"}>-{drawdown.toFixed(1)}%</b>
      </p>
      <RunnerSpark coin={coin} line={coin.trail} className="text-accent" live={liveQuote(ticker)} minutes={minutes} marks={[
        { at: coin.baseAt, label: "起涨", className: "text-info", below: true },
        { at: coin.peakAt, label: "高点", className: "text-accent" },
      ]} />
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11.5px] text-muted">
        <span>离场线 <b className="font-mono text-foreground">{price(coin.trail)}</b></span>
        {live < coin.trail
          ? <b className="text-danger">现价已跌破离场线，15 分钟收盘确认</b>
          : <span>还有 <b className="text-foreground">{room.toFixed(1)}%</b> 空间</span>}
        <span>
          高点 <b className="font-mono text-foreground">{price(coin.peak)}</b>
          {hasPeakTime ? (
            <>{" "}<time dateTime={new Date(coin.peakAt).toISOString()} className="text-[11px] tabular-nums whitespace-nowrap">{dateTimeFormatter.format(coin.peakAt)}</time></>
          ) : null}
        </span>
      </div>
      <div aria-hidden className="relative mt-1.5 h-2 rounded-full bg-linear-to-r from-warning/50 to-success/50">
        <span className="absolute -top-1 h-4 w-1 -translate-x-1/2 rounded bg-foreground" style={{ left: `${position}%` }} />
      </div>
      <CardMetrics coin={coin} ticker={ticker} liquidation={liquidation} />
    </li>
  );
}

function ExitCard({ coin, ticker, minutes, liquidation, events = NO_EVENTS, idPrefix = "" }: {
  coin: RunnerExit; ticker?: Ticker; minutes?: MinuteClose[]; liquidation?: Liquidation | null; events?: readonly CalendarEvent[]; idPrefix?: string;
}) {
  const live = ticker?.price ?? coin.price;
  const since = 100 * (live / coin.triggerPrice - 1);
  return (
    <li id={`${idPrefix}coin-${coin.symbol}`} data-symbol={coin.symbol} className="min-w-0 rounded-xl border border-danger/25 bg-workspace-surface p-4">
      <CardHeader coin={coin} ticker={ticker} pill={`庄撤退 · ${coin.strength === "strong" ? "强" : "中"}`} pillClass="bg-danger-soft text-danger"
        tags={<MacroEventTag events={events} atMs={coin.triggeredAt} />} />
      <p className="mt-1.5 text-[13px] text-muted">
        前期 <b className="text-success">{pct(coin.pumpPct, 0)}</b> <span className="font-mono text-[11px]">{price(coin.base)} → {price(coin.peak)}</span>
        {" · "}已从高点回撤 <b className="text-danger">-{(100 * (1 - live / coin.peak)).toFixed(1)}%</b>
      </p>
      <RunnerSpark coin={coin} className="text-danger" live={liveQuote(ticker)} minutes={minutes} marks={[
        { at: coin.peakAt, label: "高点", className: "text-accent" },
        { at: coin.triggeredAt, label: "破位", className: "text-danger", below: true, price: coin.triggerPrice },
      ]} />
      <p className="flex flex-wrap justify-between gap-x-3 gap-y-1 rounded-lg bg-workspace-surface-raised px-2.5 py-1.5 text-xs text-muted">
        <span>触发 <b className="text-foreground">{dateTimeFormatter.format(coin.triggeredAt)}</b> 跌破 12h 低点 @ <b className="font-mono text-foreground">{price(coin.triggerPrice)}</b></span>
        <span>触发后 <b className={tone(-since)}>{pct(since)}</b></span>
      </p>
      <p className="mt-1.5 text-[11.5px] text-muted">失效条件：收盘收复高点 {price(coin.peak)}</p>
      <CardMetrics coin={coin} ticker={ticker} liquidation={liquidation} />
    </li>
  );
}

function WatchRow({ coin, ticker, idPrefix = "" }: { coin: RunnerWatch; ticker?: Ticker; idPrefix?: string }) {
  return (
    <li id={`${idPrefix}coin-${coin.symbol}`} data-symbol={coin.symbol} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 py-2 text-sm">
      <SymbolLink symbol={coin.symbol} />
      <span className="text-xs text-muted">3 天 <b className="text-success">{pct(coin.gain3dPct, 0)}</b> · 连涨 3 天</span>
      <span className="font-mono tabular-nums text-foreground">{price(ticker?.price ?? coin.price)}</span>
    </li>
  );
}

function FlowRow({ wave }: { wave: AlertWave }) {
  const isSqueeze = wave.direction === "squeeze";
  const up = wave.direction === "up";
  const detail = isSqueeze
    ? [`轧空异动 L${wave.level}`, wave.count > 1 ? `${wave.count} 条合并` : null, "仅供观察，2026-11-06 至 2026-12-26 回测显示追多表现差"].filter(Boolean).join(" · ")
    : [`${up ? "急涨" : "急跌"} L${wave.level}`, wave.count > 1 ? `${wave.count} 条合并` : null].filter(Boolean).join(" · ");
  const badgeClass = isSqueeze || wave.choppy
    ? "bg-workspace-surface-raised text-foreground"
    : up
      ? "bg-success-soft text-success"
      : "bg-danger-soft text-danger";
  const badgeLabel = isSqueeze ? "轧空异动" : wave.choppy ? "多空反复" : up ? "急涨" : "急跌";
  return (
    <li className="grid grid-cols-[2.75rem_minmax(4rem,auto)_minmax(0,1fr)_auto] items-center gap-2 py-1.5 text-[13px]">
      <time dateTime={new Date(wave.lastAt).toISOString()} className="font-mono text-xs text-muted">{timeFormatter.format(wave.lastAt)}</time>
      <SymbolLink symbol={wave.symbol} />
      <span className="min-w-0 truncate text-xs text-muted">{detail}{wave.changePct != null ? <> · <span className={tone(wave.changePct)}>{pct(wave.changePct)}</span></> : null}</span>
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${badgeClass}`}>
        {badgeLabel}
      </span>
    </li>
  );
}

function Column({ label, dot, count, badge, rule, note, empty, more, children }: {
  label: string; dot: string; count: string; badge?: ReactNode; rule: string; note: ReactNode; empty: string; more?: ReactNode; children: ReactNode[];
}) {
  return (
    <section aria-label={label} className="min-w-0">
      <header className={`mb-1 flex items-baseline gap-2 ${badge ? "flex-wrap" : ""}`}>
        <span aria-hidden className={`size-2 shrink-0 self-center rounded-full ${dot}`} />
        <h2 className="text-base font-bold text-foreground">{label}</h2>
        <span className="text-xs font-semibold text-muted">{count}</span>
        {badge}
      </header>
      <p className="mb-2.5 text-xs text-muted">{rule}</p>
      {children.length ? <ul className="grid min-w-0 gap-3">{children}</ul>
        : <p className="rounded-xl border border-dashed border-line px-3 py-10 text-center text-sm text-muted">{empty}</p>}
      {more}
      <details className="mt-3 rounded-lg bg-workspace-surface px-3 py-2 text-xs text-muted">
        <summary className="cursor-pointer select-none font-medium text-muted hover:text-foreground">
          查看策略口径与回测说明
        </summary>
        <p className="mt-1.5 leading-relaxed">{note}</p>
      </details>
    </section>
  );
}

const earlyTradeLabels = { open: "模拟进行中", closed: "已平仓", incomplete: "数据不足" };

function EarlySignalRow({ signal }: { signal: EarlyData["signals"][number] }) {
  const { symbol, signalAt, entryPrice, change1hPct, volumeMultiple, f5, f7, currentPct, status } = signal;
  const metrics = [
    { label: "触发价", value: price(entryPrice), className: "font-mono" },
    { label: "1h 涨幅", value: pct(change1hPct), className: tone(change1hPct) },
    { label: "放量", value: volumeMultiple == null ? "—" : `${volumeMultiple.toFixed(1)} 倍` },
    { label: "主动买入", value: f5 == null ? "—" : `${(f5 * 100).toFixed(1)}%` },
    { label: "距30天高点", value: f7 == null ? "—" : pct(f7 * 100) },
    { label: "当前涨跌", value: pct(currentPct), className: tone(currentPct) },
    { label: "状态", value: earlyTradeLabels[status] },
  ];
  return (
    <li className="min-w-0 rounded-xl bg-workspace-surface px-3 py-2">
      <dl className="grid grid-cols-5 items-start gap-x-1.5 gap-y-2 text-[11px] leading-tight text-muted [overflow-wrap:anywhere] min-[1440px]:grid-cols-[1fr_1.25fr_repeat(7,minmax(0,1fr))]">
        <div className="min-w-0">
          <dt className="sr-only">币</dt>
          <dd><SymbolLink symbol={symbol} /></dd>
        </div>
        <div className="col-span-2 min-w-0 min-[1440px]:col-span-1">
          <dt className="sr-only">信号时间</dt>
          <dd><time className="tabular-nums" dateTime={new Date(signalAt).toISOString()}>{dateTimeFormatter.format(signalAt)}</time></dd>
        </div>
        {metrics.map(({ label, value, className }) => (
          <div key={label} className="min-w-0">
            <dt>{label}</dt>
            <dd className={`font-semibold tabular-nums ${className ?? "text-foreground"}`}>{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

function EarlyColumn({ early, scorecard }: { early: EarlyData; scorecard?: BoardLive }) {
  const { signals, stats, pushStatus, backtest } = early;
  const verdict = scorecardObservationVerdict(scorecard);
  const badge = pushStatus === "braked" ? { label: "观察 · 已自动停推", tone: "bg-warning-soft text-warning" }
    : pushStatus === "on" ? { label: "观察 · 推送中", tone: "bg-workspace-surface-raised text-muted" }
      : { label: "观察 · 未推送", tone: "bg-workspace-surface-raised text-muted" };
  return (
    <Column label="起涨点" dot="bg-accent" count={`近 72 小时 ${signals.length} 个`}
      badge={<span className={`ml-auto shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${badge.tone}`}>{badge.label}</span>}
      rule={`仅作展示和复盘（${verdict}）。突破 24 小时高点、1 小时涨 ≥3%、放量 ≥3 倍，且离 30 天高点 ≤8.6%、主动买入 ≥55.5%。`}
      empty="近 72 小时没有起涨点信号"
      note={<>{verdict}（实盘已平仓 {stats.closedTrades} 笔、盈亏比 {stats.profitFactor?.toFixed(2) ?? "—"}，模拟进行中 {stats.openTrades} 笔）。仅作展示和复盘，不作为买入依据；模拟结算采用 −15% 止损与最高收盘回撤 25% 规则。回测 5–11 月：验证段 {backtest.validation.trades} 笔、盈亏比 {backtest.validation.profitFactor.toFixed(2)}，全样本 {backtest.full.trades} 笔、{backtest.full.profitFactor.toFixed(2)}。</>}>
      {[...signals].sort((a, b) => b.signalAt - a.signalAt).map(signal => (
        <EarlySignalRow key={`${signal.symbol}:${signal.signalAt}`} signal={signal} />
      ))}
    </Column>
  );
}

export function MarketRunnerBoard({ initialData }: { initialData: RunnerBoardPayload }) {
  const [data, setData] = useState(initialData);
  const [nowMs, setNowMs] = useState(() => Date.parse(initialData.generatedAt));
  const [connection, setConnection] = useState<"live" | "retrying">("live");
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/market-runners", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const next = (await response.json()) as RunnerBoardPayload;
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
      pending = window.setTimeout(() => {
        pending = 0;
        lastLoad = Date.now();
        void load();
      }, wait);
    };
    const poll = window.setInterval(throttled, 60_000);
    const clock = window.setInterval(() => setNowMs(Date.now()), 30_000);
    const stream = new EventSource("/api/market-alerts/stream?updates=revision");
    stream.addEventListener("market-alerts-snapshot", throttled);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(clock);
      window.clearTimeout(pending);
      stream.close();
    };
  }, [load]);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1440px)");
    const scrollToHash = (rawHash?: string) => {
      const h = rawHash ?? window.location.hash;
      let decoded = h;
      try { decoded = decodeURIComponent(h); } catch { /* keep raw */ }
      const match = /^#coin-(.+)$/.exec(decoded);
      if (!match) return;
      const scope = mq.matches ? "[data-wide-layout]" : "[data-narrow-layout]";
      const target = document.querySelector(`${scope} [data-symbol="${CSS.escape(match[1])}"]`);
      if (target instanceof HTMLElement) target.scrollIntoView({ block: "center" });
    };
    const onHash = () => scrollToHash();
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href*="#coin-"]');
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      const hashIdx = href.indexOf("#coin-");
      if (hashIdx >= 0) window.setTimeout(() => scrollToHash(href.slice(hashIdx)), 0);
    };
    scrollToHash();
    window.addEventListener("hashchange", onHash);
    mq.addEventListener("change", onHash);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("hashchange", onHash);
      mq.removeEventListener("change", onHash);
      document.removeEventListener("click", onClick);
    };
  }, []);

  const refreshNow = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const tickers = useMemo(() => new Map(data.tickers.map(ticker => [ticker.symbol, ticker])), [data.tickers]);
  // The newest quote among the board's coins, not the time the board was read: a refresh with no new
  // quotes leaves it unchanged.
  const quoteAt = data.tickers.reduce((latest, ticker) => Math.max(latest, Date.parse(ticker.updatedAt) || 0), 0);
  const coins = data.runners?.coins ?? [];
  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;
  const matchesCoin = (symbol: string) => matchesSymbolQuery(searchQuery, [symbol, base(symbol)]);
  const allRunning = coins.filter((coin): coin is RunnerRunning => coin.stage === "running" || coin.stage === "topping");
  const allExits = coins.filter((coin): coin is RunnerExit => coin.stage === "exit");
  const allWatch = coins.filter((coin): coin is RunnerWatch => coin.stage === "watch");
  const running = hasSearch ? allRunning.filter(coin => matchesCoin(coin.symbol)) : allRunning;
  const exits = hasSearch ? allExits.filter(coin => matchesCoin(coin.symbol)) : allExits;
  const watch = hasSearch ? allWatch.filter(coin => matchesCoin(coin.symbol)) : allWatch;
  const flowWaves = hasSearch ? data.flow.waves.filter(wave => matchesCoin(wave.symbol)) : data.flow.waves;
  const flowTotal = hasSearch ? flowWaves.length : data.flow.total;
  const flowAlerts = hasSearch ? flowWaves.reduce((sum, wave) => sum + wave.count, 0) : data.flow.alerts;
  const early = data.early && hasSearch
    ? { ...data.early, signals: data.early.signals.filter(signal => matchesCoin(signal.symbol)) } : data.early;
  const matchedTotal = running.length + exits.length + watch.length + flowWaves.length + (early?.signals.length ?? 0);
  const { online, total } = getBoardWorkerHealth(data.health, "crypto", nowMs);
  const computedAt = data.runners ? Date.parse(data.runners.computedAt) : NaN;
  const stale = !data.runners || nowMs - computedAt > RUNNERS_STALE_MS;
  const R = RUNNER_RULES, B = RUNNER_BACKTEST;
  // null while the liquidation stream has gaps; undefined from an older API response.
  const events = data.context?.calendar.events ?? NO_EVENTS;
  const liquidationOf = (symbol: string) => (data.liquidations === undefined ? undefined : data.liquidations === null ? null : data.liquidations[symbol]);

  const observeBadge = <span className="ml-auto shrink-0 rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[11px] font-semibold text-muted">观察</span>;
  const runVerdict = scorecardObservationVerdict(data.scorecard?.run);
  const watchVerdict = scorecardObservationVerdict(data.scorecard?.watch);
  const exitStrongVerdict = scorecardObservationVerdict(data.scorecard?.exitStrong);
  const exitMediumVerdict = scorecardObservationVerdict(data.scorecard?.exitMedium);
  const renderRunColumn = (idPrefix = "") => (
    <Column label="主升中" dot="bg-success" count={`${running.length} 个 · 按涨幅排序`} badge={observeBadge}
      rule={`仅作阶段展示与复盘（${runVerdict}）。15 分钟收盘跌破离场线（最高小时收盘价回撤 ${R.trailPct}%）结束阶段；距高点回撤 ≥${R.toppingDrawdownPct}% 标「见顶迹象」。`}
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的主升币种` : "当前没有处于主升段的币"}
      more={!hasSearch && running.length > RUN_CARD_LIMIT ? <button type="button" aria-expanded={showAllRuns} onClick={() => setShowAllRuns(value => !value)}
        className="mt-3 w-full rounded-lg border border-line bg-workspace-surface px-3 py-2 text-xs font-medium text-muted hover:text-foreground">
        {showAllRuns ? "收起" : `显示全部 ${running.length} 个`}
      </button> : null}
      note={<>{runVerdict}（{liveSummaryText(data.scorecard?.run)}）。只作观察，不是买点；离场线是阶段参考，不是预测。回测 {B.coins} 个合约胜率约 <b className="text-foreground">{B.run.winRatePct}%</b>，平均每笔 {pct(B.run.meanPct)}，盈亏比 {B.run.profitFactor}。</>}>
      {(hasSearch || showAllRuns ? running : running.slice(0, RUN_CARD_LIMIT)).map(coin => <RunCard key={coin.symbol} nowMs={nowMs} coin={coin} ticker={tickers.get(coin.symbol)} minutes={data.minutes?.[coin.symbol]} liquidation={liquidationOf(coin.symbol)} events={events} idPrefix={idPrefix} />)}
    </Column>
  );
  const renderWatchSection = (idPrefix = "", compactEmpty = false) => compactEmpty && !watch.length ? (
    <section aria-label="启动观察" className="flex min-w-0 items-center justify-between gap-2 rounded-xl bg-workspace-surface px-4 py-2.5 text-xs">
      <span className="font-bold text-foreground">启动观察 <span className="ml-1 font-normal text-muted">· 0 个（{hasSearch ? `没有匹配「${trimmedQuery}」的观察币种` : `当前没有连续 3 天收高且 3 天涨幅 ≥${R.watchGainPct}% 的币`}）</span></span>
      <span className="text-muted">观察 · {watchVerdict}</span>
    </section>
  ) : (
    <section aria-label="启动观察" className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <header className="mb-1 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-bold text-foreground">启动观察</h2>
        <span className="rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[11px] font-semibold text-muted">观察</span>
        <span className="ml-auto text-xs text-muted">{watchVerdict}（{liveSummaryText(data.scorecard?.watch)}）</span>
      </header>
      {watch.length ? <ul className="divide-y divide-line">{watch.map(coin => <WatchRow key={coin.symbol} coin={coin} ticker={tickers.get(coin.symbol)} idPrefix={idPrefix} />)}</ul>
        : <p className="py-6 text-center text-xs text-muted">{hasSearch ? `没有匹配「${trimmedQuery}」的观察币种` : `当前没有连续 3 天收高且 3 天涨幅 ≥${R.watchGainPct}% 的币`}</p>}
    </section>
  );
  const renderExitColumn = (idPrefix = "") => (
    <Column label="庄撤退" dot="bg-danger" count={`${exits.length} 个 · ${R.exitShowHours} 小时内触发`} badge={observeBadge}
      rule={`仅作展示和复盘。前期涨幅 ≥${R.exitPumpPct}%，15 分钟收盘从高点回撤 ≥${R.exitDrawdownPct}% 并跌破前 ${R.exitBreakHours} 小时收盘低点（前期 ≥${R.exitStrongPumpPct}% 标「强」）。`}
      empty={hasSearch ? `没有匹配「${trimmedQuery}」的撤退币种` : "当前没有大涨后破位的币"}
      note={<>强档：{exitStrongVerdict}（{liveSummaryText(data.scorecard?.exitStrong)}）；中档：{exitMediumVerdict}（{liveSummaryText(data.scorecard?.exitMedium)}）。仅作价格结构破坏展示与复盘，不作为卖出或做空依据。回测参考：强档 {B.exitStrong.winRatePct}%、盈亏比 {B.exitStrong.profitFactor}；中档 {B.exitMedium.winRatePct}%、盈亏比 {B.exitMedium.profitFactor}。</>}>
      {exits.map(coin => <ExitCard key={coin.symbol} coin={coin} ticker={tickers.get(coin.symbol)} minutes={data.minutes?.[coin.symbol]} liquidation={liquidationOf(coin.symbol)} events={events} idPrefix={idPrefix} />)}
    </Column>
  );
  const flowSection = (
    <section aria-label="实时异动流" className="min-w-0">
      <details open={flowOpen} onToggle={event => setFlowOpen(event.currentTarget.open)} className="group rounded-xl bg-workspace-surface p-4">
        <summary className="flex cursor-pointer list-none items-baseline justify-between gap-2">
          <span className="text-sm font-bold text-foreground">实时异动流 <span className="ml-1 text-xs font-normal text-muted group-open:hidden">展开</span></span>
          <span className="text-xs text-muted">24h {flowTotal} 波 · 原始 {flowAlerts} 条预警</span>
        </summary>
        <p className="mt-1 text-xs text-muted">分钟级暴涨暴跌与轧空异动，同一波升级合并为一条。轧空异动仅供观察，2026-11-06 至 2026-12-26 回测显示追多表现差；它们是原始信号，不是买卖点。</p>
        {flowWaves.length ? <ol className="mt-1 divide-y divide-line">{flowWaves.map(wave => <FlowRow key={wave.id} wave={wave} />)}</ol>
          : <p className="py-6 text-center text-xs text-muted">{hasSearch ? `24 小时内没有匹配「${trimmedQuery}」的预警` : "24 小时内没有预警"}</p>}
      </details>
    </section>
  );

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
        <span className={`inline-block size-2 rounded-full ${connection === "live" && online === total && !stale ? "bg-success" : "bg-warning"}`} />
        <span>行情 {online}/{total} 在线</span>
        <span data-quote-time>· <FreshnessBadge label="报价" atMs={quoteAt || null} nowMs={nowMs} warnMs={QUOTES_LATE_MS} staleMs={QUOTES_STALE_MS} /></span>
        <span>· <FreshnessBadge label="阶段" atMs={data.runners ? computedAt : null} nowMs={nowMs} warnMs={RUNNERS_LATE_MS}
          staleMs={RUNNERS_STALE_MS} empty="尚未计算，等待下一个整点" />{data.runners ? " · 整点重算，离场与撤退每 15 分钟确认" : null}</span>
        {data.runners ? <span>· 覆盖 {data.runners.universe} 个合约</span> : null}
        {connection === "retrying" ? <span className="text-warning">· 连接重试中</span> : null}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <SymbolSearchInput
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder="搜索币种，如 BTC、PEPE"
          ariaLabel="搜索币异动币种"
          matchSummary={hasSearch ? (matchedTotal ? `匹配 ${matchedTotal} 项` : "无匹配") : null}
        />
        <button type="button" onClick={refreshNow} disabled={refreshing} aria-label="刷新行情"
          className="inline-flex items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3 py-1.5 text-xs font-semibold text-foreground hover:border-accent disabled:opacity-60">
          <RefreshCw aria-hidden className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "刷新中" : "刷新"}
        </button>
      </div>
      </div>

      <div data-wide-layout className="hidden min-w-0 grid-cols-[280px_minmax(0,1fr)_300px] items-start gap-3 min-[1440px]:!grid">
        {data.context ? (
          <aside className="sticky top-[4.5rem] max-h-[calc(100vh-5.5rem)] min-w-0 overflow-y-auto">
            <EventCalendarStrip calendar={data.context.calendar} nowMs={nowMs} market="crypto" rail />
          </aside>
        ) : null}

        <div className="grid min-w-0 gap-3">
          <div data-wide-compact-bar className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-workspace-surface px-4 py-2.5 text-xs tabular-nums">
            <div className="flex flex-wrap items-center gap-4">
              <span className="text-muted">主升中 <b className="ml-0.5 text-sm text-success">{running.length}</b></span>
              <span className="text-muted">庄撤退 <b className="ml-0.5 text-sm text-danger">{exits.length}</b></span>
              <span className="text-muted">启动观察 <b className="ml-0.5 text-sm text-foreground">{watch.length}</b></span>
              {early ? <span className="text-muted">起涨点 <b className="ml-0.5 text-sm text-accent">{early.signals.length}</b></span> : null}
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <Link href="/review" className="text-muted hover:text-foreground">
                主升 · 胜率 回测/实盘 <b className="ml-0.5 text-foreground">{B.run.winRatePct}%/{liveWinRate(data.scorecard?.run)}</b>
              </Link>
              <Link href="/review" className="text-muted hover:text-foreground">
                强撤退 · 胜率 回测/实盘 <b className="ml-0.5 text-foreground">{B.exitStrong.winRatePct}%/{liveWinRate(data.scorecard?.exitStrong)}</b>
              </Link>
            </div>
          </div>

          {!early && !watch.length ? renderWatchSection("wide-", true) : null}

          <div className="grid min-w-0 grid-cols-2 items-start gap-3">
            {renderRunColumn("wide-")}
            <div className="grid min-w-0 gap-3">
              {early ? <EarlyColumn early={early} scorecard={data.scorecard?.early} /> : null}
              {early && !watch.length ? renderWatchSection("wide-", true) : null}
              {watch.length ? renderWatchSection("wide-", false) : null}
              {renderExitColumn("wide-")}
              {flowSection}
            </div>
          </div>
        </div>

        {data.context ? (
          <aside className="sticky top-[4.5rem] max-h-[calc(100vh-5.5rem)] min-w-0 overflow-y-auto">
            <MarketTemperatureStrip temperature={data.context.temperature} nowMs={nowMs} rail />
          </aside>
        ) : null}
      </div>

      <div data-narrow-layout className="grid min-w-0 gap-3 min-[1440px]:!hidden">
        {data.context ? (
          <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <MarketTemperatureStrip temperature={data.context.temperature} nowMs={nowMs} />
            <EventCalendarStrip calendar={data.context.calendar} nowMs={nowMs} market="crypto" />
          </div>
        ) : null}

        <KpiStrip label="妖币雷达概览" columns={early ? "xl:grid-cols-6" : undefined}>
          {early ? <KpiTile label="起涨点" value={early.signals.length} valueClassName="text-accent" hint="近 72 小时" /> : null}
          <KpiTile label="主升中" value={running.length} valueClassName="text-success" hint={`7 天 ≥+${R.runGainPct}% 且贴近高点`} />
          <KpiTile label="庄撤退" value={exits.length} valueClassName="text-danger" hint={`涨 ≥${R.exitPumpPct}% 后回撤 ≥${R.exitDrawdownPct}% 破位`} />
          <KpiTile label="启动观察" value={watch.length} hint={`连续 3 天收高 · 3 天 ≥+${R.watchGainPct}%`} />
          <KpiTile label="主升 · 胜率 回测/实盘" href="/review" value={<>{B.run.winRatePct}%<span className="px-1 text-muted">/</span>{liveWinRate(data.scorecard?.run)}</>}
            hint={liveHint(data.scorecard?.run, B.run.profitFactor)} />
          <KpiTile label="强撤退 · 胜率 回测/实盘" href="/review" value={<>{B.exitStrong.winRatePct}%<span className="px-1 text-muted">/</span>{liveWinRate(data.scorecard?.exitStrong)}</>}
            hint={liveHint(data.scorecard?.exitStrong, B.exitStrong.profitFactor)} />
        </KpiStrip>

        {early ? <EarlyColumn early={early} scorecard={data.scorecard?.early} /> : null}

        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
          {renderRunColumn()}
          <div className="grid min-w-0 gap-4">
            {renderWatchSection()}
            {renderExitColumn()}
            {flowSection}
          </div>
        </div>
      </div>
    </div>
  );
}
