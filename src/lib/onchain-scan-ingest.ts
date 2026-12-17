import { captureArchiveChanges } from "./backtest-archive.ts";
// HK VPS side of the independent on-chain scan: verify the signed push, store it in NEW tables of the existing
// altcoin-probe.sqlite, and read it back for /alerts/probe. No background work: everything happens inside the
// request (one small write every few minutes) or the page render (a few indexed reads).
//
// Order of checks in the route (cheap first, nothing is read or opened for a refused request): secret configured
// (else 503) → signature and timestamp headers present and the timestamp inside ±5 min (else 401) → Content-Length
// within 2 MiB (else 413) → body read as a stream with a hard 2 MiB stop (else 413) → HMAC (else 401) → DB write.
//
// Migration: the four onchain_scan_* tables are created by ensureOnchainTables() on the first accepted push
// (CREATE TABLE IF NOT EXISTS; no existing table is altered). Rollback: unset ONCHAIN_SCAN_PUSH_SECRET (the endpoint
// then answers 503) and, if wanted, drop the four tables in one transaction (docs/onchain-scan.md). The page treats
// missing tables as "no independent scan".
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactRpcError, rpcSecrets } from "./rpc-error.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { eventProblem, payloadProblem, profileProblem, PUSH_LIMITS, type OnchainEvent, type OnchainProfile, type OnchainPushPayload, type OnchainSnapshot, type OnchainStatus } from "./onchain-scan-types.ts";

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

export type VerifyResult = { ok: true } | { ok: false; status: 401 | 413 | 503; reason: string };

const configuredSecret = (secret: string | null | undefined) => {
  const s = secret?.trim();
  return s && s.length >= 32 ? s : null;
};

/** Checks that need no body: secret configured, headers present, timestamp inside the replay window, declared size. */
export function precheckPush(input: { secret: string | null | undefined; signature: string | null; timestamp: string | null; contentLength: string | null; nowMs: number }): VerifyResult {
  if (!configuredSecret(input.secret)) return { ok: false, status: 503, reason: "ingest disabled" };
  if (!input.signature || !/^v1=[0-9a-f]{64}$/.test(input.signature.trim()) || !input.timestamp || !/^\d{12,14}$/.test(input.timestamp)) return { ok: false, status: 401, reason: "missing signature" };
  if (Math.abs(input.nowMs - Number(input.timestamp)) > PUSH_LIMITS.maxSkewMs) return { ok: false, status: 401, reason: "stale timestamp" };
  if (input.contentLength !== null && (!/^\d+$/.test(input.contentLength) || Number(input.contentLength) > PUSH_LIMITS.maxBytes)) return { ok: false, status: 413, reason: "too large" };
  return { ok: true };
}

/** Constant-time HMAC check over `${timestamp}.${body}` (after precheckPush). */
export function verifySignature(input: { secret: string | null | undefined; signature: string; timestamp: string; body: string }): VerifyResult {
  const secret = configuredSecret(input.secret);
  if (!secret) return { ok: false, status: 503, reason: "ingest disabled" };
  const expected = Buffer.from(signPush(secret, Number(input.timestamp), input.body));
  const given = Buffer.from(input.signature.trim());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, status: 401, reason: "bad signature" };
  return { ok: true };
}

/** Both steps for callers that already hold the body (tests, tools). */
export function verifyPush(input: { secret: string | null | undefined; signature: string | null; timestamp: string | null; body: string; nowMs: number }): VerifyResult {
  const pre = precheckPush({ ...input, contentLength: String(Buffer.byteLength(input.body)) });
  if (!pre.ok) return pre;
  return verifySignature({ secret: input.secret, signature: input.signature!, timestamp: input.timestamp!, body: input.body });
}

/**
 * Read a request body with a hard byte limit: stops (and cancels the stream) as soon as the limit is passed, so a
 * missing or false Content-Length cannot make the VPS buffer more than `max` bytes. null = too large.
 */
export async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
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
  captureArchiveChanges(db, ["onchain_scan_events", "onchain_scan_status"]);
}

/** A previous scanner version may have sent URL-bearing errors, also repeated in coverage. */
function safeStatus(status: OnchainStatus) {
  const secrets = rpcSecrets();
  const clean = (text: string) => redactRpcError(text, secrets);
  for (const chain of status.chains) {
    if (chain?.lastError) chain.lastError = clean(chain.lastError);
    if (chain?.host && /[/@?#]/.test(chain.host)) {
      const url = chain.host.includes("://") ? chain.host : "https://" + chain.host;
      chain.host = URL.parse(url)?.host || "invalid-url";
    }
  }
  if (status.usage.breaker?.reason) status.usage.breaker.reason = clean(status.usage.breaker.reason);
  status.coverage = status.coverage.map(clean);
  return status;
}

export type IngestOutcome = { status: 200 | 400; body: { ok: boolean; batchId?: string; duplicate?: boolean; stale?: boolean; error?: string; rejectedEvents?: number; rejectedProfiles?: number } };

/**
 * Store one verified push, all inside one BEGIN IMMEDIATE transaction (dedupe and the newer-snapshot check included, so
 * two concurrent requests cannot let an older snapshot overwrite a newer one). A batch id is applied once; a batch
 * generated before the stored one is recorded but not applied. A malformed single event or profile is skipped and
 * counted, never failing the rest. Only changed rows are written: events and profiles are upserted when their JSON
 * differs, profiles missing from the push are deleted, and the current event set is stored as one status row.
 */
export function applyOnchainIngest(db: DatabaseSync, body: string, nowMs: number): IngestOutcome {
  let payload: OnchainPushPayload;
  try { payload = JSON.parse(body) as OnchainPushPayload; } catch { return { status: 400, body: { ok: false, error: "invalid json" } }; }
  const problem = payloadProblem(payload);
  if (problem) return { status: 400, body: { ok: false, error: problem } };
  if (payload.status.usage.totals && payload.generatedAtMs > nowMs + PUSH_LIMITS.maxSkewMs) {
    return { status: 400, body: { ok: false, error: "future rpc snapshot" } };
  }
  const events = payload.events.filter((e) => eventProblem(e) === null);
  const profiles = payload.profiles.filter((p) => profileProblem(p) === null);
  const rejected = { rejectedEvents: payload.events.length - events.length, rejectedProfiles: payload.profiles.length - profiles.length };
  ensureOnchainTables(db);
  db.exec("BEGIN IMMEDIATE");
  let outcome: IngestOutcome;
  try {
    if (db.prepare("SELECT 1 FROM onchain_scan_batches WHERE batch_id=?").get(payload.batchId)) {
      outcome = { status: 200, body: { ok: true, batchId: payload.batchId, duplicate: true } };
    } else {
      const last = db.prepare("SELECT updated_ms FROM onchain_scan_status WHERE k='status'").get() as { updated_ms: number } | undefined;
      const stale = !!last && payload.generatedAtMs <= Number(last.updated_ms);
      db.prepare("INSERT INTO onchain_scan_batches (batch_id, generated_ms, received_ms, bytes, applied) VALUES (?,?,?,?,?)")
        .run(payload.batchId, payload.generatedAtMs, nowMs, Buffer.byteLength(body), stale ? 0 : 1);
      // An out-of-order batch can be the first receipt of a particular event. Remember
      // only its receipt time until an applicable snapshot arrives, never its stale facts.
      db.prepare("DELETE FROM onchain_scan_status WHERE k GLOB 'receipt:*' AND updated_ms<?").run(nowMs - EVENT_RETENTION_MS);
      if (stale) {
        const remember = db.prepare(`INSERT OR IGNORE INTO onchain_scan_status (k,json,updated_ms)
          SELECT 'receipt:' || ?, 'null', ? WHERE NOT EXISTS (SELECT 1 FROM onchain_scan_events WHERE event_id=?)`);
        for (const e of events) remember.run(e.id, nowMs, e.id);
      } else {
        const event = db.prepare(`INSERT INTO onchain_scan_events (event_id, kind, symbol, chain, first_seen_ms, updated_ms, json) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT (event_id) DO UPDATE SET updated_ms=excluded.updated_ms, json=excluded.json WHERE onchain_scan_events.json <> excluded.json`);
        const prior = db.prepare("SELECT json FROM onchain_scan_events WHERE event_id=?");
        const pendingReceipt = db.prepare("DELETE FROM onchain_scan_status WHERE k=? RETURNING updated_ms");
        for (const e of events) {
          const row = prior.get(e.id);
          const old = row ? JSON.parse(String(row.json)) as OnchainEvent : null;
          // Only HK assigns receipt time. Missing history in a pre-upgrade row stays unknown.
          const firstReceivedMs = old ? old.firstReceivedMs ?? null
            : Number(pendingReceipt.get(`receipt:${e.id}`)?.updated_ms ?? nowMs);
          const stored: OnchainEvent = {
            ...e, firstReceivedMs,
            firstDetectedMs: old?.firstDetectedMs ?? e.firstDetectedMs ?? null,
            historicalBackfill: old?.historicalBackfill ?? e.historicalBackfill ?? null,
          };
          event.run(e.id, e.kind, e.symbol, e.chain, e.firstSeenMs, e.updatedMs, JSON.stringify(stored));
        }
        const keys = profiles.map((p) => `${p.chain}:${p.contract}:${p.address}`);
        db.prepare("DELETE FROM onchain_scan_profiles WHERE (chain || ':' || contract || ':' || address) NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(keys));
        const profile = db.prepare(`INSERT INTO onchain_scan_profiles (chain, contract, address, symbol, json, generated_ms) VALUES (?,?,?,?,?,?)
          ON CONFLICT (chain, contract, address) DO UPDATE SET symbol=excluded.symbol, json=excluded.json, generated_ms=excluded.generated_ms WHERE onchain_scan_profiles.json <> excluded.json`);
        for (const p of profiles) profile.run(p.chain, p.contract, p.address, p.symbol, JSON.stringify(p), payload.generatedAtMs);
        db.prepare("INSERT OR REPLACE INTO onchain_scan_status (k, json, updated_ms) VALUES ('status', ?, ?)").run(JSON.stringify(safeStatus(payload.status)), payload.generatedAtMs);
        db.prepare("INSERT OR REPLACE INTO onchain_scan_status (k, json, updated_ms) VALUES ('current', ?, ?)").run(JSON.stringify(events.map((e) => e.id)), payload.generatedAtMs);
        db.prepare("INSERT OR REPLACE INTO onchain_scan_status (k, json, updated_ms) VALUES ('received', ?, ?)").run(JSON.stringify({ batchId: payload.batchId, ...rejected }), nowMs);
        db.prepare("DELETE FROM onchain_scan_events WHERE updated_ms < ?").run(nowMs - EVENT_RETENTION_MS);
      }
      db.prepare("DELETE FROM onchain_scan_batches WHERE received_ms < ?").run(nowMs - 7 * 24 * 3600_000);
      outcome = { status: 200, body: { ok: true, batchId: payload.batchId, ...(stale ? { stale: true } : {}), ...(rejected.rejectedEvents || rejected.rejectedProfiles ? rejected : {}) } };
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return outcome;
}

function tablesExist(db: DatabaseSync) {
  const r = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (${ONCHAIN_TABLES.map(() => "?").join(",")})`).get(...ONCHAIN_TABLES) as { n: number };
  return Number(r.n) === ONCHAIN_TABLES.length;
}

/** Section data for /alerts/probe: the current event set of the newest push; null when none was ever accepted (or the tables were dropped). */
export function readOnchainSnapshot(db: DatabaseSync, nowMs: number): OnchainSnapshot | null {
  if (!tablesExist(db)) return null;
  const status = db.prepare("SELECT json, updated_ms FROM onchain_scan_status WHERE k='status'").get() as { json: string; updated_ms: number } | undefined;
  if (!status) return null;
  const received = db.prepare("SELECT updated_ms FROM onchain_scan_status WHERE k='received'").get() as { updated_ms: number } | undefined;
  const current = db.prepare("SELECT json FROM onchain_scan_status WHERE k='current'").get() as { json: string } | undefined;
  const ids = current ? JSON.parse(current.json) as string[] : [];
  const stale = nowMs - Number(status.updated_ms) > ONCHAIN_STALE_MS;
  const events = (db.prepare("SELECT json FROM onchain_scan_events WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY updated_ms DESC LIMIT 40").all(JSON.stringify(ids)) as { json: string }[])
    .map((r) => JSON.parse(r.json) as OnchainEvent);
  const archived = Number((db.prepare("SELECT COUNT(*) AS n FROM onchain_scan_events").get() as { n: number }).n);
  const profiles = (db.prepare("SELECT json FROM onchain_scan_profiles").all() as { json: string }[]).map((r) => JSON.parse(r.json) as OnchainProfile);
  return { receivedAtMs: Number(received?.updated_ms ?? status.updated_ms), stale, archived, status: safeStatus(JSON.parse(status.json)), events, profiles };
}
