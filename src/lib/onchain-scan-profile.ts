// 90-day address profiles (重点地址档案), kept on the compute node. Focus addresses come from what detection found
// (batch sources, same-signer Safes, large withdrawal recipients, exchange depositors); their daily in/out and exchange
// flows are rolled up from the stored logs once, incrementally, and kept for 90 days after the logs themselves expire.
import { exchangeOf, unlabelled, type BatchRow, type ClusterView } from "./onchain-scan-detect.ts";
import type { LabelLookup, ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES } from "./onchain-scan-config.ts";
import { DAY_MS, utcDay, type ScanStore, type StoredLog } from "./onchain-scan-store.ts";
import type { OnchainProfile } from "./onchain-scan-types.ts";

/** A gap this long between two active days marks a 沉睡地址苏醒. */
export const DORMANT_MS = 30 * DAY_MS;

const isExchange = (lookup: LabelLookup, chain: ProbeChain, address: string) => exchangeOf(lookup, chain, address) !== null;

/**
 * Mark focus addresses from what detection found: batch sources, clustered Safes, withdrawal recipients and
 * unlabelled depositors moving ≥ SCAN_RULES.focusMinUsd in one transfer (last 72h). Exchanges are never profiled.
 */
export function focusFromDetection(input: {
  store: ScanStore; chain: ProbeChain; contract: string; lookup: LabelLookup;
  batches: readonly BatchRow[]; clusters: readonly ClusterView[]; price: number | null; nowMs: number;
}) {
  const { store, chain, contract, nowMs } = input;
  // Chain time, so a catch-up run looks at the 72h before the blocks it has read.
  const since = (store.chainNow(chain) ?? nowMs) - 72 * 3600_000;
  const label = (a: string) => {
    const e = input.lookup(chain, a);
    return e && e.role !== "unknown" ? e.label : null;
  };
  // Consume one candidate at a time. A hot exchange can account for a large fraction of all logs.
  const existing = new Set(store.focusList(chain, contract).map((f) => f.address));
  const fresh: string[] = [];
  const consider = (address: string, reason: string) => {
    if (exchangeOf(input.lookup, chain, address)) return;
    if (!existing.has(address) && existing.size + fresh.length >= SCAN_RULES.maxFocusPerContract) return;
    store.focus(chain, contract, address, reason, label(address), nowMs);
    if (!existing.has(address) && !fresh.includes(address)) fresh.push(address);
  };
  for (const b of input.batches) consider(b.source, "分发源");
  for (const c of input.clusters) for (const s of c.safes) consider(s.address, "同签名人多签");
  if (input.price) {
    const min = SCAN_RULES.focusMinUsd / input.price;
    for (const w of store.db.prepare("SELECT to_addr, exchange FROM withdrawal WHERE chain=? AND contract=? AND at_ms>=? AND amount>=?")
      .iterate(chain, contract, since, min)) consider(String(w.to_addr), `大额提币(${w.exchange})`);
    // Keep the time index's original tie order without scanning the entire chain for each contract.
    for (const d of store.db.prepare(`SELECT from_addr, to_addr FROM transfer_log INDEXED BY transfer_log_contract
      WHERE chain=? AND contract=? AND at_ms>=? AND amount>=? ORDER BY at_ms, tx, log_index`).iterate(chain, contract, since, min)) {
      const ex = exchangeOf(input.lookup, chain, String(d.to_addr));
      if (ex && unlabelled(input.lookup, chain, String(d.from_addr))) consider(String(d.from_addr), `大额充值(${ex})`);
    }
  }
  return fresh;
}

/**
 * Roll stored logs into the daily profile, by block. A focus address not yet backfilled first gets every stored log up
 * to the profile mark (the flag is cleared in the same transaction, so a restart in between only repeats the backfill,
 * never skips it); then every focus address gets the logs between the mark and the cursor. Each log is applied once per
 * address. Only the new block range is read, never the whole 7 days.
 */
export function updateProfiles(store: ScanStore, chain: ProbeChain, contract: string, lookup: LabelLookup) {
  const markKey = `profileBlock:${chain}:${contract}`;
  let mark = Number(store.meta(markKey) ?? -1);
  const upTo = store.cursor(chain)?.block ?? -1;
  const focus = store.focusList(chain, contract);
  const focusSet = new Set(focus.map((f) => f.address));
  let applied = 0;
  const apply = (l: Pick<StoredLog, "from" | "to" | "atMs" | "amount">, address: string) => {
    const side = l.from === address ? "out" : "in";
    store.addProfileFlow(chain, contract, address, l.atMs, side, l.amount, isExchange(lookup, chain, side === "out" ? l.to : l.from));
    applied++;
  };
  store.tx(() => {
    // Two indexed lookups instead of "(from_addr=? OR to_addr=?)", which SQLite answers by scanning the whole contract.
    const byFrom = store.db.prepare(`SELECT from_addr, to_addr, at_ms, amount, block, log_index FROM transfer_log INDEXED BY transfer_log_from WHERE chain=? AND contract=? AND from_addr=? AND block<=?
      UNION ALL SELECT from_addr, to_addr, at_ms, amount, block, log_index FROM transfer_log INDEXED BY transfer_log_to WHERE chain=? AND contract=? AND to_addr=? AND block<=? AND from_addr<>?
      ORDER BY block, log_index`);
    for (const f of focus) {
      if (f.backfilled) continue;
      for (const r of byFrom.iterate(chain, contract, f.address, mark, chain, contract, f.address, mark, f.address)) {
        apply({ from: String(r.from_addr), to: String(r.to_addr), atMs: Number(r.at_ms), amount: Number(r.amount) }, f.address);
      }
      store.db.prepare("UPDATE focus_addr SET backfilled=1 WHERE chain=? AND contract=? AND address=?").run(chain, contract, f.address);
    }
  });
  while (mark < upTo) mark = store.tx(() => {
    const end = focusSet.size ? store.detectionEnd(chain, contract, mark, upTo) : upTo;
    if (focusSet.size) {
      for (const l of store.logsBetween(chain, contract, mark, end)) {
        if (focusSet.has(l.from)) apply(l, l.from);
        if (focusSet.has(l.to)) apply(l, l.to);
      }
    }
    store.setMeta(markKey, String(end));
    return end;
  });
  return { applied };
}

/** Pushed profile rows: most active first, at most `limit` per contract. */
export function profileSummaries(store: ScanStore, input: { chain: ProbeChain; contract: string; symbol: string; nowMs: number; limit: number; balances?: ReadonlyMap<string, number | null> }): OnchainProfile[] {
  const day7 = utcDay(input.nowMs - 7 * DAY_MS);
  return store.focusList(input.chain, input.contract).map((f) => {
    const days = store.profileDays(input.chain, input.contract, f.address);
    const sum = (rows: typeof days, k: "inAmt" | "outAmt" | "cexIn" | "cexOut" | "inN" | "outN") => rows.reduce((s, r) => s + r[k], 0);
    const recent = days.filter((d) => d.day >= day7);
    return {
      symbol: input.symbol, chain: input.chain, contract: input.contract, address: f.address, label: f.label,
      reasons: [...new Set(f.reason.split(","))].slice(0, 4), sinceMs: f.sinceMs, lastActiveMs: f.lastActiveMs,
      dormantWake: f.lastActiveMs !== null && f.prevActiveMs !== null && input.nowMs - f.lastActiveMs <= 7 * DAY_MS,
      dormantSinceMs: f.prevActiveMs,
      balance: input.balances?.get(f.address) ?? null,
      net7d: sum(recent, "inAmt") - sum(recent, "outAmt"),
      in90d: sum(days, "inAmt"), out90d: sum(days, "outAmt"), cexIn90d: sum(days, "cexIn"), cexOut90d: sum(days, "cexOut"),
      transfers90d: sum(days, "inN") + sum(days, "outN"), activeDays: days.length,
    };
  }).sort((a, b) => Math.abs(b.net7d) - Math.abs(a.net7d) || (b.lastActiveMs ?? 0) - (a.lastActiveMs ?? 0)).slice(0, input.limit);
}
