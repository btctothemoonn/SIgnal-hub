// 独立链上扫描 (phase 2) configuration. Runs on the Orca compute node only; the HK VPS never imports this file.
// Coins, contracts and chains come from the cost study (Orca item 58, contracts.csv, verified 2026-12-15).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { EnvLike } from "./important-push-types.ts";

export type ScanCoin = { symbol: string; coingeckoId: string; contracts: { chain: ProbeChain; address: string; decimals: number }[] };

export const SCAN_COINS: readonly ScanCoin[] = [
  { symbol: "BTW", coingeckoId: "bitway", contracts: [{ chain: "bsc", address: "0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa", decimals: 18 }] },
  { symbol: "PIEVERSE", coingeckoId: "pieverse", contracts: [
    { chain: "bsc", address: "0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9", decimals: 18 },
    { chain: "ethereum", address: "0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9", decimals: 18 },
  ] },
  { symbol: "CT", coingeckoId: "concrete", contracts: [
    { chain: "bsc", address: "0x0a092e544da31150b439a1aaa1a3a2214a867f46", decimals: 18 },
    { chain: "ethereum", address: "0x0a092e544da31150b439a1aaa1a3a2214a867f46", decimals: 18 },
  ] },
  { symbol: "O", coingeckoId: "o1-exchange", contracts: [
    { chain: "bsc", address: "0x500a02a20b0b0a3f3efccfc0559543f5743bd1c4", decimals: 18 },
    { chain: "base", address: "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2", decimals: 18 },
  ] },
  { symbol: "LAB", coingeckoId: "lab", contracts: [{ chain: "bsc", address: "0x7ec43cf65f1663f820427c62a5780b8f2e25593a", decimals: 18 }] },
];

export const SCAN_CHAINS: readonly ProbeChain[] = ["bsc", "ethereum", "base"];

/** Contracts on one chain, read by a single merged eth_getLogs (address list). */
export function contractsOn(chain: ProbeChain, coins: readonly ScanCoin[] = SCAN_COINS) {
  return coins.flatMap((coin) => coin.contracts.filter((c) => c.chain === chain).map((c) => ({ ...c, symbol: coin.symbol, coingeckoId: coin.coingeckoId })));
}

type ChainSpec = {
  /** Default scan interval; ONCHAIN_SCAN_<CHAIN>_INTERVAL_MIN overrides it. */
  intervalMin: number;
  /** Blocks left unread behind the head, so a scanned range is past the usual reorg depth. */
  confirmations: number;
  /** Max blocks per eth_getLogs; halved automatically when a node rejects the range or the result size. */
  span: number;
  /** Max getLogs calls per scan run; a run that is further behind continues from its cursor next time. */
  maxSpansPerRun: number;
  typicalBlockMs: number;
  alchemyHost: string;
  publicUrl: string;
};

export const CHAIN_SPECS: Record<ProbeChain, ChainSpec> = {
  bsc: { intervalMin: 15, confirmations: 30, span: 2_000, maxSpansPerRun: 40, typicalBlockMs: 450, alchemyHost: "bnb-mainnet", publicUrl: "https://bsc-rpc.publicnode.com" },
  ethereum: { intervalMin: 15, confirmations: 12, span: 2_000, maxSpansPerRun: 20, typicalBlockMs: 12_000, alchemyHost: "eth-mainnet", publicUrl: "https://ethereum-rpc.publicnode.com" },
  base: { intervalMin: 3, confirmations: 30, span: 2_000, maxSpansPerRun: 40, typicalBlockMs: 200, alchemyHost: "base-mainnet", publicUrl: "https://base-rpc.publicnode.com" },
};

/**
 * Alchemy compute units per method (https://www.alchemy.com/docs/reference/compute-unit-costs, checked by item 58).
 * Public nodes are metered with the same table, so caps and the usage log mean the same thing in both modes.
 */
export const METHOD_CU: Record<string, number> = {
  eth_blockNumber: 10,
  eth_getLogs: 60,
  eth_call: 26,
  eth_getBlockByNumber: 20,
  eth_getBalance: 20,
  eth_getCode: 20,
  eth_getTransactionCount: 20,
  eth_chainId: 0,
};
export const DEFAULT_METHOD_CU = 26;
/** Pay-as-you-go price used for the usage log's dollar column (first 300M CU, item 58). */
export const USD_PER_MILLION_CU = 0.5;

export const SCAN_RULES = {
  /** Exchange withdrawals at or above this value per transfer are recorded (same threshold as the case worker). */
  minTransferUsd: 20_000,
  /** Withdrawal recipients and exchange depositors at or above this value per transfer become profile focus addresses. */
  focusMinUsd: 50_000,
  /** Batch distribution lifetime: legs and follow-ups are counted from the start (origin withdrawal) for 72 hours. */
  batchLifeMs: 72 * 3600_000,
  /** Safe probes (getCode, then signers at the event block) per chain per run; the rest wait in the queue. */
  maxSafeChecksPerRun: 20,
  safeMaxAttempts: 5,
  /** Raw logs kept locally (batch legs and sub-wallet follow-ups need 72h; profiles keep their own daily roll-up). */
  logRetentionMs: 7 * 24 * 3600_000,
  /** 90-day address profiles (重点地址档案). */
  profileRetentionDays: 90,
  maxFocusPerContract: 300,
  /** Sub-wallets of a batch distribution: balance checks every 15 minutes for 72 hours, 50 addresses per Multicall3 call. */
  subwalletIntervalMin: 15,
  subwalletTrackMs: 72 * 3600_000,
  subwalletBatch: 50,
  maxSubwalletsPerEvent: 1000,
  /** eth_call budget of one batch event over its 72h (item 58: 2,500 calls per event). */
  maxBalanceCallsPerEvent: 2_500,
  maxTrackedEvents: 30,
  /** First run without a cursor starts this far back. */
  backfillHours: 24,
  /** Push a full snapshot when it changed, and at least this often as a heartbeat. */
  pushHeartbeatMs: 15 * 60_000,
  pushTimeoutMs: 20_000,
} as const;

export type ScanBudget = {
  /** Hard cap of compute units per UTC day, all chains together. */
  dailyCu: number;
  /** Cap of eth_getBlockByNumber calls per UTC day (block timestamps); beyond it times are interpolated. */
  dailyHeaderCalls: number;
  /** Consecutive failures that open the breaker for `cooldownMs`. */
  failureThreshold: number;
  cooldownMs: number;
};

const num = (env: EnvLike, name: string, fallback: number, min = 0) => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? value : fallback;
};

/** Defaults: ≈ $0.15/day at the cap (300k CU); the planned load is about a third of that. */
export function scanBudget(env: EnvLike): ScanBudget {
  return {
    dailyCu: num(env, "ONCHAIN_SCAN_DAILY_CU_CAP", 300_000, 1),
    dailyHeaderCalls: num(env, "ONCHAIN_SCAN_DAILY_HEADER_CAP", 1_000, 0),
    failureThreshold: num(env, "ONCHAIN_SCAN_BREAKER_FAILURES", 5, 1),
    cooldownMs: num(env, "ONCHAIN_SCAN_BREAKER_COOLDOWN_MIN", 15, 1) * 60_000,
  };
}

export function chainIntervalMs(chain: ProbeChain, env: EnvLike) {
  const key = chain === "ethereum" ? "ETH" : chain.toUpperCase();
  return num(env, `ONCHAIN_SCAN_${key}_INTERVAL_MIN`, CHAIN_SPECS[chain].intervalMin, 1) * 60_000;
}

export function subwalletIntervalMs(env: EnvLike) {
  return num(env, "ONCHAIN_SCAN_SUBWALLET_INTERVAL_MIN", SCAN_RULES.subwalletIntervalMin, 1) * 60_000;
}

/**
 * Alchemy key: ALCHEMY_API_KEY, else the first line of ~/.config/signal-hub/alchemy-key (ONCHAIN_SCAN_ALCHEMY_KEY_FILE
 * overrides the path). Never logged; the key only ever appears inside the request URL.
 */
export function readAlchemyKey(env: EnvLike, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): string | null {
  const direct = env.ALCHEMY_API_KEY?.trim();
  if (direct) return direct;
  const path = env.ONCHAIN_SCAN_ALCHEMY_KEY_FILE?.trim() || join(env.HOME?.trim() || homedir(), ".config", "signal-hub", "alchemy-key");
  try {
    const key = readFile(path).split(/\r?\n/)[0]?.trim();
    return key && /^[A-Za-z0-9_-]{8,128}$/.test(key) ? key : null;
  } catch { return null; }
}

/**
 * Node per chain. Order: explicit ONCHAIN_SCAN_<CHAIN>_RPC, then Alchemy, then the public node (sample mode). The case
 * worker's PROBE_* and WATCH_COIN_BSC_RPC (BlockPI / Ankr, BTW's quota) are deliberately never read here.
 */
export function scanRpc(chain: ProbeChain, env: EnvLike, key = readAlchemyKey(env)): { url: string; mode: "custom" | "alchemy" | "public" } {
  const name = chain === "ethereum" ? "ETH" : chain.toUpperCase();
  const custom = env[`ONCHAIN_SCAN_${name}_RPC`]?.trim();
  if (custom) return { url: custom, mode: "custom" };
  if (key) return { url: `https://${CHAIN_SPECS[chain].alchemyHost}.g.alchemy.com/v2/${key}`, mode: "alchemy" };
  return { url: CHAIN_SPECS[chain].publicUrl, mode: "public" };
}

/** URL text for logs and the pushed status: host only, never the key path. */
export function redactUrl(url: string) {
  try { return new URL(url).host; } catch { return "invalid-url"; }
}

export function scanDataDir(env: EnvLike) {
  return env.ONCHAIN_SCAN_DATA_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".signal-hub-onchain");
}

/** Push target and shared secret (ONCHAIN_SCAN_PUSH_SECRET, or the file ~/.config/signal-hub/onchain-push-secret). */
export function pushConfig(env: EnvLike, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")) {
  const url = env.ONCHAIN_SCAN_PUSH_URL?.trim() || null;
  let secret = env.ONCHAIN_SCAN_PUSH_SECRET?.trim() || null;
  if (!secret) {
    const path = env.ONCHAIN_SCAN_PUSH_SECRET_FILE?.trim() || join(env.HOME?.trim() || homedir(), ".config", "signal-hub", "onchain-push-secret");
    try { secret = readFile(path).split(/\r?\n/)[0]?.trim() || null; } catch { secret = null; }
  }
  return { url, secret: secret && secret.length >= 32 ? secret : null };
}
