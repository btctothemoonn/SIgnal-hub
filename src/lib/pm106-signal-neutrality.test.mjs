import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildAlertFlow } from "./market-alert-flow.ts";
import { seedFromEvent, summarizeAlertOutcomes } from "./market-alert-outcomes.ts";
import { scoreShortSqueeze } from "./market-alerts-core.ts";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { specialAlertCategory, summarizeFocusAlerts } from "./market-focus-win-rates.ts";
import {
  chooseMarketOpportunityDecision,
  scoreCapitalDrivenLong,
  scoreSqueezeLong,
} from "./market-opportunity-core.ts";
import { qualifyOpportunity } from "./important-push-policy.ts";
import { getMarketSignalRules, legacyMarketPushAllowed } from "./market-signals.ts";
import { collectHoldingObservations } from "./holding-monitor-collector.ts";
import { openHoldingMonitorStore } from "./holding-monitor-store.ts";
import {
  SCORECARD_GROUPS,
  SCORECARD_PUSH_KEYS,
  buildScorecardSnapshot,
  scorecardStatusPushes,
  summarizeLedger,
} from "./signal-ledger.ts";

const T = Date.parse("2026-12-26T00:00:00.000Z");
const H = 3_600_000;
const M = 60_000;

function squeezeOpportunityMetrics(overrides = {}) {
  return {
    symbol: "SQUSDT",
    observedAt: new Date(T).toISOString(),
    stale: false,
    pct1m: 1.5,
    pct5m: 3.4,
    pct15m: 6.2,
    pct1h: 10.5,
    pct24h: 18,
    volumeRatio1m: 2.5,
    volumeRatio5m: 3.1,
    oiGrowth15m: 18,
    oiNotional: 10_000_000,
    funding: -0.0014,
    basis: -0.002,
    globalLongShortRatio: 0.72,
    topTraderLongShortRatio: 0.8,
    takerBuySellRatio: 1.38,
    spotAvailable: true,
    spotChange15m: 5.0,
    spotVolumeRatio5m: 2.0,
    perpSpotDivergencePct: 0.4,
    distanceFromHighPct: -1.0,
    distanceFromLowPct: 14,
    priorRunUpPct: 22,
    supportBreak: false,
    lowerStructure: false,
    breakout20: true,
    quoteVolume: 60_000_000,
    marketCapUsd: 120_000_000,
    fdvUsd: 150_000_000,
    alertCounts: { pump: 1, crash: 0, squeeze: 2, total: 3 },
    ...overrides,
  };
}

test("PM106-1: squeeze scoring never outputs 关注做多 or 关注做空, uses neutral 轧空异动 + observation risk", () => {
  const result = scoreSqueezeLong(squeezeOpportunityMetrics());
  assert.notEqual(result.decision, "关注做多", "squeeze must no longer emit 关注做多");
  assert.notEqual(result.decision, "关注做空", "squeeze must not flip to short advice");
  assert.equal(result.stage, "轧空异动", "squeeze stage must be neutral 轧空异动");
  assert.ok(
    result.risks.some(risk => risk.includes("2026-11-06 至 2026-12-26") && risk.includes("回测显示追多表现差")),
    `expected neutral observation risk with backtest period, got: ${JSON.stringify(result.risks)}`,
  );

  // Opportunity push qualification must not qualify squeeze as a bullish trade push.
  const enrichedAt = new Date(T).toISOString();
  const obs = qualifyOpportunity({
    decision: {
      ...result,
      metrics: {
        ...result.metrics,
        pushEvidence: {
          sourceTimes: { funding: enrichedAt, oiGrowth15m: enrichedAt },
          candles: [
            { openAt: enrichedAt, closeAt: new Date(T + 5 * M - 1).toISOString(), intervalMs: 5 * M, contiguous: true },
            { openAt: enrichedAt, closeAt: new Date(T + M - 1).toISOString(), intervalMs: M, contiguous: true },
          ],
        },
      },
    },
    enrichment: { fetchedAt: enrichedAt, stale: false, error: null },
    scanId: "pm106-squeeze-test",
  }, T);
  assert.notEqual(obs.classification, "qualified");

  // Squeeze no longer overrides higher-scored non-squeeze unconfirmed momentum.
  const momentum = scoreCapitalDrivenLong(squeezeOpportunityMetrics({ funding: 0.0001, oiGrowth15m: 3 }));
  const chosen = chooseMarketOpportunityDecision([
    { ...momentum, score: 86, stage: "疑似资金推动", decision: "等待确认" },
    { ...result, score: 82 },
  ]);
  assert.equal(chosen?.model, "capital_long");
});

test("PM106-1: raw squeeze events keep original scoring/rules while flow wave stays neutral (not 急涨)", () => {
  const raw = scoreShortSqueeze({
    funding: -0.0012,
    basis: -0.002,
    oiGrowth15m: 22,
    oiNotional: 10_000_000,
    priceChange15m: 4.5,
    volRatio: 2.5,
    breakout20: true,
    globalLongShortRatio: 0.72,
    topTraderLongShortRatio: 0.8,
    takerBuySellRatio: 1.35,
  }, { minOiNotional: 2_000_000 });
  assert.equal(raw.eligible, true, "raw squeeze trigger rules/thresholds unchanged");
  assert.equal(raw.level, 3);
  assert.equal(raw.stage, "轧空加速");

  const waves = buildAlertFlow([
    {
      id: "sq-1",
      symbol: "SQUSDT",
      type: "short_squeeze",
      side: "LONG",
      level: 2,
      stage: "轧空启动",
      trigger: "轧空启动",
      price: 1.2,
      changePct: 3.5,
      occurredAt: new Date(T).toISOString(),
      createdAt: new Date(T).toISOString(),
    },
    {
      id: "sq-2",
      symbol: "SQUSDT",
      type: "short_squeeze",
      side: "LONG",
      level: 3,
      stage: "轧空加速",
      trigger: "轧空加速",
      price: 1.25,
      changePct: 5.0,
      occurredAt: new Date(T + 5 * M).toISOString(),
      createdAt: new Date(T + 5 * M).toISOString(),
    },
  ]);
  assert.equal(waves.length, 1);
  assert.equal(waves[0].direction, "squeeze", "squeeze wave must be neutral, not up/急涨");
  assert.equal(waves[0].squeeze, true);
  assert.equal(waves[0].level, 3);
  assert.equal(waves[0].count, 2);
  assert.equal(waves[0].choppy, false);
});

test("PM106-1: squeeze events are excluded from bullish hit-rate stats while raw outcomes remain recorded", () => {
  const sqEvent = {
    id: "sq-o1",
    type: "short_squeeze",
    symbol: "SQUSDT",
    side: "LONG",
    level: 2,
    stage: "轧空启动",
    trigger: "轧空启动",
    source: "squeeze",
    price: 1,
    occurredAt: new Date(T - 25 * H).toISOString(),
    metrics: { pct24h: 10 },
  };
  const seeded = seedFromEvent(sqEvent);
  assert.ok(seeded, "raw squeeze event still seeds outcome record");
  const groups = summarizeAlertOutcomes([
    { ...seeded, ret1hPct: 4, ret4hPct: 6, ret24hPct: -8, completed: true },
  ]);
  const sqAll = groups.find(g => g.category === "squeeze" && g.group === "全部");
  const sqStart = groups.find(g => g.category === "squeeze" && g.group === "轧空启动");
  assert.equal(sqAll?.horizons["1h"].n, 1);
  assert.equal(sqAll?.horizons["1h"].winRate, null, "squeeze must not report a bullish winRate");
  assert.equal(sqStart?.horizons["4h"].winRate, null, "轧空启动 must not report a bullish winRate");
  assert.equal(sqAll?.horizons["24h"].medianPct, -8, "raw return median is still recorded neutrally");

  assert.equal(
    specialAlertCategory({ type: "short_squeeze", side: "LONG", level: 3, trigger: "轧空加速", volumeRatio: null }),
    null,
    "squeeze is no longer categorized as a directional bullish special alert",
  );
  const focus = summarizeFocusAlerts(
    [{ id: "sq-o1", symbol: "SQUSDT", occurredAt: sqEvent.occurredAt, kind: "squeeze", triggerGroup: "轧空启动" }],
    [{ ...seeded, ret1hPct: 4, ret4hPct: 6, ret24hPct: -8, completed: true }],
    new Set(["SQUSDT"]),
    "crypto",
    T,
  );
  assert.equal(focus.some(row => row.kind === "squeeze"), false, "focus win rates exclude squeeze bullish hits");
});

test("PM106-4: downstream market-alert-brief treats squeeze neutrally instead of strong_up", () => {
  const store = openMarketAlertsStore(":memory:");
  try {
    const at = new Date(T - M).toISOString();
    store.insertMarketAlertEvent({
      id: "brief-sq",
      symbol: "SQTRUSDT",
      type: "short_squeeze",
      side: "LONG",
      level: 3,
      stage: "轧空加速",
      trigger: "轧空加速",
      source: "squeeze",
      price: 10,
      changePct: 4,
      volumeRatio: 2,
      score: 9,
      metrics: {},
      reasons: ["极端负费率"],
      occurredAt: at,
    });
    store.upsertOpportunityEnrichment({
      symbol: "SQTRUSDT",
      metrics: {
        ...squeezeOpportunityMetrics({ symbol: "SQTRUSDT", observedAt: at }),
        watchlist: {
          candleClosedAt: at,
          pct5m: 0.8,
          pct15m: 1.5,
          pct1h: 6.95,
          volumeRatio5m: 2.0,
          distanceFromHighPct: -0.7,
          distanceFromLowPct: 8,
          supportBreak: false,
          lowerStructure: false,
          breakout20: false,
          spotChange15m: 0.5,
        },
      },
      fetchedAt: at,
      stale: false,
      error: null,
    });
    const brief = store.getMarketBriefInput(T);
    const sq3h = brief["3h"].items.find(item => item.symbol === "SQTRUSDT");
    if (sq3h) {
      assert.equal(sq3h.tracking?.trend, "neutral", "squeeze must never be marked strong_up in brief");
      assert.equal(sq3h.tracking?.confirmation, "waiting");
      assert.match(sq3h.reason, /仅供观察，回测显示追多表现差/);
    }
    const sq24h = brief["24h"].items.find(item => item.symbol === "SQTRUSDT");
    assert.ok(sq24h);
    assert.match(sq24h.reason, /仅供观察，回测显示追多表现差/);
  } finally {
    store.close();
  }
});

test("PM106-2: legacy LONG push interception stays on AND holding squeeze alert is completely unchanged", () => {
  const rules = getMarketSignalRules({});
  assert.equal(rules.legacyPushFilter, true);
  assert.equal(legacyMarketPushAllowed({ direction: "LONG", btc24hPct: 5, rules }), false);

  // Holding squeeze alert: trigger, dedupe (event id + 30m cooldown), copy (LONG & SHORT), timing/TTL.
  const store = openHoldingMonitorStore(":memory:");
  try {
    const longPos = { symbol: "HYPEUSDT", side: "LONG", amount: 10, markPrice: 20 };
    const shortPos = { symbol: "PEPEUSDT", side: "SHORT", amount: -100, markPrice: 0.01 };
    store.applyScan({
      account: "acct-1",
      observedAt: new Date(T).toISOString(),
      positions: [longPos, shortPos],
      observations: [],
      nowMs: T,
    });

    const t1 = T + 60_000;
    const rawEvents = [
      {
        id: "short_squeeze:LONG:HYPEUSDT:1:2",
        symbol: "HYPEUSDT",
        type: "short_squeeze",
        side: "LONG",
        level: 2,
        occurredAt: new Date(t1 - 10_000).toISOString(),
        changePct: 2.34,
        reasons: ["极端负费率", "OI快速扩张", "突破20根高点"],
      },
      {
        id: "short_squeeze:LONG:PEPEUSDT:1:3",
        symbol: "PEPEUSDT",
        type: "short_squeeze",
        side: "LONG",
        level: 3,
        occurredAt: new Date(t1 - 10_000).toISOString(),
        changePct: 4.56,
        reasons: ["极端负费率", "主动买盘增强"],
      },
    ];
    const obs1 = collectHoldingObservations([longPos, shortPos], rawEvents, []);
    assert.equal(obs1.length, 2);
    assert.deepEqual(obs1.map(o => [o.kind, o.title, o.direction, o.important]), [
      ["squeeze", "轧空异动", "LONG", true],
      ["squeeze", "轧空异动", "LONG", true],
    ]);

    store.applyScan({
      account: "acct-1",
      observedAt: new Date(t1).toISOString(),
      positions: [longPos, shortPos],
      observations: obs1,
      nowMs: t1,
    });
    const out1 = store.readAfter(0, 100).map(row => row.event);
    assert.equal(out1.length, 2);
    const longPush = out1.find(e => e.title.startsWith("HYPEUSDT"));
    const shortPush = out1.find(e => e.title.startsWith("PEPEUSDT"));
    assert.equal(longPush.title, "HYPEUSDT · 多仓 · 轧空异动");
    assert.equal(longPush.body, "触发涨跌 2.34%；极端负费率；OI快速扩张");
    assert.equal(longPush.priority, 1);
    assert.equal(Date.parse(longPush.expiresAt), t1 - 10_000 + 600_000);
    assert.equal(shortPush.title, "PEPEUSDT · 空仓 · 轧空异动");
    assert.equal(shortPush.body, "与持仓方向相反。触发涨跌 4.56%；极端负费率；主动买盘增强");
    assert.equal(shortPush.priority, 0);
    assert.equal(store.revalidate(shortPush, t1), true);

    // Same event id + another squeeze event within 30 min cooldown must dedupe.
    const t2 = t1 + 10 * M;
    const obs2 = collectHoldingObservations([longPos, shortPos], [
      rawEvents[1],
      { ...rawEvents[1], id: "short_squeeze:LONG:PEPEUSDT:2:3", occurredAt: new Date(t2 - 5_000).toISOString() },
    ], []);
    store.applyScan({
      account: "acct-1",
      observedAt: new Date(t2).toISOString(),
      positions: [longPos, shortPos],
      observations: obs2,
      nowMs: t2,
    });
    assert.equal(store.readAfter(0, 100).length, 2, "holding squeeze dedupe and 30m cooldown preserved");

    // After 30 min cooldown, a new squeeze event pushes again.
    const t3 = t1 + 31 * M;
    const obs3 = collectHoldingObservations([longPos, shortPos], [
      { ...rawEvents[1], id: "short_squeeze:LONG:PEPEUSDT:3:3", occurredAt: new Date(t3 - 5_000).toISOString() },
    ], []);
    store.applyScan({
      account: "acct-1",
      observedAt: new Date(t3).toISOString(),
      positions: [longPos, shortPos],
      observations: obs3,
      nowMs: t3,
    });
    assert.equal(store.readAfter(0, 100).length, 3, "holding squeeze pushes again after 30m cooldown");
  } finally {
    store.close();
  }
});

test("PM106-3: UI display marks all 5 groups as observe via dynamic scorecard verdict while exitStrong keeps failing alert", () => {
  assert.deepEqual(SCORECARD_GROUPS.map(g => [g.key, g.mode]), [
    ["run", "observe"],
    ["exitStrong", "trade"],
    ["exitMedium", "observe"],
    ["watch", "observe"],
    ["early", "observe"],
  ]);
  assert.deepEqual([...SCORECARD_PUSH_KEYS], ["exitStrong"]);

  const trade = grossPct => ({ exitAt: T, exitPrice: 1, reason: "trail", grossPct, feePct: 0.1, fundingPct: 0, netPct: grossPct - 0.1, holdHours: 10 });
  const exitStrongRows = Array.from({ length: 20 }, (_, i) => ({
    id: `es-${i}`, kind: "runner_exit", market: "crypto", symbol: "EXUSDT", direction: "short", variant: "strong",
    signalAt: T - (i + 1) * H, seenAt: T - (i + 1) * H, entryAt: T - (i + 1) * H, entryPrice: 1, seenPrice: null,
    late: false, detail: {}, status: "settled",
    outcome: { horizons: { "24h": { pct: -3 } }, trade: trade(i < 5 ? 4 : -3), lastBarAt: T },
  }));
  const groups = summarizeLedger(exitStrongRows);
  const exitStrong = groups.find(g => g.key === "exitStrong");
  assert.equal(exitStrong.mode, "trade");
  assert.equal(exitStrong.status, "failing");
  assert.equal(exitStrong.trade.n, 20, "settlement stats still computed identically");

  const healthySnap = buildScorecardSnapshot(exitStrongRows.map((r, i) => ({
    ...r,
    outcome: { ...r.outcome, trade: trade(i < 10 ? 10 : -3) },
  })), T - H, T - 30 * 24 * H);
  const failingSnap = buildScorecardSnapshot(exitStrongRows, T, T - 30 * 24 * H);
  assert.equal(scorecardStatusPushes(healthySnap, failingSnap, T, () => null).length, 1);

  const board = readFileSync(new URL("../components/market-runner-board.tsx", import.meta.url), "utf8");
  const scorecard = readFileSync(new URL("../components/signal-scorecard.tsx", import.meta.url), "utf8");
  const focus = readFileSync(new URL("../components/market-focus-page.tsx", import.meta.url), "utf8");
  assert.match(board, /轧空异动/);
  assert.match(board, /2026-11-06 至 2026-12-26 回测显示追多表现差/);
  assert.match(board, /scorecardObservationVerdict/);
  assert.doesNotMatch(board, /跟住，直到|（做空方向）/);
  assert.doesNotMatch(focus, /跟住持续上涨/);
  assert.match(scorecard, /scorecardObservationVerdict/);
  assert.doesNotMatch(scorecard, /<Chip>\{group\.direction === "long" \? "做多" : "做空"\}<\/Chip>/);
});
