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
  breakerCooldownMs: number;
  breakerFailureThreshold: number;
  brokerUnavailableCooldownMs: number;
  leaseRequestTimeoutMs: number;
};

export const DRPC_MAX_GETLOGS_RANGE = 100;
export const BLOCKPI_DEFAULT_MONTHLY_CAP = 50_000_000;
export const ANKR_DEFAULT_MONTHLY_CAP = 200_000_000;
export const DRPC_DEFAULT_MONTHLY_CAP = 50_000_000;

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
      planNote: "免费多链通用 Key（约 5,000 万 CU/月，eth_getLogs 限 100 区块/次）",
      archiveCapable: true,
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
    },
  };
}

function defaultRouting(): RpcPoolConfig["routing"] {
  return {
    "bsc:live": ["ankr", "blockpi", "drpc", "publicnode"],
    "bsc:archive": ["ankr", "blockpi", "drpc"],
    "ethereum:live": ["ankr", "drpc", "publicnode"],
    "ethereum:archive": ["ankr", "drpc"],
    "base:live": ["ankr", "drpc", "publicnode"],
    "base:archive": ["ankr", "drpc"],
  };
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
        const clean = list.filter(isRpcPoolProvider);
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
