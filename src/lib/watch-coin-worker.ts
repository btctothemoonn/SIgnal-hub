// Five-minute cycle for the 重点监控币 page: market + derivatives, the Korean premium, on-chain transfers and the
// key balances, plus slower holder (GoPlus) and TVL (DefiLlama) snapshots. Each step fails on its own and keeps the
// last good value; the chain cursor only moves after a batch of blocks is fully stored.
import type { EnvLike } from "./important-push-types.ts";
import { addressBook, archiveRpc, ethereumRpc, getWatchCoin, getWatchCoins, type WatchCoinConfig } from "./watch-coin-config.ts";
import { autoEntity, classifyTransfer, hourlyFlows, makeResolver, type Resolver, type Transfer, type TransferKind } from "./watch-coin-flows.ts";
import { buildWatchPushes, type WatchEvent } from "./watch-coin-push.ts";
import { summarizeUnlocks } from "./watch-coin-unlocks.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";
import type { PushEvent } from "./important-push-types.ts";
import { dayOpenFromKlines, sgtDayChangePct, sgtDayStartMs } from "./sgt-day.ts";
import { openWatchCoinStore, watchCoinDbPath, type StoredTransfer, type WatchCoinStore } from "./watch-coin-store.ts";
import { redactRpcError, redactedRpcException, rpcSecrets } from "./rpc-error.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import { meterRpcFetch } from "./rpc-local-meter.ts";
import { RpcPoolClient } from "./rpc-pool-client.ts";
import { isRpcPoolEnabled } from "./rpc-pool-config.ts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const WATCH_RULES = {
  /** Free BSC nodes answer eth_getLogs for at most 49,999 blocks and keep ~1.5 days (~290k blocks at 0.45 s). */
  logChunkBlocks: 5_000,
  /** With archive nodes: bigger batches; a node's range or result cap splits a batch in halves. */
  archiveChunkBlocks: 50_000,
  minSplitBlocks: 500,
  /** Archive backfill per cycle: newest first, stops after this long so the live data stays fresh. */
  historyBudgetMs: 90_000,
  historyMaxChunks: 200,
  maxChunksPerCycle: 60,
  /** First run and recovery after an outage: start ~25 hours back. */
  backfillBlocks: 200_000,
  /** Beyond this the node no longer has the logs; record a gap instead of silently reading empty ranges. */
  maxCatchUpBlocks: 260_000,
  confirmations: 3,
  /** A deposit address that sweeps into an exchange within this window marks the earlier large transfer. */
  sweepWindowMs: 48 * 3_600_000,
  probeRefreshMs: 7 * 86_400_000,
  maxProbesPerCycle: 40,
  /** A recipient with this many distinct senders in one batch gets probed as a possible hot wallet. */
  probeFanIn: 5,
  holdersRefreshMs: 55 * 60_000,
  listingsRefreshMs: 15 * 60_000,
  /** Exchange wallets read per cycle (labelled first, then auto-detected hot wallets). */
  maxReserveWallets: 80,
  tvlRefreshMs: 6 * 3_600_000,
  fetchTimeoutMs: 20_000,
} as const;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USER_AGENT = "SignalHub-watch-coin/1.0";
const hex = (value: number) => `0x${value.toString(16)}`;
const topicAddress = (topic: string) => `0x${topic.slice(26)}`.toLowerCase();

export type MarketSnapshot = {
  price: number; markPrice: number | null; change24hPct: number | null;
  /** Change since today's 00:00 SGT (src/lib/sgt-day.ts), the one the page shows; null until that candle is in. */
  changeDayPct?: number | null;
  /** The 00:00 SGT that changeDayPct is measured from; the view drops the change once a new day starts. */
  changeDayStartMs?: number; high24h: number | null; low24h: number | null;
  quoteVolume24h: number | null; funding: number | null; nextFundingAt: number | null;
  oiUsd: number | null; oiContracts: number | null; cmcCirculating: number | null;
  globalLongShort: number | null; globalLongPct: number | null; topLongShort: number | null; takerBuySell: number | null;
  /** Hourly closes, oldest first: [openMs, open, high, low, close, quoteVolume]. */
  klines: [number, number, number, number, number, number][];
};
export type BithumbSnapshot = { krwPrice: number; usdtKrw: number; usdPrice: number; premiumPct: number | null; volume24hUsd: number; change24hPct: number | null };
export type HolderRow = { address: string; balance: number; pct: number; isContract: boolean };
export type HoldersSnapshot = {
  holderCount: number | null; holders: HolderRow[];
  flags: { label: string; ok: boolean }[];
  dexLiquidityUsd: number | null;
};
export type TvlSnapshot = { tvl: number; series: [number, number][] };

export type WatchCoinCycleResult = {
  coin: string;
  market: boolean; bithumb: boolean;
  chain: { fromBlock: number; toBlock: number; transfers: number; large: number; gap: boolean } | null;
  balances: number; holders: boolean; tvl: boolean; events: number; pushed: number;
  lockups: number; reserves: number; listings: boolean; keyHistory: number | null;
  history: { fromBlock: number; toBlock: number; transfers: number; done: boolean } | null;
  errors: string[];
};

/** Collects the events recorded this cycle (first time only) for the push step, with readable party labels. */
type EventLog = { store: WatchCoinStore; coin: WatchCoinConfig; result: WatchCoinCycleResult; recorded: WatchEvent[] };
function record(log: EventLog, event: WatchEvent) {
  if (log.store.recordEvent(log.coin.symbol, { atMs: event.atMs, kind: event.kind, key: event.key, detail: event.detail })) {
    log.result.events += 1;
    log.recorded.push(event);
  }
}

function labeler(coin: WatchCoinConfig, resolve: Resolver, holders: readonly string[]) {
  return (address: string) => {
    const entity = resolve(address);
    if (entity) return entity.label;
    const rank = holders.indexOf(address);
    return rank >= 0 ? `前十大户 #${rank + 1}` : `${address.slice(0, 6)}…${address.slice(-4)}`;
  };
}

// Keep the original range/retry classifier input independent of the logging policy.
function isRangeLimit(error: unknown) {
  try {
    const text = (error instanceof Error ? error.message : String(error))
      .replace(/(key|token|apikey)=[^&\s]+/gi, "$1=…")
      .replace(/\/[0-9a-f]{24,}/gi, "/…")
      .slice(0, 200);
    return RANGE_LIMIT.test(text) && !/rate|429|credits/i.test(text);
  } catch { return false; }
}

async function getJson<T>(fetchImpl: FetchLike, url: string): Promise<T> {
  const response = await fetchImpl(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(WATCH_RULES.fetchTimeoutMs) });
  if (!response.ok) throw new Error(`${new URL(url).host} HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

function rpcClient(endpoints: readonly string[], fetchImpl: FetchLike, env: EnvLike) {
  return async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    let lastError: unknown = new Error("no rpc endpoint");
    for (const url of endpoints) {
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(WATCH_RULES.fetchTimeoutMs),
        });
        if (!response.ok) throw new Error(`${new URL(url).host} HTTP ${response.status}`);
        const body = await response.json() as { result?: T; error?: { message?: string } };
        if (body.error) throw new Error(`${method}: ${body.error.message ?? "rpc error"}`);
        return body.result as T;
      } catch (error) { lastError = error; }
    }
    throw Object.assign(redactedRpcException(lastError, env, endpoints), {
      rangeLimit: method === "eth_getLogs" && isRangeLimit(lastError),
    });
  };
}
type Rpc = ReturnType<typeof rpcClient>;

/** Node limits ("limited to 5000 block range", "exceeds max results 10000") answer with a split, not a failure. */
const RANGE_LIMIT = /range|max results|exceed|too many|limit/i;
async function getLogs(
  rpc: Rpc, coin: WatchCoinConfig, from: number, to: number,
  options: { topics?: (string | null)[]; budget?: { left: number } } = {},
): Promise<RawLog[]> {
  if (options.budget && options.budget.left-- <= 0) throw new Error("eth_getLogs request budget used up");
  try {
    return await rpc<RawLog[]>("eth_getLogs", [{ address: coin.contract, topics: options.topics ?? [TRANSFER_TOPIC], fromBlock: hex(from), toBlock: hex(to) }]);
  } catch (error) {
    // Rate limiting is not a range problem: splitting would only multiply the requests.
    if (to - from + 1 <= WATCH_RULES.minSplitBlocks || !(error instanceof Error && "rangeLimit" in error && error.rangeLimit)) throw error;
    const mid = Math.floor((from + to) / 2);
    const older = await getLogs(rpc, coin, from, mid, options);
    return older.concat(await getLogs(rpc, coin, mid + 1, to, options));
  }
}

/**
 * Like Promise.all, but waits until every branch has settled before rejecting with the first failure, so no RPC branch
 * is still running (failing over, taking a new lease) after the step ends and the cycle releases its leases (PM #95 R1).
 */
export async function allSettledOrThrow<T>(promises: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map(s => (s as PromiseFulfilledResult<T>).value);
}

/** Live polling may fall back to the free node; old ranges must not, because it answers them with an empty list. */
type Chain = { live: Rpc; archive: Rpc | null };

const n = (value: unknown) => {
  const parsed = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const first = (rows: unknown) => (Array.isArray(rows) ? (rows.at(-1) as Record<string, unknown> | undefined) ?? {} : {});

export async function refreshMarket(coin: WatchCoinConfig, fetchImpl: FetchLike): Promise<MarketSnapshot> {
  const base = "https://fapi.binance.com";
  const s = encodeURIComponent(coin.perp);
  const settle = <T>(promise: Promise<T>) => promise.catch(() => null);
  const [premium, ticker, oiHist, globalLs, topLs, taker, klines] = await Promise.all([
    getJson<Record<string, unknown>>(fetchImpl, `${base}/fapi/v1/premiumIndex?symbol=${s}`),
    getJson<Record<string, unknown>>(fetchImpl, `${base}/fapi/v1/ticker/24hr?symbol=${s}`),
    settle(getJson<unknown>(fetchImpl, `${base}/futures/data/openInterestHist?symbol=${s}&period=5m&limit=1`)),
    settle(getJson<unknown>(fetchImpl, `${base}/futures/data/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=1`)),
    settle(getJson<unknown>(fetchImpl, `${base}/futures/data/topLongShortPositionRatio?symbol=${s}&period=5m&limit=1`)),
    settle(getJson<unknown>(fetchImpl, `${base}/futures/data/takerlongshortRatio?symbol=${s}&period=5m&limit=1`)),
    settle(getJson<unknown[][]>(fetchImpl, `${base}/fapi/v1/klines?symbol=${s}&interval=1h&limit=336`)),
  ]);
  const price = n(ticker.lastPrice);
  const quotedMs = n(ticker.closeTime);
  if (price === null) throw new Error("ticker without lastPrice");
  const oi = first(oiHist);
  const global = first(globalLs);
  return {
    price,
    markPrice: n(premium.markPrice),
    change24hPct: n(ticker.priceChangePercent),
    // The SGT day is the one of Binance's quote time (closeTime); without it there is no change.
    changeDayPct: quotedMs === null ? null : sgtDayChangePct({ price, priceAtMs: quotedMs, open: dayOpenFromKlines(Array.isArray(klines) ? klines : null, quotedMs), nowMs: quotedMs }),
    changeDayStartMs: quotedMs === null ? undefined : sgtDayStartMs(quotedMs),
    high24h: n(ticker.highPrice),
    low24h: n(ticker.lowPrice),
    quoteVolume24h: n(ticker.quoteVolume),
    funding: n(premium.lastFundingRate),
    nextFundingAt: n(premium.nextFundingTime),
    oiUsd: n(oi.sumOpenInterestValue),
    oiContracts: n(oi.sumOpenInterest),
    cmcCirculating: n(oi.CMCCirculatingSupply),
    globalLongShort: n(global.longShortRatio),
    globalLongPct: n(global.longAccount) === null ? null : 100 * Number(global.longAccount),
    topLongShort: n(first(topLs).longShortRatio),
    takerBuySell: n(first(taker).buySellRatio),
    klines: (klines ?? []).map(row => [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[7])] as MarketSnapshot["klines"][number])
      .filter(row => row.every(Number.isFinite)),
  };
}

async function refreshBithumb(coin: WatchCoinConfig, fetchImpl: FetchLike, binancePrice: number | null): Promise<BithumbSnapshot | null> {
  if (!coin.bithumb) return null;
  type Ticker = { status: string; data?: Record<string, string> };
  const [coinTicker, usdtTicker] = await Promise.all([
    getJson<Ticker>(fetchImpl, `https://api.bithumb.com/public/ticker/${coin.bithumb}`),
    getJson<Ticker>(fetchImpl, "https://api.bithumb.com/public/ticker/USDT_KRW"),
  ]);
  const krwPrice = n(coinTicker.data?.closing_price);
  const usdtKrw = n(usdtTicker.data?.closing_price);
  if (coinTicker.status !== "0000" || krwPrice === null || usdtKrw === null || usdtKrw <= 0) throw new Error("bithumb ticker unavailable");
  const usdPrice = krwPrice / usdtKrw;
  const open = n(coinTicker.data?.prev_closing_price);
  return {
    krwPrice, usdtKrw, usdPrice,
    // Against USDT on the same exchange, so the KRW/USD rate itself does not show up as a premium.
    premiumPct: binancePrice ? 100 * (usdPrice / binancePrice - 1) : null,
    volume24hUsd: (n(coinTicker.data?.acc_trade_value_24H) ?? 0) / usdtKrw,
    change24hPct: open ? 100 * (krwPrice / open - 1) : null,
  };
}

type RawLog = { blockNumber: string; blockTimestamp?: string; transactionHash: string; logIndex: string; topics: string[]; data: string; removed?: boolean };

function toTransfer(log: RawLog, decimals: number): Transfer | null {
  if (log.removed || log.topics.length < 3) return null;
  const raw = BigInt(log.data === "0x" ? 0 : log.data);
  const scale = BigInt(10) ** BigInt(Math.max(0, decimals - 6));
  return {
    block: parseInt(log.blockNumber, 16),
    txHash: log.transactionHash,
    logIndex: parseInt(log.logIndex, 16),
    from: topicAddress(log.topics[1]),
    to: topicAddress(log.topics[2]),
    amount: Number(raw / scale) / 1e6,
    atMs: log.blockTimestamp ? parseInt(log.blockTimestamp, 16) * 1000 : NaN,
  };
}

async function probeAddresses(store: WatchCoinStore, rpc: Rpc, addresses: Iterable<string>, nowMs: number, book: Map<string, unknown>, budget: { left: number }) {
  for (const address of addresses) {
    if (budget.left <= 0) break;
    if (book.has(address)) continue;
    const known = store.readProbe(address);
    if (known && nowMs - known.checkedAt < WATCH_RULES.probeRefreshMs) continue;
    const [nonce, code] = await allSettledOrThrow([
      rpc<string>("eth_getTransactionCount", [address, "latest"]),
      rpc<string>("eth_getCode", [address, "latest"]),
    ]);
    store.writeProbe(address, { nonce: parseInt(nonce, 16), isContract: code.length > 2 }, nowMs);
    budget.left -= 1;
  }
}

type BatchContext = {
  coin: WatchCoinConfig; store: WatchCoinStore; rpc: Rpc; nowMs: number; log: EventLog;
  holders: readonly string[]; book: Map<string, unknown>; budget: { left: number };
};

/** Shared by live polling and the archive backfill: probe, classify and price one batch of transfers. */
async function prepareBatch(ctx: BatchContext, transfers: Transfer[], priceAt: (atMs: number) => number | null) {
  const { coin, store, rpc, nowMs, book, budget, holders } = ctx;
  // Probe the counterparties that could be unlabeled hot wallets: both sides of large transfers, and fan-in targets.
  const senders = new Map<string, Set<string>>();
  const candidates = new Set<string>();
  for (const t of transfers) {
    if (!senders.has(t.to)) senders.set(t.to, new Set());
    senders.get(t.to)!.add(t.from);
    const price = priceAt(t.atMs);
    if (price !== null && t.amount * price >= coin.thresholds.largeUsd) { candidates.add(t.from); candidates.add(t.to); }
  }
  for (const [address, set] of senders) if (set.size >= WATCH_RULES.probeFanIn) candidates.add(address);
  await probeAddresses(store, rpc, candidates, nowMs, book, budget);
  const resolve = makeResolver(coin, store.allProbes());
  const label = labeler(coin, resolve, holders);
  const large: StoredTransfer[] = [];
  for (const t of transfers) {
    // Without any price the batch still feeds the hourly totals, but no single transfer can be judged large.
    const price = priceAt(t.atMs);
    if (price === null) continue;
    const usd = t.amount * price;
    if (usd < coin.thresholds.storeUsd) continue;
    large.push({ ...t, kind: classifyTransfer(t, resolve), usd, viaExchange: null });
  }
  return { resolve, label, large, flows: hourlyFlows(transfers, resolve) };
}

/** After a batch is stored: deposit-address sweeps both ways, then the events. */
function afterBatch(ctx: BatchContext, transfers: Transfer[], batch: Awaited<ReturnType<typeof prepareBatch>>) {
  const { coin, store, log, holders } = ctx;
  const { resolve, label, large } = batch;
  // A deposit address forwarding into an exchange re-labels the earlier large transfer into it.
  for (const t of transfers) {
    const target = resolve(t.to);
    if (target?.role !== "exchange" || resolve(t.from)) continue;
    for (const earlier of store.unattributedInto(coin.symbol, t.from, t.atMs - WATCH_RULES.sweepWindowMs)) {
      if (earlier.atMs > t.atMs) continue;
      store.markDepositVia(coin.symbol, earlier.txHash, earlier.logIndex, target.label);
      // Known only now (at the sweep), so it is dated at the sweep for the push freshness check.
      recordTransferEvent(log, { ...earlier, kind: "deposit_via", viaExchange: target.label, atMs: t.atMs }, holders, label);
    }
  }
  for (const t of large) {
    // Backfilling newest first, the sweep is already stored when the transfer into the deposit address arrives.
    if (t.kind === "transfer" && !resolve(t.to)) {
      const exchange = store.sweptFrom(coin.symbol, t.to, t.atMs, t.atMs + WATCH_RULES.sweepWindowMs);
      const target = exchange ? resolve(exchange) : null;
      if (target?.role === "exchange") {
        store.markDepositVia(coin.symbol, t.txHash, t.logIndex, target.label);
        t.kind = "deposit_via";
        t.viaExchange = target.label;
      }
    }
    recordTransferEvent(log, t, holders, label);
  }
}

/** Earliest timestamp without spreading into Math.min: a busy batch holds 100k+ transfers and overflows the stack. */
export function earliestAt(rows: readonly { atMs: number }[]) {
  let earliest: number | null = null;
  for (const row of rows) if (earliest === null || row.atMs < earliest) earliest = row.atMs;
  return earliest;
}

const toTransfers = (logs: RawLog[], coin: WatchCoinConfig) =>
  logs.map(log => toTransfer(log, coin.decimals)).filter((t): t is Transfer => t !== null && Number.isFinite(t.atMs));

function batchContext(coin: WatchCoinConfig, store: WatchCoinStore, rpc: Rpc, nowMs: number, log: EventLog): BatchContext {
  const holders = (store.readSnapshot<HoldersSnapshot>(coin.symbol, "holders")?.value?.holders ?? []).map(h => h.address);
  return { coin, store, rpc, nowMs, log, holders, book: addressBook(coin), budget: { left: WATCH_RULES.maxProbesPerCycle } };
}

async function runChain(input: {
  coin: WatchCoinConfig; store: WatchCoinStore; chain: Chain; nowMs: number; price: number | null; result: WatchCoinCycleResult; log: EventLog;
}) {
  const { coin, store, chain, nowMs, price, result, log } = input;
  const latest = parseInt(await chain.live<string>("eth_blockNumber", []), 16) - WATCH_RULES.confirmations;
  const cursor = store.readCursor(coin.symbol);
  let from = cursor ? cursor.block + 1 : latest - WATCH_RULES.backfillBlocks + 1;
  let gap: { from: number; to: number } | undefined;
  // Without an archive node, logs older than ~1.5 days are gone: record the gap instead of reading empty ranges.
  if (!chain.archive && cursor && latest - cursor.block > WATCH_RULES.maxCatchUpBlocks) {
    from = latest - WATCH_RULES.backfillBlocks + 1;
    gap = { from: cursor.block + 1, to: from - 1 };
  }
  if (from > latest) return;
  const chunkBlocks = chain.archive ? WATCH_RULES.archiveChunkBlocks : WATCH_RULES.logChunkBlocks;
  const summary = { fromBlock: from, toBlock: from - 1, transfers: 0, large: 0, gap: Boolean(gap) };
  result.chain = summary;
  const ctx = batchContext(coin, store, chain.live, nowMs, log);
  for (let chunk = 0; chunk < WATCH_RULES.maxChunksPerCycle && from <= latest; chunk++) {
    const to = Math.min(latest, from + chunkBlocks - 1);
    const old = latest - from >= WATCH_RULES.backfillBlocks;
    const logs = await getLogs(old && chain.archive ? chain.archive : chain.live, coin, from, to);
    const transfers = toTransfers(logs, coin);
    const batch = await prepareBatch(ctx, transfers, () => price);
    store.commitBlocks(coin.symbol, { toBlock: to, nowMs, large: batch.large, flows: batch.flows, gap });
    gap = undefined;
    afterBatch(ctx, transfers, batch);
    summary.toBlock = to;
    summary.transfers += transfers.length;
    summary.large += batch.large.filter(t => (t.usd ?? 0) >= coin.thresholds.largeUsd).length;
    from = to + 1;
  }
}

/** The pool's price at a past block (USD per token), or null before the pool existed or when the call fails. */
export function poolPrice(slot0: string, pool: NonNullable<WatchCoinConfig["pricePool"]>) {
  if (!/^0x[0-9a-f]{64,}$/i.test(slot0)) return null;
  const sqrt = Number(BigInt(slot0.slice(0, 66))) / 2 ** 96;
  const raw = sqrt * sqrt;  // token1 per token0, in base units
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const price = pool.baseIsToken0
    ? raw * 10 ** (pool.baseDecimals - pool.quoteDecimals)
    : (1 / raw) * 10 ** (pool.baseDecimals - pool.quoteDecimals);
  return Number.isFinite(price) && price > 0 ? price : null;
}

async function poolPriceAt(rpc: Rpc, coin: WatchCoinConfig, block: number) {
  if (!coin.pricePool) return null;
  try {
    return poolPrice(await rpc<string>("eth_call", [{ to: coin.pricePool.address, data: "0x3850c7bd" }, hex(block)]), coin.pricePool);
  } catch {
    return null;
  }
}

const DAY_MS = 86_400_000;

/** First block at or after `atMs` within [lo, hi] (binary search on block timestamps; ~26 calls). */
async function blockAtTime(rpc: Rpc, lo: number, hi: number, atMs: number) {
  const timeOf = async (block: number) => parseInt((await rpc<{ timestamp: string }>("eth_getBlockByNumber", [hex(block), false])).timestamp, 16) * 1000;
  if (await timeOf(lo) >= atMs) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await timeOf(mid) >= atMs) hi = mid; else lo = mid;
  }
  return hi;
}

/**
 * Key addresses (project, treasury, bridge, deployer) back to deployment, below the backfill window: few transfers,
 * found with topic filters in a handful of requests. Stored and recorded as events (never pushed); not in the hourly
 * totals, which only cover the backfill window.
 */
async function runKeyHistory(input: { coin: WatchCoinConfig; store: WatchCoinStore; archive: Rpc; nowMs: number; log: EventLog; result: WatchCoinCycleResult }) {
  const { coin, store, archive, nowMs, log, result } = input;
  const history = store.readHistory(coin.symbol);
  if (!history) return;
  const until = history.floorBlock - 1;
  const done = store.readSnapshot<{ until: number }>(coin.symbol, "key_history")?.value;
  if (done && done.until >= until) return;
  if (until < coin.chain.deployBlock) {
    store.writeSnapshot(coin.symbol, "key_history", { until, transfers: 0 }, nowMs);
    return;
  }
  const pad = (address: string) => `0x${address.replace(/^0x/, "").padStart(64, "0")}`;
  const keys = coin.addresses.filter(a => a.role === "project" || a.role === "treasury" || a.role === "vesting").map(a => a.address.toLowerCase());
  const budget = { left: 400 };
  const seen = new Map<string, RawLog>();
  for (const address of keys) {
    for (const topics of [[TRANSFER_TOPIC, pad(address)], [TRANSFER_TOPIC, null, pad(address)]]) {
      for (const raw of await getLogs(archive, coin, coin.chain.deployBlock, until, { topics, budget })) seen.set(`${raw.transactionHash}:${raw.logIndex}`, raw);
    }
  }
  const transfers = toTransfers([...seen.values()], coin);
  const prices = new Map<number, number | null>();
  for (const t of transfers) if (!prices.has(t.block)) prices.set(t.block, await poolPriceAt(archive, coin, t.block));
  const ctx = batchContext(coin, store, archive, nowMs, log);
  const resolve = makeResolver(coin, store.allProbes());
  const label = labeler(coin, resolve, ctx.holders);
  const stored: StoredTransfer[] = transfers.map(t => {
    const price = prices.get(t.block) ?? null;
    return { ...t, kind: classifyTransfer(t, resolve), usd: price === null ? null : t.amount * price, viaExchange: null };
  });
  // Dust (0–10 tokens to look-alike addresses: address poisoning) is dropped; before the pool existed there is no
  // price, so large amounts are kept by size.
  const kept = stored.filter(t => (t.usd ?? 0) >= coin.thresholds.storeUsd || (t.usd === null && t.amount >= coin.thresholds.bridgeInTokens));
  store.insertTransfers(coin.symbol, kept);
  for (const t of kept) recordTransferEvent(log, t, ctx.holders, label);
  store.writeSnapshot(coin.symbol, "key_history", { until, transfers: kept.length }, nowMs);
  result.keyHistory = kept.length;
}

/**
 * Archive backfill from where live collection began down to the token's deployment, newest first so the recent
 * weeks fill in first. Events found here are recorded for the page; they are far older than an hour, so none push.
 */
async function runHistory(input: { coin: WatchCoinConfig; store: WatchCoinStore; archive: Rpc; nowMs: number; result: WatchCoinCycleResult; log: EventLog; budgetMs: number }) {
  const { coin, store, archive, nowMs, result, log, budgetMs } = input;
  let history = store.readHistory(coin.symbol);
  const days = coin.historyDays;
  if (!history) {
    const cursor = store.readCursor(coin.symbol);
    if (!cursor) return;
    const floorBlock = await blockAtTime(archive, coin.chain.deployBlock, cursor.block, nowMs - days * DAY_MS);
    store.startHistory(coin.symbol, { floorBlock, untilBlock: cursor.block, nowMs, days });
    history = store.readHistory(coin.symbol)!;
  } else if (days > (history.days ?? Infinity)) {
    const floorBlock = await blockAtTime(archive, coin.chain.deployBlock, history.untilBlock, nowMs - days * DAY_MS);
    if (floorBlock < history.floorBlock) store.extendHistory(coin.symbol, { floorBlock, days, nowMs });
    history = store.readHistory(coin.symbol)!;
  }
  if (history.doneAt !== null) return;
  const startedAt = Date.now();
  const ctx = batchContext(coin, store, archive, nowMs, log);
  const summary = { fromBlock: history.nextBlock, toBlock: history.nextBlock, transfers: 0, done: false };
  result.history = summary;
  let next = history.nextBlock;
  for (let chunk = 0; chunk < WATCH_RULES.historyMaxChunks && next >= history.floorBlock; chunk++) {
    if (Date.now() - startedAt > budgetMs) break;
    const from = Math.max(history.floorBlock, next - WATCH_RULES.archiveChunkBlocks + 1);
    const transfers = toTransfers(await getLogs(archive, coin, from, next), coin);
    // One price per batch (50k blocks, a few hours): the pool's price at the batch's last block.
    const price = transfers.length ? await poolPriceAt(archive, coin, next) : null;
    const batch = await prepareBatch(ctx, transfers, () => price);
    const coveredFromMs = earliestAt(transfers);
    store.commitHistory(coin.symbol, { fromBlock: from, nowMs, large: batch.large, flows: batch.flows, coveredFromMs });
    afterBatch(ctx, transfers, batch);
    summary.fromBlock = from;
    summary.transfers += transfers.length;
    next = from - 1;
  }
  summary.done = next < history.floorBlock;
}

const PROJECT_KINDS: ReadonlySet<TransferKind> = new Set(["unlock", "project_deposit", "project_out"]);
const DEPOSIT_KINDS: ReadonlySet<TransferKind> = new Set(["deposit", "deposit_via"]);
function recordTransferEvent(log: EventLog, t: StoredTransfer, holders: readonly string[], label: (address: string) => string) {
  const { coin } = log;
  const usdValue = t.usd ?? 0;
  let kind: string | null = null;
  if (PROJECT_KINDS.has(t.kind) && usdValue >= coin.thresholds.largeUsd) kind = t.kind;
  else if (DEPOSIT_KINDS.has(t.kind) && holders.includes(t.from) && usdValue >= coin.thresholds.holderDepositUsd) kind = "holder_deposit";
  else if (DEPOSIT_KINDS.has(t.kind) && usdValue >= coin.thresholds.bigDepositUsd) kind = "big_deposit";
  if (!kind) return;
  const toLabel = t.kind === "deposit_via" ? `${label(t.to)}（归集到 ${t.viaExchange}）` : label(t.to);
  record(log, {
    atMs: t.atMs, kind, key: `${t.txHash}:${t.logIndex}`,
    detail: { from: t.from, to: t.to, fromLabel: label(t.from), toLabel, amount: t.amount, usd: t.usd, tx: t.txHash },
  });
}

async function balanceOf(rpc: Rpc, coin: WatchCoinConfig, address: string) {
  const data = `0x70a08231${address.replace(/^0x/, "").padStart(64, "0")}`;
  const raw = BigInt(await rpc<string>("eth_call", [{ to: coin.contract, data }, "latest"]));
  return Number(raw / BigInt(10) ** BigInt(Math.max(0, coin.decimals - 6))) / 1e6;
}

/** Known wallets (vesting, project, treasury) plus the latest top holders. */
export function trackedAddresses(coin: WatchCoinConfig, holders: HoldersSnapshot | null) {
  const set = new Set(coin.addresses.filter(a => ["vesting", "project", "treasury"].includes(a.role)).map(a => a.address.toLowerCase()));
  for (const holder of holders?.holders ?? []) set.add(holder.address.toLowerCase());
  return [...set];
}

async function runBalances(input: { coin: WatchCoinConfig; store: WatchCoinStore; rpc: Rpc; nowMs: number; result: WatchCoinCycleResult; log: EventLog; price: number | null }) {
  const { coin, store, rpc, nowMs, result, log, price } = input;
  const holders = store.readSnapshot<HoldersSnapshot>(coin.symbol, "holders")?.value ?? null;
  let vesting: number | null = null;
  for (const address of trackedAddresses(coin, holders)) {
    const balance = await balanceOf(rpc, coin, address);
    const previous = store.recordBalance(coin.symbol, address, balance, nowMs);
    result.balances += 1;
    if (address === coin.vestingContract) {
      vesting = balance;
      // The schedule says when; this says it actually happened and how much left the contract.
      // One-token bridge tests also move this balance; only real amounts count.
      if (previous !== null && previous - balance >= coin.thresholds.bridgeInTokens) {
        const amount = previous - balance;
        record(log, { atMs: nowMs, kind: "vesting_release", key: String(nowMs), detail: { amount, balance, usd: price === null ? null : amount * price } });
      }
    }
  }
  return vesting;
}

const GOPLUS_CHAIN: Record<WatchCoinConfig["chain"]["id"], number> = { bsc: 56 };

async function refreshHolders(coin: WatchCoinConfig, fetchImpl: FetchLike): Promise<HoldersSnapshot> {
  type GoPlus = { code: number; result?: Record<string, Record<string, unknown>> };
  const body = await getJson<GoPlus>(fetchImpl, `https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN[coin.chain.id]}?contract_addresses=${coin.contract}`);
  const row = body.result?.[coin.contract] ?? Object.values(body.result ?? {})[0];
  if (!row) throw new Error(`goplus code ${body.code}`);
  const holders = (Array.isArray(row.holders) ? row.holders : []) as Record<string, unknown>[];
  const dex = (Array.isArray(row.dex) ? row.dex : []) as Record<string, unknown>[];
  const flag = (key: string, label: string, okWhen: "0" | "1") => ({ label, ok: String(row[key]) === okWhen });
  return {
    holderCount: n(row.holder_count),
    holders: holders.map(h => ({
      address: String(h.address).toLowerCase(), balance: Number(h.balance), pct: 100 * Number(h.percent), isContract: Number(h.is_contract) === 1,
    })).filter(h => Number.isFinite(h.balance)),
    flags: [
      flag("is_open_source", "合约开源", "1"),
      flag("is_mintable", "不可增发", "0"),
      flag("is_proxy", "不可升级（非代理）", "0"),
      flag("hidden_owner", "无隐藏所有者", "0"),
      flag("transfer_pausable", "不能暂停转账", "0"),
      flag("is_blacklisted", "无黑名单", "0"),
      { label: "无买卖税", ok: Number(row.buy_tax ?? 0) === 0 && Number(row.sell_tax ?? 0) === 0 },
    ],
    dexLiquidityUsd: dex.length ? dex.reduce((sum, d) => sum + (Number(d.liquidity) || 0), 0) : null,
  };
}

async function refreshTvl(coin: WatchCoinConfig, fetchImpl: FetchLike): Promise<TvlSnapshot | null> {
  if (!coin.defillama) return null;
  const body = await getJson<{ tvl?: { date: number; totalLiquidityUSD: number }[] }>(fetchImpl, `https://api.llama.fi/protocol/${coin.defillama}`);
  const series = (body.tvl ?? []).slice(-120).map(p => [p.date * 1000, p.totalLiquidityUSD] as [number, number]);
  if (!series.length) throw new Error("defillama: empty tvl");
  return { tvl: series.at(-1)![1], series };
}

function due(row: { okAt: number | null; triedAt: number; error: string | null } | null, refreshMs: number, nowMs: number) {
  if (!row) return true;
  if (row.error) return nowMs - row.triedAt >= 10 * 60_000;
  return row.okAt === null || nowMs - row.okAt >= refreshMs;
}

// --- Ethereum lockups: what is claimable, what was claimed, and whether anyone changed the parameters.
export type LockupState = {
  key: string; label: string; tranche: string | null; address: string;
  /** "safe": a plain multisig; only `balance` is read and the lockup fields stay 0. Older snapshots lack it (lockup). */
  kind?: "lockup" | "safe";
  locked: number; withdrawn: number; available: number; balance: number; startTime: number;
};
const LOCKUP_CALLS = { locked: "0x6ab28bc8", withdrawn: "0x830de4b1", available: "0x7bb476f5", startTime: "0x78e97925" } as const;
const units = (value: string, decimals: number) => Number(BigInt(value) / BigInt(10) ** BigInt(Math.max(0, decimals - 6))) / 1e6;

async function refreshLockups(coin: WatchCoinConfig, rpc: Rpc): Promise<LockupState[]> {
  const eth = coin.ethereum!;
  const call = (to: string, data: string) => rpc<string>("eth_call", [{ to, data }, "latest"]);
  const balanceCall = (address: string) => call(eth.token, `0x70a08231${address.replace(/^0x/, "").padStart(64, "0")}`);
  return allSettledOrThrow(eth.lockups.map(async lockup => {
    if (lockup.kind === "safe") {
      const balance = units(await balanceCall(lockup.address), coin.decimals);
      return { ...lockup, kind: "safe" as const, locked: 0, withdrawn: 0, available: 0, balance, startTime: 0 };
    }
    const [locked, withdrawn, available, startTime, balance] = await allSettledOrThrow([
      call(lockup.address, LOCKUP_CALLS.locked), call(lockup.address, LOCKUP_CALLS.withdrawn),
      call(lockup.address, LOCKUP_CALLS.available), call(lockup.address, LOCKUP_CALLS.startTime),
      call(eth.token, `0x70a08231${lockup.address.replace(/^0x/, "").padStart(64, "0")}`),
    ]);
    return {
      ...lockup,
      locked: units(locked, coin.decimals), withdrawn: units(withdrawn, coin.decimals), available: units(available, coin.decimals),
      balance: units(balance, coin.decimals), startTime: Number(BigInt(startTime)) * 1000,
    };
  }));
}

function recordLockupEvents(log: EventLog, previous: LockupState[] | null, current: LockupState[], nowMs: number, price: number | null) {
  if (!previous) return;
  for (const now of current) {
    const before = previous.find(p => p.key === now.key);
    if (!before) continue;
    const amount = before.balance - now.balance;
    if (now.kind === "safe") {
      // Nothing enforces a schedule on a Safe: every outflow is a decision by the signers.
      if (amount >= log.coin.thresholds.vaultOutTokens) {
        record(log, {
          atMs: nowMs, kind: "vault_out", key: `${now.key}:${Math.round(now.balance)}`,
          detail: { label: now.label, amount, usd: price === null ? null : amount * price, balance: now.balance },
        });
      }
      continue;
    }
    if (amount >= log.coin.thresholds.bridgeInTokens) {
      // A claim raises withdrawnAmount by the same amount; anything else left through the admin's emergencyWithdraw.
      const viaClaim = now.withdrawn - before.withdrawn >= amount - 1;
      record(log, {
        atMs: nowMs, kind: "lockup_claim", key: `${now.key}:${Math.round(now.balance)}`,
        detail: { label: now.label, amount, usd: price === null ? null : amount * price, viaClaim, available: now.available, balance: now.balance },
      });
    }
    if (before.startTime !== now.startTime || Math.abs(before.locked - now.locked) >= 1) {
      record(log, {
        atMs: nowMs, kind: "lockup_changed", key: `${now.key}:${now.startTime}:${Math.round(now.locked)}`,
        detail: { label: now.label, startBefore: before.startTime, startAfter: now.startTime, lockedBefore: before.locked, lockedAfter: now.locked },
      });
    }
  }
}

// --- Exchange reserves: the tokens sitting in exchange hot wallets, and how fast that grows.
async function runReserves(input: { coin: WatchCoinConfig; store: WatchCoinStore; rpc: Rpc; nowMs: number; log: EventLog; price: number | null; result: WatchCoinCycleResult }) {
  const { coin, store, rpc, nowMs, log, price, result } = input;
  const probes = store.allProbes();
  const resolve = makeResolver(coin, probes);
  const wallets = [...new Set([
    ...coin.addresses.filter(a => a.role === "exchange").map(a => a.address.toLowerCase()),
    ...probes.filter(p => autoEntity(p)?.role === "exchange").map(p => p.address),
  ])].slice(0, WATCH_RULES.maxReserveWallets);
  const balances: Record<string, number> = {};
  for (let i = 0; i < wallets.length; i += 8) {
    const batch = wallets.slice(i, i + 8);
    const values = await allSettledOrThrow(batch.map(address => balanceOf(rpc, coin, address)));
    batch.forEach((address, index) => { balances[address] = values[index]; });
  }
  const atMs = Math.floor(nowMs / 60_000) * 60_000;
  store.writeReserves(coin.symbol, atMs, balances);
  result.reserves = wallets.length;
  // Compare the same wallets a day apart: a newly detected hot wallet must not look like an inflow.
  const before = store.reservesAt(coin.symbol, nowMs - 24 * 3_600_000);
  if (!before || nowMs - before.atMs > 26 * 3_600_000) return;
  let then = 0, now = 0;
  const byExchange = new Map<string, number>();
  for (const [address, value] of Object.entries(balances)) {
    if (!(address in before.balances)) continue;
    then += before.balances[address];
    now += value;
    const label = resolve(address)?.label ?? address;
    byExchange.set(label, (byExchange.get(label) ?? 0) + value - before.balances[address]);
  }
  const delta = now - then;
  const pct = then > 0 ? (100 * delta) / then : 0;
  if (delta < coin.thresholds.reserveJumpTokens || pct < coin.thresholds.reserveJumpPct) return;
  const top = [...byExchange.entries()].filter(([, d]) => d > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, d]) => ({ label, amount: d }));
  record(log, {
    atMs: nowMs, kind: "reserve_jump", key: String(Math.floor(nowMs / (6 * 3_600_000))),
    detail: { amount: delta, pct, total: now, usd: price === null ? null : delta * price, top },
  });
}

// --- Derivatives and the Korean premium, read against a short position.
function recordShortRisk(log: EventLog, nowMs: number, market: MarketSnapshot | null, bithumb: BithumbSnapshot | null) {
  const { coin, store } = log;
  const rules = coin.shortRisk;
  const points = store.listPoints(coin.symbol, nowMs - rules.oiWindowMs - 30 * 60_000);
  const at = (ms: number) => [...points].reverse().find(p => p.atMs <= ms) ?? null;
  const hourAgo = at(nowMs - 3_600_000);
  const bucket = (hours: number) => String(Math.floor(nowMs / (hours * 3_600_000)));
  if (market?.funding != null && market.funding <= rules.fundingRate && (hourAgo?.funding == null || hourAgo.funding > rules.fundingRate)) {
    record(log, { atMs: nowMs, kind: "funding_negative", key: bucket(8), detail: { funding: market.funding, nextFundingAt: market.nextFundingAt } });
  }
  const base = at(nowMs - rules.oiWindowMs);
  if (market?.oiUsd && market.price && base?.oiUsd && base.price) {
    // Contracts, not dollars: dollar OI rises with the price alone.
    const oiChange = 100 * ((market.oiUsd / market.price) / (base.oiUsd / base.price) - 1);
    const priceChange = 100 * (market.price / base.price - 1);
    if (oiChange >= rules.oiRisePct && priceChange >= rules.priceFlatPct) {
      record(log, { atMs: nowMs, kind: "oi_squeeze", key: bucket(4), detail: { oiChange, priceChange, oiUsd: market.oiUsd, hours: rules.oiWindowMs / 3_600_000 } });
    }
  }
  const premium = bithumb?.premiumPct ?? null;
  if (premium !== null) {
    const earlier = hourAgo?.premiumPct ?? null;
    const crossed = premium >= rules.premiumPct && (earlier === null || earlier < rules.premiumPct);
    const jumped = earlier !== null && premium - earlier >= rules.premiumJumpPts;
    if (crossed || jumped) record(log, { atMs: nowMs, kind: "premium_spike", key: bucket(4), detail: { premium, earlier } });
  }
}

// --- Listings that would move the price: checked every 15 minutes, pushed once when one appears.
export type ListingsSnapshot = { upbit: string[]; binanceSpot: string | null };
async function refreshListings(coin: WatchCoinConfig, fetchImpl: FetchLike): Promise<ListingsSnapshot> {
  const out: ListingsSnapshot = { upbit: [], binanceSpot: null };
  if (coin.listings.upbit) {
    const markets = await getJson<{ market?: string }[]>(fetchImpl, "https://api.upbit.com/v1/market/all");
    out.upbit = markets.map(m => String(m.market ?? "")).filter(m => m.split("-")[1] === coin.listings.upbit);
  }
  if (coin.listings.binanceSpot) {
    const response = await fetchImpl(`https://api.binance.com/api/v3/exchangeInfo?symbol=${coin.listings.binanceSpot}`, {
      headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(WATCH_RULES.fetchTimeoutMs),
    });
    const body = await response.json().catch(() => null) as { code?: number; symbols?: { status?: string }[] } | null;
    if (response.ok) out.binanceSpot = body?.symbols?.[0]?.status ?? "LISTED";
    else if (body?.code !== -1121) throw new Error(`api.binance.com HTTP ${response.status}`);  // -1121: no such symbol
  }
  return out;
}

function recordListingEvents(log: EventLog, previous: ListingsSnapshot | null, current: ListingsSnapshot, nowMs: number) {
  // The first check only sets the baseline: a market that already existed is not news.
  if (!previous) return;
  for (const market of current.upbit) {
    if (!previous.upbit.includes(market)) record(log, { atMs: nowMs, kind: "listing", key: `upbit:${market}`, detail: { venue: "Upbit", market } });
  }
  if (current.binanceSpot && !previous.binanceSpot) {
    record(log, { atMs: nowMs, kind: "listing", key: `binance-spot:${log.coin.listings.binanceSpot}`, detail: { venue: "Binance 现货", market: log.coin.listings.binanceSpot, status: current.binanceSpot } });
  }
}

export function pushEnabled(env: EnvLike) {
  return !["0", "false", "off", "no"].includes(env.WATCH_COIN_PUSH?.trim().toLowerCase() ?? "");
}

function defaultPushSink(env: EnvLike) {
  return (events: PushEvent[]) => {
    const signals = openMarketSignalsStore(marketSignalsDbPath(env));
    try { for (const event of events) signals.queueWatchCoinPush(event); } finally { signals.close(); }
  };
}

/** One reminder per scheduled unlock, once it is within the reminder window. */
function recordUnlockReminder(log: EventLog, nowMs: number, price: number | null) {
  const { coin, store } = log;
  const next = summarizeUnlocks(coin, nowMs).next;
  if (!next || next.atMs - nowMs > coin.thresholds.unlockReminderMs) return;
  const balance = (address: string) => store.balanceChange(coin.symbol, address.toLowerCase(), nowMs).balance ?? 0;
  const held = coin.addresses.filter(a => ["vesting", "project", "treasury"].includes(a.role)).reduce((sum, a) => sum + balance(a.address), 0);
  const float = coin.totalSupply - held;
  record(log, {
    atMs: nowMs, kind: "unlock_reminder", key: String(next.atMs),
    detail: { unlockAt: next.atMs, amount: next.amount, usd: price === null ? null : price * next.amount, pctOfFloat: float > 0 ? (100 * next.amount) / float : 0 },
  });
}

export async function runWatchCoinCycle(input: {
  env?: EnvLike; nowMs?: number; store?: WatchCoinStore; fetchImpl?: FetchLike;
  /** Which coin (default: WATCH_COIN / the first watched coin). */
  coin?: string;
  /** Archive backfill time for this coin this cycle; shared out when several coins are watched. */
  historyBudgetMs?: number;
  /** Where pushes go; the worker uses the signals outbox that Web Push already reads. */
  pushSink?: (events: PushEvent[]) => void;
} = {}): Promise<WatchCoinCycleResult> {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const coin = getWatchCoin(env, input.coin);
  const fetchImpl = input.fetchImpl ?? fetch;
  const store = input.store ?? openWatchCoinStore(watchCoinDbPath(env));
  const archiveEndpoints = archiveRpc(env);
  // Usage meter (rpc-local-meter.ts): counts each RPC attempt, passes calls and results through unchanged.
  const bscFetch = meterRpcFetch(fetchImpl, { consumer: "watch-coin", chain: "bsc" });
  const poolEnabled = isRpcPoolEnabled(env);
  const leaseClient = poolEnabled ? new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl }) : null;
  let chain: Chain;
  if (poolEnabled && leaseClient) {
    const livePool = new RpcPoolClient({
      clientId: "watch-coin", chain: "bsc", priority: "P0", requireArchive: false,
      env, fetchImpl: bscFetch, leaseClient, timeoutMs: WATCH_RULES.fetchTimeoutMs, userAgent: USER_AGENT,
    });
    const archivePool = new RpcPoolClient({
      clientId: "watch-coin", chain: "bsc", priority: "P2", requireArchive: true,
      env, fetchImpl: bscFetch, leaseClient, timeoutMs: WATCH_RULES.fetchTimeoutMs, userAgent: USER_AGENT,
    });
    chain = {
      live: <T>(method: string, params: unknown[]) => livePool.rpc<T>(method, params),
      archive: archivePool.providers.length ? <T>(method: string, params: unknown[]) => archivePool.rpc<T>(method, params) : null,
    };
  } else {
    chain = {
      live: rpcClient([...archiveEndpoints, ...coin.chain.rpc], bscFetch, env),
      archive: archiveEndpoints.length ? rpcClient(archiveEndpoints, bscFetch, env) : null,
    };
  }
  const rpc = chain.live;
  const key = coin.symbol;
  const result: WatchCoinCycleResult = { coin: key, market: false, bithumb: false, chain: null, balances: 0, holders: false, tvl: false, events: 0, pushed: 0, history: null, lockups: 0, reserves: 0, listings: false, keyHistory: null, errors: [] };
  const log: EventLog = { store, coin, result, recorded: [] };
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); } catch (error) {
      const message = redactRpcError(error, rpcSecrets(env)).slice(0, 200);
      result.errors.push(`${name}: ${message}`);
      store.markSnapshotError(key, name, message, nowMs);
      return null;
    }
  };
  try {
    const market = await step("market", async () => {
      const value = await refreshMarket(coin, fetchImpl);
      store.writeSnapshot(key, "market", value, nowMs);
      result.market = true;
      return value;
    });
    const binancePrice = market?.price ?? null;
    const bithumb = await step("bithumb", async () => {
      const value = await refreshBithumb(coin, fetchImpl, binancePrice);
      if (value) { store.writeSnapshot(key, "bithumb", value, nowMs); result.bithumb = true; }
      return value;
    });
    // USD values of transfers: Binance now, else Bithumb now, else the last stored price (never older than a day).
    const lastMarket = store.readSnapshot<MarketSnapshot>(key, "market");
    const price = binancePrice ?? bithumb?.usdPrice
      ?? (lastMarket?.okAt && nowMs - lastMarket.okAt < 86_400_000 ? lastMarket.value?.price ?? null : null);
    if (due(store.readSnapshot(key, "holders"), WATCH_RULES.holdersRefreshMs, nowMs)) {
      await step("holders", async () => { store.writeSnapshot(key, "holders", await refreshHolders(coin, fetchImpl), nowMs); result.holders = true; });
    }
    if (due(store.readSnapshot(key, "tvl"), WATCH_RULES.tvlRefreshMs, nowMs)) {
      await step("tvl", async () => {
        const value = await refreshTvl(coin, fetchImpl);
        if (value) { store.writeSnapshot(key, "tvl", value, nowMs); result.tvl = true; }
      });
    }
    await step("chain", async () => {
      await runChain({ coin, store, chain, nowMs, price, result, log });
      store.writeSnapshot(key, "chain", { at: nowMs, archive: Boolean(chain.archive), ...result.chain }, nowMs);
    });
    if (chain.archive) {
      const archive = chain.archive;
      await step("history", () => runHistory({ coin, store, archive, nowMs, result, log, budgetMs: input.historyBudgetMs ?? WATCH_RULES.historyBudgetMs }));
      await step("key_history", () => runKeyHistory({ coin, store, archive, nowMs, log, result }));
    }
    const vesting = await step("balances", async () => {
      const value = await runBalances({ coin, store, rpc, nowMs, result, log, price });
      store.writeSnapshot(key, "balances", { at: nowMs, count: result.balances }, nowMs);
      return value;
    });
    if (coin.ethereum) {
      const ethFetch = meterRpcFetch(fetchImpl, { consumer: "watch-coin", chain: "ethereum" });
      const eth: Rpc = poolEnabled && leaseClient
        ? (() => {
            const ethPool = new RpcPoolClient({
              clientId: "watch-coin", chain: "ethereum", priority: "P0", requireArchive: false,
              env, fetchImpl: ethFetch, leaseClient, timeoutMs: WATCH_RULES.fetchTimeoutMs, userAgent: USER_AGENT,
            });
            return <T>(method: string, params: unknown[]) => ethPool.rpc<T>(method, params);
          })()
        : rpcClient(ethereumRpc(coin, env), ethFetch, env);
      await step("lockups", async () => {
        const previous = store.readSnapshot<LockupState[]>(key, "lockups")?.value ?? null;
        const current = await refreshLockups(coin, eth);
        recordLockupEvents(log, previous, current, nowMs, price);
        store.writeSnapshot(key, "lockups", current, nowMs);
        result.lockups = current.length;
      });
    }
    await step("reserves", () => runReserves({ coin, store, rpc, nowMs, log, price, result }));
    if (due(store.readSnapshot(key, "listings"), WATCH_RULES.listingsRefreshMs, nowMs)) {
      await step("listings", async () => {
        const previous = store.readSnapshot<ListingsSnapshot>(key, "listings")?.value ?? null;
        const current = await refreshListings(coin, fetchImpl);
        recordListingEvents(log, previous, current, nowMs);
        store.writeSnapshot(key, "listings", current, nowMs);
        result.listings = true;
      });
    }
    store.writePoint(key, {
      atMs: Math.floor(nowMs / 60_000) * 60_000,
      price: market?.price ?? null,
      oiUsd: market?.oiUsd ?? null,
      funding: market?.funding ?? null,
      globalLongShort: market?.globalLongShort ?? null,
      topLongShort: market?.topLongShort ?? null,
      takerBuySell: market?.takerBuySell ?? null,
      premiumPct: bithumb?.premiumPct ?? null,
      vestingBalance: vesting,
    });
    recordUnlockReminder(log, nowMs, price);
    recordShortRisk(log, nowMs, market, bithumb);
    if (pushEnabled(env)) {
      await step("push", async () => {
        const pushes = buildWatchPushes(coin, log.recorded, nowMs);
        if (pushes.length) (input.pushSink ?? defaultPushSink(env))(pushes);
        result.pushed = pushes.length;
      });
    }
    store.prune(key, nowMs);
    return result;
  } finally {
    if (leaseClient) {
      await leaseClient.releaseAll().catch(() => undefined);
      leaseClient.close();
    }
    if (!input.store) store.close();
  }
}

/** Every watched coin in turn; the archive backfill time is split so a cycle stays within the 5-minute loop. */
export async function runWatchCoinCycles(input: { env?: EnvLike; fetchImpl?: FetchLike; pushSink?: (events: PushEvent[]) => void } = {}) {
  const env = input.env ?? process.env;
  const coins = getWatchCoins(env);
  const historyBudgetMs = Math.max(20_000, Math.floor(WATCH_RULES.historyBudgetMs / coins.length));
  const results: (WatchCoinCycleResult & { durationMs: number })[] = [];
  for (const coin of coins) {
    const startedAt = Date.now();
    const result = await runWatchCoinCycle({ ...input, env, coin: coin.symbol, historyBudgetMs });
    results.push({ ...result, durationMs: Date.now() - startedAt });
  }
  return results;
}
