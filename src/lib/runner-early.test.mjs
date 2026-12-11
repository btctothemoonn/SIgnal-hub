import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { classifyRunnerEarly, RUNNER_RULES } from "./market-runners.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { runMarketSignalsCycle } from "./market-signals-worker.ts";
import { runnerEarlyPayload, runnerEarlyPush, shouldBrakeRunnerEarly } from "./runner-early.ts";
import { replayRunners } from "./runner-replay.ts";
import { runnerEarlyLedgerEntry, settleCryptoEntry, summarizeLedger } from "./signal-ledger.ts";

const H = 3_600_000;
const symbol = "NEARUSDT";
const bars = JSON.parse(gunzipSync(readFileSync(new URL("./runner-early-nearusdt.json.gz", import.meta.url))))
  .map(([hourMs, , high, low, close, quoteVolume, takerBuyQuote]) => ({ hourMs, high, low, close, quoteVolume, takerBuyQuote }));
const last = bars.at(-1);
const signalAt = Date.parse("2026-09-04T20:00:00Z");
const seenAt = signalAt + 3 * 60_000;
const on = { RUNNER_EARLY_PUSH_ENABLED: "true" };

test("真实 NEARUSDT 触发，缺数据、不突破及冷却时跳过", () => {
  const signal = classifyRunnerEarly(symbol, bars, false);
  assert.equal(signal.signalAt, signalAt);
  assert.equal(signal.entryPrice, last.close);
  assert.equal(signal.f5, 0.570981874018642);
  assert.equal(signal.f7, 0.008379888268156277);
  assert.equal(classifyRunnerEarly(symbol, bars, true), null);
  assert.equal(classifyRunnerEarly(symbol, bars.slice(-335), false), null);
  assert.equal(classifyRunnerEarly(symbol, bars, false, bars.length - 2), null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -1), { ...last, takerBuyQuote: null }], false), null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -2), { ...bars.at(-2), quoteVolume: null }, last], false), null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -200), ...bars.slice(-199)], false), null);
  assert.equal(classifyRunnerEarly("PAXGUSDT", bars, false), null);
});

function stores(missing = false) {
  const signals = openMarketSignalsStore(":memory:");
  const alerts = openMarketAlertsStore(":memory:");
  signals.ledger.setStartedAt(signalAt - H);
  signals.replaceSymbolClasses([{ symbol, underlyingType: "COIN", activeUsdtPerpetual: true }], last.hourMs);
  signals.upsertPositioning(bars.map((bar, i) => ({ ...bar, symbol, oiValue: null, funding: null,
    takerBuyQuote: missing && i === bars.length - 2 ? null : bar.takerBuyQuote })));
  signals.markPositioning(last.hourMs, seenAt);
  return { signals, alerts };
}

test("worker 默认仅记账，开启后发布一次，过期或关闭时拦截", async () => {
  for (const env of [{}, on]) {
    const { signals, alerts } = stores();
    try {
      const input = { signals, alerts, env, nowMs: seenAt, client: {} };
      const first = await runMarketSignalsCycle(input);
      assert.deepEqual(first.errors, []);
      assert.equal(first.ledger.pushed, env === on ? 1 : 0);
      const [row] = signals.ledger.listEarly();
      assert.equal(row.signalAt, signalAt);
      assert.equal(row.entryPrice, last.close);
      assert.equal(row.direction, "long");
      assert.equal(summarizeLedger([row]).find(group => group.key === "early").status, "observe");
      assert.equal((await runMarketSignalsCycle(input)).ledger.pushed, 0);
      const { signals: [item], stats, pushStatus, backtest } = runnerEarlyPayload([row], seenAt, null, env, () => last.close * 1.1);
      assert.equal(item.status, "open");
      assert.ok(Math.abs(item.currentPct - 10) < 1e-10);
      assert.deepEqual(stats, { closedTrades: 0, profitFactor: null, openTrades: 1 });
      assert.equal(pushStatus, env === on ? "on" : "off");
      assert.equal(backtest.full.trades, 87);
      const event = runnerEarlyPush(row, seenAt);
      assert.equal(event.target, "/alerts");
      assert.equal(event.title, "NEARUSDT 起涨点（试运行）");
      assert.equal(runnerEarlyPush(row, signalAt + RUNNER_RULES.early.pushFreshMs), null);
      const blocked = { ...row, id: row.id + ":next", signalAt: signalAt + H };
      assert.equal(signals.ledger.record([blocked], seenAt), 0);
    } finally {
      alerts.close();
      signals.close();
    }
  }
});

test("老记录回补失败可重试，补数据时保留原行情和 OI", async () => {
  const { signals, alerts } = stores(true);
  try {
    const bar = bars.at(-2);
    const input = { signals, alerts, nowMs: seenAt, client: { getKlinesSince: async (requested, interval, start, limit) => {
      assert.deepEqual([requested, interval, limit], [symbol, "1h", 720]);
      assert.ok(start < bar.hourMs);
      return [[bar.hourMs, 100, 100, 100, 100, 0, 0, bar.quoteVolume * 2, 0, 0, bar.takerBuyQuote]];
    } } };
    const failed = await runMarketSignalsCycle({ ...input, client: { getKlinesSince: async () => { throw new Error("unavailable"); } } });
    assert.ok(failed.errors.some(error => error.includes("unavailable")));
    assert.deepEqual(signals.ledger.listEarly(), []);
    await runMarketSignalsCycle(input);
    const restored = signals.readRunnerEarlySeries(bar.hourMs, last.hourMs, new Set([symbol])).get(symbol)[0];
    assert.deepEqual(restored, bar);
  } finally {
    alerts.close();
    signals.close();
  }
});

test("模拟交易止损扣费，恰好 0.8 不刹车，达到 15 笔后只推一次刹车通知", async () => {
  const { signals, alerts } = stores();
  try {
    assert.equal(shouldBrakeRunnerEarly({ closedTrades: 14, profitFactor: 0.79 }), false);
    assert.equal(shouldBrakeRunnerEarly({ closedTrades: 15, profitFactor: 0.8 }), false);
    const signal = classifyRunnerEarly(symbol, bars, false);
    for (let i = 0; i < 15; i++) {
      const row = runnerEarlyLedgerEntry({ ...signal, symbol: `TEST${i}USDT`, signalAt: signalAt - H }, seenAt);
      signals.ledger.record([row], seenAt);
      const { outcome } = settleCryptoEntry(row, [{ hourMs: row.entryAt, close: 1, high: row.entryPrice, low: 0.25 }], seenAt);
      assert.equal(outcome.trade.reason, "stop");
      assert.equal(outcome.trade.feePct, 0.2);
      signals.ledger.save({ ...row, outcome }, seenAt);
    }
    const input = { signals, alerts, nowMs: seenAt, env: on, client: {} };
    assert.equal((await runMarketSignalsCycle(input)).ledger.pushed, 1);
    assert.equal(signals.readMeta().runnerEarlyBrakedAt, seenAt);
    const [notice] = signals.readAfter(0, 10);
    assert.equal(notice.event.stage, "runner_early_brake");
    assert.match(notice.event.body, /实盘 15 笔，盈亏比 0\.00/);
    assert.equal((await runMarketSignalsCycle(input)).ledger.pushed, 0);
    assert.equal(signals.readAfter(0, 10).length, 1);
    assert.equal(signals.ledger.listEarly().length, 16);
  } finally {
    alerts.close();
    signals.close();
  }
});


test("旧库迁移可重复执行，历史行情保留", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-early-test-"));
  const path = join(dir, "signals.sqlite");
  try {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE market_positioning_hourly (
      symbol TEXT, hour_ms INTEGER, close REAL, high REAL, low REAL, oi_value REAL, oi_quantity REAL,
      funding REAL, quote_volume REAL, PRIMARY KEY(symbol, hour_ms)
    )`);
    old.prepare("INSERT INTO market_positioning_hourly VALUES (?,?,?,?,?,?,?,?,?)")
      .run(symbol, last.hourMs, last.close, last.high, last.low, 100, 20, 0, last.quoteVolume);
    old.close();
    const signals = openMarketSignalsStore(path);
    signals.backfillRunnerVolume(symbol, [{ hourMs: last.hourMs, quoteVolume: 1, takerBuyQuote: last.takerBuyQuote }]);
    signals.close();
    const reopened = openMarketSignalsStore(path);
    assert.deepEqual(reopened.readRunnerEarlySeries(last.hourMs, last.hourMs, new Set([symbol])).get(symbol), [last]);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("通用回放从扩展小时线用线上判定记账", () => {
  const fixture = {
    format: "runner-replay-v1", exportedAt: new Date(seenAt).toISOString(), coinSymbols: [symbol], columns: [],
    series: { [symbol]: bars.map(b => [b.hourMs, b.close, b.high, b.low, null, null, null, b.quoteVolume, b.takerBuyQuote]) },
  };
  const result = replayRunners(fixture, { fromMs: last.hourMs });
  const early = result.entries.filter(row => row.kind === "runner_early");
  assert.deepEqual(early.map(row => [row.symbol, row.signalAt, row.entryPrice]), [[symbol, signalAt, last.close]]);
});
