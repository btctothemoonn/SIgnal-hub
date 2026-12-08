import assert from "node:assert/strict";
import { test } from "node:test";
import { US_NIGHT_SESSION_START_MS, isUsDaylightTime, usMarketState, usSessionOn, usSessionsBetween, usTradingDay } from "./us-market-calendar.ts";

const utc = (y, m, d, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min);

test("daylight time switches on the second Sunday of March and the first Sunday of November", () => {
  assert.equal(isUsDaylightTime(utc(2026, 3, 8, 6, 59)), false);
  assert.equal(isUsDaylightTime(utc(2026, 3, 8, 7)), true);
  assert.equal(isUsDaylightTime(utc(2026, 11, 1, 5, 59)), true);
  assert.equal(isUsDaylightTime(utc(2026, 11, 1, 6)), false);
  assert.equal(isUsDaylightTime(utc(2027, 3, 14, 7)), true);
});

test("sessions open at 09:30 New York in both offsets, skip weekends and holidays, and close early", () => {
  assert.deepEqual(usSessionOn(utc(2026, 7, 1)), { key: "2026-07-01", open: utc(2026, 7, 1, 13, 30), close: utc(2026, 7, 1, 20), early: false });
  assert.deepEqual(usSessionOn(utc(2026, 12, 1)), { key: "2026-12-01", open: utc(2026, 12, 1, 14, 30), close: utc(2026, 12, 1, 21), early: false });
  assert.equal(usSessionOn(utc(2026, 7, 3)), null, "Independence Day observed");
  assert.equal(usSessionOn(utc(2026, 11, 26)), null, "Thanksgiving");
  assert.equal(usSessionOn(utc(2026, 11, 28)), null, "Saturday");
  assert.deepEqual(usSessionOn(utc(2026, 11, 27)), { key: "2026-11-27", open: utc(2026, 11, 27, 14, 30), close: utc(2026, 11, 27, 18), early: true });
  assert.deepEqual(usSessionsBetween(utc(2026, 11, 25), utc(2026, 12, 1, 23)).map(s => s.key),
    ["2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01"]);
  // 2028: New Year's Day is a Saturday, so the last session of 2027 still trades; Good Friday and July 3 early close.
  assert.equal(usSessionOn(utc(2027, 12, 31))?.key, "2027-12-31");
  assert.equal(usSessionOn(utc(2028, 4, 14)), null, "Good Friday 2028");
  assert.equal(usSessionOn(utc(2028, 7, 3))?.early, true);
  assert.equal(usSessionOn(utc(2028, 11, 23)), null, "Thanksgiving 2028");
});

test("23/5 market state: night, pre, open, post, pause and weekend (New York in EST, UTC-5)", () => {
  const night = usMarketState(utc(2026, 12, 8, 6, 30)); // Tue 01:30 New York
  assert.equal(night.phase, "night");
  assert.equal(night.phaseEnd, utc(2026, 12, 8, 9), "night ends at 04:00 New York");
  assert.equal(night.day.key, "2026-12-08");
  assert.equal(night.day.nightStart, utc(2026, 12, 8, 2), "Monday 21:00 New York");
  assert.equal(night.lastClosed.key, "2026-12-07");
  assert.equal(night.next.key, "2026-12-08");
  assert.equal(usMarketState(utc(2026, 12, 8, 10)).phase, "pre");
  const open = usMarketState(utc(2026, 12, 8, 16));
  assert.equal(open.phase, "open");
  assert.equal(open.session.key, "2026-12-08");
  assert.equal(open.phaseEnd, utc(2026, 12, 8, 21));
  assert.equal(open.lastClosed.key, "2026-12-07");
  assert.equal(open.next.key, "2026-12-09");
  const post = usMarketState(utc(2026, 12, 8, 22));
  assert.equal(post.phase, "post");
  assert.equal(post.lastClosed.key, "2026-12-08");
  assert.equal(post.phaseEnd, utc(2026, 12, 9, 1), "post-market ends at 20:00 New York");
  const pause = usMarketState(utc(2026, 12, 9, 1, 30));
  assert.equal(pause.phase, "pause");
  assert.equal(pause.phaseEnd, utc(2026, 12, 9, 2));
  assert.equal(pause.day.key, "2026-12-09");
  assert.equal(usMarketState(utc(2026, 12, 9, 2, 30)).phase, "night");
  // Friday 20:30 New York to Sunday 21:00 is closed; Sunday evening opens Monday's night session.
  const weekend = usMarketState(utc(2026, 12, 12, 1, 30));
  assert.equal(weekend.phase, "closed");
  assert.equal(weekend.phaseEnd, utc(2026, 12, 14, 2));
  assert.equal(weekend.lastClosed.key, "2026-12-11");
  assert.equal(weekend.next.key, "2026-12-14");
  assert.equal(usMarketState(utc(2026, 12, 13, 12)).phase, "closed");
  assert.equal(usMarketState(utc(2026, 12, 14, 3)).phase, "night");
});

test("23/5 around holidays and early closes, and nights before the launch", () => {
  // Christmas Eve closes at 13:00, post-market to 17:00, then nothing until Sunday 12-27 21:00.
  const eve = usMarketState(utc(2026, 12, 24, 21));
  assert.equal(eve.phase, "post");
  assert.equal(eve.phaseEnd, utc(2026, 12, 24, 22));
  const christmas = usMarketState(utc(2026, 12, 24, 22, 30));
  assert.equal(christmas.phase, "closed");
  assert.equal(christmas.phaseEnd, utc(2026, 12, 28, 2));
  assert.equal(christmas.next.key, "2026-12-28");
  // Before Sunday 2026-12-06 21:00 New York there was no night session.
  const old = usMarketState(utc(2026, 12, 2, 6, 35));
  assert.equal(old.phase, "closed");
  assert.equal(old.lastClosed.key, "2026-12-01");
  assert.equal(old.next.open, utc(2026, 12, 2, 14, 30));
  assert.equal(usMarketState(utc(2026, 12, 2, 10)).phase, "pre");
  assert.equal(usTradingDay(usSessionOn(utc(2026, 12, 4))).nightStart, null);
  assert.equal(usTradingDay(usSessionOn(utc(2026, 12, 7))).nightStart, US_NIGHT_SESSION_START_MS);
  // Summer (EDT): night 01:00-08:00 UTC.
  assert.equal(usTradingDay(usSessionOn(utc(2027, 7, 7))).nightStart, utc(2027, 7, 7, 1));
});
