"use client";

// Shared freshness badge, the market temperature strip and the event tags for the alert boards
// (the calendar itself is event-calendar.tsx).
import { useEffect, useState, type ReactNode } from "react";
import { earningsWhen } from "@/lib/calendar-display";
import { earningsFor, macroEventsNear, type CalendarEvent, type CalendarSource } from "@/lib/market-calendar";
import type { MarketContextView } from "@/lib/market-context-view";
import { REGIME_RESEARCH, TEMPERATURE_RULES } from "@/lib/market-temperature";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
const dayTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
});
const shanghaiDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" });

export function ageText(ms: number) {
  if (!Number.isFinite(ms)) return "—";
  if (ms < MINUTE_MS) return "刚刚";
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)} 分钟前`;
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)} 小时前`;
  return `${Math.floor(ms / DAY_MS)} 天前`;
}

/** A clock for age labels: starts at `initialMs` (the server's time, so hydration matches) and ticks. */
export function useNow(intervalMs = 30_000, initialMs?: number) {
  const [nowMs, setNowMs] = useState(() => initialMs ?? Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return nowMs;
}

export type FreshnessLevel = "fresh" | "late" | "stale" | "missing";
export function freshnessLevel(atMs: number | null | undefined, nowMs: number, warnMs: number, staleMs: number): FreshnessLevel {
  if (atMs == null || !Number.isFinite(atMs)) return "missing";
  const age = nowMs - atMs;
  return age > staleMs ? "stale" : age > warnMs ? "late" : "fresh";
}

const LEVEL_STYLE: Record<FreshnessLevel, { dot: string; text: string; hint: string }> = {
  fresh: { dot: "bg-success", text: "", hint: "数据正常" },
  late: { dot: "bg-warning", text: "text-warning", hint: "比平时晚" },
  stale: { dot: "bg-danger", text: "text-danger", hint: "数据已过期" },
  missing: { dot: "bg-danger", text: "text-danger", hint: "还没有数据" },
};

/**
 * "label 14:05 · 3 分钟前" with a dot: green while fresh, yellow after `warnMs`, red after `staleMs`.
 * `failed` adds a note when the last refresh attempt failed and the shown value is the previous one.
 */
export function FreshnessBadge({ label, atMs, nowMs, warnMs, staleMs, failed, empty = "尚无数据" }: {
  label: string; atMs: number | null | undefined; nowMs: number; warnMs: number; staleMs: number; failed?: boolean; empty?: string;
}) {
  const level = freshnessLevel(atMs, nowMs, warnMs, staleMs);
  const style = LEVEL_STYLE[level];
  const sameDay = atMs != null && Number.isFinite(atMs) && shanghaiDate.format(atMs) === shanghaiDate.format(nowMs);
  return (
    <span data-freshness={level} data-freshness-label={label} title={`${label}：${style.hint}${failed ? "，上次刷新失败" : ""}`}
      className={`inline-flex items-center gap-1 whitespace-nowrap ${style.text}`}>
      <span aria-hidden className={`inline-block size-1.5 rounded-full ${style.dot}`} />
      {label}{" "}
      {level === "missing" ? empty : <>
        <time dateTime={new Date(atMs!).toISOString()} className="font-mono tabular-nums">{(sameDay ? timeFormatter : dayTimeFormatter).format(atMs!)}</time>
        {" "}<span>· {ageText(nowMs - atMs!)}</span>
      </>}
      {failed ? <>{" "}<span className="text-warning">· 刷新失败</span></> : null}
    </span>
  );
}

const signed = (value: number | null | undefined, digits = 1) =>
  value == null || !Number.isFinite(value) ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
const tone = (value: number | null | undefined) => (value == null || !Number.isFinite(value) || value === 0 ? "text-muted" : value > 0 ? "text-success" : "text-danger");
const usd = (value: number) => `$${value.toLocaleString("en-US", { maximumFractionDigits: value >= 1000 ? 0 : 2 })}`;

function Tile({ label, value, children, data }: { label: string; value: ReactNode; children: ReactNode; data: string }) {
  return (
    <div data-temperature={data} className="min-w-0 rounded-lg bg-workspace-surface-raised px-3 py-2">
      <div className="text-[11px] font-semibold text-muted">{label}</div>
      <div className="font-mono text-base font-extrabold tabular-nums text-foreground">{value}</div>
      <div className="mt-0.5 text-[11.5px] text-muted">{children}</div>
    </div>
  );
}

function vsAverage(price: number, average: number | null, days: number) {
  if (average === null) return <span>{days} 日线数据不足</span>;
  const gap = 100 * (price / average - 1);
  return <span>{days} 日线{gap >= 0 ? "上方" : "下方"} <b className={tone(gap)}>{signed(gap)}</b></span>;
}

/** BTC trend, breadth and dominance. Background only; no "risk-on/off" verdict (see REGIME_RESEARCH). */
export function MarketTemperatureStrip({ temperature, nowMs, rail }: { temperature: MarketContextView["temperature"]; nowMs: number; rail?: boolean }) {
  const t = temperature?.value ?? null;
  const R = REGIME_RESEARCH;
  return (
    <section aria-label="市场温度" data-market-temperature className="min-w-0 rounded-xl bg-workspace-surface p-3">
      <header className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm font-bold text-foreground">市场温度</h2>
        <span className="text-[11px] text-muted">
          <FreshnessBadge label="数据" atMs={t ? t.hourMs + HOUR_MS : null} nowMs={nowMs} warnMs={TEMPERATURE_RULES.warnMs}
            staleMs={TEMPERATURE_RULES.staleMs} failed={Boolean(temperature?.error)} empty="等待下一个整点计算" />
        </span>
      </header>
      {t ? (
        <div className={`grid gap-2 ${rail ? "grid-cols-1" : "sm:grid-cols-3"}`}>
          <Tile data="btc" label="BTC 趋势" value={t.btc ? usd(t.btc.price) : "—"}>
            {t.btc ? <>
              {vsAverage(t.btc.price, t.btc.sma50, TEMPERATURE_RULES.smaDays)} · {vsAverage(t.btc.price, t.btc.sma20, TEMPERATURE_RULES.shortSmaDays)}
              <br /><span title="滚动 24 小时，不按新加坡 0 点">滚动 24h</span> <b className={tone(t.btc.change24hPct)}>{signed(t.btc.change24hPct)}</b> · 7 天 <b className={tone(t.btc.change7dPct)}>{signed(t.btc.change7dPct)}</b>
            </> : "BTC K 线暂缺"}
          </Tile>
          <Tile data="breadth" label="山寨普涨度 · 7 天" value={t.breadth ? `${t.breadth.pct7d.toFixed(0)}%` : "—"}>
            {t.breadth ? <>
              <span title="24h 成交额 ≥500 万 USDT 的永续合约，不含 BTC、ETH 和稳定币">{t.breadth.coins} 个合约中 {t.breadth.up7d} 个高于 7 天前</span>
              <br /><span title="滚动 24 小时，不按新加坡 0 点">滚动 24h</span> 上涨 <b className="text-foreground">{t.breadth.pct24h.toFixed(0)}%</b>（{t.breadth.up24h}/{t.breadth.coins24h}）
            </> : `少于 ${TEMPERATURE_RULES.minBreadthCoins} 个合约有 7 天数据`}
          </Tile>
          <Tile data="dominance" label="BTC 市占率" value={t.dominance ? `${t.dominance.btcPct.toFixed(1)}%` : "—"}>
            {t.dominance ? <>
              <span title="滚动 24 小时，不按新加坡 0 点">滚动 24h</span> <b className={tone(t.dominance.btcChange24hPct)}>{signed(t.dominance.btcChange24hPct, 2)}</b>
              {t.dominance.ethPct != null ? <> · ETH {t.dominance.ethPct.toFixed(1)}%</> : null}
              <br />CoinMarketCap · {timeFormatter.format(Date.parse(t.dominance.updatedAt))}
            </> : "CoinMarketCap 暂时不可用"}
          </Tile>
        </div>
      ) : <p className="py-3 text-center text-xs text-muted">市场温度尚未计算，整点后几分钟更新</p>}
      <p className="mt-2 text-[11px] text-muted">
        只作背景，不是买卖信号。回测里，BTC 在 50 日线上方时主升盈亏比 5–8 月 {R.run.firstHalf.above}（下方 {R.run.firstHalf.below}），
        9–11 月 {R.run.validation.above}（下方 {R.run.validation.below}），两段方向相反；普涨度也一样。所以不据此调整信号。
      </p>
    </section>
  );
}

/** "CPI 前后触发": a macro release within 12 hours of the signal. */
export function MacroEventTag({ events, atMs }: { events: readonly CalendarEvent[]; atMs: number }) {
  const near = macroEventsNear(events, atMs);
  if (!near.length) return null;
  const labels = [...new Set(near.map(event => event.title))].join("、");
  return (
    <span data-event-tag="macro" title={`信号前后 12 小时内有 ${labels}，波动可能来自宏观数据而不是币本身`}
      className="rounded-full bg-info-soft px-2 py-0.5 text-[11px] font-bold text-info">{labels} 前后触发</span>
  );
}

/** Upcoming earnings (within 7 days) or a release in the last three days. */
export function EarningsTag({ events, symbol, nowMs }: { events: readonly CalendarEvent[]; symbol: string; nowMs: number }) {
  const event = earningsFor(events, symbol, nowMs);
  if (!event) return null;
  const past = event.atMs <= nowMs;
  const soon = !past && event.atMs - nowMs <= 3 * DAY_MS;
  return (
    <span data-event-tag="earnings" title={past ? "刚发布财报，跳空和波动可能来自财报" : "财报前后波动和跳空会放大"}
      className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${soon ? "bg-warning-soft text-warning" : "bg-info-soft text-info"}`}>
      {past ? `${earningsWhen(event).date} 已发财报` : `财报 ${earningsWhen(event).date} ${earningsWhen(event).time}`}
    </span>
  );
}

export type { CalendarSource };
