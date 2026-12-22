// Client-side Quota Lease Manager for Plan A (both HK local workers and Orca scanner).
// Talks to POST /api/rpc-quota/lease with dedicated HMAC-SHA256 signing (or directly to local SQLite in local mode).
// Uses relative local TTL (immune to cross-machine clock skew), flushes usage before evicting expiring leases,
// prices each candidate provider strictly in its own unit, and avoids tripping cooldown on 400/404 client responses.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EnvLike } from "./important-push-types.ts";
import {
  handleLeaseCommand,
  openRpcLeaseDb,
  rpcLeaseDbPath,
  RPC_LEASE_SIGNATURE_HEADER,
  RPC_LEASE_TIMESTAMP_HEADER,
  signLeaseRequest,
  type LeaseDenialReason,
  type LeaseRecord,
} from "./rpc-lease-broker.ts";
import {
  estimatePoolUnits,
  loadRpcPoolConfig,
  readRpcLeaseSecret,
  type RpcPoolChain,
  type RpcPoolConfig,
  type RpcPoolProvider,
  type RpcPriority,
} from "./rpc-pool-config.ts";
import { getRuntimeStorageRoot } from "./runtime-storage.ts";

export type LeaseFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const EXPIRY_FLUSH_MARGIN_MS = 10_000;
/** Upper bound on cache/acquire rounds inside one ensureLease call (each round either returns or awaits an acquire). */
const MAX_ENSURE_ROUNDS = 64;
/** Finished leases are forgotten this long after their local expiry (late reports are no longer expected). */
const FINISHED_LEASE_MEMORY_MS = 10 * 60_000;

type CachedLease = {
  lease: LeaseRecord;
  /** Local-clock expiry computed from server relative TTL (immune to cross-machine clock skew). */
  localExpiresAtMs: number;
  usedUnits: number;
  /**
   * Units promised to calls that hold this lease but have not recorded their usage yet. Concurrent callers sharing
   * one lease each reserve their own units, so together they can never spend more than the lease grants.
   */
  reservedUnits: number;
  calls: number;
  failures: number;
  limited: number;
  reportedUsedUnits: number;
  reportedCalls: number;
  reportedFailures: number;
  reportedLimited: number;
  /** Removed from the cache (replaced, exhausted, near expiry or rate limited); released once reservations settle. */
  retired: boolean;
  /** A release was sent to the broker; any later usage is sent as a plain report against the same lease. */
  released: boolean;
  /** Rate-limit signal still to be delivered with the final release. */
  pendingRateLimit: boolean;
  pendingErrorReason?: string;
};

export type EnsureLeaseResult =
  | { ok: true; lease: LeaseRecord; reservedUnits: number }
  | {
      ok: false;
      brokerUnreachable: boolean;
      authError?: boolean;
      reason: LeaseDenialReason | "broker_unreachable" | "broker_auth_error";
      rejections?: Record<string, string>;
    };

type EnsureLeaseInput = {
  chain: RpcPoolChain;
  priority: RpcPriority;
  providers: readonly RpcPoolProvider[];
  methods?: readonly string[];
  minUnits?: number;
  minUnitsByProvider?: Partial<Record<RpcPoolProvider, number>>;
  requestedUnits?: number;
  requestedUnitsByProvider?: Partial<Record<RpcPoolProvider, number>>;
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
  /** Every lease this client still owes a report or release for, by lease id (cached and retired alike). */
  private leases = new Map<string, CachedLease>();
  /** One broker acquire per (chain, priority, provider list) at a time; concurrent callers wait for it. */
  private inflight = new Map<string, Promise<EnsureLeaseResult>>();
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
    } else if (
      this.config.mode === "local" ||
      (!this.config.leaseUrl && this.env.RPC_LEASE_LOCAL_DB === "true")
    ) {
      // Local mode keeps the ledger under this client's own runtime root (not the process-wide default).
      this.localDb = openRpcLeaseDb(rpcLeaseDbPath(this.runtimeRoot));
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

  /** Units on a currently cached lease that are neither used nor reserved by an in-flight call (0 if retired). */
  remainingUnits(lease: LeaseRecord): number {
    const entry = this.liveEntry(lease);
    return entry ? Math.max(0, entry.lease.grantedUnits - entry.usedUnits - entry.reservedUnits) : 0;
  }

  /**
   * Reserve `units` more on a lease the caller already holds (e.g. the next segment of a split eth_getLogs).
   * Returns false when the lease cannot cover them; the caller must then get a fresh lease from ensureLease.
   */
  reserve(lease: LeaseRecord, units: number): boolean {
    const entry = this.liveEntry(lease);
    const need = Math.max(0, units);
    if (!entry || entry.lease.grantedUnits - entry.usedUnits - entry.reservedUnits < need) return false;
    entry.reservedUnits += need;
    return true;
  }

  /** Give back a reservation whose call never reached the provider (no usage to record). */
  async unreserve(lease: LeaseRecord, units: number): Promise<void> {
    const entry = this.leases.get(lease.leaseId);
    if (!entry) return;
    entry.reservedUnits = Math.max(0, entry.reservedUnits - Math.max(0, units));
    if (entry.retired && entry.reservedUnits === 0 && !entry.released) await this.finishEntry(entry);
  }

  /** Lease counts reserved but not yet recorded (tests and diagnostics). */
  reservedUnitsFor(lease: LeaseRecord): number {
    return this.leases.get(lease.leaseId)?.reservedUnits ?? 0;
  }

  private liveEntry(lease: LeaseRecord): CachedLease | null {
    const entry = this.cache.get(this.cacheKey(lease.provider, lease.chain, lease.priority));
    if (!entry || entry.retired || entry.lease.leaseId !== lease.leaseId) return null;
    if (entry.localExpiresAtMs <= this.clock() + EXPIRY_FLUSH_MARGIN_MS) return null;
    return entry;
  }

  private async send(payload: Record<string, unknown>): Promise<
    | { ok: true; status: number; body: Record<string, unknown> }
    | { ok: false; unreachable: boolean; status?: number; authError?: boolean; reason: string }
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
        if (res.status === 400 || res.status === 404) {
          return {
            ok: false,
            unreachable: false,
            status: res.status,
            reason: typeof res.body.error === "string" ? res.body.error : `HTTP ${res.status}`,
          };
        }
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
        return { ok: false, unreachable: true, status: res.status, authError: true, reason: this.lastBrokerError };
      }
      // P2-3: 400/404 (e.g. lease cleaned up or DB rebuilt) is a client/lease state error, NOT broker unavailability!
      if (res.status === 400 || res.status === 404) {
        const parsedErr = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        return {
          ok: false,
          unreachable: false,
          status: res.status,
          reason: typeof parsedErr?.error === "string" ? parsedErr.error : `lease broker HTTP ${res.status}`,
        };
      }
      if (res.status === 503 || res.status >= 500) {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = `lease broker HTTP ${res.status}`;
        return { ok: false, unreachable: true, status: res.status, reason: this.lastBrokerError };
      }
      const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !parsed || typeof parsed !== "object") {
        this.brokerDownUntilMs = nowMs + this.config.brokerUnavailableCooldownMs;
        this.lastBrokerError = `lease broker HTTP ${res.status}`;
        return { ok: false, unreachable: true, status: res.status, reason: this.lastBrokerError };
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

  /**
   * Find a cached active lease or acquire a fresh one from the broker for the first eligible provider, and reserve the
   * caller's units on it. Each candidate provider is priced strictly in its own unit (never comparing Ankr Credits
   * with dRPC CU).
   *
   * PM #95: concurrent callers for the same chain, priority and provider list share ONE broker acquire (single
   * flight) instead of each acquiring a lease and overwriting the others in the cache; overwritten leases used to
   * expire unreleased and lose their usage reports. Each caller then reserves its own units on the shared lease, and
   * a lease that is replaced, exhausted or near expiry is released (with its usage) once its in-flight calls settle.
   */
  async ensureLease(input: EnsureLeaseInput): Promise<EnsureLeaseResult> {
    const { minUnitsByProvider, requestedUnitsByProvider } = this.priceInput(input);
    const flightKey = `${input.chain}:${input.priority}:${input.providers.join(",")}`;

    for (let round = 0; round < MAX_ENSURE_ROUNDS; round++) {
      // 1. Cached leases in routing priority order (synchronous check-and-reserve: no await between them).
      const { hit, retired } = this.takeCached(input, minUnitsByProvider);
      for (const entry of retired) await this.retireEntry(entry);
      if (hit) return hit;

      // 2. Another caller is already acquiring for this key: wait for it, then re-check the cache.
      const pending = this.inflight.get(flightKey);
      if (pending) {
        const shared = await pending;
        if (!shared.ok) return shared;
        continue;
      }

      // 3. Respect local broker-unreachable circuit breaker.
      if (this.brokerDownUntilMs > this.clock()) {
        return { ok: false, brokerUnreachable: true, reason: "broker_unreachable" };
      }

      // 4. Acquire (this caller's units are reserved on the new lease before anyone else can see it).
      const own = this.acquire(input, minUnitsByProvider, requestedUnitsByProvider);
      const shared: Promise<EnsureLeaseResult> = own.then((r) => (r.ok ? { ...r, reservedUnits: 0 } : r));
      shared.catch(() => undefined); // waiters see the rejection; with no waiter it must not go unhandled
      this.inflight.set(flightKey, shared);
      try {
        return await own;
      } finally {
        if (this.inflight.get(flightKey) === shared) this.inflight.delete(flightKey);
      }
    }
    return { ok: false, brokerUnreachable: false, reason: "quota_exhausted" };
  }

  private priceInput(input: EnsureLeaseInput) {
    const minUnitsByProvider: Partial<Record<RpcPoolProvider, number>> = {};
    const requestedUnitsByProvider: Partial<Record<RpcPoolProvider, number>> = {};
    for (const provider of input.providers) {
      const minForProvider =
        input.minUnitsByProvider?.[provider] ??
        (input.methods?.length ? estimatePoolUnits(provider, input.methods) : input.minUnits ?? 1);
      const policy = this.config.providers[provider];
      const defaultBatch = policy
        ? Math.max(minForProvider, Math.min(policy.maxLeaseUnits[input.priority], minForProvider * 20))
        : Math.max(minForProvider, 1_000);
      const reqForProvider = Math.max(
        minForProvider,
        input.requestedUnitsByProvider?.[provider] ?? input.requestedUnits ?? defaultBatch,
      );
      minUnitsByProvider[provider] = minForProvider;
      requestedUnitsByProvider[provider] = reqForProvider;
    }
    return { minUnitsByProvider, requestedUnitsByProvider };
  }

  private takeCached(
    input: EnsureLeaseInput,
    minUnitsByProvider: Partial<Record<RpcPoolProvider, number>>,
  ): { hit: EnsureLeaseResult | null; retired: CachedLease[] } {
    const nowMs = this.clock();
    const retired: CachedLease[] = [];
    this.forgetFinished(nowMs);
    for (const provider of input.providers) {
      const key = this.cacheKey(provider, input.chain, input.priority);
      const entry = this.cache.get(key);
      if (!entry) continue;
      // P0-2: Flush unreported usage BEFORE evicting a near-expired lease (never silently drop consumed units!).
      if (entry.localExpiresAtMs <= nowMs + EXPIRY_FLUSH_MARGIN_MS) {
        this.detach(entry);
        retired.push(entry);
        continue;
      }
      const needed = minUnitsByProvider[provider] ?? 1;
      const free = entry.lease.grantedUnits - entry.usedUnits - entry.reservedUnits;
      if (free >= needed) {
        entry.reservedUnits += needed;
        return { hit: { ok: true, lease: entry.lease, reservedUnits: needed }, retired };
      }
      // Fully used (or fully promised): retire it; it is released with its usage once in-flight calls settle.
      this.detach(entry);
      retired.push(entry);
    }
    return { hit: null, retired };
  }

  private async acquire(
    input: EnsureLeaseInput,
    minUnitsByProvider: Partial<Record<RpcPoolProvider, number>>,
    requestedUnitsByProvider: Partial<Record<RpcPoolProvider, number>>,
  ): Promise<EnsureLeaseResult> {
    // Request new lease from control plane (with per-provider units + replay-protection requestId)
    const firstProvider = input.providers[0];
    const requestId = `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const sentAtMs = this.clock();
    const response = await this.send({
      action: "acquire",
      requestId,
      clientId: this.clientId,
      providers: [...input.providers],
      chain: input.chain,
      priority: input.priority,
      requestedUnits: requestedUnitsByProvider[firstProvider] ?? 1,
      requestedUnitsByProvider,
      minUnits: minUnitsByProvider[firstProvider] ?? 1,
      minUnitsByProvider,
    });

    if (!response.ok) {
      if (response.unreachable) {
        return {
          ok: false,
          brokerUnreachable: true,
          authError: response.authError,
          reason: response.authError ? "broker_auth_error" : "broker_unreachable",
        };
      }
      return { ok: false, brokerUnreachable: false, reason: "no_eligible_provider" };
    }

    if (response.body.granted === true && response.body.lease && typeof response.body.lease === "object") {
      const lease = response.body.lease as LeaseRecord;
      const neededForGranted = minUnitsByProvider[lease.provider] ?? 1;
      const relativeTtlMs =
        typeof response.body.ttlMs === "number" && Number.isFinite(response.body.ttlMs)
          ? Math.max(0, response.body.ttlMs)
          : Math.max(0, lease.expiresAtMs - lease.issuedAtMs);
      // P0-2: Compute expiry on the client's own clock using relative TTL so cross-machine clock skew never breaks caching.
      const localExpiresAtMs = sentAtMs + relativeTtlMs;
      const key = this.cacheKey(lease.provider, lease.chain, lease.priority);
      const enough = lease.grantedUnits >= neededForGranted;
      const entry: CachedLease = {
        lease,
        localExpiresAtMs,
        usedUnits: 0,
        reservedUnits: enough ? neededForGranted : 0,
        calls: 0,
        failures: 0,
        limited: 0,
        reportedUsedUnits: 0,
        reportedCalls: 0,
        reportedFailures: 0,
        reportedLimited: 0,
        retired: false,
        released: false,
        pendingRateLimit: false,
      };
      this.leases.set(lease.leaseId, entry);
      // Never overwrite a cached lease silently: retire the previous one (released with its usage).
      const previous = this.cache.get(key);
      this.cache.set(key, entry);
      if (previous && previous !== entry) {
        previous.retired = true;
        await this.retireEntry(previous);
      }
      if (!enough) {
        this.detach(entry);
        await this.retireEntry(entry);
        return { ok: false, brokerUnreachable: false, reason: "quota_exhausted" };
      }
      return { ok: true, lease, reservedUnits: neededForGranted };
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

  /** Take an entry out of the cache (it stays in `leases` until released and settled). */
  private detach(entry: CachedLease): void {
    entry.retired = true;
    const key = this.cacheKey(entry.lease.provider, entry.lease.chain, entry.lease.priority);
    if (this.cache.get(key) === entry) this.cache.delete(key);
  }

  /**
   * Release a retired entry now if no call still holds a reservation on it. Otherwise flush its usage right away and
   * let the last settling call (or releaseAll) release it. A lease about to expire is released now in any case: the
   * broker would reclaim it within seconds, and usage recorded later is still sent as a report on the same lease.
   */
  private async retireEntry(entry: CachedLease): Promise<void> {
    if (entry.released) return;
    if (entry.reservedUnits === 0 || entry.localExpiresAtMs <= this.clock() + EXPIRY_FLUSH_MARGIN_MS) {
      await this.finishEntry(entry);
      return;
    }
    await this.reportEntry(entry, false, false);
  }

  private async finishEntry(entry: CachedLease): Promise<void> {
    if (entry.released) return;
    entry.released = true;
    const rateLimited = entry.pendingRateLimit;
    entry.pendingRateLimit = false;
    await this.reportEntry(entry, true, rateLimited, entry.pendingErrorReason);
  }

  private forgetFinished(nowMs: number): void {
    for (const [id, entry] of this.leases) {
      if (
        entry.released &&
        entry.reservedUnits === 0 &&
        entry.localExpiresAtMs + FINISHED_LEASE_MEMORY_MS < nowMs
      ) {
        this.leases.delete(id);
      }
    }
  }

  /**
   * Record actual units/outcome against a lease this client handed out, and settle the caller's reservation (the
   * recorded units are the units that were reserved for the call). Usage on a lease that was meanwhile replaced or
   * released is still reported to the broker, never dropped. A rate limit is reported to the broker immediately.
   */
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
    const entry = this.leases.get(lease.leaseId);
    if (!entry) return;

    const units = Math.max(0, delta.units);
    entry.usedUnits += units;
    entry.reservedUnits = Math.max(0, entry.reservedUnits - units);
    entry.calls += Math.max(0, delta.calls ?? 1);
    entry.failures += Math.max(0, delta.failures ?? 0);
    entry.limited += Math.max(0, delta.limited ?? (delta.rateLimited ? 1 : 0));

    if (delta.rateLimited) {
      // Immediately report 429 to broker so shared circuit breaker protects all machines, then stop using the lease.
      this.detach(entry);
      if (entry.released || entry.reservedUnits > 0) {
        await this.reportEntry(entry, false, true, delta.errorReason);
      } else {
        entry.pendingRateLimit = true;
        entry.pendingErrorReason = delta.errorReason;
        await this.finishEntry(entry);
      }
      return;
    }

    if (entry.released) {
      // Late usage on a lease already released (e.g. by releaseAll while a call was in flight).
      await this.reportEntry(entry, false, false);
      return;
    }
    if (entry.retired) {
      if (entry.reservedUnits === 0) await this.finishEntry(entry);
      return;
    }

    const remaining = entry.lease.grantedUnits - entry.usedUnits;
    const lowHeadroom = remaining <= Math.floor(entry.lease.grantedUnits * 0.2);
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
    } else if (res.status === 404) {
      // P2-3: Stale lease ID on broker -> remove from local cache without tripping broker cooldown.
      this.detach(entry);
    }
  }

  /**
   * Flush usage and release every lease back to the broker so unused units are immediately available. Called at the
   * end of a cycle; usage that a straggling call records afterwards is still sent as a report on the released lease.
   */
  async releaseAll(): Promise<void> {
    for (const entry of [...this.leases.values()]) {
      this.detach(entry);
      await this.finishEntry(entry);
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
