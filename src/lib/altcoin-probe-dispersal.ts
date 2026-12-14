// 山寨尽调「集中提币后批量分发」: one wallet takes a block of coins (usually an exchange withdrawal) and fans it out to many
// unlabelled addresses in small amounts that sit below the per-transfer tracking threshold. Pure and bounded: the worker
// passes this scan's logs plus the stored events, and writes the merged events back to SQLite.
import type { LabelLookup, ProbeChain, ProbeTransferEvidence } from "./altcoin-probe-types.ts";
import type { ProbeTransfer, TraceResult } from "./altcoin-probe-trace.ts";

/** A small Transfer log kept without a block-header lookup (no extra RPC); its exact time is unknown. */
export type UntimedTransfer = Omit<ProbeTransfer, "atMs"> & { atMs?: number };

export const DISPERSAL_RULES = {
  /** Distinct unlabelled recipients needed before one sender counts as a batch distribution. */
  minRecipients: 20,
  /** Legs must fall within this span after the first leg (measured in blocks at the chain's typical block time). */
  windowMs: 6 * 3600_000,
  /** A sender that receives from more counterparties than this looks like a pool or a router, not a wallet. */
  maxInboundCounterparties: 3,
  /** Per-scan bounds keep CPU and memory flat on the VPS. */
  maxSendersPerScan: 5,
  maxLegsPerEvent: 1000,
  maxFollowUpsPerEvent: 500,
  maxEventsStored: 10,
} as const;

const BLOCK_MS: Record<ProbeChain, number> = { ethereum: 12_000, base: 2_000, bsc: 450 };

export type DispersalLeg = {
  to: string;
  amount: number;
  rawAmount: string;
  tx: string;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  /** Exact block time when the log was also a tracked (≥ threshold) transfer; null for small untimed legs. */
  atMs: number | null;
};

/** Later actions of batch recipients. Gas top-ups are native transfers the token scan does not read yet (structure only). */
export type DispersalFollowUp = {
  kind: "gas_topup" | "exchange_return" | "secondary_transfer" | "swap";
  recipient: string;
  /** Exchange name for exchange_return, counterparty address otherwise. */
  counterparty: string;
  amount: number;
  asset: "token" | "native";
  tx: string;
  blockNumber: number;
  logIndex: number;
};

export type DispersalEvent = {
  id: string;
  chain: ProbeChain;
  contract: string;
  source: string;
  /** The withdrawal that funded the batch, with full evidence. Null when the sender already held the coins. */
  origin: (ProbeTransferEvidence & { exchange: string }) | null;
  firstAmount: number | null;
  distributed: number;
  /** Coins the sender sent to labelled addresses (exchanges, routers) after the origin; not part of the batch. */
  otherOut: number;
  remaining: number | null;
  recipients: number;
  legs: DispersalLeg[];
  followUps: DispersalFollowUp[];
  truncated: boolean;
  firstSeenMs: number;
  updatedMs: number;
  scans: number;
};

const legKey = (t: { tx: string; logIndex: number }) => `${t.tx}:${t.logIndex}`;
const blockOrder = (a: UntimedTransfer, b: UntimedTransfer) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
const unlabelled = (lookup: LabelLookup, chain: ProbeChain, address: string) => {
  const entity = lookup(chain, address);
  return !entity || entity.source === "nonce" || entity.role === "unknown" || entity.role === "new_wallet";
};

function totals(event: Omit<DispersalEvent, "distributed" | "recipients" | "remaining">) {
  const distributed = event.legs.reduce((sum, leg) => sum + leg.amount, 0);
  const recipients = new Set(event.legs.map((leg) => leg.to)).size;
  const remaining = event.firstAmount === null ? null : Math.max(0, event.firstAmount - distributed - event.otherOut);
  return { ...event, distributed, recipients, remaining };
}

/**
 * Find batch distributions in one scan. `transfers` are the traced (timed) logs, `small` the below-threshold logs the
 * reader kept without timestamps; both are de-duplicated by transaction hash and log index.
 */
export function detectDispersals(input: {
  chain: ProbeChain;
  contract: string;
  trace: TraceResult;
  transfers: readonly UntimedTransfer[];
  small?: readonly UntimedTransfer[];
  lookup: LabelLookup;
  nowMs: number;
}): DispersalEvent[] {
  const { chain } = input;
  // One label read per address per scan; the memo lives only for this call.
  const memo = new Map<string, ReturnType<LabelLookup>>();
  const lookup: LabelLookup = (c, address) => {
    if (!memo.has(address)) memo.set(address, input.lookup(c, address));
    return memo.get(address)!;
  };
  const seen = new Set<string>();
  const all: UntimedTransfer[] = [];
  for (const t of [...input.transfers, ...(input.small ?? [])]) {
    const key = legKey(t);
    if (seen.has(key) || t.from === t.to || !(t.amount > 0)) continue;
    seen.add(key);
    all.push({ ...t, from: t.from.toLowerCase(), to: t.to.toLowerCase() });
  }
  all.sort(blockOrder);
  const outByFrom = new Map<string, UntimedTransfer[]>();
  const inbound = new Map<string, Set<string>>();
  for (const t of all) {
    const out = outByFrom.get(t.from);
    if (out) out.push(t);
    else outByFrom.set(t.from, [t]);
    const senders = inbound.get(t.to) ?? new Set<string>();
    senders.add(t.from);
    inbound.set(t.to, senders);
  }
  const origins = new Map(input.trace.withdrawals.map((w) => [w.to.toLowerCase(), w] as const));
  const windowBlocks = Math.ceil(DISPERSAL_RULES.windowMs / BLOCK_MS[chain]);
  const candidates: DispersalEvent[] = [];
  for (const [source, outs] of outByFrom) {
    if (outs.length < DISPERSAL_RULES.minRecipients) continue;
    if ((inbound.get(source)?.size ?? 0) > DISPERSAL_RULES.maxInboundCounterparties) continue;
    if (!unlabelled(lookup, chain, source)) continue;
    const withdrawal = origins.get(source) ?? null;
    const after = withdrawal
      ? outs.filter((t) => blockOrder(t, withdrawal.transfer) > 0)
      : outs;
    const batch = after.filter((t) => unlabelled(lookup, chain, t.to));
    if (new Set(batch.map((t) => t.to)).size < DISPERSAL_RULES.minRecipients) continue;
    const startBlock = batch[0].blockNumber;
    const inWindow = batch.filter((t) => t.blockNumber - startBlock <= windowBlocks);
    if (new Set(inWindow.map((t) => t.to)).size < DISPERSAL_RULES.minRecipients) continue;
    const otherOut = after.filter((t) => !unlabelled(lookup, chain, t.to)).reduce((sum, t) => sum + t.amount, 0);
    const legs = inWindow.slice(0, DISPERSAL_RULES.maxLegsPerEvent).map<DispersalLeg>((t) => ({
      to: t.to, amount: t.amount, rawAmount: t.rawAmount, tx: t.tx, blockNumber: t.blockNumber,
      blockHash: t.blockHash, logIndex: t.logIndex, atMs: Number.isFinite(t.atMs) && t.atMs! > 0 ? t.atMs! : null,
    }));
    const recipients = new Set(legs.map((leg) => leg.to));
    const followUps: DispersalFollowUp[] = [];
    for (const recipient of recipients) {
      for (const t of outByFrom.get(recipient) ?? []) {
        if (followUps.length >= DISPERSAL_RULES.maxFollowUpsPerEvent) break;
        const entity = lookup(chain, t.to);
        const exchange = entity?.role === "exchange_hot" || entity?.role === "exchange_deposit" ? entity.exchange ?? entity.label : null;
        followUps.push({
          kind: exchange ? "exchange_return" : entity?.role === "dex" ? "swap" : "secondary_transfer",
          recipient, counterparty: exchange ?? t.to, amount: t.amount, asset: "token",
          tx: t.tx, blockNumber: t.blockNumber, logIndex: t.logIndex,
        });
      }
    }
    const origin = withdrawal
      ? { ...withdrawal.transfer, chain, creditedAmount: withdrawal.amount, exchange: withdrawal.exchange }
      : null;
    const anchor = origin ?? legs[0];
    candidates.push(totals({
      id: `${chain}:${input.contract}:${source}:${anchor.tx}:${anchor.logIndex}`,
      chain, contract: input.contract, source, origin, firstAmount: withdrawal?.amount ?? null, otherOut, legs,
      followUps, truncated: inWindow.length > legs.length, firstSeenMs: input.nowMs, updatedMs: input.nowMs, scans: 1,
    }));
  }
  return candidates
    .sort((a, b) => (b.firstAmount ?? b.distributed) - (a.firstAmount ?? a.distributed))
    .slice(0, DISPERSAL_RULES.maxSendersPerScan);
}

/** Attach later actions to their batch. Duplicates (same kind, tx, log, recipient) and non-members are ignored. */
export function attachFollowUps(event: DispersalEvent, items: readonly DispersalFollowUp[]): DispersalEvent {
  const members = new Set(event.legs.map((leg) => leg.to));
  const keyOf = (f: DispersalFollowUp) => `${f.kind}:${f.tx}:${f.logIndex}:${f.recipient}`;
  const byKey = new Map(event.followUps.map((f) => [keyOf(f), f]));
  for (const item of items) {
    const recipient = item.recipient.toLowerCase();
    if (!members.has(recipient) || byKey.size >= DISPERSAL_RULES.maxFollowUpsPerEvent) continue;
    byKey.set(keyOf({ ...item, recipient }), { ...item, recipient });
  }
  return { ...event, followUps: [...byKey.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex) };
}

export function summarizeFollowUps(event: DispersalEvent) {
  const by = (kind: DispersalFollowUp["kind"]) => {
    const rows = event.followUps.filter((f) => f.kind === kind);
    return { recipients: new Set(rows.map((f) => f.recipient)).size, amount: rows.reduce((s, f) => s + (f.asset === "token" ? f.amount : 0), 0) };
  };
  return { gas: by("gas_topup"), exchange: by("exchange_return"), secondary: by("secondary_transfer"), swap: by("swap") };
}

/**
 * Merge this scan into the stored events. The same batch keeps one id across scans: legs and follow-ups are unioned by
 * transaction hash and log index, so a rescan never counts a transfer twice, and legs that slid out of the 24h log
 * window stay counted. A batch without an exchange origin is matched by sender.
 */
export function mergeDispersals(previous: readonly DispersalEvent[], current: readonly DispersalEvent[], nowMs: number): DispersalEvent[] {
  const out = new Map(previous.map((e) => [e.id, e]));
  for (const next of current) {
    const prev = out.get(next.id)
      ?? (next.origin ? undefined : [...out.values()].find((e) => !e.origin && e.chain === next.chain && e.contract === next.contract && e.source === next.source));
    if (!prev) { out.set(next.id, next); continue; }
    const legs = new Map(prev.legs.map((leg) => [legKey(leg), leg]));
    for (const leg of next.legs) if (legs.size < DISPERSAL_RULES.maxLegsPerEvent || legs.has(legKey(leg))) legs.set(legKey(leg), leg);
    const merged = attachFollowUps({ ...prev, legs: [...legs.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex) }, next.followUps);
    out.delete(next.id);
    out.set(prev.id, totals({
      ...merged,
      origin: prev.origin ?? next.origin,
      firstAmount: prev.firstAmount ?? next.firstAmount,
      // Each scan recomputes the sender's other outflows from the logs it sees; keep the larger (logs only age out).
      otherOut: Math.max(prev.otherOut, next.otherOut),
      truncated: prev.truncated || next.truncated || legs.size >= DISPERSAL_RULES.maxLegsPerEvent,
      updatedMs: nowMs,
      scans: prev.scans + 1,
    }));
  }
  return [...out.values()].sort((a, b) => b.updatedMs - a.updatedMs).slice(0, DISPERSAL_RULES.maxEventsStored);
}
