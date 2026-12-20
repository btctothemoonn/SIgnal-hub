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
  type RpcPoolChain,
  type RpcPoolConfig,
  type RpcPoolProvider,
  type RpcPriority,
} from "./rpc-pool-config.ts";
import type { LeaseRecord } from "./rpc-lease-broker.ts";

export class RpcPoolError extends Error {
  readonly kind: RpcErrorKind | "budget" | "degraded";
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
      this.kind === "rpc"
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
};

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
  private routeOrder: RpcPoolProvider[];
  private p0DegradedMaxCalls: number;
  private maxDrpcSegments: number;
  private onHttpAttempt?: (provider: RpcPoolProvider, method: string) => void;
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

    const routeKey = `${this.chain}:${this.requireArchive ? "archive" : "live"}` as const;
    const rawRoute = this.config.routing[routeKey] ?? ["publicnode"];
    this.endpoints = {};
    this.routeOrder = [];
    for (const provider of rawRoute) {
      const url =
        options.endpointsOverride?.[provider] ?? resolveProviderEndpoint(provider, this.chain, this.env);
      if (url) {
        this.endpoints[provider] = url;
        this.routeOrder.push(provider);
      }
    }
  }

  get providers(): readonly RpcPoolProvider[] {
    return this.routeOrder;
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
    if (!this.routeOrder.length) {
      throw new RpcPoolError("degraded", `${this.chain} ${method}: no configured RPC endpoints`);
    }

    let remainingCandidates: RpcPoolProvider[] = [...this.routeOrder];
    let lastError: RpcPoolError | null = null;

    while (remainingCandidates.length > 0) {
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        methods: [method],
      });

      if (!leaseRes.ok) {
        if (leaseRes.brokerUnreachable) {
          return this.degradedExecute<T>(method, params, valid, leaseRes.reason);
        }
        // All paid providers denied by watermark/reserve/breaker: fall back to PublicNode if allowed (live only).
        if (!this.requireArchive && this.endpoints.publicnode && remainingCandidates.includes("publicnode")) {
          this.lastUsedProvider = "publicnode";
          return this.callDirect<T>("publicnode", method, params, valid, null, false);
        }
        throw new RpcPoolError(
          "budget",
          `${this.chain} ${method} blocked by lease broker (${leaseRes.reason})`,
        );
      }

      const lease = leaseRes.lease;
      const provider = lease.provider;
      try {
        const result = await this.callDirect<T>(provider, method, params, valid, lease, false);
        this.lastUsedProvider = provider;
        return result;
      } catch (error) {
        const poolError =
          error instanceof RpcPoolError
            ? error
            : new RpcPoolError("network", `${this.chain} ${method}: ${this.sanitize(error)}`);
        // Request-level answers (revert, history, range) or hard budget stops propagate immediately.
        if (!poolError.transient) throw poolError;
        lastError = poolError;
        remainingCandidates = remainingCandidates.filter((p) => p !== provider);
      }
    }

    throw lastError ?? new RpcPoolError("network", `${this.chain} ${method}: all RPC providers failed`);
  }

  /** Execute a JSON-RPC batch (used by altcoin-probe block-header loader). */
  async batch<T = unknown[]>(calls: readonly Record<string, unknown>[]): Promise<T> {
    if (!this.routeOrder.length) {
      throw new RpcPoolError("degraded", `${this.chain} batch: no configured RPC endpoints`);
    }
    const methods = calls.map((c) => (typeof c.method === "string" ? c.method : "unknown"));
    let remainingCandidates: RpcPoolProvider[] = [...this.routeOrder];
    let lastError: RpcPoolError | null = null;

    while (remainingCandidates.length > 0) {
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        methods,
      });
      if (!leaseRes.ok) {
        // P3-2: Align PublicNode live fallback on both broker-unreachable and paid-pool watermark denial.
        if (!this.requireArchive && this.endpoints.publicnode && remainingCandidates.includes("publicnode")) {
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
      const maxRange =
        lease.provider === "drpc"
          ? Math.min(DRPC_MAX_GETLOGS_RANGE, this.config.providers.drpc.maxGetLogsRange)
          : this.config.providers[lease.provider].maxGetLogsRange;
      for (const item of calls) {
        if (item.method === "eth_getLogs" && Array.isArray(item.params) && item.params[0] && typeof item.params[0] === "object") {
          const { segments, truncated } = segmentGetLogsFilter(item.params[0] as GetLogsFilter, maxRange, 1);
          if (truncated || segments.length > 1) {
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
        const res = await this.callBatchDirect<T>(lease.provider, calls, methods, lease);
        this.lastUsedProvider = lease.provider;
        return res;
      } catch (error) {
        const poolError =
          error instanceof RpcPoolError
            ? error
            : new RpcPoolError("network", `${this.chain} batch: ${this.sanitize(error)}`);
        if (!poolError.transient) throw poolError;
        lastError = poolError;
        remainingCandidates = remainingCandidates.filter((p) => p !== lease.provider);
      }
    }
    throw lastError ?? new RpcPoolError("network", `${this.chain} batch: all RPC providers failed`);
  }

  private async degradedExecute<T>(
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    reason: string,
  ): Promise<T> {
    // P1/P2 never spend paid quotas blindly when the lease broker is unreachable: degrade to PublicNode for live,
    // or pause archive backfill gracefully so cursor stays intact.
    if (this.priority !== "P0") {
      if (!this.requireArchive && this.endpoints.publicnode) {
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
    const safeProviders = this.routeOrder.filter((p) => p !== "blockpi");
    const fallbackOrder: RpcPoolProvider[] = this.requireArchive
      ? safeProviders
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
        const poolError =
          error instanceof RpcPoolError
            ? error
            : new RpcPoolError("network", `${this.chain} ${method}: ${this.sanitize(error)}`);
        if (!poolError.transient && poolError.kind !== "degraded") throw poolError;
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

  private async callDirect<T>(
    provider: RpcPoolProvider,
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    lease: LeaseRecord | null,
    degradedMode: boolean,
  ): Promise<T> {
    const url = this.endpoints[provider];
    if (!url) {
      throw new RpcPoolError("network", `${this.chain} ${method}: missing endpoint for ${provider}`);
    }

    // Enforce provider-specific eth_getLogs block range capability (critical for dRPC: max 100 blocks/call).
    if (method === "eth_getLogs" && params.length === 1 && params[0] && typeof params[0] === "object") {
      const maxRange =
        provider === "drpc"
          ? Math.min(DRPC_MAX_GETLOGS_RANGE, this.config.providers.drpc.maxGetLogsRange)
          : this.config.providers[provider].maxGetLogsRange;
      const { segments, truncated } = segmentGetLogsFilter(
        params[0] as GetLogsFilter,
        maxRange,
        this.maxDrpcSegments,
      );
      if (truncated) {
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
        for (const seg of segments) {
          // P1-1: Check remaining lease headroom BEFORE EVERY segment so segmented getLogs can NEVER breach monthly cap or watermark!
          if (activeLease) {
            if (this.leaseClient.remainingUnits(activeLease) < segUnits) {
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
          }
          const part = await this.singleHttpRpc<unknown[]>(
            provider,
            url,
            method,
            [seg],
            Array.isArray,
            activeLease,
            degradedMode,
          );
          if (Array.isArray(part)) merged.push(...part);
        }
        if (valid && !valid(merged)) {
          throw new RpcPoolError("bad_response", `${this.chain} eth_getLogs bad segmented result`);
        }
        return merged as T;
      }
    }

    return this.singleHttpRpc<T>(provider, url, method, params, valid, lease, degradedMode);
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

    this.onHttpAttempt?.(provider, method);
    const units = estimatePoolUnits(provider, method);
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
      if (json?.error && res.status !== 429) {
        const code = typeof json.error.code === "number" ? json.error.code : null;
        const rawMsg = typeof json.error.message === "string" ? json.error.message : "";
        const kind = classifyRpcError(code, rawMsg);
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
      const is429 = res.status === 429;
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
      const kind = classifyRpcError(code, rawMsg);
      const detail = this.sanitize(rawMsg).slice(0, 120);
      if (kind === "rate_limit" || kind === "rpc") {
        const isRate = kind === "rate_limit";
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
  ): Promise<T> {
    const url = this.endpoints[provider];
    if (!url) throw new RpcPoolError("network", `${this.chain} batch: missing endpoint for ${provider}`);
    this.onHttpAttempt?.(provider, "batch");
    const units = estimatePoolUnits(provider, methods);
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
    if (!res.ok) {
      const is429 = res.status === 429;
      if (lease) {
        await this.leaseClient.recordUsage(lease, {
          units, calls: 1, failures: 1, limited: is429 ? 1 : 0, rateLimited: is429, errorReason: `HTTP ${res.status}`,
        });
      }
      throw new RpcPoolError(is429 ? "rate_limit" : "http", `${this.chain} batch HTTP ${res.status}`, res.status);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: "bad JSON" });
      throw new RpcPoolError("bad_response", `${this.chain} batch bad JSON`);
    }
    if (!Array.isArray(json)) {
      if (lease) await this.leaseClient.recordUsage(lease, { units, calls: 1, failures: 1, errorReason: "not array" });
      throw new RpcPoolError("bad_response", `${this.chain} batch response is not an array`);
    }
    const anyRateLimit = json.some(
      (item) =>
        item &&
        typeof item === "object" &&
        "error" in item &&
        item.error &&
        typeof item.error === "object" &&
        classifyRpcError(
          typeof (item.error as { code?: unknown }).code === "number" ? (item.error as { code: number }).code : null,
          typeof (item.error as { message?: unknown }).message === "string" ? (item.error as { message: string }).message : "",
        ) === "rate_limit",
    );
    if (anyRateLimit) {
      if (lease) {
        await this.leaseClient.recordUsage(lease, {
          units, calls: 1, failures: 1, limited: 1, rateLimited: true, errorReason: "batch rate_limit",
        });
      }
      throw new RpcPoolError("rate_limit", `${this.chain} batch rate limited`, 429);
    }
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
