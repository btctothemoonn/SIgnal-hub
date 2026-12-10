import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAlphaSummaryPeriod } from "./alpha-summary.ts";

const moduleUrl = new URL("./system-health.ts", import.meta.url);
const systemHealthSource = readFileSync(moduleUrl, "utf8");
const {
  buildSystemHealthSnapshot,
  holdingMonitorHealthItem,
  systemHealthStatusRank,
  summarizeMarketAlertsHeartbeat,
  summarizeServiceState,
  summaryHealthItem,
} = await import(moduleUrl);

const now = new Date("2026-05-21T04:00:00.000Z");

const inactiveService = summarizeServiceState({
  name: "signal-hub-telegram",
  activeState: "failed",
  detail: "exit-code",
});

assert.equal(inactiveService.status, "error");
assert.equal(inactiveService.label, "Telegram 采集");
assert.match(inactiveService.detail, /failed/);

const liveMarketWorker = summarizeMarketAlertsHeartbeat({
  id: "market-volatility-rest",
  label: "暴涨暴跌 REST",
  heartbeat: {
    worker: "volatility-rest",
    status: "live",
    detail: "扫描 200 个合约",
    meta: { scanned: 200 },
    updatedAt: "2026-05-21T03:59:00.000Z",
  },
  now,
  staleMs: 3 * 60 * 1000,
});

assert.equal(liveMarketWorker.status, "ok");
assert.equal(liveMarketWorker.stale, false);
assert.match(liveMarketWorker.detail, /200/);

const missingMarketWorker = summarizeMarketAlertsHeartbeat({
  id: "market-squeeze",
  label: "轧空监控",
  heartbeat: null,
  now,
  staleMs: 3 * 60 * 1000,
});

assert.equal(missingMarketWorker.status, "warning");
assert.equal(missingMarketWorker.stale, true);

const snapshot = buildSystemHealthSnapshot({
  generatedAt: now.toISOString(),
  items: [liveMarketWorker, missingMarketWorker, inactiveService],
});

assert.equal(snapshot.status, "error");
assert.equal(systemHealthStatusRank("ok") < systemHealthStatusRank("warning"), true);
assert.equal(systemHealthStatusRank("warning") < systemHealthStatusRank("error"), true);
assert.doesNotMatch(
  systemHealthSource,
  /opportunityHealthItem|getOpportunityDbPath|OPPORTUNITY_DB/,
);

console.log("ok - system health status aggregation");

const summaryDir = mkdtempSync(join(tmpdir(), "summary-health-"));
const summaryDbPath = join(summaryDir, "summary.sqlite");
const summaryDb = new DatabaseSync(summaryDbPath);
summaryDb.exec(`create table alpha_summary_cache (
  period_key text primary key, model text, item_count integer, status text,
  error text, generated_at text, updated_at text
)`);
try {
  const scopes = ["12h", "today", "3d", "7d"];
  for (const scope of scopes) {
    summaryDb.prepare("insert into alpha_summary_cache values (?, 'test', 10, ?, ?, ?, ?)")
      .run(getAlphaSummaryPeriod({ now, audience: "signals", scope }).key,
        scope === "12h" ? "error" : "generated", scope === "12h" ? "invalid JSON" : null,
        "2026-05-21T03:50:00.000Z", scope === "12h" ? "2026-05-21T03:50:00.000Z" : "2026-05-21T03:55:00.000Z");
  }
  const input = { audience: "signals", label: "signals", now, env: { SIGNAL_SUMMARY_DB: summaryDbPath } };
  const weeklyInput = {
    ...input,
    env: { ...input.env, AI_SUMMARY_PREWARM_SCOPES: "12h,today,3d,7d" },
  };
  assert.equal(typeof summaryHealthItem, "function", "health must inspect all current summary scopes");
  const errored = summaryHealthItem(input);
  assert.equal(errored.status, "error");
  assert.match(errored.detail, /12h.*invalid JSON/);
  summaryDb.exec("update alpha_summary_cache set status = 'generated', error = null");
  assert.equal(summaryHealthItem(input).status, "ok");
  const weeklyKey = getAlphaSummaryPeriod({ now, audience: "signals", scope: "7d" }).key;
  summaryDb.prepare("update alpha_summary_cache set updated_at = ?, generated_at = ? where period_key = ?")
    .run(new Date(now.getTime() - 14 * 60 * 60_000).toISOString(), new Date(now.getTime() - 14 * 60 * 60_000).toISOString(), weeklyKey);
  assert.equal(summaryHealthItem(weeklyInput).status, "ok", "a weekly summary refreshed daily must not use the 12h-scope freshness limit");
  summaryDb.prepare("update alpha_summary_cache set updated_at = ?, generated_at = ? where period_key = ?")
    .run(new Date(now.getTime() - 30 * 60 * 60_000).toISOString(), new Date(now.getTime() - 30 * 60 * 60_000).toISOString(), weeklyKey);
  assert.equal(summaryHealthItem(weeklyInput).status, "warning", "an overdue daily refresh must still be detected");
  summaryDb.prepare("update alpha_summary_cache set period_key = ?, updated_at = ?, generated_at = ? where period_key = ?")
    .run(getAlphaSummaryPeriod({ now: new Date(now.getTime() - 24 * 60 * 60_000), audience: "signals", scope: "7d" }).key,
      new Date(now.getTime() - 2 * 60 * 60_000).toISOString(), new Date(now.getTime() - 2 * 60 * 60_000).toISOString(), weeklyKey);
  assert.equal(summaryHealthItem(weeklyInput).status, "ok", "fresh prior-period summaries must remain healthy across a calendar rollover");
  summaryDb.prepare("update alpha_summary_cache set period_key = ? where period_key = ?")
    .run(weeklyKey, getAlphaSummaryPeriod({ now: new Date(now.getTime() - 24 * 60 * 60_000), audience: "signals", scope: "7d" }).key);
  summaryDb.prepare("delete from alpha_summary_cache where period_key = ?")
    .run(getAlphaSummaryPeriod({ now, audience: "signals", scope: "7d" }).key);
  const weeklyHealth = summaryHealthItem(weeklyInput);
  assert.equal(weeklyHealth.status, "warning");
  assert.match(weeklyHealth.detail, /7d.*missing/);

  const defaultHealth = summaryHealthItem(input);
  assert.equal(defaultHealth.status, "ok", "an absent weekly cache must not affect default health");
  assert.equal(defaultHealth.meta.requiredScopes, 3);
  assert.doesNotMatch(defaultHealth.detail, /7d:/);

  summaryDb.prepare("delete from alpha_summary_cache where period_key = ?")
    .run(getAlphaSummaryPeriod({ now, audience: "signals", scope: "3d" }).key);
  assert.equal(summaryHealthItem(input).status, "warning", "a missing default 3d cache must still be detected");
  assert.match(summaryHealthItem(input).detail, /3d.*missing/);

  const configuredHealth = summaryHealthItem({
    ...input,
    env: { ...input.env, AI_SUMMARY_PREWARM_SCOPES: "today" },
  });
  assert.equal(configuredHealth.status, "ok");
  assert.equal(configuredHealth.meta.requiredScopes, 1);
  assert.match(configuredHealth.detail, /^today: generated/);
} finally {
  summaryDb.close();
  rmSync(summaryDir, { recursive: true, force: true });
}

{
  // A funding/OI gap is a warning (the watchdog waits 30 minutes); a price-scan gap is an error.
  const { openHoldingMonitorStore } = await import(new URL("./holding-monitor-store.ts", import.meta.url));
  const holdingDir = mkdtempSync(join(tmpdir(), "holding-health-"));
  const holding = openHoldingMonitorStore(join(holdingDir, "holding-monitor.sqlite"));
  const env = { SIGNAL_HUB_RUNTIME_DIR: holdingDir };
  const scan = (at, sourceError = null, sourceCritical = false) => holding.applyScan({ account: "a",
    positions: [{ symbol: "BTCUSDT", side: "LONG", amount: 1, markPrice: 90000 }],
    observedAt: at.toISOString(), observations: [], nowMs: at.getTime(), sourceError, sourceCritical });
  try {
    assert.equal(holdingMonitorHealthItem(env, now).status, "warning", "no scan yet is waiting");
    scan(now, "部分行情数据暂不可用");
    assert.deepEqual(Object.values((({ status, detail }) => ({ status, detail }))(holdingMonitorHealthItem(env, now))),
      ["warning", "部分行情数据暂不可用"]);
    scan(new Date(now.getTime() + 60_000), "部分持仓价格扫描暂不可用", true);
    assert.equal(holdingMonitorHealthItem(env, new Date(now.getTime() + 60_000)).status, "error");
    scan(new Date(now.getTime() + 120_000));
    assert.equal(holdingMonitorHealthItem(env, new Date(now.getTime() + 120_000)).status, "ok");
    assert.equal(holdingMonitorHealthItem(env, new Date(now.getTime() + 420_000)).status, "error", "a stale scan is an error");
  } finally {
    holding.close();
    rmSync(holdingDir, { recursive: true, force: true });
  }
}
