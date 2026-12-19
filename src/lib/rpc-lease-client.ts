// Client-side Quota Lease Manager for Plan A (both HK local workers and Orca scanner).
// Talks to POST /api/rpc-quota/lease with dedicated HMAC-SHA256 signing (or directly to local SQLite in local mode).
// Includes a broker-unreachable circuit breaker so a restarting/unreachable control plane never stalls business workers.
import type { DatabaseSync } from "node:sqlite";
import type { EnvLike } from "./important-push-types.ts";
import {
  handleLeaseCommand,
  openRpcLeaseDb,
  RPC_LEASE_SIGNATURE_HEADER,
  RPC_LEASE_TIMESTAMP_HEADER,
  signLeaseRequest,
  type LeaseDenialReason,
  type LeaseRecord,
} from "./rpc-lease-broker.ts";
import {
  loadRpcPoolConfig,
  readRpcLeaseSecret,
  type RpcPoolChain,
  type RpcPoolConfig,
  type RpcPoolProvider,
  type RpcPriority,
} from "./rpc-pool-config.ts";
import { getRuntimeStorageRoot } from "./runtime-storage.ts";

export type LeaseFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type CachedLease = {
  lease: LeaseRecord;
  usedUnits: number;
  calls: number;
  failures: number;
  limited: number;
  reportedUsedUnits: number;
  reportedCalls: number;
  reportedFailures: number;
  reportedLimited: number;
};

export type EnsureLeaseResult =
  | { ok: true; lease: LeaseRecord }
  | {
      ok: false;
      brokerUnreachable: boolean;
      authError?: boolean;
      reason: LeaseDenialReason | "broker_unreachable" | "broker_auth_error";
      rejections?: Record<string, string>;
    };

export type RpcLeaseClientOptions = {
  clientId: string;
  env?: EnvLike;
  fetchImpl?: LeaseFetchLike;
  clock?: () => number;
  /** Optional direct in-process broker DB (for local mode or integration tests without HTTP). */
  localDb?: DatabaseSync;
  /** Runtime root passed to localDb broker mode for reading rpc-blockpi.json. */
  runtimeRoot?: string;
  config?: RpcPoolConfig;
};

export class RpcLeaseClient {
  readonly clientId: string;
  private env: EnvLike;
  private fetchImpl: LeaseFetchLike;
  private clock: () => number;
  private localDb: DatabaseSync | null;
  private ownsLocalDb = false;
  private runtimeRoot: string;
  private config: RpcPoolConfig;
  private secret: string | null;
  private cache = new Map<string, CachedLease>();
  private brokerDownUntilMs = 0;
  private lastBrokerError: string | null = null;

  constructor(options: RpcLeaseClientOptions) {
    this.clientId = options.clientId;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? Date.now;
    this.config = options.config ?? loadRpcPoolConfig(this.env);
    this.runtimeRoot = options.runtimeRoot ?? getRuntimeStorageRoot(this.env);
    this.secret = readRpcLeaseSecret(this.env);
    if (options.localDb) {
      this.localDb = options.localDb;
    } else if (this.config.mode === "local" || (!this.config.leaseUrl && this.env.RPC_LEASE_LOCAL_DB === "true")) {
      this.localDb = openRpcLeaseDb();
      this.ownsLocalDb = true;
    } else {
      this.localDb = null;
    }
  }

  get brokerUnreachableUntilMs(): number {
    return this.brokerDownUntilMs;
  }

  get lastError(): string | null {
    return this.lastBrokerError;
  }

  private cacheKey(provider: RpcPoolProvider, chain: RpcPoolChain, priority: RpcPriority): string {
    return `${provider}:${chain}:${priority}`;
  }

  private async send(payload: Record<string, unknown>): Promise<
    | { ok: true; status: number; body: Record<string, unknown> }
    | { ok: false; unreachable: boolean; authError?: boolean; reason: string }
  > {
    const nowMs = this.clock();
    const body = JSON.stringify(payload);

    if (this.localDb) {
      try {
        const res = handleLeaseCommand({
          db: this.localDb,
          body,
          nowMs,
          root: this.runtimeRoot,
          env: this.env,
        });
        return { ok: true, status: res.status, body: res.body };
      } catch {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = "local broker error";
        return { ok: false, unreachable: true, reason: "local broker error" };
      }
    }

    const url = this.config.leaseUrl;
    const secret = this.secret;
    if (!url || !secret) {
      this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
      this.lastBrokerError = !url ? "RPC_LEASE_URL not set" : "RPC_LEASE_SECRET missing";
      return { ok: false, unreachable: true, reason: this.lastBrokerError };
    }

    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [RPC_LEASE_TIMESTAMP_HEADER]: String(nowMs),
          [RPC_LEASE_SIGNATURE_HEADER]: signLeaseRequest(secret, nowMs, body),
        },
        body,
        signal: AbortSignal.timeout(this.config.leaseRequestTimeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = `lease broker HTTP ${res.status}`;
        return { ok: false, unreachable: true, authError: true, reason: this.lastBrokerError };
      }
      if (res.status === 503 || res.status >= 500) {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = `lease broker HTTP ${res.status}`;
        return { ok: false, unreachable: true, reason: this.lastBrokerError };
      }
      const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !parsed || typeof parsed !== "object") {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = `lease broker HTTP ${res.status}`;
        return { ok: false, unreachable: true, reason: this.lastBrokerError };
      }
      this.brokerDownUntilMs = 0;
      this.lastBrokerError = null;
      return { ok: true, status: res.status, body: parsed };
    } catch {
      this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
      this.lastBrokerError = "lease broker unreachable";
      return { ok: false, unreachable: true, reason: this.lastBrokerError };
    }
  }

  /** Find a cached active lease or acquire a fresh one from the broker for the first eligible provider. */
  async ensureLease(input: {
    chain: RpcPoolChain;
    priority: RpcPriority;
    providers: readonly RpcPoolProvider[];
    minUnits: number;
    requestedUnits?: number;
  }): Promise<EnsureLeaseResult> {
    const nowMs = this.clock();

    // 1. Check cached active leases in routing priority order
    for (const provider of input.providers) {
      const key = this.cacheKey(provider, input.chain, input.priority);
      const entry = this.cache.get(key);
      if (!entry) continue;
      if (entry.lease.expiresAtMs <= nowMs + 5_000) {
        this.cache.delete(key);
        continue;
      }
      const remaining = entry.lease.grantedUnits - entry.usedUnits;
      if (remaining >= input.minUnits) {
        return { ok: true, lease: entry.lease };
      }
      // Lease almost exhausted: flush/release before acquiring fresh units
      await this.releaseKey(key);
    }

    // 2. Respect local broker-unreachable circuit breaker
    if (this.brokerDownUntilMs > nowMs) {
      return {
        ok: false,
        brokerUnreachable: true,
        reason: "broker_unreachable",
      };
    }

    // 3. Request new lease from control plane
    const firstPolicy = this.config.providers[input.providers[0]];
    const defaultBatch = firstPolicy
      ? Math.max(input.minUnits, Math.min(firstPolicy.maxLeaseUnits[input.priority], input.minUnits * 20))
      : Math.max(input.minUnits, 1_000);
    const requestedUnits = Math.max(input.minUnits, input.requestedUnits ?? defaultBatch);

    const response = await this.send({
      action: "acquire",
      clientId: this.clientId,
      providers: [...input.providers],
      chain: input.chain,
      priority: input.priority,
      requestedUnits,
    });

    if (!response.ok) {
      return {
        ok: false,
        brokerUnreachable: true,
        authError: response.authError,
        reason: response.authError ? "broker_auth_error" : "broker_unreachable",
      };
    }

    if (response.body.granted === true && response.body.lease && typeof response.body.lease === "object") {
      const lease = response.body.lease as LeaseRecord;
      const key = this.cacheKey(lease.provider, lease.chain, lease.priority);
      this.cache.set(key, {
        lease,
        usedUnits: 0,
        calls: 0,
        failures: 0,
        limited: 0,
        reportedUsedUnits: 0,
        reportedCalls: 0,
        reportedFailures: 0,
        reportedLimited: 0,
      });
      return { ok: true, lease };
    }

    return {
      ok: false,
      brokerUnreachable: false,
      reason: (response.body.reason as LeaseDenialReason) ?? "no_eligible_provider",
      rejections:
        response.body.rejections && typeof response.body.rejections === "object"
          ? (response.body.rejections as Record<string, string>)
          : undefined,
    };
  }

  /** Record actual units/outcome against a cached lease; immediately notifies broker on 429/rate-limit. */
  async recordUsage(
    lease: LeaseRecord,
    delta: {
      units: number;
      calls?: number;
      failures?: number;
      limited?: number;
      rateLimited?: boolean;
      errorReason?: string;
    },
  ): Promise<void> {
    const key = this.cacheKey(lease.provider, lease.chain, lease.priority);
    const entry = this.cache.get(key);
    if (!entry || entry.lease.leaseId !== lease.leaseId) return;

    entry.usedUnits += Math.max(0, delta.units);
    entry.calls += Math.max(0, delta.calls ?? 1);
    entry.failures += Math.max(0, delta.failures ?? 0);
    entry.limited += Math.max(0, delta.limited ?? (delta.rateLimited ? 1 : 0));

    const remaining = entry.lease.grantedUnits - entry.usedUnits;
    const lowHeadroom = remaining <= Math.floor(entry.lease.grantedUnits * 0.2);

    if (delta.rateLimited) {
      // Immediately report 429 to broker so shared circuit breaker protects all machines, then drop local cache.
      await this.reportEntry(entry, true, true, delta.errorReason);
      this.cache.delete(key);
      return;
    }

    if (lowHeadroom && this.brokerDownUntilMs <= this.clock()) {
      await this.reportEntry(entry, false, false);
    }
  }

  private async reportEntry(
    entry: CachedLease,
    release: boolean,
    rateLimited: boolean,
    errorReason?: string,
  ): Promise<void> {
    if (
      !release &&
      !rateLimited &&
      entry.usedUnits === entry.reportedUsedUnits &&
      entry.calls === entry.reportedCalls &&
      entry.failures === entry.reportedFailures &&
      entry.limited === entry.reportedLimited
    ) {
      return;
    }
    const res = await this.send({
      action: release ? "release" : "report",
      leaseId: entry.lease.leaseId,
      clientId: this.clientId,
      usedUnits: entry.usedUnits,
      calls: entry.calls,
      failures: entry.failures,
      limited: entry.limited,
      rateLimited,
      ...(errorReason ? { errorReason } : {}),
    });
    if (res.ok) {
      entry.reportedUsedUnits = entry.usedUnits;
      entry.reportedCalls = entry.calls;
      entry.reportedFailures = entry.failures;
      entry.reportedLimited = entry.limited;
    }
  }

  private async releaseKey(key: string): Promise<void> {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    await this.reportEntry(entry, true, false);
  }

  /** Flush usage and release all active leases back to the broker so unused units are immediately available. */
  async releaseAll(): Promise<void> {
    const keys = [...this.cache.keys()];
    for (const key of keys) {
      await this.releaseKey(key);
    }
  }

  close(): void {
    if (this.ownsLocalDb && this.localDb) {
      try {
        this.localDb.close();
      } catch {
        /* ignore */
      }
      this.localDb = null;
      this.ownsLocalDb = false;
    }
  }
}
