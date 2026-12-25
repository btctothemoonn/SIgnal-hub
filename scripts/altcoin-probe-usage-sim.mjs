#!/usr/bin/env node
// PM #95 base-route: one simulated day of altcoin-probe chain reads at production scale, offline (fake chains, local
// lease broker, simulated clock; no network, no keys). Counts every upstream HTTP request by provider and method and
// prices it with the broker's estimate tables (dRPC CU, BlockPI RU; PublicNode in calls).
//
//   node --experimental-strip-types --experimental-transform-types scripts/altcoin-probe-usage-sim.mjs [mode]
//   mode: incremental (default) | full (re-read 24 h every cycle, as before; correct routing) | incremental-pn-down
//   and full-pn-down (PublicNode down the whole day: how much goes to dRPC)
//
// Scenario (8 cases like HK on 2026-12-24: 3 Base, 5 BSC): 96 cycles of 15 min; every case is new at cycle 0 (first
// fill of 24 h); a worker restart at cycle 48 (process state lost, SQLite kept); PublicNode answers HTTP 503 for 30
// minutes (cycles 64–65); two cases are replaced by new coins (cycles 30 and 70: another first fill each).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainReader } from "../src/lib/altcoin-probe-chain.ts";
import { openProbeStore, probeDrpcShare } from "../src/lib/altcoin-probe-worker.ts";
import * as pool from "../src/lib/rpc-pool-client.ts";
import { CHAIN_BLOCK_MS, estimatePoolUnits } from "../src/lib/rpc-pool-config.ts";

const mode = process.argv[2] ?? "incremental";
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

// Log density per block: VVV on Base had 1,373 transfers in 5,000 blocks (0.27/block, measured 12-24 on HK).
const TOKENS = [
  { chain: "base", density: 0.27 }, { chain: "base", density: 0.12 }, { chain: "base", density: 0.06 },
  { chain: "bsc", density: 0.10 }, { chain: "bsc", density: 0.05 }, { chain: "bsc", density: 0.05 }, { chain: "bsc", density: 0.03 }, { chain: "bsc", density: 0.02 },
].map((t, i) => ({ ...t, address: `0x${(0xa000 + i).toString(16).padStart(40, "0")}`, seed: i + 1 }));
const replacement = (t, k) => ({ ...t, address: `0x${(0xb000 + k).toString(16).padStart(40, "0")}`, seed: 100 + k });

function rand(n, k, seed) {
  let x = (n * 2654435761 + k * 40503 + seed * 97) >>> 0;
  x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5;
  return (x >>> 0) / 4294967296;
}
/** 20 whales move large amounts (2 % of transfers); the rest is retail among 5,000 addresses. */
function logsAt(token, n) {
  if (rand(n, 1, token.seed) >= token.density) return [];
  const big = rand(n, 3, token.seed) < 0.02;
  const pick = (k) => (big ? rand(n, k, token.seed) * 20 : 20 + rand(n, k, token.seed) * 5000) | 0;
  const from = pick(4), to = pick(5);
  const amount = BigInt(Math.floor((big ? 2_000_000 : 50) * (1 + rand(n, 6, token.seed)))) * 10n ** 18n;
  return [{
    address: token.address, topics: [TOPIC, `0x${word(0x1000 + from)}`, `0x${word(0x1000 + to)}`], data: `0x${amount.toString(16).padStart(64, "0")}`,
    blockNumber: hex(n), blockHash: `0x${word(n)}`, transactionHash: `0x${word(n * 10 + token.seed)}`, transactionIndex: "0x0", logIndex: hex(token.seed),
  }];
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
        return n > head ? null : { number: hex(n), timestamp: hex(timeOf(chain, n)), hash: `0x${word(n)}` };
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
const tokens = [...TOKENS];
const perCycle = [];
try {
  for (let cycle = 0; cycle < 96; cycle++) {
    nowMs = START + cycle * CYCLE;
    writeFileSync(join(dir, "rpc-blockpi.json"), JSON.stringify({ at: nowMs, since: nowMs, today: 0, month: 0, spent: 0, checked: nowMs, remaining: 40_000_000, total: 50_000_000, expires: nowMs + 14 * DAY }));
    if (cycle === 48) {
      store.close(); // worker restart: in-process state gone, SQLite kept
      pool.resetRpcPoolStateForTests();
      pool.setRpcRouteLogSinkForTests(() => {});
      store = openProbeStore(join(dir, "altcoin-probe.sqlite"));
    }
    if (cycle === 30) tokens[0] = replacement(tokens[0], 1);
    if (cycle === 70) tokens[3] = replacement(tokens[3], 2);
    publicNodeDown = mode.endsWith("pn-down") || cycle === 64 || cycle === 65;
    const before = new Map([...tally].map(([k, v]) => [k, v.units]));
    const fetchImpl = upstream(tokens);
    const guard = probeDrpcShare(store, env, () => nowMs);
    for (const token of tokens) {
      const reader = new ChainReader(token.chain, [], fetchImpl, 200, store.headers, env, { paidGuard: guard, clock: () => nowMs });
      try {
        const decimals = await reader.decimals(token.address);
        await reader.rpc("eth_call", [{ to: token.address, data: "0x18160ddd" }, "latest"]);
        const minTokens = 1_000_000;
        if (mode.startsWith("incremental")) await reader.transfersIncremental(token.address, decimals, nowMs - DAY, minTokens, store.scan, nowMs);
        else await reader.transfers(token.address, decimals, nowMs - DAY, minTokens);
      } catch (error) {
        errors.push(`c${cycle} ${token.chain}:${token.address.slice(-4)} ${String(error.message).slice(0, 90)}`);
      } finally {
        await reader.close();
      }
    }
    const delta = (provider) => [...tally].filter(([k]) => k.startsWith(provider)).reduce((s, [k, v]) => s + v.units - (before.get(k) ?? 0), 0);
    perCycle.push({ cycle, publicnode: delta("publicnode"), drpc: delta("drpc"), blockpi: delta("blockpi") });
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

const byProvider = {};
for (const [key, v] of tally) {
  const [provider, method] = key.split("|");
  byProvider[provider] ??= { requests: 0, items: 0, units: 0, methods: {} };
  byProvider[provider].requests += v.calls;
  byProvider[provider].items += v.items;
  byProvider[provider].units += v.units;
  byProvider[provider].methods[method] = v.calls + (v.items !== v.calls ? ` (${v.items} items)` : "");
}
const pick = (from, to) => perCycle.filter((c) => c.cycle >= from && c.cycle <= to);
const avg = (rows, p) => Math.round(rows.reduce((s, r) => s + r[p], 0) / Math.max(1, rows.length));
console.log(JSON.stringify({
  mode,
  perDay: byProvider,
  units: { publicnode: "calls", drpc: "CU (broker estimate table)", blockpi: "RU (broker estimate table)", ankr: "Credits" },
  cycles: {
    firstFill: perCycle[0],
    steadyAvg: { publicnode: avg(pick(2, 29), "publicnode"), drpc: avg(pick(2, 29), "drpc"), blockpi: avg(pick(2, 29), "blockpi") },
    newCase30: perCycle[30], restart48: perCycle[48], outage64: perCycle[64], outage65: perCycle[65], after66: perCycle[66], newCase70: perCycle[70],
  },
  deepestBaseRead: deepestBase,
  errors: errors.length, errorSamples: [...new Set(errors.map((e) => e.replace(/^c\d+ /, "")))].slice(0, 6),
}, null, 1));
