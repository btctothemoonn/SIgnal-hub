import assert from "node:assert/strict";
import { classifyEquity } from "./market-equities.ts";
import { usSessionsBetween } from "./us-market-calendar.ts";
import {
  BTC_BENCHMARK,
  EQUITY_BENCHMARK,
  HOLDING_RISK_RULES,
  buildHoldingRiskStats,
  clampTrailPct,
  holdingRiskObservations,
  hourlyReturns,
  portfolioRisk,
  positionRisk,
  regress,
} from "./holding-risk.ts";

const H = 3_600_000;
const T = Date.parse("2026-12-10T00:00:00.000Z");
const long = (over = {}) => ({ symbol: "AAAUSDT", side: "LONG", amount: 10, markPrice: 80, liquidationPrice: 60, notional: 800, favorablePrice: 100, ...over });

// ---- one position: trail line, liquidation order, loss to the first stop
{
  const r = positionRisk(long(), 25, 1000);
  assert.equal(r.trailPrice, 75);
  assert.equal(r.trailRoomPct, 6.25, "80 → 75 is 6.25% of the mark");
  assert.deepEqual([r.liquidationFirst, r.stopKind, r.stopPrice, r.breached], [false, "trail", 75, false]);
  assert.equal(r.lossToStopUsdt, 50, "10 × (80 − 75)");
  assert.equal(r.lossToStopPctEquity, 5);

  // 5x-style leverage: liquidation at 78 comes before the 75 trail line.
  const tight = positionRisk(long({ liquidationPrice: 78 }), 25, 1000);
  assert.deepEqual([tight.liquidationFirst, tight.stopKind, tight.stopPrice, tight.lossToStopUsdt], [true, "liquidation", 78, 20]);

  const short = positionRisk({ ...long(), side: "SHORT", amount: -10, markPrice: 60, liquidationPrice: 90, notional: -600, favorablePrice: 50 }, 25, 1000);
  assert.equal(short.trailPrice, 62.5, "a short trails 25% above its lowest price");
  assert.equal(short.trailRoomPct, 4.17);
  assert.equal(short.lossToStopUsdt, 25);

  const through = positionRisk(long({ markPrice: 74 }), 25, 1000);
  assert.deepEqual([through.breached, through.lossToStopUsdt], [true, 0], "already through the line: nothing more to lose to it");
  assert.ok(through.trailRoomPct < 0);

  const unknown = positionRisk(long({ favorablePrice: null }), 25, 1000);
  assert.deepEqual([unknown.trailPrice, unknown.stopKind, unknown.lossToStopUsdt, unknown.liquidationFirst], [null, null, null, false]);
  assert.equal(unknown.liquidationRoomPct, 25);
  assert.equal(positionRisk(long({ liquidationPrice: 0 }), 25, null).liquidationPrice, null, "cross margin with no liquidation price");
  assert.equal(positionRisk(long(), 25, null).lossToStopPctEquity, null);

  assert.deepEqual([clampTrailPct("30"), clampTrailPct(0), clampTrailPct(200), clampTrailPct("x"), clampTrailPct(12.345)], [30, 1, 90, null, 12.3]);
}

// ---- beta and correlation from hourly closes
{
  const n = 400;
  // Deterministic pseudo-random benchmark moves; the asset moves twice as much plus its own noise.
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) / 50;
  const bench = [], asset = [], other = [];
  let b = 100, a = 10, o = 5;
  for (let i = 0; i < n; i++) {
    const m = rand();
    b *= Math.exp(m);
    a *= Math.exp(2 * m + rand() / 4);
    o *= Math.exp(rand());
    bench.push({ openTime: T + i * H, close: b });
    asset.push({ openTime: T + i * H, close: a });
    other.push({ openTime: T + i * H, close: o });
  }
  const gap = [...asset.slice(0, 10), ...asset.slice(11)];
  assert.equal(hourlyReturns(gap).size, n - 3, "the missing hour drops the two returns that span it");

  const fit = regress(hourlyReturns(asset), hourlyReturns(bench));
  assert.ok(Math.abs(fit.beta - 2) < 0.1, `beta ≈ 2, got ${fit.beta}`);
  assert.ok(fit.correlation > 0.95);
  assert.equal(fit.n, n - 1);
  assert.equal(regress(hourlyReturns(asset.slice(0, 200)), hourlyReturns(bench)), null, "under 240 overlapping hours");

  const series = new Map([[BTC_BENCHMARK, bench], ["AAAUSDT", asset], ["OOOUSDT", other], ["QQQUSDT", bench]]);
  const stats = buildHoldingRiskStats({
    symbols: ["AAAUSDT", "OOOUSDT", "NEWUSDT", BTC_BENCHMARK, "NVDAUSDT"], series,
    benchmarkOf: s => (s === "NVDAUSDT" ? EQUITY_BENCHMARK : BTC_BENCHMARK), nowMs: T,
  });
  assert.equal(stats.symbols[BTC_BENCHMARK].beta, 1, "BTC itself");
  assert.equal(stats.symbols.NEWUSDT.beta, null, "no closes");
  assert.equal(stats.symbols.NVDAUSDT.beta, null, "no NVDA closes either");
  assert.equal(stats.symbols.NVDAUSDT.benchmark, EQUITY_BENCHMARK);
  assert.ok(Math.abs(stats.symbols.OOOUSDT.correlation) < 0.3);
  const pair = stats.pairs.find(p => p.a === "AAAUSDT" && p.b === BTC_BENCHMARK);
  assert.ok(pair.correlation > 0.95);
  assert.equal(stats.pairs.some(p => p.a === "NEWUSDT" || p.b === "NEWUSDT"), false);
}

// ---- portfolio: leverage, beta-weighted exposure, concentration, worst case, correlated groups
{
  const stats = {
    computedAt: new Date(T).toISOString(), windowHours: 720,
    symbols: {
      AAAUSDT: { benchmark: BTC_BENCHMARK, beta: 2, correlation: 0.8, returns: 700 },
      BBBUSDT: { benchmark: BTC_BENCHMARK, beta: 1.5, correlation: 0.7, returns: 700 },
      CCCUSDT: { benchmark: BTC_BENCHMARK, beta: 1, correlation: 0.5, returns: 700 },
      NVDAUSDT: { benchmark: EQUITY_BENCHMARK, beta: 1.8, correlation: 0.9, returns: 700 },
    },
    pairs: [
      { a: "AAAUSDT", b: "BBBUSDT", correlation: 0.85 },
      { a: "AAAUSDT", b: "CCCUSDT", correlation: 0.4 },
      { a: "BBBUSDT", b: "CCCUSDT", correlation: 0.69 },
    ],
  };
  const rows = [
    long({ symbol: "AAAUSDT", notional: 4000, amount: 50 }),
    long({ symbol: "BBBUSDT", notional: 3000, amount: 37.5 }),
    { ...long({ symbol: "CCCUSDT", side: "SHORT", amount: -25, notional: -2000, markPrice: 80, favorablePrice: 70, liquidationPrice: 200 }) },
    long({ symbol: "NVDAUSDT", notional: 1000, amount: 12.5 }),
    long({ symbol: "NEWUSDT", notional: 500, amount: 6.25, favorablePrice: null }),
  ].map(p => ({ ...p, risk: positionRisk(p, 25, 5000) }));
  const book = portfolioRisk(rows, 5000, stats);
  assert.equal(book.grossNotional, 10500);
  assert.equal(book.netNotional, 6500);
  assert.equal(book.effectiveLeverage, 2.1);
  assert.equal(book.top1Pct, 38.1);
  assert.equal(book.top3Pct, 85.7);
  const btc = book.benchmarks.find(b => b.benchmark === BTC_BENCHMARK);
  assert.deepEqual([btc.equivalentUsdt, btc.scenarioPnlUsdt, btc.symbols], [4000 * 2 + 3000 * 1.5 - 2000, -1050, 3], "the short offsets");
  const qqq = book.benchmarks.find(b => b.benchmark === EQUITY_BENCHMARK);
  assert.deepEqual([qqq.equivalentUsdt, qqq.scenarioPnlUsdt], [1800, -180]);
  assert.deepEqual(book.missingBeta, ["NEWUSDT"]);
  const expectedLoss = rows.reduce((sum, p) => sum + (p.risk.lossToStopUsdt ?? 0), 0);
  assert.equal(book.worstCase.lossUsdt, Math.round(expectedLoss * 100) / 100);
  assert.deepEqual(book.worstCase.missing, ["NEWUSDT"], "no trail line yet: not in the worst case");
  assert.equal(book.clusters.length, 1, "0.69 stays out of the group");
  assert.deepEqual(book.clusters[0].symbols.map(s => s.symbol), ["AAAUSDT", "BBBUSDT"]);
  assert.deepEqual([book.clusters[0].grossNotional, book.clusters[0].netNotional, book.clusters[0].pctGross], [7000, 7000, 66.7]);

  const empty = portfolioRisk([], null, null);
  assert.deepEqual([empty.grossNotional, empty.effectiveLeverage, empty.top1Pct, empty.benchmarks, empty.clusters], [0, null, null, [], []]);
  assert.equal(portfolioRisk(rows, 5000, null).missingBeta.length, 5, "stats not computed yet");
}

// ---- push observations
{
  const at = new Date(T).toISOString();
  const position = (over) => {
    const p = long(over);
    return { ...p, risk: positionRisk(p, 25, 1000) };
  };
  const near = position({ markPrice: 78, liquidationPrice: 76.5 });
  const crossed = position({ symbol: "BBBUSDT", markPrice: 74 });
  const calm = position({ symbol: "CCCUSDT", markPrice: 95 });
  const shortHolder = { ...position({ symbol: "EXUSDT", side: "SHORT", amount: -10, markPrice: 50, favorablePrice: 45, liquidationPrice: 100 }) };
  const longHolder = position({ symbol: "EXUSDT", markPrice: 50, favorablePrice: 52 });
  const topper = position({ symbol: "TOPUSDT", markPrice: 90, favorablePrice: 95 });
  const stock = position({ symbol: "NVDAUSDT", markPrice: 170, favorablePrice: 180 });
  const runner = [
    { symbol: "EXUSDT", stage: "exit", strength: "strong", triggeredAt: T - H, pumpPct: 240, drawdownPct: 38 },
    { symbol: "TOPUSDT", stage: "topping", startedAt: T - 50 * H, drawdownPct: 18, trail: 80 },
    { symbol: "CCCUSDT", stage: "running", startedAt: T - 5 * H },
  ];
  const equities = [{ symbol: "NVDAUSDT", lastSession: "2026-12-09", lastClose: 180, liveOpen30: 170, breakdown: { pumpPct: 60, triggerSession: "2026-12-09", triggerPrice: 175, strong: true } }];
  const out = holdingRiskObservations({ positions: [near, crossed, calm, shortHolder, longHolder, topper, stock], runner, equities, observedAt: at });
  const byId = new Map(out.map(o => [o.id, o]));

  const nearObs = out.find(o => o.kind === "trail_near");
  assert.equal(nearObs.id, "risk:trail-near:AAAUSDT:LONG:100:25");
  assert.deepEqual([nearObs.side, nearObs.important, nearObs.priority, nearObs.occurredAt], ["LONG", true, 0, at]);
  assert.match(nearObs.body, /离场线 75\.0000（最高 100\.00 回撤 25%），现价 78\.0000，还差 3\.8%；强平价 76\.5000 在离场线之前，会先爆仓/);
  assert.equal(out.find(o => o.kind === "trail_breach").symbol, "BBBUSDT");
  assert.equal(out.find(o => o.kind === "trail_breach").title, "跌破离场线");
  assert.equal(out.some(o => o.symbol === "CCCUSDT"), false, "far from the line, and 主升中 is not a warning");

  const exits = out.filter(o => o.kind === "runner_stage" && o.symbol === "EXUSDT");
  assert.deepEqual(exits.map(o => [o.side, o.important]).sort(), [["LONG", true], ["SHORT", false]], "庄撤退 pushes the long holder only");
  assert.equal(exits[0].id, `risk:runner:EXUSDT:exit:${T - H}`);
  assert.equal(exits[0].title, "妖币雷达：庄撤退 · 强");
  assert.equal(byId.get(`risk:runner:TOPUSDT:topping:${T - 50 * H}`).title, "妖币雷达：见顶迹象");

  assert.equal(byId.get("risk:equity-breakdown:NVDAUSDT:2026-12-09").title, "美股：大涨后破位 · 强");
  const gap = byId.get("risk:equity-gap:NVDAUSDT:after:2026-12-09");
  assert.match(gap.body, /低 5\.6%/);
  assert.equal(HOLDING_RISK_RULES.equityGapDownPct, 4);
  assert.equal(holdingRiskObservations({ positions: [stock], runner: [], equities: [{ ...equities[0], breakdown: undefined, liveOpen30: 175 }], observedAt: at }).length, 0, "a 2.8% gap is not pushed");

  // Unfolded (NVD, DAMD, RAM, KORU) and standalone (ANUU, ANDD) leveraged contracts keep classifyEquity breakdown
  // evaluation so long holders continue receiving holding breakdown alerts (matching origin/main).
  const now = Date.UTC(2026, 11, 2, 6, 35);
  const sessions = usSessionsBetween(now - 50 * 24 * H, now);
  const closes = [...Array.from({ length: 20 }, () => 100), 110, 120, 130, 140, 130, 125, 100];
  const recent = sessions.slice(sessions.length - closes.length);
  const breakdownBars = [];
  let k = 0;
  for (let t = recent[0].close - 24 * H; t + H <= now; t += H) {
    while (k < recent.length && recent[k].close < t + H) k++;
    const inSession = k < recent.length && t + H > recent[k].open;
    const close = k < recent.length ? closes[k] : 100;
    breakdownBars.push({ hourMs: t, close, quoteVolume: k >= recent.length ? 50_000 : inSession ? 500_000 : 0 });
  }
  const sixLeveraged = ["NVDUSDT", "DAMDUSDT", "RAMUSDT", "KORUUSDT", "ANUUUSDT", "ANDDUSDT"];
  const states = sixLeveraged.map(symbol => classifyEquity(symbol, breakdownBars, now));
  for (const st of states) assert.equal(st?.breakdown?.strong, true, `${st?.symbol} must classify as strong breakdown`);
  const longPositions = sixLeveraged.map(symbol => position({ symbol, markPrice: 100, favorablePrice: 100 }));
  const alerts = holdingRiskObservations({ positions: longPositions, runner: [], equities: states, observedAt: new Date(now).toISOString() });
  for (const symbol of sixLeveraged) {
    const hit = alerts.find(o => o.id === `risk:equity-breakdown:${symbol}:2026-12-01`);
    assert.ok(hit, `${symbol} long position must receive holding breakdown alert`);
    assert.deepEqual([hit.side, hit.important, hit.title], ["LONG", true, "美股：大涨后破位 · 强"]);
  }
}

console.log("holding-risk tests passed");
