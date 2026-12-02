import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { qualifyOpportunity } from "./important-push-policy.ts";
import { opportunityDecision, pushNow, pushNowMs } from "./important-push-test-fixtures.mjs";

const dir = mkdtempSync(join(tmpdir(), "trigger-samples-"));
const path = join(dir, "alerts.sqlite");
const signalsPath = join(dir, "signals.sqlite");
const alerts = openMarketAlertsStore(path), signals = openMarketSignalsStore(signalsPath);
const db = new DatabaseSync(path), signalsDb = new DatabaseSync(signalsPath);
const row = (conn, id) => conn.prepare("SELECT * FROM market_trigger_snapshots WHERE event_id=?").get(id);
try {
  const event = { id: "volatility:LONG:BTCUSDT:123:1", symbol: "BTCUSDT", type: "volatility",
    side: "LONG", level: 1, stage: "pump", trigger: "A", source: "ws", price: 100, changePct: 6,
    volumeRatio: 2, score: null, metrics: { strengthPct: 8 }, reasons: ["test"],
    occurredAt: pushNow, createdAt: pushNow, triggerInputs: { pct1m: 3, k1Closed: false } };
  const before = Date.now();
  alerts.insertMarketAlertEvent(event);
  const first = row(db, event.id);
  assert.equal(first.occurred_at, pushNow);
  assert.ok(Date.parse(first.recorded_at) >= before);
  assert.equal(JSON.parse(first.payload_json).triggerInputs.k1Closed, false);
  alerts.insertMarketAlertEvent({ ...event, price: 120 });
  alerts.updateMarketAlertDelivery(event.id, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM market_trigger_receipts").get().n, 0);
  alerts.updateMarketAlertDelivery(event.id, "sent", 1);
  const accepted = db.prepare("SELECT * FROM market_trigger_receipts").get();
  assert.equal(accepted.event_id, event.id);
  assert.ok(accepted.accepted_ms >= before);
  alerts.updateMarketAlertDelivery(event.id, "sent", 2);
  assert.deepEqual(db.prepare("SELECT * FROM market_trigger_receipts").all(), [accepted]);
  db.exec("DELETE FROM market_alert_events");
  assert.deepEqual(row(db, event.id), first);
  db.exec("CREATE TRIGGER reject_sample BEFORE INSERT ON market_trigger_snapshots BEGIN SELECT RAISE(ABORT,'archive unavailable'); END;");
  assert.throws(() => alerts.insertMarketAlertEvent({ ...event, id: "rollback" }), /archive unavailable/);
  assert.equal(db.prepare("SELECT count(*) n FROM market_alert_events WHERE id='rollback'").get().n, 0);
  db.exec("DROP TRIGGER reject_sample");
  const outbox = createImportantPushOutbox(db);
  const observation = qualifyOpportunity({ decision: opportunityDecision(), enrichment: { fetchedAt: pushNow, stale: false, error: null }, scanId: "one" }, pushNowMs);
  const [push] = outbox.applyMarketObservations([observation], pushNowMs);
  outbox.applyMarketObservations([{ ...observation, scanId: "two", evidence: [] }], pushNowMs + 1000);
  const pushSample = row(db, push.id);
  assert.equal(pushSample.rule_version, push.ruleVersion);
  assert.deepEqual(JSON.parse(pushSample.payload_json).observations[0], observation);
  assert.equal(db.prepare("SELECT count(*) n FROM market_trigger_snapshots").get().n, 2);

  const signal = { id: "s1", symbol: "ETHUSDT", kind: "volatile_watch", signalAt: pushNow, refPrice: 20, detail: { funding: -0.002 }, outcome: null };
  assert.equal(signals.recordSignal(signal, pushNowMs), true);
  assert.equal(signals.recordSignal({ ...signal, refPrice: 35 }, pushNowMs + 3000), false);
  signals.setOutcome(signal.id, { launched: true });
  assert.equal(JSON.parse(row(signalsDb, signal.id).payload_json).refPrice, 20);
  assert.ok(!("outcome" in JSON.parse(row(signalsDb, signal.id).payload_json)));
  const runner = { kind: "trail", symbol: "ETHUSDT", at: pushNowMs, price: 26 };
  const checks = new Map([[runner.symbol, { symbol: runner.symbol, trail: 27 }]]);
  assert.equal(signals.insertRunnerEvents([runner], checks), 1);
  signals.pruneRunnerEvents(pushNowMs + 1);
  assert.equal(JSON.parse(row(signalsDb, `runner:trail:ETHUSDT:${pushNowMs}`).payload_json).check.trail, 27);
} finally {
  db.close(); signalsDb.close(); alerts.close(); signals.close(); rmSync(dir, { recursive: true, force: true });
}
console.log("market trigger snapshot tests passed");
