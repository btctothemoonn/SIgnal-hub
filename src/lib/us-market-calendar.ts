// NYSE regular sessions in UTC: 09:30-16:00 America/New_York, with US daylight saving time,
// exchange holidays and 13:00 early closes. Holidays are listed per year; extend the table each year.
// Since Sunday 2026-12-06 Nasdaq and NYSE Arca trade 23/5: a night session 21:00-04:00 New York belongs
// to the next trading day, then pre-market 04:00-09:30, regular 09:30-16:00, post-market to 20:00
// (17:00 after a 13:00 early close) and a one-hour pause before the next night session.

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

/** First night session: Sunday 2026-12-06 21:00 New York (EST). Earlier nights had no trading. */
export const US_NIGHT_SESSION_START_MS = Date.UTC(2026, 11, 7, 2);

export type UsTradingDay = UsSession & {
  /** 21:00 New York the evening before; null before 23/5 trading started. */
  nightStart: number | null;
  /** 04:00 New York. */
  preStart: number;
  /** 20:00 New York, or 17:00 after an early close. */
  postEnd: number;
};

/** The extended trading day around a regular session. */
export function usTradingDay(session: UsSession): UsTradingDay {
  // DST switches at 02:00 on a Sunday, so no session's evening-before to open spans a switch.
  const nightStart = session.open - 12.5 * HOUR_MS;
  return {
    ...session,
    nightStart: nightStart >= US_NIGHT_SESSION_START_MS ? nightStart : null,
    preStart: session.open - 5.5 * HOUR_MS,
    postEnd: session.close + 4 * HOUR_MS,
  };
}

export type UsMarketPhase = "night" | "pre" | "open" | "post" | "pause" | "closed";

/**
 * Where the US market is at `nowMs` under 23/5 trading: the night session, pre-market, the regular
 * session, post-market, the nightly one-hour pause, or closed (weekend, holiday, or before 23/5 a night).
 * `day` is the trading day running now or coming next; `phaseEnd` is when the current phase ends.
 */
export function usMarketState(nowMs: number) {
  let current: UsSession | null = null;
  for (let day = Math.floor(nowMs / DAY_MS) * DAY_MS - DAY_MS; !current; day += DAY_MS) {
    const session = usSessionOn(day);
    if (session && usTradingDay(session).postEnd > nowMs) current = session;
  }
  const day = usTradingDay(current!);
  const previous = previousSession(current!);
  const start = day.nightStart ?? day.preStart;
  let phase: UsMarketPhase;
  let phaseEnd: number;
  if (nowMs >= day.close) [phase, phaseEnd] = ["post", day.postEnd];
  else if (nowMs >= day.open) [phase, phaseEnd] = ["open", day.close];
  else if (nowMs >= day.preStart) [phase, phaseEnd] = ["pre", day.open];
  else if (nowMs >= start) [phase, phaseEnd] = ["night", day.preStart];
  // Between two trading days: the nightly pause (one hour) or a weekend / holiday / pre-23/5 night.
  else [phase, phaseEnd] = [start - usTradingDay(previous).postEnd <= 1.5 * HOUR_MS ? "pause" : "closed", start];
  const inSession = phase === "open";
  return {
    phase,
    phaseEnd,
    day,
    /** The running regular session, if any. */
    session: inSession ? current : null,
    /** The most recent regular session that has closed. */
    lastClosed: nowMs >= day.close ? current! : previous,
    /** The next regular session to open. */
    next: nowMs < day.open ? current! : nextSession(current!),
  };
}

function nextSession(session: UsSession) {
  for (let day = Math.floor(session.open / DAY_MS) * DAY_MS + DAY_MS; ; day += DAY_MS) {
    const found = usSessionOn(day);
    if (found) return found;
  }
}

function previousSession(session: UsSession) {
  for (let day = Math.floor(session.open / DAY_MS) * DAY_MS - DAY_MS; ; day -= DAY_MS) {
    const found = usSessionOn(day);
    if (found) return found;
  }
}
