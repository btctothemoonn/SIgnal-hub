import assert from "node:assert/strict";
import { categoryStats, equityMovers } from "./equity-categories.ts";
import { classifyEquity, equityBoardLists } from "./market-equities.ts";
import { usMarketState, usSessionOn, usTradingDay } from "./us-market-calendar.ts";

const H = 3_600_000;
const thu = usSessionOn(Date.parse("2026-12-10T17:00:00Z"));
const fri = usSessionOn(Date.parse("2026-12-11T17:00:00Z"));
const friDay = usTradingDay(fri);

// The reference close by phase: the previous session before the close, today's after it (2026-12-08 review).
const state = (lastSession, lastClose) => ({ symbol: "ARMUSDT", lastSession, lastClose, sessionVolume: 1, regularVolume: 1 });
const quotes = new Map([["ARMUSDT", { price: 132 }]]);
for (const [label, at, expected] of [
  ["night", friDay.nightStart + H, thu.key], ["pre", friDay.preStart + H, thu.key], ["open", fri.open + H, thu.key],
  ["post", fri.close + H, fri.key], ["closed", Date.parse("2026-12-12T18:00:00Z"), fri.key],
]) {
  const market = usMarketState(at);
  assert.equal(market.lastClosed.key, expected, label);
  const ref = expected === thu.key ? 100 : 120;
  const [m] = equityMovers([state(expected, ref)], quotes, market.lastClosed.key);
  assert.equal(Number(m.changePct.toFixed(2)), Number((100 * (132 / ref - 1)).toFixed(2)), label);
}
// Right after Friday's close the snapshot still ends Thursday: left out, never +32% against Thursday.
assert.deepEqual(equityMovers([state(thu.key, 100)], quotes, usMarketState(fri.close + 60_000).lastClosed.key), []);
// Saturday with Friday's close missing (the snapshot fell back to Thursday): left out, not +25%.
assert.deepEqual(equityMovers([state(thu.key, 80)], new Map([["ARMUSDT", { price: 100 }]]), usMarketState(Date.parse("2026-12-12T18:00:00Z")).lastClosed.key), []);
// Weights use regular-hours volume; snapshots from before the field fall back to session volume.
assert.equal(equityMovers([{ ...state(thu.key, 100), sessionVolume: 10, regularVolume: 1 }], quotes, thu.key)[0].sessionVolume, 1);
assert.equal(equityMovers([{ symbol: "ARMUSDT", lastSession: thu.key, lastClose: 100, sessionVolume: 10 }], quotes, thu.key)[0].sessionVolume, 10);

// The hourly session volume: the 09:00 bar (half pre-market) counts for the floors, not for the weight.
{
  const bars = [];
  for (const s of [thu, fri]) for (let t = s.open - 30 * 60_000; t < s.close; t += H) bars.push({ hourMs: t, close: 100, quoteVolume: t < s.open ? 9_000_000 : 1_000_000 });
  // Sessions need a close bar keyed one hour before the close.
  const st = classifyEquity("NVDAUSDT", bars, fri.close + 2 * H);
  assert.equal(st.lastSession, fri.key);
  // The 09:00 bar (09:00–09:30 pre-market + 09:30–10:00 regular) is prorated by time: half of it counts.
  assert.equal(st.sessionVolume - st.regularVolume, 4_500_000, "half the 09:00 bar is regular trading");
}
// The reviewer's case: 9M traded at 09:35 lands in the 09:00 bar; it now weighs in (prorated) instead of 0.
{
  const bars = (symbol, opening) => [thu, fri].flatMap(s => {
    const out = [];
    for (let t = s.open - 30 * 60_000; t < s.close; t += H) out.push({ hourMs: t, close: 100, quoteVolume: t < s.open ? opening : 1_000_000 / 6 });
    return out;
  });
  const nvda = classifyEquity("NVDAUSDT", bars("NVDAUSDT", 9_000_000), fri.close + 2 * H);
  const amd = classifyEquity("AMDUSDT", bars("AMDUSDT", 0), fri.close + 2 * H);
  const [chips] = categoryStats([
    { symbol: "NVDAUSDT", price: 1, changePct: 10, sessionVolume: nvda.regularVolume },
    { symbol: "AMDUSDT", price: 1, changePct: -10, sessionVolume: amd.regularVolume },
  ], []);
  assert.ok(chips.changePct > 6 && chips.changePct < 8.2, `prorated weight, was ~0%: ${chips.changePct}`);
}

// Category tiles: weighted change, counts, a one-sided market shows only its side, Asian rows without quotes still filterable.
const mover = (symbol, changePct, sessionVolume) => ({ symbol, price: 1, changePct, sessionVolume });
{
  const [chips] = categoryStats([mover("NVDAUSDT", 10, 1_000_000), mover("AMDUSDT", -10, 1_000_000)], []);
  assert.deepEqual([chips.category, chips.changePct, chips.up, chips.down, chips.leader.symbol, chips.laggard.symbol], ["AI 芯片", 0, 1, 1, "NVDAUSDT", "AMDUSDT"]);
  const [mem] = categoryStats([mover("MUUSDT", -4, 1)], []);
  assert.deepEqual([mem.up, mem.down, mem.leader, mem.laggard?.symbol], [0, 1, null, "MUUSDT"], "no 领涨 for a falling name");
  const [up] = categoryStats([mover("MUUSDT", 4, 1)], []);
  assert.deepEqual([up.leader?.symbol, up.laggard], ["MUUSDT", null]);
  const ai = categoryStats([], [{ symbol: "ZHIPUUSDT", pct24h: null }]);
  assert.deepEqual(ai.map(s => [s.category, s.n, s.asiaPct]), [["AI 软件", 1, null]], "an unquoted Asian row keeps its tile");
}

// 盘外异动 after Friday's close, before the snapshot has Friday: no false +20% against Thursday; once it has
// Friday's close (120) a price of 120 is 0%, not listed.
{
  const s = (lastSession, lastClose) => ({ symbol: "NVDAUSDT", lastSession, lastClose, prevClose: 90, open30: null, liveOpen30: null,
    sessionVolume: 5_000_000, offVolume: 2_000_000, spark: [] });
  const q = new Map([["NVDAUSDT", { price: 120, updatedAt: "" }]]);
  const at = fri.close + H;
  assert.deepEqual(equityBoardLists({ hourMs: 0, computedAt: "", lastSession: thu.key, symbols: [s(thu.key, 100)] }, q, at).offHours, []);
  assert.deepEqual(equityBoardLists({ hourMs: 0, computedAt: "", lastSession: fri.key, symbols: [s(fri.key, 120)] }, q, at).offHours, []);
  const sat = Date.parse("2026-12-12T18:00:00Z");
  const moved = equityBoardLists({ hourMs: 0, computedAt: "", lastSession: fri.key, symbols: [s(fri.key, 100)] }, q, sat).offHours;
  assert.equal(Math.round(moved[0].movePct), 20, "a real weekend move against Friday's close still shows");
}

console.log("ok - equity categories and reference closes");
