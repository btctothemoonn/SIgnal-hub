import { CARD_CANDLE_MS, CARD_WINDOW_MS, cardWindowEnd } from "../lib/market-card-window.ts";
import { specialAlertCategory } from "../lib/market-focus-win-rates.ts";
import type { MarketSignalsBoardData } from "@/lib/market-signals-view";

// Cards for the US equities board: one per symbol, opened by its latest qualifying price alert.
export type BoardEvent = MarketSignalsBoardData["events"][number];
type Candle = MarketSignalsBoardData["cardCandles"][string][number];
export type Direction = "up" | "down";

export function directionOf(event: BoardEvent): Direction {
  return event.side === "SHORT" ? "down" : "up";
}

export function eventTime(event: BoardEvent) {
  const created = Date.parse(event.createdAt);
  return Number.isFinite(created) ? created : Date.parse(event.occurredAt);
}

export function isSpecialAlert(event: BoardEvent) {
  return specialAlertCategory(event) !== null;
}

export type CardRow = {
  symbol: string;
  /** Every alert of the symbol in the window, newest first. */
  events: BoardEvent[];
  /** The latest qualifying alert, which opened the card. */
  focus: BoardEvent;
  latestAt: number;
};

export function buildCardRows(data: Pick<MarketSignalsBoardData, "events" | "searchSymbols">,
  { startMs, endMs }: { startMs: number; endMs: number }): CardRow[] {
  const symbols = new Set(data.searchSymbols);
  const histories = new Map<string, BoardEvent[]>();
  for (const event of data.events) {
    const at = eventTime(event);
    if (!symbols.has(event.symbol) || !Number.isFinite(at) || at < startMs || at > endMs) continue;
    const history = histories.get(event.symbol);
    if (history) history.push(event);
    else histories.set(event.symbol, [event]);
  }
  const rows: CardRow[] = [];
  for (const [symbol, events] of histories) {
    events.sort((a, b) => eventTime(b) - eventTime(a) || b.level - a.level);
    const focus = events.find(isSpecialAlert);
    if (focus) rows.push({ symbol, events, focus, latestAt: eventTime(focus) });
  }
  return rows.sort((a, b) => b.latestAt - a.latestAt || a.symbol.localeCompare(b.symbol));
}

export function triggerLabel(event: BoardEvent) {
  return `${directionOf(event) === "up" ? "暴涨" : "暴跌"} L${event.level}`;
}

type Mark = { kind: Direction; at: number; price: number; label: string };

export function getCardChart(candles: Candle[], nowMs: number, row: CardRow) {
  const endMs = cardWindowEnd(nowMs);
  const startMs = endMs - CARD_WINDOW_MS;
  const bars = candles.filter(candle => candle.at % CARD_CANDLE_MS === 0 && candle.at >= startMs && candle.at < endMs);
  const marks: Mark[] = row.events.map(event => ({
    kind: directionOf(event), at: eventTime(event), price: event.price, label: triggerLabel(event),
  }));
  marks.sort((a, b) => Number(b.at === row.latestAt) - Number(a.at === row.latestAt) || b.at - a.at);
  return { bars, startMs, endMs, marks: marks.filter(mark => mark.at >= startMs && mark.at <= endMs) };
}
