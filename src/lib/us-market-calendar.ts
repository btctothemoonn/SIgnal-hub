// NYSE regular sessions in UTC: 09:30-16:00 America/New_York, with US daylight saving time,
// exchange holidays and 13:00 early closes. Holidays are listed per year; extend the table each year.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// NYSE full-day closures (observed dates).
const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03",
  "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05",
  "2027-09-06", "2027-11-25", "2027-12-24",
  // 2028-01-01 falls on a Saturday; NYSE does not close on Friday 2027-12-31 for it.
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04",
  "2028-09-04", "2028-11-23", "2028-12-25",
]);
// 13:00 New York closes.
const EARLY_CLOSES = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"]);
export const US_CALENDAR_LAST_YEAR = 2028;

/** UTC instant of the nth Sunday (1-based) of a month at 02:00 local, given the local UTC offset before the switch. */
function nthSunday(year: number, month: number, nth: number, utcHourAtTwoLocal: number) {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const day = 1 + ((7 - first) % 7) + 7 * (nth - 1);
  return Date.UTC(year, month, day, utcHourAtTwoLocal);
}

/** US daylight saving time: second Sunday of March 02:00 EST to first Sunday of November 02:00 EDT. */
export function isUsDaylightTime(ms: number) {
  const year = new Date(ms).getUTCFullYear();
  return ms >= nthSunday(year, 2, 2, 7) && ms < nthSunday(year, 10, 1, 6);
}

export type UsSession = { key: string; open: number; close: number; early: boolean };

/** The regular session on a UTC calendar date (New York date), or null on weekends and holidays. */
export function usSessionOn(dayMs: number): UsSession | null {
  const day = Math.floor(dayMs / DAY_MS) * DAY_MS;
  const date = new Date(day);
  const weekday = date.getUTCDay();
  const key = date.toISOString().slice(0, 10);
  if (weekday === 0 || weekday === 6 || HOLIDAYS.has(key)) return null;
  // Use midday to decide the offset so the switch-over Sunday never matters for a weekday.
  const offset = isUsDaylightTime(day + 16 * HOUR_MS) ? 4 : 5;
  const open = day + (9 + offset) * HOUR_MS + 30 * 60_000;
  const early = EARLY_CLOSES.has(key);
  return { key, open, close: day + ((early ? 13 : 16) + offset) * HOUR_MS, early };
}

/** Sessions that closed in [fromMs, toMs], oldest first. */
export function usSessionsBetween(fromMs: number, toMs: number): UsSession[] {
  const out: UsSession[] = [];
  for (let day = Math.floor(fromMs / DAY_MS) * DAY_MS; day <= toMs; day += DAY_MS) {
    const session = usSessionOn(day);
    if (session && session.close >= fromMs && session.close <= toMs) out.push(session);
  }
  return out;
}

export type UsMarketPhase = "open" | "pre" | "post" | "overnight" | "closed";

/**
 * Where the US market is at `nowMs`: in a regular session, pre-market (04:00-09:30 New York),
 * post-market (16:00-20:00), overnight between two sessions, or closed for a weekend or holiday.
 */
export function usMarketState(nowMs: number) {
  let last: UsSession | null = null;
  for (let day = Math.floor(nowMs / DAY_MS) * DAY_MS; !last; day -= DAY_MS) {
    const session = usSessionOn(day);
    if (session && session.open <= nowMs) last = session;
  }
  let next: UsSession | null = null;
  for (let day = Math.floor(nowMs / DAY_MS) * DAY_MS; !next; day += DAY_MS) {
    const session = usSessionOn(day);
    if (session && session.open > nowMs) next = session;
  }
  const inSession = nowMs < last.close;
  let phase: UsMarketPhase;
  if (inSession) phase = "open";
  else if (nowMs < last.close + 4 * HOUR_MS) phase = "post";
  else if (next.open - nowMs <= 5.5 * HOUR_MS) phase = "pre";
  // A gap longer than a normal night spans a weekend or a holiday.
  else phase = next.open - last.close > 24 * HOUR_MS ? "closed" : "overnight";
  return {
    phase,
    /** The running session, if any. */
    session: inSession ? last : null,
    /** The most recent session that has closed. */
    lastClosed: inSession ? previousSession(last) : last,
    next,
  };
}

function previousSession(session: UsSession) {
  for (let day = Math.floor(session.open / DAY_MS) * DAY_MS - DAY_MS; ; day -= DAY_MS) {
    const found = usSessionOn(day);
    if (found) return found;
  }
}
