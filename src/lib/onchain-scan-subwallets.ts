// Sub-wallet tracking for 集中提币后批量分发: each batch's recipients are checked with Multicall3 every 15 minutes
// for 72 hours (native balance → gas top-ups, token balance → coins still held). Secondary transfers need no RPC: they
// come from the logs the scanner already stores (onchain-scan-detect updateBatch).
import type { ChainReader } from "./altcoin-probe-chain.ts";
import { batchRecipients, type BatchRow } from "./onchain-scan-detect.ts";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES } from "./onchain-scan-config.ts";
import { ScanBudgetError } from "./onchain-scan-meter.ts";
import { batchBalances } from "./onchain-scan-multicall.ts";
import type { ScanStore } from "./onchain-scan-store.ts";

/** Register the recipients of active batches (started ≤ 72h ago); the newest batches win when over the cap. */
export function registerSubwallets(store: ScanStore, list: readonly BatchRow[], nowMs: number) {
  let added = 0;
  const recent = list.filter((b) => b.status === "active" && nowMs - b.startMs <= SCAN_RULES.subwalletTrackMs)
    .sort((a, b) => b.startMs - a.startMs).slice(0, SCAN_RULES.maxTrackedEvents);
  for (const b of recent) {
    const recipients = batchRecipients(store, b.id).map((r) => r.address).slice(0, SCAN_RULES.maxSubwalletsPerEvent);
    added += store.trackSubwallets(b.id, b.chain, b.contract, recipients, b.startMs, b.startMs + SCAN_RULES.subwalletTrackMs);
  }
  return added;
}

export type SubwalletPoll = { events: number; addresses: number; calls: number; stopped: string[] };

/**
 * One balance round for every active event on `chain`. An event stops polling (logs keep tracking it) when its next
 * round would pass maxBalanceCallsPerEvent; a budget refusal ends the round for the chain.
 */
export async function pollSubwallets(store: ScanStore, chain: ProbeChain, reader: ChainReader, nowMs: number): Promise<SubwalletPoll> {
  const out: SubwalletPoll = { events: 0, addresses: 0, calls: 0, stopped: [] };
  const active = store.subwalletEvents().filter((e) => e.chain === chain && !e.stopped)
    .slice(-SCAN_RULES.maxTrackedEvents);
  for (const e of active) {
    const rows = store.subwallets(e.eventId).filter((r) => r.untilMs > nowMs);
    if (!rows.length) continue;
    const need = Math.ceil(rows.length / SCAN_RULES.subwalletBatch);
    if (e.calls + need > SCAN_RULES.maxBalanceCallsPerEvent) {
      store.noteSubwalletRun(e.eventId, 0, nowMs, "cap");
      out.stopped.push(e.eventId);
      continue;
    }
    try {
      const { rows: balances, calls } = await batchBalances(reader, rows.map((r) => r.address), e.contract, SCAN_RULES.subwalletBatch);
      store.saveBalances(e.eventId, balances.filter((b) => b.nativeWei !== null && b.tokenRaw !== null)
        .map((b) => ({ address: b.address, nativeWei: b.nativeWei!.toString(), tokenRaw: b.tokenRaw!.toString() })), nowMs);
      store.noteSubwalletRun(e.eventId, calls, nowMs);
      out.events++; out.addresses += rows.length; out.calls += calls;
    } catch (error) {
      if (error instanceof ScanBudgetError) break;
      throw error;
    }
  }
  return out;
}

/** Per-event numbers for the pushed summary: how many recipients hold gas, got gas while tracked, still hold coins. */
export function subwalletStats(store: ScanStore, eventId: string, decimals = 18) {
  const rows = store.subwallets(eventId);
  const checked = rows.filter((r) => r.checkedMs !== null);
  const scale = 10 ** decimals;
  const meta = store.subwalletEvents().find((e) => e.eventId === eventId);
  return {
    tracked: rows.length,
    checked: checked.length,
    withGas: checked.filter((r) => r.nativeWei !== null && BigInt(r.nativeWei) > BigInt(0)).length,
    gasTopups: checked.filter((r) => r.gasSeenMs !== null).length,
    holding: checked.filter((r) => r.tokenRaw !== null && BigInt(r.tokenRaw) > BigInt(0)).length,
    heldTokens: checked.reduce((s, r) => s + (r.tokenRaw ? Number(BigInt(r.tokenRaw)) / scale : 0), 0),
    lastCheckedMs: checked.reduce<number | null>((m, r) => (r.checkedMs !== null && (m === null || r.checkedMs > m) ? r.checkedMs : m), null),
    untilMs: rows.reduce((m, r) => Math.max(m, r.untilMs), 0),
    balanceCalls: meta?.calls ?? 0,
    stopped: meta?.stopped ?? null,
  };
}
