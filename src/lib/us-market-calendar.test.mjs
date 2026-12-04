import assert from "node:assert/strict";
import { test } from "node:test";
import { isUsDaylightTime, usMarketState, usSessionOn, usSessionsBetween } from "./us-market-calendar.ts";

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

test("market state: open, post, overnight, pre and weekend", () => {
  const tue = usMarketState(utc(2026, 12, 1, 16));
  assert.equal(tue.phase, "open");
  assert.equal(tue.session.key, "2026-12-01");
  assert.equal(tue.lastClosed.key, "2026-11-30");
  assert.equal(tue.next.key, "2026-12-02");
  assert.equal(usMarketState(utc(2026, 12, 1, 22)).phase, "post");
  const night = usMarketState(utc(2026, 12, 2, 6, 35));
  assert.equal(night.phase, "overnight");
  assert.equal(night.lastClosed.key, "2026-12-01");
  assert.equal(night.next.open, utc(2026, 12, 2, 14, 30));
  assert.equal(usMarketState(utc(2026, 12, 2, 10)).phase, "pre");
  const weekend = usMarketState(utc(2026, 12, 5, 12));
  assert.equal(weekend.phase, "closed");
  assert.equal(weekend.lastClosed.key, "2026-12-04");
  assert.equal(weekend.next.key, "2026-12-07");
  // Friday post-market is still post; Monday pre-market is pre.
  assert.equal(usMarketState(utc(2026, 12, 4, 22)).phase, "post");
  assert.equal(usMarketState(utc(2026, 12, 7, 10)).phase, "pre");
});
