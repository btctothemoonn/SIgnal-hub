"use client";

import { FreshnessBadge } from "@/components/market-context";
import {
  CALENDAR_ZONE_LABEL, calendarItems, calendarWeeks, countdown, dayKey, dayLabel, formatTime, nextUp, upcomingItems,
  type CalendarItem, type CalendarTicker,
} from "@/lib/calendar-display";
import { holdingLabel, type EquityHolding, type EquityHoldings } from "@/lib/equity-holdings";
import { CALENDAR_RULES } from "@/lib/market-calendar";
import type { MarketContextView } from "@/lib/market-context-view";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The holding monitor scans every few minutes; Tiger's worker about hourly. */
const HOLDINGS_LATE_MS = 30 * 60_000;
const HOLDINGS_STALE_MS = 6 * HOUR_MS;

const KIND_STYLE: Record<CalendarItem["kind"], string> = {
  fomc: "bg-danger-soft text-danger",
  macro: "bg-info-soft text-info",
  earnings: "bg-workspace-surface-raised text-foreground",
};

function mineStyle(item: CalendarItem) {
  if (item.mine === "held") return "bg-warning-soft shadow-[inset_3px_0_0_var(--color-warning)]";
  if (item.mine === "related") return "shadow-[inset_3px_0_0_color-mix(in_oklab,var(--color-warning)_55%,transparent)]";
  return "";
}

/** 「AVGO：SOXL 成分股」 for the line under an earnings row. */
function relationText(tickers: readonly CalendarTicker[]) {
  return tickers.flatMap(t => [
    ...(t.held.length ? [`${t.ticker} 持仓 ${t.held.map(holdingLabel).join("、")}`] : []),
    ...(t.relations.length ? [`${t.ticker}：${t.relations.map(r => `${r.heldName} ${r.reason}`).join("、")}`] : []),
  ]).join(" · ");
}

function Tickers({ tickers }: { tickers: readonly CalendarTicker[] }) {
  return (
    <>
      {tickers.map((t, index) => (
        <span key={t.ticker}>
          {index ? <span className="font-normal text-muted">、</span> : null}
          <span data-ticker-mine={t.held.length ? "held" : t.relations.length ? "related" : undefined}
            className={t.held.length ? "font-extrabold text-warning" : t.relations.length ? "font-bold text-warning" : "font-bold"}>{t.ticker}</span>
        </span>
      ))}
    </>
  );
}

function itemSub(item: CalendarItem) {
  if (item.kind !== "earnings") return item.detail;
  const when = item.range ? `${item.session} ${item.range}` : item.session;
  const mine = relationText(item.tickers);
  return [when, mine].filter(Boolean).join(" · ");
}

/** One release as a row: compact grid cells show the time inline; the timeline shows it in its gutter. */
function ItemRow({ item, nowMs, compact, showCountdown }: { item: CalendarItem; nowMs: number; compact?: boolean; showCountdown?: boolean }) {
  const sub = itemSub(item);
  const past = item.untilMs < nowMs;
  return (
    <div data-calendar-event={item.kind} data-mine={item.mine ?? undefined}
      className={`min-w-0 ${compact ? "rounded px-1 py-0.5 text-[11px] leading-tight" : "rounded-md px-1.5 py-1 text-[12px] leading-snug"} ${KIND_STYLE[item.kind]} ${mineStyle(item)} ${past ? "opacity-50" : ""}`}>
      <div className={`flex min-w-0 items-baseline ${compact ? "gap-1" : "gap-1.5"}`}>
        {compact ? <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-80">{item.time}</span> : null}
        <span className={`min-w-0 font-bold ${compact ? "truncate" : ""}`}>
          {item.kind === "earnings" ? <><Tickers tickers={item.tickers} /><span className="ml-1 font-normal text-muted">财报</span></> : item.title}
        </span>
      </div>
      {sub ? <span className={`block text-muted ${compact ? "truncate text-[9.5px] leading-tight" : "text-[10.5px]"}`} title={sub}>{sub}</span> : null}
      {showCountdown ? <span data-countdown className={`block text-[10.5px] font-bold ${item.atMs - nowMs <= DAY_MS ? "text-warning" : "text-muted"}`}>{countdown(item.atMs - nowMs)}</span> : null}
    </div>
  );
}

export type HoldingQuotes = ReadonlyMap<string, { price: number | null; changePct: number | null }>;

function quotePrice(value: number) {
  return value >= 100 ? value.toFixed(2) : value >= 1 ? value.toFixed(3) : Number(value.toPrecision(4)).toString();
}

/** Price and today's change of the held name (the underlying for a leveraged product), right of its name. */
function HoldingQuote({ quote }: { quote?: { price: number | null; changePct: number | null } }) {
  if (!quote || quote.price == null || !(quote.price > 0)) return null;
  const pct = quote.changePct;
  const tone = pct == null || pct === 0 ? "text-muted" : pct > 0 ? "text-success" : "text-danger";
  return (
    <span data-holding-quote className="ml-auto flex items-baseline gap-1.5 tabular-nums">
      <b className="font-mono text-[12.5px] text-foreground">{quotePrice(quote.price)}</b>
      {pct != null && Number.isFinite(pct) ? <b className={`text-[12px] ${tone}`}>{pct >= 0 ? "+" : ""}{pct.toFixed(1)}%</b> : null}
    </span>
  );
}

function HoldingsStrip({ holdings, items, nowMs, railOnWide, hideOnWide, quotes }: { holdings: EquityHoldings; items: readonly CalendarItem[]; nowMs: number; railOnWide?: boolean; hideOnWide?: boolean; quotes?: HoldingQuotes }) {
  const byTicker = new Map<string, EquityHolding[]>();
  for (const h of holdings.positions) byTicker.set(h.ticker, [...(byTicker.get(h.ticker) ?? []), h]);
  const ahead = upcomingItems(items, nowMs);
  const macro = ahead.filter(item => item.kind !== "earnings" && item.atMs - nowMs <= 7 * DAY_MS).slice(0, 3);
  return (
    <div data-holdings-strip className={`mb-2 grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2 sm:flex sm:flex-wrap ${railOnWide ? "min-[1440px]:grid min-[1440px]:grid-cols-1" : ""} ${hideOnWide ? "min-[1440px]:hidden" : ""}`}>
      {[...byTicker].map(([ticker, held]) => {
        const own = ahead.filter(item => item.tickers.some(t => t.ticker === ticker && t.held.length));
        const related = ahead.flatMap(item => item.tickers.filter(t => t.relations.some(r => r.held === ticker))
          .map(t => ({ item, ticker: t.ticker, reason: t.relations.find(r => r.held === ticker)!.reason })));
        return (
          <div key={ticker} data-holding={ticker} className={`min-w-0 rounded-lg border-[1.5px] border-warning bg-warning-soft px-2.5 py-1.5 sm:min-w-52 sm:shrink ${railOnWide ? "min-[1440px]:min-w-0" : ""}`}>
            <div className="flex flex-wrap items-baseline gap-x-1.5">
              <b className="text-[13.5px] text-foreground">{held[0].name}</b>
              {held.map(h => (
                <span key={h.instrument} className={`rounded-full px-1.5 text-[10.5px] font-bold ${h.side === "LONG" ? "bg-success-soft text-success" : "bg-danger-soft text-danger"}`}>{holdingLabel(h)}</span>
              ))}
              <HoldingQuote quote={quotes?.get(ticker)} />
            </div>
            <div className="mt-0.5 text-[11px] text-muted">
              {own.length ? <>财报 <b className="text-warning">{own.map(item => `${dayLabel(item.day).date} ${item.time}`).join("、")}</b></>
                : related.length ? <>{related.slice(0, 2).map(r => <span key={r.ticker + r.item.id} className="mr-1.5">{r.reason} <b className="text-warning">{r.ticker} {dayLabel(r.item.day).date} {r.item.time}</b></span>)}</>
                  : "14 天内没有相关财报"}
            </div>
          </div>
        );
      })}
      {macro.length ? (
        <div className={`min-w-0 rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-muted sm:min-w-44 ${railOnWide ? "min-[1440px]:min-w-0" : ""}`}>
          <b className="text-[12px] text-foreground">影响全部持仓</b>
          <div className="mt-0.5">{macro.map(item => `${item.title} ${dayLabel(item.day).date} ${item.time}`).join(" · ")}</div>
        </div>
      ) : null}
    </div>
  );
}

/** Countdown cards above the wide-screen grid; phones and the rail get the countdown inline in the timeline. */
function NextUp({ items, nowMs }: { items: readonly CalendarItem[]; nowMs: number }) {
  const next = nextUp(items, nowMs);
  if (!next.length) return null;
  return (
    <ol aria-label="接下来" className={"mb-2 hidden gap-1.5 lg:grid lg:grid-cols-4"}>
      {next.map(item => {
        const { date, weekday } = dayLabel(item.day);
        const soon = item.atMs - nowMs <= DAY_MS;
        return (
          <li key={item.id} data-next-up={item.kind}
            className={`min-w-0 rounded-lg border px-2 py-1.5 ${item.mine === "held" ? "border-warning bg-warning-soft" : item.kind === "fomc" ? "border-transparent bg-danger-soft" : item.kind === "macro" ? "border-transparent bg-info-soft" : "border-line"}`}>
            <div className="text-[10.5px] text-muted">{weekday} {date}{item.range ? " · 约" : ""}</div>
            <div className="font-mono text-base font-extrabold leading-tight tabular-nums text-foreground">{item.range && item.kind === "earnings" && item.session === "盘前" ? item.range : item.time.replace("≈", "")}</div>
            <div className="truncate text-[12px] font-bold text-foreground">
              {item.kind === "earnings" ? <><Tickers tickers={item.tickers} /> 财报</> : item.title}
            </div>
            <div className="truncate text-[10.5px] text-muted" title={itemSub(item) ?? undefined}>{itemSub(item)}</div>
            <div className={`text-[10.5px] font-bold ${soon ? "text-warning" : "text-muted"}`}>{countdown(item.atMs - nowMs)}</div>
          </li>
        );
      })}
    </ol>
  );
}

function MonthGrid({ items, nowMs, untilMs, railOnWide }: { items: readonly CalendarItem[]; nowMs: number; untilMs: number; railOnWide?: boolean }) {
  const today = dayKey(nowMs);
  const byDay = new Map<string, CalendarItem[]>();
  for (const item of items) byDay.set(item.day, [...(byDay.get(item.day) ?? []), item]);
  const lastDay = dayKey(untilMs);
  const weeks = calendarWeeks(nowMs, untilMs);
  const weekendHasEvents = weeks.some(week => week.slice(5).some(key => (byDay.get(key)?.length ?? 0) > 0));
  const gridCols = weekendHasEvents ? "grid-cols-7" : "grid-cols-[repeat(5,minmax(0,1fr))_repeat(2,minmax(0,0.45fr))]";
  return (
    <div data-calendar-grid className={`hidden overflow-hidden rounded-lg border border-line lg:block ${railOnWide ? "min-[1440px]:hidden" : ""}`}>
      <div className={`grid ${gridCols} border-b border-line bg-workspace-surface-raised text-[10px] font-bold text-muted`}>
        {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map(day => <div key={day} className="px-1.5 py-0.5">{day}</div>)}
      </div>
      {weeks.map(week => {
        const hasEvents = week.some(key => (byDay.get(key)?.length ?? 0) > 0);
        return (
          <div key={week[0]} className={`grid ${gridCols} border-b border-line last:border-b-0`}>
            {week.map(key => {
              const past = key < today, isToday = key === today, beyond = key > lastDay;
              const dayItems = byDay.get(key) ?? [];
              return (
                <div key={key} data-calendar-day={key} data-today={isToday || undefined}
                  className={`${hasEvents ? "min-h-12" : "min-h-7"} min-w-0 border-r border-line p-1 last:border-r-0 ${isToday ? "bg-accent-soft/40 shadow-[inset_0_0_0_1.5px_var(--color-accent)]" : ""} ${past || beyond ? "opacity-45" : ""}`}>
                  <div className={`flex justify-between text-[10px] font-bold leading-none ${isToday ? "text-accent" : "text-muted"}`}>
                    <span>{dayLabel(key).date}</span>{isToday ? <span>今天</span> : null}
                  </div>
                  {dayItems.length ? <div className="mt-0.5 grid gap-0.5">{dayItems.map(item => <ItemRow key={item.id} item={item} nowMs={nowMs} compact />)}</div> : null}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function Timeline({ items, nowMs, rail }: { items: readonly CalendarItem[]; nowMs: number; rail?: boolean }) {
  const today = dayKey(nowMs);
  const soonIds = new Set(nextUp(items, nowMs).map(item => item.id));
  const days = new Map<string, CalendarItem[]>([[today, []]]);
  for (const item of upcomingItems(items, nowMs)) days.set(item.day, [...(days.get(item.day) ?? []), item]);
  return (
    <ol data-calendar-timeline className={`relative ml-12 border-l-2 border-line pl-3 ${rail ? "block" : "lg:hidden"}`}>
      {[...days].sort(([a], [b]) => a.localeCompare(b)).map(([key, dayItems]) => {
        const { date, weekday } = dayLabel(key);
        const row = (item: CalendarItem) => (
          <li key={item.id} className="relative my-1.5">
            <span className="absolute -left-[4.1rem] top-1 w-11 text-right font-mono text-[11px] tabular-nums text-muted">{item.time}</span>
            <span aria-hidden className={`absolute -left-[1.1rem] top-1.5 size-2 rounded-full ${item.mine ? "bg-warning" : item.kind === "fomc" ? "bg-danger" : item.kind === "macro" ? "bg-info" : "bg-muted"}`} />
            <ItemRow item={item} nowMs={nowMs} showCountdown={soonIds.has(item.id)} />
          </li>
        );
        const nowLine = (
          <li key="now" data-now-line className="relative my-2 -ml-4 border-t-2 border-dashed border-accent">
            <span className="absolute -top-2.5 right-0 bg-workspace-surface px-1 text-[10px] font-extrabold text-accent">现在 {formatTime(nowMs)}</span>
          </li>
        );
        return (
          <li key={key}>
            <div className={`-ml-[4.45rem] mt-2 text-[11px] font-extrabold ${key === today ? "text-accent" : "text-muted"}`}>{key === today ? "今天 " : ""}{date} {weekday}</div>
            <ol>
              {key !== today ? dayItems.map(row) : (() => {
                const cut = dayItems.findIndex(item => item.atMs > nowMs);
                const at = cut === -1 ? dayItems.length : cut;
                return [...dayItems.slice(0, at).map(row), nowLine, ...dayItems.slice(at).map(row)];
              })()}
            </ol>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Upcoming releases in UTC+8: a two-to-three-week calendar on wide screens, a timeline on phones, a
 * countdown row for the next few, and (equities) the user's stock holdings with their earnings.
 */
export function CalendarHoldingsStrip({ calendar, nowMs, holdings, quotes }: {
  calendar: MarketContextView["calendar"]; nowMs: number; holdings?: EquityHoldings | null; quotes?: HoldingQuotes;
}) {
  const positions = holdings?.positions ?? [];
  if (!positions.length) return null;
  const aheadMs = CALENDAR_RULES.earningsAheadDays * DAY_MS;
  const events = calendar.events.filter(event => event.atMs >= nowMs - 7 * DAY_MS && event.atMs <= nowMs + aheadMs);
  const items = calendarItems(events, positions);
  return <HoldingsStrip holdings={holdings!} items={items} nowMs={nowMs} quotes={quotes} />;
}

export function EventCalendarStrip({ calendar, nowMs, market, holdings, rail, quotes }: {
  calendar: MarketContextView["calendar"]; nowMs: number; market: "crypto" | "equities"; holdings?: EquityHoldings | null; rail?: boolean; quotes?: HoldingQuotes;
}) {
  const aheadMs = (market === "equities" ? CALENDAR_RULES.earningsAheadDays : 7) * DAY_MS;
  const events = calendar.events.filter(event => event.atMs >= nowMs - 7 * DAY_MS && event.atMs <= nowMs + aheadMs &&
    (market === "equities" || event.kind !== "earnings"));
  const positions = market === "equities" ? holdings?.positions ?? [] : [];
  const items = calendarItems(events, positions);
  const holdingsAt = holdings ? Math.max(Date.parse(holdings.contractsAt ?? "") || 0, Date.parse(holdings.stocksAt ?? "") || 0) || null : null;
  const anyAhead = upcomingItems(items, nowMs).length > 0;
  return (
    <section aria-label="事件日历" data-event-calendar className="min-w-0 rounded-xl bg-workspace-surface p-2.5">
      <header className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm font-bold text-foreground">事件日历 <span className="text-xs font-normal text-muted">{CALENDAR_ZONE_LABEL}（新加坡时间）· 未来 {aheadMs / DAY_MS} 天</span></h2>
        <span className="flex flex-wrap gap-x-3 text-[11px] text-muted">
          {calendar.sources.map(source => {
            const rules = CALENDAR_RULES.sources[source.source];
            return <FreshnessBadge key={source.source} label={rules.label} atMs={source.okAt} nowMs={nowMs}
              warnMs={rules.warnMs} staleMs={rules.staleMs} failed={Boolean(source.error)} />;
          })}
          {market === "equities" && holdings ? <FreshnessBadge label="持仓" atMs={holdingsAt} nowMs={nowMs} warnMs={HOLDINGS_LATE_MS} staleMs={HOLDINGS_STALE_MS} empty="未读到" /> : null}
        </span>
      </header>
      {positions.length && !rail ? <HoldingsStrip holdings={holdings!} items={items} nowMs={nowMs} quotes={quotes} /> : null}
      {anyAhead ? <>
        {rail ? null : <NextUp items={items} nowMs={nowMs} />}
        {rail ? null : <MonthGrid items={items} nowMs={nowMs} untilMs={nowMs + aheadMs} />}
        <Timeline items={items} nowMs={nowMs} rail={rail} />
      </> : <p className="py-3 text-center text-xs text-muted">未来 {aheadMs / DAY_MS} 天没有已公布的重要事件</p>}
      <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[10.5px] text-muted">
        <span><i className="mr-1 inline-block size-2 rounded-sm bg-danger" />美联储</span>
        <span><i className="mr-1 inline-block size-2 rounded-sm bg-info" />经济数据</span>
        {market === "equities" ? <>
          <span><i className="mr-1 inline-block size-2 rounded-sm bg-muted" />财报</span>
          <span><i className="mr-1 inline-block size-2 rounded-sm bg-warning" />和你的持仓相关</span>
          <span>≈ 为估计时间：财报只知道盘前/盘后，按惯例时段换算</span>
        </> : null}
      </div>
      <p className="mt-0.5 text-[10px] leading-snug text-muted">
        时间均为 {CALENDAR_ZONE_LABEL}。FOMC 来自美联储官网；CPI、非农等美国重要数据来自 Forex Factory 周历，只含本周（每周日更新下周）
        {market === "equities" ? "；财报日期来自 Finnhub，只列本页合约对应的公司；持仓来自合约持仓监控和老虎账户，关联关系为手工维护的映射表" : ""}。
      </p>
    </section>
  );
}
