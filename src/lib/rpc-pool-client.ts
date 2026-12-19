// Unified Shared RPC Pool Client (Plan A data plane: direct from worker to upstream providers).
// Coordinates budget with RpcLeaseClient, enforces provider capabilities (notably dRPC's 100-block eth_getLogs cap),
// degrades gracefully to PublicNode when leases are exhausted or the broker is unreachable, and guarantees zero key leaks.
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
  fetchImpl?: LeaseFetchLike;
  leaseClient?: RpcLeaseClient;
  clock?: () => number;
  timeoutMs?: number;
  userAgent?: string;
  /** Override candidate endpoints for testing (never logged). */
  endpointsOverride?: Partial<Record<RpcPoolProvider, string>>;
  /** Max local P0 fallback calls allowed during a broker-unreachable window. */
  p0DegradedMaxCalls?: number;
  maxDrpcSegments?: number;
  config?: RpcPoolConfig;
};

export class RpcPoolClient {
  readonly chain: RpcPoolChain;
  readonly priority: RpcPriority;
  readonly requireArchive: boolean;
  private env: EnvLike;
  private fetchImpl: LeaseFetchLike;
  private leaseClient: RpcLeaseClient;
  private ownsLeaseClient: boolean;
  private config: RpcPoolConfig;
  private timeoutMs: number;
  private userAgent: string;
  private endpoints: Partial<Record<RpcPoolProvider, string>>;
  private routeOrder: RpcPoolProvider[];
  private p0DegradedMaxCalls: number;
  private p0DegradedCallsUsed = 0;
  private maxDrpcSegments: number;
  private lastUsedProvider: RpcPoolProvider | null = null;

  constructor(options: RpcPoolClientOptions) {
    this.chain = options.chain;
    this.priority = options.priority;
    this.requireArchive = Boolean(options.requireArchive);
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.config = options.config ?? loadRpcPoolConfig(this.env);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.userAgent = options.userAgent ?? "SignalHub-rpc-pool/1.0";
    this.p0DegradedMaxCalls = options.p0DegradedMaxCalls ?? 20;
    this.maxDrpcSegments = options.maxDrpcSegments ?? 200;

    if (options.leaseClient) {
      this.leaseClient = options.leaseClient;
      this.ownsLeaseClient = false;
    } else {
      this.leaseClient = new RpcLeaseClient({
        clientId: options.clientId,
        env: this.env,
        fetchImpl: this.fetchImpl,
        clock: options.clock,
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

  async latest(): Promise<number> {
    const valid = (r: unknown) =>
      typeof r === "string" && Number.isSafeInteger(Number(r)) && Number(r) > 0;
    return Number(await this.rpc<string>("eth_blockNumber", [], valid));
  }

  /**
   * Execute a JSON-RPC method through the shared pool.
   * Handles lease acquisition, dRPC 100-block getLogs segmentation, error classification,
   * failover to next eligible provider, and graceful broker-unreachable fallback.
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
      const minUnits = estimatePoolUnits(remainingCandidates[0], method);
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        minUnits,
      });

      if (!leaseRes.ok) {
        if (leaseRes.brokerUnreachable) {
          return this.degradedExecute<T>(method, params, valid, leaseRes.reason);
        }
        // All paid providers denied by watermark/reserve/breaker: fall back to PublicNode if allowed (live only).
        if (!this.requireArchive && this.endpoints.publicnode && remainingCandidates.includes("publicnode")) {
          return this.callDirect<T>("publicnode", method, params, valid, null);
        }
        throw new RpcPoolError(
          "budget",
          `${this.chain} ${method} blocked by lease broker (${leaseRes.reason})`,
        );
      }

      const lease = leaseRes.lease;
      const provider = lease.provider;
      try {
        const result = await this.callDirect<T>(provider, method, params, valid, lease);
        this.lastUsedProvider = provider;
        return result;
      } catch (error) {
        const poolError =
          error instanceof RpcPoolError
            ? error
            : new RpcPoolError("network", `${this.chain} ${method}: ${this.sanitize(error)}`);
        // Request-level answers (revert, history, range) are not provider outages: propagate immediately.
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
      const minUnits = estimatePoolUnits(remainingCandidates[0], methods);
      const leaseRes = await this.leaseClient.ensureLease({
        chain: this.chain,
        priority: this.priority,
        providers: remainingCandidates,
        minUnits,
      });
      if (!leaseRes.ok) {
        if (leaseRes.brokerUnreachable && !this.requireArchive && this.endpoints.publicnode) {
          return this.callBatchDirect<T>("publicnode", calls, methods, null);
        }
        throw new RpcPoolError("budget", `${this.chain} batch blocked (${leaseRes.reason})`);
      }
      const lease = leaseRes.lease;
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
        return this.callDirect<T>("publicnode", method, params, valid, null);
      }
      throw new RpcPoolError(
        "degraded",
        `${this.chain} ${method} paused while lease broker unreachable (${reason})`,
      );
    }

    // P0 critical monitoring: allow a bounded local direct allowance or PublicNode so live monitoring never stalls.
    if (this.p0DegradedCallsUsed < this.p0DegradedMaxCalls) {
      const fallbackOrder = this.requireArchive
        ? this.routeOrder
        : ([
            ...this.routeOrder.filter((p) => p === "publicnode"),
            ...this.routeOrder.filter((p) => p !== "publicnode"),
          ] as RpcPoolProvider[]);
      let last: RpcPoolError | null = null;
      for (const provider of fallbackOrder) {
        if (provider !== "publicnode") this.p0DegradedCallsUsed += 1;
        try {
          const out = await this.callDirect<T>(provider, method, params, valid, null);
          this.lastUsedProvider = provider;
          return out;
        } catch (error) {
          const poolError =
            error instanceof RpcPoolError
              ? error
              : new RpcPoolError("network", `${this.chain} ${method}: ${this.sanitize(error)}`);
          if (!poolError.transient) throw poolError;
          last = poolError;
        }
      }
      if (last) throw last;
    } else if (!this.requireArchive && this.endpoints.publicnode) {
      this.lastUsedProvider = "publicnode";
      return this.callDirect<T>("publicnode", method, params, valid, null);
    }

    throw new RpcPoolError(
      "degraded",
      `${this.chain} ${method}: lease broker unreachable and local P0 fallback budget reached (${reason})`,
    );
  }

  private async callDirect<T>(
    provider: RpcPoolProvider,
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    lease: Parameters<RpcLeaseClient["recordUsage"]>[0] | null,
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
        for (const seg of segments) {
          const part = await this.singleHttpRpc<unknown[]>(
            provider,
            url,
            method,
            [seg],
            Array.isArray,
            lease,
          );
          if (Array.isArray(part)) merged.push(...part);
        }
        if (valid && !valid(merged)) {
          throw new RpcPoolError("bad_response", `${this.chain} eth_getLogs bad segmented result`);
        }
        return merged as T;
      }
    }

    return this.singleHttpRpc<T>(provider, url, method, params, valid, lease);
  }

  private async singleHttpRpc<T>(
    provider: RpcPoolProvider,
    url: string,
    method: string,
    params: unknown[],
    valid: ((result: unknown) => boolean) | undefined,
    lease: Parameters<RpcLeaseClient["recordUsage"]>[0] | null,
  ): Promise<T> {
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
    lease: Parameters<RpcLeaseClient["recordUsage"]>[0] | null,
  ): Promise<T> {
    const url = this.endpoints[provider];
    if (!url) throw new RpcPoolError("network", `${this.chain} batch: missing endpoint for ${provider}`);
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
