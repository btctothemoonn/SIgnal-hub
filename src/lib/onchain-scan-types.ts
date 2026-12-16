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
  /** On-chain start, scanner recognition and HK acceptance are distinct clocks. */
  firstSeenMs: number;
  firstDetectedMs?: number | null;
  firstReceivedMs?: number | null;
  historicalBackfill?: boolean | null;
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

export type RpcCounts = { calls: number; failures: number; limited: number; opens: number };
export type RpcTotals = {
  today: RpcCounts;
  month: RpcCounts;
  since: string | null;
  detailSince: string;
  lastSuccessMs: number | null;
};

export type OnchainStatus = {
  generatedAtMs: number;
  chains: OnchainChainStatus[];
  usage: { totals?: Record<string, RpcTotals>; day: string; cu: number; capCu: number; usd: number; monthCu?: number; monthCapCu?: number; headerCalls: number; headerCap: number; breaker: { until: number; reason: string } | null; byChain: Record<string, { calls: number; cu: number; failures: number; blocked: number }> };
  coverage: string[];
};

export type OnchainPushPayload = {
  v: typeof ONCHAIN_PUSH_VERSION;
  batchId: string;
  generatedAtMs: number;
  /**
   * The CURRENT events (live batches, batches closed < 72h ago, live accumulation episodes). The VPS shows exactly this
   * set; every event it ever received stays in its 90-day archive table but is not shown once it leaves the set.
   */
  events: OnchainEvent[];
  profiles: OnchainProfile[];
  status: OnchainStatus;
};

/** What the /alerts/probe page gets from the stored push (read-only on the VPS). */
export type OnchainSnapshot = {
  receivedAtMs: number;
  stale: boolean;
  /** Events kept in the 90-day archive (shown: only the current set). */
  archived: number;
  status: OnchainStatus;
  events: OnchainEvent[];
  profiles: OnchainProfile[];
};

export const PUSH_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  /** The sender keeps its payload under this, so the receiver's limit is never reached by a normal push. */
  sendBudgetBytes: 1_500_000,
  maxEvents: 200,
  maxProfiles: 400,
  maxFactChars: 2000,
  maxHeadlineChars: 600,
  maxIdChars: 300,
  maxCoverage: 40,
  /** Signed timestamps older or newer than this are refused (replay window). */
  maxSkewMs: 5 * 60_000,
} as const;

const CHAINS = new Set(["ethereum", "bsc", "base"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown, max = 400) => typeof v === "string" && v.length <= max;

/** Cut text to `max` characters, marking the cut. */
export function clip(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 12)}…（已截断）`;
}

/**
 * A list as one fact string within the limit: as many items as fit, then "等 N 项" with the total. Used for tx hashes
 * and Safe lists, so a large event never produces an over-long field.
 */
export function listFact(items: readonly string[], sep = ",", max: number = PUSH_LIMITS.maxFactChars) {
  const out: string[] = [];
  let length = 0;
  for (const [i, item] of items.entries()) {
    const tail = ` 等 ${items.length} 项`;
    if (length + item.length + sep.length + tail.length > max && i < items.length) {
      return `${out.join(sep)}${tail}`;
    }
    out.push(item);
    length += item.length + sep.length;
  }
  return out.join(sep);
}

/** Shared by sender and receiver: why one event would be refused, or null. */
export function eventProblem(e: unknown): string | null {
  if (!isObj(e)) return "event is not an object";
  if (!isStr(e.id, PUSH_LIMITS.maxIdChars) || !(e.id as string).length) return "bad event id";
  if (!["dispersal", "multisig"].includes(e.kind as string)) return "bad event kind";
  if (!CHAINS.has(e.chain as string) || !isStr(e.symbol, 30) || !isStr(e.contract, 42)) return "bad event chain";
  if (!isNum(e.firstSeenMs) || !isNum(e.updatedMs)) return "bad event time";
  if (e.firstDetectedMs != null && (!isNum(e.firstDetectedMs) || Number(e.firstDetectedMs) < 0)) return "bad detection time";
  if (e.historicalBackfill != null && typeof e.historicalBackfill !== "boolean") return "bad backfill flag";
  if (!isStr(e.headline, PUSH_LIMITS.maxHeadlineChars)) return "bad event headline";
  if (!isObj(e.facts) || Object.keys(e.facts).length > 80) return "bad event facts";
  for (const v of Object.values(e.facts)) if (!(v === null || typeof v === "boolean" || isNum(v) || isStr(v, PUSH_LIMITS.maxFactChars))) return "bad event fact";
  return null;
}

/** Shared by sender and receiver: why one profile would be refused, or null. */
export function profileProblem(p: unknown): string | null {
  if (!isObj(p) || !CHAINS.has(p.chain as string) || !isStr(p.address, 42) || !/^0x[0-9a-f]{40}$/.test(p.address as string) || !isStr(p.symbol, 30) || !isStr(p.contract, 42)) return "bad profile";
  if (!Array.isArray(p.reasons) || !p.reasons.every((r) => isStr(r, 60)) || (p.label !== null && !isStr(p.label, 120))) return "bad profile text";
  return null;
}

/** Sender side: clip every string to the shared limits (an event that still fails is left out by fitPayload). */
export function clipEvent(e: OnchainEvent): OnchainEvent {
  const facts: OnchainEvent["facts"] = {};
  for (const [k, v] of Object.entries(e.facts)) facts[k] = typeof v === "string" ? clip(v, PUSH_LIMITS.maxFactChars) : v;
  return { ...e, headline: clip(e.headline, PUSH_LIMITS.maxHeadlineChars), facts };
}

/**
 * Sender side: drop anything the receiver would refuse and keep the body under sendBudgetBytes (profiles go first,
 * then the oldest events), recording what was left out in the status so it is visible on the page.
 */
export function fitPayload(p: OnchainPushPayload): OnchainPushPayload {
  const events = p.events.map(clipEvent).filter((e) => eventProblem(e) === null).slice(0, PUSH_LIMITS.maxEvents);
  const profiles = p.profiles.filter((x) => profileProblem(x) === null).slice(0, PUSH_LIMITS.maxProfiles);
  const left = { events: p.events.length - events.length, profiles: p.profiles.length - profiles.length };
  const out: OnchainPushPayload = { ...p, events, profiles };
  const size = () => Buffer.byteLength(JSON.stringify(out));
  while (size() > PUSH_LIMITS.sendBudgetBytes && out.profiles.length) { out.profiles = out.profiles.slice(0, Math.floor(out.profiles.length * 0.8)); left.profiles = p.profiles.length - out.profiles.length; }
  while (size() > PUSH_LIMITS.sendBudgetBytes && out.events.length) { out.events = out.events.slice(0, Math.floor(out.events.length * 0.8)); left.events = p.events.length - out.events.length; }
  if (left.events || left.profiles) {
    out.status = { ...out.status, coverage: [...out.status.coverage, `本次推送省略 ${left.events} 条事件、${left.profiles} 条档案（超出上限）`].slice(0, PUSH_LIMITS.maxCoverage) };
  }
  return out;
}

export function validRpcTotals(value: unknown, generated: number, day: unknown): value is Record<ProbeChain, RpcTotals> {
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const date = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)
    && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  const fields = ["calls", "failures", "limited", "opens"] as const;
  const counts = (v: unknown): v is RpcCounts => isObj(v) && Object.keys(v).length === fields.length
    && fields.every(k => count(v[k])) && Number(v.limited) <= Number(v.failures);
  if (!count(generated) || generated >= 1e13 || !date(day) || new Date(generated).toISOString().slice(0, 10) !== day
    || !isObj(value) || Object.keys(value).length !== CHAINS.size) return false;
  return Object.entries(value).every(([chain, v]) => {
    if (!CHAINS.has(chain) || !isObj(v) || Object.keys(v).length !== 5) return false;
    const { today, month, since, detailSince, lastSuccessMs } = v;
    return counts(today) && counts(month) && fields.every(k => today[k] <= month[k])
      && (since === null || (date(since) && since <= day)) && date(detailSince) && detailSince <= day
      && (lastSuccessMs === null || (count(lastSuccessMs) && lastSuccessMs > 0 && lastSuccessMs <= generated));
  });
}

/** Receiver side: the envelope only. Single bad events or profiles are skipped (and counted), never fail the push. */
export function payloadProblem(value: unknown): string | null {
  if (!isObj(value)) return "payload is not an object";
  if (value.v !== ONCHAIN_PUSH_VERSION) return "unsupported version";
  if (!isStr(value.batchId, 100) || !/^[A-Za-z0-9:_-]{8,100}$/.test(value.batchId as string)) return "bad batchId";
  if (!isNum(value.generatedAtMs)) return "bad generatedAtMs";
  const { events, profiles, status } = value;
  if (!Array.isArray(events) || events.length > PUSH_LIMITS.maxEvents) return "bad events";
  if (!Array.isArray(profiles) || profiles.length > PUSH_LIMITS.maxProfiles) return "bad profiles";
  if (!isObj(status) || !Array.isArray(status.chains) || !isObj(status.usage) || !Array.isArray(status.coverage) || status.coverage.length > PUSH_LIMITS.maxCoverage
      || !status.coverage.every((c) => isStr(c, 400))) return "bad status";
  if (status.usage.totals !== undefined && !validRpcTotals(status.usage.totals, Number(value.generatedAtMs), status.usage.day)) return "bad rpc totals";
  return null;
}
