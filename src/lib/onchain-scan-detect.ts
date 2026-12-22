// Event detection for the independent scanner, over the logs already stored by the cursor-based reader (no log RPC).
// Every detector is driven by block marks and chain time (the cursor block's time), never by the machine clock, so a
// scanner that is catching up after a stop finds exactly what a live one would have found. Each finding is a row
// keyed by on-chain identity:
//   - exchange withdrawals: (chain, tx, log index), from a labelled exchange hot wallet to a non-exchange address;
//   - batch distributions (集中提币后批量分发): id = origin withdrawal (chain, contract, tx, log index), or the first
//     leg when no withdrawal funded it; legs keyed by (batch, tx, log index), counted for 72h of chain time;
//   - same-signer Safes (多签集中提币): code and signer set read at the withdrawal's own block; withdrawals of one exact
//     signer set form persisted accumulation episodes (stable id, entries assigned once, gap ≤ 72h of chain time).
// Phase 2's own logic: only the label lookup (exchange / DEX labels) is shared with the phase-1 case worker.
import { createHash } from "node:crypto";
import type { LabelLookup, ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES, safeMessage } from "./onchain-scan-config.ts";
import { ScanBudgetError } from "./onchain-scan-meter.ts";
import { batchTokenBalances } from "./onchain-scan-multicall.ts";
import { RpcError, type RpcReader } from "./onchain-scan-rpc.ts";
import type { ScanStore, StoredLog } from "./onchain-scan-store.ts";

const ZERO = "0x0000000000000000000000000000000000000000";
const hex = (n: number) => `0x${n.toString(16)}`;
const markKey = (kind: string, chain: ProbeChain, contract: string) => `${kind}:${chain}:${contract}`;
const mark = (store: ScanStore, kind: string, chain: ProbeChain, contract: string) => Number(store.meta(markKey(kind, chain, contract)) ?? -1);

/** Chain order of two logs: block, then log index. */
export const after = (a: { blockNumber: number; logIndex: number }, b: { blockNumber: number; logIndex: number }) =>
  a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex > b.logIndex);

export function exchangeOf(lookup: LabelLookup, chain: ProbeChain, address: string, hotOnly = false) {
  const e = lookup(chain, address);
  if (!e) return null;
  if (e.role === "exchange_hot" || (!hotOnly && e.role === "exchange_deposit")) return e.exchange ?? e.label;
  return null;
}

/** No label, or only an activity/new-wallet hint. */
export function unlabelled(lookup: LabelLookup, chain: ProbeChain, address: string) {
  const e = lookup(chain, address);
  return !e || e.source === "nonce" || e.role === "unknown" || e.role === "new_wallet";
}

export const ownerKeyOf = (owners: readonly string[]) => [...new Set(owners.map((o) => o.toLowerCase()))].sort().join(",");

// ── exchange withdrawals ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Record withdrawals among logs after the contract's withdrawal mark, up to the chain cursor, and queue a Safe check
 * for every (recipient, block). Without a price nothing is decided and the mark stays: batch detection waits behind
 * this mark too, so a missing price delays events instead of losing their exchange origin.
 */
export function recordWithdrawals(store: ScanStore, input: { chain: ProbeChain; contract: string; lookup: LabelLookup; minTokens: number | null; nowMs: number }) {
  const { chain, contract, lookup } = input;
  let from = mark(store, "withdrawalMark", chain, contract);
  const upTo = store.cursor(chain)?.block ?? -1;
  if (upTo <= from) return { added: 0, queued: 0, waiting: false };
  if (input.minTokens === null) return { added: 0, queued: 0, waiting: true };
  const insert = store.db.prepare(`INSERT OR IGNORE INTO withdrawal (chain, contract, tx, log_index, block, block_hash, tx_index, at_ms, at_exact,
    exchange, from_addr, to_addr, amount, raw, decimals) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const queue = store.db.prepare("INSERT OR IGNORE INTO safe_queue (chain, address, block, status, next_ms, updated_ms) VALUES (?,?,?, 'pending', 0, ?)");
  let added = 0, queued = 0;
  while (from < upTo) from = store.tx(() => {
    const end = store.detectionEnd(chain, contract, from, upTo);
    for (const l of store.logsBetween(chain, contract, from, end)) {
      if (l.amount < input.minTokens!) continue;
      const exchange = exchangeOf(lookup, chain, l.from, true);
      if (!exchange || exchangeOf(lookup, chain, l.to)) continue;
      added += Number(insert.run(chain, contract, l.tx, l.logIndex, l.blockNumber, l.blockHash, l.transactionIndex, l.atMs, l.atExact ? 1 : 0,
        exchange, l.from, l.to, l.amount, l.rawAmount, l.decimals).changes);
      queued += Number(queue.run(chain, l.to, l.blockNumber, input.nowMs).changes);
    }
    store.setMeta(markKey("withdrawalMark", chain, contract), String(end));
    return end;
  });
  return { added, queued, waiting: false };
}

// ── Safe code and signer sets at the event block ──────────────────────────────────────────────────────────────────

export type SafeInfo = { threshold: number; owners: string[] };
const GET_THRESHOLD = "0xe75235b8";
const GET_OWNERS = "0xa0e67e2b";

function decodeSafe(thresholdHex: string, ownersHex: string): SafeInfo | null {
  if (!/^0x[0-9a-f]{64}$/i.test(thresholdHex) || !/^0x(?:[0-9a-f]{64}){2,}$/i.test(ownersHex)) return null;
  const [offset, count, ...ownerWords] = ownersHex.slice(2).match(/.{64}/g)!;
  if (BigInt(`0x${offset}`) !== BigInt(32) || BigInt(`0x${count}`) !== BigInt(ownerWords.length)) return null;
  const threshold = BigInt(thresholdHex);
  if (threshold < BigInt(1) || threshold > BigInt(ownerWords.length)) return null;
  const owners: string[] = [];
  for (const w of ownerWords) {
    if (!/^0{24}[0-9a-f]{40}$/i.test(w) || BigInt(`0x${w}`) <= BigInt(1)) return null;
    owners.push(`0x${w.slice(24).toLowerCase()}`);
  }
  return new Set(owners).size === owners.length ? { threshold: Number(threshold), owners } : null;
}

const isHexAnswer = (r: unknown) => typeof r === "string" && /^0x([0-9a-f]{2})*$/i.test(r);

/** Safe signer interface at `blockTag`; null when the contract is not a Safe (reverts or returns nothing usable). */
export async function readSafe(reader: RpcReader, address: string, blockTag: string): Promise<SafeInfo | null> {
  // An eth_call answer must be hex ("0x" = nothing returned): null or junk is a node failure (retried), never "not a
  // Safe" (PM #95 R1).
  const call = async (data: string) => {
    try { return await reader.rpc<string>("eth_call", [{ to: address, data }, blockTag], isHexAnswer); } catch (error) {
      if (error instanceof RpcError && error.kind === "revert") return "";
      throw error;
    }
  };
  const threshold = await call(GET_THRESHOLD);
  if (typeof threshold !== "string" || !/^0x[0-9a-f]{64}$/i.test(threshold) || BigInt(threshold) === BigInt(0)) return null;
  const owners = await call(GET_OWNERS);
  return typeof owners === "string" ? decodeSafe(threshold, owners) : null;
}

/** A getCode answer must be hex: null or junk is a failure (retried), never "no code". */
const isHex = (r: unknown) => typeof r === "string" && /^0x[0-9a-f]*$/i.test(r);

type CodeAt = "code" | "none" | "code_now_unknown_then" | "none_now_unknown_then";

/**
 * Did `address` have code at `block`? Uses what is already known (code seen at or before a block stays; no code at a
 * block means none before it either), else getCode at the block. A node without that state answers from "latest", and
 * that answer is never taken as the state at the event block: both "code now" and "no code now" are reported as
 * unknown-then (nothing is cached), so the entry is re-read at its block later.
 */
async function codeAt(store: ScanStore, reader: RpcReader, chain: ProbeChain, address: string, block: number, nowMs: number): Promise<CodeAt> {
  const known = store.db.prepare("SELECT code_from, nocode_to FROM addr_code WHERE chain=? AND address=?").get(chain, address) as { code_from: number | null; nocode_to: number | null } | undefined;
  if (known?.code_from !== null && known?.code_from !== undefined && block >= Number(known.code_from)) return "code";
  if (known?.nocode_to !== null && known?.nocode_to !== undefined && block <= Number(known.nocode_to)) return "none";
  const save = (codeFrom: number | null, nocodeTo: number | null) => store.db.prepare(`INSERT INTO addr_code (chain, address, code_from, nocode_to, checked_ms) VALUES (?,?,?,?,?)
    ON CONFLICT (chain, address) DO UPDATE SET code_from=CASE WHEN excluded.code_from IS NULL THEN code_from WHEN code_from IS NULL THEN excluded.code_from ELSE MIN(code_from, excluded.code_from) END,
    nocode_to=CASE WHEN excluded.nocode_to IS NULL THEN nocode_to WHEN nocode_to IS NULL THEN excluded.nocode_to ELSE MAX(nocode_to, excluded.nocode_to) END, checked_ms=excluded.checked_ms`)
    .run(chain, address, codeFrom, nocodeTo, nowMs);
  try {
    const code = await reader.rpc<string>("eth_getCode", [address, hex(block)], isHex);
    const has = typeof code === "string" && code.length > 2;
    save(has ? block : null, has ? null : block);
    return has ? "code" : "none";
  } catch (error) {
    if (!(error instanceof RpcError) || error.kind !== "history") throw error;
    const code = await reader.rpc<string>("eth_getCode", [address, "latest"], isHex);
    return typeof code === "string" && code.length > 2 ? "code_now_unknown_then" : "none_now_unknown_then";
  }
}

export type SafeCheckRun = { checked: number; safes: number; notSafe: number; inferred: number; upgraded: number; retrying: number; pending: number };

const backoff = (attempts: number) => Math.min(SCAN_RULES.safeRetryMaxMs, SCAN_RULES.safeRetryBaseMs * 2 ** Math.max(0, attempts - 1));

/**
 * Work the due Safe queue in block order, at most SCAN_RULES.maxSafeChecksPerRun entries:
 * - pending: code at the event block, then getThreshold/getOwners at the event block. If the node has no state for
 *   that block, the current signers are stored as an inference (`latest`) and the entry is re-read at the event block
 *   later (status inferred, up to historyMaxAttempts).
 * - Node trouble (429, HTTP, network, JSON-RPC errors) never ends an entry: it backs off (1 min doubling, ≤ 6 h) and is
 *   retried until it succeeds. A budget refusal stops the run.
 */
export async function checkSafes(store: ScanStore, input: { chain: ProbeChain; reader: RpcReader; nowMs: number; limit?: number }): Promise<SafeCheckRun> {
  const { chain, reader, nowMs } = input;
  const run: SafeCheckRun = { checked: 0, safes: 0, notSafe: 0, inferred: 0, upgraded: 0, retrying: 0, pending: 0 };
  const todo = store.db.prepare(`SELECT address, block, status, attempts, history_attempts FROM safe_queue WHERE chain=? AND status IN ('pending','inferred') AND next_ms<=?
    ORDER BY block LIMIT ?`).all(chain, nowMs, input.limit ?? SCAN_RULES.maxSafeChecksPerRun) as { address: string; block: number; status: string; attempts: number; history_attempts: number }[];
  const setStatus = store.db.prepare("UPDATE safe_queue SET status=?, attempts=?, history_attempts=?, next_ms=?, last_error=?, updated_ms=? WHERE chain=? AND address=? AND block=?");
  const saveSigners = store.db.prepare(`INSERT OR REPLACE INTO safe_signers (chain, address, block, threshold, owners, owner_key, source, observed_ms) VALUES (?,?,?,?,?,?,?,?)`);
  for (const item of todo) {
    const block = Number(item.block);
    const tag = hex(block);
    let attempts = Number(item.attempts);
    const historyAttempts = Number(item.history_attempts);
    try {
      run.checked++;
      if (item.status === "inferred") {
        // Re-read the event block for an entry that so far only has the current signers.
        let info: SafeInfo | null;
        try { info = await readSafe(reader, item.address, tag); } catch (error) {
          if (!(error instanceof RpcError) || error.kind !== "history") throw error;
          const n = historyAttempts + 1;
          setStatus.run(n >= SCAN_RULES.historyMaxAttempts ? "done" : "inferred", attempts, n, nowMs + SCAN_RULES.historyRetryMs, "no state at event block", nowMs, chain, item.address, block);
          continue;
        }
        if (!info) {
          store.db.prepare("DELETE FROM safe_signers WHERE chain=? AND address=? AND block=?").run(chain, item.address, block);
          setStatus.run("not_safe", attempts, historyAttempts + 1, 0, null, nowMs, chain, item.address, block);
          run.notSafe++;
          continue;
        }
        saveSigners.run(chain, item.address, block, info.threshold, JSON.stringify(info.owners), ownerKeyOf(info.owners), "event_block", nowMs);
        setStatus.run("done", attempts, historyAttempts + 1, 0, null, nowMs, chain, item.address, block);
        run.upgraded++;
        continue;
      }
      const code = await codeAt(store, reader, chain, item.address, block, nowMs);
      // Unknown at the event block and not a Safe now: no verdict yet; re-read at the event block later.
      // After historyMaxAttempts re-reads it stays unknown (never "not a Safe" without evidence) and is re-read once a
      // day, so a node that regains the state still gets it checked; the status shows it as a coverage gap.
      const historyUnknown = (reason: string) => {
        const n = historyAttempts + 1;
        const slow = n >= SCAN_RULES.historyMaxAttempts;
        setStatus.run("pending", attempts + 1, n, nowMs + (slow ? SCAN_RULES.historyUnknownRetryMs : SCAN_RULES.historyRetryMs), slow ? `${reason}; daily re-check` : reason, nowMs, chain, item.address, block);
        run.retrying++;
      };
      if (code === "none_now_unknown_then") { historyUnknown("no state at event block, no code now"); continue; }
      if (code === "none") {
        setStatus.run("not_safe", attempts + 1, historyAttempts, 0, null, nowMs, chain, item.address, block);
        run.notSafe++;
        continue;
      }
      let source: "event_block" | "latest" = "event_block";
      let info: SafeInfo | null = null;
      if (code === "code") {
        try { info = await readSafe(reader, item.address, tag); } catch (error) {
          if (!(error instanceof RpcError) || error.kind !== "history") throw error;
          source = "latest";
        }
      } else source = "latest";
      if (source === "latest") info = await readSafe(reader, item.address, "latest");
      if (!info && source === "latest") { historyUnknown("no state at event block, not a Safe now"); continue; }
      if (!info) {
        setStatus.run("not_safe", attempts + 1, historyAttempts, 0, null, nowMs, chain, item.address, block);
        run.notSafe++;
        continue;
      }
      saveSigners.run(chain, item.address, block, info.threshold, JSON.stringify(info.owners), ownerKeyOf(info.owners), source, nowMs);
      if (source === "latest") {
        setStatus.run("inferred", attempts + 1, historyAttempts, nowMs + SCAN_RULES.historyRetryMs, "no state at event block", nowMs, chain, item.address, block);
        run.inferred++;
      } else {
        setStatus.run("done", attempts + 1, historyAttempts, 0, null, nowMs, chain, item.address, block);
      }
      run.safes++;
    } catch (error) {
      if (error instanceof ScanBudgetError) break;
      attempts++;
      const category = error instanceof RpcError ? `${error.kind}${error.code !== null ? ` ${error.code}` : ""}` : safeMessage(error).slice(0, 80);
      setStatus.run(item.status, attempts, historyAttempts, nowMs + backoff(attempts), category, nowMs, chain, item.address, block);
      run.retrying++;
    }
  }
  run.pending = Number((store.db.prepare("SELECT COUNT(*) AS n FROM safe_queue WHERE chain=? AND status='pending'").get(chain) as { n: number }).n);
  return run;
}

// ── accumulation episodes of one exact signer set ─────────────────────────────────────────────────────────────────

type EpisodeRow = { id: string; first_ms: number; last_ms: number };

function refreshEpisode(store: ScanStore, id: string, nowMs: number) {
  const r = store.db.prepare(`SELECT MIN(w.at_ms) AS f, MAX(w.at_ms) AS l, COUNT(*) AS n FROM safe_episode_entry e
    JOIN withdrawal w ON w.chain=e.chain AND w.tx=e.tx AND w.log_index=e.log_index WHERE e.episode_id=?`).get(id) as { f: number | null; l: number | null; n: number };
  if (!Number(r.n)) store.db.prepare("UPDATE safe_episode SET status='empty', updated_ms=? WHERE id=?").run(nowMs, id);
  else store.db.prepare("UPDATE safe_episode SET first_ms=?, last_ms=?, status=CASE WHEN status='empty' THEN 'open' ELSE status END, updated_ms=? WHERE id=?").run(Number(r.f), Number(r.l), nowMs, id);
}

const episodeId = (chain: ProbeChain, contract: string, key: string, basis: string, tx: string, log: number) =>
  `${chain}:${contract}:multisig:${createHash("sha256").update(key).digest("hex").slice(0, 16)}:${basis === "current" ? "inferred:" : ""}${tx}:${log}`;

/**
 * Re-derive one episode from the entries it still holds: an episode whose members lost their evidence may now have a
 * gap > 72h. It is cut into runs of entries with gaps ≤ 72h. The run holding the withdrawal the id was made from keeps
 * the id (the first run if that withdrawal left); every other run becomes its own episode with an id of its own (from
 * its first entry, made unique if that would repeat an id still in use). No entries left → empty (never shown).
 */
function rebuildEpisode(store: ScanStore, id: string, nowMs: number) {
  const ep = store.db.prepare("SELECT chain, contract, owner_key, basis FROM safe_episode WHERE id=?").get(id) as { chain: ProbeChain; contract: string; owner_key: string; basis: string } | undefined;
  if (!ep) return;
  const entries = store.db.prepare(`SELECT e.tx, e.log_index, w.at_ms FROM safe_episode_entry e JOIN withdrawal w ON w.chain=e.chain AND w.tx=e.tx AND w.log_index=e.log_index
    WHERE e.episode_id=? ORDER BY w.at_ms, w.block, w.log_index`).all(id) as { tx: string; log_index: number; at_ms: number }[];
  const runs: (typeof entries)[] = [];
  for (const [i, e] of entries.entries()) {
    if (!i || Number(e.at_ms) - Number(entries[i - 1].at_ms) > SCAN_RULES.episodeGapMs) runs.push([]);
    runs.at(-1)!.push(e);
  }
  const touched = [id];
  if (runs.length > 1) {
    const tail = id.split(":").slice(-2).join(":");
    const keep = Math.max(0, runs.findIndex((run) => run.some((e) => `${e.tx}:${e.log_index}` === tail)));
    const inUse = (candidate: string) => candidate === id || !!store.db.prepare("SELECT 1 FROM safe_episode_entry WHERE episode_id=? LIMIT 1").get(candidate);
    for (const [r, run] of runs.entries()) {
      if (r === keep) continue;
      const base = episodeId(ep.chain, ep.contract, ep.owner_key, ep.basis, String(run[0].tx), Number(run[0].log_index));
      let next = base;
      for (let n = 1; inUse(next); n++) next = `${base}:split${n}`;
      store.db.prepare(`INSERT OR IGNORE INTO safe_episode (id, chain, contract, owner_key, basis, first_ms, last_ms, status, created_ms, updated_ms)
        VALUES (?,?,?,?,?,?,?, 'open', ?, ?)`).run(next, ep.chain, ep.contract, ep.owner_key, ep.basis, Number(run[0].at_ms), Number(run.at(-1)!.at_ms), nowMs, nowMs);
      store.db.prepare("UPDATE safe_episode SET status='open', merged_into=NULL WHERE id=?").run(next);
      for (const e of run) store.db.prepare("UPDATE safe_episode_entry SET episode_id=? WHERE chain=? AND tx=? AND log_index=?").run(next, ep.chain, String(e.tx), Number(e.log_index));
      touched.push(next);
    }
  }
  for (const t of touched) refreshEpisode(store, t, nowMs);
}

/**
 * Assign every withdrawal that has a signer set (read at its block) to an episode, once. First, entries whose evidence
 * changed (signers removed because the address proved not to be a Safe, re-read with another signer set, or moved
 * between inferred and verified) leave their episode, and each affected episode is rebuilt (split where a gap > 72h
 * opened). Then an unassigned entry joins the open episode of the same chain, token, exact signer set and evidence
 * basis whose time span it lies within 72h of; when it bridges two episodes they merge into the older one (the newer
 * is marked merged and never shown again). Entries whose signers were only inferred from "latest" form separate
 * `current`-basis episodes. An id is fixed when the episode is created.
 */
export function assignEpisodes(store: ScanStore, chain: ProbeChain, contract: string, nowMs: number) {
  const stale = store.db.prepare(`SELECT e.tx, e.log_index, e.episode_id FROM safe_episode_entry e
    JOIN safe_episode ep ON ep.id=e.episode_id
    LEFT JOIN withdrawal w ON w.chain=e.chain AND w.tx=e.tx AND w.log_index=e.log_index
    LEFT JOIN safe_signers s ON s.chain=w.chain AND s.address=w.to_addr AND s.block=w.block
    WHERE e.chain=? AND ep.contract=? AND (s.owner_key IS NULL OR s.owner_key <> e.owner_key OR e.basis <> CASE WHEN s.source='latest' THEN 'current' ELSE 'event' END)`)
    .all(chain, contract) as { tx: string; log_index: number; episode_id: string }[];
  const rows = store.db.prepare(`SELECT w.tx, w.log_index, w.at_ms, s.owner_key, s.source
    FROM withdrawal w JOIN safe_signers s ON s.chain=w.chain AND s.address=w.to_addr AND s.block=w.block
    LEFT JOIN safe_episode_entry e ON e.chain=w.chain AND e.tx=w.tx AND e.log_index=w.log_index
    WHERE w.chain=? AND w.contract=? AND (e.episode_id IS NULL OR e.basis <> CASE WHEN s.source='latest' THEN 'current' ELSE 'event' END OR e.owner_key <> s.owner_key)
    ORDER BY w.at_ms, w.block, w.log_index`).all(chain, contract) as Record<string, unknown>[];
  if (!stale.length && !rows.length) return 0;
  const gap = SCAN_RULES.episodeGapMs;
  store.tx(() => {
    const affected = new Set<string>();
    for (const e of stale) {
      store.db.prepare("DELETE FROM safe_episode_entry WHERE chain=? AND tx=? AND log_index=?").run(chain, e.tx, Number(e.log_index));
      affected.add(String(e.episode_id));
    }
    for (const id of affected) rebuildEpisode(store, id, nowMs);
    for (const r of rows) {
      const tx = String(r.tx), log = Number(r.log_index), at = Number(r.at_ms), key = String(r.owner_key);
      const basis = r.source === "latest" ? "current" : "event";
      const candidates = store.db.prepare(`SELECT id, first_ms, last_ms FROM safe_episode WHERE chain=? AND contract=? AND owner_key=? AND basis=? AND status='open'
        AND first_ms-?<=? AND last_ms+?>=? ORDER BY first_ms, id`).all(chain, contract, key, basis, gap, at, gap, at) as EpisodeRow[];
      let id: string;
      if (!candidates.length) {
        id = episodeId(chain, contract, key, basis, tx, log);
        store.db.prepare(`INSERT OR IGNORE INTO safe_episode (id, chain, contract, owner_key, basis, first_ms, last_ms, status, created_ms, updated_ms)
          VALUES (?,?,?,?,?,?,?, 'open', ?, ?)`).run(id, chain, contract, key, basis, at, at, nowMs, nowMs);
        store.db.prepare("UPDATE safe_episode SET status='open', merged_into=NULL WHERE id=? AND status<>'open'").run(id);
      } else {
        id = candidates[0].id;
        for (const other of candidates.slice(1)) {
          store.db.prepare("UPDATE safe_episode_entry SET episode_id=? WHERE episode_id=?").run(id, other.id);
          store.db.prepare("UPDATE safe_episode SET status='merged', merged_into=?, updated_ms=? WHERE id=?").run(id, nowMs, other.id);
        }
      }
      store.db.prepare("INSERT OR REPLACE INTO safe_episode_entry (chain, tx, log_index, episode_id, basis, owner_key) VALUES (?,?,?,?,?,?)").run(chain, tx, log, id, basis, key);
      refreshEpisode(store, id, nowMs);
    }
  });
  return stale.length + rows.length;
}

export type ClusterView = {
  id: string;
  chain: ProbeChain;
  contract: string;
  ownerKey: string;
  owners: string[];
  /** event: every signer set read at its withdrawal's block; current: only the present signers are known (inference). */
  basis: "event" | "current";
  signerSource: "event_block" | "latest";
  ownersVerified: boolean;
  safes: { address: string; threshold: number; withdrawn: number; balance: number | null; balanceAtMs: number | null }[];
  byExchange: { exchange: string; amount: number; transfers: number }[];
  total: number;
  firstMs: number;
  lastMs: number;
  entries: { tx: string; logIndex: number; atMs: number; safe: string; exchange: string; amount: number }[];
};

/**
 * Live same-signer clusters of one contract: open episodes with ≥ 2 Safes whose last withdrawal is at most 72h before
 * the chain time (`chainNowMs`). Assignments are brought up to date first (cheap and idempotent).
 */
export function contractClusters(store: ScanStore, chain: ProbeChain, contract: string, chainNowMs: number | null, nowMs = chainNowMs ?? 0): ClusterView[] {
  assignEpisodes(store, chain, contract, nowMs);
  if (chainNowMs === null) return [];
  const episodes = store.db.prepare(`SELECT * FROM safe_episode WHERE chain=? AND contract=? AND status='open' AND last_ms>=? AND first_ms<=? ORDER BY first_ms`)
    .all(chain, contract, chainNowMs - SCAN_RULES.episodeGapMs, chainNowMs) as Record<string, unknown>[];
  const balance = store.db.prepare("SELECT amount, at_ms FROM safe_balance WHERE chain=? AND contract=? AND address=?");
  const out: ClusterView[] = [];
  for (const ep of episodes) {
    const entries = store.db.prepare(`SELECT w.tx, w.log_index, w.block, w.at_ms, w.to_addr, w.exchange, w.amount, s.threshold, s.owners FROM safe_episode_entry e
      JOIN withdrawal w ON w.chain=e.chain AND w.tx=e.tx AND w.log_index=e.log_index
      JOIN safe_signers s ON s.chain=w.chain AND s.address=w.to_addr AND s.block=w.block
      WHERE e.episode_id=? ORDER BY w.at_ms, w.block, w.log_index`).all(String(ep.id)) as Record<string, unknown>[];
    const safes = new Map<string, ClusterView["safes"][number]>();
    let qualifyingBlock = 0;
    const exchanges = new Map<string, { exchange: string; amount: number; transfers: number }>();
    for (const e of entries) {
      const address = String(e.to_addr);
      let s = safes.get(address);
      if (!s) {
        const b = balance.get(chain, contract, address);
        s = { address, threshold: Number(e.threshold), withdrawn: 0, balance: b ? Number(b.amount) : null, balanceAtMs: b ? Number(b.at_ms) : null };
      }
      s.withdrawn += Number(e.amount);
      safes.set(address, s);
      if (!qualifyingBlock && safes.size === SCAN_RULES.minSafes) qualifyingBlock = Number(e.block);
      const x = exchanges.get(String(e.exchange)) ?? { exchange: String(e.exchange), amount: 0, transfers: 0 };
      x.amount += Number(e.amount); x.transfers++;
      exchanges.set(x.exchange, x);
    }
    if (safes.size < SCAN_RULES.minSafes) continue;
    store.recognize(String(ep.id), chain, qualifyingBlock, nowMs);
    const basis = ep.basis === "current" ? "current" : "event";
    out.push({
      id: String(ep.id), chain, contract, ownerKey: String(ep.owner_key), owners: String(ep.owner_key).split(","), basis,
      signerSource: basis === "event" ? "event_block" : "latest", ownersVerified: basis === "event",
      safes: [...safes.values()].sort((a, b) => b.withdrawn - a.withdrawn),
      byExchange: [...exchanges.values()].sort((a, b) => b.amount - a.amount),
      total: entries.reduce((sum, e) => sum + Number(e.amount), 0),
      firstMs: Number(ep.first_ms), lastMs: Number(ep.last_ms),
      entries: entries.map((e) => ({ tx: String(e.tx), logIndex: Number(e.log_index), atMs: Number(e.at_ms), safe: String(e.to_addr), exchange: String(e.exchange), amount: Number(e.amount) })),
    });
  }
  return out;
}

/** Token balances of the clustered Safes, read at the chain cursor's block (multicall, one call per 100 Safes). */
export async function refreshSafeBalances(store: ScanStore, input: { chain: ProbeChain; contract: string; decimals: number; reader: RpcReader; safes: readonly string[]; nowMs: number }) {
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
  /** Wallet-wide observations, including unrelated holdings. Used to verify legacy evidence. */
  followUps: Record<FollowUpKind, { recipients: number; amount: number; transfers: number }>;
  /** Chronological allocation of batch credits only. Absent from older settlements. */
  attribution?: { limits: Record<FollowUpKind, number>; uncertain: boolean; priorFunding?: string[] };
  /** Recipient count per run while it changed (same event id across snapshots: e.g. 230 → 292 → 500). */
  growth: { atMs: number; recipients: number }[];
  timesInterpolated: number;
  /** Chain time this summary was computed at (follow-ups are complete up to here). */
  throughMs?: number | null;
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
  return Array.from(store.db.prepare("SELECT * FROM batch WHERE chain=? AND contract=? ORDER BY start_ms").iterate(chain, contract), toBatch);
}

function batchLegStats(store: ScanStore, batchId: string) {
  const seen = new Set<string>();
  const recipients: { address: string; blockNumber: number; logIndex: number; atMs: number }[] = [];
  let legCount = 0, timesInterpolated = 0;
  let firstLegMs = null, lastLegMs = null;
  const legs = store.db.prepare("SELECT to_addr, block, log_index, at_ms, at_exact FROM batch_leg WHERE batch_id=? ORDER BY block, log_index");
  for (const r of legs.iterate(batchId)) {
    if (legCount === 0) firstLegMs = Number(r.at_ms);
    lastLegMs = Number(r.at_ms);
    legCount++;
    if (r.at_exact !== 1) timesInterpolated++;
    const address = String(r.to_addr);
    if (seen.has(address)) continue;
    seen.add(address);
    recipients.push({ address, blockNumber: Number(r.block), logIndex: Number(r.log_index), atMs: Number(r.at_ms) });
  }
  return { recipients, legCount, firstLegMs, lastLegMs, timesInterpolated };
}

export function batchRecipients(store: ScanStore, batchId: string) {
  return batchLegStats(store, batchId).recipients;
}

/** A batch's funds from its own stored legs and flows (each transfer has one owner; pruned logs never shrink them). */
function batchFunds(store: ScanStore, batchId: string) {
  const sums = new Map((store.db.prepare("SELECT kind, SUM(amount) AS a FROM batch_flow WHERE batch_id=? GROUP BY kind").all(batchId) as { kind: string; a: number }[])
    .map((r) => [r.kind, Number(r.a)]));
  const distributed = Number((store.db.prepare("SELECT COALESCE(SUM(amount), 0) AS a FROM batch_leg WHERE batch_id=?").get(batchId) as { a: number }).a);
  return { distributed, moreWithdrawn: sums.get("exchange_in") ?? 0, otherIn: sums.get("other_in") ?? 0, toExchange: sums.get("to_exchange") ?? 0, otherOut: sums.get("other_out") ?? 0 };
}

function withFunds(summary: BatchSummary, originAmount: number | null, f: ReturnType<typeof batchFunds>): BatchSummary {
  const remaining = originAmount === null ? null : originAmount + f.moreWithdrawn + f.otherIn - f.distributed - f.toExchange - f.otherOut;
  return { ...summary, moreWithdrawn: f.moreWithdrawn, otherIn: f.otherIn, toExchange: f.toExchange, otherOut: f.otherOut,
    remaining: remaining === null ? null : Math.max(0, remaining), usedPriorHoldings: remaining !== null && remaining < -1e-9 };
}

// V2 could finish a refresh with a previously recorded distribution also charged as an outflow. Only the
// intersection of the two durable ledgers is certain after cleanup. Leave unrelated settlements untouched.
function reconcileLegs(store: ScanStore, chain: ProbeChain, contract: string, nowMs: number) {
  const key = markKey("batchFlowV3", chain, contract);
  if (store.meta(key)) return;
  const duplicate = `f.kind IN ('to_exchange','other_out') AND EXISTS (
    SELECT 1 FROM batch_leg l WHERE l.batch_id=f.batch_id AND l.tx=f.tx AND l.log_index=f.log_index)`;
  // Only completed V2 transactions own a coherent ledger. Legacy jobs can contain a partial
  // rewrite with an equal but different debit. Leave both ledgers intact until historyCovered.
  const affected = store.db.prepare(`SELECT * FROM batch b WHERE b.chain=? AND b.contract=?
    AND NOT EXISTS (SELECT 1 FROM batch_rebuild r WHERE r.batch_id=b.id)
    AND EXISTS (
    SELECT 1 FROM batch_flow f WHERE f.batch_id=b.id AND ${duplicate})`).all(chain, contract);
  for (const row of affected) {
    const b = toBatch(row), s = b.summary;
    const before = batchFunds(store, b.id);
    store.db.prepare(`DELETE FROM batch_flow AS f WHERE f.batch_id=? AND ${duplicate}`).run(b.id);
    // An interrupted legacy rebuild can have a partial ledger. Only adjust a total proven to contain the debit.
    if (!s || before.distributed !== s.distributed || before.toExchange !== s.toExchange || before.otherOut !== s.otherOut) continue;
    const after = batchFunds(store, b.id);
    const corrected = withFunds(s, b.originAmount, { ...after, moreWithdrawn: s.moreWithdrawn, otherIn: s.otherIn });
    store.db.prepare("UPDATE batch SET summary=?, updated_ms=MAX(updated_ms,?) WHERE id=?").run(JSON.stringify(corrected), nowMs, b.id);
  }
  // V2 also parked complete, already closed batches if only the label of a transfer had changed.
  store.db.prepare(`UPDATE batch_rebuild SET status='pending' WHERE status='incomplete' AND batch_id IN (
    SELECT id FROM batch WHERE chain=? AND contract=?)`).run(chain, contract);
  store.setMeta(key, "1");
}

/**
 * A batch takes `tx:log` as its origin: if an earlier batch of the source had already counted that withdrawal as an
 * inflow (it was settled before the later batch existed), the flow leaves it and its funds are summed again.
 */
function claimOrigin(store: ScanStore, chain: ProbeChain, tx: string, logIndex: number, owner: string, nowMs: number) {
  const held = store.db.prepare("SELECT batch_id FROM batch_flow WHERE chain=? AND tx=? AND log_index=? AND batch_id<>?").get(chain, tx, logIndex, owner) as { batch_id: string } | undefined;
  if (!held) return;
  store.db.prepare("DELETE FROM batch_flow WHERE chain=? AND tx=? AND log_index=?").run(chain, tx, logIndex);
  // A pending legacy settlement is checked against raw evidence separately within this same pass. Never price a
  // protected historical batch from a partial flow table.
  const row = store.db.prepare(`SELECT summary, origin_amount FROM batch WHERE id=?
    AND NOT EXISTS (SELECT 1 FROM batch_rebuild WHERE batch_id=batch.id)`).get(held.batch_id) as { summary: string | null; origin_amount: number | null } | undefined;
  if (!row?.summary) return;
  const summary = withFunds(JSON.parse(row.summary) as BatchSummary, row.origin_amount === null ? null : Number(row.origin_amount), batchFunds(store, held.batch_id));
  store.db.prepare("UPDATE batch SET summary=?, updated_ms=MAX(updated_ms,?) WHERE id=?").run(JSON.stringify(summary), nowMs, held.batch_id);
}

/** The latest exchange withdrawal into `source` within 72h before a position (the batch's origin). */
function originBefore(store: ScanStore, chain: ProbeChain, contract: string, source: string, pos: { blockNumber: number; logIndex: number; atMs: number }) {
  return (store.db.prepare(`SELECT * FROM withdrawal INDEXED BY withdrawal_to WHERE chain=? AND contract=? AND to_addr=? AND at_ms>=? AND (block<? OR (block=? AND log_index<?))
    ORDER BY block DESC, log_index DESC LIMIT 1`).get(chain, contract, source, pos.atMs - SCAN_RULES.batchLifeMs, pos.blockNumber, pos.blockNumber, pos.logIndex) as Record<string, unknown> | undefined) ?? null;
}

/** Two independent cursors keep the original earliest-leg rule without buffering a busy sender's entire 6h.
 * The right cursor can stop at the threshold. Until then the map holds at most minRecipients distinct addresses. */
function firstDispersal(legs: () => Generator<Pick<StoredLog, "tx" | "blockNumber" | "logIndex" | "atMs" | "to">>) {
  const right = legs();
  const counts = new Map<string, number>();
  try {
    let next = right.next();
    for (const left of legs()) {
      while (!next.done && next.value.atMs - left.atMs <= SCAN_RULES.dispersalWindowMs) {
        const to = next.value.to;
        counts.set(to, (counts.get(to) ?? 0) + 1);
        if (counts.size >= SCAN_RULES.minRecipients) return { start: left, qualifyingBlock: next.value.blockNumber };
        next = right.next();
      }
      if (next.done) break;
      const n = (counts.get(left.to) ?? 1) - 1;
      if (n) counts.set(left.to, n); else counts.delete(left.to);
    }
    return null;
  } finally {
    right.return(undefined);
  }
}

/**
 * Open batches over the blocks after the batch mark, never past the withdrawal mark (so an origin withdrawal is always
 * recorded before the batch it funds). A sender qualifies with ≥ minRecipients distinct unlabelled recipients within 6h
 * of chain time; the look-back reaches 6h before the new blocks, so legs split across runs or found during a catch-up
 * are counted together. Each batch takes legs for 72h from its start; a leg after that window can start the source's
 * next batch. A window that fails the pool/router check is skipped and the search goes on after it. Batches are opened in chain order, as many as the range holds, before the mark moves (a catch-up over
 * two batches of one source finds both).
 */
function openBatchesInTx(store: ScanStore, input: BatchInput, from: number, upTo: number, rejected: Map<string, number>) {
  const { chain, contract, lookup, nowMs } = input;
  const window = SCAN_RULES.dispersalWindowMs;
  const senders = store.db.prepare(`SELECT from_addr, MIN(at_ms) AS lo, MAX(at_ms) AS hi FROM transfer_log WHERE chain=? AND contract=? AND block>? AND block<=?
    GROUP BY from_addr`).iterate(chain, contract, from, upTo);
  // INDEXED BY: without table statistics SQLite picks the (chain, at_ms) index for "one address within a time range"
  // and scans every log of the chain in that range, once per sender (minutes per run on a busy token).
  const distinct = store.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT to_addr FROM transfer_log INDEXED BY transfer_log_sender_time
    WHERE chain=? AND contract=? AND from_addr=? AND at_ms>=? AND at_ms<=? AND block<=? LIMIT ?)`);
  const candidates = () => store.db.prepare(`SELECT tx, block, log_index, at_ms, to_addr FROM transfer_log INDEXED BY transfer_log_sender_time
    WHERE chain=? AND contract=? AND from_addr=? AND at_ms>=? AND at_ms<=? AND block<=? ORDER BY block, log_index`);
  const inbound = store.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT from_addr FROM transfer_log INDEXED BY transfer_log_to
    WHERE chain=? AND contract=? AND to_addr=? AND at_ms>=? AND at_ms<=? LIMIT ?)`);
  const latest = store.db.prepare("SELECT start_ms FROM batch WHERE chain=? AND contract=? AND source=? ORDER BY start_ms DESC LIMIT 1");
  let opened = 0;
  for (const s of senders) {
    const source = String(s.from_addr);
    if (source === ZERO || !unlabelled(lookup, chain, source)) continue;
    const lo = Number(s.lo) - window, hi = Number(s.hi) + window;
    if (Number((distinct.get(chain, contract, source, lo, hi, upTo, SCAN_RULES.minRecipients) as { n: number }).n) < SCAN_RULES.minRecipients) continue;
    for (;;) {
      const previous = latest.get(chain, contract, source) as { start_ms: number } | undefined;
      const notBefore = Math.max(previous ? Number(previous.start_ms) + SCAN_RULES.batchLifeMs : -Infinity, rejected.get(source) ?? -Infinity);
      const fromMs = Math.max(lo, notBefore + 1);
      if (fromMs > hi) break;
      const found = firstDispersal(function* () {
        for (const row of candidates().iterate(chain, contract, source, fromMs, hi, upTo)) {
          const to = String(row.to_addr);
          if (to !== source && unlabelled(lookup, chain, to)) {
            yield { to, atMs: Number(row.at_ms), blockNumber: Number(row.block), logIndex: Number(row.log_index), tx: String(row.tx) };
          }
        }
      });
      if (!found) break;
      const { start, qualifyingBlock } = found;
      // A pool or router receives from many counterparties; a distributing wallet from a few.
      const limit = SCAN_RULES.maxInboundCounterparties;
      const count = inbound.get(chain, contract, source, start.atMs - SCAN_RULES.batchLifeMs, start.atMs + window, limit + 1);
      if (Number(count?.n) > limit) { rejected.set(source, start.atMs + window); continue; }
      const origin = originBefore(store, chain, contract, source, start);
      const id = origin ? `${chain}:${contract}:${origin.tx}:${origin.log_index}` : `${chain}:${contract}:${source}:${start.tx}:${start.logIndex}`;
      const r = store.db.prepare(`INSERT OR IGNORE INTO batch (id, chain, contract, source, origin_tx, origin_log, origin_block, origin_exchange, origin_amount,
        start_block, start_log, start_ms, opened_ms, status, updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'active', ?)`).run(
        id, chain, contract, source, origin?.tx ?? null, origin ? Number(origin.log_index) : null, origin ? Number(origin.block) : null,
        origin ? String(origin.exchange) : null, origin ? Number(origin.amount) : null,
        origin ? Number(origin.block) : start.blockNumber, origin ? Number(origin.log_index) : start.logIndex - 1,
        origin ? Number(origin.at_ms) : start.atMs, nowMs, nowMs);
      if (!Number(r.changes)) break;
      store.recognize(id, chain, qualifyingBlock, nowMs);
      if (origin) claimOrigin(store, chain, String(origin.tx), Number(origin.log_index), id, nowMs);
      opened++;
    }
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
 * summary from the stored logs. A batch opened without an exchange origin gets it filled in (same id) once the
 * withdrawal is recorded. Follow-ups count only transfers strictly after the recipient's own first leg and within 72h
 * of it, each log once. The batch stops taking legs 72h after its start in CHAIN time (`chainNowMs`, status closed);
 * its follow-ups keep updating until the last recipient's 72h have passed (see followUpOpen).
 */
function updateBatchInTx(store: ScanStore, input: BatchRow, lookup: LabelLookup, chainNowMs: number | null, nowMs: number): BatchRow {
  const through = input.summary?.throughMs;
  if (through != null && (chainNowMs === null || chainNowMs < through)) return input;
  const job = store.db.prepare("SELECT status FROM batch_rebuild WHERE batch_id=?").get(input.id);
  // Even an explicit refresh cannot reconstruct settled follow-ups from logs that have since expired.
  if (!job && !followUpOpen(input, chainNowMs)) return input;
  if (job) {
    if (!historyCovered(store, input)) {
      if (job.status !== "incomplete") store.db.prepare("UPDATE batch_rebuild SET status='incomplete' WHERE batch_id=?").run(input.id);
      // Close the collection window on chain time, but never advance the evidence checkpoint. A later restoration
      // can still replay throughMs..cutoff even if the contract's batchMark has moved past those transfers.
      if (input.status === "active" && chainNowMs !== null && chainNowMs > input.startMs + SCAN_RULES.batchLifeMs) {
        store.db.prepare("UPDATE batch SET status='closed' WHERE id=?").run(input.id);
        return { ...input, status: "closed" };
      }
      return input;
    }
    store.db.prepare("DELETE FROM batch_rebuild WHERE batch_id=?").run(input.id);
  }
  let batch = input;
  const { chain, contract, source } = batch;
  if (batch.originTx === null) {
    const firstLeg = store.db.prepare("SELECT block, log_index, at_ms FROM batch_leg WHERE batch_id=? ORDER BY block, log_index LIMIT 1").get(batch.id) as Record<string, unknown> | undefined;
    const pos = firstLeg ? { blockNumber: Number(firstLeg.block), logIndex: Number(firstLeg.log_index), atMs: Number(firstLeg.at_ms) } : { blockNumber: batch.startBlock, logIndex: batch.startLog + 1, atMs: batch.startMs };
    const origin = originBefore(store, chain, contract, source, pos);
    if (origin) {
      store.db.prepare(`UPDATE batch SET origin_tx=?, origin_log=?, origin_block=?, origin_exchange=?, origin_amount=?, start_block=?, start_log=?, start_ms=? WHERE id=?`)
        .run(String(origin.tx), Number(origin.log_index), Number(origin.block), String(origin.exchange), Number(origin.amount), Number(origin.block), Number(origin.log_index), Number(origin.at_ms), batch.id);
      batch = { ...batch, originTx: String(origin.tx), originLog: Number(origin.log_index), originBlock: Number(origin.block), originExchange: String(origin.exchange),
        originAmount: Number(origin.amount), startBlock: Number(origin.block), startLog: Number(origin.log_index), startMs: Number(origin.at_ms) };
      claimOrigin(store, chain, String(origin.tx), Number(origin.log_index), batch.id, nowMs);
    }
  }
  const startPos = { blockNumber: batch.startBlock, logIndex: batch.startLog };
  const endMs = batch.startMs + SCAN_RULES.batchLifeMs;
  // Batches of one source never share a transfer: a later batch (whose origin may lie inside the earlier window) takes
  // only the source's transfers (legs, inflows, outflows) after the earlier batches' windows; the other batches' origins
  // are never this batch's inflows. Every non-leg transfer is stored once in batch_flow with its owner.
  const siblings = store.db.prepare("SELECT start_ms, origin_tx, origin_log FROM batch WHERE chain=? AND contract=? AND source=? AND id<>?").all(chain, contract, source, batch.id) as { start_ms: number; origin_tx: string | null; origin_log: number | null }[];
  const prevEnd = siblings.filter((b) => Number(b.start_ms) < batch.startMs).reduce((m, b) => Math.max(m, Number(b.start_ms) + SCAN_RULES.batchLifeMs), -Infinity);
  const otherOrigins = new Set(siblings.filter((b) => b.origin_tx).map((b) => `${b.origin_tx}:${b.origin_log}`));
  const sourceLogs = store.logsFrom(chain, contract, [source], { afterBlock: batch.startBlock - 1, fromMs: prevEnd + 1, toMs: endMs });
  const insertLeg = store.db.prepare(`INSERT OR IGNORE INTO batch_leg (batch_id, tx, log_index, block, at_ms, at_exact, to_addr, amount, raw)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  // Retention is a cleanup policy, not a read boundary. Replace only rows that can actually be replayed. This also
  // repairs older retained rows after a price backlog, without dropping flows for which the source log is gone.
  store.db.prepare(`DELETE FROM batch_flow AS f WHERE batch_id=? AND EXISTS (
    SELECT 1 FROM transfer_log l WHERE l.chain=f.chain AND l.tx=f.tx AND l.log_index=f.log_index)`).run(batch.id);
  const insertFlow = store.db.prepare("INSERT OR IGNORE INTO batch_flow (chain, tx, log_index, batch_id, kind, amount, at_ms) VALUES (?,?,?,?,?,?,?)");
  const hasLeg = store.db.prepare("SELECT 1 FROM batch_leg WHERE batch_id=? AND tx=? AND log_index=?");
  for (const l of sourceLogs) {
    // Legs are append-only. A new counterparty label applies to other logs, never a second debit for this one.
    if (!after(l, startPos) || l.to === source || hasLeg.get(batch.id, l.tx, l.logIndex)) continue;
    if (unlabelled(lookup, chain, l.to)) insertLeg.run(batch.id, l.tx, l.logIndex, l.blockNumber, l.atMs, l.atExact ? 1 : 0, l.to, l.amount, l.rawAmount);
    else insertFlow.run(chain, l.tx, l.logIndex, batch.id, exchangeOf(lookup, chain, l.to) ? "to_exchange" : "other_out", l.amount, l.atMs);
  }
  const { recipients, legCount, firstLegMs, lastLegMs, timesInterpolated } = batchLegStats(store, batch.id);
  // Inflows to the source after the start (the origin itself is the start position and is excluded), inside this
  // batch's own part of the window (after earlier batches' windows), never another batch's origin.
  for (const r of sourceInflows(store, batch, endMs, prevEnd)) {
    if (otherOrigins.has(`${r.tx}:${r.log_index}`) || String(r.from_addr) === source) continue;
    insertFlow.run(chain, String(r.tx), Number(r.log_index), batch.id, exchangeOf(lookup, chain, String(r.from_addr), true) ? "exchange_in" : "other_in", Number(r.amount), Number(r.at_ms));
  }
  const funds = batchFunds(store, batch.id);
  const distributed = funds.distributed;
  // Remember prior funding even before the first spend. Its raw log may age out
  // while the recipient is still within the follow-up window.
  const prev = batch.summary;
  const priorFunding = new Set(prev?.attribution?.priorFunding);
  // INDEXED BY transfer_log_to: with from_addr<>to_addr, SQLite otherwise prefers transfer_log_sender_time as a
  // covering index and scans the entire contract's history once per recipient.
  const priorIn = store.db.prepare("SELECT 1 FROM transfer_log INDEXED BY transfer_log_to WHERE chain=? AND contract=? AND to_addr=? AND from_addr<>to_addr AND (block<? OR (block=? AND log_index<?)) LIMIT 1");
  for (const r of recipients) {
    if (!priorFunding.has(r.address) && priorIn.get(chain, contract, r.address, r.blockNumber, r.blockNumber, r.logIndex)) {
      priorFunding.add(r.address);
    }
  }
  const freshRecipients = recipients.length - priorFunding.size;
  const { followUps, attribution } = recipientActivity(store, batch, recipients, lookup, priorFunding);
  const growth = [...(prev?.growth ?? [])];
  if (!growth.length || growth.at(-1)!.recipients !== recipients.length) growth.push({ atMs: chainNowMs ?? nowMs, recipients: recipients.length });
  const summary = withFunds({
    recipients: recipients.length, legs: legCount, distributed, firstLegMs, lastLegMs,
    freshRecipients, moreWithdrawn: 0, otherIn: 0, toExchange: 0, otherOut: 0, remaining: null, usedPriorHoldings: false,
    followUps, attribution, growth: growth.slice(-24), timesInterpolated,
    throughMs: chainNowMs,
  }, batch.originAmount, funds);
  const status = chainNowMs !== null && chainNowMs > endMs ? "closed" : "active";
  const updatedMs = Math.max(nowMs, batch.updatedMs);
  store.db.prepare("UPDATE batch SET summary=?, status=?, updated_ms=? WHERE id=?").run(JSON.stringify(summary), status, updatedMs, batch.id);
  return { ...batch, summary, status, updatedMs };
}

function sourceInflows(store: ScanStore, b: BatchRow, endMs: number, afterMs = -Infinity) {
  return store.db.prepare(`SELECT tx, log_index, amount, from_addr, at_ms FROM transfer_log INDEXED BY transfer_log_to
    WHERE chain=? AND contract=? AND to_addr=? AND block>=? AND (block>? OR log_index>?) AND at_ms>? AND at_ms<=?`)
    .iterate(b.chain, b.contract, b.source, b.startBlock, b.startBlock, b.startLog, afterMs, endMs);
}

function recipientActivity(store: ScanStore, batch: BatchRow, recipients: ReturnType<typeof batchRecipients>, lookup: LabelLookup, priorFunding: ReadonlySet<string>, until = Infinity) {
  const { chain, contract, source } = batch;
  const followUps: BatchSummary["followUps"] = {
    exchange_return: { recipients: 0, amount: 0, transfers: 0 }, swap: { recipients: 0, amount: 0, transfers: 0 },
    secondary_transfer: { recipients: 0, amount: 0, transfers: 0 }, back_to_source: { recipients: 0, amount: 0, transfers: 0 },
  };
  // Consume only legs already mined at each debit. Incoming transfers from other wallets
  // (including siblings) never replenish this budget. A later leg can fund only later debits.
  const credits = store.db.prepare("SELECT to_addr, amount, block, log_index FROM batch_leg WHERE batch_id=? ORDER BY block, log_index")
    .iterate(batch.id);
  let nextCredit = credits.next();
  const balances = new Map<string, number>();
  const limits = { exchange_return: 0, swap: 0, secondary_transfer: 0, back_to_source: 0 };
  let uncertain = batch.summary?.attribution?.uncertain ?? false;
  const outsideCredit = store.db.prepare(`SELECT 1 FROM transfer_log t INDEXED BY transfer_log_to
    WHERE chain=? AND contract=? AND to_addr=? AND from_addr<>to_addr
      AND (block<? OR (block=? AND log_index<?))
      AND NOT EXISTS (SELECT 1 FROM batch_leg l WHERE l.batch_id=? AND l.tx=t.tx AND l.log_index=t.log_index) LIMIT 1`);
  const firstLeg = new Map(recipients.map((r) => [r.address, r]));
  const who = new Map<FollowUpKind, Set<string>>();
  const minBlock = recipients.reduce((m, r) => Math.min(m, r.blockNumber), Number.MAX_SAFE_INTEGER);
  const toMs = Math.min(until, recipients.reduce((m, r) => Math.max(m, r.atMs + SCAN_RULES.subwalletTrackMs), -Infinity));
  try {
    for (const l of store.logsFrom(chain, contract, recipients.map((r) => r.address), { afterBlock: minBlock - 1, toMs })) {
      // Each recipient is followed for 72h from its own first leg (also after the batch stops taking new legs).
      const own = firstLeg.get(l.from)!;
      if (!after(l, own) || l.atMs > until || l.atMs > own.atMs + SCAN_RULES.subwalletTrackMs) continue;
      if (l.from === l.to) continue;
      while (!nextCredit.done) {
        const c = nextCredit.value;
        if (!after(l, { blockNumber: Number(c.block), logIndex: Number(c.log_index) })) break;
        const addr = String(c.to_addr);
        balances.set(addr, (balances.get(addr) ?? 0) + Number(c.amount));
        nextCredit = credits.next();
      }
      const kind = classify(lookup, chain, source, l.to);
      const available = balances.get(l.from) ?? 0;
      const allocated = Math.min(available, l.amount);
      balances.set(l.from, available - allocated);
      limits[kind] += allocated;
      if (!uncertain && (allocated < l.amount || priorFunding.has(l.from)
        || outsideCredit.get(chain, contract, l.from, l.blockNumber, l.blockNumber, l.logIndex, batch.id))) uncertain = true;
      followUps[kind].amount += l.amount;
      followUps[kind].transfers++;
      const set = who.get(kind) ?? new Set<string>();
      set.add(l.from);
      who.set(kind, set);
    }
  } finally {
    credits.return?.();
  }
  for (const [kind, set] of who) followUps[kind].recipients = set.size;
  return { followUps, attribution: { limits, uncertain, priorFunding: [...priorFunding] } };
}

/**
 * A legacy settlement outlives its raw evidence (90 vs 7 days). Check the raw origin, legs and individual flows,
 * then account for the historical totals BEFORE excluding overlaps. An earlier owner can legitimately lose money
 * during reconciliation, but only if the underlying transfer can actually be observed. Never infer coverage by age.
 */
function historyCovered(store: ScanStore, b: BatchRow) {
  const s = b.summary;
  if (!s) return true;
  const { db } = store;
  if (b.originTx && !db.prepare("SELECT 1 FROM transfer_log WHERE chain=? AND tx=? AND log_index=?")
    .get(b.chain, b.originTx, b.originLog)) return false;
  // Start with this batch's legs. An inner join lets SQLite walk the entire chain's time index for every batch.
  const legs = db.prepare(`SELECT COUNT(*) AS n, COUNT(t.log_index) AS matched FROM batch_leg l LEFT JOIN transfer_log t
    ON t.chain=? AND t.tx=l.tx AND t.log_index=l.log_index WHERE l.batch_id=?`).get(b.chain, b.id);
  if (!legs?.n || legs.matched !== legs.n || Number(legs.n) < s.legs) return false;
  if (db.prepare(`SELECT 1 FROM batch_flow f WHERE batch_id=? AND NOT EXISTS (
    SELECT 1 FROM transfer_log t WHERE t.chain=f.chain AND t.tx=f.tx AND t.log_index=f.log_index) LIMIT 1`).get(b.id)) return false;

  const until = s.throughMs ?? Infinity;
  const end = Math.min(b.startMs + SCAN_RULES.batchLifeMs, until);
  // Labels can change between snapshots. Compare raw directions excluding self-transfers and persisted legs,
  // never today's exchange/ordinary split against yesterday's. A missing outflow cannot be covered by a leg.
  let incoming = 0, outgoing = 0;
  for (const r of sourceInflows(store, b, end)) {
    if (r.from_addr !== b.source) incoming += Number(r.amount);
  }
  const hasLeg = db.prepare("SELECT 1 FROM batch_leg WHERE batch_id=? AND tx=? AND log_index=?");
  for (const l of store.logsFrom(b.chain, b.contract, [b.source], { afterBlock: b.startBlock - 1, toMs: end })) {
    if (!after(l, { blockNumber: b.startBlock, logIndex: b.startLog }) || l.atMs > end || l.to === b.source) continue;
    if (!hasLeg.get(b.id, l.tx, l.logIndex)) outgoing += l.amount;
  }
  // SQLite SUM and JS addition can round in different orders.
  const covers = (actual: number, recorded: number) => actual >= recorded * (1 - 1e-12);
  if (!covers(incoming, s.moreWithdrawn + s.otherIn) || !covers(outgoing, s.toExchange + s.otherOut)) return false;
  // Only returns to the source are label-independent. Collapse the other destinations for this check. One
  // recipient can have transfers in multiple categories, so their unique counts cannot be added together.
  const raw = recipientActivity(store, b, batchRecipients(store, b.id), () => null, new Set(), until).followUps;
  const { back_to_source, exchange_return, swap, secondary_transfer } = s.followUps;
  const other = [exchange_return, swap, secondary_transfer];
  return raw.back_to_source.transfers >= back_to_source.transfers && raw.back_to_source.recipients >= back_to_source.recipients
    && covers(raw.back_to_source.amount, back_to_source.amount)
    && raw.secondary_transfer.transfers >= other.reduce((sum, a) => sum + a.transfers, 0)
    && raw.secondary_transfer.recipients >= Math.max(...other.map((a) => a.recipients))
    && covers(raw.secondary_transfer.amount, other.reduce((sum, a) => sum + a.amount, 0));
}

/** Single-batch callers must not use a snapshot read before another transaction committed a claim. */
export function updateBatch(store: ScanStore, input: BatchRow, lookup: LabelLookup, chainNowMs: number | null, nowMs = chainNowMs ?? 0) {
  return store.tx(() => {
    reconcileLegs(store, input.chain, input.contract, nowMs);
    const row = store.db.prepare("SELECT * FROM batch WHERE id=?").get(input.id);
    if (!row) throw new Error("Batch no longer exists");
    return updateBatchInTx(store, toBatch(row), lookup, chainNowMs, nowMs);
  });
}

export function followUpCutoff(b: BatchRow) {
  return (b.summary?.lastLegMs ?? b.startMs + SCAN_RULES.batchLifeMs) + SCAN_RULES.subwalletTrackMs;
}

/**
 * A closed batch still updates follow-ups until they are settled through 72h (chain time) after its last recipient's
 * first leg. Decided by how far the summary was computed (throughMs), not by the new cursor: the first scan past the
 * cutoff still gets one final pass, which counts the logs up to each recipient's own cutoff.
 */
export function followUpOpen(b: BatchRow, chainNowMs: number | null) {
  if (b.status === "active") return true;
  if (chainNowMs === null) return false;
  return (b.summary?.throughMs ?? -Infinity) < followUpCutoff(b);
}

export type ContractDetect = { withdrawals: number; opened: number; batches: BatchRow[]; clusters: ClusterView[]; waitingForPrice: boolean };

type BatchInput = { chain: ProbeChain; contract: string; lookup: LabelLookup; nowMs: number };

/** Each block range commits its openings, origin claims, summaries and mark together. Carry a rejected
 * pool window across checkpoints (including a restart), so a split cannot turn its tail into a batch. */
function refreshBatches(store: ScanStore, input: BatchInput) {
  const { chain, contract, lookup, nowMs } = input;
  const chainNow = store.chainNow(chain);
  const head = store.cursor(chain)?.block ?? -1;
  const target = Math.min(head, mark(store, "withdrawalMark", chain, contract));
  const key = markKey("batchMark", chain, contract);
  const skipKey = markKey("batchRejected", chain, contract);
  const replayKey = markKey("batchReplayFrom", chain, contract);
  const rejected = new Map<string, number>(JSON.parse(store.meta(skipKey) ?? "[]"));
  let from = mark(store, "batchMark", chain, contract);
  let opened = 0;
  do {
    from = store.tx(() => {
      reconcileLegs(store, chain, contract, nowMs);
      const end = store.detectionEnd(chain, contract, from, target);
      const added = end > from ? openBatchesInTx(store, input, from, end, rejected) : 0;
      opened += added;
      // Summaries use the scanned head, not the checkpoint. Refresh existing batches just once at the end,
      // while never exposing a newly committed batch without its summary.
      if (added || end === target) {
        const rows = store.db.prepare(`SELECT b.*, r.status AS rebuild FROM batch b LEFT JOIN batch_rebuild r ON r.batch_id=b.id
          WHERE b.chain=? AND b.contract=? AND (? OR b.summary IS NULL) ORDER BY b.start_ms`).all(chain, contract, Number(end === target));
        for (const row of rows) {
          const b = toBatch(row);
          if (row.rebuild === "pending" || followUpOpen(b, chainNow)) updateBatchInTx(store, b, lookup, chainNow, nowMs);
        }
      }
      if (end > from) {
        store.setMeta(key, String(end));
        // A price gap can strand withdrawals partway through the scanned range. Keep both the pool
        // exclusions and the original pruning boundary until all scanned blocks have been considered.
        if (rejected.size) store.setMeta(skipKey, end === head ? "[]" : JSON.stringify([...rejected]));
        if (end === head) store.db.prepare("DELETE FROM meta WHERE k=?").run(replayKey);
        else store.db.prepare("INSERT OR IGNORE INTO meta (k,v) VALUES (?,?)").run(replayKey, String(from));
      }
      return end;
    });
  } while (from < target);
  // A later batch can acquire an origin while updating, which changes an already visited sibling.
  return { chainNow, opened, list: batches(store, chain, contract) };
}

export function openBatches(store: ScanStore, input: BatchInput) {
  return refreshBatches(store, input).opened;
}

/** All event work for one contract after a scan (pure local work; Safe checks and balances run in the runner). */
export function detectContract(store: ScanStore, input: { chain: ProbeChain; contract: string; lookup: LabelLookup; price: number | null; nowMs: number }): ContractDetect {
  const { chain, contract, lookup, nowMs } = input;
  const w = recordWithdrawals(store, { chain, contract, lookup, minTokens: input.price ? SCAN_RULES.minTransferUsd / input.price : null, nowMs });
  const { chainNow, opened, list } = refreshBatches(store, input);
  return { withdrawals: w.added, opened, batches: list, clusters: contractClusters(store, chain, contract, chainNow, nowMs), waitingForPrice: w.waiting };
}
