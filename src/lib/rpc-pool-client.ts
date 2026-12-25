// Unified Shared RPC Pool Client (Plan A data plane: direct from worker to upstream providers).
// Coordinates budget with RpcLeaseClient, enforces provider capabilities (notably dRPC's 100-block eth_getLogs cap)
// with per-segment lease headroom checks, degrades gracefully when the broker is unreachable (never touching BlockPI
// during blind P0 fallback to protect btw-shadow's 2x reserve), and guarantees zero key leaks.
import type { EnvLike } from "./important-push-types.ts";
import { classifyRpcError, type RpcErrorKind } from "./onchain-scan-rpc.ts";
import { redactRpcError, rpcSecrets } from "./rpc-error.ts";
import { RpcLeaseClient, type LeaseFetchLike } from "./rpc-lease-client.ts";
import {
  DRPC_MAX_GETLOGS_RANGE,
  estimatePoolUnits,
  loadRpcPoolConfig,
  resolveProviderEndpoint,
  type LiveWindow,
  type RpcPoolChain,
  type RpcPoolConfig,
  type RpcPoolProvider,
  type RpcPriority,
} from "./rpc-pool-config.ts";
import type { LeaseRecord } from "./rpc-lease-broker.ts";

export class RpcPoolError extends Error {
  /** "lease": the lease lapsed while the call waited for its send slot (retry with a fresh lease, same provider). */
  readonly kind: RpcErrorKind | "budget" | "degraded" | "lease";
  readonly code: number | null;
  readonly rangeLimit: boolean;
  constructor(
    kind: RpcPoolError["kind"],
    message: string,
    code: number | null = null,
    rangeLimit = false,
  ) {
    super(message);
    this.name = "RpcPoolError";
    this.kind = kind;
    this.code = code;
    this.rangeLimit = rangeLimit;
  }
  get transient(): boolean {
    return (
      this.kind === "rate_limit" ||
      this.kind === "http" ||
      this.kind === "network" ||
      this.kind === "timeout" ||
      this.kind === "bad_response" ||
      this.kind === "rpc" ||
      this.kind === "lease"
    );
  }
}

export type GetLogsFilter = Record<string, unknown> & {
  fromBlock?: unknown;
  toBlock?: unknown;
};

const HEX_QTY = /^0x[0-9a-f]+$/i;
const hex = (n: number) => `0x${n.toString(16)}`;

// P2-1: Cross-instance bounded degraded budget window for P0 non-publicnode fallback while broker is unreachable,
// so periodic worker cycles cannot reset the local allowance on every 5-minute tick.
const P0_DEGRADED_WINDOW_MS = 15 * 60_000;
const p0DegradedWindows = new Map<string, { windowUntilMs: number; usedCalls: number }>();

export function resetP0DegradedBudgetForTests(): void {
  p0DegradedWindows.clear();
}

function consumeP0DegradedPaidAttempt(
  key: string,
  nowMs: number,
  maxCalls: number,
): boolean {
  let state = p0DegradedWindows.get(key);
  if (!state || state.windowUntilMs <= nowMs) {
    state = { windowUntilMs: nowMs + P0_DEGRADED_WINDOW_MS, usedCalls: 0 };
    p0DegradedWindows.set(key, state);
  }
  if (state.usedCalls >= maxCalls) return false;
  state.usedCalls += 1;
  return true;
}

// ── PM #95: pacing, chain head tracking and history detection (shared by every pool client in this process) ──

/** Next free send slot per provider: spaces upstream HTTP attempts (dRPC free plan answers bursts with code 15). */
const providerNextSlotMs = new Map<RpcPoolProvider, number>();
/**
 * Highest head seen per chain (from eth_blockNumber), used to tell live reads from historical ones. PM #95 R2: it is
 * never dropped for age. Heads only grow, so an old head is still a lower bound of the real one: a block judged older
 * than the live window against it stays historical however long a catch-up runs or whether a later head read fails.
 * An old head can only under-classify (treat a read as live), never send a live read to the archive route wrongly.
 */
const knownHeads = new Map<RpcPoolChain, { head: number; atMs: number }>();
/** Local rate-limit cooldown per provider: calls queued for a send slot check it before sending (PM #95 R1). */
const providerCooldownUntilMs = new Map<RpcPoolProvider, number>();

export function resetRpcPoolStateForTests(): void {
  providerNextSlotMs.clear();
  knownHeads.clear();
  routeLogState.clear();
  routeLogSink = defaultRouteLogSink;
  p0DegradedWindows.clear();
  providerCooldownUntilMs.clear();
}

function noteRateLimit(provider: RpcPoolProvider, cooldownMs: number, nowMs: number): void {
  providerCooldownUntilMs.set(provider, Math.max(providerCooldownUntilMs.get(provider) ?? 0, nowMs + cooldownMs));
}

type JsonRpcErrorLike = { code?: unknown; message?: unknown };

/** Classify one JSON-RPC error object the same way for single calls, batch items and HTTP error bodies. */
function classifyErrorObject(provider: RpcPoolProvider, error: JsonRpcErrorLike): { kind: RpcErrorKind; code: number | null; message: string } {
  const code = typeof error.code === "number" ? error.code : null;
  const message = typeof error.message === "string" ? error.message : "";
  return { kind: classifyPoolRpcError(provider, code, message), code, message };
}

/** Record a chain head observed elsewhere (e.g. a caller that read the head through another client). */
export function noteChainHead(chain: RpcPoolChain, head: number, nowMs: number = Date.now()): void {
  if (!Number.isSafeInteger(head) || head <= 0) return;
  const prev = knownHeads.get(chain);
  if (!prev || head >= prev.head) knownHeads.set(chain, { head, atMs: nowMs });
}

// ── PM #95 base-route: fixed-field, rate-limited routing record (no URL, key or upstream text) ──

/**
 * Why a read left the live route: `age` = the block is older than the chain's live window against the head (archive
 * route from the start); `history_answer` = a live node refused the block as history (archive route after the answer).
 * One line on the worker's stdout per client, chain and rule at most every 10 minutes, with the count left out since.
 * On 2026-12-24 such a line (age 648,000 > window 302,400 on Base) would have shown the fault at once.
 */
export type RpcRouteRule = "age" | "history_answer";

export type RpcRouteRecord = {
  event: "rpc.pool.route";
  at: string;
  rule: RpcRouteRule;
  chain: RpcPoolChain;
  client: string;
  method: string;
  block: number | null;
  head: number | null;
  /** head − block. */
  age: number | null;
  window: number | null;
  /** Lines of the same client, chain and rule not printed since the previous one. */
  suppressed: number;
};

const ROUTE_LOG_INTERVAL_MS = 10 * 60_000;
const routeLogState = new Map<string, { lastMs: number; suppressed: number }>();
const defaultRouteLogSink = (record: RpcRouteRecord) => console.log(JSON.stringify(record));
let routeLogSink: (record: RpcRouteRecord) => void = defaultRouteLogSink;

/** Tests capture routing records here (reset by resetRpcPoolStateForTests). */
export function setRpcRouteLogSinkForTests(sink: (record: RpcRouteRecord) => void): void {
  routeLogSink = sink;
}

function logRoute(fields: Omit<RpcRouteRecord, "event" | "at" | "suppressed">, nowMs: number): void {
  const key = `${fields.client}|${fields.chain}|${fields.rule}`;
  const state = routeLogState.get(key);
  if (state && nowMs - state.lastMs < ROUTE_LOG_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  routeLogState.set(key, { lastMs: nowMs, suppressed: 0 });
  try {
    routeLogSink({ event: "rpc.pool.route", at: new Date(nowMs).toISOString(), ...fields, suppressed: state?.suppressed ?? 0 });
  } catch {
    /* logging never breaks a read */
  }
}

/** Reserve the next send slot for `provider`; returns how long the caller must wait before sending. */
export function reservePacingSlot(provider: RpcPoolProvider, intervalMs: number, nowMs: number): number {
  if (!(intervalMs > 0)) return 0;
  const slot = Math.max(nowMs, providerNextSlotMs.get(provider) ?? 0);
  providerNextSlotMs.set(provider, slot + intervalMs);
  return slot - nowMs;
}

const STATE_TAG_INDEX: Record<string, number> = {
  eth_call: 1,
  eth_getCode: 1,
  eth_getBalance: 1,
  eth_getTransactionCount: 1,
  eth_getStorageAt: 2,
  eth_getProof: 2,
};
const BLOCK_DATA_METHODS = new Set([
  "eth_getBlockByNumber",
  "eth_getBlockTransactionCountByNumber",
  "eth_getBlockReceipts",
]);

type BlockRef = number | "earliest";

function parseBlockTag(tag: unknown): BlockRef | null {
  if (tag && typeof tag === "object" && "blockNumber" in tag) return parseBlockTag((tag as { blockNumber: unknown }).blockNumber);
  if (tag === "earliest") return "earliest";
  if (typeof tag !== "string" || !HEX_QTY.test(tag)) return null;
  const n = Number.parseInt(tag, 16);
  return Number.isSafeInteger(n) ? n : null;
}

/** Which block a read targets and which retention window applies ("logs" for logs/headers, "state" for eth_call...). */
export function requestBlockRef(method: string, params: readonly unknown[]): { kind: keyof LiveWindow; block: BlockRef } | null {
  if (method === "eth_getLogs") {
    const filter = params[0];
    if (!filter || typeof filter !== "object") return null;
    const block = parseBlockTag((filter as GetLogsFilter).fromBlock);
    return block == null ? null : { kind: "logs", block };
  }
  if (BLOCK_DATA_METHODS.has(method)) {
    const block = parseBlockTag(params[0]);
    return block == null ? null : { kind: "logs", block };
  }
  const index = STATE_TAG_INDEX[method];
  if (index !== undefined) {
    const block = parseBlockTag(params[index]);
    return block == null ? null : { kind: "state", block };
  }
  return null;
}

/**
 * True when a read targets a block older than PublicNode keeps for this chain (see DEFAULT_LIVE_WINDOW_BLOCKS), so it
 * must use the archive route. Unknown head: false (a history answer still fails over to the archive route).
 */
export function isHistoricalRead(
  chain: RpcPoolChain,
  method: string,
  params: readonly unknown[],
  window: LiveWindow,
  head: number | null,
): boolean {
  const ref = requestBlockRef(method, params);
  if (!ref) return false;
  if (ref.block === "earliest") return true;
  if (head == null) return false;
  return head - ref.block > window[ref.kind];
}

/**
 * Provider-aware JSON-RPC error classification. dRPC's free plan (PM test 2026-12-22): code 15 "You reached free plan
 * rate limit" is a rate limit (back off, switch node); code 19 "Temporary internal error" is a node failure (switch
 * node); code 27 "Unknown state" means the node lacks that history (try an archive node). None is ever "no logs".
 */
export function classifyPoolRpcError(provider: RpcPoolProvider, code: number | null, message: string): RpcErrorKind {
  if (provider === "drpc") {
    if (code === 15) return "rate_limit";
    if (code === 19) return "rpc";
    if (code === 27) return "history";
  }
  return classifyRpcError(code, message);
}

/**
 * Split an eth_getLogs filter whose numeric [fromBlock, toBlock] span exceeds a provider's maxGetLogsRange
 * (e.g. dRPC's 100-block hard cap) into inclusive consecutive sub-ranges of at most `maxRange` blocks.
 */
export function segmentGetLogsFilter(
  filter: GetLogsFilter,
  maxRange: number,
  maxSegments = 200,
): { segments: GetLogsFilter[]; truncated: boolean } {
  if (
    !Number.isSafeInteger(maxRange) ||
    maxRange <= 0 ||
    typeof filter.fromBlock !== "string" ||
    typeof filter.toBlock !== "string" ||
    !HEX_QTY.test(filter.fromBlock) ||
    !HEX_QTY.test(filter.toBlock)
  ) {
    return { segments: [filter], truncated: false };
  }
  const from = Number.parseInt(filter.fromBlock, 16);
  const to = Number.parseInt(filter.toBlock, 16);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) {
    return { segments: [filter], truncated: false };
  }
  const span = to - from + 1;
  if (span <= maxRange) {
    return { segments: [filter], truncated: false };
  }
  const totalSegments = Math.ceil(span / maxRange);
  if (totalSegments > maxSegments) {
    return { segments: [], truncated: true };
  }
  const segments: GetLogsFilter[] = [];
  for (let start = from; start <= to; start += maxRange) {
    const end = Math.min(to, start + maxRange - 1);
    segments.push({ ...filter, fromBlock: hex(start), toBlock: hex(end) });
  }
  return { segments, truncated: false };
}

export type RpcPoolClientOptions = {
  clientId: string;
  chain: RpcPoolChain;
  priority: RpcPriority;
  requireArchive?: boolean;
  env?: EnvLike;
  /** Upstream data-plane fetch (may be wrapped with meterRpcFetch). */
  fetchImpl?: LeaseFetchLike;
  /** Control-plane fetch for internally-created RpcLeaseClient (must NOT be wrapped with meterRpcFetch). */
  leaseFetchImpl?: LeaseFetchLike;
  leaseClient?: RpcLeaseClient;
  clock?: () => number;
  timeoutMs?: number;
  userAgent?: string;
  /** Override candidate endpoints for testing (never logged). */
  endpointsOverride?: Partial<Record<RpcPoolProvider, string>>;
  /** Max local P0 non-PublicNode fallback HTTP calls allowed per 15m degraded window (BlockPI is always excluded). */
  p0DegradedMaxCalls?: number;
  maxDrpcSegments?: number;
  config?: RpcPoolConfig;
  /** Optional hook invoked right before each actual upstream HTTP attempt (including segmented getLogs chunks). */
  onHttpAttempt?: (provider: RpcPoolProvider, method: string) => void;
  /** Wait used for provider pacing (tests inject a fake clock-advancing sleep). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Optional per-call provider filter (PM #95: a caller's own daily share of a paid node). A provider it refuses is
   * left out of both routes for that call; reads judged historical still never fall back to PublicNode.
   */
  providerAllowed?: (provider: RpcPoolProvider, method: string) => boolean;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RpcPoolClient {
  readonly clientId: string;
  readonly chain: RpcPoolChain;
  readonly priority: RpcPriority;
  readonly requireArchive: boolean;
  private env: EnvLike;
  private fetchImpl: LeaseFetchLike;
  private leaseClient: RpcLeaseClient;
  private ownsLeaseClient: boolean;
  private clock: () => number;
  private config: RpcPoolConfig;
  private timeoutMs: number;
  private userAgent: string;
  private endpoints: Partial<Record<RpcPoolProvider, string>>;
  private liveOrder: RpcPoolProvider[];
  private archiveOrder: RpcPoolProvider[];
  private sleep: (ms: number) => Promise<void>;
  private p0DegradedMaxCalls: number;
  private maxDrpcSegments: number;
  private onHttpAttempt?: (provider: RpcPoolProvider, method: string) => void;
  private providerAllowed?: (provider: RpcPoolProvider, method: string) => boolean;
  private lastUsedProvider: RpcPoolProvider | null = null;

  constructor(options: RpcPoolClientOptions) {
    this.clientId = options.clientId;
    this.chain = options.chain;
    this.priority = options.priority;
    this.requireArchive = Boolean(options.requireArchive);
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? Date.now;
    this.config = options.config ?? loadRpcPoolConfig(this.env);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.userAgent = options.userAgent ?? "SignalHub-rpc-pool/1.0";
    this.p0DegradedMaxCalls = options.p0DegradedMaxCalls ?? 20;
    this.maxDrpcSegments = options.maxDrpcSegments ?? 200;
    this.onHttpAttempt = options.onHttpAttempt;
    this.providerAllowed = options.providerAllowed;
    this.sleep = options.sleep ?? defaultSleep;

    if (options.leaseClient) {
      this.leaseClient = options.leaseClient;
      this.ownsLeaseClient = false;
    } else {
      this.leaseClient = new RpcLeaseClient({
        clientId: options.clientId,
        env: this.env,
        fetchImpl: options.leaseFetchImpl ?? this.fetchImpl,
        clock: this.clock,
        config: this.config,
      });
      this.ownsLeaseClient = true;
    }

    // Both routes are resolved up front: a live client sends historical reads to the archive route (PM #95).
    this.endpoints = {};
    const resolve = (route: readonly RpcPoolProvider[] | undefined) => {
      const out: RpcPoolProvider[] = [];
      for (const provider of route ?? []) {
        const url =
          this.endpoints[provider] ??
          options.endpointsOverride?.[provider] ??
          resolveProviderEndpoint(provider, this.chain, this.env);
        if (url) {
          this.endpoints[provider] = url;
          out.push(provider);
        }
      }
      return out;
    };
    this.liveOrder = resolve(this.config.routing[`${this.chain}:live`] ?? ["publicnode"]);
    this.archiveOrder = resolve(this.config.routing[`${this.chain}:archive`]);
  }

  /** Providers of this client's own route (archive route for requireArchive clients). */
  get providers(): readonly RpcPoolProvider[] {
    return this.requireArchive ? this.archiveOrder : this.liveOrder;
  }

  /** Whether a read must use the archive route (requireArchive, or a block older than PublicNode keeps). */
  private wantsArchive(method: string, params: readonly unknown[]): boolean {
    if (this.requireArchive) return true;
    const head = knownHeads.get(this.chain)?.head ?? null;
    const historical = isHistoricalRead(this.chain, method, params, this.config.liveWindowBlocks[this.chain], head);
    if (historical) this.logRoute("age", method, params);
    return historical;
  }

  /** One routing record (fixed fields only) for a read that leaves the live route. */
  private logRoute(rule: RpcRouteRule, method: string, params: readonly unknown[]): void {
    const ref = requestBlockRef(method, params);
    const head = knownHeads.get(this.chain)?.head ?? null;
    const block = ref && ref.block !== "earliest" ? ref.block : null;
    logRoute({
      rule, chain: this.chain, client: this.clientId, method, block, head,
      age: head != null && block != null ? head - block : null,
      window: ref ? this.config.liveWindowBlocks[this.chain][ref.kind] : null,
    }, this.clock());
  }

  private routeFor(archive: boolean, method = ""): RpcPoolProvider[] {
    const route = archive ? this.archiveOrder : this.liveOrder;
    const allowed = this.providerAllowed;
    return allowed ? route.filter((p) => allowed(p, method)) : route;
  }

  /** Blocks behind the head this client still reads on the live route (config + RPC_LIVE_WINDOW_* overrides). */
  get liveWindow(): LiveWindow {
    return this.config.liveWindowBlocks[this.chain];
  }

  get activeProvider(): RpcPoolProvider | null {
    return this.lastUsedProvider;
  }

  private allSecrets(): string[] {
    const urls = Object.values(this.endpoints).filter((u): u is string => Boolean(u));
    return rpcSecrets(this.env, urls);
  }

  private sanitize(error: unknown): string {
    return redactRpcError(error, this.allSecrets()).slice(0, 200);
  }

  private degradedKey(): string {
    return `${this.clientId}:${this.chain}`;
  }

  async latest(): Promise<number> {
    const valid = (r: unknown) =>
      typeof r === "string" && Number.isSafeInteger(Number(r)) && Number(r) > 0;
    return Number(await this.rpc<string>("eth_blockNumber", [], valid));
  }

  /** Lift a historical-data refusal into the archive route; returns the remaining archive candidates. */
  private archiveCandidates(tried: ReadonlySet<RpcPoolProvider>, method = ""): RpcPoolProvider[] {
    return this.routeFor(true, method).filter((p) => !tried.has(p));
  }

  /**
   * Execute a JSON-RPC method through the shared pool.
   * Handles per-provider unit lease acquisition, dRPC 100-block getLogs segmentation with per-segment budget checks,
   * error classification, failover to next eligible provider, and graceful broker-unreachable fallback.
   */
  async rpc<T>(
    method: string,
    params: unknown[],
    valid?: (result: unknown) => boolean,
  ): Promise<T> {
    if (!this.liveOrder.length && !this.archiveOrder.length) {
      throw new RpcPoolError("degraded", `${this.chain} ${method}: no configured RPC endpoints`);
    }
    // eth_getLogs must always answer with a list: anything else is a failure, never "no logs".
    const check =
      method === "eth_getLogs"
        ? (r: unknown) => Array.isArray(r) && (!valid || valid(r))
        : valid;

    let archive = this.wantsArchive(method, params);
    const tried = new Set<RpcPoolProvider>();
    let remainingCandidates: RpcPoolProvider[] = [...this.routeFor(archive, method)];
    let lastError: RpcPoolError | null = null;
    let leaseRetries = 0;
    if (archive && !remainingCandidates.length) {
      // Older than the live nodes keep and no archive node configured: no reliable source, so a retryable refusal
      // (never a live node's possibly empty answer).
      throw new RpcPoolError("history", `${this.chain} ${method}: block outside live retention and no archive provider`);
    }

    const done = <R>(provider: RpcPoolProvider, result: R): R => {
      this.lastUsedProvider = provider;
      if (method === "eth_blockNumber" && typeof result === "string") noteChainHead(this.chain, Number(result), this.clock());
      return result;
    };

    while (remainingCandidates.length > 0) {
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        methods: [method],
      });

      if (!leaseRes.ok) {
        if (leaseRes.closed) {
          throw new RpcPoolError("degraded", `${this.chain} ${method}: lease client closed (cycle over)`);
        }
        if (leaseRes.brokerUnreachable) {
          const out = await this.degradedExecute<T>(method, params, check, leaseRes.reason, archive);
          return done(this.lastUsedProvider ?? "publicnode", out);
        }
        // All quota providers denied by watermark/reserve/breaker/daily cap: free PublicNode if allowed (live only).
        if (!archive && this.endpoints.publicnode && remainingCandidates.includes("publicnode")) {
          tried.add("publicnode");
          try {
            return done("publicnode", await this.callDirect<T>("publicnode", method, params, check, null, false));
          } catch (error) {
            const poolError = this.asPoolError(error, method);
            if (poolError.kind !== "history") throw poolError;
            // PublicNode lacks this block: the archive route takes over.
            this.logRoute("history_answer", method, params);
            lastError = poolError;
            archive = true;
            remainingCandidates = this.archiveCandidates(tried, method);
            continue;
          }
        }
        lastError = new RpcPoolError(
          "budget",
          `${this.chain} ${method} blocked by lease broker (${leaseRes.reason})`,
        );
        break;
      }

      const lease = leaseRes.lease;
      const provider = lease.provider;
      tried.add(provider);
      try {
        const result = await this.callDirect<T>(provider, method, params, check, lease, false, leaseRes.reservedUnits);
        return done(provider, result);
      } catch (error) {
        const poolError = this.asPoolError(error, method);
        if (poolError.kind === "history") {
          // This node does not keep that block (e.g. PublicNode "Archive requests require a personal token", dRPC
          // code 27): continue on the archive route instead of returning the refusal (or an empty answer).
          if (!archive) this.logRoute("history_answer", method, params);
          lastError = poolError;
          archive = true;
          remainingCandidates = this.archiveCandidates(tried, method);
          continue;
        }
        // Request-level answers (revert, range) or hard budget stops propagate immediately.
        if (!poolError.transient) throw poolError;
        lastError = poolError;
        // The lease lapsed while the call waited to send: same provider again with a fresh lease (bounded).
        if (poolError.kind === "lease" && leaseRetries++ < 2) continue;
        remainingCandidates = remainingCandidates.filter((p) => p !== provider);
      }
    }

    // PM #95 R1: no last free PublicNode try for a read judged historical. If every archive node fails the read fails
    // (retryable), so callers keep their cursor instead of storing a live node's possibly empty answer as complete.
    throw lastError ?? new RpcPoolError("network", `${this.chain} ${method}: all RPC providers failed`);
  }

  private asPoolError(error: unknown, method: string): RpcPoolError {
    return error instanceof RpcPoolError
      ? error
      : new RpcPoolError("network", `${this.chain} ${method}: ${this.sanitize(error)}`);
  }

  /** Execute a JSON-RPC batch (used by altcoin-probe block-header loader). */
  async batch<T = unknown[]>(calls: readonly Record<string, unknown>[]): Promise<T> {
    if (!this.liveOrder.length && !this.archiveOrder.length) {
      throw new RpcPoolError("degraded", `${this.chain} batch: no configured RPC endpoints`);
    }
    const methods = calls.map((c) => (typeof c.method === "string" ? c.method : "unknown"));
    // A batch touching any block older than PublicNode keeps goes to the archive route as a whole.
    const archive =
      this.requireArchive ||
      calls.some((c) =>
        this.wantsArchive(typeof c.method === "string" ? c.method : "", Array.isArray(c.params) ? c.params : []),
      );
    let remainingCandidates: RpcPoolProvider[] = [...this.routeFor(archive, "batch")];
    let lastError: RpcPoolError | null = null;
    let leaseRetries = 0;
    if (archive && !remainingCandidates.length) {
      throw new RpcPoolError("history", `${this.chain} batch: block outside live retention and no archive provider`);
    }

    while (remainingCandidates.length > 0) {
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        methods,
      });
      if (!leaseRes.ok) {
        if (leaseRes.closed) throw new RpcPoolError("degraded", `${this.chain} batch: lease client closed (cycle over)`);
        // P3-2: Align PublicNode live fallback on both broker-unreachable and paid-pool watermark denial.
        if (!archive && this.endpoints.publicnode && remainingCandidates.includes("publicnode")) {
          this.lastUsedProvider = "publicnode";
          return this.callBatchDirect<T>("publicnode", calls, methods, null);
        }
        throw new RpcPoolError(
          leaseRes.brokerUnreachable ? "degraded" : "budget",
          `${this.chain} batch blocked (${leaseRes.reason})`,
        );
      }
      const lease = leaseRes.lease;
      // P3-2: Defensively ensure no eth_getLogs item inside a batch violates provider maxGetLogsRange (e.g. dRPC 100 blocks).
      const maxRange = this.maxRangeFor(lease.provider);
      for (const item of calls) {
        if (item.method === "eth_getLogs" && Array.isArray(item.params) && item.params[0] && typeof item.params[0] === "object") {
          const { segments, truncated } = segmentGetLogsFilter(item.params[0] as GetLogsFilter, maxRange, 1);
          if (truncated || segments.length > 1) {
            await this.leaseClient.unreserve(lease, leaseRes.reservedUnits);
            throw new RpcPoolError(
              "range",
              `${this.chain} batch eth_getLogs exceeds ${lease.provider} max span (${maxRange} blocks)`,
              null,
              true,
            );
          }
        }
      }
      try {
        const res = await this.callBatchDirect<T>(lease.provider, calls, methods, lease, leaseRes.reservedUnits);
        this.lastUsedProvider = lease.provider;
        return res;
      } catch (error) {
        const poolError = this.asPoolError(error, "batch");
        if (!poolError.transient) throw poolError;
        lastError = poolError;
        if (poolError.kind === "lease" && leaseRetries++ < 2) continue;
        remainingCandidates = remainingCandidates.filter((p) => p !== lease.provider);
      }
    }
    throw lastError ?? new RpcPoolError("network", `${this.chain} batch: all RPC providers failed`);
  }

  private maxRangeFor(provider: RpcPoolProvider): number {
    return provider === "drpc"
      ? Math.min(DRPC_MAX_GETLOGS_RANGE, this.config.providers.drpc.maxGetLogsRange)
      : this.config.providers[provider].maxGetLogsRange;
  }

  private async degradedExecute<T>(
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    reason: string,
    archive: boolean,
  ): Promise<T> {
    // P1/P2 never spend paid quotas blindly when the lease broker is unreachable: degrade to PublicNode for live,
    // or pause archive backfill gracefully so cursor stays intact.
    // A live client's read that only looks historical by block age keeps PublicNode as its free fallback (as before
    // PM #95); only requireArchive clients (backfills) pause.
    // PM #95 R1: a read judged historical never falls back to PublicNode (it may answer an old range with []).
    const publicNodeAllowed = !archive && Boolean(this.endpoints.publicnode);
    if (this.priority !== "P0") {
      if (publicNodeAllowed) {
        this.lastUsedProvider = "publicnode";
        return this.callDirect<T>("publicnode", method, params, valid, null, true);
      }
      throw new RpcPoolError(
        "degraded",
        `${this.chain} ${method} paused while lease broker unreachable (${reason})`,
      );
    }

    // P2-1: P0 degraded fallback explicitly EXCLUDES BlockPI (protects btw-shadow 2x reserve when broker is down).
    // PublicNode is tried first for live calls; any paid fallback (ankr/drpc) is strictly bounded per actual HTTP attempt.
    // PM #95 R1: dRPC is excluded too: its daily/monthly ceiling exists only in the broker's ledger, so without the
    // control plane dRPC is off (no offline allowance).
    const safeProviders = this.routeFor(archive).filter((p) => p !== "blockpi" && p !== "drpc");
    const fallbackOrder: RpcPoolProvider[] = archive
      ? safeProviders.filter((p) => p !== "publicnode")
      : [
          ...safeProviders.filter((p) => p === "publicnode"),
          ...safeProviders.filter((p) => p !== "publicnode"),
        ];

    let last: RpcPoolError | null = null;
    for (const provider of fallbackOrder) {
      try {
        const out = await this.callDirect<T>(provider, method, params, valid, null, true);
        this.lastUsedProvider = provider;
        return out;
      } catch (error) {
        const poolError = this.asPoolError(error, method);
        if (!poolError.transient && poolError.kind !== "degraded" && poolError.kind !== "history") throw poolError;
        last = poolError;
      }
    }

    throw (
      last ??
      new RpcPoolError(
        "degraded",
        `${this.chain} ${method}: lease broker unreachable and local P0 fallback budget reached (${reason})`,
      )
    );
  }

  /**
   * One logical read on one provider. `reservedUnits` were reserved on `lease` by ensureLease for the first HTTP
   * attempt; every further segment of a split eth_getLogs reserves its own units first.
   */
  private async callDirect<T>(
    provider: RpcPoolProvider,
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    lease: LeaseRecord | null,
    degradedMode: boolean,
    reservedUnits = 0,
  ): Promise<T> {
    const url = this.endpoints[provider];
    if (!url) {
      if (lease) await this.leaseClient.unreserve(lease, reservedUnits);
      throw new RpcPoolError("network", `${this.chain} ${method}: missing endpoint for ${provider}`);
    }

    // Enforce provider-specific eth_getLogs block range capability (critical for dRPC: max 100 blocks/call).
    if (method === "eth_getLogs" && params.length === 1 && params[0] && typeof params[0] === "object") {
      const maxRange = this.maxRangeFor(provider);
      const { segments, truncated } = segmentGetLogsFilter(
        params[0] as GetLogsFilter,
        maxRange,
        this.maxDrpcSegments,
      );
      if (truncated) {
        if (lease) await this.leaseClient.unreserve(lease, reservedUnits);
        throw new RpcPoolError(
          "range",
          `${this.chain} eth_getLogs range exceeds ${provider} max span (${maxRange} blocks × ${this.maxDrpcSegments})`,
          null,
          true,
        );
      }
      if (segments.length > 1) {
        const merged: unknown[] = [];
        let activeLease = lease;
        const segUnits = estimatePoolUnits(provider, "eth_getLogs");
        for (const [index, seg] of segments.entries()) {
          // P1-1: Reserve lease headroom BEFORE EVERY segment so segmented getLogs can NEVER breach monthly cap,
          // daily cap or watermark (the first segment uses the reservation made by ensureLease).
          if (activeLease && index > 0 && !this.leaseClient.reserve(activeLease, segUnits)) {
            const next = await this.leaseClient.ensureLease({
              chain: this.chain,
              priority: this.priority,
              providers: [provider],
              methods: ["eth_getLogs"],
            });
            if (!next.ok) {
              throw new RpcPoolError(
                next.brokerUnreachable ? "degraded" : "budget",
                `${this.chain} eth_getLogs stopped mid-segmentation on ${provider} (${next.reason})`,
              );
            }
            activeLease = next.lease;
          }
          // Each segment must answer with a list: an error or junk fails the whole read (no partial "no logs").
          const part = await this.singleHttpRpc<unknown[]>(
            provider,
            url,
            method,
            [seg],
            Array.isArray,
            activeLease,
            degradedMode,
          );
          merged.push(...part);
        }
        if (valid && !valid(merged)) {
          throw new RpcPoolError("bad_response", `${this.chain} eth_getLogs bad segmented result`);
        }
        return merged as T;
      }
    }

    return this.singleHttpRpc<T>(provider, url, method, params, valid, lease, degradedMode);
  }

  /** Provider pacing + caller hook before an upstream attempt; a throwing hook gives the reservation back. */
  private async beforeAttempt(
    provider: RpcPoolProvider,
    method: string,
    lease: LeaseRecord | null,
    units: number,
  ): Promise<void> {
    try {
      this.onHttpAttempt?.(provider, method);
    } catch (error) {
      if (lease) await this.leaseClient.unreserve(lease, units);
      throw error;
    }
    const wait = reservePacingSlot(provider, this.config.providers[provider]?.minIntervalMs ?? 0, this.clock());
    if (wait > 0) await this.sleep(wait);
    // PM #95 R1: re-check after the wait. A rate limit seen meanwhile (local cooldown) or a lease that lapsed, was
    // released or was rate limited stops this send; the reservation is given back and the caller moves on.
    const nowMs = this.clock();
    if ((providerCooldownUntilMs.get(provider) ?? 0) > nowMs) {
      if (lease) await this.leaseClient.unreserve(lease, units);
      throw new RpcPoolError("rate_limit", `${this.chain} ${method}: ${provider} cooling down after a rate limit`, 429);
    }
    if (lease && !this.leaseClient.canSend(lease)) {
      await this.leaseClient.unreserve(lease, units);
      throw new RpcPoolError("lease", `${this.chain} ${method}: ${provider} lease lapsed before send`);
    }
  }

  private noteRateLimited(provider: RpcPoolProvider): void {
    const policy = this.config.providers[provider];
    noteRateLimit(provider, policy?.rateLimitCooldownMs ?? this.config.breakerCooldownMs, this.clock());
  }

  private async singleHttpRpc<T>(
    provider: RpcPoolProvider,
    url: string,
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    lease: LeaseRecord | null,
    degradedMode: boolean,
  ): Promise<T> {
    // P2-1: Enforce bounded per-HTTP-request P0 degraded budget for any non-PublicNode provider.
    if (degradedMode && provider !== "publicnode") {
      if (provider === "blockpi") {
        throw new RpcPoolError("degraded", `${this.chain} ${method}: BlockPI disabled during degraded fallback`);
      }
      if (!consumeP0DegradedPaidAttempt(this.degradedKey(), this.clock(), this.p0DegradedMaxCalls)) {
        throw new RpcPoolError(
          "degraded",
          `${this.chain} ${method}: P0 local degraded fallback cap (${this.p0DegradedMaxCalls}) reached`,
        );
      }
    }

    const units = estimatePoolUnits(provider, method);
    await this.beforeAttempt(provider, method, lease, units);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": this.userAgent },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      if (lease) {
        await this.leaseClient.recordUsage(lease, {
          units,
          calls: 1,
          failures: 1,
          errorReason: timeout ? "timeout" : "network error",
        });
      }
      throw new RpcPoolError(
        timeout ? "timeout" : "network",
        `${this.chain} ${method} ${timeout ? "timeout" : "network error"}`,
      );
    }

    type JsonBody = { result?: unknown; error?: { code?: unknown; message?: unknown } };
    let json: JsonBody | null;
    try {
      json = (await res.json()) as JsonBody | null;
    } catch {
      json = null;
    }

    if (!res.ok) {
      let httpRateLimited = res.status === 429;
      if (json?.error && res.status !== 429) {
        const code = typeof json.error.code === "number" ? json.error.code : null;
        const rawMsg = typeof json.error.message === "string" ? json.error.message : "";
        const kind = classifyPoolRpcError(provider, code, rawMsg);
        if (kind === "rate_limit") httpRateLimited = true;
        if (kind === "range" || kind === "history" || kind === "revert") {
          if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1 });
          throw new RpcPoolError(
            kind,
            `${this.chain} ${method} ${kind}: ${this.sanitize(rawMsg).slice(0, 120)}`,
            code,
            kind === "range",
          );
        }
      }
      const is429 = httpRateLimited;
      if (is429) this.noteRateLimited(provider);
      if (lease) {
        await this.leaseClient.recordUsage(lease, {
          units,
          calls: 1,
          failures: 1,
          limited: is429 ? 1 : 0,
          rateLimited: is429,
          errorReason: `HTTP ${res.status}`,
        });
      }
      throw new RpcPoolError(
        is429 ? "rate_limit" : "http",
        `${this.chain} ${method} HTTP ${res.status}`,
        res.status,
      );
    }

    if (!json || typeof json !== "object") {
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: "bad JSON" });
      throw new RpcPoolError("bad_response", `${this.chain} ${method} bad JSON`);
    }

    if (json.error) {
      const code = typeof json.error.code === "number" ? json.error.code : null;
      const rawMsg = typeof json.error.message === "string" ? json.error.message : "";
      const kind = classifyPoolRpcError(provider, code, rawMsg);
      const detail = this.sanitize(rawMsg).slice(0, 120);
      if (kind === "rate_limit" || kind === "rpc") {
        const isRate = kind === "rate_limit";
        if (isRate) this.noteRateLimited(provider);
        if (lease) {
          await this.leaseClient.recordUsage(lease, {
            units,
            calls: 1,
            failures: 1,
            limited: isRate ? 1 : 0,
            rateLimited: isRate,
            errorReason: `rpc ${code ?? "error"}`,
          });
        }
        throw new RpcPoolError(kind, `${this.chain} ${method} rpc ${code ?? "error"}: ${detail}`, code);
      }
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1 });
      throw new RpcPoolError(kind, `${this.chain} ${method} ${kind}: ${detail}`, code, kind === "range");
    }

    if (!("result" in json)) {
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: "no result" });
      throw new RpcPoolError("bad_response", `${this.chain} ${method} no result`);
    }

    if (valid && !valid(json.result)) {
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: "bad result" });
      throw new RpcPoolError("bad_response", `${this.chain} ${method} bad result`);
    }

    if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1 });
    return json.result as T;
  }

  private async callBatchDirect<T>(
    provider: RpcPoolProvider,
    calls: readonly Record<string, unknown>[],
    methods: readonly string[],
    lease: LeaseRecord | null,
    reservedUnits = 0,
  ): Promise<T> {
    const url = this.endpoints[provider];
    if (!url) {
      if (lease) await this.leaseClient.unreserve(lease, reservedUnits);
      throw new RpcPoolError("network", `${this.chain} batch: missing endpoint for ${provider}`);
    }
    const units = estimatePoolUnits(provider, methods);
    await this.beforeAttempt(provider, "batch", lease, units);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": this.userAgent },
        body: JSON.stringify(calls),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: timeout ? "timeout" : "network" });
      throw new RpcPoolError(timeout ? "timeout" : "network", `${this.chain} batch ${timeout ? "timeout" : "network error"}`);
    }
    // PM #95 R1: the body is read whatever the HTTP status, and every error in it (HTTP error body, top-level object,
    // each array item) is classified exactly like a single call: rate limit (15/429) and node failure (19, HTTP 5xx)
    // fail the batch over, missing history (27) is a history error, any other item error is returned to the caller.
    let json: unknown = null;
    let parsed = true;
    try {
      json = await res.json();
    } catch {
      parsed = false;
    }
    const errors: { kind: RpcErrorKind; code: number | null; message: string }[] = [];
    const collect = (item: unknown) => {
      if (item && typeof item === "object" && "error" in item && (item as { error: unknown }).error && typeof (item as { error: unknown }).error === "object") {
        errors.push(classifyErrorObject(provider, (item as { error: JsonRpcErrorLike }).error));
      }
    };
    if (Array.isArray(json)) json.forEach(collect);
    else collect(json);
    const rateLimited = res.status === 429 || errors.some((e) => e.kind === "rate_limit");
    const fail = async (kind: RpcPoolError["kind"], reason: string, code: number | null, extra: { failures?: number; limited?: number } = {}) => {
      if (kind === "rate_limit") this.noteRateLimited(provider);
      if (lease) {
        await this.leaseClient.recordUsage(lease, {
          units,
          calls: 1,
          failures: extra.failures ?? 1,
          limited: extra.limited ?? 0,
          rateLimited: kind === "rate_limit",
          errorReason: reason,
        });
      }
      return new RpcPoolError(kind, `${this.chain} batch ${reason}`, code);
    };
    if (rateLimited) throw await fail("rate_limit", res.status === 429 ? "HTTP 429" : "rate limited", 429, { limited: 1 });
    const history = errors.find((e) => e.kind === "history");
    if (history) throw await fail("history", `history: ${this.sanitize(history.message).slice(0, 80)}`, history.code, { failures: 0 });
    const nodeError = errors.find((e) => e.kind === "rpc");
    if (nodeError) throw await fail("rpc", `rpc ${nodeError.code ?? "error"}`, nodeError.code);
    if (!res.ok) throw await fail("http", `HTTP ${res.status}`, res.status);
    if (!parsed) throw await fail("bad_response", "bad JSON", null);
    if (!Array.isArray(json)) throw await fail("bad_response", "response is not an array", null);
    if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1 });
    return json as T;
  }

  async release(): Promise<void> {
    if (this.ownsLeaseClient) {
      await this.leaseClient.releaseAll();
      this.leaseClient.close();
    }
  }
}
