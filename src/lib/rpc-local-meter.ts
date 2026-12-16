// Local usage meter for the site-side RPC readers (重点币 watch-coin, 山寨尽调 altcoin-probe) that run in the Hong Kong
// market-opportunity worker. Counts are kept in memory and written to rpc-local-usage.sqlite in one small transaction
// about once a minute and once on exit. Metering is best effort: it never throws into an RPC call, never awaits, and a
// failed write only drops a line in the log. Nothing here stores or logs a URL, a path, a query string or a key: a
// request is reduced to a provider bucket from its host, the chain and the JSON-RPC method names.
//
// est_units are ESTIMATES in each provider's own unit, not billing data:
// - ankr: 200 credits per JSON-RPC call (Ankr's flat Premium/PAYG rate for EVM methods; a batch is counted per item).
// - alchemy: compute units per method (same table as the phase-2 scanner).
// - blockpi, publicnode, drpc, custom: one unit per JSON-RPC call.
// Attempts that fail are still counted, since the provider may still bill them.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeDataPath } from "./runtime-storage.ts";

type EnvLike = Record<string, string | undefined>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFetch = (input: any, init?: RequestInit) => Promise<Response>;

export const RPC_LOCAL_PROVIDERS = ["ankr", "blockpi", "alchemy", "publicnode", "drpc", "custom"] as const;
export type RpcLocalProvider = (typeof RPC_LOCAL_PROVIDERS)[number];
export type RpcLocalConsumer = "watch-coin" | "altcoin-probe";
export type RpcLocalTag = { consumer: RpcLocalConsumer; chain: string };

/** Unit of est_units per provider (see the header: all of them are estimates). */
export const RPC_LOCAL_UNITS: Record<RpcLocalProvider, "credits" | "CU" | "calls"> = {
  ankr: "credits", alchemy: "CU", blockpi: "calls", publicnode: "calls", drpc: "calls", custom: "calls",
};
export const ANKR_CREDITS_PER_CALL = 200;
const ALCHEMY_CU: Record<string, number> = {
  eth_blockNumber: 10, eth_getLogs: 60, eth_call: 26, eth_getBlockByNumber: 20, eth_getBalance: 20,
  eth_getCode: 20, eth_getTransactionCount: 20, eth_chainId: 0,
};
const ALCHEMY_DEFAULT_CU = 26;

export const RPC_LOCAL_RULES = {
  flushIntervalMs: 60_000,
  /** The writer runs on the worker's event loop: wait for a lock at most this long, then retry next minute. */
  writeBusyMs: 50,
  readBusyMs: 100,
  /** Same window as rpc_usage in docs/rpc-usage.md. */
  retentionDays: 400,
  /** Unwritten buckets kept across failed writes; beyond this the oldest counts are dropped. */
  maxPendingKeys: 2_000,
  /** One log line per this window at most. */
  logEveryMs: 10 * 60_000,
} as const;

const HOSTS: [RpcLocalProvider, RegExp][] = [
  ["ankr", /(^|\.)ankr\.com$/],
  ["blockpi", /(^|\.)blockpi\.(network|io)$/],
  ["alchemy", /(^|\.)alchemy\.com$/],
  ["publicnode", /(^|\.)publicnode\.com$/],
  ["drpc", /(^|\.)drpc\.org$/],
];

/** Provider bucket from the request host only; anything unknown or unparsable is "custom". */
export function classifyRpcProvider(input: unknown): RpcLocalProvider {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href
      : typeof (input as { url?: unknown })?.url === "string" ? (input as { url: string }).url : "";
    const host = new URL(raw).hostname.toLowerCase();
    for (const [provider, pattern] of HOSTS) if (pattern.test(host)) return provider;
  } catch { /* fall through */ }
  return "custom";
}

const METHOD = /"method"\s*:\s*"([A-Za-z0-9_]{1,64})"/g;
/** JSON-RPC method names in a request body (one per batch item); never the params. */
export function rpcMethods(body: unknown): string[] {
  if (typeof body !== "string") return [];
  const methods: string[] = [];
  for (const match of body.matchAll(METHOD)) {
    methods.push(match[1]);
    if (methods.length >= 500) break;
  }
  return methods;
}

export function estimateRpcUnits(provider: RpcLocalProvider, methods: readonly string[]): number {
  const items = Math.max(1, methods.length);
  if (provider === "ankr") return items * ANKR_CREDITS_PER_CALL;
  if (provider === "alchemy") return methods.length ? methods.reduce((sum, m) => sum + (ALCHEMY_CU[m] ?? ALCHEMY_DEFAULT_CU), 0) : ALCHEMY_DEFAULT_CU;
  return items;
}

const RATE_LIMIT_TEXT = /rate[\s_-]?limit|too many requests/i;
type RpcError = { code?: unknown; message?: unknown } | null | undefined;
const rateLimited = (error: RpcError) => !!error && (error.code === 429 || (typeof error.message === "string" && RATE_LIMIT_TEXT.test(error.message)));
/** Outcome of a parsed JSON-RPC body: a batch fails if any item carries an error or lacks a result. */
export function rpcBodyOutcome(value: unknown): "ok" | "failure" | "limited" {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) return "failure";
  let failed = false;
  for (const item of items) {
    if (!item || typeof item !== "object") { failed = true; continue; }
    const error = (item as { error?: RpcError }).error;
    if (rateLimited(error)) return "limited";
    if (error || !("result" in item)) failed = true;
  }
  return failed ? "failure" : "ok";
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Counts = { calls: number; estUnits: number; failures: number; limited: number };
type Bucket = Counts & { day: string; provider: RpcLocalProvider; chain: string; consumer: string };
type Attempt = { provider: RpcLocalProvider; chain: string; consumer: string };

export function rpcLocalUsageDbPath(env: EnvLike = process.env) {
  return getRuntimeDataPath(env, "market-alerts", "rpc-local-usage.sqlite");
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS rpc_local_usage (
    day TEXT NOT NULL, provider TEXT NOT NULL, chain TEXT NOT NULL, consumer TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0, est_units INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider, chain, consumer)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rpc_local_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`;

export type RpcLocalMeterOptions = {
  path?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Test seam: open the database (defaults to node:sqlite at `path`). */
  open?: (path: string) => DatabaseSync;
};

export class RpcLocalMeter {
  enabled = false;
  path: string;
  private now: () => number;
  private log: (line: string) => void;
  private open: (path: string) => DatabaseSync;
  private pending = new Map<string, Bucket>();
  private prunedDay = "";
  private loggedAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | null = null;
  private onExit: (() => void) | null = null;
  /** Diagnostics for tests and the exit path. */
  writes = 0;
  failedWrites = 0;

  constructor(options: RpcLocalMeterOptions = {}) {
    this.path = options.path ?? "";
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.error(line));
    this.open = options.open ?? (path => new DatabaseSync(path));
  }

  private bucket(day: string, a: Attempt) {
    const key = `${day}|${a.provider}|${a.chain}|${a.consumer}`;
    let bucket = this.pending.get(key);
    if (!bucket) {
      bucket = { day, provider: a.provider, chain: a.chain, consumer: a.consumer, calls: 0, estUnits: 0, failures: 0, limited: 0 };
      this.pending.set(key, bucket);
    }
    return bucket;
  }

  /** One HTTP attempt; returns a handle for its outcome, or null when off. Never throws. */
  begin(input: unknown, body: unknown, tag: RpcLocalTag): Attempt | null {
    if (!this.enabled) return null;
    try {
      const provider = classifyRpcProvider(input);
      const attempt = { provider, chain: tag.chain, consumer: tag.consumer };
      const bucket = this.bucket(utcDay(this.now()), attempt);
      bucket.calls += 1;
      bucket.estUnits += estimateRpcUnits(provider, rpcMethods(body));
      return attempt;
    } catch { return null; }
  }

  /** A failed attempt, counted on the day its answer arrived. */
  fail(attempt: Attempt | null, limited = false) {
    if (!attempt || !this.enabled) return;
    try {
      const bucket = this.bucket(utcDay(this.now()), attempt);
      bucket.failures += 1;
      if (limited) bucket.limited += 1;
    } catch { /* metering never fails a call */ }
  }

  pendingBuckets(): Bucket[] { return [...this.pending.values()].map(b => ({ ...b })); }

  private warn(reason: string) {
    const at = this.now();
    if (at - this.loggedAt < RPC_LOCAL_RULES.logEveryMs) return;
    this.loggedAt = at;
    try { this.log(JSON.stringify({ event: "rpc.local_meter.write_failed", reason })); } catch { /* ignore */ }
  }

  /** Write the pending counts in one transaction. Synchronous and short; failures keep the counts for next time. */
  flush(): boolean {
    if (!this.pending.size || !this.path) return true;
    const batch = this.pending;
    this.pending = new Map();
    let db: DatabaseSync | null = null;
    try {
      if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
      db = this.open(this.path);
      db.exec(`PRAGMA busy_timeout=${RPC_LOCAL_RULES.writeBusyMs}`);
      db.exec("PRAGMA journal_mode=WAL");
      db.exec(SCHEMA);
      db.exec("BEGIN IMMEDIATE");
      try {
        const upsert = db.prepare(`INSERT INTO rpc_local_usage (day, provider, chain, consumer, calls, est_units, failures, limited)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (day, provider, chain, consumer) DO UPDATE SET
          calls = calls + excluded.calls, est_units = est_units + excluded.est_units,
          failures = failures + excluded.failures, limited = limited + excluded.limited`);
        for (const b of batch.values()) upsert.run(b.day, b.provider, b.chain, b.consumer, b.calls, b.estUnits, b.failures, b.limited);
        const now = this.now(), today = utcDay(now);
        if (this.prunedDay !== today) {
          // Leading primary-key column: a range delete that touches only expired days.
          db.prepare("DELETE FROM rpc_local_usage WHERE day < ?").run(utcDay(now - RPC_LOCAL_RULES.retentionDays * 86_400_000));
        }
        db.prepare("INSERT INTO rpc_local_meta (k, v) VALUES ('flushed_ms', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(String(now));
        db.exec("COMMIT");
        this.prunedDay = today;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* not in a transaction */ }
        throw error;
      }
      this.writes += 1;
      return true;
    } catch (error) {
      this.failedWrites += 1;
      this.restore(batch);
      const code = (error as { code?: unknown })?.code;
      this.warn(typeof code === "string" ? code : error instanceof Error ? error.name : "error");
      return false;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  private restore(batch: Map<string, Bucket>) {
    for (const [key, b] of batch) {
      const current = this.pending.get(key);
      if (current) {
        current.calls += b.calls; current.estUnits += b.estUnits; current.failures += b.failures; current.limited += b.limited;
      } else this.pending.set(key, b);
    }
    // Map order is insertion order: the oldest buckets go first.
    for (const key of this.pending.keys()) {
      if (this.pending.size <= RPC_LOCAL_RULES.maxPendingKeys) break;
      this.pending.delete(key);
    }
  }

  /** Turn recording on with a timer that never keeps the process alive, plus one last write on exit. */
  start(path: string, intervalMs: number = RPC_LOCAL_RULES.flushIntervalMs) {
    this.path = path;
    this.enabled = true;
    if (!this.timer) {
      this.timer = setInterval(() => { this.flush(); }, intervalMs);
      this.timer.unref?.();
    }
    if (!this.onExit) {
      this.onExit = () => { try { this.flush(); } catch { /* exit must not change */ } };
      process.once("exit", this.onExit);
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.onExit) process.removeListener("exit", this.onExit);
    this.onExit = null;
    this.flush();
    this.enabled = false;
  }
}

/** The worker-wide meter. Off until startRpcLocalMeter(): tests and other importers never write a database. */
export const rpcLocalMeter = new RpcLocalMeter();

/** Called once by the market-opportunity worker. RPC_LOCAL_METER=off leaves metering off. */
export function startRpcLocalMeter(env: EnvLike = process.env) {
  if (/^(0|off|false|no)$/i.test(env.RPC_LOCAL_METER?.trim() ?? "")) return false;
  try {
    rpcLocalMeter.start(rpcLocalUsageDbPath(env));
    return true;
  } catch { return false; }
}

/**
 * Wrap the fetch an RPC client uses. Each call is one attempt: counted before it is sent; a thrown fetch, a non-2xx
 * status or an error in the JSON-RPC body counts as a failure, HTTP 429 or an explicit rate-limit error as limited.
 * The response is returned unchanged (same object); its json() is observed, not re-read, so no body is parsed twice.
 */
export function meterRpcFetch<F extends AnyFetch>(fetchImpl: F, tag: RpcLocalTag, meter: RpcLocalMeter = rpcLocalMeter): F {
  const metered = async (input: unknown, init?: RequestInit) => {
    if (!meter.enabled) return fetchImpl(input, init);
    const attempt = meter.begin(input, init?.body, tag);
    let response: Response;
    try {
      response = await fetchImpl(input, init);
    } catch (error) {
      meter.fail(attempt);
      throw error;
    }
    observe(response, attempt, meter);
    return response;
  };
  return metered as F;
}

function observe(response: Response, attempt: Attempt | null, meter: RpcLocalMeter) {
  if (!attempt) return;
  try {
    if (response.status === 429) { meter.fail(attempt, true); return; }
    if (!response.ok) { meter.fail(attempt); return; }
    const json = response.json;
    if (typeof json !== "function") return;
    response.json = () =>
      json.call(response).then(
        (value: unknown) => {
          try {
            const outcome = rpcBodyOutcome(value);
            if (outcome !== "ok") meter.fail(attempt, outcome === "limited");
          } catch { /* ignore */ }
          return value;
        },
        (error: unknown) => { meter.fail(attempt); throw error; },
      );
  } catch { /* a frozen or odd response: count the call only */ }
}

export type LocalRpcTotals = { calls: number; estUnits: number; failures: number; limited: number };
export type LocalRpcUsageRow = { provider: RpcLocalProvider; chain: string; unit: string; today: LocalRpcTotals; month: LocalRpcTotals };
export type LocalRpcUsage = {
  day: string; month: string;
  /** Last successful write by the worker (ms), or null before the first one. */
  flushedMs: number | null;
  /** Earliest day still on record. */
  since: string | null;
  rows: LocalRpcUsageRow[];
  /** Monthly caps from the environment only; null when not configured (never a guessed plan size). */
  caps: { ankrMonthly: number | null };
};

function positiveInt(value: string | undefined) {
  const n = Number(value?.trim());
  return value?.trim() && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Read-only summary for /settings/rpc: today's and this month's (UTC) totals per provider and chain, all consumers
 * added up. Opens the database read-only with a short busy timeout; a missing, locked or unreadable database is null.
 */
export function readLocalRpcUsage(root: string, now: number = Date.now(), env: EnvLike = process.env): LocalRpcUsage | null {
  const path = join(root, "market-alerts", "rpc-local-usage.sqlite");
  if (!existsSync(path)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${RPC_LOCAL_RULES.readBusyMs}`);
    const day = utcDay(now), month = day.slice(0, 7);
    db.exec("BEGIN");
    const sums = db.prepare(`SELECT provider, chain,
        SUM(CASE WHEN day = ? THEN calls ELSE 0 END) AS tc, SUM(CASE WHEN day = ? THEN est_units ELSE 0 END) AS tu,
        SUM(CASE WHEN day = ? THEN failures ELSE 0 END) AS tf, SUM(CASE WHEN day = ? THEN limited ELSE 0 END) AS tl,
        SUM(calls) AS mc, SUM(est_units) AS mu, SUM(failures) AS mf, SUM(limited) AS ml
      FROM rpc_local_usage WHERE day >= ? AND day <= ? GROUP BY provider, chain ORDER BY provider, chain`)
      .all(day, day, day, day, `${month}-01`, day);
    const since = db.prepare("SELECT MIN(day) AS d FROM rpc_local_usage").get()?.d;
    const flushed = db.prepare("SELECT v FROM rpc_local_meta WHERE k = 'flushed_ms'").get()?.v;
    db.exec("COMMIT");
    const n = (v: unknown) => Number(v) || 0;
    const rows = sums.flatMap(r => {
      const provider = String(r.provider) as RpcLocalProvider;
      if (!RPC_LOCAL_PROVIDERS.includes(provider)) return [];
      return [{
        provider, chain: String(r.chain), unit: RPC_LOCAL_UNITS[provider],
        today: { calls: n(r.tc), estUnits: n(r.tu), failures: n(r.tf), limited: n(r.tl) },
        month: { calls: n(r.mc), estUnits: n(r.mu), failures: n(r.mf), limited: n(r.ml) },
      }];
    });
    const flushedMs = Number(flushed);
    return {
      day, month, rows,
      flushedMs: Number.isSafeInteger(flushedMs) && flushedMs > 0 ? flushedMs : null,
      since: typeof since === "string" ? since : null,
      caps: { ankrMonthly: positiveInt(env.ANKR_MONTHLY_CAP) },
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
