// What the alert boards read from the stored market context: temperature (crypto board) and the calendar.
import { CALENDAR_RULES, boardEvents, type CalendarEvent, type CalendarSource } from "./market-calendar.ts";
import { CALENDAR_SOURCES, CONTEXT_KEYS } from "./market-context-worker.ts";
import type { MarketSignalsStore } from "./market-signals.ts";
import type { MarketTemperature } from "./market-temperature.ts";

const DAY_MS = 24 * 3_600_000;

export type MarketContextView = {
  temperature: { value: MarketTemperature | null; okAt: number | null; error: string | null } | null;
  calendar: {
    /** From two weeks back (for card tags) to the look-ahead window, oldest first. */
    events: CalendarEvent[];
    sources: Array<{ source: CalendarSource; okAt: number | null; error: string | null; events: number }>;
  };
};

/** `earningsSymbols`: the board's contracts; earnings of anything else (a name sold since the last fetch) are dropped. */
export function readMarketContext(signals: MarketSignalsStore, market: "crypto" | "equities", nowMs: number,
  earningsSymbols?: ReadonlySet<string>): MarketContextView {
  const sources = CALENDAR_SOURCES.filter(source => market === "equities" || source !== "finnhub");
  const rows = sources.map(source => ({ source, row: signals.readContext<{ events: CalendarEvent[] }>(CONTEXT_KEYS.calendar(source)) }));
  const aheadMs = (market === "equities" ? CALENDAR_RULES.earningsAheadDays : 7) * DAY_MS;
  const events = boardEvents(rows.flatMap(({ row }) => row?.value?.events ?? []))
    .filter(event => event.atMs >= nowMs - CALENDAR_RULES.keepPastMs && event.atMs <= nowMs + aheadMs)
    .filter(event => !earningsSymbols || event.kind !== "earnings" || !event.symbol || earningsSymbols.has(event.symbol));
  const temperature = market === "crypto" ? signals.readContext<MarketTemperature>(CONTEXT_KEYS.temperature) : null;
  return {
    temperature: temperature ? { value: temperature.value, okAt: temperature.okAt, error: temperature.error } : null,
    calendar: {
      events,
      sources: rows.map(({ source, row }) => ({ source, okAt: row?.okAt ?? null, error: row?.error ?? null, events: row?.value?.events.length ?? 0 })),
    },
  };
}
