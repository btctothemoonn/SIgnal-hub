// 山寨尽调「集中提币后批量分发」: one wallet takes a block of coins (usually an exchange withdrawal) and fans it out to many
// unlabelled addresses in small amounts that sit below the per-transfer tracking threshold. Pure and bounded, except for
// `resolveDispersalWindows`, which pins the 6h window with a few verified block headers when the node gave no log times.
import type { LabelLookup, ProbeChain, ProbeTransferEvidence } from "./altcoin-probe-types.ts";
import type { ProbeTransfer, TraceResult } from "./altcoin-probe-trace.ts";

/** A Transfer log whose block time may be unknown (small logs are kept without a header lookup). */
export type UntimedTransfer = Omit<ProbeTransfer, "atMs"> & { atMs?: number };

export const DISPERSAL_RULES = {
  /** Distinct unlabelled recipients needed before one sender counts as a batch distribution. */
  minRecipients: 20,
  /** Legs must fall within this span of chain time after the first leg. */
  windowMs: 6 * 3600_000,
  /** A sender that receives from more counterparties than this looks like a pool or a router, not a wallet. */
  maxInboundCounterparties: 3,
  /** Per-scan and per-event bounds keep CPU and memory flat on the VPS; totals say "至少" once a bound is hit. */
  maxSendersPerScan: 5,
  maxLegsPerEvent: 2000,
  maxFollowUpsPerEvent: 500,
  maxEventsStored: 10,
} as const;

export type DispersalLeg = {
  to: string;
  amount: number;
  rawAmount: string;
  decimals: number;
  tx: string;
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  logIndex: number;
  /** Block time from a verified header or the log itself; null when unknown (never 0). */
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
  /** The withdrawal that funded the batch, with full evidence. Null when no withdrawal was observed. */
  origin: (ProbeTransferEvidence & { exchange: string }) | null;
  firstAmount: number | null;
  /** Other coins the sender received after the origin (later withdrawals included), observed in the scanned logs. */
  otherIn: number;
  distributed: number;
  /** Coins the sender sent to labelled addresses (exchanges, routers) after the origin; not part of the batch. */
  otherOut: number;
  /** Outflow not covered by the observed origin and later inflows: from inventory the scans never saw. */
  unattributed: number;
  /** Observed coins still at the sender; null without an origin or when the legs were truncated. */
  remaining: number | null;
  recipients: number;
  /** Recipients with no earlier receipt of this token in the scanned logs (whether the wallet is new is unverified). */
  freshRecipients: number;
  legs: DispersalLeg[];
  followUps: DispersalFollowUp[];
  /** Legs or follow-ups hit a bound: totals are lower bounds. */
  truncated: boolean;
  followUpsTruncated: boolean;
  firstSeenMs: number;
  updatedMs: number;
  scans: number;
};

type Key = { blockNumber: number; logIndex: number };
const legKey = (t: { tx: string; logIndex: number }) => `${t.tx}:${t.logIndex}`;
const blockOrder = (a: Key, b: Key) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
const known = (ms: number | null | undefined): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms > 0;

type DetectInput = {
  chain: ProbeChain;
  contract: string;
  trace: TraceResult;
  transfers: readonly UntimedTransfer[];
  small?: readonly UntimedTransfer[];
  lookup: LabelLookup;
  nowMs: number;
  /** Block times pinned by `resolveDispersalWindows` (verified headers). */
  blockTimes?: ReadonlyMap<number, number>;
};

function memoLookup(lookup: LabelLookup): LabelLookup {
  const memo = new Map<string, ReturnType<LabelLookup>>();
  return (c, address) => {
    if (!memo.has(address)) memo.set(address, lookup(c, address));
    return memo.get(address)!;
  };
}
const unlabelled = (lookup: LabelLookup, chain: ProbeChain, address: string) => {
  const entity = lookup(chain, address);
  return !entity || entity.source === "nonce" || entity.role === "unknown" || entity.role === "new_wallet";
};
const exchangeOf = (lookup: LabelLookup, chain: ProbeChain, address: string) => {
  const entity = lookup(chain, address);
  if (!entity || entity.source === "nonce") return null;
  return entity.role === "exchange_hot" || entity.role === "exchange_deposit" ? entity.exchange ?? entity.label : null;
};

/** De-duplicated logs in block order, plus per-sender plans: the origin and the outgoing legs after it. */
function plan(input: DetectInput) {
  const lookup = memoLookup(input.lookup);
  const { chain } = input;
  const seen = new Set<string>();
  const all: UntimedTransfer[] = [];
  for (const t of [...input.transfers, ...(input.small ?? [])]) {
    const key = legKey(t);
    if (seen.has(key) || t.from === t.to || !(t.amount > 0)) continue;
    seen.add(key);
    all.push({ ...t, from: t.from.toLowerCase(), to: t.to.toLowerCase() });
  }
  all.sort(blockOrder);
  const outBy = new Map<string, UntimedTransfer[]>(), inBy = new Map<string, UntimedTransfer[]>();
  for (const t of all) {
    (outBy.get(t.from) ?? outBy.set(t.from, []).get(t.from)!).push(t);
    (inBy.get(t.to) ?? inBy.set(t.to, []).get(t.to)!).push(t);
  }
  const senders = [];
  for (const [source, outs] of outBy) {
    if (outs.length < DISPERSAL_RULES.minRecipients) continue;
    if (new Set((inBy.get(source) ?? []).map((t) => t.from)).size > DISPERSAL_RULES.maxInboundCounterparties) continue;
    if (!unlabelled(lookup, chain, source)) continue;
    // The batch starts at the earliest exchange withdrawal that precedes the first unlabelled leg.
    const withdrawals = (inBy.get(source) ?? []).filter((t) => exchangeOf(lookup, chain, t.from));
    const firstLeg = outs.find((t) => unlabelled(lookup, chain, t.to));
    const origin = firstLeg ? withdrawals.filter((w) => blockOrder(w, firstLeg) < 0)[0] ?? null : null;
    const after = origin ? outs.filter((t) => blockOrder(t, origin) > 0) : outs;
    const batch = after.filter((t) => unlabelled(lookup, chain, t.to));
    if (new Set(batch.map((t) => t.to)).size < DISPERSAL_RULES.minRecipients) continue;
    senders.push({ source, origin, after, batch, inbound: inBy.get(source) ?? [] });
  }
  return { lookup, all, outBy, inBy, senders };
}

const timeOf = (t: UntimedTransfer, times?: ReadonlyMap<number, number>) =>
  known(t.atMs) ? t.atMs : times?.get(t.blockNumber) ?? null;

/**
 * Decide which legs fall inside the window from chain time. Legs without a time are placed by monotonicity against
 * known times; a leg that cannot be placed is left out and counted as unverified.
 */
function windowed(batch: UntimedTransfer[], times?: ReadonlyMap<number, number>) {
  const start = timeOf(batch[0], times);
  if (start === null) return { inside: [] as UntimedTransfer[], unverified: batch.length };
  const end = start + DISPERSAL_RULES.windowMs;
  const stamps = batch.map((t) => timeOf(t, times));
  let lastIn = 0, firstOut = batch.length;
  stamps.forEach((ms, i) => {
    if (ms === null) return;
    if (ms <= end) lastIn = Math.max(lastIn, i);
    else firstOut = Math.min(firstOut, i);
  });
  const inside = batch.slice(0, lastIn + 1);
  return { inside, unverified: Math.max(0, firstOut - lastIn - 1) };
}

/**
 * When logs carry no block time, pin each candidate's window with verified headers: the first leg, the last leg and,
 * if the batch is longer than the window, a binary search for the boundary (≤ ~log2(n) headers per sender).
 */
export async function resolveDispersalWindows(
  input: DetectInput,
  getTimes: (blocks: Map<number, string>) => Promise<Map<number, number>>,
): Promise<Map<number, number>> {
  const times = new Map(input.blockTimes ?? []);
  const fetchTimes = async (legs: UntimedTransfer[]) => {
    const missing = new Map(legs.filter((t) => timeOf(t, times) === null).map((t) => [t.blockNumber, t.blockHash] as const));
    if (missing.size) for (const [block, ms] of await getTimes(missing)) times.set(block, ms);
  };
  const { senders } = plan(input);
  for (const { batch, origin } of senders.slice(0, DISPERSAL_RULES.maxSendersPerScan)) {
    await fetchTimes([...(origin ? [origin] : []), batch[0], batch.at(-1)!]);
    const start = timeOf(batch[0], times);
    if (start === null || (timeOf(batch.at(-1)!, times) ?? Infinity) <= start + DISPERSAL_RULES.windowMs) continue;
    let lo = 0, hi = batch.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      await fetchTimes([batch[mid]]);
      if ((timeOf(batch[mid], times) ?? Infinity) <= start + DISPERSAL_RULES.windowMs) lo = mid;
      else hi = mid;
    }
  }
  return times;
}

/** Evidence time: a verified chain time, or NaN (serialised as null) with `timeUnknown` — never a fake 0. */
function withTime<T extends object>(evidence: T, ms: number | null): T & { atMs: number; timeUnknown?: boolean } {
  return ms === null ? { ...evidence, atMs: Number.NaN, timeUnknown: true } : { ...evidence, atMs: ms };
}

function toLeg(t: UntimedTransfer, times?: ReadonlyMap<number, number>): DispersalLeg {
  return {
    to: t.to, amount: t.amount, rawAmount: t.rawAmount, decimals: t.decimals, tx: t.tx, blockNumber: t.blockNumber,
    blockHash: t.blockHash, transactionIndex: t.transactionIndex, logIndex: t.logIndex, atMs: timeOf(t, times),
  };
}

function recompute(event: DispersalEvent): DispersalEvent {
  const distributed = event.legs.reduce((sum, leg) => sum + leg.amount, 0);
  const recipients = new Set(event.legs.map((leg) => leg.to)).size;
  const available = (event.firstAmount ?? 0) + event.otherIn;
  const used = distributed + event.otherOut;
  return {
    ...event, distributed, recipients,
    unattributed: event.origin ? Math.max(0, used - available) : 0,
    remaining: event.origin && !event.truncated ? Math.max(0, available - used) : null,
  };
}

/**
 * Attach later token moves of batch recipients. A move counts only after that recipient's own receipt (block, log
 * order); identity is the log (tx, log index), so a reclassification (e.g. a label arriving later) replaces, not adds.
 */
export function trackFollowUps(event: DispersalEvent, transfers: readonly UntimedTransfer[], lookup: LabelLookup): DispersalEvent {
  const receipts = new Map<string, DispersalLeg>();
  for (const leg of event.legs) {
    const prev = receipts.get(leg.to);
    if (!prev || blockOrder(leg, prev) < 0) receipts.set(leg.to, leg);
  }
  const items: DispersalFollowUp[] = [];
  for (const t of transfers) {
    const from = t.from.toLowerCase();
    const receipt = receipts.get(from);
    if (!receipt || blockOrder(t, receipt) <= 0 || from === event.source) continue;
    const to = t.to.toLowerCase();
    const exchange = exchangeOf(lookup, event.chain, to);
    const entity = lookup(event.chain, to);
    items.push({
      kind: exchange ? "exchange_return" : entity?.role === "dex" ? "swap" : "secondary_transfer",
      recipient: from, counterparty: exchange ?? to, amount: t.amount, asset: "token",
      tx: t.tx, blockNumber: t.blockNumber, logIndex: t.logIndex,
    });
  }
  return attachFollowUps(event, items);
}

/** Attach later actions to their batch. Non-members are ignored; the same log (tx, log index, asset) is kept once. */
export function attachFollowUps(event: DispersalEvent, items: readonly DispersalFollowUp[]): DispersalEvent {
  const members = new Set(event.legs.map((leg) => leg.to));
  const keyOf = (f: DispersalFollowUp) => `${f.asset}:${f.tx}:${f.logIndex}:${f.recipient}`;
  const byKey = new Map(event.followUps.map((f) => [keyOf(f), f]));
  let truncated = event.followUpsTruncated ?? false;
  for (const item of items) {
    const recipient = item.recipient.toLowerCase();
    if (!members.has(recipient)) continue;
    const key = keyOf({ ...item, recipient });
    if (!byKey.has(key) && byKey.size >= DISPERSAL_RULES.maxFollowUpsPerEvent) { truncated = true; continue; }
    byKey.set(key, { ...item, recipient });
  }
  return { ...event, followUpsTruncated: truncated, followUps: [...byKey.values()].sort(blockOrder) };
}

export function summarizeFollowUps(event: DispersalEvent) {
  const by = (kind: DispersalFollowUp["kind"]) => {
    const rows = event.followUps.filter((f) => f.kind === kind);
    return { recipients: new Set(rows.map((f) => f.recipient)).size, amount: rows.reduce((s, f) => s + (f.asset === "token" ? f.amount : 0), 0) };
  };
  return { gas: by("gas_topup"), exchange: by("exchange_return"), secondary: by("secondary_transfer"), swap: by("swap"), truncated: event.followUpsTruncated ?? false };
}

/**
 * Find batch distributions in one scan. `transfers` are the traced (timed) logs, `small` the below-threshold logs the
 * reader kept; both are de-duplicated by transaction hash and log index.
 */
export function detectDispersals(input: DetectInput): DispersalEvent[] {
  const { chain } = input;
  const { lookup, all, inBy, senders } = plan(input);
  const events: DispersalEvent[] = [];
  for (const { source, origin, after, batch, inbound } of senders) {
    const { inside, unverified } = windowed(batch, input.blockTimes);
    if (new Set(inside.map((t) => t.to)).size < DISPERSAL_RULES.minRecipients) continue;
    const kept = inside.slice(0, DISPERSAL_RULES.maxLegsPerEvent);
    const legs = kept.map((t) => toLeg(t, input.blockTimes));
    const otherOut = after.filter((t) => !unlabelled(lookup, chain, t.to)).reduce((sum, t) => sum + t.amount, 0);
    const otherIn = origin ? inbound.filter((t) => blockOrder(t, origin) > 0).reduce((sum, t) => sum + t.amount, 0) : 0;
    const fresh = new Set(legs.filter((leg) => !(inBy.get(leg.to) ?? []).some((t) => blockOrder(t, leg) < 0)).map((leg) => leg.to));
    const originEvidence = origin
      ? withTime({ ...origin, chain, creditedAmount: origin.amount, exchange: exchangeOf(lookup, chain, origin.from)! }, timeOf(origin, input.blockTimes))
      : null;
    const anchor = origin ?? kept[0];
    let event: DispersalEvent = recompute({
      id: `${chain}:${input.contract}:${source}:${anchor.tx}:${anchor.logIndex}`,
      chain, contract: input.contract, source, origin: originEvidence, firstAmount: origin?.amount ?? null,
      otherIn, distributed: 0, otherOut, unattributed: 0, remaining: null, recipients: 0, freshRecipients: fresh.size,
      legs, followUps: [], truncated: inside.length > kept.length || unverified > 0, followUpsTruncated: false,
      firstSeenMs: input.nowMs, updatedMs: input.nowMs, scans: 1,
    });
    event = trackFollowUps(event, all, lookup);
    events.push(event);
  }
  return events
    .sort((a, b) => (b.firstAmount ?? b.distributed) - (a.firstAmount ?? a.distributed))
    .slice(0, DISPERSAL_RULES.maxSendersPerScan);
}

/**
 * Merge this scan into the stored events. A batch keeps its id and origin across scans: it is matched by id, then by any
 * shared leg (so a scan that no longer sees the origin withdrawal still lands on the original batch), then, for batches
 * without an origin, by sender. Legs and follow-ups are unioned by log identity, so rescans never count twice.
 */
export function mergeDispersals(previous: readonly DispersalEvent[], current: readonly DispersalEvent[], nowMs: number): DispersalEvent[] {
  const out = new Map(previous.map((e) => [e.id, e]));
  for (const next of current) {
    const nextLegs = new Set(next.legs.map(legKey));
    const prev = out.get(next.id)
      ?? [...out.values()].find((e) => e.chain === next.chain && e.contract === next.contract && e.legs.some((l) => nextLegs.has(legKey(l))))
      ?? (next.origin ? undefined : [...out.values()].find((e) => !e.origin && e.chain === next.chain && e.contract === next.contract && e.source === next.source));
    if (!prev) { out.set(next.id, next); continue; }
    const legs = new Map(prev.legs.map((leg) => [legKey(leg), leg]));
    let truncated = prev.truncated || next.truncated;
    for (const leg of next.legs) {
      const old = legs.get(legKey(leg));
      if (old) { if (old.atMs === null && leg.atMs !== null) legs.set(legKey(leg), leg); continue; }
      if (legs.size >= DISPERSAL_RULES.maxLegsPerEvent) { truncated = true; continue; }
      legs.set(legKey(leg), leg);
    }
    const merged = attachFollowUps({ ...prev, legs: [...legs.values()].sort(blockOrder), followUpsTruncated: prev.followUpsTruncated || next.followUpsTruncated }, next.followUps);
    out.delete(next.id);
    out.set(prev.id, recompute({
      ...merged,
      origin: prev.origin ?? next.origin,
      firstAmount: prev.firstAmount ?? next.firstAmount,
      // Each scan recomputes the sender's other flows from the logs it sees; keep the larger (logs only age out).
      otherIn: Math.max(prev.otherIn ?? 0, next.otherIn),
      otherOut: Math.max(prev.otherOut, next.otherOut),
      freshRecipients: Math.max(prev.freshRecipients ?? 0, next.freshRecipients),
      truncated,
      updatedMs: nowMs,
      scans: prev.scans + 1,
    }));
  }
  return [...out.values()].sort((a, b) => b.updatedMs - a.updatedMs).slice(0, DISPERSAL_RULES.maxEventsStored);
}

/** Recipients of stored batches, so the reader keeps their small onward moves in later scans. */
export function batchRecipients(events: readonly DispersalEvent[], chain: ProbeChain, contract: string) {
  return new Set(events.filter((e) => e.chain === chain && e.contract === contract).flatMap((e) => e.legs.map((l) => l.to)));
}
