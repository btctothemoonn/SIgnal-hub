// Shared RPC pool configuration for Step 2 (Plan A: centralized lease broker + direct upstream data plane).
// Supports BlockPI (RU), Ankr (Credits), dRPC (CU, 100-block getLogs cap) and PublicNode (calls, unbounded).
// Never hardcodes immutable plan caps: every cap, watermark and reserve multiplier can be adjusted via env or
// ~/.config/signal-hub/rpc-pool.json, and BlockPI dynamically tightens from rpc-blockpi.json samples/expiry.
// Secrets and API keys are read from env or key files only and must NEVER be written to SQLite, logs or API JSON.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnvLike } from "./important-push-types.ts";

export const RPC_POOL_PROVIDERS = ["blockpi", "ankr", "drpc", "publicnode"] as const;
export type RpcPoolProvider = (typeof RPC_POOL_PROVIDERS)[number];

export const RPC_POOL_CHAINS = ["bsc", "ethereum", "base"] as const;
export type RpcPoolChain = (typeof RPC_POOL_CHAINS)[number];

export const RPC_PRIORITIES = ["P0", "P1", "P2"] as const;
export type RpcPriority = (typeof RPC_PRIORITIES)[number];

export type RpcProviderUnit = "RU" | "Credits" | "CU" | "calls";
export type RpcPoolMode = "off" | "lease" | "local";

export type RpcProviderPolicy = {
  provider: RpcPoolProvider;
  label: string;
  unit: RpcProviderUnit;
  /** Configured monthly cap in provider's own unit (null = unbounded, e.g. PublicNode). Never added across units. */
  monthlyCap: number | null;
  /** Cap to tighten to if a time-limited promotional/free tier expires (e.g. BlockPI bonus expiry). */
  postExpiryCap: number | null;
  /** Optional informational RPS ceiling. */
  maxRps: number | null;
  /** Hard per-call eth_getLogs block span limit enforced by the client (dRPC = 100). */
  maxGetLogsRange: number;
  /** Minimum pool-allocatable remaining % required to admit P1 / P2 leases. */
  p1MinRemainingPct: number;
  p2MinRemainingPct: number;
  /** Maximum units granted in a single lease per priority tier so no single worker locks the pool. */
  maxLeaseUnits: Record<RpcPriority, number>;
  /** Default and max lease TTL (ms). */
  defaultLeaseTtlMs: number;
  maxLeaseTtlMs: number;
  /** Optional daily budget ceiling per priority tier (in provider's own unit). */
  dailyPriorityCap?: Partial<Record<RpcPriority, number>>;
  /**
   * Hard daily ceiling in the provider's own unit (UTC day), enforced by the broker on top of the monthly cap
   * (null = no daily ceiling). dRPC defaults to 90% of the monthly cap spread over 31 days.
   */
  dailyCap: number | null;
  /** Minimum spacing between two upstream HTTP attempts to this provider from one process (0 = no pacing). */
  minIntervalMs: number;
  /** Shared breaker cooldown after an explicit rate limit (429 / provider rate-limit code). */
  rateLimitCooldownMs: number | null;
  /** Optional informational renewal/expiry date label (ISO date). */
  planNote: string | null;
  archiveCapable: boolean;
};

export type BtwShadowReservePolicy = {
  /** Multiplier applied to measured btw-shadow daily RU usage (default 2.0). */
  multiplier: number;
  /** Safe default daily RU assumed when btw-shadow sample is missing or zero (multiplied by `multiplier`). */
  fallbackDailyRu: number;
  /** Optional explicit minimum RU floor (default 0). */
  minReserveRu: number;
};

export type RpcPoolConfig = {
  mode: RpcPoolMode;
  leaseUrl: string | null;
  providers: Record<RpcPoolProvider, RpcProviderPolicy>;
  btwReserve: BtwShadowReservePolicy;
  routing: Record<`${RpcPoolChain}:${"live" | "archive"}`, RpcPoolProvider[]>;
  liveWindowBlocks: Record<RpcPoolChain, LiveWindow>;
  breakerCooldownMs: number;
  breakerFailureThreshold: number;
  brokerUnavailableCooldownMs: number;
  leaseRequestTimeoutMs: number;
};

export const DRPC_MAX_GETLOGS_RANGE = 100;
export const BLOCKPI_DEFAULT_MONTHLY_CAP = 50_000_000;
export const ANKR_DEFAULT_MONTHLY_CAP = 200_000_000;
export const DRPC_DEFAULT_MONTHLY_CAP = 50_000_000;
/** Share of the dRPC monthly cap that the daily ceiling may spread over a 31-day month (10% headroom). */
export const DRPC_DAILY_CAP_SHARE = 0.9;
export const DRPC_DEFAULT_MIN_INTERVAL_MS = 1_000;
export const PUBLICNODE_RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;

/** dRPC daily ceiling: floor(monthlyCap × 0.9 / 31), so 31 full days still stay ≤ 90% of the monthly cap. */
export function drpcDailyCapFor(monthlyCap: number | null): number | null {
  if (monthlyCap == null) return null;
  return Math.max(1, Math.floor((monthlyCap * DRPC_DAILY_CAP_SHARE) / 31));
}

/**
 * Providers that must never serve historical (archive) reads on a chain. dRPC's free tier answers BSC history with
 * code 19 "Temporary internal error" (1 day back) or code 27 "Unknown state" (30 days back): PM test 2026-12-22.
 */
export const ARCHIVE_UNSUPPORTED: Partial<Record<RpcPoolProvider, readonly RpcPoolChain[]>> = {
  drpc: ["bsc"],
};

/**
 * How far behind the head (in blocks) PublicNode still serves a read on each chain. Older reads are "archive" and are
 * routed to the archive providers from the start. Measured 2026-12-22 against the keyless PublicNode endpoints:
 * - BSC: logs, headers and eth_call fine at 8,000 blocks (~1 h); "Archive requests require a personal token" at
 *   ~16,000 blocks (2 h) and beyond.
 * - Ethereum: logs fine at 7,200 blocks (24 h), refused at 50,400 (7 d); state (eth_call) fine at 64, refused at 127.
 * - Base: logs and eth_call fine at 1,296,000 blocks (2026-12-22); PM #95 base-route (2026-12-25): logs fine at
 *   3,024,000 blocks, headers and eth_call fine at 3,024,000 and 3,100,000 blocks. Seven days of 200 ms blocks
 *   (3,024,000) is used so that only genuinely old reads go to the paid archive route; 24 h altcoin-probe windows
 *   (432,000 blocks) stay on the free node. The earlier 302,400 was seven days of 2 s blocks: Base has produced a
 *   block every 200 ms for a while, so that window was only 16.8 h and every 24 h read became "archive".
 * A read that PublicNode still refuses as historical fails over to the archive route anyway (see RpcPoolClient).
 */
export type LiveWindow = { logs: number; state: number };
export const DEFAULT_LIVE_WINDOW_BLOCKS: Record<RpcPoolChain, LiveWindow> = {
  bsc: { logs: 6_000, state: 6_000 },
  ethereum: { logs: 9_000, state: 64 },
  base: { logs: 3_024_000, state: 3_024_000 },
};

/**
 * Typical block interval per chain (ms), the one definition used by every reader (altcoin-probe, onchain-scan, RPC
 * pool). Measured 2026-12-25 against the keyless PublicNode endpoints from block timestamps: Base 432,000 blocks =
 * 86,400 s (200 ms; it was 2 s until Base shortened its block time), BSC ~450 ms, Ethereum 12 s. Use it only as a
 * first guess: anything that must be exact (a window start by time) measures the chain's actual timestamps.
 */
export const CHAIN_BLOCK_MS: Record<RpcPoolChain, number> = { bsc: 450, ethereum: 12_000, base: 200 };

export const PUBLICNODE_URLS: Record<RpcPoolChain, string> = {
  bsc: "https://bsc-rpc.publicnode.com",
  ethereum: "https://ethereum-rpc.publicnode.com",
  base: "https://base-rpc.publicnode.com",
};

const ANKR_CHAIN_SLUG: Record<RpcPoolChain, string> = {
  bsc: "bsc",
  ethereum: "eth",
  base: "base",
};

const DRPC_NETWORK_SLUG: Record<RpcPoolChain, string> = {
  bsc: "bsc",
  ethereum: "ethereum",
  base: "base",
};

// Estimated per-method weights strictly within each provider's own unit. Never compared or summed across providers.
const BLOCKPI_METHOD_RU: Record<string, number> = {
  eth_blockNumber: 15,
  eth_chainId: 10,
  eth_call: 20,
  eth_getBalance: 20,
  eth_getCode: 20,
  eth_getTransactionCount: 20,
  eth_getBlockByNumber: 20,
  eth_getLogs: 75,
};
const BLOCKPI_DEFAULT_RU = 20;

const ANKR_CREDITS_PER_ITEM = 200;

const DRPC_METHOD_CU: Record<string, number> = {
  eth_blockNumber: 20,
  eth_chainId: 10,
  eth_call: 20,
  eth_getBalance: 20,
  eth_getCode: 20,
  eth_getTransactionCount: 20,
  eth_getBlockByNumber: 20,
  eth_getLogs: 60,
};
const DRPC_DEFAULT_CU = 20;

export function estimatePoolUnits(provider: RpcPoolProvider, methods: string | readonly string[]): number {
  const list = typeof methods === "string" ? [methods] : methods;
  const items = Math.max(1, list.length);
  if (provider === "ankr") return items * ANKR_CREDITS_PER_ITEM;
  if (provider === "blockpi") {
    return list.length
      ? list.reduce((sum, m) => sum + (BLOCKPI_METHOD_RU[m] ?? BLOCKPI_DEFAULT_RU), 0)
      : BLOCKPI_DEFAULT_RU;
  }
  if (provider === "drpc") {
    return list.length
      ? list.reduce((sum, m) => sum + (DRPC_METHOD_CU[m] ?? DRPC_DEFAULT_CU), 0)
      : DRPC_DEFAULT_CU;
  }
  return items;
}

export function isRpcPoolProvider(value: unknown): value is RpcPoolProvider {
  return typeof value === "string" && (RPC_POOL_PROVIDERS as readonly string[]).includes(value);
}

export function isRpcPriority(value: unknown): value is RpcPriority {
  return typeof value === "string" && (RPC_PRIORITIES as readonly string[]).includes(value);
}

export function isRpcPoolChain(value: unknown): value is RpcPoolChain {
  return typeof value === "string" && (RPC_POOL_CHAINS as readonly string[]).includes(value);
}

function positiveInt(raw: string | number | undefined | null): number | null {
  if (raw == null) return null;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function nonNegativeInt(raw: string | number | undefined | null): number | null {
  if (raw == null) return null;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function positiveFloat(raw: string | number | undefined | null): number | null {
  if (raw == null) return null;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function firstLine(path: string, readFile: (p: string) => string): string | null {
  try {
    const line = readFile(path).split(/\r?\n/, 1)[0]?.trim() ?? "";
    return line || null;
  } catch {
    return null;
  }
}

function configDir(env: EnvLike): string {
  return join(env.HOME?.trim() || homedir(), ".config", "signal-hub");
}

/** Determine whether the shared RPC pool feature flag is active. Default is "off" (zero regression). */
export function rpcPoolMode(env: EnvLike = process.env): RpcPoolMode {
  const explicit = env.RPC_POOL_MODE?.trim().toLowerCase();
  if (explicit === "lease" || explicit === "local" || explicit === "off") return explicit;
  const legacyFlag = env.RPC_LEASE_ENABLED?.trim().toLowerCase();
  if (legacyFlag === "1" || legacyFlag === "true" || legacyFlag === "on" || legacyFlag === "yes") {
    return "lease";
  }
  return "off";
}

export function isRpcPoolEnabled(env: EnvLike = process.env): boolean {
  return rpcPoolMode(env) !== "off";
}

/** Read dRPC API key from env or local file (~/.config/signal-hub/drpc-key). Never logged or returned in responses. */
export function readDrpcKey(
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  const direct = env.DRPC_API_KEY?.trim() || env.DRPC_KEY?.trim();
  if (direct && !/\s/.test(direct) && direct.length >= 8 && direct.length <= 256) return direct;
  const keyFile =
    env.RPC_DRPC_KEY_FILE?.trim() ||
    env.DRPC_KEY_FILE?.trim() ||
    env.ONCHAIN_SCAN_DRPC_KEY_FILE?.trim() ||
    join(configDir(env), "drpc-key");
  const fromFile = firstLine(keyFile, readFile);
  return fromFile && !/\s/.test(fromFile) && fromFile.length >= 8 && fromFile.length <= 256 ? fromFile : null;
}

/** Read optional Ankr API key from env or ~/.config/signal-hub/ankr-key. */
export function readAnkrKey(
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  const direct = env.RPC_ANKR_API_KEY?.trim() || env.ANKR_API_KEY?.trim();
  if (direct && !/\s/.test(direct) && direct.length >= 8 && direct.length <= 256) return direct;
  const keyFile = env.RPC_ANKR_KEY_FILE?.trim() || join(configDir(env), "ankr-key");
  const fromFile = firstLine(keyFile, readFile);
  return fromFile && !/\s/.test(fromFile) && fromFile.length >= 8 && fromFile.length <= 256 ? fromFile : null;
}

/** Read shared HMAC secret for /api/rpc-quota/lease (independent from admin cookie & ONCHAIN_SCAN_PUSH_SECRET). */
export function readRpcLeaseSecret(
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  const direct = env.RPC_LEASE_SECRET?.trim();
  if (direct && direct.length >= 32) return direct;
  const file = env.RPC_LEASE_SECRET_FILE?.trim() || join(configDir(env), "rpc-lease-secret");
  const fromFile = firstLine(file, readFile);
  return fromFile && fromFile.length >= 32 ? fromFile : null;
}

type PoolJsonOverride = {
  providers?: Partial<Record<RpcPoolProvider, Partial<RpcProviderPolicy>>>;
  btwReserve?: Partial<BtwShadowReservePolicy>;
  routing?: Partial<Record<`${RpcPoolChain}:${"live" | "archive"}`, RpcPoolProvider[]>>;
  breakerCooldownMs?: number;
  breakerFailureThreshold?: number;
};

function readPoolJsonOverride(
  env: EnvLike,
  readFile: (path: string) => string,
): PoolJsonOverride | null {
  const explicitPath = env.RPC_POOL_CONFIG_FILE?.trim();
  const path = explicitPath || join(configDir(env), "rpc-pool.json");
  try {
    const raw = readFile(path);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PoolJsonOverride)
      : null;
  } catch {
    return null;
  }
}

function defaultProviders(): Record<RpcPoolProvider, RpcProviderPolicy> {
  return {
    blockpi: {
      provider: "blockpi",
      label: "BlockPI",
      unit: "RU",
      monthlyCap: BLOCKPI_DEFAULT_MONTHLY_CAP,
      postExpiryCap: 0,
      maxRps: 20,
      maxGetLogsRange: 5_000,
      p1MinRemainingPct: 20,
      p2MinRemainingPct: 40,
      maxLeaseUnits: { P0: 250_000, P1: 150_000, P2: 100_000 },
      defaultLeaseTtlMs: 180_000,
      maxLeaseTtlMs: 300_000,
      planNote: "免费赠送档约 5,000 万 RU/月（20 req/s，约 2027-01-08 到期，按样本自动感知降档）",
      archiveCapable: true,
      dailyCap: null,
      minIntervalMs: 0,
      rateLimitCooldownMs: null,
    },
    ankr: {
      provider: "ankr",
      label: "Ankr",
      unit: "Credits",
      monthlyCap: ANKR_DEFAULT_MONTHLY_CAP,
      postExpiryCap: null,
      maxRps: 30,
      maxGetLogsRange: 5_000,
      p1MinRemainingPct: 20,
      p2MinRemainingPct: 40,
      maxLeaseUnits: { P0: 2_000_000, P1: 1_000_000, P2: 600_000 },
      defaultLeaseTtlMs: 180_000,
      maxLeaseTtlMs: 300_000,
      planNote: "Freemium 约 2 亿 Credits/月（2027-01-01 续期，可配置上限）",
      archiveCapable: true,
      dailyCap: null,
      minIntervalMs: 0,
      rateLimitCooldownMs: null,
    },
    drpc: {
      provider: "drpc",
      label: "dRPC",
      unit: "CU",
      monthlyCap: DRPC_DEFAULT_MONTHLY_CAP,
      postExpiryCap: null,
      maxRps: 25,
      maxGetLogsRange: DRPC_MAX_GETLOGS_RANGE,
      p1MinRemainingPct: 20,
      p2MinRemainingPct: 40,
      maxLeaseUnits: { P0: 500_000, P1: 300_000, P2: 200_000 },
      defaultLeaseTtlMs: 180_000,
      maxLeaseTtlMs: 300_000,
      planNote: "免费多链通用 Key（约 5,000 万 CU/月，eth_getLogs 限 100 区块/次；BSC 不作历史归档）",
      archiveCapable: true,
      dailyCap: null, // derived from monthlyCap in loadRpcPoolConfig
      minIntervalMs: DRPC_DEFAULT_MIN_INTERVAL_MS,
      rateLimitCooldownMs: null,
    },
    publicnode: {
      provider: "publicnode",
      label: "PublicNode",
      unit: "calls",
      monthlyCap: null,
      postExpiryCap: null,
      maxRps: null,
      maxGetLogsRange: 5_000,
      p1MinRemainingPct: 0,
      p2MinRemainingPct: 0,
      maxLeaseUnits: { P0: 5_000, P1: 5_000, P2: 5_000 },
      defaultLeaseTtlMs: 180_000,
      maxLeaseTtlMs: 300_000,
      planNote: "免费无配额兜底节点（不含深历史归档）",
      archiveCapable: false,
      dailyCap: null,
      minIntervalMs: 0,
      // A PublicNode 429 is usually a short burst limit: keep the shared breaker short so live traffic returns to the
      // free node quickly instead of spending paid quota for the full breaker cooldown.
      rateLimitCooldownMs: PUBLICNODE_RATE_LIMIT_COOLDOWN_MS,
    },
  };
}

// PM #95: live reads go to the free PublicNode first; quota providers are only fallbacks. Historical reads go to the
// archive route: BlockPI first on BSC (dRPC cannot serve BSC history), dRPC first on Ethereum/Base. Ankr is always
// last, so a disabled Ankr key (HTTP 401 since 2026-12-20) never sits in front of a working node.
function defaultRouting(): RpcPoolConfig["routing"] {
  return {
    "bsc:live": ["publicnode", "blockpi", "drpc", "ankr"],
    "bsc:archive": ["blockpi", "ankr"],
    "ethereum:live": ["publicnode", "drpc", "ankr"],
    "ethereum:archive": ["drpc", "ankr"],
    "base:live": ["publicnode", "drpc", "ankr"],
    "base:archive": ["drpc", "ankr"],
  };
}

/** Archive routes never include PublicNode or a provider listed in ARCHIVE_UNSUPPORTED for that chain. */
function sanitizeRoute(key: keyof RpcPoolConfig["routing"], list: RpcPoolProvider[]): RpcPoolProvider[] {
  const [chain, kind] = key.split(":") as [RpcPoolChain, "live" | "archive"];
  const unique = [...new Set(list)];
  if (kind === "live") return unique;
  return unique.filter((p) => p !== "publicnode" && !(ARCHIVE_UNSUPPORTED[p]?.includes(chain) ?? false));
}

/**
 * Resolve full pool configuration (defaults -> optional rpc-pool.json -> env overrides).
 * Safe for both server (lease broker) and client workers. Contains zero secret values.
 */
export function loadRpcPoolConfig(
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): RpcPoolConfig {
  const providers = defaultProviders();
  const routing = defaultRouting();
  const btwReserve: BtwShadowReservePolicy = {
    multiplier: 2.0,
    fallbackDailyRu: 1_000_000,
    minReserveRu: 0,
  };
  let breakerCooldownMs = 15 * 60_000;
  let breakerFailureThreshold = 5;

  const override = readPoolJsonOverride(env, readFile);
  if (override?.providers) {
    for (const p of RPC_POOL_PROVIDERS) {
      const ov = override.providers[p];
      if (!ov || typeof ov !== "object") continue;
      const target = providers[p];
      if (ov.monthlyCap === null) target.monthlyCap = null;
      else if (positiveInt(ov.monthlyCap) != null) target.monthlyCap = positiveInt(ov.monthlyCap)!;
      if (ov.postExpiryCap === null) target.postExpiryCap = null;
      else if (nonNegativeInt(ov.postExpiryCap) != null) target.postExpiryCap = nonNegativeInt(ov.postExpiryCap)!;
      if (positiveInt(ov.maxRps) != null) target.maxRps = positiveInt(ov.maxRps)!;
      if (positiveInt(ov.maxGetLogsRange) != null) {
        target.maxGetLogsRange =
          p === "drpc" ? Math.min(DRPC_MAX_GETLOGS_RANGE, positiveInt(ov.maxGetLogsRange)!) : positiveInt(ov.maxGetLogsRange)!;
      }
      if (nonNegativeInt(ov.p1MinRemainingPct) != null && ov.p1MinRemainingPct! <= 100) {
        target.p1MinRemainingPct = ov.p1MinRemainingPct!;
      }
      if (nonNegativeInt(ov.p2MinRemainingPct) != null && ov.p2MinRemainingPct! <= 100) {
        target.p2MinRemainingPct = ov.p2MinRemainingPct!;
      }
      if (ov.maxLeaseUnits && typeof ov.maxLeaseUnits === "object") {
        for (const prio of RPC_PRIORITIES) {
          const v = positiveInt(ov.maxLeaseUnits[prio]);
          if (v != null) target.maxLeaseUnits[prio] = v;
        }
      }
    }
  }
  if (override?.btwReserve) {
    const mult = positiveFloat(override.btwReserve.multiplier);
    if (mult != null && mult <= 20) btwReserve.multiplier = mult;
    const fb = nonNegativeInt(override.btwReserve.fallbackDailyRu);
    if (fb != null) btwReserve.fallbackDailyRu = fb;
    const minRes = nonNegativeInt(override.btwReserve.minReserveRu);
    if (minRes != null) btwReserve.minReserveRu = minRes;
  }
  if (override?.routing) {
    for (const key of Object.keys(routing) as (keyof typeof routing)[]) {
      const list = override.routing[key];
      if (Array.isArray(list)) {
        const clean = sanitizeRoute(key, list.filter(isRpcPoolProvider));
        if (clean.length) routing[key] = clean;
      }
    }
  }
  if (positiveInt(override?.breakerCooldownMs) != null) breakerCooldownMs = positiveInt(override!.breakerCooldownMs)!;
  if (positiveInt(override?.breakerFailureThreshold) != null) {
    breakerFailureThreshold = positiveInt(override!.breakerFailureThreshold)!;
  }

  // Env overrides (highest precedence)
  const blockpiCap = positiveInt(env.RPC_BLOCKPI_MONTHLY_CAP);
  if (blockpiCap != null) providers.blockpi.monthlyCap = blockpiCap;
  const blockpiPostExpiry = nonNegativeInt(env.RPC_BLOCKPI_POST_EXPIRY_CAP);
  if (blockpiPostExpiry != null) providers.blockpi.postExpiryCap = blockpiPostExpiry;
  const blockpiRps = positiveInt(env.RPC_BLOCKPI_MAX_RPS);
  if (blockpiRps != null) providers.blockpi.maxRps = blockpiRps;

  const ankrCap = positiveInt(env.RPC_ANKR_MONTHLY_CAP) ?? positiveInt(env.ANKR_MONTHLY_CAP);
  if (ankrCap != null) providers.ankr.monthlyCap = ankrCap;

  const drpcCap = positiveInt(env.RPC_DRPC_MONTHLY_CAP);
  if (drpcCap != null) providers.drpc.monthlyCap = drpcCap;
  const drpcLogsRange = positiveInt(env.RPC_DRPC_MAX_GETLOGS_RANGE);
  if (drpcLogsRange != null) providers.drpc.maxGetLogsRange = Math.min(DRPC_MAX_GETLOGS_RANGE, drpcLogsRange);
  // dRPC daily ceiling: derived from the (possibly overridden) monthly cap. RPC_DRPC_DAILY_CAP can only lower it.
  const derivedDrpcDaily = drpcDailyCapFor(providers.drpc.monthlyCap);
  const drpcDailyEnv = positiveInt(env.RPC_DRPC_DAILY_CAP);
  providers.drpc.dailyCap =
    derivedDrpcDaily == null ? drpcDailyEnv : Math.min(derivedDrpcDaily, drpcDailyEnv ?? derivedDrpcDaily);
  const drpcInterval = nonNegativeInt(env.RPC_DRPC_MIN_INTERVAL_MS);
  if (drpcInterval != null) providers.drpc.minIntervalMs = Math.min(drpcInterval, 60_000);
  const pnCooldown = positiveInt(env.RPC_PUBLICNODE_RATE_LIMIT_COOLDOWN_MS);
  if (pnCooldown != null) providers.publicnode.rateLimitCooldownMs = pnCooldown;

  const liveWindowBlocks: Record<RpcPoolChain, LiveWindow> = {
    bsc: { ...DEFAULT_LIVE_WINDOW_BLOCKS.bsc },
    ethereum: { ...DEFAULT_LIVE_WINDOW_BLOCKS.ethereum },
    base: { ...DEFAULT_LIVE_WINDOW_BLOCKS.base },
  };
  for (const chain of RPC_POOL_CHAINS) {
    const envKey = chain === "ethereum" ? "ETH" : chain.toUpperCase();
    const logs = positiveInt(env[`RPC_LIVE_WINDOW_${envKey}_LOGS`]);
    if (logs != null) liveWindowBlocks[chain].logs = logs;
    const state = positiveInt(env[`RPC_LIVE_WINDOW_${envKey}_STATE`]);
    if (state != null) liveWindowBlocks[chain].state = state;
  }

  const multEnv = positiveFloat(env.RPC_BTW_SHADOW_RESERVE_MULTIPLIER);
  if (multEnv != null && multEnv <= 20) btwReserve.multiplier = multEnv;
  const fbDailyEnv = nonNegativeInt(env.RPC_BTW_SHADOW_FALLBACK_DAILY_RU);
  if (fbDailyEnv != null) btwReserve.fallbackDailyRu = fbDailyEnv;
  const minResEnv = nonNegativeInt(env.RPC_BTW_SHADOW_MIN_RESERVE_RU);
  if (minResEnv != null) btwReserve.minReserveRu = minResEnv;

  const p1Env = nonNegativeInt(env.RPC_POOL_P1_MIN_REMAINING_PCT);
  const p2Env = nonNegativeInt(env.RPC_POOL_P2_MIN_REMAINING_PCT);
  for (const p of ["blockpi", "ankr", "drpc"] as const) {
    if (p1Env != null && p1Env <= 100) providers[p].p1MinRemainingPct = p1Env;
    if (p2Env != null && p2Env <= 100) providers[p].p2MinRemainingPct = p2Env;
  }

  const cdMin = positiveInt(env.RPC_POOL_BREAKER_COOLDOWN_MIN);
  if (cdMin != null) breakerCooldownMs = cdMin * 60_000;
  const failTh = positiveInt(env.RPC_POOL_BREAKER_FAILURES);
  if (failTh != null) breakerFailureThreshold = failTh;

  const leaseUrl = env.RPC_LEASE_URL?.trim() || null;
  const brokerUnavailableCooldownMs = positiveInt(env.RPC_LEASE_UNAVAILABLE_COOLDOWN_MS) ?? 60_000;
  const leaseRequestTimeoutMs = positiveInt(env.RPC_LEASE_TIMEOUT_MS) ?? 5_000;

  return {
    mode: rpcPoolMode(env),
    leaseUrl,
    providers,
    btwReserve,
    routing,
    liveWindowBlocks,
    breakerCooldownMs,
    breakerFailureThreshold,
    brokerUnavailableCooldownMs,
    leaseRequestTimeoutMs,
  };
}

function splitHttpsUrls(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
}

function hostMatches(url: string, pattern: RegExp): boolean {
  try {
    return pattern.test(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolve concrete upstream endpoint URLs for a provider+chain on the calling machine.
 * Data plane stays direct to upstream providers; URLs (which may contain keys) stay strictly local in memory.
 */
export function resolveProviderEndpoint(
  provider: RpcPoolProvider,
  chain: RpcPoolChain,
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  const chainEnvKey = chain === "ethereum" ? "ETH" : chain.toUpperCase();

  if (provider === "publicnode") {
    const custom = env[`RPC_PUBLICNODE_${chainEnvKey}_URL`]?.trim();
    return custom || PUBLICNODE_URLS[chain];
  }

  if (provider === "blockpi") {
    const direct = env[`RPC_BLOCKPI_${chainEnvKey}_URL`]?.trim();
    if (direct) return direct;
    // Reuse existing BlockPI URL from WATCH_COIN_BSC_RPC / WATCH_COIN_ETH_RPC when pool mode is enabled.
    const legacy = chain === "bsc" ? splitHttpsUrls(env.WATCH_COIN_BSC_RPC) : chain === "ethereum" ? splitHttpsUrls(env.WATCH_COIN_ETH_RPC) : [];
    return legacy.find((u) => hostMatches(u, /(^|\.)blockpi\.(network|io)$/)) ?? null;
  }

  if (provider === "ankr") {
    const direct = env[`RPC_ANKR_${chainEnvKey}_URL`]?.trim();
    if (direct) return direct;
    const key = readAnkrKey(env, readFile);
    if (key) return `https://rpc.ankr.com/${ANKR_CHAIN_SLUG[chain]}/${key}`;
    const legacy = chain === "bsc" ? splitHttpsUrls(env.WATCH_COIN_BSC_RPC) : chain === "ethereum" ? splitHttpsUrls(env.WATCH_COIN_ETH_RPC) : [];
    return legacy.find((u) => hostMatches(u, /(^|\.)ankr\.com$/)) ?? null;
  }

  if (provider === "drpc") {
    const direct = env[`RPC_DRPC_${chainEnvKey}_URL`]?.trim();
    if (direct) return direct;
    const key = readDrpcKey(env, readFile);
    if (!key) return null;
    const template = env.RPC_DRPC_URL_TEMPLATE?.trim() || "https://lb.drpc.org/ogrpc?network=${NETWORK}&dkey=${KEY}";
    return template
      .replace(/\$\{NETWORK\}/g, DRPC_NETWORK_SLUG[chain])
      .replace(/\$\{KEY\}/g, encodeURIComponent(key));
  }

  return null;
}

/** Check whether a provider has credentials/endpoints configured for at least one chain (never exposes secrets). */
export function isProviderConfigured(
  provider: RpcPoolProvider,
  env: EnvLike = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): boolean {
  if (provider === "publicnode") return true;
  return RPC_POOL_CHAINS.some((chain) => resolveProviderEndpoint(provider, chain, env, readFile) !== null);
}
