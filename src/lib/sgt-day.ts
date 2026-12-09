// The site-wide "today" baseline for displayed price changes: the price at 00:00 Singapore time (UTC+8).
// Singapore has no daylight saving, so the boundary is always 16:00 UTC, whatever the US clocks do.
// Rule metrics (gaps, off-hours moves, 5-day strength, trigger thresholds, settlement) keep their own
// baselines; only the "today's change" shown next to a price uses this one.

export const SGT_OFFSET_MS = 8 * 60 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;

/** Epoch ms of the most recent 00:00 SGT at or before `nowMs`. */
export function sgtDayStartMs(nowMs: number) {
  return Math.floor((nowMs + SGT_OFFSET_MS) / DAY_MS) * DAY_MS - SGT_OFFSET_MS;
}

/** The SGT calendar date (YYYY-MM-DD) that `nowMs` falls on. */
export function sgtDayKey(nowMs: number) {
  return new Date(sgtDayStartMs(nowMs) + SGT_OFFSET_MS).toISOString().slice(0, 10);
}

export type DayOpen = { dayStartMs: number; open: number; openTimeMs: number };

/**
 * Percent change of `price` against today's SGT-midnight open, or null when it cannot be stated honestly:
 * no open recorded for today yet (the first minutes after midnight, a failed fetch), a non-positive price
 * or open, or a quote older than today's midnight (it would mix yesterday's price with today's base).
 */
export function sgtDayChangePct(input: {
  price: number | null | undefined;
  priceAtMs?: number | null;
  open: DayOpen | null | undefined;
  nowMs: number;
}) {
  const { price, open, nowMs } = input;
  const dayStart = sgtDayStartMs(nowMs);
  if (!open || open.dayStartMs !== dayStart || open.openTimeMs !== dayStart) return null;
  if (!(typeof price === "number" && Number.isFinite(price) && price > 0)) return null;
  if (!(Number.isFinite(open.open) && open.open > 0)) return null;
  if (input.priceAtMs != null && Number.isFinite(input.priceAtMs) && input.priceAtMs < dayStart) return null;
  return 100 * (price / open.open - 1);
}

/**
 * Today's open: only the candle whose open time is exactly today's 00:00 SGT (16:00 UTC) counts. Any other
 * candle (later in the day, a listing after midnight, yesterday's) is ignored and the change shows "—";
 * the caller keeps retrying until that candle is in.
 */
export function dayOpenFromKlines(klines: ReadonlyArray<ReadonlyArray<unknown>> | null | undefined, nowMs: number): DayOpen | null {
  const dayStartMs = sgtDayStartMs(nowMs);
  for (const row of klines ?? []) {
    const openTimeMs = Number(row?.[0]);
    const open = Number(row?.[1]);
    if (openTimeMs !== dayStartMs) continue;
    if (!(Number.isFinite(open) && open > 0)) continue;
    return { dayStartMs, open, openTimeMs };
  }
  return null;
}

/** Display label for the unified change. */
export const SGT_DAY_LABEL = "今日";
export const SGT_DAY_HINT = "今日涨跌：从新加坡时间（UTC+8）0 点起算";

/** Milliseconds until the next 00:00 SGT after `nowMs` (at least 1). */
export function msUntilNextSgtDay(nowMs: number) {
  return Math.max(1, sgtDayStartMs(nowMs) + DAY_MS - nowMs);
}

/**
 * A server-computed "today" change as the open page should show it: null once the viewer's clock has moved
 * past the SGT day it was measured in (or when that day is unknown), so yesterday's change never lingers.
 */
export function changeForSgtDay(pct: number | null | undefined, changeDayStartMs: number | null | undefined, nowMs: number) {
  if (pct == null || !Number.isFinite(pct)) return null;
  if (changeDayStartMs == null || changeDayStartMs !== sgtDayStartMs(nowMs)) return null;
  return pct;
}
