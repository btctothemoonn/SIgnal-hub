// Event calendar for the alert boards: FOMC decisions (federalreserve.gov), this week's high-impact US data
// (Forex Factory weekly feed: CPI, payrolls, PPI…) and earnings of the equity-board names (Finnhub).
// Parsers are pure; the worker fetches and stores, the boards read.
import { isUsDaylightTime } from "./us-market-calendar.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type CalendarSource = "fed" | "forexfactory" | "finnhub";
export type CalendarEvent = {
  id: string;
  kind: "fomc" | "macro" | "earnings";
  source: CalendarSource;
  /** Release time (UTC ms). Earnings: 08:00 ET before the open (or time unknown), 12:00 during, 16:05 after. */
  atMs: number;
  title: string;
  detail?: string;
  /** Equity-board contract for an earnings event (NVDAUSDT for NVDA). */
  symbol?: string;
  timing?: "bmo" | "amc" | "dmh" | null;
  rows?: Array<{ title: string; forecast: string | null; previous: string | null }>;
};

export const CALENDAR_RULES = {
  /** Refresh cadence and the age at which each source is shown as late / stale. */
  sources: {
    fed: { refreshMs: 12 * HOUR_MS, warnMs: 30 * HOUR_MS, staleMs: 72 * HOUR_MS, label: "美联储" },
    forexfactory: { refreshMs: 2 * HOUR_MS, warnMs: 6 * HOUR_MS, staleMs: 24 * HOUR_MS, label: "经济数据" },
    finnhub: { refreshMs: 6 * HOUR_MS, warnMs: 18 * HOUR_MS, staleMs: 48 * HOUR_MS, label: "财报" },
  },
  retryMs: 30 * 60_000,
  /** Past events stay this long, so a card can still say its signal fired on CPI day. */
  keepPastMs: 14 * DAY_MS,
  /** A signal fired within this distance of a macro release is tagged with it. */
  macroTagMs: 12 * HOUR_MS,
  earningsAheadDays: 14,
} as const;

/** UTC ms of a New York wall-clock time on a YYYY-MM-DD date. */
export function newYorkTime(dateKey: string, hour: number, minute = 0) {
  const day = Date.parse(`${dateKey}T00:00:00Z`);
  if (!Number.isFinite(day)) return NaN;
  const offset = isUsDaylightTime(day + 16 * HOUR_MS) ? 4 : 5;
  return day + (hour + offset) * HOUR_MS + minute * 60_000;
}

/** YYYY-MM-DD in New York for a UTC instant. */
export function newYorkDate(ms: number) {
  const offset = isUsDaylightTime(ms) ? 4 : 5;
  return new Date(ms - offset * HOUR_MS).toISOString().slice(0, 10);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const decode = (text: string) => text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/**
 * Scheduled FOMC decisions from federalreserve.gov/monetarypolicy/fomccalendars.htm. The statement comes out
 * at 14:00 New York on the meeting's last day; an asterisk marks a meeting with projections (dot plot).
 * Throws when the current year's table is missing, so a changed page shows as a source error.
 */
export function parseFomcCalendar(html: string, nowMs: number): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const headings = [...html.matchAll(/(\d{4}) FOMC Meetings/g)];
  headings.forEach((heading, index) => {
    const year = Number(heading[1]);
    const segment = html.slice(heading.index, headings[index + 1]?.index ?? html.length);
    const rows = segment.matchAll(/fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>\s*<\/div>\s*<div[^>]*fomc-meeting__date[^>]*>([^<]+)<\/div>/g);
    for (const [, monthText, dateText] of rows) {
      // "27-28", "17-18*", or a meeting across two months: "Apr/May" with "30-1". Notation votes and
      // unscheduled calls have no range and are skipped.
      const dates = decode(dateText).match(/^(\d{1,2})-(\d{1,2})(\*?)$/);
      if (!dates) continue;
      const month = MONTHS.indexOf(decode(monthText).split("/").pop()!.slice(0, 3).toLowerCase());
      if (month < 0) continue;
      const dateKey = `${year}-${String(month + 1).padStart(2, "0")}-${dates[2].padStart(2, "0")}`;
      const projections = dates[3] === "*";
      out.push({
        id: `fomc:${dateKey}`, kind: "fomc", source: "fed", atMs: newYorkTime(dateKey, 14), title: "FOMC 利率决议",
        detail: projections ? "含经济预测（点阵图），14:30 美东发布会" : "14:30 美东发布会",
      });
    }
  });
  const year = new Date(nowMs).getUTCFullYear();
  if (out.filter(event => newYorkDate(event.atMs).startsWith(String(year))).length < 4) {
    throw new Error(`FOMC page has no ${year} meetings`);
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

// Chinese labels for the releases traders watch; others keep the feed's English title.
const MACRO_LABELS: Array<[RegExp, string]> = [
  [/non-farm|unemployment rate|average hourly earnings/i, "非农就业"],
  [/\bcore cpi|\bcpi\b/i, "CPI"],
  [/\bcore ppi|\bppi\b/i, "PPI"],
  [/pce price/i, "PCE 物价"],
  [/federal funds rate|fomc statement|fomc press conference|fomc economic projections/i, "FOMC 利率决议"],
  [/fomc meeting minutes/i, "FOMC 会议纪要"],
  [/retail sales/i, "零售销售"],
  [/\bgdp\b/i, "GDP"],
  [/fed chair|powell/i, "美联储主席讲话"],
  [/ism manufacturing/i, "ISM 制造业"],
  [/ism services/i, "ISM 服务业"],
  [/unemployment claims/i, "初请失业金"],
  [/jolts/i, "JOLTS 职位空缺"],
];
export function macroLabel(title: string) {
  return MACRO_LABELS.find(([pattern]) => pattern.test(title))?.[1] ?? title;
}

// The figure a release is known by goes first (payrolls before the unemployment rate and wages).
const HEADLINE = /non-farm employment|^cpi m\/m|federal funds rate|^ppi m\/m|^core pce|gdp q\/q|^retail sales m\/m/i;

type ForexFactoryRow = { title?: unknown; country?: unknown; date?: unknown; impact?: unknown; forecast?: unknown; previous?: unknown };
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * This week's high-impact US releases from nfs.faireconomy.media/ff_calendar_thisweek.json. Releases at the
 * same minute (payrolls, unemployment rate and wages) become one event.
 */
export function parseForexFactoryWeek(rows: unknown): CalendarEvent[] {
  if (!Array.isArray(rows)) throw new Error("calendar feed is not a list");
  const byTime = new Map<number, ForexFactoryRow[]>();
  for (const row of rows as ForexFactoryRow[]) {
    if (row?.country !== "USD" || row.impact !== "High") continue;
    const atMs = Date.parse(String(row.date ?? ""));
    if (!Number.isFinite(atMs) || !text(row.title)) continue;
    byTime.set(atMs, [...(byTime.get(atMs) ?? []), row]);
  }
  return [...byTime].sort(([a], [b]) => a - b).map(([atMs, group]) => {
    const labels = [...new Set(group.map(row => macroLabel(text(row.title)!)))];
    return {
      id: `ff:${atMs}:${labels.join("+")}`, kind: labels.every(label => label === "FOMC 利率决议") ? "fomc" : "macro",
      source: "forexfactory", atMs, title: labels.join(" · "),
      rows: group.map(row => ({ title: text(row.title)!, forecast: text(row.forecast), previous: text(row.previous) }))
        .sort((a, b) => Number(HEADLINE.test(b.title)) - Number(HEADLINE.test(a.title))),
    } satisfies CalendarEvent;
  });
}

type FinnhubEarningsRow = { symbol?: unknown; date?: unknown; hour?: unknown; quarter?: unknown; year?: unknown; epsEstimate?: unknown };
// An unknown time is placed with the pre-market releases, so it stays on its own Beijing evening.
const TIMING_HOUR = { bmo: [8, 0], amc: [16, 5], dmh: [12, 0], unknown: [8, 0] } as const;

/** Earnings rows from Finnhub /calendar/earnings for the given board contracts (ticker → contract). */
export function parseFinnhubEarnings(payload: unknown, contracts: ReadonlyMap<string, string>): CalendarEvent[] {
  const rows = (payload as { earningsCalendar?: unknown })?.earningsCalendar;
  if (!Array.isArray(rows)) throw new Error("earnings response has no calendar");
  const out = new Map<string, CalendarEvent>();
  for (const row of rows as FinnhubEarningsRow[]) {
    const ticker = text(row.symbol)?.toUpperCase();
    const symbol = ticker ? contracts.get(ticker) : undefined;
    const dateKey = text(row.date);
    if (!ticker || !symbol || !dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    const timing = row.hour === "bmo" || row.hour === "amc" || row.hour === "dmh" ? row.hour : null;
    const [hour, minute] = TIMING_HOUR[timing ?? "unknown"];
    const quarter = Number(row.quarter), year = Number(row.year);
    out.set(`earn:${ticker}:${dateKey}`, {
      id: `earn:${ticker}:${dateKey}`, kind: "earnings", source: "finnhub", atMs: newYorkTime(dateKey, hour, minute),
      title: `${ticker} 财报`, symbol, timing,
      detail: Number.isInteger(quarter) && Number.isInteger(year) && quarter >= 1 && quarter <= 4 ? `${year} 财年 Q${quarter}` : undefined,
    });
  }
  return [...out.values()].sort((a, b) => a.atMs - b.atMs);
}

/** Ticker → board contract for earnings lookups; leveraged products follow the name they track. */
export function earningsContracts(boardSymbols: readonly string[], leveraged: Readonly<Record<string, { base: string }>>) {
  const out = new Map<string, string>();
  for (const symbol of boardSymbols) {
    const contract = leveraged[symbol]?.base ?? symbol;
    const ticker = contract.replace(/USDT$/, "");
    if (/^[A-Z]{1,6}$/.test(ticker)) out.set(ticker, contract);
  }
  return out;
}

/**
 * One source's new events replace its previous ones. Events already past are kept for two weeks (the weekly
 * feed drops last week's releases); future ones missing from the new fetch were moved or cancelled.
 */
export function mergeSourceEvents(previous: readonly CalendarEvent[], fresh: readonly CalendarEvent[], nowMs: number) {
  const ids = new Set(fresh.map(event => event.id));
  const kept = previous.filter(event => !ids.has(event.id) && event.atMs < nowMs && event.atMs >= nowMs - CALENDAR_RULES.keepPastMs);
  return [...kept, ...fresh].sort((a, b) => a.atMs - b.atMs);
}

/**
 * The events a board shows, oldest first: the official FOMC date wins over the weekly feed's copy of it.
 */
export function boardEvents(events: readonly CalendarEvent[]) {
  const fomcDays = new Set(events.filter(event => event.source === "fed").map(event => newYorkDate(event.atMs)));
  return events.filter(event => !(event.source !== "fed" && event.kind === "fomc" && fomcDays.has(newYorkDate(event.atMs))))
    .sort((a, b) => a.atMs - b.atMs);
}

/** Macro releases (FOMC, CPI, payrolls…) within 12 hours of a signal. */
export function macroEventsNear(events: readonly CalendarEvent[], atMs: number) {
  return events.filter(event => event.kind !== "earnings" && Math.abs(event.atMs - atMs) <= CALENDAR_RULES.macroTagMs);
}

/** The next earnings of a contract within `aheadMs`, or one released in the last three days. */
export function earningsFor(events: readonly CalendarEvent[], symbol: string, nowMs: number, aheadMs = 7 * DAY_MS) {
  return events.find(event => event.kind === "earnings" && event.symbol === symbol &&
    event.atMs >= nowMs - 3 * DAY_MS && event.atMs <= nowMs + aheadMs) ?? null;
}
