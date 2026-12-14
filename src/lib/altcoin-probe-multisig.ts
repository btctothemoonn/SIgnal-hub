// 山寨尽调「多签集中提币」: Safes whose signer sets are identical are one cluster; their exchange withdrawals are summed
// over a rolling 72h ledger (24h log look-back at case open + 48h case life). Pure; the worker stores the ledger in SQLite.
import type { ProbeChain, ProbeTransferEvidence } from "./altcoin-probe-types.ts";
import type { TraceResult } from "./altcoin-probe-trace.ts";

export const MULTISIG_RULES = {
  windowMs: 72 * 3600_000,
  /** A cluster card needs at least this many Safes; a single Safe stays on the ordinary withdrawal card. */
  minSafes: 2,
  maxEntries: 2000,
  /** Cached signer sets and token balances are reused for this long, so rescans do not repeat the eth_calls. */
  ownerCacheMs: 6 * 3600_000,
} as const;

/** Signer set of one Safe. `ownersAt: "event"` means it was read at the withdrawal's block (historical state). */
export type SafeOwnerSnapshot = {
  chain: ProbeChain;
  address: string;
  threshold: number;
  owners: string[];
  /** balanceOf(safe) for the case's token only (never shared across tokens), when it was read. */
  balance: number | null;
  observedAtMs: number;
  /** "event": owners read at `block`; "current": only the latest state was readable. Absent means "current". */
  ownersAt?: "event" | "current";
  block?: number;
};

export type ClusterEntry = {
  chain: ProbeChain;
  contract: string;
  safe: string;
  exchange: string;
  amount: number;
  atMs: number;
  /** Signer set (sorted) and threshold recorded when this withdrawal was first seen; later owner changes do not rewrite it. */
  ownerKey: string;
  threshold: number;
  /** Whether the signer set is the historical one at this withdrawal ("event") or only the current one. */
  ownersAt?: "event" | "current";
  transfer: ProbeTransferEvidence;
};

export type MultisigCluster = {
  ownerKey: string;
  chain: ProbeChain;
  contract: string;
  owners: string[];
  safes: { address: string; threshold: number; withdrawn: number; balance: number | null; balanceAtMs: number | null }[];
  byExchange: { exchange: string; amount: number; transfers: number }[];
  total: number;
  firstMs: number;
  lastMs: number;
  /** True when every entry's signer set was read at its own withdrawal block. */
  ownersVerified: boolean;
  entries: ClusterEntry[];
};

export const ownerKeyOf = (owners: readonly string[]) => [...new Set(owners.map((o) => o.toLowerCase()))].sort().join(",");

/** Withdrawals in this scan that landed on a Safe with a known signer set. */
export function clusterEntries(input: {
  chain: ProbeChain;
  contract: string;
  trace: TraceResult;
  safes: ReadonlyMap<string, SafeOwnerSnapshot>;
}): ClusterEntry[] {
  return input.trace.withdrawals.flatMap((w) => {
    // A snapshot read at this withdrawal's block (`address@block`) wins over the address-level (current) one.
    const safe = input.safes.get(`${w.to.toLowerCase()}@${w.transfer.blockNumber}`) ?? input.safes.get(w.to.toLowerCase());
    if (!safe) return [];
    return [{
      chain: input.chain, contract: input.contract, safe: w.to.toLowerCase(), exchange: w.exchange, amount: w.amount,
      atMs: w.atMs, ownerKey: ownerKeyOf(safe.owners), threshold: safe.threshold, ownersAt: safe.ownersAt ?? "current",
      transfer: { ...w.transfer, chain: input.chain, creditedAmount: w.amount },
    }];
  });
}

/** Union by (chain, tx, log index), keep the first-seen signer set, drop entries older than the 72h window. */
export function mergeClusterEntries(previous: readonly ClusterEntry[], current: readonly ClusterEntry[], nowMs: number): ClusterEntry[] {
  const key = (e: ClusterEntry) => `${e.chain}:${e.transfer.tx}:${e.transfer.logIndex}`;
  const out = new Map(previous.map((e) => [key(e), e]));
  for (const e of current) {
    const old = out.get(key(e));
    // Keep the first-seen signer set, except that a set read at the event block replaces a current-only one.
    if (!old || (old.ownersAt !== "event" && e.ownersAt === "event")) out.set(key(e), e);
  }
  return [...out.values()]
    .filter((e) => nowMs - e.atMs <= MULTISIG_RULES.windowMs)
    .sort((a, b) => a.atMs - b.atMs || a.transfer.logIndex - b.transfer.logIndex)
    .slice(-MULTISIG_RULES.maxEntries);
}

/** Group by exact signer set. Partial overlap never merges: each distinct set is its own cluster. */
export function buildClusters(entries: readonly ClusterEntry[], balances: ReadonlyMap<string, SafeOwnerSnapshot> = new Map()): MultisigCluster[] {
  const groups = new Map<string, ClusterEntry[]>();
  for (const e of entries) {
    const k = `${e.chain}:${e.contract}:${e.ownerKey}`;
    const list = groups.get(k);
    if (list) list.push(e);
    else groups.set(k, [e]);
  }
  return [...groups.values()]
    .map((list) => {
      const safes = new Map<string, MultisigCluster["safes"][number]>();
      const exchanges = new Map<string, { exchange: string; amount: number; transfers: number }>();
      for (const e of list) {
        const snap = balances.get(e.safe);
        const s = safes.get(e.safe) ?? { address: e.safe, threshold: e.threshold, withdrawn: 0, balance: snap?.balance ?? null, balanceAtMs: snap?.balance === null || !snap ? null : snap.observedAtMs };
        s.withdrawn += e.amount;
        safes.set(e.safe, s);
        const x = exchanges.get(e.exchange) ?? { exchange: e.exchange, amount: 0, transfers: 0 };
        x.amount += e.amount;
        x.transfers++;
        exchanges.set(e.exchange, x);
      }
      return {
        ownerKey: list[0].ownerKey, chain: list[0].chain, contract: list[0].contract, owners: list[0].ownerKey.split(","),
        safes: [...safes.values()].sort((a, b) => b.withdrawn - a.withdrawn),
        byExchange: [...exchanges.values()].sort((a, b) => b.amount - a.amount),
        total: list.reduce((sum, e) => sum + e.amount, 0),
        firstMs: list[0].atMs, lastMs: list.at(-1)!.atMs, entries: list,
        ownersVerified: list.every((e) => e.ownersAt === "event"),
      };
    })
    .sort((a, b) => b.total - a.total);
}
