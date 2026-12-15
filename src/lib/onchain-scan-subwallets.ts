// Sub-wallet tracking for 集中提币后批量分发: each recipient's native balance (gas top-ups) and token balance (coins
// still held) are read with Multicall3 every 15 minutes for 72 hours from that recipient's own first leg, 100 addresses
// per eth_call. Secondary transfers need no RPC: they come from the logs the scanner already stores (updateBatch).
// Coverage check: 1,000 addresses = 10 calls a round × 288 rounds = 2,880 calls ≤ maxBalanceCallsPerEvent (3,000).
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { SCAN_RULES } from "./onchain-scan-config.ts";
import { batchRecipients, followUpCutoff, followUpOpen, type BatchRow } from "./onchain-scan-detect.ts";
import { ScanBudgetError } from "./onchain-scan-meter.ts";
import { batchBalances } from "./onchain-scan-multicall.ts";
import type { RpcReader } from "./onchain-scan-rpc.ts";
import type { ScanStore } from "./onchain-scan-store.ts";

/**
 * Register the recipients of batches whose recipients can still be inside their tracking window (active batches, and
 * batches closed in this run that got late legs); each address is tracked for 72h from its own first leg. Idempotent.
 */
export function registerSubwallets(store: ScanStore, list: readonly BatchRow[], chainNowMs: number | null) {
  let added = 0;
  // Missing evidence can keep local reconciliation open long after all balance checks have expired.
  const active = list.filter((b) => followUpOpen(b, chainNowMs) && (chainNowMs === null || chainNowMs <= followUpCutoff(b)))
    .sort((a, b) => b.startMs - a.startMs).slice(0, SCAN_RULES.maxTrackedEvents);
  for (const b of active) {
    const recipients = batchRecipients(store, b.id).slice(0, SCAN_RULES.maxSubwalletsPerEvent).map((r) => ({ address: r.address, sinceMs: r.atMs }));
    added += store.trackSubwallets(b.id, b.chain, b.contract, recipients, SCAN_RULES.subwalletTrackMs);
  }
  return added;
}

export type SubwalletPoll = { events: number; addresses: number; calls: number; stopped: string[] };

/**
 * One balance round on `chain` for the newest events that still have addresses inside their window (expired events are
 * filtered out before the per-run limit, so they never crowd out live ones). An event stops polling (its logs keep being
 * tracked) when its next round would pass maxBalanceCallsPerEvent; a budget refusal ends the round for the chain.
 */
export async function pollSubwallets(store: ScanStore, chain: ProbeChain, reader: RpcReader, nowMs: number): Promise<SubwalletPoll> {
  const out: SubwalletPoll = { events: 0, addresses: 0, calls: 0, stopped: [] };
  for (const e of store.liveSubwalletEvents(chain, nowMs, SCAN_RULES.maxTrackedEvents)) {
    if (e.stopped) continue;
    const rows = store.subwallets(e.eventId).filter((r) => r.untilMs > nowMs && r.sinceMs <= nowMs);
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
  const meta = store.subwalletEvent(eventId);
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
