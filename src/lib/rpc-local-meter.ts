// Local usage meter for the site-side RPC readers (重点币 watch-coin, 山寨尽调 altcoin-probe) that run in the Hong Kong
// market-opportunity worker. Counts are kept in memory and handed about once a minute to a worker thread that writes
// rpc-local-usage.sqlite in one small transaction, so no SQLite call (lock wait or disk stall) runs on the worker's
// event loop. A normal stop drains what is left within a time limit; process.exit drops it. Metering is best effort:
// it never throws into an RPC call, never awaits anything on the call path, and a failed write only logs one line. Nothing here stores or logs a URL, a path, a query string or a key: a
// request is reduced to a provider bucket from its host, the chain and the JSON-RPC method names.
//
// est_units are ESTIMATES in each provider's own unit, not billing data:
// - ankr: 200 credits per JSON-RPC call (Ankr's flat Premium/PAYG rate for EVM methods; a batch is counted per item).
// - alchemy: compute units per method (same table as the phase-2 scanner).
// - blockpi, publicnode, drpc, custom: one unit per JSON-RPC call.
// Attempts that fail are still counted, since the provider may still bill them.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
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
  /** Lock wait inside the writer thread (off the event loop); after it the counts wait for the next minute. */
  writeBusyMs: 1_000,
  /** Graceful stop: time allowed for the last write before the rest is dropped. */
  drainTimeoutMs: 2_000,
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

type RpcError = { code?: unknown; message?: unknown } | null | undefined;
/** A contract revert (EIP-1474 code 3) is the contract's own answer, whatever its reason string says. */
const REVERT_TEXT = /\b(execution )?revert(ed)?\b/i;
/** Whole words only: "separate limit" or "limit for log ranges" is a range cap, not a rate limit. */
const RATE_LIMIT_TEXT = /\b(rate[\s_-]?limit(ed|s)?|too many requests)\b/i;
export function isRateLimitError(error: RpcError): boolean {
  if (!error || typeof error !== "object") return false;
  if (error.code === 429) return true;
  const message = typeof error.message === "string" ? error.message : "";
  if (error.code === 3 || REVERT_TEXT.test(message)) return false;
  return RATE_LIMIT_TEXT.test(message);
}

/** How the calling client reads a body; the meter fails an attempt exactly when that client does. */
export type RpcRequestShape = { batch: boolean; requireResult: boolean };
/**
 * watch-coin's rpcClient fails a single answer only on a truthy `error` (or a null body); ChainReader.rpc also needs a
 * `result` key on an object. ChainReader's batch call fails unless the answer is an array (items are checked later, by
 * single calls). Moving on to the next node happens on exactly these failures.
 */
const REQUIRES_RESULT: Record<RpcLocalConsumer, boolean> = { "watch-coin": false, "altcoin-probe": true };

export function rpcBodyOutcome(value: unknown, shape: RpcRequestShape): "ok" | "failure" | "limited" {
  const error = value && typeof value === "object" && !Array.isArray(value) ? (value as { error?: RpcError }).error : undefined;
  if (shape.batch) {
    if (Array.isArray(value)) return "ok";
    return isRateLimitError(error) ? "limited" : "failure";
  }
  if (value === null || value === undefined) return "failure";
  if (error) return isRateLimitError(error) ? "limited" : "failure";
  if (!shape.requireResult) return "ok";
  return typeof value === "object" && !Array.isArray(value) && "result" in value ? "ok" : "failure";
}

/** A JSON-RPC batch is a top-level array. */
export const isBatchBody = (body: unknown) => typeof body === "string" && body.trimStart().startsWith("[");

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Counts = { calls: number; estUnits: number; failures: number; limited: number };
export type RpcLocalBucket = Counts & { day: string; provider: RpcLocalProvider; chain: string; consumer: string };
type Attempt = { provider: RpcLocalProvider; chain: string; consumer: string; shape: RpcRequestShape; settled: boolean };

export function rpcLocalUsageDbPath(env: EnvLike = process.env) {
  return getRuntimeDataPath(env, "market-alerts", "rpc-local-usage.sqlite");
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS rpc_local_usage (
    day TEXT NOT NULL, provider TEXT NOT NULL, chain TEXT NOT NULL, consumer TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0, est_units INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider, chain, consumer)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rpc_local_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`;

export type RpcLocalWriteResult = { ok: boolean; reason?: string };
/** Where pending counts go. The default runs SQLite on its own thread so the worker's event loop never waits. */
export type RpcLocalWriter = {
  write(buckets: RpcLocalBucket[], nowMs: number): Promise<RpcLocalWriteResult>;
  close(): Promise<void>;
};

// Plain CommonJS for an eval'd worker thread: no TypeScript, no bundler, no import from this module.
const WRITER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { path, busyMs, retentionDays, schema } = workerData;
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
let prunedDay = "";
parentPort.on("message", ({ id, buckets, now }) => {
  let db = null;
  let reply;
  try {
    mkdirSync(dirname(path), { recursive: true });
    db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout=" + busyMs);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(schema);
    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare("INSERT INTO rpc_local_usage (day, provider, chain, consumer, calls, est_units, failures, limited) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (day, provider, chain, consumer) DO UPDATE SET "
        + "calls = calls + excluded.calls, est_units = est_units + excluded.est_units, "
        + "failures = failures + excluded.failures, limited = limited + excluded.limited");
      for (const b of buckets) upsert.run(b.day, b.provider, b.chain, b.consumer, b.calls, b.estUnits, b.failures, b.limited);
      const today = utcDay(now);
      // Leading primary-key column: a range delete that touches only expired days, once a day.
      if (prunedDay !== today) db.prepare("DELETE FROM rpc_local_usage WHERE day < ?").run(utcDay(now - retentionDays * 86400000));
      db.prepare("INSERT INTO rpc_local_meta (k, v) VALUES ('flushed_ms', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(String(now));
      db.exec("COMMIT");
      prunedDay = today;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    reply = { id, ok: true };
  } catch (error) {
    const code = error && typeof error.code === "string" ? error.code : error && error.name ? String(error.name) : "error";
    reply = { id, ok: false, reason: code };
  }
  // Close (and checkpoint) before answering, so a reader right after the answer finds the database free.
  try { if (db) db.close(); } catch {}
  parentPort.postMessage(reply);
});`;

/** SQLite writes on a worker thread: never blocks the caller's loop, and only an in-flight write keeps the process up. */
export class ThreadWriter implements RpcLocalWriter {
  private path: string;
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, (result: RpcLocalWriteResult) => void>();
  constructor(path: string) { this.path = path; }

  private settleAll(reason: string) {
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const resolve of waiting) resolve({ ok: false, reason });
  }

  private spawn() {
    const worker = new Worker(WRITER_SOURCE, {
      eval: true,
      workerData: { path: this.path, busyMs: RPC_LOCAL_RULES.writeBusyMs, retentionDays: RPC_LOCAL_RULES.retentionDays, schema: SCHEMA },
      resourceLimits: { maxOldGenerationSizeMb: 32 },
    });
    worker.unref();
    worker.on("message", (m: { id: number } & RpcLocalWriteResult) => {
      const resolve = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      resolve?.({ ok: m.ok, reason: m.reason });
      if (!this.waiting.size) worker.unref();
    });
    worker.on("error", () => { if (this.worker === worker) this.worker = null; this.settleAll("writer_error"); });
    worker.on("exit", () => { if (this.worker === worker) this.worker = null; this.settleAll("writer_exit"); });
    return worker;
  }

  async write(buckets: RpcLocalBucket[], nowMs: number): Promise<RpcLocalWriteResult> {
    try {
      this.worker ??= this.spawn();
      const id = ++this.seq;
      const done = new Promise<RpcLocalWriteResult>(resolve => this.waiting.set(id, resolve));
      // Held only while a write is in flight (at most the 1 s lock wait plus the write); idle, it never delays exit.
      this.worker.ref();
      this.worker.postMessage({ id, buckets, now: nowMs });
      return await done;
    } catch {
      return { ok: false, reason: "writer_unavailable" };
    }
  }

  async close() {
    const worker = this.worker;
    this.worker = null;
    this.settleAll("writer_closed");
    if (worker) await worker.terminate().catch(() => undefined);
  }
}

export type RpcLocalMeterOptions = {
  now?: () => number;
  log?: (line: string) => void;
  /** Defaults to a ThreadWriter on the path given to start(). */
  writer?: RpcLocalWriter;
};


export class RpcLocalMeter {
  enabled = false;
  path = "";
  private now: () => number;
  private log: (line: string) => void;
  private writer: RpcLocalWriter | null;
  private pending = new Map<string, RpcLocalBucket>();
  private inflight: Promise<boolean> | null = null;
  private loggedAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Diagnostics for tests. */
  writes = 0;
  failedWrites = 0;

  constructor(options: RpcLocalMeterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.error(line));
    this.writer = options.writer ?? null;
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
      const shape = { batch: isBatchBody(body), requireResult: REQUIRES_RESULT[tag.consumer] ?? true };
      const attempt = { provider, chain: tag.chain, consumer: tag.consumer, shape, settled: false };
      const bucket = this.bucket(utcDay(this.now()), attempt);
      bucket.calls += 1;
      bucket.estUnits += estimateRpcUnits(provider, rpcMethods(body));
      return attempt;
    } catch { return null; }
  }

  /** A failed attempt, counted once, on the day its answer arrived. */
  fail(attempt: Attempt | null, limited = false) {
    if (!attempt || attempt.settled || !this.enabled) return;
    attempt.settled = true;
    try {
      const bucket = this.bucket(utcDay(this.now()), attempt);
      bucket.failures += 1;
      if (limited) bucket.limited += 1;
    } catch { /* metering never fails a call */ }
  }

  pendingBuckets(): RpcLocalBucket[] { return [...this.pending.values()].map(b => ({ ...b })); }

  private warn(reason: string) {
    const at = this.now();
    if (at - this.loggedAt < RPC_LOCAL_RULES.logEveryMs) return;
    this.loggedAt = at;
    try { this.log(JSON.stringify({ event: "rpc.local_meter.write_failed", reason })); } catch { /* ignore */ }
  }

  /**
   * Hand the pending counts to the writer. Returns at once; the promise settles when the write does. One write at a
   * time: while one is in flight, new counts wait for the next tick. A failed write puts its counts back.
   */
  flush(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    if (!this.pending.size) return Promise.resolve(true);
    if (!this.writer) {
      if (!this.path) return Promise.resolve(false);
      this.writer = new ThreadWriter(this.path);
    }
    const batch = this.pending;
    this.pending = new Map();
    const writer = this.writer;
    const done = (async () => {
      let result: RpcLocalWriteResult;
      try { result = await writer.write([...batch.values()], this.now()); } catch { result = { ok: false, reason: "writer_error" }; }
      if (result.ok) { this.writes += 1; return true; }
      this.failedWrites += 1;
      this.restore(batch);
      this.warn(result.reason ?? "error");
      return false;
    })();
    this.inflight = done.finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private restore(batch: Map<string, RpcLocalBucket>) {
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

  /** Turn recording on with a timer that never keeps the process alive. No exit hook: process.exit drops the rest. */
  start(path: string, intervalMs: number = RPC_LOCAL_RULES.flushIntervalMs) {
    if (path !== this.path && this.writer instanceof ThreadWriter) { void this.writer.close(); this.writer = null; }
    this.path = path;
    this.enabled = true;
    if (!this.timer) {
      this.timer = setInterval(() => { void this.flush(); }, intervalMs);
      this.timer.unref?.();
    }
  }

  /**
   * Graceful shutdown: stop counting, write what is left within `timeoutMs`, then stop the writer thread. Whatever is
   * not written by then is dropped. Resolves true only if everything was written.
   */
  async drain(timeoutMs: number = RPC_LOCAL_RULES.drainTimeoutMs): Promise<boolean> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.enabled = false;
    const work = (async () => {
      if (this.inflight) await this.inflight;
      return this.flush();
    })();
    // A referenced timer: it keeps the process up for the last write (the writer thread itself is unref'd) and caps it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
    let ok = false;
    try { ok = await Promise.race([work, limit]); } catch { ok = false; } finally { clearTimeout(timer); }
    this.pending.clear();
    const writer = this.writer;
    this.writer = null;
    try { await writer?.close(); } catch { /* ignore */ }
    return ok;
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

/** Called by the worker after its loops end (normal stop or SIGTERM). Bounded; never throws. */
export async function stopRpcLocalMeter(timeoutMs: number = RPC_LOCAL_RULES.drainTimeoutMs) {
  try { return await rpcLocalMeter.drain(timeoutMs); } catch { return false; }
}

/**
 * Wrap the fetch an RPC client uses. Each call is one attempt: counted before it is sent; a thrown fetch, a non-2xx
 * status or a body the calling client rejects counts as one failure, HTTP 429 or an explicit rate-limit error as limited.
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
            const outcome = rpcBodyOutcome(value, attempt.shape);
            if (outcome !== "ok") meter.fail(attempt, outcome === "limited");
            attempt.settled = true; // one outcome per attempt, however often the body is read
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
