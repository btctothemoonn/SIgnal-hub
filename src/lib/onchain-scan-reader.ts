// Incremental Transfer reader: one merged eth_getLogs per span for every scanned contract on a chain, only blocks
// after the stored cursor, never past head − confirmations. Each span's logs and the cursor move are one SQLite
// transaction, so an interrupted run resumes at the first unread block: nothing is skipped and nothing counted twice.
// The first run stores its starting cursor BEFORE the first getLogs, so a failure there cannot move the start later.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { CHAIN_SPECS } from "./onchain-scan-config.ts";
import { ScanBudgetError } from "./onchain-scan-meter.ts";
import { RpcError, type RpcReader } from "./onchain-scan-rpc.ts";
import type { ScanStore, StoredLog } from "./onchain-scan-store.ts";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

type RawLog = {
  address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string;
  transactionIndex: string; logIndex: string; removed?: boolean; blockTimestamp?: string;
};

export type ScanContract = { address: string; decimals: number; symbol: string };

export type ScanResult = {
  chain: ProbeChain;
  head: number;
  target: number;
  fromBlock: number | null;
  toBlock: number | null;
  spans: number;
  logs: number;
  added: number;
  /** Blocks still unread after this run (caught up on the next runs). */
  behind: number;
  exactTimes: number;
  interpolatedTimes: number;
  spanSize: number;
};

const hex = (n: number) => `0x${n.toString(16)}`;
const HASH = /^0x[0-9a-f]{64}$/i;
const QTY = /^0x[0-9a-f]+$/i;

/** A node refusing the size of a range (not a rate limit): halve the span and retry. */
export function isRangeError(error: unknown) {
  return error instanceof RpcError && error.kind === "range";
}

/** Successful spans in a row before a halved span is doubled again (towards the configured size). */
export const SPAN_RECOVERY_RUNS = 10;

function amountOf(raw: bigint, decimals: number) {
  const scale = BigInt(10) ** BigInt(decimals);
  return Number(raw / scale) + Number(raw % scale) / Number(scale);
}

/** Linear time between two known (block, ms) anchors; without a lower anchor, the chain's typical block time. */
export function interpolate(block: number, lower: { block: number; atMs: number } | null, upper: { block: number; atMs: number }, typicalBlockMs: number) {
  if (block >= upper.block) return upper.atMs;
  if (!lower || lower.block >= upper.block || block <= lower.block) return upper.atMs - (upper.block - block) * typicalBlockMs;
  return Math.round(lower.atMs + ((block - lower.block) * (upper.atMs - lower.atMs)) / (upper.block - lower.block));
}

export async function scanChain(input: {
  chain: ProbeChain;
  store: ScanStore;
  reader: RpcReader;
  contracts: readonly ScanContract[];
  nowMs: number;
  /** Per contract: transfers at or above this many tokens get an exact block time (header lookup) when the log has none. */
  exactMinTokens: ReadonlyMap<string, number>;
  /** Header lookups still allowed today. */
  headersLeft: () => number;
  /** Called (once per span) when exact times were wanted but the daily header cap left none. */
  onHeaderCap?: () => void;
  /** First run only: blocks to read back from the head. */
  backfillBlocks: number;
  catchupBlocks?: number;
  /** Overrides for replays and tests. */
  stopAt?: number;
  maxSpans?: number;
}): Promise<ScanResult> {
  const { chain, store, reader } = input;
  const spec = CHAIN_SPECS[chain];
  const byAddress = new Map(input.contracts.map((c) => [c.address.toLowerCase(), c]));
  const head = await reader.latest();
  const target = Math.min(input.stopAt ?? Number.MAX_SAFE_INTEGER, head - spec.confirmations);
  /** Estimated time of a block from the head (used only when no exact anchor is known). */
  const estimate = (block: number) => input.nowMs - (head - block) * spec.typicalBlockMs;
  let cursor = store.cursor(chain);
  // Persist the initial historical range before the first RPC span. Replays supply stopAt
  // on every step. A resumed scanner more than two polling intervals behind is catching up.
  if (!cursor || input.stopAt !== undefined || (input.catchupBlocks && target - cursor.block > input.catchupBlocks)) {
    const key = `backfillThrough:${chain}`;
    store.setMeta(key, String(Math.max(target, Number(store.meta(key) ?? -1))));
  }
  if (!cursor) {
    // Persist the start first: whatever fails next, the following run continues from exactly here.
    const start = Math.max(0, target - input.backfillBlocks) - 1;
    store.commitSpan(chain, [], { block: start, hash: null, atMs: estimate(start), atExact: false }, input.nowMs);
    if (start >= 0 && input.headersLeft() > 0) {
      try {
        const header = await reader.rpc<{ number: string; timestamp: string; hash: string } | null>("eth_getBlockByNumber", [hex(start), false]);
        if (header && Number(header.number) === start && QTY.test(header.timestamp)) {
          store.commitSpan(chain, [], { block: start, hash: HASH.test(header.hash) ? header.hash.toLowerCase() : null, atMs: Number(header.timestamp) * 1000, atExact: true }, input.nowMs);
        }
      } catch (error) {
        if (error instanceof ScanBudgetError && error.code !== "header_cap") throw error;
        // Without the header the estimate stays; times are refined by the first exact header or log time.
      }
    }
    cursor = store.cursor(chain)!;
  }
  let span = Number(store.meta(`span:${chain}`) ?? spec.span) || spec.span;
  const result: ScanResult = { chain, head, target, fromBlock: null, toBlock: null, spans: 0, logs: 0, added: 0, behind: 0, exactTimes: 0, interpolatedTimes: 0, spanSize: span };
  let anchor: { block: number; atMs: number } | null = cursor.atMs !== null && cursor.atExact ? { block: cursor.block, atMs: cursor.atMs } : null;
  let from = cursor.block + 1;
  const maxSpans = input.maxSpans ?? spec.maxSpansPerRun;
  while (from <= target && result.spans < maxSpans) {
    const to = Math.min(target, from + span - 1);
    let raw: RawLog[];
    try {
      raw = await reader.rpc<RawLog[]>("eth_getLogs", [{ address: [...byAddress.keys()], topics: [TRANSFER_TOPIC], fromBlock: hex(from), toBlock: hex(to) }], Array.isArray);
    } catch (error) {
      if (isRangeError(error) && span > 10) {
        span = Math.max(10, Math.floor(span / 2));
        store.setMeta(`span:${chain}`, String(span));
        store.setMeta(`spanOk:${chain}`, "0");
        continue;
      }
      throw error;
    }
    result.spans++;
    if (!Array.isArray(raw)) throw new Error(`${chain} eth_getLogs returned no list`);
    const parsed: (Omit<StoredLog, "atMs" | "atExact"> & { ts: number | null })[] = [];
    const seen = new Map<string, string>();
    for (const log of raw) {
      if (log.removed || log.topics?.[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3 || !log.data || log.data === "0x") continue;
      const contract = byAddress.get(log.address?.toLowerCase());
      if (!contract) continue;
      const block = Number(log.blockNumber), logIndex = Number(log.logIndex);
      if (!HASH.test(log.transactionHash) || !HASH.test(log.blockHash) || !QTY.test(log.transactionIndex) || !QTY.test(log.logIndex)
          || !Number.isSafeInteger(block) || block < from || block > to) throw new Error(`${chain} invalid transfer log`);
      const blockHash = log.blockHash.toLowerCase();
      const prior = seen.get(String(block));
      if (prior && prior !== blockHash) throw new Error(`${chain} inconsistent block hashes at ${block}`);
      seen.set(String(block), blockHash);
      const value = BigInt(log.data.length > 66 ? log.data.slice(0, 66) : log.data);
      if (value === BigInt(0)) continue;
      const fromAddr = `0x${log.topics[1].slice(-40)}`.toLowerCase(), toAddr = `0x${log.topics[2].slice(-40)}`.toLowerCase();
      if (fromAddr === toAddr) continue;
      const ts = log.blockTimestamp && QTY.test(log.blockTimestamp) ? Number(log.blockTimestamp) * 1000 : null;
      parsed.push({
        chain, contract: contract.address.toLowerCase(), tx: log.transactionHash.toLowerCase(), logIndex, blockNumber: block, blockHash,
        transactionIndex: Number(log.transactionIndex), from: fromAddr, to: toAddr, rawAmount: value.toString(),
        amount: amountOf(value, contract.decimals), decimals: contract.decimals, ts,
      });
    }
    // Times: the log's own blockTimestamp when the node returns it; otherwise exact headers for large transfers (capped
    // per day) and interpolation between the span's two anchor headers for the rest.
    const needTimes = parsed.some((p) => p.ts === null);
    let upper: { block: number; atMs: number } | null = null;
    const exact = new Map<number, number>();
    for (const p of parsed) if (p.ts !== null) exact.set(p.blockNumber, p.ts);
    if (needTimes) {
      const want = new Set<number>([to]);
      for (const p of parsed) {
        if (p.ts !== null) continue;
        const min = input.exactMinTokens.get(p.contract);
        if (min !== undefined && p.amount >= min) want.add(p.blockNumber);
      }
      for (const block of [...want].sort((a, b) => b - a)) {
        if (exact.has(block)) continue;
        if (input.headersLeft() <= 0) { input.onHeaderCap?.(); break; }
        try {
          const header = await reader.rpc<{ number: string; timestamp: string; hash: string } | null>("eth_getBlockByNumber", [hex(block), false]);
          if (header && Number(header.number) === block && QTY.test(header.timestamp)) exact.set(block, Number(header.timestamp) * 1000);
        } catch (error) {
          if (!(error instanceof ScanBudgetError) || error.code !== "header_cap") throw error;
          break;
        }
      }
      upper = exact.has(to) ? { block: to, atMs: exact.get(to)! } : { block: to, atMs: anchor ? anchor.atMs + (to - anchor.block) * spec.typicalBlockMs : estimate(to) };
    }
    const logs: StoredLog[] = parsed.map(({ ts, ...p }) => {
      const known = ts ?? exact.get(p.blockNumber);
      if (known !== undefined) result.exactTimes++; else result.interpolatedTimes++;
      return { ...p, atMs: known ?? interpolate(p.blockNumber, anchor, upper!, spec.typicalBlockMs), atExact: known !== undefined };
    });
    // Newest exact time in this span (header of `to`, or the latest log that carried its block time) anchors the next.
    let nextAnchor: { block: number; atMs: number } | null = null;
    for (const [block, atMs] of exact) if (!nextAnchor || block > nextAnchor.block) nextAnchor = { block, atMs };
    const cursorAt = exact.has(to)
      ? { atMs: exact.get(to)!, atExact: true }
      : { atMs: nextAnchor ? nextAnchor.atMs + (to - nextAnchor.block) * spec.typicalBlockMs : anchor ? anchor.atMs + (to - anchor.block) * spec.typicalBlockMs : estimate(to), atExact: false };
    result.added += store.commitSpan(chain, logs, { block: to, hash: null, ...cursorAt }, input.nowMs);
    result.logs += logs.length;
    result.fromBlock ??= from;
    result.toBlock = to;
    if (nextAnchor) anchor = nextAnchor;
    // A halved span grows back after a run of successes (a temporary node limit is not kept forever).
    if (span < spec.span) {
      const ok = Number(store.meta(`spanOk:${chain}`) ?? 0) + 1;
      if (ok >= SPAN_RECOVERY_RUNS) { span = Math.min(spec.span, span * 2); store.setMeta(`span:${chain}`, String(span)); store.setMeta(`spanOk:${chain}`, "0"); }
      else store.setMeta(`spanOk:${chain}`, String(ok));
    }
    from = to + 1;
  }
  result.behind = Math.max(0, target - (from - 1));
  result.spanSize = span;
  return result;
}
