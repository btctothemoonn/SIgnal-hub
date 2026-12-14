// 90-day address profiles (重点地址档案), kept on the compute node. Focus addresses come from what detection found
// (batch sources, same-signer Safes, large withdrawal recipients, exchange depositors); their daily in/out and exchange
// flows are rolled up from the stored logs once, incrementally, and kept for 90 days after the logs themselves expire.
import type { MultisigCluster } from "./altcoin-probe-multisig.ts";
import { exchangeOf, unlabelled, type BatchRow } from "./onchain-scan-detect.ts";
import type { LabelLookup, ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES } from "./onchain-scan-config.ts";
import { DAY_MS, utcDay, type ScanStore } from "./onchain-scan-store.ts";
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
  batches: readonly BatchRow[]; clusters: readonly MultisigCluster[]; price: number | null; nowMs: number;
}) {
  const { store, chain, contract, nowMs } = input;
  const label = (a: string) => {
    const e = input.lookup(chain, a);
    return e && e.role !== "unknown" ? e.label : null;
  };
  const list: [string, string][] = [];
  for (const b of input.batches) list.push([b.source, "分发源"]);
  for (const c of input.clusters) for (const s of c.safes) list.push([s.address, "同签名人多签"]);
  if (input.price) {
    const min = SCAN_RULES.focusMinUsd / input.price;
    for (const w of store.db.prepare("SELECT to_addr, exchange FROM withdrawal WHERE chain=? AND contract=? AND at_ms>=? AND amount>=?")
      .all(chain, contract, nowMs - 72 * 3600_000, min) as { to_addr: string; exchange: string }[]) list.push([w.to_addr, `大额提币(${w.exchange})`]);
    for (const d of store.db.prepare("SELECT from_addr, to_addr FROM transfer_log WHERE chain=? AND contract=? AND at_ms>=? AND amount>=?")
      .all(chain, contract, nowMs - 72 * 3600_000, min) as { from_addr: string; to_addr: string }[]) {
      const ex = exchangeOf(input.lookup, chain, d.to_addr);
      if (ex && unlabelled(input.lookup, chain, d.from_addr)) list.push([d.from_addr, `大额充值(${ex})`]);
    }
  }
  const existing = new Set(store.focusList(chain, contract).map((f) => f.address));
  const fresh: string[] = [];
  for (const [address, reason] of list) {
    if (exchangeOf(input.lookup, chain, address)) continue;
    if (!existing.has(address) && existing.size + fresh.length >= SCAN_RULES.maxFocusPerContract) continue;
    store.focus(chain, contract, address, reason, label(address), nowMs);
    if (!existing.has(address) && !fresh.includes(address)) fresh.push(address);
  }
  return fresh;
}

/**
 * Roll stored logs into the daily profile. New focus addresses get the logs already applied (≤ the profile mark)
 * first, then every focus address gets the logs after the mark; each log is applied once per address.
 */
export function updateProfiles(store: ScanStore, chain: ProbeChain, contract: string, lookup: LabelLookup, fresh: readonly string[], nowMs: number) {
  const markKey = `profileBlock:${chain}:${contract}`;
  const mark = Number(store.meta(markKey) ?? -1);
  const focus = new Set(store.focusList(chain, contract).map((f) => f.address));
  if (!focus.size) return { applied: 0 };
  const logs = store.logs(chain, contract, nowMs - SCAN_RULES.logRetentionMs, nowMs);
  const freshSet = new Set(fresh);
  let applied = 0, maxBlock = mark;
  store.db.exec("BEGIN");
  try {
    for (const l of logs) {
      const old = l.blockNumber <= mark;
      for (const [address, side, other] of [[l.from, "out", l.to], [l.to, "in", l.from]] as const) {
        if (!focus.has(address) || (old && !freshSet.has(address))) continue;
        store.addProfileFlow(chain, contract, address, l.atMs, side, l.amount, isExchange(lookup, chain, other));
        applied++;
      }
      if (l.blockNumber > maxBlock) maxBlock = l.blockNumber;
    }
    store.setMeta(markKey, String(maxBlock));
    store.db.exec("COMMIT");
  } catch (error) { store.db.exec("ROLLBACK"); throw error; }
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
