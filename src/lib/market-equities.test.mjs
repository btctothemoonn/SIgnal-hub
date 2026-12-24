import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEquitySnapshot, classifyEquity, equityBoardLists } from "./market-equities.ts";
import { usSessionsBetween } from "./us-market-calendar.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 2, 6, 35); // overnight after the 2026-12-01 session
const SESSIONS = usSessionsBetween(NOW - 50 * 24 * H, NOW);

/**
 * Hourly bars where every hour up to a session's close trades at that session's close, the quote
 * volume is 500k per in-session hour, and hours after the last close trade at `after` with 50k each.
 */
function bars(closes, { after = closes.at(-1), from = SESSIONS.length - closes.length } = {}) {
  const sessions = SESSIONS.slice(from);
  const out = [];
  let k = 0;
  for (let t = sessions[0].close - 24 * H; t + H <= NOW; t += H) {
    while (k < sessions.length && sessions[k].close < t + H) k++;
    const inSession = k < sessions.length && t + H > sessions[k].open;
    const close = k < sessions.length ? closes[k] : after;
    out.push({ hourMs: t, close, quoteVolume: k >= sessions.length ? 50_000 : inSession ? 500_000 : 0 });
  }
  return out;
}
const flat = (n, v = 100) => Array.from({ length: n }, () => v);

test("a symbol's last session, previous close, open+30m price and off-hours volume", () => {
  const state = classifyEquity("AAPLUSDT", bars([...flat(20), 100, 104], { after: 110 }), NOW);
  assert.equal(state.lastSession, "2026-12-01");
  assert.equal(state.lastClose, 104);
  assert.equal(state.prevClose, 100);
  assert.equal(state.open30, 104);
  assert.equal(state.liveOpen30, null);
  // 7 in-session hours (09:30 pre-open bar through the close) at 500k.
  assert.equal(state.sessionVolume, 3_500_000);
  // From the 21:00 close to 06:00: nine hourly bars of 50k.
  assert.equal(state.offVolume, 450_000);
  assert.equal(state.spark.length, 20);
});

test("a +30% pump that closes 15% off its peak below the prior 3 closes is a breakdown until a 12% bounce", () => {
  const pump = [...flat(20), 110, 120, 130, 140, 130, 125];
  const medium = classifyEquity("OKLOUSDT", bars([...pump, 115]), NOW);
  assert.deepEqual(medium.breakdown, { pumpPct: 40, peak: 140, peakSession: SESSIONS.at(-4).key, base: 100,
    triggerSession: "2026-12-01", triggerPrice: 115, strong: false, lowSince: 115 });
  assert.equal(classifyEquity("OKLOUSDT", bars([...pump, 100]), NOW).breakdown.strong, true, "25% off the peak at the trigger");
  // A later close 12% above the lowest close since ends it; so does a close back above the peak.
  assert.equal(classifyEquity("OKLOUSDT", bars([...pump, 115, 129]), NOW).breakdown, undefined);
  assert.equal(classifyEquity("OKLOUSDT", bars([...pump, 115, 120]), NOW).breakdown.triggerSession, SESSIONS.at(-2).key);
  // A +20% pump, or a close still above the prior lows, is not one.
  assert.equal(classifyEquity("XUSDT", bars([...flat(20), 105, 110, 115, 120, 112, 110, 101]), NOW).breakdown, undefined);
  // Folded leveraged (LEVERAGED) and decaying volatility/rate (NO_SIGNAL) products never produce breakdowns.
  assert.equal(classifyEquity("NVDLUSDT", bars([...pump, 100]), NOW).breakdown, undefined);
  assert.equal(classifyEquity("UVXYUSDT", bars([...pump, 100]), NOW).breakdown, undefined);
  // Unfolded (NVD, DAMD, RAM, KORU) and standalone (ANUU, ANDD) leveraged products, plus 1x STXX, keep normal breakdown evaluation.
  for (const sym of ["NVDUSDT", "DAMDUSDT", "RAMUSDT", "KORUUSDT", "ANUUUSDT", "ANDDUSDT", "STXXUSDT"]) {
    assert.equal(classifyEquity(sym, bars([...pump, 100]), NOW).breakdown?.strong, true, `${sym} must produce strong breakdown`);
  }
});

test("+15% over 5 sessions within 3% of the 20-session high is a strong (watch) name", () => {
  const strongBars = bars([...flat(22), 104, 108, 112, 116, 120]);
  const state = classifyEquity("BEUSDT", strongBars, NOW);
  assert.deepEqual(state.strong, { gainPct: 20, high: 120 });
  assert.equal(classifyEquity("BEUSDT", bars([...flat(22), 104, 108, 112, 116, 113]), NOW).strong, undefined, "13% is not enough");
  assert.equal(classifyEquity("NVDLUSDT", strongBars, NOW).strong, undefined);
  for (const sym of ["NVDUSDT", "DAMDUSDT", "RAMUSDT", "KORUUSDT", "ANUUUSDT", "ANDDUSDT", "STXXUSDT"]) {
    assert.deepEqual(classifyEquity(sym, strongBars, NOW).strong, { gainPct: 20, high: 120 }, `${sym} must produce strong state`);
  }
});

test("the board lists off-hours moves, the last gap, breakdowns and strong names, folding leveraged products", () => {
  const series = new Map([
    ["MRVLUSDT", bars([...flat(20), 100, 100])],
    ["MVLLUSDT", bars([...flat(20), 50, 50])],
    ["ANTUSDT", bars([...flat(20), 100, 100])],
    ["ANUUUSDT", bars([...flat(20), 20, 20])],
    ["ANDDUSDT", bars([...flat(20), 20, 20])],
    ["CBRSUSDT", bars([...flat(20), 100, 126])],
    ["OKLOUSDT", bars([...flat(20), 110, 120, 130, 140, 130, 125, 115])],
    ["THINUSDT", bars([...flat(20), 100, 100]).map(bar => ({ ...bar, quoteVolume: bar.quoteVolume / 10 }))],
  ]);
  const snapshot = buildEquitySnapshot(series, NOW);
  assert.equal(snapshot.lastSession, "2026-12-01");
  const quote = price => ({ price, updatedAt: new Date(NOW).toISOString() });
  const lists = equityBoardLists(snapshot, new Map([
    ["MRVLUSDT", quote(92)], ["MVLLUSDT", quote(42)], ["ANTUSDT", quote(105)], ["ANUUUSDT", quote(22)], ["ANDDUSDT", quote(18)],
    ["CBRSUSDT", quote(127)], ["OKLOUSDT", quote(114)], ["THINUSDT", quote(80)],
  ]), NOW);
  assert.equal(lists.market.phase, "closed", "before 23/5 trading began (2026-12-06) a weeknight had no session");
  // MRVL -8% with its 2x product folded in; ANUU/ANDD stay standalone (not folded into ANT); MVLL and THIN are excluded.
  assert.deepEqual(lists.offHours.map(row => [row.symbol, Math.round(row.movePct), row.leveraged.map(l => l.symbol)]), [
    ["ANUUUSDT", 10, []], ["ANDDUSDT", -10, []], ["MRVLUSDT", -8, ["MVLLUSDT"]], ["ANTUSDT", 5, []],
  ]);
  assert.equal(lists.offHours[0].thin, true, "450k traded since the close is under the 1M thin line");
  // CBRS opened 26% up; OKLO's breakdown session also gapped 8% down (125 -> 115).
  assert.deepEqual(lists.gaps.map(row => [row.symbol, Math.round(row.gapPct), row.live]), [["CBRSUSDT", 26, false], ["OKLOUSDT", -8, false]]);
  assert.deepEqual(lists.breakdowns.map(row => [row.symbol, Math.round(row.drawdownPct)]), [["OKLOUSDT", 19]]);
  // The live price can end a breakdown before the next close: 12% above the lowest close since.
  assert.deepEqual(equityBoardLists(snapshot, new Map([["OKLOUSDT", quote(129)]]), NOW).breakdowns, []);

  // In session the gap is today's: the live price until the open+30m bar arrives.
  const open = Date.UTC(2026, 11, 2, 14, 45);
  const inSession = equityBoardLists(snapshot, new Map([["MRVLUSDT", quote(95)], ["CBRSUSDT", quote(127)]]), open);
  assert.equal(inSession.market.phase, "open");
  assert.deepEqual(inSession.offHours, []);
  assert.deepEqual(inSession.gaps.map(row => [row.symbol, Math.round(row.gapPct), row.live, row.sinceOpenPct]), [["MRVLUSDT", -5, true, null]]);
});
