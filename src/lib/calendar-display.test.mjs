import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarItems, calendarWeeks, countdown, dayKey, earningsWhen, nextUp } from "./calendar-display.ts";
import { contractHoldings } from "./equity-holdings.ts";

const H = 3_600_000;
const earn = (ticker, nyDate, timing) => ({
  id: `earn:${ticker}:${nyDate}`, kind: "earnings", source: "finnhub", title: `${ticker} 财报`, symbol: `${ticker}USDT`, timing,
  // Stored like the parser does: 08:00 / 16:05 / 12:00 New York (EST in December: +5h).
  atMs: Date.parse(`${nyDate}T00:00:00Z`) + ({ bmo: 13, amc: 21.0833, dmh: 17 }[timing] ?? 13) * H,
});
const events = [
  { id: "fomc:2026-12-09", kind: "fomc", source: "fed", atMs: Date.parse("2026-12-09T19:00:00Z"), title: "FOMC 利率决议", detail: "含经济预测（点阵图），14:30 美东发布会" },
  { id: "cpi", kind: "macro", source: "forexfactory", atMs: Date.parse("2026-12-10T13:30:00Z"), title: "CPI", rows: [{ title: "CPI m/m", forecast: "-0.1%", previous: "0.4%" }] },
  earn("SNPS", "2026-12-08", "amc"), earn("AVGO", "2026-12-09", "amc"), earn("ADBE", "2026-12-09", "amc"),
  earn("CIEN", "2026-12-10", "bmo"), earn("FWDI", "2026-12-11", null), earn("MU", "2026-12-17", "amc"),
];
// Holding SOXL (folds into SOXX), SK hynix and NVDA.
const holdings = contractHoldings(
  [{ symbol: "SOXLUSDT", side: "LONG" }, { symbol: "SKHYNIXUSDT", side: "LONG" }, { symbol: "NVDAUSDT", side: "LONG" }, { symbol: "BTCUSDT", side: "SHORT" }],
  new Set(["SOXLUSDT", "SKHYNIXUSDT", "NVDAUSDT"]),
);
const now = Date.parse("2026-12-08T06:27:00Z"); // Tue 14:27 UTC+8

test("everything lands on its UTC+8 day and time; earnings get an estimated window", () => {
  const items = calendarItems(events, holdings);
  const byTitle = Object.fromEntries(items.map(item => [item.kind === "earnings" ? item.tickers.map(t => t.ticker).join("+") : item.title, item]));
  assert.equal(byTitle["FOMC 利率决议"].day, "2026-12-10");
  assert.equal(byTitle["FOMC 利率决议"].time, "03:00");
  assert.equal(byTitle["FOMC 利率决议"].detail, "点阵图 · 03:30 发布会", "the press conference converted, not 14:30 New York");
  assert.equal(byTitle.CPI.time, "21:30");
  assert.match(byTitle.CPI.detail, /预期 -0\.1% · 前值 0\.4%/);
  // After the close on New York 12/8 is the early morning of 12/9 in UTC+8.
  assert.deepEqual([byTitle.SNPS.day, byTitle.SNPS.time, byTitle.SNPS.range, byTitle.SNPS.session], ["2026-12-09", "≈05:00", "05:00–05:30", "盘后"]);
  // Before the open: 06:00-08:30 New York is 19:00-21:30 UTC+8 the same day.
  assert.deepEqual([byTitle.CIEN.day, byTitle.CIEN.time, byTitle.CIEN.range], ["2026-12-10", "≈20:00", "19:00–21:30"]);
  assert.deepEqual([byTitle.FWDI.day, byTitle.FWDI.time, byTitle.FWDI.range], ["2026-12-11", "未定", null]);
  // In summer (EDT) the same session is an hour earlier.
  assert.equal(earningsWhen(earn("X", "2027-07-14", "amc")).time, "≈04:00");
  assert.deepEqual(earningsWhen(earn("NVDA", "2026-12-08", "amc")), { date: "12/9", time: "≈05:00", atMs: Date.parse("2026-12-08T21:00:00Z") });
});

test("same-session earnings form one item; held and related names come first and mark it", () => {
  const items = calendarItems(events, holdings);
  const dec10 = items.find(item => item.kind === "earnings" && item.day === "2026-12-10" && item.session === "盘后");
  assert.deepEqual(dec10.tickers.map(t => t.ticker), ["AVGO", "ADBE"], "AVGO is a SOXX constituent");
  assert.equal(dec10.mine, "related");
  assert.deepEqual(dec10.tickers[0].relations, [{ held: "SOXX", heldName: "SOXL", reason: "成分股" }, { held: "NVDA", heldName: "NVDA", reason: "AI 芯片同业" }]);
  const mu = items.find(item => item.tickers.some(t => t.ticker === "MU"));
  assert.deepEqual(mu.tickers[0].relations.map(r => `${r.heldName} ${r.reason}`), ["SOXL 成分股", "SK海力士 存储同业", "NVDA HBM 供应"]);
  assert.equal(items.find(item => item.tickers.some(t => t.ticker === "SNPS")).mine, "related", "SNPS is in the semis list");
  assert.equal(items.find(item => item.tickers.some(t => t.ticker === "FWDI")).mine, null);
  // Holding the name itself.
  const own = calendarItems([earn("NVDA", "2026-12-08", "amc")], holdings);
  assert.equal(own[0].mine, "held");
  assert.equal(own[0].tickers[0].held[0].instrument, "NVDAUSDT");
  // Unknown-time rows sort last in their day; items are in time order overall.
  const order = items.map(item => item.atMs);
  assert.ok(items.findIndex(item => item.time === "未定") > items.findIndex(item => item.title === "CPI"));
  assert.ok(order.slice(0, 5).every((at, i, all) => i === 0 || at >= all[i - 1]));
});

test("next up favours macro and holdings; weeks cover the look-ahead from Monday", () => {
  const items = calendarItems(events, holdings);
  const next = nextUp(items, now);
  // CIEN (not related to a holding) gives way to CPI.
  assert.deepEqual(next.map(item => item.kind === "earnings" ? item.tickers[0].ticker : item.title), ["SNPS", "FOMC 利率决议", "AVGO", "CPI"]);
  assert.ok(next.some(item => item.title === "FOMC 利率决议"));
  assert.ok(next.every((item, i) => i === 0 || item.atMs >= next[i - 1].atMs));
  assert.ok(!next.some(item => item.time === "未定"));
  const weeks = calendarWeeks(now, now + 14 * 24 * H);
  assert.equal(weeks[0][0], "2026-12-07", "Monday of this week");
  assert.equal(weeks.length, 3);
  assert.equal(dayKey(Date.parse("2026-12-08T16:30:00Z")), "2026-12-09", "after 16:00 UTC is the next UTC+8 day");
  assert.equal(countdown(12 * H + 33 * 60_000), "还有 12 小时 33 分");
  assert.equal(countdown(31 * H), "还有 1 天 7 小时");
});
