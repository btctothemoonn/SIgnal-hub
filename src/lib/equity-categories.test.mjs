import assert from "node:assert/strict";
import { categoryStats, equityMovers } from "./equity-categories.ts";
import { classifyEquity, equityBoardLists } from "./market-equities.ts";
import { usSessionOn } from "./us-market-calendar.ts";

const H = 3_600_000;
const thu = usSessionOn(Date.parse("2026-12-10T17:00:00Z"));
const fri = usSessionOn(Date.parse("2026-12-11T17:00:00Z"));

// 2026-12-09: the change is today's, from 00:00 SGT (the quote's dayPct), not from the last regular close.
const state = (lastClose) => ({ symbol: "ARMUSDT", lastSession: "2026-12-10", lastClose, sessionVolume: 1, regularVolume: 1 });
assert.deepEqual(equityMovers([state(100)], new Map([["ARMUSDT", { price: 132, dayPct: 2.5 }]])),
  [{ symbol: "ARMUSDT", price: 132, changePct: 2.5, sessionVolume: 1 }]);
// No open for today yet (just after midnight): the last close shows, with no change, never a close-based one.
assert.deepEqual(equityMovers([state(100)], new Map([["ARMUSDT", { price: 132, dayPct: null }]]))[0].changePct, null);
assert.deepEqual(equityMovers([state(100)], new Map())[0], { symbol: "ARMUSDT", price: 100, changePct: null, sessionVolume: 1 });
// Weights use regular-hours volume; snapshots from before the field fall back to session volume.
assert.equal(equityMovers([{ ...state(100), sessionVolume: 10, regularVolume: 1 }], new Map())[0].sessionVolume, 1);
assert.equal(equityMovers([{ symbol: "ARMUSDT", lastClose: 100, sessionVolume: 10 }], new Map())[0].sessionVolume, 10);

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
  const ai = categoryStats([], [{ symbol: "ZHIPUUSDT", dayPct: null }]);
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

// Unfolded leveraged products (NVD, DAMD, KORU…) never enter the movers either.
assert.deepEqual(equityMovers([
  { symbol: "NVDUSDT", lastClose: 10, sessionVolume: 1 },
  { symbol: "DAMDUSDT", lastClose: 10, sessionVolume: 1 },
  { symbol: "KORUUSDT", lastClose: 10, sessionVolume: 1 },
], new Map()), []);

// Standalone leveraged products (ANUU, ANDD) DO appear in movers with their own price and day change,
// but NEVER skew category averages, up/down counts, n, or leader/laggard.
{
  const movers = equityMovers([
    { symbol: "ANTUSDT", lastClose: 100, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "PLTRUSDT", lastClose: 50, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "ANUUUSDT", lastClose: 20, sessionVolume: 50_000_000, regularVolume: 50_000_000 },
    { symbol: "ANDDUSDT", lastClose: 20, sessionVolume: 50_000_000, regularVolume: 50_000_000 },
    { symbol: "STXXUSDT", lastClose: 500, sessionVolume: 2_000_000, regularVolume: 2_000_000 },
  ], new Map([
    ["ANTUSDT", { price: 102, dayPct: 2 }],
    ["PLTRUSDT", { price: 49, dayPct: -2 }],
    ["ANUUUSDT", { price: 28, dayPct: 40 }],
    ["ANDDUSDT", { price: 12, dayPct: -40 }],
    ["STXXUSDT", { price: 550, dayPct: 10 }],
  ]));
  assert.deepEqual(movers.map(m => [m.symbol, m.price, m.changePct]), [
    ["ANTUSDT", 102, 2],
    ["PLTRUSDT", 49, -2],
    ["ANUUUSDT", 28, 40],
    ["ANDDUSDT", 12, -40],
    ["STXXUSDT", 550, 10],
  ]);
  const stats = categoryStats(movers, []);
  const aiSoft = stats.find(s => s.category === "AI 软件");
  assert.deepEqual([aiSoft.n, aiSoft.changePct, aiSoft.up, aiSoft.down, aiSoft.leader?.symbol, aiSoft.laggard?.symbol],
    [2, 0, 1, 1, "ANTUSDT", "PLTRUSDT"], "ANUU/ANDD must not affect AI 软件 category stats");
  // STXX is 1x Seagate stock: counts normally in 硬盘 category stats.
  const hdd = stats.find(s => s.category === "硬盘");
  assert.deepEqual([hdd.n, hdd.changePct, hdd.up, hdd.down, hdd.leader?.symbol, hdd.laggard],
    [1, 10, 1, 0, "STXXUSDT", null], "STXX counts in 硬盘 category stats");
  // A category with only a standalone leveraged mover still keeps a filterable tile without stats.
  const onlyStandalone = categoryStats([mover("ANUUUSDT", 25, 10_000_000)], []);
  assert.deepEqual(onlyStandalone.map(s => [s.category, s.n, s.changePct, s.up, s.down, s.leader, s.laggard]),
    [["AI 软件", 0, null, 0, 0, null, null]]);
}

// Reclassified normal contracts count in their new categories' stats.
{
  const moved = equityMovers([
    { symbol: "AGPUUSDT", lastClose: 10, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "SHAZUSDT", lastClose: 20, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "LYTEUSDT", lastClose: 25, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "KSTRUSDT", lastClose: 18, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "ZCSHUSDT", lastClose: 30, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "CYPHUSDT", lastClose: 15, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "FWDIUSDT", lastClose: 12, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "BNCUSDT", lastClose: 14, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "USDEXUSDT", lastClose: 16, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
    { symbol: "SECZUSDT", lastClose: 22, sessionVolume: 1_000_000, regularVolume: 1_000_000 },
  ], new Map([
    ["AGPUUSDT", { price: 10.6, dayPct: 6 }],
    ["SHAZUSDT", { price: 20.4, dayPct: 2 }],
    ["LYTEUSDT", { price: 26.25, dayPct: 5 }],
    ["KSTRUSDT", { price: 18.54, dayPct: 3 }],
    ["ZCSHUSDT", { price: 31.2, dayPct: 4 }],
    ["CYPHUSDT", { price: 14.7, dayPct: -2 }],
    ["FWDIUSDT", { price: 12.24, dayPct: 2 }],
    ["BNCUSDT", { price: 14.56, dayPct: 4 }],
    ["USDEXUSDT", { price: 16.32, dayPct: 2 }],
    ["SECZUSDT", { price: 22.44, dayPct: 2 }],
  ]));
  assert.equal(moved.length, 10);
  const byCat = new Map(categoryStats(moved, []).map(s => [s.category, s]));
  assert.deepEqual([byCat.get("云厂商").n, byCat.get("云厂商").changePct, byCat.get("云厂商").up, byCat.get("云厂商").down], [2, 4, 2, 0]);
  assert.deepEqual([byCat.get("网络光模块").n, byCat.get("网络光模块").changePct, byCat.get("网络光模块").up, byCat.get("网络光模块").down], [1, 5, 1, 0]);
  assert.deepEqual([byCat.get("ETF").n, byCat.get("ETF").changePct, byCat.get("ETF").up, byCat.get("ETF").down], [1, 3, 1, 0]);
  assert.deepEqual([byCat.get("加密股").n, byCat.get("加密股").changePct, byCat.get("加密股").up, byCat.get("加密股").down], [6, 2, 5, 1]);
}
