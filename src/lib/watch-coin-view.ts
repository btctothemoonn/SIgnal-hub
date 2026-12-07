// Everything the 重点监控币 page shows, read from the worker's store; the web process never calls an outside API.
import { getWatchCoin, type WatchCoinConfig } from "./watch-coin-config.ts";
import { BEARISH_KINDS, KIND_LABEL, makeResolver, type HourFlow, type TransferKind } from "./watch-coin-flows.ts";
import { openWatchCoinStore, watchCoinDbPath, type StoredTransfer, type WatchPoint } from "./watch-coin-store.ts";
import { summarizeUnlocks, vestingCheck, type UnlockEvent } from "./watch-coin-unlocks.ts";
import type { BithumbSnapshot, HoldersSnapshot, MarketSnapshot, TvlSnapshot } from "./watch-coin-worker.ts";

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
  coin: Pick<WatchCoinConfig, "symbol" | "name" | "perp" | "contract" | "totalSupply" | "tgeAt" | "allocations" | "diligence" | "thresholds"> & {
    chainName: string; explorer: string; vestingContract: string;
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
    check: ReturnType<typeof vestingCheck>;
    tranches: WatchCoinConfig["tranches"];
  };
  /** Archive backfill progress; null when no archive node is configured. */
  history: { status: "pending" | "running" | "done"; progressPct: number; coveredFromMs: number | null; doneAt: number | null } | null;
  /** Exchange in/out per UTC day over everything stored (tokens). */
  daily: { dayMs: number; exIn: number; exOut: number }[];
  topDeposits: TransferView[];
  flows: { hours: HourFlow[]; last24h: { exIn: number; exOut: number; net: number; dexBuy: number; dexSell: number; transfers: number }; trackedSince: number | null };
  transfers: TransferView[];
  points: WatchPoint[];
  events: { atMs: number; kind: string; detail: Record<string, unknown> | null }[];
};

/** One point per bucket (the latest), so the page gets ~700 points for 7 days instead of ~2,000. */
export function downsample(points: WatchPoint[], bucketMs: number) {
  const buckets = new Map<number, WatchPoint>();
  for (const point of points) buckets.set(Math.floor(point.atMs / bucketMs), point);
  return [...buckets.values()];
}

function fresh<T>(row: { value: T | null; okAt: number | null; error: string | null } | null): Fresh<T> {
  return row ? { value: row.value, okAt: row.okAt, error: row.error } : { value: null, okAt: null, error: null };
}

export function getWatchCoinData(env = process.env, nowMs = Date.now()): WatchCoinView {
  const coin = getWatchCoin(env);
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
    const market = fresh(store.readSnapshot<MarketSnapshot>(key, "market"));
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
    const vestingBalance = store.balanceChange(key, coin.vestingContract, nowMs - DAY_MS).balance;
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
    const historyRow = store.readHistory(key);
    const archive = Boolean((chainRow?.value as { archive?: boolean } | null)?.archive);
    const history: WatchCoinView["history"] = historyRow ? {
      status: historyRow.doneAt !== null ? "done" : "running",
      progressPct: Math.min(100, Math.max(0, (100 * (historyRow.untilBlock - historyRow.nextBlock)) / Math.max(1, historyRow.untilBlock - historyRow.floorBlock + 1))),
      coveredFromMs: historyRow.coveredFromMs, doneAt: historyRow.doneAt,
    } : archive ? { status: "pending", progressPct: 0, coveredFromMs: null, doneAt: null } : null;

    return {
      generatedAt: nowMs,
      coin: {
        symbol: coin.symbol, name: coin.name, perp: coin.perp, contract: coin.contract, totalSupply: coin.totalSupply, tgeAt: coin.tgeAt,
        allocations: coin.allocations, diligence: coin.diligence, thresholds: coin.thresholds,
        chainName: coin.chain.name, explorer: coin.chain.explorer, vestingContract: coin.vestingContract,
      },
      market, bithumb, tvl,
      holders: { ...holdersRow, rows: holders },
      chain: {
        okAt: chainRow?.okAt ?? null, error: chainRow?.error ?? null,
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
        check: vestingCheck(unlockSummary.lockedByScheduleNow, vestingBalance),
        tranches: coin.tranches,
      },
      flows: {
        hours: hours.filter(h => h.hourMs >= nowMs - 3 * DAY_MS),
        last24h: { exIn: sum(h => h.exIn), exOut: sum(h => h.exOut), net: sum(h => h.exIn - h.exOut), dexBuy: sum(h => h.dexBuy), dexSell: sum(h => h.dexSell), transfers: sum(h => h.transfers) },
        trackedSince: allFlows[0]?.hourMs ?? null,
      },
      history,
      daily: [...dailyMap.values()].sort((a, b) => a.dayMs - b.dayMs),
      topDeposits: store.topTransfers(key, ["deposit", "deposit_via", "project_deposit"], 15).map(toView),
      transfers,
      points: downsample(store.listPoints(key, nowMs - 7 * DAY_MS), 15 * 60_000),
      events: store.listEvents(key, nowMs - 30 * DAY_MS).map(e => ({ atMs: e.atMs, kind: e.kind, detail: e.detail })),
    };
  } finally {
    store.close();
  }
}
