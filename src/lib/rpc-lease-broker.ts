// Plan A Quota Lease Broker: lightweight centralized SQLite control plane for cross-machine RPC budget sharing.
// Data plane stays direct from each machine to upstream providers; this module only handles small JSON lease
// acquire/renew/report/release transactions, btw-shadow 2x watermark reserve, dynamic BlockPI plan contraction,
// priority QoS watermarks (P0/P1/P2), and shared circuit-breaker state.
// Never stores or emits API keys, endpoint URLs, or secrets.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EnvLike } from "./important-push-types.ts";
import { redactRpcError } from "./rpc-error.ts";
import {
  isProviderConfigured,
  isRpcPoolChain,
  isRpcPoolEnabled,
  isRpcPoolProvider,
  isRpcPriority,
  loadRpcPoolConfig,
  readRpcLeaseSecret,
  RPC_POOL_PROVIDERS,
  type RpcPoolChain,
  type RpcPoolConfig,
  type RpcPoolProvider,
  type RpcPriority,
  type RpcProviderUnit,
} from "./rpc-pool-config.ts";
import { getRuntimeStorageRoot } from "./runtime-storage.ts";

export const RPC_LEASE_SIGNATURE_HEADER = "x-rpc-lease-signature";
export const RPC_LEASE_TIMESTAMP_HEADER = "x-rpc-lease-timestamp";
export const RPC_LEASE_MAX_BYTES = 64 * 1024;
export const RPC_LEASE_MAX_SKEW_MS = 5 * 60_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BLOCKPI_SNAPSHOT_STALE_MS = 15 * 60_000;
const BLOCKPI_SAMPLE_STALE_MS = 6 * HOUR_MS;
const LEASE_RETENTION_MS = 7 * DAY_MS;
const NONCE_RETENTION_MS = 10 * 60_000;
const DELTA_RETENTION_MS = 24 * HOUR_MS;
const USAGE_RETENTION_DAYS = 400;

// Track DB paths already configured with WAL + DDL in this process so hot POSTs avoid per-request WAL write locks.
const initializedDbPaths = new Set<string>();

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const safeCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const safeTime = (n: unknown): n is number => safeCount(n) && n > 0 && n < 1e13;

// ── Dedicated HMAC-SHA256 authentication (independent from admin cookie & ONCHAIN_SCAN_PUSH_SECRET) ──

export function signLeaseRequest(secret: string, timestampMs: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestampMs}.${body}`).digest("hex")}`;
}

export type LeaseAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 413 | 503; reason: string };

function configuredSecret(secret: string | null | undefined): string | null {
  const trimmed = secret?.trim();
  return trimmed && trimmed.length >= 32 ? trimmed : null;
}

export function precheckLeaseAuth(input: {
  secret: string | null | undefined;
  signature: string | null;
  timestamp: string | null;
  contentLength: string | null;
  nowMs: number;
}): LeaseAuthResult {
  if (!configuredSecret(input.secret)) {
    return { ok: false, status: 503, reason: "lease broker disabled" };
  }
  if (
    !input.signature ||
    !/^v1=[0-9a-f]{64}$/.test(input.signature.trim()) ||
    !input.timestamp ||
    !/^\d{12,14}$/.test(input.timestamp)
  ) {
    return { ok: false, status: 401, reason: "missing or malformed lease signature" };
  }
  if (Math.abs(input.nowMs - Number(input.timestamp)) > RPC_LEASE_MAX_SKEW_MS) {
    return { ok: false, status: 401, reason: "stale lease timestamp" };
  }
  if (
    input.contentLength !== null &&
    (!/^\d+$/.test(input.contentLength) || Number(input.contentLength) > RPC_LEASE_MAX_BYTES)
  ) {
    return { ok: false, status: 413, reason: "lease request too large" };
  }
  return { ok: true };
}

export function verifyLeaseSignature(input: {
  secret: string | null | undefined;
  signature: string;
  timestamp: string;
  body: string;
}): LeaseAuthResult {
  const secret = configuredSecret(input.secret);
  if (!secret) return { ok: false, status: 503, reason: "lease broker disabled" };
  const expected = Buffer.from(signLeaseRequest(secret, Number(input.timestamp), input.body));
  const given = Buffer.from(input.signature.trim());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, status: 401, reason: "invalid lease signature" };
  }
  return { ok: true };
}

export function verifyLeaseRequest(input: {
  secret: string | null | undefined;
  signature: string | null;
  timestamp: string | null;
  body: string;
  nowMs: number;
}): LeaseAuthResult {
  const pre = precheckLeaseAuth({
    secret: input.secret,
    signature: input.signature,
    timestamp: input.timestamp,
    contentLength: String(Buffer.byteLength(input.body)),
    nowMs: input.nowMs,
  });
  if (!pre.ok) return pre;
  return verifyLeaseSignature({
    secret: input.secret,
    signature: input.signature!,
    timestamp: input.timestamp!,
    body: input.body,
  });
}

// ── SQLite Lease Ledger ──

export function rpcLeaseDbPath(root: string = getRuntimeStorageRoot()): string {
  return join(root, "market-alerts", "rpc-lease-broker.sqlite");
}

export function ensureRpcLeaseTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rpc_leases (
      lease_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      chain TEXT NOT NULL,
      priority TEXT NOT NULL,
      unit TEXT NOT NULL,
      granted_units INTEGER NOT NULL,
      used_units INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      limited INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      issued_ms INTEGER NOT NULL,
      expires_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rpc_leases_provider_status ON rpc_leases(provider, status, expires_ms);
    CREATE INDEX IF NOT EXISTS rpc_leases_client_status ON rpc_leases(client_id, status);
    CREATE TABLE IF NOT EXISTS rpc_pool_usage (
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      chain TEXT NOT NULL,
      priority TEXT NOT NULL,
      used_units INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      limited INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, provider, chain, priority)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rpc_provider_state (
      provider TEXT PRIMARY KEY,
      breaker_until_ms INTEGER NOT NULL DEFAULT 0,
      breaker_reason TEXT,
      failure_streak INTEGER NOT NULL DEFAULT 0,
      observed_cap INTEGER,
      observed_remaining INTEGER,
      observed_at_ms INTEGER,
      updated_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rpc_external_daily_samples (
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      daily_units INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      PRIMARY KEY (day, provider)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rpc_pool_usage_deltas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      used_units INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rpc_pool_usage_deltas_provider_ts ON rpc_pool_usage_deltas(provider, ts_ms);
    CREATE TABLE IF NOT EXISTS rpc_lease_nonces (
      request_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rpc_lease_nonces_created ON rpc_lease_nonces(created_ms);
    CREATE TABLE IF NOT EXISTS rpc_broker_meta (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
  `);
  // PM #95 R1: units charged up front for a daily-capped provider (dRPC), kept on the lease so a release can refund
  // the confirmed unused part and an expiry refunds nothing.
  const columns = db.prepare("PRAGMA table_info(rpc_leases)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "prepaid_units")) {
    db.exec("ALTER TABLE rpc_leases ADD COLUMN prepaid_units INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * Units of a daily-capped provider are charged to the ledger when the lease is granted (the UTC day of the grant), not
 * when usage is reported. Only a release from a still-active lease refunds what the client confirms was neither used
 * nor in flight; an expired lease (client crashed, report lost) keeps the whole grant charged. So the ledger can only
 * over-count what was really sent, never under-count it, whatever a client reports late or never.
 */
function chargeUsage(db: DatabaseSync, day: string, provider: RpcPoolProvider, chain: string, priority: string, units: number, nowMs: number): void {
  if (units === 0) return;
  db.prepare(
    `INSERT INTO rpc_pool_usage (day, provider, chain, priority, used_units, calls, failures, limited)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0)
     ON CONFLICT (day, provider, chain, priority) DO UPDATE SET used_units = MAX(0, used_units + excluded.used_units)`,
  ).run(day, provider, chain, priority, units);
  if (units > 0) {
    db.prepare("INSERT INTO rpc_pool_usage_deltas (ts_ms, provider, used_units) VALUES (?, ?, ?)").run(nowMs, provider, units);
  }
}

/**
 * PM #95 R2: a lease of a daily-capped provider (dRPC) is only valid on the UTC day it was granted and charged, so no
 * unit charged to one day can be sent on the next. Within this long of midnight no lease is granted at all: clients
 * drop a lease 10 s before its local expiry (EXPIRY_FLUSH_MARGIN_MS), and a shorter one would only be handed back and
 * asked for again; the caller moves on to its next provider until the new day.
 */
const DAY_LEASE_MIN_TTL_MS = 15_000;

function utcDayEndMs(ms: number): number {
  return Date.parse(`${utcDay(ms)}T00:00:00Z`) + DAY_MS;
}

/** Latest moment a BlockPI lease may still be used: the earliest of plan expiry, sample expiry and snapshot staleness. */
function blockpiLeaseDeadline(pi: BrokerBlockpiSnapshot | null): number | null {
  if (!pi) return null;
  const limits = [pi.at + BLOCKPI_SNAPSHOT_STALE_MS];
  if (pi.sample) limits.push(pi.sample.checked + BLOCKPI_SAMPLE_STALE_MS);
  if (pi.plan) limits.push(pi.plan.expires);
  return Math.min(...limits);
}

export function openRpcLeaseDb(path: string = rpcLeaseDbPath()): DatabaseSync {
  const isMemory = path === ":memory:";
  if (!isMemory) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) initializedDbPaths.delete(path);
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000;");
  if (isMemory || !initializedDbPaths.has(path)) {
    db.exec("PRAGMA journal_mode=WAL;");
    ensureRpcLeaseTables(db);
    if (!isMemory) initializedDbPaths.add(path);
  }
  return db;
}

// ── External btw-shadow BlockPI Snapshot Reader (strictly read-only, dynamic plan cap aware) ──

export type BrokerBlockpiSnapshot = {
  at: number;
  since: string;
  today: number;
  month: number;
  spent: number;
  sample: { checked: number; remaining: number } | null;
  plan: { total: number; expires: number } | null;
  snapshotStale: boolean;
  sampleExpired: boolean;
  planExpired: boolean;
};

export function readBlockpiSnapshotForBroker(
  root: string,
  nowMs: number,
): BrokerBlockpiSnapshot | null {
  try {
    const file = join(root, "rpc-blockpi.json");
    if (!existsSync(file) || statSync(file).size > 4096) return null;
    const p = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (
      !safeTime(p.at) ||
      p.at > nowMs + 60_000 ||
      !safeTime(p.since) ||
      p.since > p.at ||
      !safeCount(p.today) ||
      !safeCount(p.month) ||
      !safeCount(p.spent) ||
      p.today > p.month ||
      p.month > p.spent
    ) {
      return null;
    }
    const sample =
      safeTime(p.checked) && p.checked <= p.at && safeCount(p.remaining) && p.remaining <= 1e12
        ? { checked: p.checked, remaining: p.remaining }
        : null;
    const plan =
      sample &&
      safeCount(p.total) &&
      p.total > 0 &&
      p.total <= 1e12 &&
      p.total >= sample.remaining &&
      safeTime(p.expires)
        ? { total: p.total, expires: p.expires }
        : null;
    const snapshotStale = nowMs - p.at >= BLOCKPI_SNAPSHOT_STALE_MS;
    const sampleExpired = !sample || nowMs - sample.checked >= BLOCKPI_SAMPLE_STALE_MS;
    const planExpired = Boolean(plan && plan.expires <= nowMs);
    return {
      at: p.at,
      since: utcDay(p.since),
      today: p.today,
      month: p.month,
      spent: p.spent,
      sample,
      plan,
      snapshotStale,
      sampleExpired,
      planExpired,
    };
  } catch {
    return null;
  }
}

// ── Public Types for Lease Protocol & Dashboard Snapshot ──

export type LeaseRecord = {
  leaseId: string;
  clientId: string;
  provider: RpcPoolProvider;
  chain: RpcPoolChain;
  priority: RpcPriority;
  unit: RpcProviderUnit;
  grantedUnits: number;
  usedUnits: number;
  issuedAtMs: number;
  expiresAtMs: number;
  maxGetLogsRange: number;
};

export type ProviderPoolStatus =
  | "healthy"
  | "degraded_p2"
  | "degraded_p1"
  | "exhausted"
  | "breaker_open"
  | "stale"
  | "unconfigured";

export type ProviderPoolSnapshot = {
  provider: RpcPoolProvider;
  label: string;
  unit: RpcProviderUnit;
  configured: boolean;
  /** Effective monthly cap in provider's own unit (dynamic for BlockPI; null for PublicNode). */
  monthlyCap: number | null;
  /** Base configured monthly cap before dynamic contraction. */
  configuredCap: number | null;
  /** True when dynamic plan cap contracted below configured/previously observed cap (e.g. BlockPI downgrade). */
  planShrunk: boolean;
  usedToday: number;
  usedMonth: number;
  callsToday: number;
  callsMonth: number;
  failuresToday: number;
  failuresMonth: number;
  limitedToday: number;
  limitedMonth: number;
  activeLeasedUnits: number;
  activeLeaseCount: number;
  /** Reserved units protected from pool allocation (e.g. btw-shadow 2x daily RU on BlockPI). */
  reservedUnits: number;
  /** Allocatable remaining units available to pool consumers (strictly excludes reservedUnits & activeLeasedUnits). */
  availableUnits: number | null;
  /** Allocatable remaining percentage (0..100), or null for unbounded/unconfigured providers. */
  remainingPct: number | null;
  status: ProviderPoolStatus;
  allowedPriorities: RpcPriority[];
  breakerUntilMs: number | null;
  breakerReason: string | null;
  maxGetLogsRange: number;
  maxRps: number | null;
  planNote: string | null;
  /** Hard UTC-day ceiling in the provider's own unit (null = none). */
  dailyCap?: number | null;
  /** Units still grantable today under dailyCap (null = no daily ceiling). */
  dailyAvailableUnits?: number | null;
};

export type BtwReserveSnapshot = {
  dailyRu: number;
  multiplier: number;
  reserveRu: number;
  source: "measured_2x" | "fallback";
  snapshotAtMs: number | null;
  snapshotStale: boolean;
  sampleExpired: boolean;
  planExpired: boolean;
  planShrunk: boolean;
  effectiveCap: number | null;
  configuredCap: number | null;
};

export type RpcLeasePoolSnapshot = {
  enabled: boolean;
  updatedAtMs: number;
  day: string;
  month: string;
  activeLeaseCount: number;
  activeLeases: LeaseRecord[];
  btwReserve: BtwReserveSnapshot;
  providers: Record<RpcPoolProvider, ProviderPoolSnapshot>;
};

export type LeaseAcquireRequest = {
  action: "acquire";
  clientId: string;
  requestId?: string;
  provider?: RpcPoolProvider;
  providers?: RpcPoolProvider[];
  chain: RpcPoolChain;
  priority: RpcPriority;
  requestedUnits: number;
  requestedUnitsByProvider?: Partial<Record<RpcPoolProvider, number>>;
  minUnits?: number;
  minUnitsByProvider?: Partial<Record<RpcPoolProvider, number>>;
  ttlMs?: number;
};

export type LeaseRenewRequest = {
  action: "renew";
  leaseId: string;
  clientId: string;
  usedUnits: number;
  calls?: number;
  failures?: number;
  limited?: number;
  additionalUnits?: number;
  ttlMs?: number;
};

export type LeaseReportRequest = {
  action: "report" | "release";
  leaseId: string;
  clientId: string;
  usedUnits: number;
  calls?: number;
  failures?: number;
  limited?: number;
  rateLimited?: boolean;
  errorReason?: string;
};

export type LeaseStatusRequest = {
  action: "status";
};

export type LeaseRequest =
  | LeaseAcquireRequest
  | LeaseRenewRequest
  | LeaseReportRequest
  | LeaseStatusRequest;

export type LeaseDenialReason =
  | "breaker_open"
  | "blockpi_snapshot_stale"
  | "plan_expired"
  | "btw_shadow_reserved"
  | "quota_exhausted"
  | "daily_cap_reached"
  | "day_rollover"
  | "watermark_p1_protected"
  | "watermark_p2_protected"
  | "no_eligible_provider";

export type LeaseResponse = {
  status: 200 | 400 | 404;
  body: Record<string, unknown>;
};

// ── Internal Accounting Computation ──

type ProviderEvaluation = {
  snapshot: ProviderPoolSnapshot;
  allocatableCap: number | null;
  rawRemaining: number | null;
  blockpiSnapshotStale: boolean;
  blockpiPlanExpired: boolean;
};

function computeBtwReserve(
  db: DatabaseSync,
  pi: BrokerBlockpiSnapshot | null,
  config: RpcPoolConfig,
  nowMs: number,
  allowWrite: boolean,
): {
  reserveRu: number;
  dailyRu: number;
  source: "measured_2x" | "fallback";
} {
  const today = utcDay(nowMs);
  const month = today.slice(0, 7);
  const dayOfMonth = Math.max(1, Number(today.slice(8, 10)) || 1);

  if (allowWrite && pi) {
    const sampleDay = utcDay(pi.at);
    db.prepare(
      `INSERT INTO rpc_external_daily_samples (day, provider, daily_units, updated_ms)
       VALUES (?, 'blockpi', ?, ?)
       ON CONFLICT (day, provider) DO UPDATE SET
         daily_units = MAX(daily_units, excluded.daily_units),
         updated_ms = excluded.updated_ms`,
    ).run(sampleDay, pi.today, nowMs);
    db.prepare("DELETE FROM rpc_external_daily_samples WHERE day < ?").run(
      utcDay(nowMs - 30 * DAY_MS),
    );
  }

  const priorRows = db
    .prepare(
      `SELECT daily_units FROM rpc_external_daily_samples
       WHERE provider = 'blockpi' AND day < ? AND day >= ? AND daily_units > 0`,
    )
    .all(today, utcDay(nowMs - 7 * DAY_MS)) as { daily_units: number }[];
  const storedPriorAvg = priorRows.length
    ? Math.ceil(
        priorRows.reduce((sum, r) => sum + Number(r.daily_units), 0) / priorRows.length,
      )
    : 0;

  const todayRu = pi && utcDay(pi.at) === today ? pi.today : 0;
  const priorMonthAvg =
    pi && utcDay(pi.at).startsWith(month) && dayOfMonth > 1 && pi.month > todayRu
      ? Math.ceil((pi.month - todayRu) / (dayOfMonth - 1))
      : 0;

  // P2-4: Without any completed prior day sample (e.g. day 1 right after UTC midnight), never let a tiny partial-day
  // reading drop the reserve below the safe fallback floor.
  const hasFullPriorDay = priorRows.length > 0 || priorMonthAvg > 0;
  const fallbackDailyRu = config.btwReserve.fallbackDailyRu;

  if (hasFullPriorDay) {
    const measuredDailyRu = Math.max(todayRu, priorMonthAvg, storedPriorAvg);
    const reserveRu = Math.max(
      config.btwReserve.minReserveRu,
      Math.ceil(measuredDailyRu * config.btwReserve.multiplier),
    );
    return { reserveRu, dailyRu: measuredDailyRu, source: "measured_2x" };
  }

  if (todayRu > 0 && todayRu >= fallbackDailyRu) {
    const reserveRu = Math.max(
      config.btwReserve.minReserveRu,
      Math.ceil(todayRu * config.btwReserve.multiplier),
    );
    return { reserveRu, dailyRu: todayRu, source: "measured_2x" };
  }

  const effectiveDailyRu = Math.max(todayRu, fallbackDailyRu);
  const reserveRu = Math.max(
    config.btwReserve.minReserveRu,
    Math.ceil(effectiveDailyRu * config.btwReserve.multiplier),
  );
  return { reserveRu, dailyRu: effectiveDailyRu, source: "fallback" };
}

function evaluateProvider(input: {
  db: DatabaseSync;
  provider: RpcPoolProvider;
  config: RpcPoolConfig;
  pi: BrokerBlockpiSnapshot | null;
  btwReserveRu: number;
  nowMs: number;
  env: EnvLike;
  allowWrite: boolean;
}): ProviderEvaluation {
  const { db, provider, config, pi, btwReserveRu, nowMs, env, allowWrite } = input;
  const policy = config.providers[provider];
  const today = utcDay(nowMs);
  const monthStart = `${today.slice(0, 7)}-01`;

  const usageRow = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN day = ? THEN used_units ELSE 0 END), 0) AS ut,
        COALESCE(SUM(used_units), 0) AS um,
        COALESCE(SUM(CASE WHEN day = ? THEN calls ELSE 0 END), 0) AS ct,
        COALESCE(SUM(calls), 0) AS cm,
        COALESCE(SUM(CASE WHEN day = ? THEN failures ELSE 0 END), 0) AS ft,
        COALESCE(SUM(failures), 0) AS fm,
        COALESCE(SUM(CASE WHEN day = ? THEN limited ELSE 0 END), 0) AS lt,
        COALESCE(SUM(limited), 0) AS lm
       FROM rpc_pool_usage WHERE provider = ? AND day >= ? AND day <= ?`,
    )
    .get(today, today, today, today, provider, monthStart, today) as Record<string, unknown>;

  const leaseAgg = db
    .prepare(
      `SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(MAX(0, granted_units - MAX(used_units, prepaid_units))), 0) AS outstanding,
        COALESCE(SUM(CASE WHEN issued_ms < ? THEN MAX(0, prepaid_units - used_units) ELSE 0 END), 0) AS carried
       FROM rpc_leases
       WHERE provider = ? AND status = 'active' AND expires_ms > ?`,
    )
    .get(Date.parse(`${today}T00:00:00Z`), provider, nowMs) as { cnt: number; outstanding: number; carried: number };

  const stateRow = db
    .prepare(
      `SELECT breaker_until_ms, breaker_reason, failure_streak, observed_cap, observed_remaining
       FROM rpc_provider_state WHERE provider = ?`,
    )
    .get(provider) as
    | {
        breaker_until_ms: number;
        breaker_reason: string | null;
        failure_streak: number;
        observed_cap: number | null;
        observed_remaining: number | null;
      }
    | undefined;

  const usedToday = Number(usageRow?.ut ?? 0);
  const usedMonth = Number(usageRow?.um ?? 0);
  const callsToday = Number(usageRow?.ct ?? 0);
  const callsMonth = Number(usageRow?.cm ?? 0);
  const failuresToday = Number(usageRow?.ft ?? 0);
  const failuresMonth = Number(usageRow?.fm ?? 0);
  const limitedToday = Number(usageRow?.lt ?? 0);
  const limitedMonth = Number(usageRow?.lm ?? 0);
  const activeLeaseCount = Number(leaseAgg?.cnt ?? 0);
  const activeLeasedUnits = Number(leaseAgg?.outstanding ?? 0);
  // Prepaid units of leases granted before today that are still open: they can still be sent today, so they count
  // against today's ceiling too (charged on both days: over-count, never under-count).
  const carriedPrepaidUnits = Number(leaseAgg?.carried ?? 0);
  const breakerUntilMs =
    stateRow && Number(stateRow.breaker_until_ms) > nowMs ? Number(stateRow.breaker_until_ms) : null;
  const breakerReason = breakerUntilMs ? stateRow?.breaker_reason ?? "circuit_open" : null;
  const prevObservedCap =
    stateRow?.observed_cap != null && Number.isSafeInteger(Number(stateRow.observed_cap))
      ? Number(stateRow.observed_cap)
      : null;
  const prevObservedRemaining =
    stateRow?.observed_remaining != null && Number.isSafeInteger(Number(stateRow.observed_remaining))
      ? Number(stateRow.observed_remaining)
      : null;

  const configuredCap = policy.monthlyCap;
  let effectiveCap = configuredCap;
  let planShrunk = false;
  let blockpiSnapshotStale = false;
  let blockpiPlanExpired = false;

  if (provider === "blockpi") {
    if (pi) {
      blockpiSnapshotStale = pi.snapshotStale || pi.sampleExpired;
      blockpiPlanExpired = pi.planExpired;
      if (pi.planExpired) {
        effectiveCap = policy.postExpiryCap ?? 0;
        planShrunk = configuredCap != null && effectiveCap < configuredCap;
      } else if (pi.plan?.total != null) {
        effectiveCap = configuredCap != null ? Math.min(configuredCap, pi.plan.total) : pi.plan.total;
        planShrunk =
          (configuredCap != null && pi.plan.total < configuredCap) ||
          (prevObservedCap != null && effectiveCap < prevObservedCap);
      } else if (prevObservedCap != null && effectiveCap != null && effectiveCap < prevObservedCap) {
        planShrunk = true;
      }
    } else {
      // P0-1: Missing rpc-blockpi.json is fail-closed so pool tasks can NEVER breach btw-shadow's reserve blindly.
      blockpiSnapshotStale = true;
      if (prevObservedCap != null && effectiveCap != null && effectiveCap < prevObservedCap) {
        planShrunk = true;
      }
    }

    if (allowWrite && effectiveCap != null) {
      const nextObservedCap =
        prevObservedCap == null ? effectiveCap : Math.max(prevObservedCap, effectiveCap);
      db.prepare(
        `INSERT INTO rpc_provider_state (provider, observed_cap, observed_remaining, observed_at_ms, updated_ms)
         VALUES ('blockpi', ?, ?, ?, ?)
         ON CONFLICT (provider) DO UPDATE SET
           observed_cap = COALESCE(MAX(observed_cap, excluded.observed_cap), excluded.observed_cap),
           observed_remaining = COALESCE(excluded.observed_remaining, rpc_provider_state.observed_remaining),
           observed_at_ms = COALESCE(excluded.observed_at_ms, rpc_provider_state.observed_at_ms),
           updated_ms = excluded.updated_ms`,
      ).run(nextObservedCap, pi?.sample?.remaining ?? null, pi?.sample?.checked ?? null, nowMs);
    }
  }

  const configured = isProviderConfigured(provider, env) || callsMonth > 0 || activeLeaseCount > 0 || (provider === "blockpi" && pi != null);
  const reservedUnits = provider === "blockpi" ? btwReserveRu : 0;

  let rawRemaining: number | null = null;
  let allocatableCap: number | null = null;
  let availableUnits: number | null = null;
  let remainingPct: number | null = null;

  if (effectiveCap != null) {
    if (provider === "blockpi") {
      if (pi && pi.sample && !pi.sampleExpired && !pi.snapshotStale) {
        // P0-1: Subtract ONLY incremental usage deltas committed strictly AFTER pi.sample.checked,
        // avoiding double-deduction of pre-sample usage or lease expiry updates.
        const interimRow = db
          .prepare(
            `SELECT COALESCE(SUM(used_units), 0) AS interim
             FROM rpc_pool_usage_deltas
             WHERE provider = 'blockpi' AND ts_ms > ?`,
          )
          .get(pi.sample.checked) as { interim: number };
        const interimUsed = Number(interimRow?.interim ?? 0);
        rawRemaining = Math.max(0, Math.min(effectiveCap, pi.sample.remaining) - interimUsed);
        allocatableCap = Math.max(0, effectiveCap - reservedUnits);
        availableUnits = Math.max(0, rawRemaining - reservedUnits - activeLeasedUnits);
        remainingPct =
          allocatableCap > 0
            ? Math.max(0, Math.min(100, Math.round((availableUnits / allocatableCap) * 1000) / 10))
            : 0;
      } else {
        // P0-1 fail-closed: missing or stale/expired BlockPI snapshot -> never fall back to effectiveCap - usedMonth.
        const conservativeSample = pi?.sample?.remaining ?? prevObservedRemaining ?? 0;
        const conservativeFromMonth = Math.max(0, effectiveCap - usedMonth - (pi?.month ?? 0));
        rawRemaining = pi ? Math.max(0, Math.min(conservativeSample, conservativeFromMonth, effectiveCap)) : 0;
        allocatableCap = Math.max(0, effectiveCap - reservedUnits);
        availableUnits = 0;
        remainingPct = 0;
      }
    } else {
      rawRemaining = Math.max(0, effectiveCap - usedMonth);
      allocatableCap = Math.max(0, effectiveCap - reservedUnits);
      availableUnits = Math.max(0, rawRemaining - reservedUnits - activeLeasedUnits - carriedPrepaidUnits);
      remainingPct =
        allocatableCap > 0
          ? Math.max(0, Math.min(100, Math.round((availableUnits / allocatableCap) * 1000) / 10))
          : 0;
    }
  }

  // PM #95: optional hard daily ceiling (dRPC), counted from reported usage today plus units still out on leases.
  const dailyCap = policy.dailyCap ?? null;
  const dailyAvailableUnits =
    dailyCap != null ? Math.max(0, dailyCap - usedToday - activeLeasedUnits - carriedPrepaidUnits) : null;

  const allowedPriorities: RpcPriority[] = [];
  let status: ProviderPoolStatus;

  if (breakerUntilMs != null) {
    status = "breaker_open";
  } else if (provider === "publicnode") {
    status = "healthy";
    allowedPriorities.push("P0", "P1", "P2");
  } else if (!configured && effectiveCap == null) {
    status = "unconfigured";
  } else if (provider === "blockpi" && blockpiPlanExpired && (effectiveCap ?? 0) <= 0) {
    status = "exhausted";
  } else if (provider === "blockpi" && blockpiSnapshotStale) {
    // P0-1 fail-closed: pause all pool admissions (including P0) while BlockPI snapshot is missing or stale.
    status = "stale";
  } else if (
    (availableUnits != null && availableUnits <= 0) ||
    (dailyAvailableUnits != null && dailyAvailableUnits <= 0)
  ) {
    status = "exhausted";
  } else if (remainingPct != null) {
    allowedPriorities.push("P0");
    if (remainingPct > policy.p1MinRemainingPct) allowedPriorities.push("P1");
    if (remainingPct > policy.p2MinRemainingPct) allowedPriorities.push("P2");
    if (!allowedPriorities.includes("P1")) status = "degraded_p1";
    else if (!allowedPriorities.includes("P2")) status = "degraded_p2";
    else status = "healthy";
  } else {
    status = configured ? "healthy" : "unconfigured";
    if (configured) allowedPriorities.push("P0", "P1", "P2");
  }

  return {
    snapshot: {
      provider,
      label: policy.label,
      unit: policy.unit,
      configured,
      monthlyCap: effectiveCap,
      configuredCap,
      planShrunk,
      usedToday,
      usedMonth,
      callsToday,
      callsMonth,
      failuresToday,
      failuresMonth,
      limitedToday,
      limitedMonth,
      activeLeasedUnits,
      activeLeaseCount,
      reservedUnits,
      availableUnits,
      remainingPct,
      status,
      allowedPriorities,
      breakerUntilMs,
      breakerReason,
      maxGetLogsRange: policy.maxGetLogsRange,
      maxRps: policy.maxRps,
      planNote: policy.planNote,
      dailyCap,
      dailyAvailableUnits,
    },
    allocatableCap,
    rawRemaining,
    blockpiSnapshotStale,
    blockpiPlanExpired,
  };
}

export function reclaimExpiredLeases(db: DatabaseSync, nowMs: number): number {
  const res = db
    .prepare(
      `UPDATE rpc_leases SET status = 'expired', updated_ms = ?
       WHERE status = 'active' AND expires_ms <= ?`,
    )
    .run(nowMs, nowMs);
  db.prepare(
    `DELETE FROM rpc_leases WHERE status IN ('released', 'expired') AND updated_ms < ?`,
  ).run(nowMs - LEASE_RETENTION_MS);
  db.prepare("DELETE FROM rpc_pool_usage_deltas WHERE ts_ms < ?").run(nowMs - DELTA_RETENTION_MS);
  db.prepare("DELETE FROM rpc_lease_nonces WHERE created_ms < ?").run(nowMs - NONCE_RETENTION_MS);
  db.prepare("DELETE FROM rpc_pool_usage WHERE day < ?").run(
    utcDay(nowMs - USAGE_RETENTION_DAYS * DAY_MS),
  );
  return Number(res.changes ?? 0);
}

function checkAdmission(
  evalResult: ProviderEvaluation,
  priority: RpcPriority,
  config: RpcPoolConfig,
): { ok: true; headroom: number; maxSingleLease: number } | { ok: false; reason: LeaseDenialReason } {
  const { snapshot, allocatableCap, rawRemaining, blockpiSnapshotStale, blockpiPlanExpired } =
    evalResult;
  const policy = config.providers[snapshot.provider];

  if (snapshot.breakerUntilMs != null) {
    return { ok: false, reason: "breaker_open" };
  }
  if (snapshot.provider === "publicnode") {
    return {
      ok: true,
      headroom: policy.maxLeaseUnits[priority],
      maxSingleLease: policy.maxLeaseUnits[priority],
    };
  }
  if (snapshot.provider === "blockpi" && blockpiPlanExpired && (snapshot.monthlyCap ?? 0) <= 0) {
    return { ok: false, reason: "plan_expired" };
  }
  if (snapshot.provider === "blockpi" && blockpiSnapshotStale) {
    // P0-1 fail-closed: deny ALL priorities (including P0) when rpc-blockpi.json is missing or stale.
    return { ok: false, reason: "blockpi_snapshot_stale" };
  }

  const available = snapshot.availableUnits ?? 0;
  if (available <= 0) {
    if (
      snapshot.provider === "blockpi" &&
      rawRemaining != null &&
      rawRemaining > 0 &&
      rawRemaining <= snapshot.reservedUnits
    ) {
      return { ok: false, reason: "btw_shadow_reserved" };
    }
    return { ok: false, reason: "quota_exhausted" };
  }

  const cap = allocatableCap ?? snapshot.monthlyCap ?? 0;
  let floor = 0;
  if (priority === "P1" && cap > 0) {
    floor = Math.ceil((cap * policy.p1MinRemainingPct) / 100);
  } else if (priority === "P2" && cap > 0) {
    floor = Math.ceil((cap * policy.p2MinRemainingPct) / 100);
  }

  let headroom = available - floor;
  if (headroom <= 0) {
    return {
      ok: false,
      reason: priority === "P2" ? "watermark_p2_protected" : "watermark_p1_protected",
    };
  }
  const dailyAvailable = snapshot.dailyAvailableUnits ?? null;
  if (dailyAvailable != null) {
    if (dailyAvailable <= 0) return { ok: false, reason: "daily_cap_reached" };
    headroom = Math.min(headroom, dailyAvailable);
  }

  // Dynamically tighten max grant size if plan cap shrunk below configured cap.
  let maxSingleLease = policy.maxLeaseUnits[priority];
  if (snapshot.planShrunk && cap > 0) {
    const shrunkCeiling = Math.max(100, Math.floor(cap * 0.1));
    maxSingleLease = Math.min(maxSingleLease, shrunkCeiling);
  }

  return { ok: true, headroom, maxSingleLease };
}

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function buildSnapshotFromDb(
  db: DatabaseSync,
  root: string,
  nowMs: number,
  env: EnvLike,
  allowWrite: boolean,
): RpcLeasePoolSnapshot {
  const config = loadRpcPoolConfig(env);
  const pi = readBlockpiSnapshotForBroker(root, nowMs);
  const btw = computeBtwReserve(db, pi, config, nowMs, allowWrite);

  const providers = {} as Record<RpcPoolProvider, ProviderPoolSnapshot>;
  let blockpiEval!: ProviderEvaluation;
  for (const p of RPC_POOL_PROVIDERS) {
    const ev = evaluateProvider({
      db,
      provider: p,
      config,
      pi,
      btwReserveRu: btw.reserveRu,
      nowMs,
      env,
      allowWrite,
    });
    providers[p] = ev.snapshot;
    if (p === "blockpi") blockpiEval = ev;
  }

  const activeRows = db
    .prepare(
      `SELECT lease_id, client_id, provider, chain, priority, unit, granted_units, used_units, issued_ms, expires_ms
       FROM rpc_leases
       WHERE status = 'active' AND expires_ms > ?
       ORDER BY issued_ms DESC LIMIT 20`,
    )
    .all(nowMs) as Record<string, unknown>[];

  const activeLeases: LeaseRecord[] = activeRows.flatMap((r) => {
    const provider = String(r.provider);
    const chain = String(r.chain);
    const priority = String(r.priority);
    if (!isRpcPoolProvider(provider) || !isRpcPoolChain(chain) || !isRpcPriority(priority)) {
      return [];
    }
    return [
      {
        leaseId: String(r.lease_id),
        clientId: String(r.client_id),
        provider,
        chain,
        priority,
        unit: config.providers[provider].unit,
        grantedUnits: Number(r.granted_units),
        usedUnits: Number(r.used_units),
        issuedAtMs: Number(r.issued_ms),
        expiresAtMs: Number(r.expires_ms),
        maxGetLogsRange: config.providers[provider].maxGetLogsRange,
      },
    ];
  });

  const activeCountRow = db
    .prepare("SELECT COUNT(*) AS n FROM rpc_leases WHERE status = 'active' AND expires_ms > ?")
    .get(nowMs) as { n: number };

  const metaUpdated = db
    .prepare("SELECT v FROM rpc_broker_meta WHERE k = 'updated_ms'")
    .get() as { v: string } | undefined;
  const updatedAtMs = Number(metaUpdated?.v) || nowMs;

  const day = utcDay(nowMs);
  return {
    enabled: Boolean(readRpcLeaseSecret(env)),
    updatedAtMs,
    day,
    month: day.slice(0, 7),
    activeLeaseCount: Number(activeCountRow?.n ?? 0),
    activeLeases,
    btwReserve: {
      dailyRu: btw.dailyRu,
      multiplier: config.btwReserve.multiplier,
      reserveRu: btw.reserveRu,
      source: btw.source,
      snapshotAtMs: pi?.at ?? null,
      snapshotStale: pi ? pi.snapshotStale : true,
      sampleExpired: pi ? pi.sampleExpired : true,
      planExpired: pi?.planExpired ?? false,
      planShrunk: blockpiEval.snapshot.planShrunk,
      effectiveCap: blockpiEval.snapshot.monthlyCap,
      configuredCap: blockpiEval.snapshot.configuredCap,
    },
    providers,
  };
}

function validClientId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return /^[A-Za-z0-9._:@-]{1,80}$/.test(clean) ? clean : null;
}

function validLeaseId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return /^ls_[a-f0-9]{12,32}$/.test(clean) ? clean : null;
}

function validRequestId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return /^[A-Za-z0-9._:-]{8,80}$/.test(clean) ? clean : null;
}

function parseUnitsByProvider(
  value: unknown,
): Partial<Record<RpcPoolProvider, number>> | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const out: Partial<Record<RpcPoolProvider, number>> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!isRpcPoolProvider(k)) continue;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0 || n > 50_000_000) return null;
    out[k] = n;
  }
  return out;
}

/**
 * Execute one validated lease broker command inside a single SQLite BEGIN IMMEDIATE transaction.
 * Guarantees concurrent cross-machine requests never over-allocate caps or breach btw-shadow reserve.
 */
export function handleLeaseCommand(input: {
  db: DatabaseSync;
  body: string;
  nowMs?: number;
  root?: string;
  env?: EnvLike;
}): LeaseResponse {
  const { db, body } = input;
  const nowMs = input.nowMs ?? Date.now();
  const root = input.root ?? getRuntimeStorageRoot();
  const env = input.env ?? process.env;

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(body) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: 400, body: { ok: false, error: "invalid request object" } };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { status: 400, body: { ok: false, error: "invalid json" } };
  }

  const action = parsed.action;
  const config = loadRpcPoolConfig(env);

  if (action === "status") {
    const snapshot = tx(db, () => {
      reclaimExpiredLeases(db, nowMs);
      return buildSnapshotFromDb(db, root, nowMs, env, true);
    });
    return { status: 200, body: { ok: true, snapshot } };
  }

  if (action === "acquire") {
    const clientId = validClientId(parsed.clientId);
    if (!clientId) return { status: 400, body: { ok: false, error: "invalid clientId" } };
    if (!isRpcPoolChain(parsed.chain)) {
      return { status: 400, body: { ok: false, error: "invalid chain" } };
    }
    if (!isRpcPriority(parsed.priority)) {
      return { status: 400, body: { ok: false, error: "invalid priority" } };
    }
    const requestedUnits = Number(parsed.requestedUnits);
    if (!Number.isSafeInteger(requestedUnits) || requestedUnits <= 0 || requestedUnits > 50_000_000) {
      return { status: 400, body: { ok: false, error: "invalid requestedUnits" } };
    }
    if (parsed.requestId !== undefined && !validRequestId(parsed.requestId)) {
      return { status: 400, body: { ok: false, error: "invalid requestId" } };
    }
    const requestId = validRequestId(parsed.requestId);
    const requestedUnitsByProvider = parseUnitsByProvider(parsed.requestedUnitsByProvider);
    if (requestedUnitsByProvider === null) {
      return { status: 400, body: { ok: false, error: "invalid requestedUnitsByProvider" } };
    }
    const minUnitsByProvider = parseUnitsByProvider(parsed.minUnitsByProvider);
    if (minUnitsByProvider === null) {
      return { status: 400, body: { ok: false, error: "invalid minUnitsByProvider" } };
    }
    const fallbackMinUnits =
      parsed.minUnits !== undefined && Number.isSafeInteger(Number(parsed.minUnits)) && Number(parsed.minUnits) > 0
        ? Number(parsed.minUnits)
        : 1;
    let candidates: RpcPoolProvider[] = [];
    if (Array.isArray(parsed.providers) && parsed.providers.length > 0) {
      candidates = parsed.providers.filter(isRpcPoolProvider);
    } else if (isRpcPoolProvider(parsed.provider)) {
      candidates = [parsed.provider];
    }
    if (!candidates.length) {
      return { status: 400, body: { ok: false, error: "invalid provider" } };
    }
    const requestedTtlMs =
      parsed.ttlMs !== undefined && Number.isSafeInteger(Number(parsed.ttlMs))
        ? Number(parsed.ttlMs)
        : undefined;

    const chain = parsed.chain;
    const priority = parsed.priority;

    return tx(db, (): LeaseResponse => {
      reclaimExpiredLeases(db, nowMs);

      // P2-2: Replay / retry deduplication within the ±5 min HMAC window via requestId nonce.
      if (requestId) {
        const existing = db
          .prepare("SELECT client_id, response_json FROM rpc_lease_nonces WHERE request_id = ?")
          .get(requestId) as { client_id: string; response_json: string } | undefined;
        if (existing) {
          if (existing.client_id !== clientId) {
            return { status: 400, body: { ok: false, error: "requestId client mismatch" } };
          }
          // A retried acquire whose first answer was lost gets the same lease, with its TTL counted from now.
          const stored = JSON.parse(existing.response_json) as Record<string, unknown>;
          const storedLease = stored.lease as LeaseRecord | undefined;
          let ttlMs = stored.ttlMs;
          if (storedLease && typeof storedLease.leaseId === "string") {
            const live = db
              .prepare("SELECT status, expires_ms FROM rpc_leases WHERE lease_id = ?")
              .get(storedLease.leaseId) as { status: string; expires_ms: number } | undefined;
            ttlMs = live && live.status === "active" ? Math.max(0, Number(live.expires_ms) - nowMs) : 0;
          }
          return {
            status: 200,
            body: { ...stored, ...(storedLease ? { ttlMs } : {}), serverNowMs: nowMs, replayed: true },
          };
        }
      }

      const pi = readBlockpiSnapshotForBroker(root, nowMs);
      const btw = computeBtwReserve(db, pi, config, nowMs, true);
      const rejections: Record<string, LeaseDenialReason> = {};

      for (const provider of candidates) {
        const evalResult = evaluateProvider({
          db,
          provider,
          config,
          pi,
          btwReserveRu: btw.reserveRu,
          nowMs,
          env,
          allowWrite: true,
        });
        const verdict = checkAdmission(evalResult, priority, config);
        if (!verdict.ok) {
          rejections[provider] = verdict.reason;
          continue;
        }
        const policy = config.providers[provider];
        const providerRequested = requestedUnitsByProvider[provider] ?? requestedUnits;
        const providerMin = minUnitsByProvider[provider] ?? fallbackMinUnits;
        const grantedUnits = Math.min(providerRequested, verdict.maxSingleLease, verdict.headroom);
        if (grantedUnits < providerMin || grantedUnits <= 0) {
          rejections[provider] = "quota_exhausted";
          continue;
        }
        let ttlMs = Math.max(
          10_000,
          Math.min(policy.maxLeaseTtlMs, requestedTtlMs ?? policy.defaultLeaseTtlMs),
        );
        // PM #95 R1: a BlockPI lease never outlives the plan, the sample or the snapshot it was granted on.
        const deadline = provider === "blockpi" ? blockpiLeaseDeadline(pi) : null;
        if (deadline != null) ttlMs = Math.min(ttlMs, deadline - nowMs);
        if (ttlMs <= 0) {
          rejections[provider] = "blockpi_snapshot_stale";
          continue;
        }
        if (policy.dailyCap != null) {
          const dayLeft = utcDayEndMs(nowMs) - nowMs;
          if (dayLeft < DAY_LEASE_MIN_TTL_MS) {
            rejections[provider] = "day_rollover";
            continue;
          }
          ttlMs = Math.min(ttlMs, dayLeft);
        }
        const expiresAtMs = nowMs + ttlMs;
        const leaseId = `ls_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const prepaidUnits = policy.dailyCap != null ? grantedUnits : 0;

        db.prepare(
          `INSERT INTO rpc_leases
            (lease_id, client_id, provider, chain, priority, unit, granted_units, used_units, calls, failures, limited, status, issued_ms, expires_ms, updated_ms, prepaid_units)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 'active', ?, ?, ?, ?)`,
        ).run(
          leaseId,
          clientId,
          provider,
          chain,
          priority,
          policy.unit,
          grantedUnits,
          nowMs,
          expiresAtMs,
          nowMs,
          prepaidUnits,
        );
        chargeUsage(db, utcDay(nowMs), provider, chain, priority, prepaidUnits, nowMs);
        db.prepare(
          "INSERT OR REPLACE INTO rpc_broker_meta (k, v) VALUES ('updated_ms', ?)",
        ).run(String(nowMs));

        const lease: LeaseRecord = {
          leaseId,
          clientId,
          provider,
          chain,
          priority,
          unit: policy.unit,
          grantedUnits,
          usedUnits: 0,
          issuedAtMs: nowMs,
          expiresAtMs,
          maxGetLogsRange: policy.maxGetLogsRange,
        };
        const responseBody = {
          ok: true,
          granted: true,
          serverNowMs: nowMs,
          ttlMs,
          lease,
          rejections,
        };
        if (requestId) {
          db.prepare(
            "INSERT INTO rpc_lease_nonces (request_id, client_id, response_json, created_ms) VALUES (?, ?, ?, ?)",
          ).run(requestId, clientId, JSON.stringify(responseBody), nowMs);
        }
        return { status: 200, body: responseBody };
      }

      db.prepare("INSERT OR REPLACE INTO rpc_broker_meta (k, v) VALUES ('updated_ms', ?)").run(
        String(nowMs),
      );
      const firstReason = rejections[candidates[0]] ?? "no_eligible_provider";
      const denyBody = {
        ok: true,
        granted: false,
        serverNowMs: nowMs,
        reason: firstReason,
        rejections,
      };
      if (requestId) {
        db.prepare(
          "INSERT INTO rpc_lease_nonces (request_id, client_id, response_json, created_ms) VALUES (?, ?, ?, ?)",
        ).run(requestId, clientId, JSON.stringify(denyBody), nowMs);
      }
      return { status: 200, body: denyBody };
    });
  }

  if (action === "report" || action === "release" || action === "renew") {
    const leaseId = validLeaseId(parsed.leaseId);
    const clientId = validClientId(parsed.clientId);
    if (!leaseId || !clientId) {
      return { status: 400, body: { ok: false, error: "invalid leaseId or clientId" } };
    }
    const usedUnits = Number(parsed.usedUnits);
    if (!Number.isSafeInteger(usedUnits) || usedUnits < 0 || usedUnits > 1e9) {
      return { status: 400, body: { ok: false, error: "invalid usedUnits" } };
    }
    const calls = parsed.calls === undefined ? undefined : Number(parsed.calls);
    const failures = parsed.failures === undefined ? undefined : Number(parsed.failures);
    const limited = parsed.limited === undefined ? undefined : Number(parsed.limited);
    for (const v of [calls, failures, limited]) {
      if (v !== undefined && (!Number.isSafeInteger(v) || v < 0 || v > 1e8)) {
        return { status: 400, body: { ok: false, error: "invalid telemetry counts" } };
      }
    }
    const rateLimited = parsed.rateLimited === true;
    const errorReason =
      typeof parsed.errorReason === "string" ? redactRpcError(parsed.errorReason).slice(0, 160) : null;
    // PM #95 R1: units the client reserved for calls that may still reach the provider; a release keeps them charged.
    // Absent (older client): nothing on a prepaid lease is refunded.
    const inFlightUnits =
      parsed.inFlightUnits !== undefined && Number.isSafeInteger(Number(parsed.inFlightUnits)) && Number(parsed.inFlightUnits) >= 0
        ? Number(parsed.inFlightUnits)
        : null;
    const additionalUnits =
      parsed.additionalUnits !== undefined && Number.isSafeInteger(Number(parsed.additionalUnits))
        ? Math.max(0, Number(parsed.additionalUnits))
        : 0;
    const requestedTtlMs =
      parsed.ttlMs !== undefined && Number.isSafeInteger(Number(parsed.ttlMs))
        ? Number(parsed.ttlMs)
        : undefined;

    return tx(db, (): LeaseResponse => {
      reclaimExpiredLeases(db, nowMs);
      const row = db
        .prepare("SELECT * FROM rpc_leases WHERE lease_id = ?")
        .get(leaseId) as Record<string, unknown> | undefined;
      if (!row || String(row.client_id) !== clientId) {
        return { status: 404, body: { ok: false, error: "lease not found" } };
      }
      const provider = String(row.provider) as RpcPoolProvider;
      const chain = String(row.chain) as RpcPoolChain;
      const priority = String(row.priority) as RpcPriority;
      const prevUsed = Number(row.used_units);
      const prevCalls = Number(row.calls);
      const prevFailures = Number(row.failures);
      const prevLimited = Number(row.limited);
      const prevGranted = Number(row.granted_units);
      const prevPrepaid = Number(row.prepaid_units ?? 0);
      const currentStatus = String(row.status);

      const nextUsed = Math.max(prevUsed, usedUnits);
      const nextCalls = Math.max(prevCalls, calls ?? prevCalls);
      const nextFailures = Math.max(prevFailures, failures ?? prevFailures);
      const nextLimited = Math.max(prevLimited, limited ?? prevLimited);

      // Units already charged up front (prepaid) are not charged again when reported.
      const deltaUsed = Math.max(0, nextUsed - Math.max(prevUsed, prevPrepaid));
      const deltaCalls = nextCalls - prevCalls;
      const deltaFailures = nextFailures - prevFailures;
      const deltaLimited = nextLimited - prevLimited;

      if (deltaUsed > 0 || deltaCalls > 0 || deltaFailures > 0 || deltaLimited > 0) {
        db.prepare(
          `INSERT INTO rpc_pool_usage (day, provider, chain, priority, used_units, calls, failures, limited)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, provider, chain, priority) DO UPDATE SET
             used_units = used_units + excluded.used_units,
             calls = calls + excluded.calls,
             failures = failures + excluded.failures,
             limited = limited + excluded.limited`,
        ).run(utcDay(nowMs), provider, chain, priority, deltaUsed, deltaCalls, deltaFailures, deltaLimited);
        if (deltaUsed > 0) {
          db.prepare(
            "INSERT INTO rpc_pool_usage_deltas (ts_ms, provider, used_units) VALUES (?, ?, ?)",
          ).run(nowMs, provider, deltaUsed);
        }
      }

      // Shared circuit-breaker update
      const prevState = db
        .prepare("SELECT breaker_until_ms, failure_streak FROM rpc_provider_state WHERE provider = ?")
        .get(provider) as { breaker_until_ms: number; failure_streak: number } | undefined;
      let streak = Number(prevState?.failure_streak ?? 0);
      let breakerUntil = Number(prevState?.breaker_until_ms ?? 0);
      let breakerReason: string | null = null;
      if (rateLimited || deltaLimited > 0) {
        streak += Math.max(1, deltaLimited);
        const rateCooldownMs = config.providers[provider]?.rateLimitCooldownMs ?? config.breakerCooldownMs;
        breakerUntil = Math.max(breakerUntil, nowMs + rateCooldownMs);
        breakerReason = errorReason || "HTTP 429 / rate limit";
      } else if (deltaFailures > 0) {
        streak += deltaFailures;
        if (streak >= config.breakerFailureThreshold) {
          breakerUntil = Math.max(breakerUntil, nowMs + config.breakerCooldownMs);
          breakerReason = errorReason || `${streak} consecutive failures`;
          streak = 0;
        }
      } else if (deltaCalls > 0) {
        streak = 0;
      }
      if (rateLimited || deltaLimited > 0 || deltaFailures > 0 || deltaCalls > 0) {
        db.prepare(
          `INSERT INTO rpc_provider_state (provider, breaker_until_ms, breaker_reason, failure_streak, updated_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (provider) DO UPDATE SET
             breaker_until_ms = CASE WHEN excluded.breaker_until_ms > rpc_provider_state.breaker_until_ms
               THEN excluded.breaker_until_ms ELSE rpc_provider_state.breaker_until_ms END,
             breaker_reason = COALESCE(excluded.breaker_reason, rpc_provider_state.breaker_reason),
             failure_streak = excluded.failure_streak,
             updated_ms = excluded.updated_ms`,
        ).run(provider, breakerUntil, breakerReason, streak, nowMs);
      }

      // P2-2: Persist reconciled usage onto rpc_leases BEFORE evaluating renew admission so deltaUsed is never
      // double-counted (once in rpc_pool_usage and once in granted_units - prevUsed).
      db.prepare(
        `UPDATE rpc_leases
         SET used_units = ?, calls = ?, failures = ?, limited = ?, updated_ms = ?
         WHERE lease_id = ?`,
      ).run(nextUsed, nextCalls, nextFailures, nextLimited, nowMs, leaseId);

      let nextStatus = currentStatus;
      let nextGranted = prevGranted;
      let nextPrepaid = Math.max(prevPrepaid, prevPrepaid > 0 ? nextUsed : 0);
      let nextExpires = Number(row.expires_ms);
      let renewed = false;
      let renewReason: LeaseDenialReason | null = null;

      if (action === "release") {
        nextStatus = "released";
        if (currentStatus === "active" && inFlightUnits != null && inFlightUnits > 0) {
          // PM #95 R2: calls still in flight. The lease stays active, shrunk to what is used plus in flight, so those
          // units stay counted as out on a lease for every provider (BlockPI included) until the client reports them
          // and sends the final release (or the lease expires). Nothing beyond them is held any longer.
          nextStatus = "active";
          nextGranted = Math.min(prevGranted, nextUsed + inFlightUnits);
        }
        if (currentStatus === "active" && prevPrepaid > 0 && inFlightUnits != null) {
          // Refund only what the client confirms was neither used nor still in flight, to the day it was charged.
          const settled = Math.min(nextPrepaid, nextUsed + inFlightUnits);
          const refund = nextPrepaid - settled;
          if (refund > 0) {
            chargeUsage(db, utcDay(Number(row.issued_ms)), provider, chain, priority, -refund, nowMs);
            nextPrepaid = settled;
          }
        }
      } else if (action === "renew" && currentStatus === "active") {
        // P2-2: Always enforce admission checks (breaker, BlockPI expiry/stale, priority watermarks) on renew!
        const pi = readBlockpiSnapshotForBroker(root, nowMs);
        const btw = computeBtwReserve(db, pi, config, nowMs, true);
        const evalResult = evaluateProvider({
          db,
          provider,
          config,
          pi,
          btwReserveRu: btw.reserveRu,
          nowMs,
          env,
          allowWrite: true,
        });
        const verdict = checkAdmission(evalResult, priority, config);
        if (!verdict.ok) {
          renewed = false;
          renewReason = verdict.reason;
        } else if (additionalUnits > 0) {
          const added = Math.min(additionalUnits, verdict.maxSingleLease, verdict.headroom);
          if (added > 0) {
            const policy = config.providers[provider];
            const ttlMs = Math.max(
              10_000,
              Math.min(policy.maxLeaseTtlMs, requestedTtlMs ?? policy.defaultLeaseTtlMs),
            );
            nextGranted += added;
            nextExpires = Math.max(nextExpires, nowMs + ttlMs);
            if (policy.dailyCap != null) {
              nextPrepaid += added;
              chargeUsage(db, utcDay(nowMs), provider, chain, priority, added, nowMs);
            }
            renewed = true;
          } else {
            renewed = false;
            renewReason = "quota_exhausted";
          }
        } else {
          const policy = config.providers[provider];
          const ttlMs = Math.max(
            10_000,
            Math.min(policy.maxLeaseTtlMs, requestedTtlMs ?? policy.defaultLeaseTtlMs),
          );
          nextExpires = Math.max(nextExpires, nowMs + ttlMs);
          renewed = true;
        }
        const deadline = provider === "blockpi" ? blockpiLeaseDeadline(pi) : null;
        if (deadline != null) nextExpires = Math.min(nextExpires, Math.max(nowMs, deadline));
        // PM #95 R2: a renewal never carries a daily-capped lease past the end of the UTC day it was granted on.
        if (config.providers[provider].dailyCap != null) {
          nextExpires = Math.min(nextExpires, Math.max(nowMs, utcDayEndMs(Number(row.issued_ms))));
        }
      }

      db.prepare(
        `UPDATE rpc_leases
         SET granted_units = ?, status = ?, expires_ms = ?, updated_ms = ?, prepaid_units = ?
         WHERE lease_id = ?`,
      ).run(nextGranted, nextStatus, nextExpires, nowMs, nextPrepaid, leaseId);
      db.prepare("INSERT OR REPLACE INTO rpc_broker_meta (k, v) VALUES ('updated_ms', ?)").run(
        String(nowMs),
      );

      return {
        status: 200,
        body: {
          ok: true,
          serverNowMs: nowMs,
          leaseId,
          status: nextStatus,
          grantedUnits: nextGranted,
          usedUnits: nextUsed,
          releasedUnits: action === "release" ? Math.max(0, prevGranted - (nextStatus === "active" ? nextGranted : nextUsed)) : 0,
          expiresAtMs: nextExpires,
          ttlMs: Math.max(0, nextExpires - nowMs),
          renewed,
          ...(renewReason ? { reason: renewReason } : {}),
          breakerUntilMs: breakerUntil > nowMs ? breakerUntil : null,
        },
      };
    });
  }

  return { status: 400, body: { ok: false, error: "unsupported action" } };
}

/**
 * Read-only snapshot for /settings/rpc (GET /api/rpc-usage). Never writes SQLite and never throws.
 * Returns null when the lease broker has not been initialized and is not enabled (zero regression).
 */
export function readRpcLeaseSnapshot(
  root: string = getRuntimeStorageRoot(),
  nowMs: number = Date.now(),
  env: EnvLike = process.env,
): RpcLeasePoolSnapshot | null {
  const path = rpcLeaseDbPath(root);
  const dbExists = existsSync(path);
  const enabled = Boolean(readRpcLeaseSecret(env)) || isRpcPoolEnabled(env);
  if (!dbExists && !enabled) return null;

  if (!dbExists) {
    // Enabled via env before first lease write: synthesize clean initial snapshot in memory.
    const mem = openRpcLeaseDb(":memory:");
    try {
      return buildSnapshotFromDb(mem, root, nowMs, env, false);
    } finally {
      mem.close();
    }
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout=100");
    return buildSnapshotFromDb(db, root, nowMs, env, false);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}
