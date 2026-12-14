// 山寨尽调 on-chain + market reads: EVM transfer logs by time window, token decimals, CoinGecko contract mapping,
// Binance perp closes and positioning. Every read is bounded so one slow coin cannot stall the cycle.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { ProbeTransfer } from "./altcoin-probe-trace.ts";
import type { UntimedTransfer } from "./altcoin-probe-dispersal.ts";
import type { EnvLike } from "./important-push-types.ts";
import { probeMarketData } from "./altcoin-probe-market-data.ts";

export type FetchLike = typeof fetch;

/** Small logs are kept without fetching their block header; the time is known only if the log carried it. */
function untimed(t: ProbeTransfer & { logMs?: number }): UntimedTransfer {
  const copy: Partial<ProbeTransfer> & { logMs?: number } = { ...t };
  delete copy.atMs;
  delete copy.logMs;
  return t.logMs !== undefined ? { ...(copy as UntimedTransfer), atMs: t.logMs } : copy as UntimedTransfer;
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Public nodes first; BSC archive nodes (WATCH_COIN_BSC_RPC) are added because free BSC nodes keep ~1.5 days. */
export function probeRpcUrls(chain: ProbeChain, env: EnvLike): string[] {
  const extra = (name: string) => (env[name]?.split(",").map(s => s.trim()).filter(Boolean) ?? []);
  if (chain === "ethereum") return [...extra("PROBE_ETH_RPC"), "https://ethereum-rpc.publicnode.com"];
  if (chain === "base") return [...extra("PROBE_BASE_RPC"), "https://base-rpc.publicnode.com"];
  return [...extra("PROBE_BSC_RPC"), "https://bsc-rpc.publicnode.com", ...extra("WATCH_COIN_BSC_RPC")];
}

/** Max blocks per eth_getLogs. */
const CHAIN_SPEC: Record<ProbeChain, { span: number; typicalBlockMs: number }> = {
  ethereum: { span: 2_000, typicalBlockMs: 12_000 },
  base: { span: 5_000, typicalBlockMs: 2_000 },
  bsc: { span: 5_000, typicalBlockMs: 450 },
};

type BlockHeader = { number: string; timestamp: string; hash: string };

export type VerifiedHeaderCache = {
  get(chain: ProbeChain, height: number, hash: string): number | undefined;
  save(chain: ProbeChain, rows: [number, string, number][]): void;
};

export class ChainReader {
  private headers?: VerifiedHeaderCache;
  private calls = 0;
  private blockHashes = new Map<number,string>();
  private blockTimes = new Map<number, number>();
  readonly chain: ProbeChain;
  private urls: string[];
  private fetchImpl: FetchLike;
  private budget: number;
  // Plain fields, not parameter properties: the worker runs this file with Node's strip-only TypeScript.
  constructor(chain: ProbeChain, urls: string[], fetchImpl: FetchLike, budget = 200, headers?: VerifiedHeaderCache) {
    this.headers = headers;
    this.chain = chain; this.urls = urls; this.fetchImpl = fetchImpl; this.budget = budget;
  }

  private async request<T>(payload: unknown, parse: (value: unknown) => T): Promise<T> {
    let last: unknown;
    for (const url of this.urls) {
      if (this.calls >= this.budget) throw new Error(`${this.chain} RPC budget used up`);
      this.calls++;
      try {
        const response = await this.fetchImpl(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
        return parse(await response.json());
      } catch (error) { last = error; }
    }
    throw last instanceof Error ? last : new Error("RPC unavailable");
  }

  async rpc<T>(method: string, params: unknown[]): Promise<T> {
    return this.request({ jsonrpc: "2.0", id: 1, method, params }, value => {
      const json = value as {result?: T; error?: {message?: string}};
      if (json.error || !("result" in json)) throw new Error(json.error?.message ?? "Missing RPC result");
      return json.result as T;
    });
  }

  async latest() { return Number(await this.rpc<string>("eth_blockNumber", [])); }
  private recordHeader(block: number, header: BlockHeader | null, expectedHash?: string) {
    if (!header || Number(header.number) !== block || !/^0x[0-9a-f]+$/i.test(header.timestamp)
        || (expectedHash && header.hash?.toLowerCase() !== expectedHash)) throw new Error(`${this.chain} missing or changed block ${block}`);
    this.blockTimes.set(block, Number(header.timestamp) * 1000);
    if (header.hash) this.blockHashes.set(block, header.hash.toLowerCase());
  }
  async blockTime(block: number) {
    if (!this.blockTimes.has(block)) {
      const header = await this.rpc<BlockHeader | null>("eth_getBlockByNumber", [`0x${block.toString(16)}`, false]);
      this.recordHeader(block, header);
    }
    return this.blockTimes.get(block)!;
  }

  private async loadHeaders(blocks: Map<number, string>) {
    // Each scan still fetches fresh logs and computes the window against live headers.
    // Reuse only a timestamp verified against the very same chain, height and hash.
    const missing = [...blocks].filter(([n, hash]) => {
      const observed = this.blockHashes.get(n);
      if (observed && observed !== hash) throw new Error(`${this.chain} changed block ${n}`);
      if (observed === hash) return false;
      const at = this.headers?.get(this.chain, n, hash);
      if (at === undefined) return true;
      this.blockTimes.set(n, at);
      this.blockHashes.set(n, hash);
      return false;
    });
    // A hot token can occupy hundreds of blocks. Keep both the batch payload and HTTP budget bounded.
    for (let i = 0; i < missing.length; i += 20) {
      const batch = missing.slice(i, i + 20);
      const calls = batch.map(([n]) => ({jsonrpc:"2.0", id:n, method:"eth_getBlockByNumber", params:[`0x${n.toString(16)}`,false]}));
      const headers = await this.request(calls, value => {
        if (!Array.isArray(value)) throw new Error("RPC does not support batched block headers");
        return new Map(value.map(r => [r.id, r.result as BlockHeader | null]));
      }).catch(() => null);
      const verified: [number, string, number][] = [];
      try {
        for (const [n, hash] of batch) {
          const header = headers?.get(n) ?? await this.rpc<BlockHeader | null>("eth_getBlockByNumber", [`0x${n.toString(16)}`,false]);
          this.recordHeader(n, header, hash);
          verified.push([n, hash, this.blockTimes.get(n)!]);
        }
      } finally {
        // Even a partial batch is useful on the next cycle. Never return a partial trace.
        if (verified.length) this.headers?.save(this.chain, verified);
      }
    }
  }

  /** Find the inclusive lower bound by block timestamp; retained logs reuse the header cache. */
  async blockAt(ms: number, latest: number, latestMs: number) {
    if (ms > latestMs) return latest;
    // Keep historical header queries near the requested window on pruned public nodes.
    let step = Math.max(1, Math.ceil((latestMs - ms) / CHAIN_SPEC[this.chain].typicalBlockMs));
    let hi = latest, lo = Math.max(0, hi - step);
    while (lo > 0 && await this.blockTime(lo) >= ms) {
      hi = lo;
      step *= 2;
      lo = Math.max(0, hi - step);
    }
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (await this.blockTime(mid) < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  async decimals(token: string) {
    const hex = await this.rpc<string>("eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
    const d = parseInt(hex, 16);
    if (!Number.isFinite(d) || d > 36) throw new Error(`${token} decimals unreadable`);
    return d;
  }

  async code(address: string) { return await this.rpc<string>("eth_getCode", [address, "latest"]); }

  /**
   * Fetch the actual header once per tracked block; fail the scan on incomplete or inconsistent evidence.
   *
   * `collect` receives below-threshold logs that are not retained for tracing, without block headers (no extra RPC):
   * the transfers of fan-out senders (≥ minFanout small transfers, large receivers first), then the next moves of their
   * recipients and of `watch` addresses (recipients of batches stored by earlier scans). `atMs` is filled only from a
   * `blockTimestamp` the node returned with the log. `fromBlock` resumes from the last fully scanned height.
   */
  async transfers(token: string, decimals: number, fromMs: number, minTokens: number,
    collect?: TransferCollector, range?: { fromBlock?: number; maxBlocks?: number }): Promise<ProbeTransfer[]> {
    const latest = await this.latest();
    const latestMs = await this.blockTime(latest);
    const windowStart = await this.blockAt(fromMs, latest, latestMs);
    let first = range?.fromBlock !== undefined ? Math.min(windowStart, Math.max(0, range.fromBlock)) : windowStart;
    // Backfill below the window is bounded; the caller records the skipped heights as a coverage gap.
    if (range?.maxBlocks && first < windowStart) first = Math.max(first, Math.min(windowStart, latest - range.maxBlocks + 1));
    const { span } = CHAIN_SPEC[this.chain];
    const scale = BigInt(10) ** BigInt(decimals);
    const events: (ProbeTransfer & { logMs?: number })[] = [];
    const seen = new Map<string, string>();
    const hashes = new Map<number, string>();
    const logTimes = new Map<number, number>();
    const largeSenders = new Set<string>(), largeReceivers = new Set<string>();
    for (let from = first; from <= latest; from += span) {
      const to = Math.min(latest, from + span - 1);
      const logs = await this.rpc<{ topics: string[]; data: string; blockNumber: string; blockHash: string; blockTimestamp?: string; transactionHash: string; transactionIndex: string; logIndex: string; removed?: boolean }[]>("eth_getLogs", [
        { address: token, topics: [TRANSFER_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
      ]);
      for (const log of logs) {
        if (log.removed || log.topics.length !== 3 || log.data === "0x") continue;
        const raw = BigInt(log.data);
        if (raw === BigInt(0)) continue;
        const block = Number(log.blockNumber), logIndex = Number(log.logIndex);
        if (![log.transactionHash,log.blockHash].every(h => /^0x[0-9a-f]{64}$/i.test(h)) ||
            ![log.transactionIndex,log.logIndex].every(v => /^0x[0-9a-f]+$/i.test(v)) ||
            !Number.isSafeInteger(block) || block < from || block > to) throw new Error(`${this.chain} invalid transfer log`);
        const blockHash = log.blockHash.toLowerCase(), key = `${block}:${logIndex}`;
        // Every log of one height must name the same block, small ones included; a mixed response is re-read next scan.
        if (hashes.has(block) && hashes.get(block) !== blockHash) throw new Error(`${this.chain} inconsistent block hashes at ${block}`);
        hashes.set(block, blockHash);
        let logMs: number | undefined;
        if (log.blockTimestamp !== undefined) {
          if (!/^0x[0-9a-f]+$/i.test(log.blockTimestamp)) throw new Error(`${this.chain} invalid log timestamp`);
          logMs = Number(log.blockTimestamp) * 1000;
          if (logTimes.has(block) && logTimes.get(block) !== logMs) throw new Error(`${this.chain} inconsistent log timestamps at ${block}`);
          logTimes.set(block, logMs);
        }
        if (seen.has(key)) {
          if (seen.get(key) !== blockHash) throw new Error(`${this.chain} inconsistent transfer logs`);
          continue;
        }
        seen.set(key,blockHash);
        const sender = `0x${log.topics[1].slice(-40)}`.toLowerCase(), receiver = `0x${log.topics[2].slice(-40)}`.toLowerCase();
        if (sender === receiver) continue;
        const amount = Number(raw/scale) + Number(raw%scale)/Number(scale);
        const inventoryOnly = amount < minTokens;
        if (!inventoryOnly) {largeSenders.add(sender); largeReceivers.add(receiver);}
        events.push({chain:this.chain, from:sender,to:receiver, amount, inventoryOnly, atMs:0, logMs, blockNumber:block, blockHash, transactionIndex:Number(log.transactionIndex),
          logIndex, rawAmount:raw.toString(), decimals, tx:log.transactionHash});
      }
    }
    // Small movements at intermediaries consume/add inventory, but cannot seed a reportable path.
    const intermediaries = new Set([...largeReceivers].filter(a => largeSenders.has(a)));
    const keep = (t: ProbeTransfer) => !t.inventoryOnly || intermediaries.has(t.from) || intermediaries.has(t.to);
    const retained = events.filter(keep);
    if (collect) {
      const smallAll = events.filter(t => t.inventoryOnly);
      const fanout = new Map<string, number>();
      for (const t of smallAll) fanout.set(t.from, (fanout.get(t.from) ?? 0) + 1);
      const senders = new Set([...fanout].filter(([, n]) => n >= collect.minFanout).map(([a]) => a));
      const followed = new Set(collect.watch ?? []);
      for (const t of smallAll) if (senders.has(t.from)) followed.add(t.to);
      const notRetained = smallAll.filter(t => !keep(t));
      const tiers = [
        notRetained.filter(t => senders.has(t.from) && largeReceivers.has(t.from)),
        notRetained.filter(t => senders.has(t.from) && !largeReceivers.has(t.from)),
        notRetained.filter(t => !senders.has(t.from) && followed.has(t.from)),
      ];
      outer: for (const tier of tiers) for (const t of tier) {
        if (collect.small.length >= collect.max) { collect.truncated = true; break outer; }
        collect.small.push(untimed(t));
      }
    }
    await this.loadHeaders(new Map(retained.map(t => [t.blockNumber, t.blockHash])));
    this.lastScan = { fromBlock: first, toBlock: latest, toHash: this.blockHashes.get(latest) ?? null, toMs: latestMs };
    return retained.map(t => {
      const { logMs: _logMs, ...rest } = t;
      void _logMs;
      return { ...rest, atMs: this.blockTimes.get(t.blockNumber)! };
    }).filter(t => t.atMs >= fromMs || range?.fromBlock !== undefined);
  }

  /** Verified chain times for (block, hash) pairs; reuses the shared header cache and counts against the budget. */
  async verifiedTimes(blocks: Map<number, string>): Promise<Map<number, number>> {
    await this.loadHeaders(blocks);
    return new Map([...blocks.keys()].map(n => [n, this.blockTimes.get(n)!]));
  }

  /** Range covered by the last successful `transfers` call (inclusive), for resumable scanning. */
  lastScan: { fromBlock: number; toBlock: number; toHash: string | null; toMs: number } | null = null;

  /** A fetch that counts against this reader's request budget (used for Safe probes). */
  readonly budgetedFetch: FetchLike = async (input, init) => {
    if (this.calls >= this.budget) throw new Error(`${this.chain} RPC budget used up`);
    this.calls++;
    return this.fetchImpl(input, init);
  };
}

export type TransferCollector = {
  small: UntimedTransfer[];
  max: number;
  minFanout: number;
  /** Addresses whose small outgoing transfers are kept (recipients of batches found earlier). */
  watch?: Iterable<string>;
  truncated?: boolean;
};

const CHAIN_BY_PLATFORM: Record<string, ProbeChain> = { ethereum: "ethereum", "binance-smart-chain": "bsc", base: "base" };

export type ContractInfo = { coingeckoId: string; contracts: { chain: ProbeChain; address: string }[]; unsupported?: string[] };

/**
 * Binance perp base asset → EVM contracts via CoinGecko search (exact symbol, best market-cap rank). Ambiguous
 * tickers can map to the wrong coin, so the caller also checks that the token's decimals and supply look sane.
 */
export async function lookupContracts(symbol: string, fetchImpl: FetchLike): Promise<ContractInfo | null> {
  const { coinGecko: get } = probeMarketData(fetchImpl);
  const search = await get(`/search?query=${encodeURIComponent(symbol)}`);
  const coins = (search.coins as { id: string; symbol: string; market_cap_rank: number | null }[] | undefined) ?? [];
  const hit = coins.filter(c => c.symbol.toUpperCase() === symbol.toUpperCase())
    .sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
  if (!hit) return null;
  const coin = await get(`/coins/${hit.id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`);
  const platforms = (coin.platforms as Record<string, string> | undefined) ?? {};
  const contracts = Object.entries(platforms)
    .filter(([p, a]) => CHAIN_BY_PLATFORM[p] && /^0x[0-9a-fA-F]{40}$/.test(a))
    .map(([p, a]) => ({ chain: CHAIN_BY_PLATFORM[p], address: a.toLowerCase() }));
  const unsupported = Object.entries(platforms).filter(([p, a]) => p && a && !CHAIN_BY_PLATFORM[p]).map(([p]) => p);
  return unsupported.length ? { coingeckoId: hit.id, contracts, unsupported } : { coingeckoId: hit.id, contracts };
}

/** Perp symbol → base asset (`1000PEPEUSDT` → PEPE with a 1000× price factor). */
export function perpBase(perp: string) {
  const base = perp.replace(/USDT$/, "");
  const m = /^(1000000|1000)(.+)$/.exec(base);
  return m ? { asset: m[2], factor: Number(m[1]) } : { asset: base, factor: 1 };
}

const FAPI = "https://fapi.binance.com";

export async function binanceCloses(perp: string, fetchImpl: FetchLike, hours = 48): Promise<[number, number][]> {
  return probeMarketData(fetchImpl).closes(perp, hours, async () => {
    const res = await fetchImpl(`${FAPI}/fapi/v1/klines?symbol=${perp}&interval=1h&limit=${hours}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`klines ${res.status}`);
    const rows = await res.json() as [number, string, string, string, string][];
    return rows.map(r => [r[0] + 3600_000, Number(r[4])]);
  });
}

export async function binancePositioning(perp: string, fetchImpl: FetchLike) {
  const read = async (path: string) => {
    try {
      const res = await fetchImpl(`${FAPI}${path}?symbol=${perp}&period=1h&limit=25`, { signal: AbortSignal.timeout(15_000) });
      return res.ok ? await res.json() as Record<string, string>[] : [];
    } catch { return []; }
  };
  const [oi, retail, top] = await Promise.all([
    read("/futures/data/openInterestHist"), read("/futures/data/globalLongShortAccountRatio"), read("/futures/data/topLongShortPositionRatio"),
  ]);
  const oiFirst = Number(oi[0]?.sumOpenInterestValue), oiLast = Number(oi.at(-1)?.sumOpenInterestValue);
  return {
    oiChange24hPct: oiFirst > 0 && oiLast > 0 ? (100 * (oiLast - oiFirst)) / oiFirst : null,
    retailLongShort: retail.length ? Number(retail.at(-1)!.longShortRatio) : null,
    retailLongShortBefore: retail.length ? Number(retail[0].longShortRatio) : null,
    topLongShort: top.length ? Number(top.at(-1)!.longShortRatio) : null,
  };
}

/** Hyperliquid perp position of one address on this coin, or null (public info API, no key). */
export async function hyperliquidPosition(address: string, coin: string, fetchImpl: FetchLike): Promise<string | null> {
  try {
    const res = await fetchImpl("https://api.hyperliquid.xyz/info", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user: address }), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const state = await res.json() as { assetPositions?: { position: { coin: string; szi: string; positionValue: string } }[] };
    const p = state.assetPositions?.find(a => a.position.coin.toUpperCase() === coin.toUpperCase())?.position;
    if (!p || Number(p.szi) === 0) return null;
    return `${Number(p.szi) > 0 ? "多" : "空"} ${Math.round(Number(p.positionValue) / 1e4)} 万美元`;
  } catch { return null; }
}
