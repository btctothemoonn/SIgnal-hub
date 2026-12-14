// Event detection for the independent scanner, over the logs already stored by the cursor-based reader (no log RPC).
// Each finding is a row keyed by on-chain identity, never a window snapshot:
//   - exchange withdrawals: (chain, tx, log index), from a labelled exchange hot wallet to a non-exchange address;
//   - batch distributions (集中提币后批量分发): batch id = origin withdrawal (chain, contract, tx, log index), or the
//     first leg when no withdrawal funded it; legs keyed by (batch, tx, log index), counted for 72h by chain time;
//   - same-signer Safes (多签集中提币): signer set read at the withdrawal's own block (probeSafe blockTag), grouped by
//     the exact set with buildClusters; balances per (chain, token, Safe) at a recorded block.
// Reused from phase 1 unchanged: LabelLookup semantics, DISPERSAL_RULES / MULTISIG_RULES thresholds, probeSafe,
// ownerKeyOf, buildClusters. Not reused (see the phase-1 review): fixed blocks-per-second windows, the 24h rolling
// re-read, the per-case ledger and the chain+address Safe cache.
import type { FetchLike, ChainReader } from "./altcoin-probe-chain.ts";
import { DISPERSAL_RULES } from "./altcoin-probe-dispersal.ts";
import { buildClusters, MULTISIG_RULES, ownerKeyOf, type ClusterEntry, type MultisigCluster, type SafeOwnerSnapshot } from "./altcoin-probe-multisig.ts";
import { probeSafe } from "./altcoin-probe-safe.ts";
import type { LabelLookup, ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES } from "./onchain-scan-config.ts";
import { ScanBudgetError } from "./onchain-scan-meter.ts";
import { batchTokenBalances } from "./onchain-scan-multicall.ts";
import type { ScanStore, StoredLog } from "./onchain-scan-store.ts";

const ZERO = "0x0000000000000000000000000000000000000000";
const hex = (n: number) => `0x${n.toString(16)}`;
/** Chain order of two logs: block, then log index. */
export const after = (a: { blockNumber: number; logIndex: number }, b: { blockNumber: number; logIndex: number }) =>
  a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex > b.logIndex);

export function exchangeOf(lookup: LabelLookup, chain: ProbeChain, address: string, hotOnly = false) {
  const e = lookup(chain, address);
  if (!e) return null;
  if (e.role === "exchange_hot" || (!hotOnly && e.role === "exchange_deposit")) return e.exchange ?? e.label;
  return null;
}

/** Same test as phase 1's batch detection: no label, or only an activity/new-wallet hint. */
export function unlabelled(lookup: LabelLookup, chain: ProbeChain, address: string) {
  const e = lookup(chain, address);
  return !e || e.source === "nonce" || e.role === "unknown" || e.role === "new_wallet";
}

// ── exchange withdrawals ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Record withdrawals among logs after the contract's detection mark, up to the chain cursor, and queue a Safe check
 * for each (recipient, block). The mark only moves when the run had a price, so nothing is skipped for lack of one.
 */
export function recordWithdrawals(store: ScanStore, input: { chain: ProbeChain; contract: string; lookup: LabelLookup; minTokens: number; nowMs: number }) {
  const { chain, contract, lookup } = input;
  const markKey = `withdrawalMark:${chain}:${contract}`;
  const mark = Number(store.meta(markKey) ?? -1);
  const upTo = store.cursor(chain)?.block ?? -1;
  if (upTo <= mark) return { added: 0, queued: 0 };
  const rows = store.db.prepare("SELECT * FROM transfer_log WHERE chain=? AND contract=? AND block>? AND block<=? ORDER BY block, log_index")
    .all(chain, contract, mark, upTo) as Record<string, unknown>[];
  const insert = store.db.prepare(`INSERT OR IGNORE INTO withdrawal (chain, contract, tx, log_index, block, block_hash, tx_index, at_ms, at_exact,
    exchange, from_addr, to_addr, amount, raw, decimals) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const queue = store.db.prepare("INSERT OR IGNORE INTO safe_queue (chain, address, block, status, updated_ms) VALUES (?,?,?, 'pending', ?)");
  const kind = store.db.prepare("SELECT is_contract FROM addr_kind WHERE chain=? AND address=?");
  let added = 0, queued = 0;
  store.db.exec("BEGIN");
  try {
    for (const r of rows) {
      const from = String(r.from_addr), to = String(r.to_addr), amount = Number(r.amount);
      if (amount < input.minTokens) continue;
      const exchange = exchangeOf(lookup, chain, from, true);
      if (!exchange || exchangeOf(lookup, chain, to)) continue;
      added += Number(insert.run(chain, contract, r.tx, r.log_index, r.block, r.block_hash, r.tx_index, r.at_ms, r.at_exact, exchange, from, to,
        amount, r.raw, r.decimals).changes);
      const k = kind.get(chain, to) as { is_contract: number } | undefined;
      if (!k || Number(k.is_contract) === 1) queued += Number(queue.run(chain, to, r.block, input.nowMs).changes);
    }
    store.setMeta(markKey, String(upTo));
    store.db.exec("COMMIT");
  } catch (error) { store.db.exec("ROLLBACK"); throw error; }
  return { added, queued };
}

// ── Safe signer sets at the event block ───────────────────────────────────────────────────────────────────────────

const HISTORY_MISSING = /missing trie|header not found|state.*(not available|pruned|unavailable)|historical|archive|block.*not found|unknown block|old data/i;

export type SafeCheckRun = { checked: number; safes: number; notSafe: number; latestOnly: number; failed: number; pending: number };

/**
 * Work the Safe queue oldest first, at most SCAN_RULES.maxSafeChecksPerRun entries: getCode once per address (EOAs
 * leave the queue), then getThreshold/getOwners at the withdrawal's block. When the node has no state for that block,
 * the current set is stored with source "latest" and the cluster says so. Transport errors and 429s keep the entry
 * pending (attempts counted); a budget refusal stops the run and leaves the rest for the next one.
 */
export async function checkSafes(store: ScanStore, input: { chain: ProbeChain; reader: ChainReader; rpcUrl: string; fetchImpl: FetchLike; nowMs: number }): Promise<SafeCheckRun> {
  const { chain, nowMs } = input;
  const run: SafeCheckRun = { checked: 0, safes: 0, notSafe: 0, latestOnly: 0, failed: 0, pending: 0 };
  const todo = store.db.prepare("SELECT address, block, attempts FROM safe_queue WHERE chain=? AND status='pending' ORDER BY updated_ms, block LIMIT ?")
    .all(chain, SCAN_RULES.maxSafeChecksPerRun) as { address: string; block: number; attempts: number }[];
  const setStatus = store.db.prepare("UPDATE safe_queue SET status=?, attempts=?, last_error=?, updated_ms=? WHERE chain=? AND address=? AND block=?");
  for (const item of todo) {
    const attempts = Number(item.attempts) + 1;
    try {
      let kind = store.db.prepare("SELECT is_contract FROM addr_kind WHERE chain=? AND address=?").get(chain, item.address) as { is_contract: number } | undefined;
      if (!kind) {
        const code = await input.reader.code(item.address);
        kind = { is_contract: typeof code === "string" && code.length > 2 ? 1 : 0 };
        store.db.prepare("INSERT OR REPLACE INTO addr_kind (chain, address, is_contract, checked_ms) VALUES (?,?,?,?)").run(chain, item.address, kind.is_contract, nowMs);
      }
      run.checked++;
      if (Number(kind.is_contract) !== 1) {
        setStatus.run("not_safe", attempts, null, nowMs, chain, item.address, item.block);
        run.notSafe++;
        continue;
      }
      const opts = { rpcUrls: { [chain]: input.rpcUrl }, fetcher: input.fetchImpl };
      let source: "event_block" | "latest" = "event_block";
      let info;
      try {
        info = await probeSafe(chain, item.address, { ...opts, blockTag: hex(Number(item.block)) });
      } catch (error) {
        if (error instanceof ScanBudgetError || !HISTORY_MISSING.test(error instanceof Error ? error.message : String(error))) throw error;
        source = "latest";
        info = await probeSafe(chain, item.address, opts);
      }
      if (!info) {
        setStatus.run("not_safe", attempts, null, nowMs, chain, item.address, item.block);
        run.notSafe++;
        continue;
      }
      store.db.prepare(`INSERT OR REPLACE INTO safe_signers (chain, address, block, threshold, owners, owner_key, source, observed_ms)
        VALUES (?,?,?,?,?,?,?,?)`).run(chain, item.address, item.block, info.threshold, JSON.stringify(info.owners), ownerKeyOf(info.owners), source, nowMs);
      setStatus.run("done", attempts, null, nowMs, chain, item.address, item.block);
      run.safes++;
      if (source === "latest") run.latestOnly++;
    } catch (error) {
      if (error instanceof ScanBudgetError) break;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      setStatus.run(attempts >= SCAN_RULES.safeMaxAttempts ? "failed" : "pending", attempts, message, nowMs, chain, item.address, item.block);
      run.failed++;
    }
  }
  run.pending = Number((store.db.prepare("SELECT COUNT(*) AS n FROM safe_queue WHERE chain=? AND status='pending'").get(chain) as { n: number }).n);
  return run;
}

export type ClusterView = MultisigCluster & { signerSource: "event_block" | "latest" | "mixed" };

/** How far back an accumulation episode may reach (bounded work; withdrawals themselves are kept 90 days). */
export const EPISODE_LOOKBACK_MS = 14 * 24 * 3600_000;

/**
 * Same-signer Safe clusters of one contract (exact signer set, ≥ 2 Safes), as accumulation episodes: an episode keeps
 * extending while each next withdrawal of the same signer set comes within 72h of the previous one, and it is shown
 * until 72h after its last withdrawal. (A plain rolling 72h window cut the real CT case: Bitget's 2.38M on 12-11
 * 12:57 UTC fell 26 minutes outside it although the accumulation never paused for more than a day.)
 */
export function contractClusters(store: ScanStore, chain: ProbeChain, contract: string, nowMs: number): ClusterView[] {
  const gap = MULTISIG_RULES.windowMs;
  const rows = store.db.prepare(`SELECT w.*, s.owner_key, s.threshold, s.source, s.owners FROM withdrawal w
    JOIN safe_signers s ON s.chain=w.chain AND s.address=w.to_addr AND s.block=w.block
    WHERE w.chain=? AND w.contract=? AND w.at_ms>=? AND w.at_ms<=? ORDER BY w.at_ms, w.block, w.log_index`).all(chain, contract, nowMs - EPISODE_LOOKBACK_MS, nowMs) as Record<string, unknown>[];
  const sourceOf = new Map<string, string>();
  const all: ClusterEntry[] = rows.map((r) => {
    sourceOf.set(`${r.tx}:${r.log_index}`, String(r.source));
    return {
      chain, contract, safe: String(r.to_addr), exchange: String(r.exchange), amount: Number(r.amount), atMs: Number(r.at_ms),
      ownerKey: String(r.owner_key), threshold: Number(r.threshold), ownersAt: r.source === "latest" ? "current" : "event",
      transfer: {
        chain, tx: String(r.tx), blockNumber: Number(r.block), blockHash: String(r.block_hash), transactionIndex: Number(r.tx_index),
        logIndex: Number(r.log_index), atMs: Number(r.at_ms), from: String(r.from_addr), to: String(r.to_addr), rawAmount: String(r.raw),
        decimals: Number(r.decimals), amount: Number(r.amount), creditedAmount: Number(r.amount),
      },
    };
  });
  // Per signer set: the latest episode (walk back from the last withdrawal while gaps stay ≤ 72h), if still live.
  const bySet = new Map<string, ClusterEntry[]>();
  for (const e of all) { const list = bySet.get(e.ownerKey) ?? []; list.push(e); bySet.set(e.ownerKey, list); }
  const entries: ClusterEntry[] = [];
  for (const list of bySet.values()) {
    if (nowMs - list.at(-1)!.atMs > gap) continue;
    let i = list.length - 1;
    while (i > 0 && list[i].atMs - list[i - 1].atMs <= gap) i--;
    entries.push(...list.slice(i));
  }
  // Balances of THIS token only, each with the block it was read at.
  const balances = new Map<string, SafeOwnerSnapshot>();
  for (const b of store.db.prepare("SELECT address, amount, at_ms FROM safe_balance WHERE chain=? AND contract=?").all(chain, contract) as Record<string, unknown>[]) {
    balances.set(String(b.address), { chain, address: String(b.address), threshold: 0, owners: [], balance: Number(b.amount), observedAtMs: Number(b.at_ms) });
  }
  return buildClusters(entries, balances).filter((c) => c.safes.length >= MULTISIG_RULES.minSafes).map((c) => {
    const sources = new Set(c.entries.map((e) => sourceOf.get(`${e.transfer.tx}:${e.transfer.logIndex}`)));
    return { ...c, signerSource: sources.size > 1 ? "mixed" : sources.has("latest") ? "latest" : "event_block" };
  });
}

/** Token balances of the clustered Safes, read at the chain cursor's block (multicall, one call per 100 Safes). */
export async function refreshSafeBalances(store: ScanStore, input: { chain: ProbeChain; contract: string; decimals: number; reader: ChainReader; safes: readonly string[]; nowMs: number }) {
  const block = store.cursor(input.chain)?.block;
  if (!input.safes.length || block === undefined) return 0;
  const { rows, calls } = await batchTokenBalances(input.reader, input.safes, input.contract, 100, hex(block));
  const scale = BigInt(10) ** BigInt(input.decimals);
  const up = store.db.prepare("INSERT OR REPLACE INTO safe_balance (chain, contract, address, block, raw, amount, at_ms) VALUES (?,?,?,?,?,?,?)");
  for (const r of rows) {
    if (r.tokenRaw === null) continue;
    up.run(input.chain, input.contract, r.address, block, r.tokenRaw.toString(), Number(r.tokenRaw / scale) + Number(r.tokenRaw % scale) / Number(scale), input.nowMs);
  }
  return calls;
}

// ── batch distributions ───────────────────────────────────────────────────────────────────────────────────────────

export type BatchRow = {
  id: string; chain: ProbeChain; contract: string; source: string; originTx: string | null; originLog: number | null; originBlock: number | null;
  originExchange: string | null; originAmount: number | null; startBlock: number; startLog: number; startMs: number; openedMs: number;
  status: "active" | "closed"; summary: BatchSummary | null; updatedMs: number;
};

export type FollowUpKind = "exchange_return" | "swap" | "secondary_transfer" | "back_to_source";

export type BatchSummary = {
  recipients: number;
  legs: number;
  distributed: number;
  firstLegMs: number | null;
  lastLegMs: number | null;
  /** Recipients with no earlier inbound of this token in the stored logs (≤ 7 days, from the scan's coverage start). */
  freshRecipients: number;
  /** Inflows to the source after the start: further exchange withdrawals, and everything else. */
  moreWithdrawn: number;
  otherIn: number;
  toExchange: number;
  otherOut: number;
  /** Origin + inflows − outflows since the start; null without an origin (pre-existing holdings are unknown). */
  remaining: number | null;
  /** Outflows exceeded what was observed coming in: the source also spent earlier holdings. */
  usedPriorHoldings: boolean;
  followUps: Record<FollowUpKind, { recipients: number; amount: number; transfers: number }>;
  /** Recipient count per run while it changed (same event id across snapshots: e.g. 230 → 292 → 500). */
  growth: { atMs: number; recipients: number }[];
  timesInterpolated: number;
};

const toBatch = (r: Record<string, unknown>): BatchRow => ({
  id: String(r.id), chain: r.chain as ProbeChain, contract: String(r.contract), source: String(r.source),
  originTx: (r.origin_tx as string | null) ?? null, originLog: r.origin_log === null ? null : Number(r.origin_log),
  originBlock: r.origin_block === null ? null : Number(r.origin_block), originExchange: (r.origin_exchange as string | null) ?? null,
  originAmount: r.origin_amount === null ? null : Number(r.origin_amount), startBlock: Number(r.start_block), startLog: Number(r.start_log),
  startMs: Number(r.start_ms), openedMs: Number(r.opened_ms), status: r.status as BatchRow["status"],
  summary: r.summary ? JSON.parse(String(r.summary)) as BatchSummary : null, updatedMs: Number(r.updated_ms),
});

export function batches(store: ScanStore, chain: ProbeChain, contract: string): BatchRow[] {
  return (store.db.prepare("SELECT * FROM batch WHERE chain=? AND contract=? ORDER BY start_ms").all(chain, contract) as Record<string, unknown>[]).map(toBatch);
}

export function batchRecipients(store: ScanStore, batchId: string): { address: string; blockNumber: number; logIndex: number }[] {
  return (store.db.prepare(`SELECT to_addr, block, log_index FROM batch_leg WHERE batch_id=? ORDER BY block, log_index`).all(batchId) as Record<string, unknown>[])
    .reduce<{ address: string; blockNumber: number; logIndex: number }[]>((out, r) => {
      if (!out.some((x) => x.address === r.to_addr)) out.push({ address: String(r.to_addr), blockNumber: Number(r.block), logIndex: Number(r.log_index) });
      return out;
    }, []);
}

/**
 * Open batches for senders that reached ≥ minRecipients distinct unlabelled recipients within 6h of chain time
 * (log timestamps, not a blocks-per-second constant). Looks back from the previous run minus 6h, so a stopped scanner
 * picks up where it left off. One active batch per source: later withdrawals into it are inflows of that batch.
 */
export function openBatches(store: ScanStore, input: { chain: ProbeChain; contract: string; lookup: LabelLookup; sinceMs: number; nowMs: number }) {
  const { chain, contract, lookup, nowMs } = input;
  const candidates = store.db.prepare(`SELECT from_addr, COUNT(DISTINCT to_addr) AS n FROM transfer_log WHERE chain=? AND contract=? AND at_ms>=?
    GROUP BY from_addr HAVING n >= ?`).all(chain, contract, input.sinceMs, DISPERSAL_RULES.minRecipients) as { from_addr: string }[];
  let opened = 0;
  for (const { from_addr: source } of candidates) {
    if (source === ZERO || !unlabelled(lookup, chain, source)) continue;
    const active = store.db.prepare("SELECT 1 FROM batch WHERE chain=? AND contract=? AND source=? AND status='active'").get(chain, contract, source);
    if (active) continue;
    const outs = store.logsFrom(chain, contract, [source], -1).filter((l) => l.atMs >= input.sinceMs && l.to !== source && unlabelled(lookup, chain, l.to));
    // Earliest leg whose next 6h of chain time reach the recipient threshold (two pointers, distinct-recipient counts).
    let start: StoredLog | null = null;
    const counts = new Map<string, number>();
    for (let i = 0, j = 0; i < outs.length; i++) {
      for (; j < outs.length && outs[j].atMs - outs[i].atMs <= DISPERSAL_RULES.windowMs; j++) counts.set(outs[j].to, (counts.get(outs[j].to) ?? 0) + 1);
      if (counts.size >= DISPERSAL_RULES.minRecipients) { start = outs[i]; break; }
      const left = (counts.get(outs[i].to) ?? 1) - 1;
      if (left) counts.set(outs[i].to, left); else counts.delete(outs[i].to);
    }
    if (!start) continue;
    // A pool or router receives from many counterparties; a distributing wallet from a few.
    const inbound = store.db.prepare(`SELECT COUNT(DISTINCT from_addr) AS n FROM transfer_log WHERE chain=? AND contract=? AND to_addr=? AND at_ms>=? AND at_ms<=?`)
      .get(chain, contract, source, start.atMs - SCAN_RULES.batchLifeMs, start.atMs + DISPERSAL_RULES.windowMs) as { n: number };
    if (Number(inbound.n) > DISPERSAL_RULES.maxInboundCounterparties) continue;
    const origin = (store.db.prepare(`SELECT * FROM withdrawal WHERE chain=? AND contract=? AND to_addr=? AND at_ms>=? AND (block<? OR (block=? AND log_index<?))
      ORDER BY block DESC, log_index DESC LIMIT 1`).get(chain, contract, source, start.atMs - SCAN_RULES.batchLifeMs, start.blockNumber, start.blockNumber, start.logIndex) as Record<string, unknown> | undefined) ?? null;
    const id = origin ? `${chain}:${contract}:${origin.tx}:${origin.log_index}` : `${chain}:${contract}:${source}:${start.tx}:${start.logIndex}`;
    const r = store.db.prepare(`INSERT OR IGNORE INTO batch (id, chain, contract, source, origin_tx, origin_log, origin_block, origin_exchange, origin_amount,
      start_block, start_log, start_ms, opened_ms, status, updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'active', ?)`).run(
      id, chain, contract, source, origin?.tx ?? null, origin ? Number(origin.log_index) : null, origin ? Number(origin.block) : null,
      origin ? String(origin.exchange) : null, origin ? Number(origin.amount) : null,
      origin ? Number(origin.block) : start.blockNumber, origin ? Number(origin.log_index) : start.logIndex - 1,
      origin ? Number(origin.at_ms) : start.atMs, nowMs, nowMs);
    opened += Number(r.changes);
  }
  return opened;
}

function classify(lookup: LabelLookup, chain: ProbeChain, source: string, to: string): FollowUpKind {
  if (to === source) return "back_to_source";
  if (exchangeOf(lookup, chain, to)) return "exchange_return";
  return lookup(chain, to)?.role === "dex" ? "swap" : "secondary_transfer";
}

/**
 * Add this batch's new legs (insert-or-ignore by tx + log index, so re-reading never double counts) and recompute its
 * summary from the stored logs. Follow-ups count only transfers strictly after the recipient's own first leg, each
 * log once, classified with today's labels. After 72h the batch closes with its last summary frozen.
 */
export function updateBatch(store: ScanStore, batch: BatchRow, lookup: LabelLookup, nowMs: number): BatchRow {
  const { chain, contract, source } = batch;
  const startPos = { blockNumber: batch.startBlock, logIndex: batch.startLog };
  const endMs = batch.startMs + SCAN_RULES.batchLifeMs;
  const sourceLogs = store.logsFrom(chain, contract, [source], batch.startBlock - 1).filter((l) => after(l, startPos) && l.atMs <= endMs);
  const insertLeg = store.db.prepare(`INSERT OR IGNORE INTO batch_leg (batch_id, tx, log_index, block, at_ms, at_exact, to_addr, amount, raw)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  let toExchange = 0, otherOut = 0;
  for (const l of sourceLogs) {
    if (l.to === source) continue;
    if (unlabelled(lookup, chain, l.to)) insertLeg.run(batch.id, l.tx, l.logIndex, l.blockNumber, l.atMs, l.atExact ? 1 : 0, l.to, l.amount, l.rawAmount);
    else if (exchangeOf(lookup, chain, l.to)) toExchange += l.amount;
    else otherOut += l.amount;
  }
  const legs = store.db.prepare("SELECT to_addr, amount, at_ms, at_exact, block, log_index FROM batch_leg WHERE batch_id=? ORDER BY block, log_index").all(batch.id) as Record<string, unknown>[];
  const distributed = legs.reduce((s, l) => s + Number(l.amount), 0);
  const recipients = batchRecipients(store, batch.id);
  // Inflows to the source after the start (the origin itself is the start position and is excluded).
  const inflows = store.db.prepare(`SELECT tx, log_index, block, amount, from_addr, at_ms FROM transfer_log WHERE chain=? AND contract=? AND to_addr=? AND block>=? AND at_ms<=?`)
    .all(chain, contract, source, batch.startBlock, endMs) as Record<string, unknown>[];
  let moreWithdrawn = 0, otherIn = 0;
  for (const r of inflows) {
    if (!after({ blockNumber: Number(r.block), logIndex: Number(r.log_index) }, startPos)) continue;
    if (exchangeOf(lookup, chain, String(r.from_addr), true)) moreWithdrawn += Number(r.amount); else otherIn += Number(r.amount);
  }
  // Fresh recipients: no inbound of this token before their first leg in the stored logs.
  const priorIn = store.db.prepare("SELECT 1 FROM transfer_log WHERE chain=? AND contract=? AND to_addr=? AND (block<? OR (block=? AND log_index<?)) LIMIT 1");
  const freshRecipients = recipients.filter((r) => !priorIn.get(chain, contract, r.address, r.blockNumber, r.blockNumber, r.logIndex)).length;
  const followUps: BatchSummary["followUps"] = {
    exchange_return: { recipients: 0, amount: 0, transfers: 0 }, swap: { recipients: 0, amount: 0, transfers: 0 },
    secondary_transfer: { recipients: 0, amount: 0, transfers: 0 }, back_to_source: { recipients: 0, amount: 0, transfers: 0 },
  };
  const firstLeg = new Map(recipients.map((r) => [r.address, r]));
  const who = new Map<FollowUpKind, Set<string>>();
  const minBlock = recipients.reduce((m, r) => Math.min(m, r.blockNumber), Number.MAX_SAFE_INTEGER);
  for (const l of store.logsFrom(chain, contract, recipients.map((r) => r.address), minBlock - 1)) {
    if (!after(l, firstLeg.get(l.from)!) || l.atMs > endMs) continue;
    const kind = classify(lookup, chain, source, l.to);
    followUps[kind].amount += l.amount;
    followUps[kind].transfers++;
    const set = who.get(kind) ?? new Set<string>();
    set.add(l.from);
    who.set(kind, set);
  }
  for (const [kind, set] of who) followUps[kind].recipients = set.size;
  const remaining = batch.originAmount === null ? null : batch.originAmount + moreWithdrawn + otherIn - distributed - toExchange - otherOut;
  const prev = batch.summary;
  const growth = [...(prev?.growth ?? [])];
  if (!growth.length || growth.at(-1)!.recipients !== recipients.length) growth.push({ atMs: nowMs, recipients: recipients.length });
  const summary: BatchSummary = {
    recipients: recipients.length, legs: legs.length, distributed,
    firstLegMs: legs.length ? Number(legs[0].at_ms) : null, lastLegMs: legs.length ? Number(legs.at(-1)!.at_ms) : null,
    freshRecipients, moreWithdrawn, otherIn, toExchange, otherOut,
    remaining: remaining === null ? null : Math.max(0, remaining), usedPriorHoldings: remaining !== null && remaining < -1e-9,
    followUps, growth: growth.slice(-24), timesInterpolated: legs.filter((l) => Number(l.at_exact) !== 1).length,
  };
  const status = nowMs > endMs ? "closed" : "active";
  store.db.prepare("UPDATE batch SET summary=?, status=?, updated_ms=? WHERE id=?").run(JSON.stringify(summary), status, nowMs, batch.id);
  return { ...batch, summary, status, updatedMs: nowMs };
}

export type ContractDetect = { withdrawals: number; opened: number; batches: BatchRow[]; clusters: ClusterView[] };

/** All event work for one contract after a scan (pure local work; Safe checks and balances run in the runner). */
export function detectContract(store: ScanStore, input: { chain: ProbeChain; contract: string; lookup: LabelLookup; price: number | null; nowMs: number }): ContractDetect {
  const { chain, contract, lookup, nowMs } = input;
  const w = input.price ? recordWithdrawals(store, { chain, contract, lookup, minTokens: SCAN_RULES.minTransferUsd / input.price, nowMs }) : { added: 0 };
  const lastKey = `batchScan:${chain}:${contract}`;
  const last = Number(store.meta(lastKey) ?? 0);
  const sinceMs = Math.max(nowMs - SCAN_RULES.logRetentionMs, (last || nowMs) - DISPERSAL_RULES.windowMs - 3600_000);
  const opened = openBatches(store, { chain, contract, lookup, sinceMs, nowMs });
  store.setMeta(lastKey, String(nowMs));
  const list = batches(store, chain, contract).map((b) => (b.status === "active" ? updateBatch(store, b, lookup, nowMs) : b));
  return { withdrawals: w.added, opened, batches: list, clusters: contractClusters(store, chain, contract, nowMs) };
}
