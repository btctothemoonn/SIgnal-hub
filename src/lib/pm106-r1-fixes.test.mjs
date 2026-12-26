import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import {
  scoreCapitalDrivenLong,
  scoreDistributionShort,
  scoreSqueezeLong,
} from "./market-opportunity-core.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import * as scorecardFormat from "./scorecard-format.ts";
import {
  SCORECARD_PUSH_KEYS,
  buildScorecardSnapshot,
  scorecardStatusPushes,
} from "./signal-ledger.ts";

const T = Date.parse("2026-12-26T06:00:00.000Z");
const H = 3_600_000;
const M = 60_000;

function seededRng(seed = 20261226) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeMetrics(overrides = {}) {
  return {
    symbol: "TESTUSDT",
    observedAt: new Date(T).toISOString(),
    stale: false,
    pct1m: 0.8,
    pct5m: 2.5,
    pct15m: 5.0,
    pct1h: 8.5,
    pct24h: 16,
    volumeRatio1m: 2.1,
    volumeRatio5m: 2.6,
    oiGrowth15m: 5.2,
    oiNotional: 12_000_000,
    funding: 0.0002,
    basis: 0.0003,
    globalLongShortRatio: 1.05,
    topTraderLongShortRatio: 1.08,
    takerBuySellRatio: 1.25,
    spotAvailable: true,
    spotChange15m: 4.1,
    spotVolumeRatio5m: 1.9,
    perpSpotDivergencePct: 0.6,
    distanceFromHighPct: -1.2,
    distanceFromLowPct: 12,
    priorRunUpPct: 24,
    supportBreak: false,
    lowerStructure: false,
    breakout20: true,
    quoteVolume: 50_000_000,
    marketCapUsd: 100_000_000,
    fdvUsd: 120_000_000,
    alertCounts: { pump: 2, crash: 0, squeeze: 0, total: 2 },
    ...overrides,
  };
}

test("R1-1: capital_long and distribution_short never carry squeeze observation risk; only short_squeeze does (with backtest period)", () => {
  const rand = seededRng(10601);
  const pickNull = (v) => (rand() < 0.08 ? null : v);
  for (let i = 0; i < 400; i++) {
    const metrics = makeMetrics({
      symbol: `COIN${i}USDT`,
      stale: rand() < 0.15,
      pct5m: pickNull((rand() - 0.5) * 20),
      pct15m: pickNull((rand() - 0.5) * 40),
      pct1h: pickNull((rand() - 0.5) * 90),
      volumeRatio5m: pickNull(rand() * 5),
      oiGrowth15m: pickNull((rand() - 0.3) * 30),
      funding: pickNull((rand() - 0.5) * 0.006),
      basis: pickNull((rand() - 0.5) * 0.006),
      globalLongShortRatio: pickNull(0.5 + rand() * 1.5),
      topTraderLongShortRatio: pickNull(0.5 + rand() * 1.5),
      takerBuySellRatio: pickNull(0.5 + rand() * 1.2),
      spotAvailable: rand() < 0.7,
      spotChange15m: pickNull((rand() - 0.5) * 25),
      perpSpotDivergencePct: pickNull((rand() - 0.2) * 8),
      distanceFromHighPct: pickNull(-rand() * 20),
      priorRunUpPct: pickNull(rand() * 50),
      supportBreak: rand() < 0.4,
      lowerStructure: rand() < 0.4,
      breakout20: rand() < 0.4,
      alertCounts: {
        pump: Math.floor(rand() * 4),
        crash: Math.floor(rand() * 4),
        squeeze: Math.floor(rand() * 3),
        total: 4,
      },
    });
    const longRes = scoreCapitalDrivenLong(metrics);
    const shortRes = scoreDistributionShort(metrics);
    for (const [name, res] of [["capital_long", longRes], ["distribution_short", shortRes]]) {
      assert.equal(
        res.risks.some(r => r.includes("追多") || r.includes("仅供观察")),
        false,
        `${name} must never include squeeze observation copy; got ${JSON.stringify(res.risks)}`,
      );
    }
  }

  // Exact risks verification on clean long and short triggers (must be [] as in b85cc89).
  const cleanLong = scoreCapitalDrivenLong(makeMetrics());
  assert.deepEqual(cleanLong.risks, []);
  assert.equal(cleanLong.decision, "关注做多");

  const cleanShort = scoreDistributionShort(makeMetrics({
    pct5m: -3.2,
    pct15m: -5.4,
    pct1h: -4.1,
    distanceFromHighPct: -8.5,
    priorRunUpPct: 32,
    takerBuySellRatio: 0.72,
    oiGrowth15m: 2.5,
    supportBreak: true,
    lowerStructure: true,
    breakout20: false,
    alertCounts: { pump: 0, crash: 2, squeeze: 0, total: 2 },
  }));
  assert.deepEqual(cleanShort.risks, []);
  assert.equal(cleanShort.decision, "关注做空");

  // Squeeze model keeps neutral risk WITH backtest date range from REPORT.md.
  const sq = scoreSqueezeLong(makeMetrics({ funding: -0.0014, oiGrowth15m: 15, globalLongShortRatio: 0.7, topTraderLongShortRatio: 0.8 }));
  assert.equal(sq.stage, "轧空异动");
  assert.equal(sq.decision, "等待确认");
  assert.ok(
    sq.risks.some(r => r.includes("2026-11-06 至 2026-12-26") && r.includes("回测显示追多表现差")),
    `expected backtest period + 追多表现差 in squeeze risks, got ${JSON.stringify(sq.risks)}`,
  );
});

test("R1-3: exitStrong failing push is restored (14->22 real-ledger shape emits 1 push, queued push revalidates, review keeps light & progressbar)", () => {
  assert.deepEqual([...SCORECARD_PUSH_KEYS], ["exitStrong"], "exitStrong must remain enabled for scorecard failing pushes");

  // Reconstruct the 14 settled exitStrong trades (PF ~0.57) and duplicate 8 -> 22 settled trades.
  const base14Gross = [
    -22.43, -15.1, -18.2, -12.4, -10.5, -9.8, -11.3, -8.4, -14.0, -7.2,
    18.5, 22.1, 14.3, 18.8,
  ];
  const makeRow = (id, grossPct, idx) => ({
    id,
    kind: "runner_exit",
    market: "crypto",
    symbol: `EX${idx}USDT`,
    direction: "short",
    variant: "strong",
    signalAt: T - (30 - idx) * H,
    seenAt: T - (30 - idx) * H,
    entryAt: T - (30 - idx) * H,
    entryPrice: 1,
    seenPrice: null,
    late: false,
    detail: {},
    status: "settled",
    outcome: {
      horizons: { "24h": { pct: -grossPct } },
      trade: {
        exitAt: T - (20 - idx) * H,
        exitPrice: 1,
        reason: "bounce",
        grossPct,
        feePct: 0.1,
        fundingPct: 0.05,
        netPct: Number((grossPct - 0.15).toFixed(2)),
        holdHours: 10,
      },
      lastBarAt: T,
    },
  });

  const rows14 = base14Gross.map((g, i) => makeRow(`es-${i}`, g, i));
  const rows22 = [
    ...rows14,
    ...base14Gross.slice(0, 8).map((g, i) => makeRow(`es-dup-${i}`, g, 14 + i)),
  ];

  const prev = buildScorecardSnapshot(rows14, T - H, T - 30 * 24 * H);
  const next = buildScorecardSnapshot(rows22, T, T - 30 * 24 * H);
  const prevExit = prev.groups.all.find(g => g.key === "exitStrong");
  const nextExit = next.groups.all.find(g => g.key === "exitStrong");
  assert.equal(prevExit?.status, "insufficient", "14 settled trades must show insufficient status");
  assert.equal(nextExit?.status, "failing", "22 settled trades with PF < 1 must turn failing");

  const pushes = scorecardStatusPushes(prev, next, T, () => null);
  assert.equal(pushes.length, 1, "transitioning 14->22 losing exitStrong trades must emit exactly 1 push");
  assert.equal(pushes[0].key, "exitStrong");
  assert.match(pushes[0].event.title, /庄撤退 · 强 可能失效/);

  // Queued push for exitStrong must pass revalidate while failing, and drop once recovered.
  const signals = openMarketSignalsStore(":memory:");
  try {
    signals.ledger.writeScorecard(next);
    signals.queueScorecardPush(pushes[0].key, pushes[0].event, T);
    assert.equal(signals.revalidate(pushes[0].event, T + M), true, "queued exitStrong failing push must be delivered");
    signals.ledger.writeScorecard(prev);
    assert.equal(signals.revalidate(pushes[0].event, T + 2 * M), false, "recovered/insufficient group drops queued push");
  } finally {
    signals.close();
  }

  // Review page restores status light + sample progress bar while keeping display labeled 观察 (not 交易信号).
  const scorecardSrc = readFileSync(new URL("../components/signal-scorecard.tsx", import.meta.url), "utf8");
  assert.match(scorecardSrc, /role="progressbar"/, "review page must restore sample progress bar");
  assert.match(scorecardSrc, /样本进度（满/, "review page must show sample progress label");
  assert.doesNotMatch(scorecardSrc, /status: "observe" as const/, "review page must not force all statuses to observe");
  assert.doesNotMatch(scorecardSrc, /aria-label="交易信号"/, "display section must stay labeled as observe, not 交易信号");
});

test("R1-4: shared scorecardObservationVerdict drives all copy dynamically; no hardcoded 未显示优势; backtest period present", () => {
  assert.equal(typeof scorecardFormat.scorecardObservationVerdict, "function", "must export shared scorecardObservationVerdict");
  const verdict = scorecardFormat.scorecardObservationVerdict;

  // 1) No data or < 20 closed trades -> 样本不足，仅观察
  assert.equal(verdict(undefined), "样本不足，仅观察");
  assert.equal(verdict(null), "样本不足，仅观察");
  assert.equal(verdict({ n: 0, winRatePct: null, profitFactor: null, meanNetPct: null, profitFactorNet: null, status: "observe" }), "样本不足，仅观察");
  assert.equal(verdict({ n: 14, winRatePct: 28.6, profitFactor: 0.57, meanNetPct: -4.65, profitFactorNet: 0.56, status: "insufficient" }), "样本不足，仅观察");
  assert.equal(verdict({ n: 19, winRatePct: 20, profitFactor: 0.4, meanNetPct: -5.0, profitFactorNet: 0.4, status: "insufficient" }), "样本不足，仅观察");

  // 2) Exactly 20 trades (and >= 20) unprofitable after fees -> 最近实盘记分卡未显示优势
  assert.equal(verdict({ n: 20, winRatePct: 30, profitFactor: 0.8, meanNetPct: -0.5, profitFactorNet: 0.78, status: "failing" }), "最近实盘记分卡未显示优势");
  assert.equal(verdict({ n: 20, winRatePct: 40, profitFactor: 1.01, meanNetPct: 0, profitFactorNet: 1.0, status: "observe" }), "最近实盘记分卡未显示优势");
  // Real exitMedium: gross PF 1.08, net mean -0.33%, net PF 0.96 -> unprofitable after fees!
  assert.equal(verdict({ n: 24, winRatePct: 33.3, profitFactor: 1.08, meanNetPct: -0.33, profitFactorNet: 0.96, status: "observe" }), "最近实盘记分卡未显示优势");

  // 3) Exactly 20 trades (and >= 20) profitable after fees -> 仅观察
  assert.equal(verdict({ n: 20, winRatePct: 45, profitFactor: 1.35, meanNetPct: 1.2, profitFactorNet: 1.3, status: "ok" }), "仅观察");
  assert.equal(verdict({ n: 35, winRatePct: 50, profitFactor: 1.8, meanNetPct: 3.1, profitFactorNet: 1.72, status: "ok" }), "仅观察");

  // No hardcoded "未显示优势" outside scorecard-format.ts
  for (const relPath of [
    "../components/market-runner-board.tsx",
    "../components/market-focus-page.tsx",
    "../components/signal-scorecard.tsx",
    "./signal-ledger.ts",
  ]) {
    const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
    assert.doesNotMatch(src, /未显示优势/, `${relPath} must not hardcode 未显示优势`);
  }

  // Backtest period from REPORT.md appears with 回测显示追多表现差 on runner board & opportunity core
  const boardSrc = readFileSync(new URL("../components/market-runner-board.tsx", import.meta.url), "utf8");
  assert.match(boardSrc, /2026-11-06 至 2026-12-26.*回测显示追多表现差|回测显示追多表现差.*2026-11-06 至 2026-12-26/);
});

test("R1-brief: a newer short_squeeze does not invalidate a coin's earlier real pump hourly strong trend", () => {
  const store = openMarketAlertsStore(":memory:");
  try {
    const closed = {
      candleClosedAt: new Date(T - M).toISOString(),
      pct5m: 0.8,
      pct15m: 1.8,
      pct1h: 7.4,
      volumeRatio5m: 2.1,
      distanceFromHighPct: -0.6,
      distanceFromLowPct: 9.0,
      supportBreak: false,
      lowerStructure: false,
      breakout20: false,
      spotChange15m: 0.6,
    };
    // Coin A: real pump at T - 10m, followed by short_squeeze at T - 1m.
    store.insertMarketAlertEvent({
      id: "pump-a", symbol: "PUMPAUSDT", type: "volatility", side: "LONG", level: 2,
      stage: "test", trigger: "test", source: "ws", price: 10, changePct: 6, volumeRatio: 3,
      score: null, metrics: {}, reasons: [], occurredAt: new Date(T - 10 * M).toISOString(),
    });
    store.insertMarketAlertEvent({
      id: "sq-a", symbol: "PUMPAUSDT", type: "short_squeeze", side: "LONG", level: 3,
      stage: "轧空加速", trigger: "轧空加速", source: "squeeze", price: 10.2, changePct: 4, volumeRatio: 2.5,
      score: 9, metrics: {}, reasons: ["极端负费率"], occurredAt: new Date(T - M).toISOString(),
    });
    store.upsertOpportunityEnrichment({
      symbol: "PUMPAUSDT",
      metrics: { ...makeMetrics({ symbol: "PUMPAUSDT", observedAt: new Date(T - M).toISOString() }), watchlist: closed },
      fetchedAt: new Date(T - M).toISOString(),
      stale: false,
      error: null,
    });

    // Coin B: squeeze ONLY at T - 1m with same strong hourly metrics -> must stay neutral.
    store.insertMarketAlertEvent({
      id: "sq-b", symbol: "ONLYSQUSDT", type: "short_squeeze", side: "LONG", level: 3,
      stage: "轧空加速", trigger: "轧空加速", source: "squeeze", price: 10.2, changePct: 4, volumeRatio: 2.5,
      score: 9, metrics: {}, reasons: ["极端负费率"], occurredAt: new Date(T - M).toISOString(),
    });
    store.upsertOpportunityEnrichment({
      symbol: "ONLYSQUSDT",
      metrics: { ...makeMetrics({ symbol: "ONLYSQUSDT", observedAt: new Date(T - M).toISOString() }), watchlist: closed },
      fetchedAt: new Date(T - M).toISOString(),
      stale: false,
      error: null,
    });

    // Coin C: expired pump at T - 150m + fresh squeeze at T - 1m -> must NOT promote to strong_up.
    store.insertMarketAlertEvent({
      id: "old-pump-c", symbol: "OLDPUMPUSDT", type: "volatility", side: "LONG", level: 2,
      stage: "test", trigger: "test", source: "ws", price: 10, changePct: 6, volumeRatio: 3,
      score: null, metrics: {}, reasons: [], occurredAt: new Date(T - 150 * M).toISOString(),
    });
    store.insertMarketAlertEvent({
      id: "sq-c", symbol: "OLDPUMPUSDT", type: "short_squeeze", side: "LONG", level: 3,
      stage: "轧空加速", trigger: "轧空加速", source: "squeeze", price: 10.2, changePct: 4, volumeRatio: 2.5,
      score: 9, metrics: {}, reasons: ["极端负费率"], occurredAt: new Date(T - M).toISOString(),
    });
    store.upsertOpportunityEnrichment({
      symbol: "OLDPUMPUSDT",
      metrics: { ...makeMetrics({ symbol: "OLDPUMPUSDT", observedAt: new Date(T - M).toISOString() }), watchlist: closed },
      fetchedAt: new Date(T - M).toISOString(),
      stale: false,
      error: null,
    });

    const brief3h = store.getMarketBriefInput(T)["3h"];
    const pumpA = brief3h.items.find(i => i.symbol === "PUMPAUSDT");
    const onlySq = brief3h.items.find(i => i.symbol === "ONLYSQUSDT");
    const oldPumpC = brief3h.items.find(i => i.symbol === "OLDPUMPUSDT");

    assert.ok(pumpA, "coin with real pump + later squeeze must stay in 3h brief");
    assert.equal(pumpA.direction, "up", "direction must come from non-squeeze volatility event");
    assert.equal(pumpA.tracking?.trend, "strong_up", "real pump hourly strong trend must not be invalidated by later squeeze");
    assert.equal(brief3h.items[0]?.symbol, "PUMPAUSDT", "real pump strong_up must rank ahead of pure squeeze");

    assert.ok(onlySq);
    assert.equal(onlySq.direction, "squeeze");
    assert.equal(onlySq.tracking?.trend, "neutral");

    if (oldPumpC) {
      assert.equal(oldPumpC.tracking?.trend, "neutral", "expired >120m pump must not be revived by a newer squeeze");
    }
  } finally {
    store.close();
  }
});
