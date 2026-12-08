// How the event calendar is shown: everything in UTC+8 (Singapore time), earnings at an estimated time
// window (Finnhub only says before the open / after the close), grouped by day, with the user's holdings
// and related names marked. Pure; the components render what this returns.
import type { CalendarEvent } from "./market-calendar.ts";
import { newYorkDate, newYorkTime } from "./market-calendar.ts";
import { holdingRelations, holdingsFor, type EquityHolding, type HoldingRelation } from "./equity-holdings.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** UTC+8 has no daylight time, so day boundaries are plain arithmetic. */
const OFFSET_MS = 8 * HOUR_MS;

export const CALENDAR_ZONE = "Asia/Singapore";
export const CALENDAR_ZONE_LABEL = "UTC+8";

const timeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: CALENDAR_ZONE });
export const formatTime = (ms: number) => timeFormatter.format(ms);

/** YYYY-MM-DD in UTC+8. */
export const dayKey = (ms: number) => new Date(ms + OFFSET_MS).toISOString().slice(0, 10);
/** UTC ms of 00:00 UTC+8 on a day key. */
export const dayStart = (key: string) => Date.parse(`${key}T00:00:00Z`) - OFFSET_MS;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export function dayLabel(key: string) {
  const date = new Date(`${key}T00:00:00Z`);
  return { date: `${date.getUTCMonth() + 1}/${date.getUTCDate()}`, weekday: WEEKDAYS[date.getUTCDay()] };
}

/**
 * Typical release windows in New York: before the open 06:00-08:30, after the close 16:00-16:30,
 * during the session around noon. Shown converted to UTC+8 with an 「≈」.
 */
const EARNINGS_WINDOWS = {
  bmo: { from: [6, 0], to: [8, 30], at: [7, 0], session: "盘前" },
  amc: { from: [16, 0], to: [16, 30], at: [16, 0], session: "盘后" },
  dmh: { from: [11, 0], to: [13, 0], at: [12, 0], session: "盘中" },
} as const;

export type CalendarTicker = { ticker: string; held: EquityHolding[]; relations: HoldingRelation[] };
export type CalendarItem = {
  id: string;
  kind: "fomc" | "macro" | "earnings";
  /** Start of the release (window start for estimated earnings); sorts and counts down. */
  atMs: number;
  /** End of the window; equals atMs for an exact time. */
  untilMs: number;
  day: string;
  /** 「21:30」, 「≈05:00」 or 「未定」. */
  time: string;
  /** 「05:00–05:30」 for an estimated window. */
  range: string | null;
  /** 「盘后」 for earnings. */
  session: string | null;
  title: string;
  detail: string | null;
  tickers: CalendarTicker[];
  /** At least one ticker held or related; macro releases when any stock is held. */
  mine: "held" | "related" | null;
};

function eventDetail(event: CalendarEvent) {
  if (event.kind === "fomc" && event.source === "fed") {
    // The statement at 14:00 New York, the press conference half an hour later.
    return `${event.detail?.includes("点阵图") ? "点阵图 · " : ""}${formatTime(event.atMs + 30 * MINUTE_MS)} 发布会`;
  }
  const head = event.rows?.find(row => row.forecast || row.previous);
  if (head) return `预期 ${head.forecast ?? "—"} · 前值 ${head.previous ?? "—"} · ${head.title}`;
  return event.detail ?? null;
}

function earningsTiming(event: CalendarEvent) {
  const window = event.timing ? EARNINGS_WINDOWS[event.timing] : null;
  const date = newYorkDate(event.atMs);
  if (!window) return { atMs: newYorkTime(date, 8), untilMs: newYorkTime(date, 8), time: "未定", range: null, session: "时间未定" };
  const from = newYorkTime(date, window.from[0], window.from[1]);
  const to = newYorkTime(date, window.to[0], window.to[1]);
  return {
    atMs: from, untilMs: to, time: `≈${formatTime(newYorkTime(date, window.at[0], window.at[1]))}`,
    range: `${formatTime(from)}–${formatTime(to)}`, session: window.session,
  };
}

/** 「12/10 ≈05:00」 or 「12/11 时间未定」 for the earnings tag next to a symbol. */
export function earningsWhen(event: CalendarEvent) {
  const timing = earningsTiming(event);
  const { date } = dayLabel(dayKey(timing.atMs));
  return { date, time: timing.time === "未定" ? "时间未定" : timing.time, atMs: timing.atMs };
}

const tickerOf = (event: CalendarEvent) => (event.symbol ?? event.title).replace(/USDT$/, "").replace(/ 财报$/, "");

/**
 * Calendar items in time order. Earnings of the same day and session form one item; a ticker that is held
 * or related to a holding comes first in it.
 */
export function calendarItems(events: readonly CalendarEvent[], holdings: readonly EquityHolding[] = []): CalendarItem[] {
  const items: CalendarItem[] = [];
  const earnings = new Map<string, CalendarItem>();
  for (const event of events) {
    if (event.kind !== "earnings") {
      items.push({
        id: event.id, kind: event.kind, atMs: event.atMs, untilMs: event.atMs, day: dayKey(event.atMs),
        time: formatTime(event.atMs), range: null, session: null, title: event.title, detail: eventDetail(event),
        tickers: [], mine: null,
      });
      continue;
    }
    const timing = earningsTiming(event);
    const ticker = tickerOf(event);
    const entry: CalendarTicker = { ticker, held: holdingsFor(ticker, holdings), relations: holdingRelations(ticker, holdings) };
    const key = `${dayKey(timing.atMs)}:${timing.session}`;
    const item = earnings.get(key) ?? { id: `earn:${key}`, kind: "earnings" as const, ...timing, day: dayKey(timing.atMs), title: "财报", detail: null, tickers: [], mine: null };
    if (!item.tickers.some(t => t.ticker === ticker)) item.tickers.push(entry);
    earnings.set(key, item);
  }
  for (const item of earnings.values()) {
    const rank = (t: CalendarTicker) => (t.held.length ? 0 : t.relations.length ? 1 : 2);
    item.tickers.sort((a, b) => rank(a) - rank(b));
    item.mine = item.tickers.some(t => t.held.length) ? "held" : item.tickers.some(t => t.relations.length) ? "related" : null;
    items.push(item);
  }
  // Exact times before an unknown-time row on the same day; unknown rows sort as late in their day.
  const sortAt = (item: CalendarItem) => (item.time === "未定" ? dayStart(item.day) + DAY_MS - 1 : item.atMs);
  return items.sort((a, b) => sortAt(a) - sortAt(b));
}

/** Items still ahead (an estimated window counts until it ends). */
export const upcomingItems = (items: readonly CalendarItem[], nowMs: number) => items.filter(item => item.untilMs >= nowMs);

/**
 * The next few releases for the countdown row: macro releases and earnings touching a holding first,
 * then the rest, kept in time order.
 */
export function nextUp(items: readonly CalendarItem[], nowMs: number, count = 4) {
  const ahead = upcomingItems(items, nowMs).filter(item => item.time !== "未定");
  const important = ahead.filter(item => item.kind !== "earnings" || item.mine);
  const picked = new Set([...important, ...ahead].slice(0, count));
  return ahead.filter(item => picked.has(item));
}

/** Whole weeks (Monday first) from this week to the one holding `untilMs`, as day keys. */
export function calendarWeeks(nowMs: number, untilMs: number) {
  const today = dayStart(dayKey(nowMs));
  const weekday = (new Date(today + OFFSET_MS).getUTCDay() + 6) % 7;
  const weeks: string[][] = [];
  for (let start = today - weekday * DAY_MS; start <= untilMs; start += 7 * DAY_MS) {
    weeks.push(Array.from({ length: 7 }, (_, i) => dayKey(start + i * DAY_MS)));
  }
  return weeks;
}

export function countdown(ms: number) {
  if (ms <= 0) return "进行中";
  const minutes = Math.floor(ms / MINUTE_MS), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days >= 1) return `还有 ${days} 天 ${hours % 24} 小时`;
  if (hours >= 1) return `还有 ${hours} 小时 ${minutes % 60} 分`;
  return `还有 ${minutes} 分钟`;
}
