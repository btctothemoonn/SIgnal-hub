// Replay a historical block range through the live scanner, step by step at the chain's scan cadence, so the 72h
// ledgers evolve exactly as they would have live. Used by scripts/onchain-scan-replay.mjs (public nodes) and by the
// acceptance test (recorded responses of that same run). Every request, the start header and every retry included,
// goes through the meter; the returned usage covers ALL simulated UTC days of the range, not only the last one.
// Budget: the simulated meter has no caps only on a free public node or offline (recorded responses). On any other
// node (custom URL, Alchemy) every request must also pass `budget`, the production meter (real clock, production DB),
// so a replay can never spend past the daily or monthly cap.
import type { DatabaseSync } from "node:sqlite";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { EnvLike } from "./important-push-types.ts";
import { CHAIN_SPECS, chainIntervalMs, isFreeRpc, scanBudget, scanRpc } from "./onchain-scan-config.ts";
import { RpcMeter, usageBetween } from "./onchain-scan-meter.ts";
import { readerFor, scanAndDetect, type ChainTick } from "./onchain-scan-runner.ts";
import type { FetchLike } from "./onchain-scan-rpc.ts";
import { utcDay, type ScanStore } from "./onchain-scan-store.ts";

export async function replayRange(input: {
  chain: ProbeChain; fromBlock: number; toBlock: number; prices: Record<string, number>;
  store: ScanStore; labelDb: DatabaseSync; fetchImpl: FetchLike; env: EnvLike;
  /** Responses served from a recording (no network). */
  offline?: boolean;
  /** Production meter; required unless the node is free or the replay is offline. */
  budget?: RpcMeter;
  /** Blocks per step; default = the chain's scan interval. */
  stepBlocks?: number;
  onStep?: (tick: ChainTick, nowMs: number) => void;
}) {
  const { chain, store } = input;
  // PM #95 R1: a replay always reads the node it names (public node, recording or ONCHAIN_SCAN_<CHAIN>_RPC under the
  // budget below), never the shared RPC pool: it has no end-of-run lease release and is billed by its own meter.
  const env: EnvLike = { ...input.env, RPC_POOL_MODE: "off" };
  input = { ...input, env };
  const spec = CHAIN_SPECS[chain];
  let nowMs = 0;
  const free = input.offline === true || isFreeRpc(scanRpc(chain, input.env).url);
  if (!free && !input.budget) throw new Error("replay on a custom or paid node needs the production budget (budget meter)");
  const meter = new RpcMeter(store, { ...scanBudget(input.env), dailyCu: 1e12, monthlyCu: 1e13 }, () => nowMs, free ? {} : { parent: input.budget });
  const { reader } = readerFor(chain, input.env, input.fetchImpl, meter);
  // The start header is fetched before the simulated clock exists; it is billed to the first simulated day below.
  const header = await reader.rpc<{ timestamp: string; hash: string }>("eth_getBlockByNumber", [`0x${(input.fromBlock - 1).toString(16)}`, false]);
  const startMs = Number(header.timestamp) * 1000;
  store.db.prepare("UPDATE rpc_usage SET day=? WHERE day=?").run(utcDay(startMs), utcDay(0));
  nowMs = startMs;
  if (!store.cursor(chain)) store.commitSpan(chain, [], { block: input.fromBlock - 1, hash: header.hash ?? null, atMs: startMs, atExact: true }, nowMs);
  const step = input.stepBlocks ?? Math.max(1, Math.round(chainIntervalMs(chain, input.env) / spec.typicalBlockMs));
  let last: ChainTick | null = null;
  let steps = 0;
  for (let end = Math.min(input.toBlock, input.fromBlock + step - 1); ; end = Math.min(input.toBlock, end + step)) {
    nowMs = startMs + (end - input.fromBlock + 1) * spec.typicalBlockMs;
    last = await scanAndDetect({ chain, env: input.env, fetchImpl: input.fetchImpl, store, meter, labelDb: input.labelDb, nowMs, stopAt: end, maxSpans: 1_000, prices: input.prices });
    steps++;
    input.onStep?.(last, nowMs);
    if (end >= input.toBlock) break;
  }
  return { steps, startMs, endMs: nowMs, last, usage: usageBetween(store, utcDay(startMs), utcDay(nowMs)), today: meter.status() };
}
