import type { DatabaseSync } from "node:sqlite";

// Producers write on their existing transaction. Never read mutable board state to fill gaps.
export function createTriggerRecorder(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS market_trigger_snapshots (
    event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, symbol TEXT NOT NULL, rule_version TEXT NOT NULL,
    occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trigger_recorded ON market_trigger_snapshots(recorded_at);`);
  const insert = db.prepare(`INSERT INTO market_trigger_snapshots
    (event_id,kind,symbol,rule_version,occurred_at,recorded_at,payload_json) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(event_id) DO NOTHING`);
  return (id: string, kind: string, symbol: string, ruleVersion: string, occurredAt: string, payload: object) =>
    insert.run(id, kind, symbol, ruleVersion, occurredAt, new Date().toISOString(), JSON.stringify(payload));
}

// Each channel owns a separate database. Keep only the first confirmed acceptance, no device identifiers.
export function initializeTriggerReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS market_trigger_receipts (
    event_id TEXT PRIMARY KEY, accepted_ms INTEGER NOT NULL
  ) WITHOUT ROWID`);
}
