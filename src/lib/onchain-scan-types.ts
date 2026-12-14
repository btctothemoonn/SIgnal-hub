// Contract of the one-way push from the Orca compute node to the HK VPS (POST /api/onchain-scan/ingest).
// The VPS only validates, stores and renders this; it never calls back into the compute node.
import type { ProbeChain } from "./altcoin-probe-types.ts";

export const ONCHAIN_PUSH_VERSION = 1;

export type OnchainProfile = {
  symbol: string;
  chain: ProbeChain;
  contract: string;
  address: string;
  label: string | null;
  reasons: string[];
  sinceMs: number;
  lastActiveMs: number | null;
  /** Active again within 7 days after a silence of 30+ days. */
  dormantWake: boolean;
  dormantSinceMs: number | null;
  balance: number | null;
  net7d: number;
  in90d: number;
  out90d: number;
  cexIn90d: number;
  cexOut90d: number;
  transfers90d: number;
  activeDays: number;
};

export type OnchainEvent = {
  id: string;
  kind: "dispersal" | "multisig";
  symbol: string;
  chain: ProbeChain;
  contract: string;
  firstSeenMs: number;
  updatedMs: number;
  headline: string;
  /** Kind-specific numbers (dispersal: recipients, distributed, follow-ups, sub-wallet balances; multisig: safes, exchanges). */
  facts: Record<string, string | number | boolean | null>;
};

export type OnchainChainStatus = {
  chain: ProbeChain;
  mode: "alchemy" | "public" | "custom";
  host: string;
  intervalMin: number;
  cursor: number | null;
  head: number | null;
  lagBlocks: number | null;
  lastScanMs: number | null;
  lastError: string | null;
};

export type OnchainStatus = {
  generatedAtMs: number;
  chains: OnchainChainStatus[];
  usage: { day: string; cu: number; capCu: number; usd: number; headerCalls: number; headerCap: number; breaker: { until: number; reason: string } | null; byChain: Record<string, { calls: number; cu: number; failures: number; blocked: number }> };
  coverage: string[];
};

export type OnchainPushPayload = {
  v: typeof ONCHAIN_PUSH_VERSION;
  batchId: string;
  generatedAtMs: number;
  events: OnchainEvent[];
  profiles: OnchainProfile[];
  status: OnchainStatus;
};

/** What the /alerts/probe page gets from the stored push (read-only on the VPS). */
export type OnchainSnapshot = {
  receivedAtMs: number;
  stale: boolean;
  status: OnchainStatus;
  events: OnchainEvent[];
  profiles: OnchainProfile[];
};

export const PUSH_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxEvents: 200,
  maxProfiles: 400,
  /** Signed timestamps older or newer than this are refused (replay window). */
  maxSkewMs: 5 * 60_000,
} as const;

const CHAINS = new Set(["ethereum", "bsc", "base"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown, max = 400) => typeof v === "string" && v.length <= max;

/** Structural check of an incoming payload; returns the reason it is refused, or null. */
export function payloadProblem(value: unknown): string | null {
  if (!isObj(value)) return "payload is not an object";
  if (value.v !== ONCHAIN_PUSH_VERSION) return "unsupported version";
  if (!isStr(value.batchId, 100) || !/^[A-Za-z0-9:_-]{8,100}$/.test(value.batchId as string)) return "bad batchId";
  if (!isNum(value.generatedAtMs)) return "bad generatedAtMs";
  const { events, profiles, status } = value;
  if (!Array.isArray(events) || events.length > PUSH_LIMITS.maxEvents) return "bad events";
  if (!Array.isArray(profiles) || profiles.length > PUSH_LIMITS.maxProfiles) return "bad profiles";
  for (const e of events) {
    if (!isObj(e) || !isStr(e.id, 300) || !["dispersal", "multisig"].includes(e.kind as string) || !CHAINS.has(e.chain as string)
        || !isStr(e.symbol, 30) || !isNum(e.firstSeenMs) || !isNum(e.updatedMs) || !isStr(e.headline, 600) || !isObj(e.facts)) return "bad event";
    for (const v of Object.values(e.facts as Record<string, unknown>)) if (!(v === null || typeof v === "boolean" || isNum(v) || isStr(v, 2000))) return "bad event fact";
  }
  for (const p of profiles) {
    if (!isObj(p) || !CHAINS.has(p.chain as string) || !isStr(p.address, 42) || !/^0x[0-9a-f]{40}$/.test(p.address as string) || !isStr(p.symbol, 30)) return "bad profile";
  }
  if (!isObj(status) || !Array.isArray(status.chains) || !isObj(status.usage)) return "bad status";
  return null;
}
