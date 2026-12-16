// Everything the 重点监控币 page shows, read from the worker's store; the web process never calls an outside API.
import { redactRpcError, rpcSecrets } from "./rpc-error.ts";
import { sgtDayStartMs } from "./sgt-day.ts";
import { getWatchCoin, getWatchCoins, type WatchCoinConfig } from "./watch-coin-config.ts";
import { BEARISH_KINDS, KIND_LABEL, makeResolver, type HourFlow, type TransferKind } from "./watch-coin-flows.ts";
import { openWatchCoinStore, watchCoinDbPath, type StoredTransfer, type WatchPoint } from "./watch-coin-store.ts";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { summarizeUnlocks, trancheDates, type UnlockEvent } from "./watch-coin-unlocks.ts";
import type { BithumbSnapshot, HoldersSnapshot, ListingsSnapshot, LockupState, MarketSnapshot, TvlSnapshot } from "./watch-coin-worker.ts";

export type LockupView = LockupState & { vestedBySchedule: number; monthly: number; firstMonth: string; count: number };
export type PositionView = { side: "LONG" | "SHORT"; amount: number; entryPrice: number; markPrice: number; liquidationPrice: number; unrealizedPnl: number; leverage: number; updatedAt: string };

/** The Binance position in this coin from the holdings snapshot the 持仓 page keeps on disk (no exchange call here). */
function readPosition(perp: string, cwd = process.cwd()): PositionView | null {
  try {
    const parsed = JSON.parse(readFileSync(resolvePath(cwd, ".signal-hub", "binance-holdings-snapshot.json"), "utf8")) as {
      snapshot?: { updatedAt?: string; futuresPositions?: (Omit<PositionView, "updatedAt"> & { symbol: string })[] };
    };
    const position = parsed.snapshot?.futuresPositions?.find(p => p.symbol === perp && p.amount !== 0);
    if (!position) return null;
    const { side, amount, entryPrice, markPrice, liquidationPrice, unrealizedPnl, leverage } = position;
    return { side, amount, entryPrice, markPrice, liquidationPrice, unrealizedPnl, leverage, updatedAt: parsed.snapshot?.updatedAt ?? "" };
  } catch {
    return null;
  }
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

type Fresh<T> = { value: T | null; okAt: number | null; error: string | null };

export type PartyView = { address: string; label: string | null; role: string | null; basis: string | null };
export type TransferView = {
  atMs: number; tx: string; kind: TransferKind; kindLabel: string; bearish: boolean;
  amount: number; usd: number | null; from: PartyView; to: PartyView; viaExchange: string | null;
};
export type HolderView = {
  rank: number; address: string; label: string | null; role: string | null; basis: string | null; isContract: boolean;
  balance: number; pct: number; change24h: number | null; changedAt: number | null; trackedSince: number | null;
};

export type WatchCoinView = {
  generatedAt: number;
  /** All watched coins, for the switcher. */
  coins: { symbol: string; name: string }[];
  coin: Pick<WatchCoinConfig, "symbol" | "name" | "perp" | "contract" | "totalSupply" | "tgeAt" | "allocations" | "diligence" | "thresholds" | "shortRisk" | "listings"> & {
    chainName: string; explorer: string; vestingContract: string | null; wording: WatchCoinConfig["wording"];
  };
  market: Fresh<MarketSnapshot>;
  bithumb: Fresh<BithumbSnapshot>;
  tvl: Fresh<TvlSnapshot>;
  holders: Fresh<HoldersSnapshot> & { rows: HolderView[] };
  chain: { okAt: number | null; error: string | null; cursorAt: number | null; gaps: { fromBlock: number; toBlock: number; atMs: number }[] };
  supply: {
    vestingBalance: number | null; projectBalance: number | null; treasuryBalance: number | null;
    circulating: number | null; float: number | null; marketCap: number | null; floatCap: number | null; fdv: number | null; fdvToTvl: number | null;
  };
  unlocks: {
    next: (UnlockEvent & { usd: number | null; pctOfCirculating: number | null; pctOfFloat: number | null; volumeDays: number | null }) | null;
    past: UnlockEvent[];
    upcoming: UnlockEvent[];
    window: { days: number; amount: number }[];
    lockedBySchedule: number;
    /** Schedule vs the lockups: claimed + claimable should equal what the schedule has vested so far. */
    check: { status: "match" | "mismatch" | "unknown"; gap: number | null };
    tranches: WatchCoinConfig["tranches"];
  };
  lockups: Fresh<LockupView[]> & { claimable: number | null; remaining: number | null; explorer: string | null };
  reserves: { series: { atMs: number; total: number }[]; total: number | null; change24h: number | null; byExchange: { label: string; amount: number; change24h: number | null }[] };
  position: PositionView | null;
  listings: Fresh<ListingsSnapshot>;
  /** Project, treasury and bridge-in transfers since TGE (largest moves of the supply that is not on the market). */
  projectMoves: TransferView[];
  /** Archive backfill progress; null when no archive node is configured. */
  history: { status: "pending" | "running" | "done"; progressPct: number; coveredFromMs: number | null; doneAt: number | null; days: number } | null;
  /** Exchange in/out per UTC day over everything stored (tokens). */
  daily: { dayMs: number; exIn: number; exOut: number }[];
  topDeposits: TransferView[];
  flows: { hours: HourFlow[]; last24h: { exIn: number; exOut: number; net: number; dexBuy: number; dexSell: number; transfers: number }; trackedSince: number | null };
  transfers: TransferView[];
  points: WatchPoint[];
  events: { atMs: number; kind: string; detail: Record<string, unknown> | null }[];
};

function downsampleRows<T extends { atMs: number }>(rows: T[], bucketMs: number) {
  const buckets = new Map<number, T>();
  for (const row of rows) buckets.set(Math.floor(row.atMs / bucketMs), row);
  return [...buckets.values()];
}

/** One point per bucket (the latest), so the page gets ~700 points for 7 days instead of ~2,000. */
export function downsample(points: WatchPoint[], bucketMs: number) {
  const buckets = new Map<number, WatchPoint>();
  for (const point of points) buckets.set(Math.floor(point.atMs / bucketMs), point);
  return [...buckets.values()];
}

export function getWatchCoinData(env = process.env, nowMs = Date.now(), symbol?: string | null): WatchCoinView {
  // Older snapshots can predate write-side redaction.
  const safeError = (error?: string | null) => error ? redactRpcError(error, rpcSecrets(env)) : null;
  function fresh<T>(row: { value: T | null; okAt: number | null; error: string | null } | null): Fresh<T> {
    return { value: row?.value ?? null, okAt: row?.okAt ?? null, error: safeError(row?.error) };
  }
  const watched = getWatchCoins(env);
  // Only watched coins are shown; anything else falls back to the first one.
  const coin = watched.find(c => c.symbol === symbol?.trim().toUpperCase()) ?? getWatchCoin(env);
  const store = openWatchCoinStore(watchCoinDbPath(env));
  try {
    const key = coin.symbol;
    const resolve = makeResolver(coin, store.allProbes());
    // Unlabeled top-ten wallets are named by rank, so their transfers are recognisable in the list.
    const holderRank = new Map((store.readSnapshot<HoldersSnapshot>(key, "holders")?.value?.holders ?? []).map((h, i) => [h.address, i + 1]));
    const party = (address: string): PartyView => {
      const entity = resolve(address);
      const rank = holderRank.get(address);
      if (!entity && rank) return { address, label: `前十大户 #${rank}`, role: "holder", basis: "GoPlus 前十持仓" };
      return { address, label: entity?.label ?? null, role: entity?.role ?? null, basis: entity?.basis ?? null };
    };
    const marketRow = fresh(store.readSnapshot<MarketSnapshot>(key, "market"));
    // Today's change belongs to the SGT day it was computed for: after 00:00 SGT a snapshot from yesterday shows "—".
    const market = marketRow.value && marketRow.value.changeDayStartMs !== sgtDayStartMs(nowMs)
      ? { ...marketRow, value: { ...marketRow.value, changeDayPct: null } } : marketRow;
    const bithumb = fresh(store.readSnapshot<BithumbSnapshot>(key, "bithumb"));
    const tvl = fresh(store.readSnapshot<TvlSnapshot>(key, "tvl"));
    const holdersRow = fresh(store.readSnapshot<HoldersSnapshot>(key, "holders"));
    const chainRow = store.readSnapshot(key, "chain");
    const price = market.value?.price ?? bithumb.value?.usdPrice ?? null;

    const balanceOfRole = (role: string) => {
      const addresses = coin.addresses.filter(a => a.role === role);
      if (!addresses.length) return null;
      let sum = 0;
      for (const a of addresses) {
        const b = store.balanceChange(key, a.address.toLowerCase(), nowMs - DAY_MS).balance;
        if (b === null) return null;
        sum += b;
      }
      return sum;
    };
    // Locked supply: the bridge contract holding the Ethereum side (BTW), or the project Safes on Ethereum (PIEVERSE).
    const lockupSnapshot = store.readSnapshot<LockupState[]>(key, "lockups")?.value ?? null;
    const vestingBalance = coin.vestingContract
      ? store.balanceChange(key, coin.vestingContract, nowMs - DAY_MS).balance
      : lockupSnapshot ? lockupSnapshot.reduce((sum, l) => sum + l.balance, 0) : null;
    const projectBalance = balanceOfRole("project");
    const treasuryBalance = balanceOfRole("treasury");
    const circulating = vestingBalance === null ? null : coin.totalSupply - vestingBalance;
    const float = circulating === null || projectBalance === null || treasuryBalance === null ? null : circulating - projectBalance - treasuryBalance;
    const fdv = price === null ? null : price * coin.totalSupply;

    const holders: HolderView[] = (holdersRow.value?.holders ?? []).map((holder, index) => {
      const entity = resolve(holder.address);
      const change = store.balanceChange(key, holder.address, nowMs - DAY_MS);
      const balance = change.balance ?? holder.balance;
      return {
        rank: index + 1, address: holder.address, label: entity?.label ?? null, role: entity?.role ?? null, basis: entity?.basis ?? null,
        isContract: holder.isContract, balance, pct: (100 * balance) / coin.totalSupply,
        change24h: change.balance !== null && change.before !== null ? change.balance - change.before : null,
        changedAt: change.changedAt, trackedSince: change.trackedSince,
      };
    });

    const unlockSummary = summarizeUnlocks(coin, nowMs);
    const next = unlockSummary.next;
    const dailyVolumeTokens = market.value?.quoteVolume24h && price ? market.value.quoteVolume24h / price : null;

    const hours = store.listFlows(key, nowMs - 7 * DAY_MS);
    const recent = hours.filter(h => h.hourMs >= nowMs - DAY_MS);
    const sum = (pick: (h: HourFlow) => number) => recent.reduce((total, h) => total + pick(h), 0);
    const allFlows = store.listFlows(key, 0);

    const toView = (t: StoredTransfer): TransferView => ({
      atMs: t.atMs, tx: t.txHash, kind: t.kind, kindLabel: KIND_LABEL[t.kind], bearish: BEARISH_KINDS.has(t.kind),
      amount: t.amount, usd: t.usd, from: party(t.from), to: party(t.to), viaExchange: t.viaExchange,
    });
    const transfers = store.listTransfers(key, nowMs - 7 * DAY_MS, coin.thresholds.largeUsd, 150).map(toView);
    const dailyMap = new Map<number, { dayMs: number; exIn: number; exOut: number }>();
    for (const h of allFlows) {
      const dayMs = Math.floor(h.hourMs / DAY_MS) * DAY_MS;
      const row = dailyMap.get(dayMs) ?? { dayMs, exIn: 0, exOut: 0 };
      row.exIn += h.exIn;
      row.exOut += h.exOut;
      dailyMap.set(dayMs, row);
    }
    const lockupRow = fresh(store.readSnapshot<LockupState[]>(key, "lockups"));
    const lockupViews: LockupView[] | null = lockupRow.value?.map(l => {
      const tranche = coin.tranches.find(t => t.key === l.tranche);
      const dates = tranche ? trancheDates(tranche) : [];
      const vested = tranche ? dates.filter(d => d <= nowMs).length * tranche.amount : 0;
      return { ...l, vestedBySchedule: Math.min(vested, tranche?.total ?? vested), monthly: tranche?.amount ?? 0, firstMonth: tranche?.firstMonth ?? "", count: tranche?.count ?? 0 };
    }) ?? null;
    // Only real lockup contracts can be checked against the schedule; Safes have no claim accounting.
    const contractLockups = lockupViews?.filter(l => l.kind !== "safe") ?? [];
    const lockupGap = contractLockups.length ? contractLockups.reduce((sum, l) => sum + (l.withdrawn + l.available - l.vestedBySchedule), 0) : null;
    const reserveNow = store.reservesAt(key, nowMs);
    const reserveBefore = store.reservesAt(key, nowMs - DAY_MS);
    const exchangeTotals = new Map<string, { amount: number; change: number | null }>();
    for (const [address, amount] of Object.entries(reserveNow?.balances ?? {})) {
      const label = resolve(address)?.label ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
      const row = exchangeTotals.get(label) ?? { amount: 0, change: reserveBefore ? 0 : null };
      row.amount += amount;
      if (row.change !== null && reserveBefore && address in reserveBefore.balances) row.change += amount - reserveBefore.balances[address];
      exchangeTotals.set(label, row);
    }
    const common = reserveNow && reserveBefore ? Object.keys(reserveNow.balances).filter(a => a in reserveBefore.balances) : [];
    const historyRow = store.readHistory(key);
    const archive = Boolean((chainRow?.value as { archive?: boolean } | null)?.archive);
    const history: WatchCoinView["history"] = historyRow ? {
      status: historyRow.doneAt !== null ? "done" : "running",
      progressPct: Math.min(100, Math.max(0, (100 * (historyRow.untilBlock - historyRow.nextBlock)) / Math.max(1, historyRow.untilBlock - historyRow.floorBlock + 1))),
      coveredFromMs: historyRow.coveredFromMs, doneAt: historyRow.doneAt, days: historyRow.days ?? coin.historyDays,
    } : archive ? { status: "pending", progressPct: 0, coveredFromMs: null, doneAt: null, days: coin.historyDays } : null;

    return {
      generatedAt: nowMs,
      coins: watched.map(c => ({ symbol: c.symbol, name: c.name })),
      coin: {
        symbol: coin.symbol, name: coin.name, perp: coin.perp, contract: coin.contract, totalSupply: coin.totalSupply, tgeAt: coin.tgeAt,
        allocations: coin.allocations, diligence: coin.diligence, thresholds: coin.thresholds, shortRisk: coin.shortRisk, listings: coin.listings,
        chainName: coin.chain.name, explorer: coin.chain.explorer, vestingContract: coin.vestingContract, wording: coin.wording,
      },
      market, bithumb, tvl,
      holders: { ...holdersRow, rows: holders },
      chain: {
        okAt: chainRow?.okAt ?? null, error: safeError(chainRow?.error),
        cursorAt: store.readCursor(key)?.atMs ?? null, gaps: store.listGaps(key, nowMs - 30 * DAY_MS),
      },
      supply: {
        vestingBalance, projectBalance, treasuryBalance, circulating, float,
        marketCap: price !== null && circulating !== null ? price * circulating : null,
        floatCap: price !== null && float !== null ? price * float : null,
        fdv,
        fdvToTvl: fdv !== null && tvl.value?.tvl ? fdv / tvl.value.tvl : null,
      },
      unlocks: {
        next: next ? {
          ...next,
          usd: price === null ? null : price * next.amount,
          pctOfCirculating: circulating ? (100 * next.amount) / circulating : null,
          pctOfFloat: float ? (100 * next.amount) / float : null,
          volumeDays: dailyVolumeTokens ? next.amount / dailyVolumeTokens : null,
        } : null,
        past: unlockSummary.past,
        upcoming: unlockSummary.upcoming.slice(0, 18),
        window: unlockSummary.window,
        lockedBySchedule: unlockSummary.lockedByScheduleNow,
        check: lockupGap === null ? { status: "unknown", gap: null } : { status: Math.abs(lockupGap) <= 1_000 ? "match" : "mismatch", gap: lockupGap },
        tranches: coin.tranches,
      },
      flows: {
        hours: hours.filter(h => h.hourMs >= nowMs - 3 * DAY_MS),
        last24h: { exIn: sum(h => h.exIn), exOut: sum(h => h.exOut), net: sum(h => h.exIn - h.exOut), dexBuy: sum(h => h.dexBuy), dexSell: sum(h => h.dexSell), transfers: sum(h => h.transfers) },
        trackedSince: allFlows[0]?.hourMs ?? null,
      },
      lockups: {
        ...lockupRow, value: lockupViews,
        claimable: lockupViews ? lockupViews.reduce((sum, l) => sum + l.available, 0) : null,
        remaining: lockupViews ? lockupViews.reduce((sum, l) => sum + l.balance, 0) : null,
        explorer: coin.ethereum?.explorer ?? null,
      },
      reserves: {
        series: downsampleRows(store.listReserves(key, nowMs - 30 * DAY_MS), HOUR_MS),
        total: reserveNow?.total ?? null,
        change24h: common.length ? common.reduce((sum, a) => sum + reserveNow!.balances[a] - reserveBefore!.balances[a], 0) : null,
        byExchange: [...exchangeTotals.entries()].map(([label, v]) => ({ label, amount: v.amount, change24h: v.change })).sort((a, b) => b.amount - a.amount),
      },
      position: readPosition(coin.perp),
      listings: fresh(store.readSnapshot<ListingsSnapshot>(key, "listings")),
      projectMoves: store.transfersOfKinds(key, ["unlock", "project_deposit", "project_out"], coin.thresholds.largeUsd, coin.thresholds.bridgeInTokens, 60).map(toView),
      history,
      daily: [...dailyMap.values()].sort((a, b) => a.dayMs - b.dayMs),
      topDeposits: store.topTransfers(key, ["deposit", "deposit_via", "project_deposit"], nowMs - coin.historyDays * DAY_MS, 15).map(toView),
      transfers,
      points: downsample(store.listPoints(key, nowMs - 7 * DAY_MS), 15 * 60_000),
      events: store.listEvents(key, nowMs - 30 * DAY_MS).map(e => ({ atMs: e.atMs, kind: e.kind, detail: e.detail })),
    };
  } finally {
    store.close();
  }
}
