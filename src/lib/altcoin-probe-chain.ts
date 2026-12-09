// 山寨尽调 on-chain + market reads: EVM transfer logs by time window, token decimals, CoinGecko contract mapping,
// Binance perp closes and positioning. Every read is bounded so one slow coin cannot stall the cycle.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { ProbeTransfer } from "./altcoin-probe-trace.ts";
import type { EnvLike } from "./important-push-types.ts";

export type FetchLike = typeof fetch;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Public nodes first; BSC archive nodes (WATCH_COIN_BSC_RPC) are added because free BSC nodes keep ~1.5 days. */
export function probeRpcUrls(chain: ProbeChain, env: EnvLike): string[] {
  const extra = (name: string) => (env[name]?.split(",").map(s => s.trim()).filter(Boolean) ?? []);
  if (chain === "ethereum") return [...extra("PROBE_ETH_RPC"), "https://ethereum-rpc.publicnode.com"];
  if (chain === "base") return [...extra("PROBE_BASE_RPC"), "https://base-rpc.publicnode.com"];
  return [...extra("PROBE_BSC_RPC"), "https://bsc-rpc.publicnode.com", ...extra("WATCH_COIN_BSC_RPC")];
}

/** Max blocks per eth_getLogs and seconds per block. */
const CHAIN_SPEC: Record<ProbeChain, { span: number; blockSec: number }> = {
  ethereum: { span: 2_000, blockSec: 12 },
  base: { span: 5_000, blockSec: 2 },
  bsc: { span: 5_000, blockSec: 0.45 },
};

export class ChainReader {
  private calls = 0;
  readonly chain: ProbeChain;
  private urls: string[];
  private fetchImpl: FetchLike;
  private budget: number;
  // Plain fields, not parameter properties: the worker runs this file with Node's strip-only TypeScript.
  constructor(chain: ProbeChain, urls: string[], fetchImpl: FetchLike, budget = 200) {
    this.chain = chain; this.urls = urls; this.fetchImpl = fetchImpl; this.budget = budget;
  }

  async rpc<T>(method: string, params: unknown[]): Promise<T> {
    let last: unknown = null;
    for (const url of this.urls) {
      if (this.calls++ >= this.budget) throw new Error(`${this.chain} RPC budget used up`);
      try {
        const res = await this.fetchImpl(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000),
        });
        const json = await res.json() as { result?: T; error?: { message?: string } };
        if (json.error) throw new Error(json.error.message ?? "rpc error");
        return json.result as T;
      } catch (error) { last = error; }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  async latest() { return parseInt(await this.rpc<string>("eth_blockNumber", []), 16); }
  async blockTime(n: number) {
    const b = await this.rpc<{ timestamp: string } | null>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false]);
    if (!b) throw new Error(`${this.chain} block ${n} missing`);
    return parseInt(b.timestamp, 16) * 1000;
  }

  /** First block at or after `ms`: estimate from block time, then correct with two probes. */
  async blockAt(ms: number, latest: number, latestMs: number) {
    const { blockSec } = CHAIN_SPEC[this.chain];
    let guess = Math.max(1, latest - Math.round((latestMs - ms) / 1000 / blockSec));
    for (let i = 0; i < 2; i++) {
      const t = await this.blockTime(guess);
      guess = Math.min(latest, Math.max(1, guess + Math.round((ms - t) / 1000 / blockSec)));
    }
    return guess;
  }

  async decimals(token: string) {
    const hex = await this.rpc<string>("eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
    const d = parseInt(hex, 16);
    if (!Number.isFinite(d) || d > 36) throw new Error(`${token} decimals unreadable`);
    return d;
  }

  async code(address: string) { return await this.rpc<string>("eth_getCode", [address, "latest"]); }

  /**
   * Transfers of `token` in [fromMs, now] at or above `minTokens`. Block times are interpolated from the window
   * ends (accurate to about a minute), so no per-block lookups are needed.
   */
  async transfers(token: string, decimals: number, fromMs: number, minTokens: number): Promise<ProbeTransfer[]> {
    const latest = await this.latest();
    const latestMs = await this.blockTime(latest);
    const first = await this.blockAt(fromMs, latest, latestMs);
    const firstMs = await this.blockTime(first);
    const msPerBlock = latest > first ? (latestMs - firstMs) / (latest - first) : 0;
    const { span } = CHAIN_SPEC[this.chain];
    const scale = BigInt(10) ** BigInt(decimals);
    const minRaw = BigInt(Math.floor(minTokens)) * scale;
    const out: ProbeTransfer[] = [];
    for (let from = first; from <= latest; from += span) {
      const to = Math.min(latest, from + span - 1);
      const logs = await this.rpc<{ topics: string[]; data: string; blockNumber: string; transactionHash: string }[]>("eth_getLogs", [
        { address: token, topics: [TRANSFER_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
      ]);
      for (const log of logs) {
        if (log.topics.length < 3 || log.data === "0x") continue;
        const raw = BigInt(log.data);
        if (raw < minRaw) continue;
        const block = parseInt(log.blockNumber, 16);
        out.push({
          atMs: Math.round(firstMs + (block - first) * msPerBlock),
          from: `0x${log.topics[1].slice(26)}`, to: `0x${log.topics[2].slice(26)}`,
          amount: Number(raw / scale) + Number(raw % scale) / Number(scale), tx: log.transactionHash,
        });
      }
    }
    return out;
  }
}

const CHAIN_BY_PLATFORM: Record<string, ProbeChain> = { ethereum: "ethereum", "binance-smart-chain": "bsc", base: "base" };

export type ContractInfo = { coingeckoId: string; contracts: { chain: ProbeChain; address: string }[] };

/**
 * Binance perp base asset → EVM contracts via CoinGecko search (exact symbol, best market-cap rank). Ambiguous
 * tickers can map to the wrong coin, so the caller also checks that the token's decimals and supply look sane.
 */
export async function lookupContracts(symbol: string, fetchImpl: FetchLike): Promise<ContractInfo | null> {
  const get = async (path: string) => {
    const res = await fetchImpl(`https://api.coingecko.com/api/v3${path}`, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`coingecko ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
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
  return { coingeckoId: hit.id, contracts };
}

/** Perp symbol → base asset (`1000PEPEUSDT` → PEPE with a 1000× price factor). */
export function perpBase(perp: string) {
  const base = perp.replace(/USDT$/, "");
  const m = /^(1000000|1000)(.+)$/.exec(base);
  return m ? { asset: m[2], factor: Number(m[1]) } : { asset: base, factor: 1 };
}

const FAPI = "https://fapi.binance.com";

export async function binanceCloses(perp: string, fetchImpl: FetchLike, hours = 48): Promise<[number, number][]> {
  const res = await fetchImpl(`${FAPI}/fapi/v1/klines?symbol=${perp}&interval=1h&limit=${hours}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`klines ${res.status}`);
  const rows = await res.json() as [number, string, string, string, string][];
  return rows.map(r => [r[0] + 3600_000, Number(r[4])]);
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
