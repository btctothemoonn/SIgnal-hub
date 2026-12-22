// 山寨尽调 on-chain + market reads: EVM transfer logs by time window, token decimals, CoinGecko contract mapping,
// Binance perp closes and positioning. Every read is bounded so one slow coin cannot stall the cycle.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { ProbeTransfer } from "./altcoin-probe-trace.ts";
import type { EnvLike } from "./important-push-types.ts";
import { probeMarketData } from "./altcoin-probe-market-data.ts";
import { redactedRpcException } from "./rpc-error.ts";
import { meterRpcFetch } from "./rpc-local-meter.ts";
import { RpcPoolClient, RpcPoolError } from "./rpc-pool-client.ts";
import { isRpcPoolEnabled } from "./rpc-pool-config.ts";

export type FetchLike = typeof fetch;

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
  private env: EnvLike;
  private poolClient: RpcPoolClient | null;
  // Plain fields, not parameter properties: the worker runs this file with Node's strip-only TypeScript.
  constructor(chain: ProbeChain, urls: string[], fetchImpl: FetchLike, budget = 200, headers?: VerifiedHeaderCache, env: EnvLike = process.env) {
    this.env = env;
    this.headers = headers;
    // Usage meter (rpc-local-meter.ts) around every RPC attempt, Safe probes included; results pass through unchanged.
    this.chain = chain; this.urls = urls; this.fetchImpl = meterRpcFetch(fetchImpl, { consumer: "altcoin-probe", chain }); this.budget = budget;
    // P1-3: Pass raw unmetered fetchImpl as leaseFetchImpl so /api/rpc-quota/lease control-plane calls are NEVER
    // metered as custom upstream RPCs; count every actual upstream HTTP attempt (including segmented getLogs) against budget.
    this.poolClient = isRpcPoolEnabled(env)
      ? new RpcPoolClient({
          clientId: "altcoin-probe",
          chain,
          priority: "P1",
          requireArchive: false,
          env,
          fetchImpl: this.fetchImpl,
          leaseFetchImpl: fetchImpl,
          onHttpAttempt: () => {
            if (this.calls >= this.budget) {
              throw new RpcPoolError("budget", `${this.chain} RPC budget used up`);
            }
            this.calls++;
          },
        })
      : null;
  }

  async close() {
    if (this.poolClient) await this.poolClient.release().catch(() => undefined);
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
    throw redactedRpcException(last instanceof Error ? last : "RPC unavailable", this.env, this.urls);
  }

  async rpc<T>(method: string, params: unknown[]): Promise<T> {
    if (this.poolClient) {
      if (this.calls >= this.budget) throw new Error(`${this.chain} RPC budget used up`);
      return this.poolClient.rpc<T>(method, params);
    }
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
      const headers = await (this.poolClient
        ? (() => {
            if (this.calls >= this.budget) return Promise.reject(new Error(`${this.chain} RPC budget used up`));
            return this.poolClient.batch<{ id: number; result?: BlockHeader | null }[]>(calls).then(
              value => new Map(value.map(r => [r.id, r.result as BlockHeader | null])),
            );
          })()
        : this.request(calls, value => {
            if (!Array.isArray(value)) throw new Error("RPC does not support batched block headers");
            return new Map(value.map(r => [r.id, r.result as BlockHeader | null]));
          })
      ).catch(() => null);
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
   * Fetch the actual header once per qualifying block; fail the scan on incomplete or inconsistent evidence: every log
   * of one height (small ones included) must name the same block hash, and so must any header already read for it.
   */
  async transfers(token: string, decimals: number, fromMs: number, minTokens: number): Promise<ProbeTransfer[]> {
    const latest = await this.latest();
    const latestMs = await this.blockTime(latest);
    const first = await this.blockAt(fromMs, latest, latestMs);
    const { span } = CHAIN_SPEC[this.chain];
    const scale = BigInt(10) ** BigInt(decimals);
    const events: ProbeTransfer[] = [];
    const seen = new Map<string, string>();
    const hashes = new Map<number, string>();
    const largeSenders = new Set<string>(), largeReceivers = new Set<string>();
    for (let from = first; from <= latest; from += span) {
      const to = Math.min(latest, from + span - 1);
      const logs = await this.rpc<{ topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; transactionIndex: string; logIndex: string; removed?: boolean }[]>("eth_getLogs", [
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
        const known = hashes.get(block) ?? this.blockHashes.get(block);
        if (known && known !== blockHash) throw new Error(`${this.chain} inconsistent block hashes at ${block}`);
        hashes.set(block, blockHash);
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
        events.push({chain:this.chain, from:sender,to:receiver, amount, inventoryOnly, atMs:0, blockNumber:block, blockHash, transactionIndex:Number(log.transactionIndex),
          logIndex, rawAmount:raw.toString(), decimals, tx:log.transactionHash});
      }
    }
    // Small movements at intermediaries consume/add inventory, but cannot seed a reportable path.
    const intermediaries = new Set([...largeReceivers].filter(a => largeSenders.has(a)));
    const retained = events.filter(t => !t.inventoryOnly || intermediaries.has(t.from) || intermediaries.has(t.to));
    const blocks = new Map<number,string>();
    for (const t of retained) {
      if (blocks.has(t.blockNumber) && blocks.get(t.blockNumber) !== t.blockHash) throw new Error(`${this.chain} inconsistent block hashes`);
      blocks.set(t.blockNumber,t.blockHash);
    }
    await this.loadHeaders(blocks);
    return retained.map(t => ({...t,atMs:this.blockTimes.get(t.blockNumber)!})).filter(t=>t.atMs >= fromMs);
  }

  /** True when reads go through the shared RPC pool (Safe probes then use rpc(), not budgetedFetch). */
  get pooled(): boolean {
    return this.poolClient !== null;
  }

  /** A fetch that counts against this reader's request budget (used for Safe probes when the pool is off). */
  readonly budgetedFetch: FetchLike = async (input, init) => {
    if (this.calls >= this.budget) throw new Error(`${this.chain} RPC budget used up`);
    this.calls++;
    return this.fetchImpl(input, init);
  };
}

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
