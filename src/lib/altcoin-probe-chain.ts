// 山寨尽调 on-chain + market reads: EVM transfer logs by time window, token decimals, CoinGecko contract mapping,
// Binance perp closes and positioning. Every read is bounded so one slow coin cannot stall the cycle.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { ProbeTransfer } from "./altcoin-probe-trace.ts";
import type { EnvLike } from "./important-push-types.ts";
import { probeMarketData } from "./altcoin-probe-market-data.ts";
import { classifyRpcError } from "./onchain-scan-rpc.ts";
import { redactedRpcException } from "./rpc-error.ts";
import { meterRpcFetch } from "./rpc-local-meter.ts";
import { RpcPoolClient, RpcPoolError } from "./rpc-pool-client.ts";
import { CHAIN_BLOCK_MS, DEFAULT_LIVE_WINDOW_BLOCKS, isRpcPoolEnabled, type RpcPoolProvider } from "./rpc-pool-config.ts";

export type FetchLike = typeof fetch;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Public nodes first; BSC archive nodes (WATCH_COIN_BSC_RPC) are added because free BSC nodes keep ~1.5 days. */
export function probeRpcUrls(chain: ProbeChain, env: EnvLike): string[] {
  const extra = (name: string) => (env[name]?.split(",").map(s => s.trim()).filter(Boolean) ?? []);
  if (chain === "ethereum") return [...extra("PROBE_ETH_RPC"), "https://ethereum-rpc.publicnode.com"];
  if (chain === "base") return [...extra("PROBE_BASE_RPC"), "https://base-rpc.publicnode.com"];
  return [...extra("PROBE_BSC_RPC"), "https://bsc-rpc.publicnode.com", ...extra("WATCH_COIN_BSC_RPC")];
}

/** Max blocks per eth_getLogs (PublicNode answers up to 20,000 logs per call; more is a range error, then halved). */
const CHAIN_SPEC: Record<ProbeChain, { span: number }> = {
  ethereum: { span: 2_000 },
  base: { span: 5_000 },
  bsc: { span: 5_000 },
};
/** Pace sample for the window-start search: about one hour back at the typical block interval. */
const PACE_SAMPLE_MS = 3_600_000;

type BlockHeader = { number: string; timestamp: string; hash: string };

export type VerifiedHeaderCache = {
  get(chain: ProbeChain, height: number, hash: string): number | undefined;
  save(chain: ProbeChain, rows: [number, string, number][]): void;
};

/** One stored Transfer log (PM #95 base-route): raw fields only; amounts are derived at read time. */
export type StoredTransfer = {
  block: number; logIndex: number; txIndex: number; blockHash: string; tx: string; from: string; to: string; raw: string;
};

/**
 * What is stored per chain and token (PM #95 base-route). One invariant: the stored rows are every transfer of the
 * blocks [first, anchor.block], read from the fork whose block anchor.block has the hash anchor.hash. A reorg replaces
 * a suffix of the chain, so while that block still has that hash, every stored block below it is still the chain's;
 * the reader skips stored blocks only after checking the anchor's hash in the same cycle, and re-reads everything
 * above it. `anchor` null: nothing usable is stored. `overflow`: the token has more transfers than the store keeps;
 * it is read in full every cycle (as before).
 */
export type TransferScanState = {
  first: number; fromMs: number; rows: number; overflow: boolean;
  anchor: { block: number; hash: string } | null;
};

/** The stored state changed since this cycle read it (another run, e.g. two overlapping cycles): nothing written. */
export class ScanStateConflict extends Error {
  constructor(message = "stored transfer state changed by another run") {
    super(message);
    this.name = "ScanStateConflict";
  }
}

/** Every write and the final read are conditional on the state the caller last saw (`expected`; null: none stored). */
export type TransferScanStore = {
  load(chain: ProbeChain, token: string): TransferScanState | null;
  /** Stored transfers of [from, to] in block and log order, read in one transaction while the state equals `expected`. */
  read(chain: ProbeChain, token: string, expected: TransferScanState, from: number, to: number): StoredTransfer[];
  /**
   * One transaction while the state equals `expected`: with `fresh` every stored row of the token is dropped, else the
   * rows below `next.first` and above `expected.anchor.block`; then `rows` (all in the new part up to
   * `next.anchor.block`) are inserted and `next` saved. A token past MAX_STORED_TRANSFERS is switched to full reads
   * (rows dropped, overflow set). Returns the state as saved.
   */
  commit(chain: ProbeChain, token: string, expected: TransferScanState | null, next: { first: number; fromMs: number; anchor: { block: number; hash: string } },
    rows: StoredTransfer[], fresh: boolean, nowMs: number): TransferScanState;
  /** Drops the token's rows and state if the state still equals `expected`; false (nothing dropped) otherwise. */
  reset(chain: ProbeChain, token: string, expected: TransferScanState | null): boolean;
};

/**
 * Blocks re-read under the stored tail on every incremental read (reorg overlap; then de-duplicated by replacement):
 * about two minutes of blocks and never fewer than 64, i.e. Ethereum 64 (12.8 min, two epochs), BSC 267, Base 600.
 * A deeper reorg is caught by the anchor block below the overlap (the token then starts over).
 */
export const INCREMENTAL_OVERLAP_BLOCKS: Record<ProbeChain, number> = {
  ethereum: Math.max(64, Math.ceil(120_000 / CHAIN_BLOCK_MS.ethereum)),
  bsc: Math.max(64, Math.ceil(120_000 / CHAIN_BLOCK_MS.bsc)),
  base: Math.max(64, Math.ceil(120_000 / CHAIN_BLOCK_MS.base)),
};
/** Most chunks read between two commits (a commit costs one or two header reads). */
const INCREMENTAL_COMMIT_CHUNKS = 20;
/** Most stored transfers per chain and token (about 30 MB); a busier token is read in full each cycle as before. */
export const MAX_STORED_TRANSFERS = 200_000;

type RawTransfer = Omit<ProbeTransfer, "amount" | "inventoryOnly" | "atMs" | "decimals"> & { raw: bigint };

/** Thrown when the stored range has not reached the head yet: the caller keeps its previous card (never "no transfers"). */
export class IncompleteScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteScanError";
  }
}

export type ChainReaderOptions = {
  /** Per-attempt gate for a paid provider (altcoin-probe's own daily dRPC share). */
  paidGuard?: {
    allow(provider: RpcPoolProvider, method: string): boolean;
    /** Counts one attempt; false = the share is spent (the attempt is not sent and the read fails, nothing partial). */
    charge(provider: RpcPoolProvider, method: string): boolean;
  };
  /** Clock and wait of the pooled client (tests and simulations). */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Least time between two upstream requests of altcoin-probe (all its readers in this process; default 0). The worker
   * sets it (ALTCOIN_PROBE_RPC_MIN_INTERVAL_MS, default 175 ms) so a first fill does not burst 200 requests at
   * PublicNode; the wait is asynchronous, other tasks of the process keep running.
   */
  minIntervalMs?: number;
};

/** Next free send time of altcoin-probe's upstream requests in this process (see ChainReaderOptions.minIntervalMs). */
let probeNextSendMs = 0;
export function resetProbePacingForTests() { probeNextSendMs = 0; }
const defaultProbeSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function pacedFetch(fetchImpl: FetchLike, intervalMs: number, clock: () => number, sleep: (ms: number) => Promise<void>): FetchLike {
  if (!(intervalMs > 0)) return fetchImpl;
  return (async (url: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]) => {
    const now = clock();
    const at = Math.max(now, probeNextSendMs);
    probeNextSendMs = at + intervalMs;
    if (at > now) await sleep(at - now);
    return fetchImpl(url, init);
  }) as FetchLike;
}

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
  constructor(chain: ProbeChain, urls: string[], fetchImpl: FetchLike, budget = 200, headers?: VerifiedHeaderCache, env: EnvLike = process.env, options: ChainReaderOptions = {}) {
    this.env = env;
    this.headers = headers;
    // Usage meter (rpc-local-meter.ts) around every RPC attempt, Safe probes included; results pass through unchanged.
    const paced = pacedFetch(fetchImpl, options.minIntervalMs ?? 0, options.clock ?? Date.now, options.sleep ?? defaultProbeSleep);
    this.chain = chain; this.urls = urls; this.fetchImpl = meterRpcFetch(paced, { consumer: "altcoin-probe", chain }); this.budget = budget;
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
          ...(options.clock ? { clock: options.clock } : {}),
          ...(options.sleep ? { sleep: options.sleep } : {}),
          ...(options.paidGuard ? { providerAllowed: (provider: RpcPoolProvider, method: string) => options.paidGuard!.allow(provider, method) } : {}),
          onHttpAttempt: (provider: RpcPoolProvider, method: string) => {
            if (this.calls >= this.budget) {
              throw new RpcPoolError("budget", `${this.chain} RPC budget used up`);
            }
            if (options.paidGuard && !options.paidGuard.charge(provider, method)) {
              throw new RpcPoolError("budget", `${this.chain} altcoin-probe daily ${provider} share used up`);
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
  /** Set when a header came back with another hash than expected (a reorg), as opposed to no header at all (lag). */
  private changedBlock: number | null = null;
  private recordHeader(block: number, header: BlockHeader | null, expectedHash?: string) {
    if (header && expectedHash && Number(header.number) === block && header.hash?.toLowerCase() !== expectedHash) this.changedBlock = block;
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
      if (observed && observed !== hash) {
        this.changedBlock = n;
        throw new Error(`${this.chain} changed block ${n}`);
      }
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

  /** Blocks behind the head that still read on the live route (headers and logs). */
  private liveWindowBlocks(): number {
    return this.poolClient?.liveWindow.logs ?? DEFAULT_LIVE_WINDOW_BLOCKS[this.chain].logs;
  }

  /**
   * The first block at or after `ms` (the window start). PM #95 base-route: the old search stepped back by a fixed
   * block interval (Base 2 s) and doubled the step until it passed `ms`; with Base at 200 ms its 4th probe was 648,000
   * blocks back, beyond the 302,400-block live window, so every Base 24 h read went to the paid archive route. Now the
   * chain's actual pace is measured from block timestamps (a sample about an hour back), the next probe is
   * extrapolated from it with 5 % margin, and probes never pass the live-route floor (head − live window) unless that
   * floor itself is still newer than `ms` (the window really is older than the live nodes keep). Then interpolation
   * between the two bounding blocks. Correct for any block interval; a wrong typical interval only costs a probe.
   */
  async blockAt(ms: number, latest: number, latestMs: number) {
    if (ms > latestMs || latest <= 0) return Math.max(0, latest);
    const floor = Math.max(0, latest - this.liveWindowBlocks());
    const typical = CHAIN_BLOCK_MS[this.chain];
    const estimate = Math.ceil((latestMs - ms) / typical);
    let hi = latest, tHi = latestMs;
    let probe = latest - Math.min(estimate, Math.ceil(PACE_SAMPLE_MS / typical), Math.max(1, latest - floor));
    for (let round = 0; ; round++) {
      probe = Math.min(hi - 1, Math.max(0, probe));
      const t = await this.blockTime(probe);
      if (t < ms) return this.searchBetween(ms, probe, t, hi, tHi);
      hi = probe; tHi = t;
      if (probe === 0) return 0;
      // Blocks per ms between this probe and the head, measured; extrapolate to `ms` with 5 % (and 16 blocks) margin.
      const pace = latestMs > t ? (latest - probe) / (latestMs - t) : 1 / typical;
      let distance = Math.max(16, Math.ceil((t - ms) * pace * 1.05) + 16);
      if (round >= 6) distance = Math.max(distance, latest - probe); // irregular timestamps: at least double the reach
      let next = probe - distance;
      if (probe > floor && next < floor) next = floor; // stay on the live route while that can still bound `ms`
      probe = next;
    }
  }

  /**
   * Interpolation search for the first block at or after `ms`, given time(lo) < ms <= time(hi) (answer in (lo, hi]);
   * a step that does not halve the range is followed by a bisection, so bad guesses cost at most a log factor.
   */
  private async searchBetween(ms: number, lo: number, tLo: number, hi: number, tHi: number) {
    let interpolate = true;
    while (hi - lo > 1) {
      const width = hi - lo;
      let mid = interpolate && tHi > tLo ? lo + Math.ceil(((ms - tLo) / (tHi - tLo)) * width) : lo + Math.floor(width / 2);
      mid = Math.min(hi - 1, Math.max(lo + 1, mid));
      const t = await this.blockTime(mid);
      if (t >= ms) { hi = mid; tHi = t; } else { lo = mid; tLo = t; }
      interpolate = !interpolate || hi - lo <= width / 2;
    }
    return hi;
  }

  async decimals(token: string) {
    const hex = await this.rpc<string>("eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
    const d = parseInt(hex, 16);
    if (!Number.isFinite(d) || d > 36) throw new Error(`${token} decimals unreadable`);
    return d;
  }

  async code(address: string) { return await this.rpc<string>("eth_getCode", [address, "latest"]); }

  /**
   * The window start for `ms` when the previous cycle's start `hint` is known (found for an earlier time, so the
   * block before it is older than `ms`). Same answer as blockAt (the first block at or after `ms`), found by
   * interpolation from the hint: a few header reads instead of a full binary search.
   */
  async blockAfter(ms: number, latest: number, latestMs: number, hint: number) {
    if (ms > latestMs) return latest;
    if (hint < 1 || hint > latest) return this.blockAt(ms, latest, latestMs);
    const tHint = await this.blockTime(hint);
    if (tHint >= ms) return hint;
    return this.searchBetween(ms, hint, tHint, latest, latestMs);
  }

  /** Validate one eth_getLogs answer for [from, to] exactly as the full read always has (hash and duplicate checks). */
  private collectLogs(
    logs: { topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; transactionIndex: string; logIndex: string; removed?: boolean }[],
    from: number, to: number, seen: Map<string, string>, hashes: Map<number, string>,
  ): RawTransfer[] {
    const out: RawTransfer[] = [];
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
      out.push({chain:this.chain, from:sender, to:receiver, raw, blockNumber:block, blockHash, transactionIndex:Number(log.transactionIndex),
        logIndex, rawAmount:raw.toString(), tx:log.transactionHash});
    }
    return out;
  }

  private getLogs(token: string, from: number, to: number) {
    return this.rpc<{ topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; transactionIndex: string; logIndex: string; removed?: boolean }[]>("eth_getLogs", [
      { address: token, topics: [TRANSFER_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
    ]);
  }

  /**
   * From validated transfers of the whole window to the traced list: amounts, the large/inventory split, intermediaries,
   * verified block times and the time filter. Shared by the full read and the incremental read (same result).
   */
  private async finish(raws: RawTransfer[], decimals: number, fromMs: number, minTokens: number): Promise<ProbeTransfer[]> {
    const scale = BigInt(10) ** BigInt(decimals);
    const events: ProbeTransfer[] = [];
    const largeSenders = new Set<string>(), largeReceivers = new Set<string>();
    for (const t of raws) {
      const raw = t.raw;
      const amount = Number(raw/scale) + Number(raw%scale)/Number(scale);
      const inventoryOnly = amount < minTokens;
      if (!inventoryOnly) {largeSenders.add(t.from); largeReceivers.add(t.to);}
      // Same fields in the same order as before (cards and evidence digests serialise them).
      events.push({chain:t.chain, from:t.from, to:t.to, amount, inventoryOnly, atMs:0, blockNumber:t.blockNumber, blockHash:t.blockHash,
        transactionIndex:t.transactionIndex, logIndex:t.logIndex, rawAmount:t.rawAmount, decimals, tx:t.tx});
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

  /**
   * Fetch the actual header once per qualifying block; fail the scan on incomplete or inconsistent evidence: every log
   * of one height (small ones included) must name the same block hash, and so must any header already read for it.
   * Reads the whole window every call (see transfersIncremental for the stored, new-blocks-only read).
   */
  async transfers(token: string, decimals: number, fromMs: number, minTokens: number): Promise<ProbeTransfer[]> {
    const latest = await this.latest();
    const latestMs = await this.blockTime(latest);
    const first = await this.blockAt(fromMs, latest, latestMs);
    const { span } = CHAIN_SPEC[this.chain];
    const raws: RawTransfer[] = [];
    const seen = new Map<string, string>();
    const hashes = new Map<number, string>();
    for (let from = first; from <= latest; from += span) {
      const to = Math.min(latest, from + span - 1);
      raws.push(...this.collectLogs(await this.getLogs(token, from, to), from, to, seen, hashes));
    }
    return this.finish(raws, decimals, fromMs, minTokens);
  }

  private isRangeError(error: unknown) {
    if (error instanceof RpcPoolError) return error.kind === "range";
    return error instanceof Error && classifyRpcError(null, error.message) === "range";
  }

  /** The hash the node reports now for `block` (never from this reader's cache); throws when it has no such block yet. */
  private async hashNow(block: number): Promise<string> {
    const header = await this.rpc<BlockHeader | null>("eth_getBlockByNumber", [`0x${block.toString(16)}`, false]);
    if (!header || Number(header.number) !== block || typeof header.hash !== "string") throw new Error(`node has no block ${block} yet`);
    return header.hash.toLowerCase();
  }

  /**
   * PM #95 base-route: the same result as transfers(), reading only blocks not read before (invariant: see
   * TransferScanState). Each call:
   * 1. notes the hash of the guard block (INCREMENTAL_OVERLAP_BLOCKS below the head; nothing above it is ever stored);
   * 2. checks the stored anchor's hash on the chain now: another hash = a reorg deeper than the overlap, the token
   *    starts over; no such block yet (the node is behind) = incomplete, nothing dropped;
   * 3. finds the window start (after 2, so a token that starts over looks it up from scratch);
   * 4. reads from the block after the anchor (else the window start) to the head in eth_getLogs chunks. What was read
   *    up to the guard block is committed at the end, every INCREMENTAL_COMMIT_CHUNKS chunks, while the request budget
   *    still pays for it and before giving up on a failed chunk, so a first fill over several cycles resumes where it stopped. Before each commit the guard block
   *    must still have the hash of step 1: then no block below it changed in between, and everything read this cycle
   *    (anchor check included) is one fork. Blocks above the guard are used for this cycle only and read again next cycle;
   * 5. reads the stored rows in one transaction that checks the state is still the one this cycle built on.
   * Any failure, a spent budget, a node behind or another run changing the stored state: IncompleteScanError (the
   * caller keeps its previous card; never a partial list).
   */
  async transfersIncremental(token: string, decimals: number, fromMs: number, minTokens: number, store: TransferScanStore, nowMs: number = Date.now()): Promise<ProbeTransfer[]> {
    const progress = { reached: null as number | null, latest: null as number | null };
    try {
      return await this.readIncremental(token.toLowerCase(), decimals, fromMs, minTokens, store, nowMs, progress);
    } catch (error) {
      const at = progress.latest === null ? "" : `（已读到 ${progress.reached ?? "—"}，链头 ${progress.latest}）`;
      throw new IncompleteScanError(`${this.chain} 链上转账未读完${at}，本轮保留上一版卡片：${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
    }
  }

  private async readIncremental(token: string, decimals: number, fromMs: number, minTokens: number, store: TransferScanStore, nowMs: number,
    progress: { reached: number | null; latest: number | null }): Promise<ProbeTransfer[]> {
    const chain = this.chain;
    let expected = store.load(chain, token);
    if (expected?.overflow) return this.transfers(token, decimals, fromMs, minTokens);
    const latest = progress.latest = await this.latest();
    const latestMs = await this.blockTime(latest);
    // 1. The guard block.
    const guard = latest - INCREMENTAL_OVERLAP_BLOCKS[chain];
    const guardHash = guard >= 0 ? await this.hashNow(guard) : null;
    // 2. Stored blocks may be skipped only at or below an anchor whose hash is checked now.
    let anchor = expected?.anchor ?? null;
    if (anchor) {
      progress.reached = anchor.block;
      if (anchor.block > latest) throw new Error(`node behind the stored progress (block ${anchor.block})`);
      if (await this.hashNow(anchor.block) !== anchor.hash) {
        if (!store.reset(chain, token, expected)) throw new ScanStateConflict();
        expected = anchor = null;
      }
    }
    // 3. Window start; the stored coverage [first, anchor] must reach it, else nothing stored is usable.
    const first = anchor && expected && fromMs >= expected.fromMs
      ? await this.blockAfter(fromMs, latest, latestMs, expected.first)
      : await this.blockAt(fromMs, latest, latestMs);
    if (anchor && expected && !(expected.first <= first && anchor.block >= first - 1)) anchor = null;
    // 4. Read the rest. `pending`: read this cycle, not stored; `done`: last block read.
    let fresh = !anchor;
    let pending: RawTransfer[] = [];
    let start = anchor ? anchor.block + 1 : first;
    let done = progress.reached = start - 1;
    let uncommitted = 0;
    const commit = async () => {
      uncommitted = 0;
      const upTo = Math.min(done, guard);
      if (guardHash === null || upTo < first) return;
      const hash = upTo === guard ? guardHash : await this.hashNow(upTo);
      if (await this.hashNow(guard) !== guardHash) throw new Error(`block ${guard} changed during the read`);
      if (anchor && upTo <= anchor.block) return; // nothing new to store (a repeated cycle or a node slightly behind)
      const rows = pending.filter(r => r.blockNumber <= upTo).map((r): StoredTransfer => ({
        block: r.blockNumber, logIndex: r.logIndex, txIndex: r.transactionIndex, blockHash: r.blockHash, tx: r.tx, from: r.from, to: r.to, raw: r.rawAmount,
      }));
      expected = store.commit(chain, token, expected, { first, fromMs, anchor: { block: upTo, hash } }, rows, fresh, nowMs);
      anchor = expected.anchor;
      fresh = false;
      pending = pending.filter(r => r.blockNumber > upTo);
    };
    const seen = new Map<string, string>();
    const hashes = new Map<number, string>();
    let size = CHAIN_SPEC[chain].span;
    while (start <= latest) {
      // A chunk answered through dRPC costs one request per 100 blocks: keep chunks small there so a spent budget
      // loses little work (the result does not depend on the chunk size).
      const chunk = this.poolClient?.activeProvider === "drpc" ? Math.min(size, 1_000) : size;
      const end = Math.min(latest, start + chunk - 1);
      const callsBefore = this.calls;
      try {
        pending.push(...this.collectLogs(await this.getLogs(token, start, end), start, end, seen, hashes));
      } catch (error) {
        if (this.isRangeError(error) && chunk > 1) {
          size = Math.ceil(chunk / 2); // node limit on results per call: smaller chunks, same blocks
          continue;
        }
        await commit().catch(() => undefined); // keep what was read; the chunk's own error is the one to report
        throw error;
      }
      done = progress.reached = end;
      start = end + 1;
      // Another chunk like this one and a commit (2 requests) must still fit the budget, else commit now.
      const lastCall = this.budget - this.calls < this.calls - callsBefore + 2;
      if (++uncommitted >= INCREMENTAL_COMMIT_CHUNKS || lastCall || start > latest) await commit();
      // Too busy to keep: read in full every cycle, exactly as before this store existed.
      if (expected?.overflow) return this.transfers(token, decimals, fromMs, minTokens);
    }
    // 5. Stored rows [first, anchor] (checked to be the state this cycle built on) and this cycle's rows above.
    const stored = anchor && expected ? store.read(chain, token, expected, first, anchor.block) : [];
    const all: RawTransfer[] = [
      ...stored.map((r): RawTransfer => ({
        chain, from: r.from, to: r.to, raw: BigInt(r.raw), blockNumber: r.block, blockHash: r.blockHash,
        transactionIndex: r.txIndex, logIndex: r.logIndex, rawAmount: r.raw, tx: r.tx,
      })),
      ...pending,
    ];
    this.changedBlock = null;
    try {
      return await this.finish(all, decimals, fromMs, minTokens);
    } catch (error) {
      // A stored block the chain does not have: start this token over next cycle. A header that is only missing (a
      // node behind) or a changed block above the anchor (not stored) keeps the stored rows.
      if (this.changedBlock !== null && anchor && this.changedBlock <= anchor.block) store.reset(chain, token, expected);
      throw error;
    }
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
