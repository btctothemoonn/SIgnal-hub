import assert from "node:assert/strict";
import {
  CALENDAR_RULES, boardEvents, earningsContracts, earningsFor, macroEventsNear, macroLabel, mergeSourceEvents, newYorkDate,
  newYorkTime, parseFinnhubEarnings, parseFomcCalendar, parseForexFactoryWeek,
} from "./market-calendar.ts";

const H = 3_600_000, D = 24 * H;

// New York time with daylight saving: 14:00 EDT is 18:00 UTC, 14:00 EST is 19:00 UTC.
assert.equal(new Date(newYorkTime("2026-07-29", 14)).toISOString(), "2026-07-29T18:00:00.000Z");
assert.equal(new Date(newYorkTime("2026-12-09", 14)).toISOString(), "2026-12-09T19:00:00.000Z");
assert.equal(newYorkDate(Date.parse("2026-12-10T03:00:00Z")), "2026-12-09", "22:00 EST is still the 9th in New York");

// FOMC: the same markup as federalreserve.gov/monetarypolicy/fomccalendars.htm (2026-11 snapshot).
const row = (month, dates, shaded = "") => `<div class="${shaded}row fomc-meeting" "> <div class="${shaded}fomc-meeting__month col-xs-5 col-sm-3 col-md-2"><strong>${month}</strong></div>
  <div class="fomc-meeting__date col-xs-4 col-sm-9 col-md-10 col-lg-1">${dates}</div> <div class="col-xs-12">Statement</div></div>`;
const page = `<h4><a id="1">2026 FOMC Meetings</a></h4></div> ${row("January", "27-28")} ${row("March", "17-18*", "fomc-meeting--shaded ")}
  ${row("April", "28-29")} ${row("June", "16-17*")} ${row("July", "28-29")} ${row("August", "22 (notation vote)")}
  ${row("September", "15-16*")} ${row("October", "27-28")} ${row("December", "8-9*")}
  <h4><a>2025 FOMC Meetings</a></h4> ${row("Apr/May", "30-1")}
  <h4><a>2027 FOMC Meetings</a></h4> ${row("January", "26-27")} ${row("March", "16-17")}`;
const fomc = parseFomcCalendar(page, Date.parse("2026-12-03T00:00:00Z"));
assert.equal(fomc.length, 11, "eight 2026 meetings, one 2025 and two 2027; the notation vote is skipped");
const december = fomc.find(event => event.id === "fomc:2026-12-09");
assert.equal(new Date(december.atMs).toISOString(), "2026-12-09T19:00:00.000Z", "statement at 14:00 New York on the last day");
assert.match(december.detail, /点阵图/, "an asterisk marks projections");
assert.doesNotMatch(fomc.find(event => event.id === "fomc:2026-10-28").detail, /点阵图/);
assert.ok(fomc.some(event => event.id === "fomc:2025-05-01"), "a meeting across two months ends in the second");
assert.throws(() => parseFomcCalendar("<html>moved</html>", Date.parse("2026-12-03T00:00:00Z")), /no 2026 meetings/);

// Forex Factory weekly feed: high-impact US releases only, one event per release minute.
const ff = parseForexFactoryWeek([
  { title: "Average Hourly Earnings m/m", country: "USD", date: "2026-12-04T08:30:00-05:00", impact: "High", forecast: "0.3%", previous: "0.4%" },
  { title: "Non-Farm Employment Change", country: "USD", date: "2026-12-04T08:30:00-05:00", impact: "High", forecast: "92K", previous: "165K" },
  { title: "Unemployment Rate", country: "USD", date: "2026-12-04T08:30:00-05:00", impact: "High", forecast: "4.1%", previous: "4.1%" },
  { title: "ISM Services PMI", country: "USD", date: "2026-12-03T10:00:00-05:00", impact: "Medium", forecast: "54.6", previous: "54.5" },
  { title: "CPI y/y", country: "CAD", date: "2026-12-04T08:30:00-05:00", impact: "High" },
  { title: "Core CPI m/m", country: "USD", date: "2026-12-10T08:30:00-05:00", impact: "High", forecast: "0.3%", previous: "" },
  { title: "Federal Funds Rate", country: "USD", date: "2026-12-09T14:00:00-05:00", impact: "High", forecast: "3.50%", previous: "3.75%" },
]);
assert.deepEqual(ff.map(event => [event.title, event.kind]), [["非农就业", "macro"], ["FOMC 利率决议", "fomc"], ["CPI", "macro"]]);
assert.equal(new Date(ff[0].atMs).toISOString(), "2026-12-04T13:30:00.000Z");
assert.deepEqual(ff[0].rows.map(row => row.title), ["Non-Farm Employment Change", "Average Hourly Earnings m/m", "Unemployment Rate"], "the headline figure first");
assert.equal(ff[2].rows[0].previous, null, "an empty previous value is missing, not \"\"");
assert.throws(() => parseForexFactoryWeek({ error: "rate limited" }), /not a list/);
assert.equal(macroLabel("Prelim UoM Consumer Sentiment"), "Prelim UoM Consumer Sentiment", "unknown titles stay as they are");

// Finnhub earnings for the board's names; a leveraged product follows the name it tracks.
const contracts = earningsContracts(["NVDAUSDT", "NVDLUSDT", "QQQUSDT", "1000XUSDT"], { NVDLUSDT: { base: "NVDAUSDT" } });
assert.deepEqual([...contracts], [["NVDA", "NVDAUSDT"], ["QQQ", "QQQUSDT"]]);
const earnings = parseFinnhubEarnings({ earningsCalendar: [
  { symbol: "NVDA", date: "2026-12-16", hour: "amc", quarter: 4, year: 2027 },
  { symbol: "AAPL", date: "2026-12-16", hour: "bmo" },
  { symbol: "NVDA", date: "2026-12-16", hour: "amc", quarter: 4, year: 2027 },
] }, contracts);
assert.equal(earnings.length, 1, "names off the board and duplicate rows are dropped");
assert.equal(earnings[0].symbol, "NVDAUSDT");
assert.equal(new Date(earnings[0].atMs).toISOString(), "2026-12-16T21:05:00.000Z", "after the close: 16:05 New York");
assert.equal(earnings[0].detail, "2027 财年 Q4");
assert.throws(() => parseFinnhubEarnings({ error: "limit" }, contracts), /no calendar/);

// Merging: last week's releases stay two weeks for card tags; a future event missing from the new fetch is gone.
const now = Date.parse("2026-12-07T00:00:00Z");
const merged = mergeSourceEvents([
  { id: "old-nfp", kind: "macro", source: "forexfactory", atMs: now - 3 * D, title: "非农就业" },
  { id: "ancient", kind: "macro", source: "forexfactory", atMs: now - CALENDAR_RULES.keepPastMs - H, title: "CPI" },
  { id: "moved", kind: "macro", source: "forexfactory", atMs: now + D, title: "PPI" },
], [{ id: "cpi", kind: "macro", source: "forexfactory", atMs: now + 3 * D, title: "CPI" }], now);
assert.deepEqual(merged.map(event => event.id), ["old-nfp", "cpi"]);

// The official FOMC date replaces the weekly feed's copy of the same decision.
const shown = boardEvents([...fomc, ...ff]);
assert.equal(shown.filter(event => event.kind === "fomc" && newYorkDate(event.atMs) === "2026-12-09").length, 1);
assert.equal(shown.find(event => newYorkDate(event.atMs) === "2026-12-09").source, "fed");

// Tags: a macro release within 12 hours of a signal; earnings within 7 days ahead or 3 days back.
assert.deepEqual(macroEventsNear(shown, Date.parse("2026-12-04T20:00:00Z")).map(event => event.title), ["非农就业"]);
assert.deepEqual(macroEventsNear(shown, Date.parse("2026-12-05T08:00:00Z")), [], "18 hours after payrolls");
assert.equal(earningsFor(earnings, "NVDAUSDT", Date.parse("2026-12-10T00:00:00Z"))?.id, "earn:NVDA:2026-12-16");
assert.equal(earningsFor(earnings, "NVDAUSDT", Date.parse("2026-12-01T00:00:00Z")), null, "more than a week ahead");
assert.equal(earningsFor(earnings, "NVDAUSDT", Date.parse("2026-12-18T00:00:00Z"))?.id, "earn:NVDA:2026-12-16", "just reported");
assert.equal(earningsFor(earnings, "NVDAUSDT", Date.parse("2026-12-21T00:00:00Z")), null);
console.log("ok - market calendar parses FOMC, weekly releases and earnings, and tags signals");
