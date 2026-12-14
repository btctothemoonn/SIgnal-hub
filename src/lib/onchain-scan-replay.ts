// Replay a historical block range through the live scanner, step by step at the chain's scan cadence, so the 24h
// detection window and the 72h ledgers evolve exactly as they would have live. Used by scripts/onchain-scan-replay.mjs
// (public nodes) and by the acceptance test (recorded responses of that same run).
import type { DatabaseSync } from "node:sqlite";
import { ChainReader, type FetchLike } from "./altcoin-probe-chain.ts";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { EnvLike } from "./important-push-types.ts";
import { CHAIN_SPECS, chainIntervalMs, scanBudget, scanRpc } from "./onchain-scan-config.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { scanAndDetect, type ChainTick } from "./onchain-scan-runner.ts";
import type { ScanStore } from "./onchain-scan-store.ts";

export async function replayRange(input: {
  chain: ProbeChain; fromBlock: number; toBlock: number; prices: Record<string, number>;
  store: ScanStore; labelDb: DatabaseSync; fetchImpl: FetchLike; env: EnvLike;
  /** Blocks per step; default = the chain's scan interval. */
  stepBlocks?: number;
  onStep?: (tick: ChainTick, nowMs: number) => void;
}) {
  const { chain, store } = input;
  const spec = CHAIN_SPECS[chain];
  const header = await new ChainReader(chain, [scanRpc(chain, input.env).url], input.fetchImpl, 10)
    .rpc<{ timestamp: string }>("eth_getBlockByNumber", [`0x${input.fromBlock.toString(16)}`, false]);
  const startMs = Number(header.timestamp) * 1000;
  let nowMs = startMs;
  const meter = new RpcMeter(store, scanBudget(input.env), () => nowMs);
  if (!store.cursor(chain)) store.commitSpan(chain, [], { block: input.fromBlock - 1, hash: null, atMs: startMs - spec.typicalBlockMs }, nowMs);
  const step = input.stepBlocks ?? Math.max(1, Math.round(chainIntervalMs(chain, input.env) / spec.typicalBlockMs));
  let last: ChainTick | null = null;
  let steps = 0;
  for (let end = Math.min(input.toBlock, input.fromBlock + step - 1); ; end = Math.min(input.toBlock, end + step)) {
    nowMs = startMs + (end - input.fromBlock) * spec.typicalBlockMs;
    last = await scanAndDetect({ chain, env: input.env, fetchImpl: input.fetchImpl, store, meter, labelDb: input.labelDb, nowMs, stopAt: end, maxSpans: 1_000, prices: input.prices });
    steps++;
    input.onStep?.(last, nowMs);
    if (end >= input.toBlock) break;
  }
  return { steps, startMs, endMs: nowMs, last, usage: meter.status() };
}
