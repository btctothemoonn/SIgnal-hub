// HK VPS side of the independent on-chain scan: verify the signed push, store it in NEW tables of the existing
// altcoin-probe.sqlite, and read it back for /alerts/probe. No background work: everything happens inside the
// request (one small write every few minutes) or the page render (a few indexed reads).
//
// Migration: the four onchain_scan_* tables are created by ensureOnchainTables() on the first accepted push
// (CREATE TABLE IF NOT EXISTS; no existing table is altered). Rollback: unset ONCHAIN_SCAN_PUSH_SECRET (the endpoint
// then answers 503) and, if wanted, `DROP TABLE onchain_scan_batches;
// DROP TABLE onchain_scan_events; DROP TABLE onchain_scan_profiles; DROP TABLE onchain_scan_status;` — see
// docs/onchain-scan.md. The page treats missing tables as "no independent scan".
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { payloadProblem, PUSH_LIMITS, type OnchainEvent, type OnchainProfile, type OnchainPushPayload, type OnchainSnapshot, type OnchainStatus } from "./onchain-scan-types.ts";

export const SIGNATURE_HEADER = "x-onchain-signature";
export const TIMESTAMP_HEADER = "x-onchain-timestamp";
/** A snapshot older than this is shown as stale (the compute node stopped pushing). */
export const ONCHAIN_STALE_MS = 2 * 3600_000;
const EVENT_RETENTION_MS = 90 * 24 * 3600_000;

export const ONCHAIN_TABLES = ["onchain_scan_batches", "onchain_scan_events", "onchain_scan_profiles", "onchain_scan_status"] as const;

/** The existing 山寨尽调 database file (same path as the case worker's store); only the onchain_scan_* tables are touched. */
export function openOnchainDb(path = getRuntimeDataPath(process.env, "market-alerts", "altcoin-probe.sqlite")) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
  return db;
}

export function signPush(secret: string, timestampMs: number, body: string) {
  return `v1=${createHmac("sha256", secret).update(`${timestampMs}.${body}`).digest("hex")}`;
}

export type VerifyResult = { ok: true } | { ok: false; status: 401 | 503; reason: string };

/** Constant-time HMAC check over `${timestamp}.${body}`, with a ±5 minute window against replays. */
export function verifyPush(input: { secret: string | null | undefined; signature: string | null; timestamp: string | null; body: string; nowMs: number }): VerifyResult {
  const secret = input.secret?.trim();
  if (!secret || secret.length < 32) return { ok: false, status: 503, reason: "ingest disabled" };
  if (!input.signature || !input.timestamp || !/^\d{12,14}$/.test(input.timestamp)) return { ok: false, status: 401, reason: "missing signature" };
  const ts = Number(input.timestamp);
  if (Math.abs(input.nowMs - ts) > PUSH_LIMITS.maxSkewMs) return { ok: false, status: 401, reason: "stale timestamp" };
  const expected = Buffer.from(signPush(secret, ts, input.body));
  const given = Buffer.from(input.signature.trim());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, status: 401, reason: "bad signature" };
  return { ok: true };
}

export function ensureOnchainTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS onchain_scan_batches (batch_id TEXT PRIMARY KEY, generated_ms INTEGER NOT NULL, received_ms INTEGER NOT NULL,
      bytes INTEGER NOT NULL, applied INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS onchain_scan_events (event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, symbol TEXT NOT NULL, chain TEXT NOT NULL,
      first_seen_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS onchain_scan_events_updated ON onchain_scan_events(updated_ms);
    CREATE TABLE IF NOT EXISTS onchain_scan_profiles (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, symbol TEXT NOT NULL,
      json TEXT NOT NULL, generated_ms INTEGER NOT NULL, PRIMARY KEY (chain, contract, address));
    CREATE TABLE IF NOT EXISTS onchain_scan_status (k TEXT PRIMARY KEY, json TEXT NOT NULL, updated_ms INTEGER NOT NULL);`);
}

export type IngestOutcome = { status: 200 | 400; body: { ok: boolean; batchId?: string; duplicate?: boolean; stale?: boolean; error?: string } };

/**
 * Store one verified push. A batch id is applied once (a resend returns duplicate). The newest snapshot wins: a
 * batch generated before the stored one is recorded but not applied. Profiles are replaced as a whole;
 * events are upserted and kept 90 days.
 */
export function applyOnchainIngest(db: DatabaseSync, body: string, nowMs: number): IngestOutcome {
  let payload: OnchainPushPayload;
  try { payload = JSON.parse(body) as OnchainPushPayload; } catch { return { status: 400, body: { ok: false, error: "invalid json" } }; }
  const problem = payloadProblem(payload);
  if (problem) return { status: 400, body: { ok: false, error: problem } };
  ensureOnchainTables(db);
  if (db.prepare("SELECT 1 FROM onchain_scan_batches WHERE batch_id=?").get(payload.batchId)) {
    return { status: 200, body: { ok: true, batchId: payload.batchId, duplicate: true } };
  }
  const last = db.prepare("SELECT updated_ms FROM onchain_scan_status WHERE k='status'").get() as { updated_ms: number } | undefined;
  const stale = !!last && payload.generatedAtMs <= Number(last.updated_ms);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO onchain_scan_batches (batch_id, generated_ms, received_ms, bytes, applied) VALUES (?,?,?,?,?)")
      .run(payload.batchId, payload.generatedAtMs, nowMs, Buffer.byteLength(body), stale ? 0 : 1);
    if (!stale) {
      const event = db.prepare(`INSERT INTO onchain_scan_events (event_id, kind, symbol, chain, first_seen_ms, updated_ms, json) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT (event_id) DO UPDATE SET updated_ms=excluded.updated_ms, json=excluded.json`);
      for (const e of payload.events) event.run(e.id, e.kind, e.symbol, e.chain, e.firstSeenMs, e.updatedMs, JSON.stringify(e));
      db.exec("DELETE FROM onchain_scan_profiles");
      const profile = db.prepare("INSERT OR REPLACE INTO onchain_scan_profiles (chain, contract, address, symbol, json, generated_ms) VALUES (?,?,?,?,?,?)");
      for (const p of payload.profiles) profile.run(p.chain, p.contract, p.address, p.symbol, JSON.stringify(p), payload.generatedAtMs);
      db.prepare("INSERT OR REPLACE INTO onchain_scan_status (k, json, updated_ms) VALUES ('status', ?, ?)").run(JSON.stringify(payload.status), payload.generatedAtMs);
      db.prepare("INSERT OR REPLACE INTO onchain_scan_status (k, json, updated_ms) VALUES ('received', ?, ?)").run(JSON.stringify({ batchId: payload.batchId }), nowMs);
      db.prepare("DELETE FROM onchain_scan_events WHERE updated_ms < ?").run(nowMs - EVENT_RETENTION_MS);
    }
    db.prepare("DELETE FROM onchain_scan_batches WHERE received_ms < ?").run(nowMs - 7 * 24 * 3600_000);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { status: 200, body: { ok: true, batchId: payload.batchId, ...(stale ? { stale: true } : {}) } };
}

function tablesExist(db: DatabaseSync) {
  const r = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (${ONCHAIN_TABLES.map(() => "?").join(",")})`).get(...ONCHAIN_TABLES) as { n: number };
  return Number(r.n) === ONCHAIN_TABLES.length;
}

/** Section data for /alerts/probe; null when no push was ever accepted (or the tables were dropped). */
export function readOnchainSnapshot(db: DatabaseSync, nowMs: number): OnchainSnapshot | null {
  if (!tablesExist(db)) return null;
  const status = db.prepare("SELECT json, updated_ms FROM onchain_scan_status WHERE k='status'").get() as { json: string; updated_ms: number } | undefined;
  if (!status) return null;
  const received = db.prepare("SELECT updated_ms FROM onchain_scan_status WHERE k='received'").get() as { updated_ms: number } | undefined;
  const stale = nowMs - Number(status.updated_ms) > ONCHAIN_STALE_MS;
  const events = (db.prepare("SELECT json FROM onchain_scan_events ORDER BY updated_ms DESC LIMIT 40").all() as { json: string }[]).map((r) => JSON.parse(r.json) as OnchainEvent);
  const profiles = (db.prepare("SELECT json FROM onchain_scan_profiles").all() as { json: string }[]).map((r) => JSON.parse(r.json) as OnchainProfile);
  return { receivedAtMs: Number(received?.updated_ms ?? status.updated_ms), stale, status: JSON.parse(status.json) as OnchainStatus, events, profiles };
}
