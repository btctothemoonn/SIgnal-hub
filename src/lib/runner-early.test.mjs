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
  const signal = classifyRunnerEarly(symbol, bars).signal;
  assert.equal(signal.signalAt, signalAt);
  assert.equal(signal.entryPrice, last.close);
  assert.equal(signal.f5, 0.570981874018642);
  assert.equal(signal.f7, 0.008379888268156277);
  assert.equal(classifyRunnerEarly(symbol, bars.slice(-335)).signal, null);
  assert.equal(classifyRunnerEarly(symbol, bars, bars.length - 2).signal, null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -1), { ...last, takerBuyQuote: null }]).signal, null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -2), { ...bars.at(-2), quoteVolume: null }, last]).signal, null);
  assert.equal(classifyRunnerEarly(symbol, [...bars.slice(0, -200), ...bars.slice(-199)]).signal, null);
  assert.equal(classifyRunnerEarly("PAXGUSDT", bars).signal, null);
});

test("未过 F5 的影子持仓跨重启延续，止损同一根也跳过", async () => {
  const base = Array.from({ length: 335 }, (_, i) => ({
    hourMs: i * H, close: 1, high: 1.01, low: 0.99, quoteVolume: 300_000, takerBuyQuote: 150_000,
  }));
  const entry = { hourMs: 335 * H, close: 1.05, high: 1.05, low: 0.99, quoteVolume: 1_000_000, takerBuyQuote: 490_000 };
  const next = { hourMs: 336 * H, close: 1.1, high: 1.1, low: 0.89, quoteVolume: 1_000_000, takerBuyQuote: 600_000 };
  const first = classifyRunnerEarly(symbol, [...base, entry]);
  assert.equal(first.signal, null);
  assert.equal(first.state.shadow.entryAt, 336 * H);
  const second = classifyRunnerEarly(symbol, [...base, entry, next], 336, first.state);
  assert.equal(second.signal, null);
  assert.equal(second.state.shadow, null);
  const noE0 = { ...entry, quoteVolume: 300_000 };
  assert.equal(classifyRunnerEarly(symbol, [...base, noE0, next]).signal.signalAt, 337 * H);

  const dir = mkdtempSync(join(tmpdir(), "early-shadow-"));
  const path = join(dir, "signals.sqlite");
  const alerts = openMarketAlertsStore(":memory:");
  let signals = openMarketSignalsStore(path);
  try {
    signals.ledger.setStartedAt(0);
    signals.replaceSymbolClasses([{ symbol, underlyingType: "COIN", activeUsdtPerpetual: true }], entry.hourMs);
    signals.upsertPositioning([...base, entry].map(bar => ({ ...bar, symbol, oiValue: null, funding: null })));
    signals.markPositioning(entry.hourMs, first.state.shadow.entryAt);
    const cycle = () => runMarketSignalsCycle({ signals, alerts, env: on, client: {},
      nowMs: signals.readMeta().lastPositioningHourMs + H + 3 * 60_000 });
    assert.deepEqual((await cycle()).errors, []);
    assert.deepEqual(signals.ledger.listEarly(), []);
    signals.close();
    signals = openMarketSignalsStore(path);
    signals.upsertPositioning([{ ...next, symbol, oiValue: null, funding: null }]);
    signals.markPositioning(next.hourMs, next.hourMs + H);
    assert.deepEqual((await cycle()).errors, []);
    assert.deepEqual(signals.ledger.listEarly(), []);
    assert.deepEqual(signals.readAfter(0, 10), []);
  } finally {
    signals.close();
    alerts.close();
    rmSync(dir, { recursive: true, force: true });
  }

});

function stores(missing = false) {
  const signals = openMarketSignalsStore(":memory:");
  const alerts = openMarketAlertsStore(":memory:");
  signals.ledger.setStartedAt(signalAt - H);
  signals.replaceSymbolClasses([{ symbol, underlyingType: "COIN", activeUsdtPerpetual: true }], last.hourMs);
  signals.upsertPositioning(bars.map((bar, i) => ({ ...bar, symbol, oiValue: null, funding: null,
    quoteVolume: missing && i === bars.length - 2 ? null : bar.quoteVolume })));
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
      assert.equal(signals.ledger.record([row], seenAt), 0);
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
      assert.deepEqual([requested, interval, limit], [symbol, "1h", 721]);
      assert.ok(start < bar.hourMs);
      return [[bar.hourMs, 100, 100, 100, 100, 0, 0, bar.quoteVolume, 0, 0, bar.takerBuyQuote * 2]];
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
    const signal = classifyRunnerEarly(symbol, bars).signal;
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
