#!/usr/bin/env node
// PM #95 base-route: altcoin-probe chain reads at production scale, offline (fake chains, local lease broker, simulated
// clock; no network, no keys). Counts every upstream HTTP request by provider and method and prices it with the
// broker's estimate tables (dRPC CU, BlockPI RU; PublicNode in calls).
//
//   node --experimental-strip-types --experimental-transform-types scripts/altcoin-probe-usage-sim.mjs [mode] [cycles] [coins]
//   mode: incremental (default) | full (re-read 24 h every cycle, as before; correct routing); with -pn-down PublicNode
//   is down from cycle 0, with -pn-late from cycle 8 (everything caught up): how much goes to dRPC, how long the share lasts
//   cycles: 15-minute cycles to simulate (default 21, at most 96). `perDay` = the simulated cycles plus the average
//   steady cycle (8–9) for the rest of the 96; exact when cycles = 96.
//   coins: indexes into TOKENS (default all 8). Most of the time goes into reading back up to 113,000 stored transfers
//   per coin and cycle, so run e.g. "0", "1,2" and "3,4,5,6,7" side by side (about a minute each) and add them up:
//   requests of different coins only depend on each other through the daily dRPC share (base coins).
//
// Scenario (8 cases like HK on 2026-12-24: 3 Base, 5 BSC): every case is new at cycle 0 (first fill of 24 h); a worker
// restart at cycle 10 (process state lost, SQLite kept); PublicNode answers HTTP 503 for 30 minutes (cycles 11–12);
// the busiest coin of each chain is replaced by a new one at cycle 14 (another first fill each).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainReader } from "../src/lib/altcoin-probe-chain.ts";
import { openProbeStore, probeDrpcShare } from "../src/lib/altcoin-probe-worker.ts";
import * as pool from "../src/lib/rpc-pool-client.ts";
import { CHAIN_BLOCK_MS, estimatePoolUnits } from "../src/lib/rpc-pool-config.ts";

const mode = process.argv[2] ?? "incremental";
const CYCLES = Math.min(96, Math.max(1, Number(process.argv[3] ?? 21) || 21));
const COINS = (process.argv[4] ?? "0,1,2,3,4,5,6,7").split(",").map(Number);
const DAY = 24 * 3600_000;
const CYCLE = 15 * 60_000;
const START = Date.parse("2026-12-25T00:00:00Z");
const hex = (n) => `0x${n.toString(16)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Block heights at START: Base 200 ms blocks, BSC 450 ms blocks (measured 2026-12-25; real heights, rounded). */
const CHAINS = {
  base: { blockMs: CHAIN_BLOCK_MS.base, headAtStart: 74_990_000 },
  bsc: { blockMs: CHAIN_BLOCK_MS.bsc, headAtStart: 141_300_000 },
};
const headAt = (chain, ms) => CHAINS[chain].headAtStart + Math.floor((ms - START) / CHAINS[chain].blockMs);
const timeOf = (chain, n) => Math.floor((START + (n - CHAINS[chain].headAtStart) * CHAINS[chain].blockMs) / 1000);
/** Deepest Base block read (blocks behind the head), header or getLogs start: checks the window-start search. */
let deepestBase = 0;

// `density`: blocks with a transfer. VVV on Base, 24 h to 2026-12-25 (real PublicNode read): 112,906 transfers, of them
// 29,585 (26.2 %) kept by the trace, in 22,712 blocks (1,136 header batches). The other coins: same shares, less busy.
const KEPT_SHARE = 0.262;
const TOKENS = [
  { chain: "base", density: 0.2 }, { chain: "base", density: 0.09 }, { chain: "base", density: 0.045 },
  { chain: "bsc", density: 0.08 }, { chain: "bsc", density: 0.04 }, { chain: "bsc", density: 0.04 }, { chain: "bsc", density: 0.02 }, { chain: "bsc", density: 0.015 },
].map((t, i) => ({ ...t, address: `0x${(0xa000 + i).toString(16).padStart(40, "0")}`, seed: i + 1 }));
const replacement = (t, k) => ({ ...t, address: `0x${(0xb000 + k).toString(16).padStart(40, "0")}`, seed: 100 + k });

/** Uniform and independent per (block, use, coin): murmur3 finalizer over mixed inputs. */
function rand(n, k, seed) {
  let x = Math.imul(n, 0x9e3779b1) ^ Math.imul(k + 1, 0x85ebca6b) ^ Math.imul(seed + 1, 0xc2b2ae35);
  for (const m of [0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f]) { x ^= x >>> 15; x = Math.imul(x, m); }
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}
const hash = (n) => `0x${n.toString(16).padStart(64, "0")}`;
/** 20 whales move large amounts (KEPT_SHARE of the blocks); the rest is retail among 5,000 addresses. 1.3 logs a block. */
function logsAt(token, n) {
  if (rand(n, 1, token.seed) >= token.density) return [];
  const big = rand(n, 3, token.seed) < KEPT_SHARE;
  const pick = (k) => (big ? rand(n, k, token.seed) * 20 : 20 + rand(n, k, token.seed) * 5000) | 0;
  return Array.from({ length: rand(n, 7, token.seed) < 0.3 ? 2 : 1 }, (_, i) => ({
    address: token.address, topics: [TOPIC, hash(0x1000 + pick(4 + 10 * i)), hash(0x1000 + pick(5 + 10 * i))],
    data: hash(BigInt(Math.floor((big ? 2_000_000 : 50) * (1 + rand(n, 6, token.seed)))) * 10n ** 18n),
    blockNumber: hex(n), blockHash: hash(n), transactionHash: hash(n * 10 + token.seed), transactionIndex: "0x0", logIndex: hex(i),
  }));
}

const tally = new Map(); // provider|method → { calls, units }
const count = (provider, methods) => {
  for (const method of new Set(methods)) {
    const items = methods.filter((m) => m === method);
    const key = `${provider}|${method}${methods.length > 1 ? "(batch)" : ""}`;
    const row = tally.get(key) ?? { calls: 0, items: 0, units: 0 };
    row.calls += methods.length > 1 ? 0 : 1;
    row.items += items.length;
    row.units += estimatePoolUnits(provider, items);
    tally.set(key, row);
  }
  if (methods.length > 1) tally.get(`${provider}|${methods[0]}(batch)`).calls += 1;
};

let nowMs = START;
let publicNodeDown = false;
function upstream(tokens) {
  return async (url, init) => {
    const host = new URL(String(url)).host;
    const provider = host.includes("publicnode") ? "publicnode" : host.includes("drpc") ? "drpc" : host.includes("blockpi") ? "blockpi" : host.includes("ankr") ? "ankr" : host;
    const chain = host.includes("bsc") || url.includes("network=bsc") ? "bsc" : "base";
    const body = JSON.parse(String(init?.body ?? "{}"));
    const list = Array.isArray(body) ? body : [body];
    count(provider, list.map((b) => b.method));
    if (provider === "publicnode" && publicNodeDown) return new Response("unavailable", { status: 503 });
    if (provider === "ankr") return Response.json({ error: "disabled" }, { status: 401 });
    const head = headAt(chain, nowMs);
    for (const b of list) {
      const n = b.method === "eth_getBlockByNumber" ? Number(b.params[0]) : b.method === "eth_getLogs" ? Number(b.params[0].fromBlock) : null;
      if (chain === "base" && n != null) deepestBase = Math.max(deepestBase, head - n);
    }
    const answer = (b) => {
      if (b.method === "eth_blockNumber") return hex(head);
      if (b.method === "eth_getBlockByNumber") {
        const n = Number(b.params[0]);
        return n > head ? null : { number: hex(n), timestamp: hex(timeOf(chain, n)), hash: hash(n) };
      }
      if (b.method === "eth_getLogs") {
        const f = b.params[0];
        const token = tokens.find((t) => t.address === f.address);
        const out = [];
        for (let n = Number(f.fromBlock); n <= Math.min(Number(f.toBlock), head); n++) out.push(...logsAt(token, n));
        return out;
      }
      if (b.method === "eth_call") return b.params[0].data === "0x313ce567" ? hex(18) : `0x${word(10n ** 27n)}`;
      return "0x0";
    };
    if (Array.isArray(body)) return Response.json(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: answer(b) })));
    return Response.json({ jsonrpc: "2.0", id: body.id, result: answer(body) });
  };
}

const dir = mkdtempSync(join(tmpdir(), "probe-usage-sim-"));
const env = {
  HOME: dir, SIGNAL_HUB_RUNTIME_DIR: dir, RPC_POOL_MODE: "local", RPC_LEASE_SECRET: "s".repeat(48),
  DRPC_API_KEY: "drpc_sim_key_000000000000000000000000", RPC_BLOCKPI_BSC_URL: "https://bsc.blockpi.network/v1/rpc/sim",
  RPC_ANKR_BASE_URL: "https://rpc.ankr.com/base/sim", RPC_ANKR_BSC_URL: "https://rpc.ankr.com/bsc/sim", RPC_DRPC_MIN_INTERVAL_MS: "0",
  ALTCOIN_PROBE_INCREMENTAL: mode.startsWith("incremental") ? "1" : "0",
};
pool.setRpcRouteLogSinkForTests(() => {});
let store = openProbeStore(join(dir, "altcoin-probe.sqlite"));
const errors = [];
const started = Date.now();
const requestsOf = () => [...tally.values()].reduce((sum, v) => sum + v.calls, 0);
let complete = 0, maxCoinRequests = 0, lastDrpcCycle = null;
const caughtUp = new Map(); // coin → first cycle with a complete read
const tokens = COINS.map((i) => TOKENS[i]);
const perCycle = [];
try {
  for (let cycle = 0; cycle < CYCLES; cycle++) {
    nowMs = START + cycle * CYCLE;
    writeFileSync(join(dir, "rpc-blockpi.json"), JSON.stringify({ at: nowMs, since: nowMs, today: 0, month: 0, spent: 0, checked: nowMs, remaining: 40_000_000, total: 50_000_000, expires: nowMs + 14 * DAY }));
    if (cycle === 10) {
      store.close(); // worker restart: in-process state gone, SQLite kept
      pool.resetRpcPoolStateForTests();
      pool.setRpcRouteLogSinkForTests(() => {});
      store = openProbeStore(join(dir, "altcoin-probe.sqlite"));
    }
    if (cycle === 14) for (const i of [0, 3]) if (COINS.includes(i)) tokens[COINS.indexOf(i)] = replacement(TOKENS[i], i + 1);
    publicNodeDown = mode.endsWith("pn-down") || (mode.endsWith("pn-late") ? cycle >= 8 : cycle === 11 || cycle === 12);
    const requestsBefore = requestsOf();
    const before = new Map([...tally].map(([k, v]) => [k, v.units]));
    const fetchImpl = upstream(tokens);
    const guard = probeDrpcShare(store, env, () => nowMs);
    for (const token of tokens) {
      const coinBefore = requestsOf();
      const reader = new ChainReader(token.chain, [], fetchImpl, 200, store.headers, env, { paidGuard: guard, clock: () => nowMs });
      try {
        const decimals = await reader.decimals(token.address);
        await reader.rpc("eth_call", [{ to: token.address, data: "0x18160ddd" }, "latest"]);
        const minTokens = 1_000_000;
        if (mode.startsWith("incremental")) await reader.transfersIncremental(token.address, decimals, nowMs - DAY, minTokens, store.scan, nowMs);
        else await reader.transfers(token.address, decimals, nowMs - DAY, minTokens);
        complete++;
        const coin = `${token.chain}:${token.address.slice(-4)}`;
        if (!caughtUp.has(coin)) caughtUp.set(coin, cycle);
      } catch (error) {
        errors.push(`c${cycle} ${token.chain}:${token.address.slice(-4)} ${String(error.message).slice(0, 90)}`);
      } finally {
        await reader.close();
        maxCoinRequests = Math.max(maxCoinRequests, requestsOf() - coinBefore);
      }
    }
    const delta = (provider) => [...tally].filter(([k]) => k.startsWith(provider)).reduce((s, [k, v]) => s + v.units - (before.get(k) ?? 0), 0);
    if (delta("drpc") > 0) lastDrpcCycle = cycle;
    perCycle.push({ cycle, requests: requestsOf() - requestsBefore, publicnode: delta("publicnode"), drpc: delta("drpc"), blockpi: delta("blockpi") });
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

const pick = (from, to) => perCycle.filter((c) => c.cycle >= from && c.cycle <= to);
const avg = (rows, p) => Math.round(rows.reduce((sum, r) => sum + r[p], 0) / Math.max(1, rows.length));
const steady = Object.fromEntries(["requests", "publicnode", "drpc", "blockpi"].map((p) => [p, avg(pick(8, 9), p)]));
const total = (p) => perCycle.reduce((sum, c) => sum + c[p], 0);
/** Check of the generator against the measured VVV day: transfers, kept transfers, blocks with a kept transfer. */
const model = { transfers: 0, kept: 0, keptBlocks: 0 };
for (let n = CHAINS.base.headAtStart - 432_000; n < CHAINS.base.headAtStart; n++) {
  const count = logsAt(TOKENS[0], n).length;
  model.transfers += count;
  if (count && rand(n, 3, TOKENS[0].seed) < KEPT_SHARE) { model.kept += count; model.keptBlocks++; }
}
const byMethod = Object.fromEntries([...tally].map(([k, v]) => [k, v.calls + (v.items !== v.calls ? ` (${v.items} items)` : "")]));
const maxRequests = Math.max(...perCycle.map((c) => c.requests));
console.log(JSON.stringify({
  mode, cycles: CYCLES, coins: COINS, busiestCoinDay: model, seconds: Math.round((Date.now() - started) / 1000),
  units: { publicnode: "calls (a batch counts each header)", drpc: "CU (broker estimate table)", blockpi: "RU (broker estimate table)" },
  simulated: { publicnode: total("publicnode"), drpc: total("drpc"), blockpi: total("blockpi"), byMethod },
  perDay: mode.includes("pn-") ? null : Object.fromEntries(["requests", "publicnode", "drpc", "blockpi"].map((p) => [p, total(p) + steady[p] * (96 - CYCLES)])),
  steadyCycle: mode.includes("pn-") ? null : steady,
  cycleTable: perCycle.map((c) => [c.cycle, c.requests, c.publicnode, c.drpc, c.blockpi].join("/")).join(" "),
  maxCycle: { requests: maxRequests, secondsAt175ms: Math.round(maxRequests * 0.175), maxCoinRequests },
  completeReads: `${complete}/${CYCLES * tokens.length}`, caughtUpAtCycle: Object.fromEntries(caughtUp), lastCycleWithDrpc: lastDrpcCycle,
  deepestBaseRead: deepestBase,
  errors: errors.length, errorSamples: [...new Set(errors.map((e) => e.replace(/^c\d+ /, "").replace(/\d{7,}/g, "N")))].slice(0, 6),
}, null, 1));
