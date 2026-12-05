// Monthly unlock schedule from the configured tranches, plus the on-chain cross-check against the vesting contract.
import type { VestingTranche, WatchCoinConfig } from "./watch-coin-config.ts";

export type UnlockEvent = { atMs: number; amount: number; parts: { key: string; label: string; amount: number }[] };

/** Unlock time: 08:00 UTC on the tranche's day (the TGE hour; the observed releases landed that morning UTC). */
export function trancheDates(tranche: VestingTranche): number[] {
  const [year, month] = tranche.firstMonth.split("-").map(Number);
  return Array.from({ length: tranche.count }, (_, index) => Date.UTC(year, month - 1 + index, tranche.day, 8));
}

export function unlockSchedule(coin: Pick<WatchCoinConfig, "tranches">): UnlockEvent[] {
  const byDate = new Map<number, UnlockEvent>();
  for (const tranche of coin.tranches) {
    const dates = trancheDates(tranche);
    dates.forEach((atMs, index) => {
      const amount = index === dates.length - 1 ? tranche.total - tranche.amount * (dates.length - 1) : tranche.amount;
      const event = byDate.get(atMs) ?? { atMs, amount: 0, parts: [] };
      event.amount += amount;
      event.parts.push({ key: tranche.key, label: tranche.label, amount });
      byDate.set(atMs, event);
    });
  }
  return [...byDate.values()].sort((a, b) => a.atMs - b.atMs);
}

export type UnlockSummary = {
  past: UnlockEvent[];
  upcoming: UnlockEvent[];
  next: UnlockEvent | null;
  releasedByScheduleNow: number;
  lockedByScheduleNow: number;
  /** Next 30 / 90 / 365 days. */
  window: { days: number; amount: number }[];
};

export function summarizeUnlocks(coin: Pick<WatchCoinConfig, "tranches">, nowMs: number): UnlockSummary {
  const events = unlockSchedule(coin);
  const past = events.filter(event => event.atMs <= nowMs);
  const upcoming = events.filter(event => event.atMs > nowMs);
  const total = events.reduce((sum, event) => sum + event.amount, 0);
  const released = past.reduce((sum, event) => sum + event.amount, 0);
  const window = [30, 90, 365].map(days => ({
    days,
    amount: upcoming.filter(event => event.atMs <= nowMs + days * 86_400_000).reduce((sum, event) => sum + event.amount, 0),
  }));
  return { past, upcoming, next: upcoming[0] ?? null, releasedByScheduleNow: released, lockedByScheduleNow: total - released, window };
}

/**
 * The vesting contract's balance should equal the schedule's locked amount. A gap larger than one release means the
 * schedule or the contract assumption is off, and the page says so instead of trusting either number.
 */
export function vestingCheck(lockedBySchedule: number, contractBalance: number | null, tolerance = 1_000) {
  if (contractBalance === null) return { status: "unknown" as const, gap: null };
  const gap = contractBalance - lockedBySchedule;
  return { status: Math.abs(gap) <= tolerance ? ("match" as const) : ("mismatch" as const), gap };
}
