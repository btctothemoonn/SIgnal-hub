// One tick of the independent on-chain scanner (compute node). The long-running loop is scripts/onchain-scan-worker.mjs;
// tests and replays call this directly. Per tick: refresh prices (CoinGecko, not metered), scan every chain whose
// interval is due, record events from the stored logs, poll sub-wallet balances when due, then push one signed snapshot.
// The RPC meter reads the clock per request and the push is signed when it is sent, so long runs bill the right UTC
// day and never send an expired signature.
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createLabelLookup } from "./altcoin-probe-labels.ts";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { EnvLike } from "./important-push-types.ts";
import {
  CHAIN_SPECS, chainIntervalMs, contractsOn, knownSecrets, pushConfig, redactUrl, safeMessage as redact, SCAN_CHAINS, SCAN_COINS, SCAN_RULES, scanBudget, scanRpc,
  subwalletIntervalMs,
} from "./onchain-scan-config.ts";
import { batches, checkSafes, contractClusters, detectContract, refreshSafeBalances, type BatchRow, type ClusterView, type SafeCheckRun } from "./onchain-scan-detect.ts";
import { RpcMeter, ScanBudgetError } from "./onchain-scan-meter.ts";
import { batchTokenBalances } from "./onchain-scan-multicall.ts";
import { focusFromDetection, profileSummaries, updateProfiles } from "./onchain-scan-profile.ts";
import { scanChain, type ScanResult } from "./onchain-scan-reader.ts";
import { RpcError, ScanRpc, type FetchLike, type RpcReader } from "./onchain-scan-rpc.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import { RpcPoolClient, RpcPoolError } from "./rpc-pool-client.ts";
import { isRpcPoolEnabled, type RpcPriority } from "./rpc-pool-config.ts";
import type { ScanStore } from "./onchain-scan-store.ts";
import { pollSubwallets, registerSubwallets, subwalletStats } from "./onchain-scan-subwallets.ts";
import { signPush, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./onchain-scan-ingest.ts";
import { validRpcTotals, fitPayload, listFact, ONCHAIN_PUSH_VERSION, type OnchainChainStatus, type OnchainEvent, type OnchainProfile, type OnchainPushPayload } from "./onchain-scan-types.ts";

const PRICE_TTL_MS = 10 * 60_000;
const BALANCE_TTL_MS = 6 * 3600_000;
const SAFE_BALANCE_TTL_MS = 3600_000;
const PROFILES_PER_CONTRACT = 25;

/** Error text safe for logs, the local DB and the push (URLs cut to the host, keys and secrets masked). */
export function safeMessage(error: unknown, env?: EnvLike) {
  return redact(error, env ? knownSecrets(env) : undefined);
}

export async function refreshPrices(store: ScanStore, fetchImpl: FetchLike, nowMs: number) {
  const stale = SCAN_COINS.filter((c) => { const p = store.lastPrice(c.symbol); return !p || nowMs - p.atMs >= PRICE_TTL_MS; });
  if (!stale.length) return { refreshed: 0, error: null as string | null };
  try {
    const ids = SCAN_COINS.map((c) => c.coingeckoId).join(",");
    const res = await fetchImpl(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
    const json = await res.json() as Record<string, { usd?: number; usd_24h_change?: number }>;
    let refreshed = 0;
    for (const c of SCAN_COINS) {
      const row = json[c.coingeckoId];
      if (row?.usd && row.usd > 0) { store.savePrice(c.symbol, nowMs, row.usd, row.usd_24h_change ?? null); refreshed++; }
    }
    return { refreshed, error: null };
  } catch (error) { return { refreshed: 0, error: redact(error) }; }
}

class PooledScanRpc implements RpcReader {
  readonly chain: ProbeChain;
  private pool: RpcPoolClient;
  private meter: RpcMeter;
  constructor(chain: ProbeChain, pool: RpcPoolClient, meter: RpcMeter) {
    this.chain = chain;
    this.pool = pool;
    this.meter = meter;
  }
  async latest() {
    const valid = (r: unknown) => typeof r === "string" && Number.isSafeInteger(Number(r)) && Number(r) > 0;
    return Number(await this.rpc<string>("eth_blockNumber", [], valid));
  }
  async rpc<T>(method: string, params: unknown[], valid?: (result: unknown) => boolean): Promise<T> {
    this.meter.reserve(this.chain, [method]);
    try {
      const result = await this.pool.rpc<T>(method, params, valid);
      this.meter.success(this.chain);
      return result;
    } catch (error) {
      if (error instanceof RpcPoolError) {
        if (error.kind === "range" || error.kind === "history" || error.kind === "revert") {
          this.meter.success();
          throw new RpcError(error.kind, error.message, error.code);
        }
        // P1-3: Lease broker budget/watermark/degraded refusal is NOT an upstream HTTP 429 failure;
        // throw ScanBudgetError so P2 throttling never increments failureStreak or trips the global breaker to starve P1!
        if (error.kind === "budget" || error.kind === "degraded") {
          throw new ScanBudgetError("cap", error.message);
        }
        // A lease that kept lapsing before the send is node-side trouble for the scanner (retried next tick).
        const kind = error.kind === "lease" ? "rpc" : error.kind;
        const category = error.code === 429 || kind === "rate_limit" ? "HTTP 429" : kind;
        this.meter.failure(this.chain, [method], category, kind);
        throw new RpcError(kind, error.message, error.code);
      }
      this.meter.failure(this.chain, [method], "network error", "network");
      throw error;
    }
  }
}

export function readerFor(
  chain: ProbeChain,
  env: EnvLike,
  fetchImpl: FetchLike,
  meter: RpcMeter,
  opts: { priority?: RpcPriority; leaseClient?: RpcLeaseClient } = {},
): { rpc: ReturnType<typeof scanRpc>; reader: RpcReader } {
  const rpc = scanRpc(chain, env);
  if (isRpcPoolEnabled(env)) {
    let callAttempts = 0;
    const pool = new RpcPoolClient({
      clientId: "onchain-scan",
      chain,
      priority: opts.priority ?? "P1",
      requireArchive: false,
      env,
      fetchImpl,
      leaseClient: opts.leaseClient,
      // Account extra segmented HTTP attempts (e.g. dRPC 100-block getLogs chunks 2..N) against local ScanMeter too.
      onHttpAttempt: (_provider, m) => {
        callAttempts += 1;
        if (callAttempts > 1) {
          try {
            meter.reserve(chain, [m]);
          } catch (err) {
            throw new RpcPoolError("budget", err instanceof Error ? err.message : "scan budget reached");
          }
        }
      },
    });
    const baseReader = new PooledScanRpc(chain, pool, meter);
    return {
      rpc,
      reader: {
        chain,
        latest: () => { callAttempts = 0; return baseReader.latest(); },
        rpc: <T>(method: string, params: unknown[], valid?: (result: unknown) => boolean) => {
          callAttempts = 0;
          return baseReader.rpc<T>(method, params, valid);
        },
      },
    };
  }
  const attempts = Number(env.ONCHAIN_SCAN_RPC_ATTEMPTS ?? 1) || 1;
  const backoff = Number(env.ONCHAIN_SCAN_RPC_BACKOFF_MS);
  return { rpc, reader: new ScanRpc(chain, rpc.url, fetchImpl, meter, { env, attempts, ...(Number.isFinite(backoff) && backoff >= 0 && env.ONCHAIN_SCAN_RPC_BACKOFF_MS?.trim() ? { backoffMs: backoff } : {}) }) };
}

export type ChainTick = {
  chain: ProbeChain; scanned: boolean; result?: ScanResult; withdrawals: number; batchesOpened: number; batches: number; clusters: number;
  safes?: SafeCheckRun; waitingForPrice?: string[]; error?: string;
};

/** Scan one chain, then record events for its contracts. Exported for the replay script. */
export async function scanAndDetect(input: {
  chain: ProbeChain; env: EnvLike; fetchImpl: FetchLike; store: ScanStore; meter: RpcMeter; labelDb: DatabaseSync; nowMs: number;
  clock?: () => number;
  stopAt?: number; maxSpans?: number; backfillBlocks?: number; prices?: Record<string, number>;
  priority?: RpcPriority; leaseClient?: RpcLeaseClient;
}): Promise<ChainTick> {
  const { chain, store, nowMs } = input;
  const { reader } = readerFor(chain, input.env, input.fetchImpl, input.meter, { priority: input.priority ?? "P1", leaseClient: input.leaseClient });
  const contracts = contractsOn(chain);
  const priceOf = (symbol: string) => input.prices?.[symbol] ?? store.lastPrice(symbol)?.usd ?? null;
  const exactMinTokens = new Map<string, number>();
  for (const c of contracts) { const p = priceOf(c.symbol); if (p) exactMinTokens.set(c.address, SCAN_RULES.minTransferUsd / p); }
  const backfillHours = Number(input.env.ONCHAIN_SCAN_BACKFILL_HOURS ?? SCAN_RULES.backfillHours) || SCAN_RULES.backfillHours;
  const result = await scanChain({
    chain, store, reader, contracts, nowMs, exactMinTokens, headersLeft: () => input.meter.headersLeft(), onHeaderCap: () => input.meter.noteHeaderCap(chain),
    catchupBlocks: Math.ceil(2 * chainIntervalMs(chain, input.env) / CHAIN_SPECS[chain].typicalBlockMs),
    backfillBlocks: input.backfillBlocks ?? Math.ceil((backfillHours * 3600_000) / CHAIN_SPECS[chain].typicalBlockMs),
    stopAt: input.stopAt, maxSpans: input.maxSpans,
  });
  if (!store.meta(`coverageStart:${chain}`) && result.fromBlock !== null) {
    const first = store.db.prepare("SELECT MIN(at_ms) AS t FROM transfer_log WHERE chain=?").get(chain) as { t: number | null };
    store.setMeta(`coverageStart:${chain}`, JSON.stringify({ block: result.fromBlock, atMs: first.t ?? store.chainNow(chain) ?? nowMs }));
  }
  const lookup = createLabelLookup(input.labelDb);
  const tick: ChainTick = { chain, scanned: true, result, withdrawals: 0, batchesOpened: 0, batches: 0, clusters: 0, waitingForPrice: [] };
  const found = new Map<string, BatchRow[]>();
  for (const c of contracts) {
    const detected = detectContract(store, { chain, contract: c.address, lookup, price: priceOf(c.symbol), nowMs: input.clock?.() ?? nowMs });
    registerSubwallets(store, detected.batches, store.chainNow(chain));
    tick.withdrawals += detected.withdrawals;
    tick.batchesOpened += detected.opened;
    if (detected.waitingForPrice) tick.waitingForPrice!.push(c.symbol);
    found.set(c.address, detected.batches);
  }
  // Code and signer sets at each withdrawal's block (queued by recordWithdrawals), then episodes and Safe balances.
  tick.safes = await checkSafes(store, { chain, reader, nowMs });
  const chainNow = store.chainNow(chain);
  for (const c of contracts) {
    let clusters: ClusterView[] = contractClusters(store, chain, c.address, chainNow, input.clock?.() ?? nowMs);
    const safes = [...new Set(clusters.flatMap((cl) => cl.safes.map((s) => s.address)))];
    const balKey = `safeBalances:${chain}:${c.address}`;
    const prev = JSON.parse(store.meta(balKey) ?? "null") as { atMs: number; safes: string[] } | null;
    if (safes.length && (!prev || nowMs - prev.atMs >= SAFE_BALANCE_TTL_MS || safes.some((a) => !prev.safes.includes(a)))) {
      try {
        await refreshSafeBalances(store, { chain, contract: c.address, decimals: c.decimals, reader, safes, nowMs });
        store.setMeta(balKey, JSON.stringify({ atMs: nowMs, safes }));
        clusters = contractClusters(store, chain, c.address, chainNow, input.clock?.() ?? nowMs);
      } catch (error) { if (!(error instanceof ScanBudgetError)) throw error; }
    }
    tick.clusters += clusters.length;
    const list = found.get(c.address)!;
    tick.batches += list.length;
    focusFromDetection({ store, chain, contract: c.address, lookup, batches: list, clusters, price: priceOf(c.symbol), nowMs });
    updateProfiles(store, chain, c.address, lookup);
  }
  return tick;
}

async function refreshFocusBalances(store: ScanStore, chain: ProbeChain, reader: RpcReader, nowMs: number) {
  for (const c of contractsOn(chain)) {
    const key = `balances:${chain}:${c.address}`;
    const cached = store.meta(key);
    if (cached && nowMs - (JSON.parse(cached) as { atMs: number }).atMs < BALANCE_TTL_MS) continue;
    const focus = store.focusList(chain, c.address).map((f) => f.address);
    if (!focus.length) continue;
    const { rows } = await batchTokenBalances(reader, focus, c.address);
    const scale = 10 ** c.decimals;
    store.setMeta(key, JSON.stringify({ atMs: nowMs, values: Object.fromEntries(rows.map((r) => [r.address, r.tokenRaw === null ? null : Number(r.tokenRaw) / scale])) }));
  }
}

const SHORT = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const amountText = (n: number | null) => n === null ? "未知" : n >= 1e8 ? `${(n / 1e8).toFixed(2)} 亿` : n >= 1e4 ? `${Number((n / 1e4).toFixed(1))} 万` : n.toFixed(n >= 100 ? 0 : 2);

export function batchEvent(store: ScanStore, b: BatchRow, symbol: string, decimals: number): OnchainEvent {
  const s = b.summary;
  const limits = s?.attribution?.limits;
  const sub = subwalletStats(store, b.id, decimals);
  const head = b.originExchange
    ? `${SHORT(b.source)} 从 ${b.originExchange} 提出 ${amountText(b.originAmount)} 枚后，分发给 ${s?.recipients ?? 0} 个地址共 ${amountText(s?.distributed ?? 0)} 枚`
    : `${SHORT(b.source)} 分发给 ${s?.recipients ?? 0} 个地址共 ${amountText(s?.distributed ?? 0)} 枚（未见交易所提币来源）`;
  return {
    ...store.discovery(b.id), id: b.id, kind: "dispersal", symbol, chain: b.chain, contract: b.contract, firstSeenMs: b.startMs, updatedMs: b.updatedMs, headline: head,
    facts: {
      status: b.status, source: b.source, exchange: b.originExchange, originTx: b.originTx, originLog: b.originLog, originAmount: b.originAmount,
      recipients: s?.recipients ?? 0, legs: s?.legs ?? 0, distributed: s?.distributed ?? 0, freshRecipients: s?.freshRecipients ?? 0,
      firstLegMs: s?.firstLegMs ?? null, lastLegMs: s?.lastLegMs ?? null,
      moreWithdrawn: s?.moreWithdrawn ?? 0, otherIn: s?.otherIn ?? 0, toExchange: s?.toExchange ?? 0, otherOut: s?.otherOut ?? 0,
      remaining: s?.remaining ?? null, usedPriorHoldings: s?.usedPriorHoldings ?? false,
      // Recipient counts and wallet* amounts are observations. Amounts without that prefix
      // are the batch-first allocation, never the wallet's entire spend.
      walletTotalOut: s ? Object.values(s.followUps).reduce((sum, f) => sum + f.amount, 0) : null,
      attributableTotalUpper: limits ? Object.values(limits).reduce((sum, n) => sum + n, 0) : null,
      walletExchangeAmount: s?.followUps.exchange_return.amount ?? null, walletSwapAmount: s?.followUps.swap.amount ?? null,
      walletSecondaryAmount: s?.followUps.secondary_transfer.amount ?? null, walletBackToSource: s?.followUps.back_to_source.amount ?? null,
      attributionUncertain: s?.attribution?.uncertain ?? true,
      exchangeRecipients: s?.followUps.exchange_return.recipients ?? 0, exchangeAmount: limits?.exchange_return ?? null,
      secondaryRecipients: s?.followUps.secondary_transfer.recipients ?? 0, secondaryAmount: limits?.secondary_transfer ?? null,
      swapRecipients: s?.followUps.swap.recipients ?? 0, swapAmount: limits?.swap ?? null, backToSource: limits?.back_to_source ?? null,
      growth: listFact((s?.growth ?? []).map((g) => String(g.recipients)), " → "), timesInterpolated: s?.timesInterpolated ?? 0,
      // Balance tracker: null until the first multicall round (never shown as zero when not collected).
      tracked: sub.tracked, checked: sub.checked, withGas: sub.checked ? sub.withGas : null, gasTopups: sub.checked ? sub.gasTopups : null,
      holding: sub.checked ? sub.holding : null, heldTokens: sub.checked ? sub.heldTokens : null, lastCheckedMs: sub.lastCheckedMs,
      trackUntilMs: sub.untilMs || null, balanceCalls: sub.balanceCalls, balanceStopped: sub.stopped,
    },
  };
}

const durationText = (ms: number) => (ms >= 48 * 3600_000 ? `${Math.round(ms / 86_400_000 * 10) / 10} 天` : `${Math.max(1, Math.round(ms / 3600_000))} 小时`);

export function clusterEvent(c: ClusterView, symbol: string): OnchainEvent {
  const exchanges = c.byExchange.map((x) => x.exchange).join("、");
  const known = c.safes.filter((s) => s.balance !== null);
  return {
    // Fixed when the episode was created (signer set + its first withdrawal); merges keep the older id.
    id: c.id,
    kind: "multisig", symbol, chain: c.chain, contract: c.contract, firstSeenMs: c.firstMs, updatedMs: c.lastMs,
    headline: `${c.safes.length} 个同签名人多签（${c.owners.length} 名签名人）${durationText(c.lastMs - c.firstMs)}内从 ${exchanges} 提出 ${amountText(c.total)} 枚${c.basis === "current" ? "（签名人仅按当前状态推断）" : ""}`,
    facts: {
      safes: c.safes.length, owners: c.owners.length, total: c.total, firstMs: c.firstMs, lastMs: c.lastMs, transfers: c.entries.length,
      signerSource: c.signerSource,
      groupRule: `同一组签名人（完全一致）在同一代币上、相邻提币间隔 ≤ ${SCAN_RULES.episodeGapMs / 3600_000} 小时即连成一段；按时间归组，不代表同一用途`,
      byExchange: listFact(c.byExchange.map((x) => `${x.exchange} ${amountText(x.amount)}（${x.transfers} 笔）`), "；"),
      safeList: listFact(c.safes.map((s) => `${s.address} ${s.threshold}/${c.owners.length} 提 ${amountText(s.withdrawn)}${s.balance === null ? " 余额未查" : ` 余 ${amountText(s.balance)}`}`), "；"),
      balance: known.length ? known.reduce((sum, s) => sum + (s.balance ?? 0), 0) : null,
      balanceKnown: `${known.length}/${c.safes.length}`,
      balanceAtMs: known.reduce<number | null>((m, s) => (s.balanceAtMs !== null && (m === null || s.balanceAtMs > m) ? s.balanceAtMs : m), null),
      txs: listFact(c.entries.map((e) => e.tx), ","),
    },
  };
}

function priceNotes(store: ScanStore, nowMs: number) {
  return SCAN_COINS.flatMap((c) => {
    const p = store.lastPrice(c.symbol);
    if (!p) return [`${c.symbol} 暂无价格：提币与拆分判定暂停，日志保留，有价格后补判`];
    if (nowMs - p.atMs > SCAN_RULES.priceStaleMs) return [`${c.symbol} 价格已 ${Math.round((nowMs - p.atMs) / 60_000)} 分钟未更新，按最后价格判定门槛`];
    return [];
  });
}

/** Current events, profiles and status for the push, all read from the local store. */
export function buildPushPayload(store: ScanStore, meter: RpcMeter, env: EnvLike, nowMs: number, generatedAtMs = nowMs): OnchainPushPayload {
  const events: OnchainEvent[] = [];
  const profiles: OnchainProfile[] = [];
  for (const chain of SCAN_CHAINS) {
    const chainNow = store.chainNow(chain);
    for (const c of contractsOn(chain)) {
      for (const b of batches(store, chain, c.address)) {
        // The cursor may have advanced past a stalled detector. Even an old active row has a hard display deadline.
        const shown = chainNow === null ? b.status === "active" : chainNow <= b.startMs + SCAN_RULES.batchLifeMs + SCAN_RULES.batchShowMs;
        if (shown) events.push(batchEvent(store, b, c.symbol, c.decimals));
      }
      for (const cl of contractClusters(store, chain, c.address, chainNow, nowMs)) events.push({ ...clusterEvent(cl, c.symbol), ...store.discovery(cl.id) });
      const balances = JSON.parse(store.meta(`balances:${chain}:${c.address}`) ?? "null") as { values: Record<string, number | null> } | null;
      profiles.push(...profileSummaries(store, { chain, contract: c.address, symbol: c.symbol, nowMs, limit: PROFILES_PER_CONTRACT, balances: balances ? new Map(Object.entries(balances.values)) : undefined }));
    }
  }
  const chains: OnchainChainStatus[] = SCAN_CHAINS.map((chain) => {
    const rpc = scanRpc(chain, env);
    const last = JSON.parse(store.meta(`lastScan:${chain}`) ?? "null") as { atMs: number; head: number | null; error: string | null } | null;
    const cursor = store.cursor(chain);
    return {
      chain, mode: rpc.mode, host: redactUrl(rpc.url), intervalMin: chainIntervalMs(chain, env) / 60_000, cursor: cursor?.block ?? null,
      head: last?.head ?? null, lagBlocks: last?.head && cursor ? Math.max(0, last.head - cursor.block) : null, lastScanMs: last?.atMs ?? null, lastError: last?.error ? safeMessage(last.error, env) : null,
    };
  });
  const usage = meter.status();
  const modes = new Set(chains.map((c) => c.mode));
  const queue = store.db.prepare(`SELECT chain, status, SUM(CASE WHEN attempts>=5 AND history_attempts=0 THEN 1 ELSE 0 END) AS retrying,
    SUM(CASE WHEN status='pending' AND history_attempts>=? THEN 1 ELSE 0 END) AS unknown, COUNT(*) AS n FROM safe_queue
    WHERE status IN ('pending','inferred') GROUP BY chain, status`).all(SCAN_RULES.historyMaxAttempts) as { chain: string; status: string; retrying: number; unknown: number; n: number }[];
  const coverage = [
    ...(modes.has("public") ? ["部分链在用公共节点（小样本模式），可能限流或缺历史"] : []),
    ...(usage.breaker ? [`RPC 熔断中：${usage.breaker.reason}`] : []),
    ...chains.filter((c) => c.lastError).map((c) => `${c.chain} 本轮扫描失败：${c.lastError}（断点保留，恢复后从断点续扫）`),
    ...chains.filter((c) => (c.lagBlocks ?? 0) > CHAIN_SPECS[c.chain].span * 2).map((c) => `${c.chain} 落后 ${c.lagBlocks} 块，追赶中（事件按链上时间判定，不会漏判）`),
    ...queue.map((q) => q.status === "pending"
      ? `${q.chain} 多签识别待查 ${q.n} 个${Number(q.retrying) ? `（其中 ${q.retrying} 个多次失败，退避重试中）` : ""}${Number(q.unknown) ? `（其中 ${q.unknown} 个节点一直缺当时状态，无法判定，每天重查）` : ""}`
      : `${q.chain} ${q.n} 个多签只能按当前签名人推断（节点缺当时状态），稍后按当时区块重查`),
    ...priceNotes(store, nowMs),
    ...SCAN_CHAINS.flatMap((chain) => { const v = JSON.parse(store.meta(`coverageStart:${chain}`) ?? "null") as { atMs: number } | null; return v ? [`${chain} 自 ${new Date(v.atMs).toISOString().slice(0, 16)}Z 起连续覆盖`] : []; }),
    "仅统计单笔 ≥ 2 万美元的交易所提币；不含 Sui 等非 EVM 链；补 Gas 只看余额变化（不读原生币转账）",
  ].map((t) => safeMessage(t, env));
  return fitPayload({
    v: ONCHAIN_PUSH_VERSION, batchId: `orca-${generatedAtMs}-${randomUUID().slice(0, 8)}`, generatedAtMs,
    events: events.sort((a, b) => b.updatedMs - a.updatedMs), profiles,
    status: {
      generatedAtMs, chains, coverage,
      usage: { day: usage.day, cu: usage.cu, capCu: usage.capCu, usd: usage.usd, monthCu: usage.monthCu, monthCapCu: usage.monthCapCu, headerCalls: usage.headerCalls, headerCap: usage.headerCap,
        breaker: usage.breaker ? { until: usage.breaker.until, reason: safeMessage(usage.breaker.reason, env) } : null,
        byChain: usage.byChain,
        // Optional diagnostics must never prevent delivery of the business snapshot.
        totals: validRpcTotals(usage.totals, generatedAtMs, usage.day) ? usage.totals : undefined,
      },
    },
  });
}

/** Content hash without the per-push fields, to skip unchanged pushes between heartbeats. */
export function payloadDigest(p: OnchainPushPayload) {
  const stable = { events: p.events, profiles: p.profiles, chains: p.status.chains.map((c) => ({ ...c, head: null, lagBlocks: null, lastScanMs: null })), coverage: p.status.coverage };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

/** Sign at the moment of sending (clock()), never with the tick's start time. */
export async function sendPush(payload: OnchainPushPayload, env: EnvLike, fetchImpl: FetchLike, clock: () => number = Date.now) {
  const { url, secret } = pushConfig(env);
  if (!url || !secret) return { sent: false, status: null as number | null, reason: !url ? "ONCHAIN_SCAN_PUSH_URL not set" : "push secret missing" };
  const body = JSON.stringify(payload);
  const ts = clock();
  const res = await fetchImpl(url, {
    method: "POST", body, signal: AbortSignal.timeout(SCAN_RULES.pushTimeoutMs),
    headers: { "content-type": "application/json", [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: signPush(secret, ts, body) },
  });
  const text = await res.text().catch(() => "");
  const message = safeMessage(text, env).slice(0, 200);
  return { sent: res.ok, status: res.status, reason: res.ok ? null : message, response: res.ok ? message : null };
}

export type TickSummary = { chains: ChainTick[]; prices: { refreshed: number; error: string | null }; subwallets: Record<string, unknown> | null; push: Record<string, unknown> | null; usage: ReturnType<RpcMeter["status"]> };

/**
 * One tick. `clock` is read per RPC request and at push time (default Date.now; tests may pass a fixed `nowMs`, which
 * then is also the clock). Detection itself uses chain time from the stored cursor.
 */
export async function runOnchainScanTick(input: { env: EnvLike; fetchImpl: FetchLike; store: ScanStore; labelDb: DatabaseSync; nowMs?: number; clock?: () => number; force?: boolean; push?: boolean }): Promise<TickSummary> {
  const { env, fetchImpl, store, labelDb } = input;
  const clock = input.clock ?? (input.nowMs !== undefined ? () => input.nowMs! : Date.now);
  const nowMs = input.nowMs ?? clock();
  const meter = new RpcMeter(store, scanBudget(env), clock);
  const leaseClient = isRpcPoolEnabled(env) ? new RpcLeaseClient({ clientId: "onchain-scan", env, fetchImpl, clock }) : undefined;
  try {
    const prices = await refreshPrices(store, fetchImpl, nowMs);
    const chains: ChainTick[] = [];
    for (const chain of SCAN_CHAINS) {
      const last = JSON.parse(store.meta(`lastScan:${chain}`) ?? "null") as { atMs: number } | null;
      if (!input.force && last && nowMs - last.atMs < chainIntervalMs(chain, env) - 5_000) { chains.push({ chain, scanned: false, withdrawals: 0, batchesOpened: 0, batches: 0, clusters: 0 }); continue; }
      try {
        const tick = await scanAndDetect({ chain, env, fetchImpl, store, meter, labelDb, nowMs, clock, priority: "P1", leaseClient });
        store.setMeta(`lastScan:${chain}`, JSON.stringify({ atMs: nowMs, head: tick.result?.head ?? null, error: null }));
        chains.push(tick);
      } catch (error) {
        const message = safeMessage(error, env);
        store.setMeta(`lastScan:${chain}`, JSON.stringify({ atMs: nowMs, head: null, error: message }));
        chains.push({ chain, scanned: false, withdrawals: 0, batchesOpened: 0, batches: 0, clusters: 0, error: message });
      }
    }
    let subwallets: Record<string, unknown> | null = null;
    const lastSub = Number(store.meta("lastSubwalletMs") ?? 0);
    if (input.force || nowMs - lastSub >= subwalletIntervalMs(env) - 5_000) {
      subwallets = {};
      for (const chain of SCAN_CHAINS) {
        try {
          // Sub-wallet polling and focus balance sweeps are heavy batch work (P2) so they degrade before live P0/P1.
          const { reader } = readerFor(chain, env, fetchImpl, meter, { priority: "P2", leaseClient });
          subwallets[chain] = await pollSubwallets(store, chain, reader, nowMs);
          await refreshFocusBalances(store, chain, reader, nowMs);
        } catch (error) { subwallets[chain] = { error: safeMessage(error, env) }; }
      }
      store.setMeta("lastSubwalletMs", String(nowMs));
    }
    if (nowMs - Number(store.meta("lastPruneMs") ?? 0) >= 3600_000) { store.prune(nowMs, SCAN_CHAINS); store.setMeta("lastPruneMs", String(nowMs)); }
    let push: Record<string, unknown> | null = null;
    if (input.push !== false) {
      const payload = buildPushPayload(store, meter, env, clock());
      const digest = payloadDigest(payload);
      const lastPush = JSON.parse(store.meta("lastPush") ?? "null") as { atMs: number; digest: string } | null;
      if (!lastPush || lastPush.digest !== digest || nowMs - lastPush.atMs >= SCAN_RULES.pushHeartbeatMs) {
        try {
          const out = await sendPush(payload, env, fetchImpl, clock);
          push = { ...out, bytes: Buffer.byteLength(JSON.stringify(payload)), events: payload.events.length, profiles: payload.profiles.length };
          if (out.sent) store.setMeta("lastPush", JSON.stringify({ atMs: nowMs, digest }));
        } catch (error) { push = { sent: false, reason: safeMessage(error, env) }; }
      }
    }
    return { chains, prices, subwallets, push, usage: meter.status() };
  } finally {
    if (leaseClient) {
      await leaseClient.releaseAll().catch(() => undefined);
      leaseClient.close();
    }
  }
}
