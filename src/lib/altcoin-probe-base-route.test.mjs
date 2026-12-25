// PM #95 base-route (pm-102 report §3.7): altcoin-probe's Base 24 h reads went to the paid archive route (dRPC → Ankr)
// although PublicNode answers them, and every case re-read 24 h every 15 minutes. Cause (PM, 2026-12-25, real data):
// Base makes a block every 200 ms, the code assumed 2 s, so the 7-day live window was 302,400 blocks (16.8 h) and the
// window-start search (stepping 43,200 → 129,600 → 302,400 → 648,000 blocks back) left the live window on its 4th
// probe. Part 1: one block-time definition (200 ms), a 3,024,000-block live window, a window-start search that measures
// the chain's pace and stays on the live route; reads that leave it are logged with fixed fields. Part 2: transfers are
// read incrementally (new blocks only) with the same result as a full re-read.
// New exports are read through namespace imports so this file also runs (and fails) against the pre-fix code.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as chainMod from "./altcoin-probe-chain.ts";
import * as worker from "./altcoin-probe-worker.ts";
import * as broker from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import * as pool from "./rpc-pool-client.ts";

const { ChainReader } = chainMod;
const { openRpcLeaseDb } = broker;
const { RpcPoolClient } = pool;

const SECRET = "rpc-base-route-secret-0123456789abcdef0123456789ab";
const TOKEN = "0x" + "ab".repeat(20);
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n) => `0x${n.toString(16)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const BASE_HEAD = 75_000_000; // Base height (late 2026)
const ETH_HEAD = 26_683_405;
const BASE_BLOCK_MS = 200; // measured 2026-12-25: 432,000 Base blocks = 86,400 s

function setup(t, extraEnv = {}) {
  pool.resetRpcPoolStateForTests?.();
  pool.resetP0DegradedBudgetForTests?.();
  const dir = mkdtempSync(join(tmpdir(), "base-route-"));
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    pool.resetRpcPoolStateForTests?.();
  });
  const env = {
    HOME: dir,
    SIGNAL_HUB_RUNTIME_DIR: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: SECRET,
    DRPC_API_KEY: "drpc_fake_key_for_base_route_tests_1",
    RPC_ANKR_ETH_URL: "https://rpc.ankr.com/eth/disabled_ankr_key_0123456789",
    RPC_ANKR_BASE_URL: "https://rpc.ankr.com/base/disabled_ankr_key_0123456789",
    RPC_ANKR_BSC_URL: "",
    RPC_DRPC_MIN_INTERVAL_MS: "0",
    ...extraEnv,
  };
  return { dir, db, env };
}

function hostOf(url) {
  const h = new URL(String(url)).host;
  for (const p of ["publicnode", "drpc", "ankr", "blockpi"]) if (h.includes(p)) return p;
  return h;
}

const ok = (result, id = 1) => Response.json({ jsonrpc: "2.0", id, result });
const rpcError = (code, message, status = 200) => Response.json({ jsonrpc: "2.0", id: 1, error: { code, message } }, { status });

/** A chain whose block `n` has the timestamp `timeOfMs(n)` (ms), answering heads, headers (single and batch), empty logs. */
function timedChain(head, timeOfMs) {
  const header = (n) => (n > head || n < 0 ? null : { number: hex(n), timestamp: hex(Math.floor(timeOfMs(n) / 1000)), hash: `0x${word(n)}` });
  return (body) => {
    if (Array.isArray(body)) return Response.json(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: header(Number(b.params[0])) })));
    if (body.method === "eth_blockNumber") return ok(hex(head));
    if (body.method === "eth_getBlockByNumber") return ok(header(Number(body.params[0])));
    if (body.method === "eth_getLogs") return ok([]);
    return ok("0x12");
  };
}
/** Base as it is: 200 ms blocks ending at `head` now. */
const baseChain = (head, nowMs = Date.now()) => timedChain(head, (n) => nowMs - (head - n) * BASE_BLOCK_MS);

function upstream(handlers) {
  const hits = [];
  const fetchImpl = async (url, init) => {
    const provider = hostOf(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    hits.push({ provider, method: Array.isArray(body) ? "batch" : body.method, params: body.params });
    const handler = handlers[provider];
    if (!handler) throw new Error(`unexpected provider ${provider}`);
    return handler(body, hits);
  };
  return { hits, fetchImpl, providers: () => [...new Set(hits.map((h) => h.provider))] };
}

/** Deepest block a run asked for (header or getLogs start), as blocks behind `head`. */
const deepest = (hits, head) => Math.max(0, ...hits.flatMap((h) => {
  if (h.method === "eth_getBlockByNumber") return [head - Number(h.params[0])];
  if (h.method === "eth_getLogs") return [head - Number(h.params[0].fromBlock)];
  return [];
}));

// ── Part 1: routing ──

test("Base at 200 ms blocks: a 24 h read (432,000 blocks; full and incremental) stays on PublicNode from start to end", async (t) => {
  const { env } = setup(t);
  const nowMs = Date.now();
  const up = upstream({ publicnode: baseChain(BASE_HEAD, nowMs), drpc: baseChain(BASE_HEAD, nowMs), ankr: () => new Response("", { status: 401 }) });
  const records = [];
  pool.setRpcRouteLogSinkForTests?.((r) => records.push(r));
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  for (const mode of ["full", "incremental"]) {
    const reader = new ChainReader("base", [], up.fetchImpl, 200, store.headers, env);
    try {
      const got = mode === "full"
        ? await reader.transfers(TOKEN, 18, nowMs - DAY, 1)
        : await reader.transfersIncremental(TOKEN, 18, nowMs - DAY, 1, store.scan, nowMs);
      assert.deepEqual(got, []);
    } finally {
      await reader.close();
    }
  }
  assert.deepEqual(up.providers(), ["publicnode"], "no read went to dRPC or Ankr");
  assert.deepEqual(records, [], "no read left the live route");
  const logs = up.hits.filter((h) => h.method === "eth_getLogs");
  const window = DAY / BASE_BLOCK_MS;
  assert.ok(logs.length >= 2 * Math.ceil(window / 5_000), `${logs.length} getLogs`);
  // The window starts 432,000 blocks back (24 h) and no probe went further than 6 % past it.
  assert.ok(logs.some((h) => Math.abs(BASE_HEAD - Number(h.params[0].fromBlock) - window) <= 5), "window start found");
  assert.ok(deepest(up.hits, BASE_HEAD) <= window * 1.06, `deepest read ${deepest(up.hits, BASE_HEAD)} blocks back`);
});

test("the window start is found from the chain's own timestamps for any block interval, with few header reads and no probe far past it", async () => {
  const nowMs = Date.parse("2026-12-25T08:00:00Z");
  const head = 50_000_000;
  const uniform = (ms) => (n) => nowMs - (head - n) * ms;
  // Base before and after its block time change: 2 s blocks until 12 h ago, 200 ms since.
  const switched = (n) => {
    const fast = (12 * 3600_000) / 200;
    return head - n <= fast ? nowMs - (head - n) * 200 : nowMs - 12 * 3600_000 - (head - n - fast) * 2000;
  };
  const cases = [
    ["base", "200 ms", uniform(200), 1.06], ["base", "100 ms (faster than assumed)", uniform(100), 1.06],
    ["base", "2 s (slower than assumed)", uniform(2000), 1.06], ["base", "2 s → 200 ms 12 h ago", switched, null],
    ["bsc", "450 ms", uniform(450), null], ["ethereum", "12 s", uniform(12_000), 1.06],
  ];
  for (const [chain, label, timeOfMs, depthBound] of cases) {
    for (const hours of [1, 24, 30]) {
      const up = upstream({ "x.invalid": timedChain(head, timeOfMs) });
      const reader = new ChainReader(chain, ["https://x.invalid"], up.fetchImpl, 200, undefined, {});
      const ms = nowMs - hours * 3600_000;
      const got = await reader.blockAt(ms, head, nowMs);
      // Reference: the first block whose (second-resolution) timestamp is at or after `ms`.
      let lo = 0, hi = head;
      while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (Math.floor(timeOfMs(mid) / 1000) * 1000 >= ms) hi = mid; else lo = mid + 1; }
      assert.equal(got, lo, `${chain} ${label} ${hours} h`);
      assert.ok(up.hits.length <= 30, `${chain} ${label} ${hours} h: ${up.hits.length} header reads`);
      // At most 6 % past the answer, or the first pace sample (one hour at the typical interval) when that is further.
      const sample = 3_600_000 / { base: 200, bsc: 450, ethereum: 12_000 }[chain];
      if (depthBound) assert.ok(deepest(up.hits, head) <= Math.max((head - lo) * depthBound + 64, sample), `${chain} ${label} ${hours} h: probed ${deepest(up.hits, head)} for ${head - lo}`);
    }
  }
});

test("a window older than the live window: the search reaches the live floor on PublicNode first and only then goes to the archive route", async (t) => {
  // The live window set to 302,400 blocks (as before the fix): a 24 h window (432,000) is genuinely historical.
  const { env } = setup(t, { RPC_LIVE_WINDOW_BASE_LOGS: "302400", RPC_LIVE_WINDOW_BASE_STATE: "302400" });
  const nowMs = Date.now();
  const up = upstream({ publicnode: baseChain(BASE_HEAD, nowMs), drpc: baseChain(BASE_HEAD, nowMs), ankr: () => new Response("", { status: 401 }) });
  const reader = new ChainReader("base", [], up.fetchImpl, 200, undefined, env);
  try {
    const latest = await reader.latest();
    const first = await reader.blockAt(nowMs - DAY, latest, await reader.blockTime(latest));
    assert.ok(Math.abs(BASE_HEAD - first - DAY / BASE_BLOCK_MS) <= 5, `window start ${BASE_HEAD - first} blocks back`); // 5 blocks a second
  } finally {
    await reader.close();
  }
  const firstArchive = up.hits.findIndex((h) => h.provider !== "publicnode");
  assert.ok(firstArchive > 0, "older blocks were read on the archive route");
  assert.ok(up.hits.slice(0, firstArchive).some((h) => h.method === "eth_getBlockByNumber" && BASE_HEAD - Number(h.params[0]) === 302_400), "the live floor was probed on PublicNode first");
  assert.ok(up.hits.slice(firstArchive).every((h) => h.provider === "drpc" && BASE_HEAD - Number(h.params[0]) > 302_400), "only blocks past the live window left PublicNode");
});

test("routing records: an old read (age) and a PublicNode history answer move to the archive route, logged with fixed fields only and rate limited", async (t) => {
  const { env, db, dir } = setup(t);
  let nowMs = Date.parse("2026-12-25T00:00:00Z");
  const clock = () => nowMs;
  const records = [];
  pool.setRpcRouteLogSinkForTests((r) => records.push(r));
  const leaseClient = new RpcLeaseClient({ clientId: "altcoin-probe", env, localDb: db, runtimeRoot: dir, clock });
  // Base: 3,100,000 blocks back is past the 3,024,000-block (7 day) live window.
  const up = upstream({ publicnode: baseChain(BASE_HEAD, nowMs), drpc: baseChain(BASE_HEAD, nowMs), ankr: () => new Response("", { status: 401 }) });
  const client = new RpcPoolClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", env, fetchImpl: up.fetchImpl, leaseClient, clock });
  t.after(() => client.release());
  await client.latest();
  await client.rpc("eth_getBlockByNumber", [hex(BASE_HEAD - 3_000_000), false]);
  assert.equal(up.hits.at(-1).provider, "publicnode", "inside the live window");
  for (let i = 0; i < 3; i++) await client.rpc("eth_getBlockByNumber", [hex(BASE_HEAD - 3_100_000 - i), false]);
  assert.equal(up.hits.at(-1).provider, "drpc");
  nowMs += 10 * 60_000;
  await client.rpc("eth_getBlockByNumber", [hex(BASE_HEAD - 3_200_000), false]);
  // Ethereum: PublicNode refuses a block inside its log window as history ("missing trie node"): archive route.
  const eth = (body) => (body.method === "eth_blockNumber" ? ok(hex(ETH_HEAD)) : ok({ number: body.params?.[0], timestamp: "0x1", hash: `0x${word(1)}` }));
  const upEth = upstream({
    publicnode: (body) => (body.method === "eth_getBlockByNumber" ? rpcError(-32000, "missing trie node abc https://leak.example/key") : eth(body)),
    drpc: eth,
    ankr: () => new Response("", { status: 401 }),
  });
  const ethClient = new RpcPoolClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", env, fetchImpl: upEth.fetchImpl, leaseClient, clock });
  t.after(() => ethClient.release());
  await ethClient.latest();
  await ethClient.rpc("eth_getBlockByNumber", [hex(ETH_HEAD - 5_000), false]);
  assert.deepEqual(upEth.hits.slice(-2).map((h) => h.provider), ["publicnode", "drpc"]);
  for (const r of records) {
    assert.deepEqual(Object.keys(r).sort(), ["age", "at", "block", "chain", "client", "event", "head", "method", "rule", "suppressed", "window"]);
    assert.doesNotMatch(JSON.stringify(r), /https?:|drpc_fake|leak|trie|ankr\.com/);
  }
  assert.deepEqual(
    records.map(({ rule, chain, client: c, method, age, head, window, suppressed }) => ({ rule, chain, c, method, age, head, window, suppressed })),
    [
      { rule: "age", chain: "base", c: "altcoin-probe", method: "eth_getBlockByNumber", age: 3_100_000, head: BASE_HEAD, window: 3_024_000, suppressed: 0 },
      { rule: "age", chain: "base", c: "altcoin-probe", method: "eth_getBlockByNumber", age: 3_200_000, head: BASE_HEAD, window: 3_024_000, suppressed: 2 },
      { rule: "history_answer", chain: "ethereum", c: "altcoin-probe", method: "eth_getBlockByNumber", age: 5_000, head: ETH_HEAD, window: 9_000, suppressed: 0 },
    ],
  );
});

// ── Part 2: incremental reads ──

/**
 * A chain whose transfer logs are a pure function of (block, fork). `reorg(from, shiftMs)` replaces every block at and
 * above `from` by a new branch (later reorgs win), optionally with later timestamps; a block's hash names its height
 * and branch, so an unchanged hash means nothing at or below it changed. Timestamps depend on the block (and branch)
 * only, so a node behind the head (`set(head - lag)`) sees the same chain, just shorter. `inject` adds a large transfer
 * to one block of one branch. Large transfers go through a few addresses, so intermediaries and inventory both occur.
 */
function fakeChain({ blockMs, offset = 0, logsPerBlock = 0.3, seed = 7 }) {
  let head = 0;
  const forks = [{ from: 0, id: 0, shiftMs: 0 }];
  const injected = [];
  const forkOf = (n) => { let f = forks[0]; for (const k of forks) if (n >= k.from) f = k; return f; };
  const timeOf = (n) => Math.floor(((offset + n) * blockMs + forkOf(n).shiftMs) / 1000);
  const rand = (n, k) => {
    let x = (n * 2654435761 + k * 40503 + seed * 97) >>> 0;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
  const hashOf = (n) => `0x${word(n * 4096 + forkOf(n).id)}`;
  const addrs = Array.from({ length: 12 }, (_, i) => `0x${(0x1000 + i).toString(16).padStart(40, "0")}`);
  const log = (n, i, from, to, amount, f) => ({
    address: TOKEN, topics: [TOPIC, `0x${word(BigInt(from))}`, `0x${word(BigInt(to))}`], data: `0x${amount.toString(16).padStart(64, "0")}`,
    blockNumber: hex(n), blockHash: hashOf(n), transactionHash: `0x${word(n * 100 + i + f * 7)}`, transactionIndex: hex(i), logIndex: hex(i),
  });
  const logsAt = (n) => {
    const f = forkOf(n).id;
    const count = rand(n, 1 + f) < logsPerBlock ? 1 + Math.floor(rand(n, 2 + f) * 3) : 0;
    const out = [];
    for (let i = 0; i < count; i++) {
      const from = addrs[Math.floor(rand(n, 10 + i + f) * addrs.length)];
      const to = addrs[Math.floor(rand(n, 20 + i + f) * addrs.length)];
      const big = rand(n, 30 + i + f) < 0.2;
      out.push(log(n, i, from, to, BigInt(Math.floor((big ? 50_000 : 10) * (1 + rand(n, 40 + i + f)) * 1000)) * 10n ** 15n, f));
    }
    for (const x of injected) if (x.block === n && x.fork === f) out.push(log(n, 9, addrs[0], `0x${"77".repeat(20)}`, BigInt(x.tokens) * 10n ** 18n, f));
    return out;
  };
  const calls = { logs: 0, headers: 0, blocks: 0 };
  let fail = null; // (body) => Response | null
  const header = (n) => (n > head || n < 0 ? null : { number: hex(n), timestamp: hex(timeOf(n)), hash: hashOf(n) });
  const handle = (body, armed = true) => {
    const failed = armed ? fail?.(body) : null;
    if (failed) return failed;
    if (Array.isArray(body)) {
      calls.headers += body.length;
      return Response.json(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: header(Number(b.params[0])) })));
    }
    if (body.method === "eth_blockNumber") return ok(hex(head));
    if (body.method === "eth_getBlockByNumber") { calls.headers++; return ok(header(Number(body.params[0]))); }
    if (body.method === "eth_getLogs") {
      const from = Number(body.params[0].fromBlock), to = Number(body.params[0].toBlock);
      calls.logs++;
      calls.blocks += to - from + 1;
      const out = [];
      for (let n = from; n <= Math.min(to, head); n++) out.push(...logsAt(n));
      return ok(out);
    }
    return ok("0x12");
  };
  return {
    fetchImpl: async (_url, init) => handle(JSON.parse(String(init?.body ?? "{}"))),
    /** The same chain without the injected failures (reference reads). */
    cleanFetch: async (_url, init) => handle(JSON.parse(String(init?.body ?? "{}")), false),
    set(h) { head = h; },
    get head() { return head; },
    headAt: (nowMs) => Math.floor(nowMs / blockMs) - offset,
    timeOfMs: (n) => timeOf(n) * 1000,
    reorg(from, shiftMs = 0) { const id = forks.length; forks.push({ from, id, shiftMs }); return id; },
    inject(block, tokens, fork) { injected.push({ block, tokens, fork }); },
    calls,
    failWith(fn) { fail = fn; },
  };
}

const DAY = 24 * 3600_000;
const sortKey = (t) => `${String(t.blockNumber).padStart(12, "0")}:${String(t.logIndex).padStart(6, "0")}`;
const sorted = (list) => [...list].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
const incReader = (chain, sim, budget = 200, headers) => new ChainReader(chain.name, ["https://x.invalid"], sim.fetchImpl, budget, headers, {});
/** The reference: a full read of the same window on the chain as it is now. */
async function fullRead(chain, sim, fromMs, minTokens) {
  return new ChainReader(chain.name, ["https://x.invalid"], sim.cleanFetch, 100_000, undefined, {}).transfers(TOKEN, 18, fromMs, minTokens);
}

/** One cycle at `nowMs` (node `lag` blocks behind): the incremental read (store kept across cycles) and a full re-read. */
async function both(sim, chain, store, nowMs, minTokens, { budget = 200, headers, lag = 0, window = DAY } = {}) {
  sim.set(sim.headAt(nowMs) - lag);
  const before = { ...sim.calls };
  const got = await incReader(chain, sim, budget, headers).transfersIncremental(TOKEN, 18, nowMs - window, minTokens, store, nowMs);
  const incCalls = { logs: sim.calls.logs - before.logs, headers: sim.calls.headers - before.headers, blocks: sim.calls.blocks - before.blocks };
  const want = await fullRead(chain, sim, nowMs - window, minTokens);
  return { got, want, incCalls };
}

// Log density keeps a cycle within the 200-request budget (header batches of 20 for every block with a kept transfer).
const BASE = { name: "base", blockMs: BASE_BLOCK_MS, offset: 8_919_000_000, density: 0.002 };
const BSC = { name: "bsc", blockMs: 450, offset: 3_700_000_000, density: 0.004 };
const OVERLAP = (name) => chainMod.INCREMENTAL_OVERLAP_BLOCKS?.[name] ?? 64;
const T0 = Date.parse("2026-12-24T00:00:00Z");
const chainFor = (chain, density = chain.density) => fakeChain({ blockMs: chain.blockMs, offset: chain.offset, logsPerBlock: density });

test("incremental reads equal a full 24 h re-read every cycle (Base and BSC, price changes, window moves), reading only the blocks above the checked anchor", async (t) => {
  for (const chain of [BASE, BSC]) {
    const store = worker.openProbeStore(":memory:");
    t.after(() => store.close());
    const sim = chainFor(chain);
    let nowMs = T0;
    let prev = null;
    for (let cycle = 0; cycle < 10; cycle++, nowMs += 15 * 60_000) {
      const minTokens = cycle % 3 === 0 ? 40_000 : 60_000; // price moved: large/inventory split changes
      const { got, want, incCalls } = await both(sim, chain, store.scan, nowMs, minTokens, { headers: store.headers });
      assert.ok(want.length > 0);
      assert.deepEqual(sorted(got), sorted(want), `${chain.name} cycle ${cycle}`);
      const state = store.scan.load(chain.name, TOKEN);
      // The committed part ends at least the overlap below the head, at its last block with a transfer.
      assert.ok(state.anchor.block <= sim.head - OVERLAP(chain.name), `${chain.name} cycle ${cycle}: anchor ${state.anchor.block}`);
      if (prev) {
        // Exactly the blocks above the previous anchor were read (new blocks + overlap), in one or two getLogs.
        assert.equal(incCalls.blocks, sim.head - prev.anchor.block, `${chain.name} cycle ${cycle}`);
        assert.ok(incCalls.blocks <= (15 * 60_000) / chain.blockMs + OVERLAP(chain.name) + 5_000);
      }
      prev = state;
    }
    // Rows outside the window were dropped as it moved.
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM probe_scan_transfers WHERE block < ?").get(prev.first).n, 0);
  }
});

test("first fill under a small budget advances every cycle, reports incomplete (never a partial list) and ends equal to a full read", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  let nowMs = T0;
  let incomplete = 0;
  let last;
  let anchors = [];
  for (let cycle = 0; cycle < 20 && !last; cycle++, nowMs += 15 * 60_000) {
    try {
      last = await both(sim, BASE, store.scan, nowMs, 50_000, { budget: 23, headers: store.headers });
    } catch (error) {
      assert.ok(error instanceof chainMod.IncompleteScanError || /budget used up/.test(String(error)), String(error));
      if (error instanceof chainMod.IncompleteScanError) assert.match(error.message, /保留上一版卡片/);
      incomplete++;
    }
    const state = store.scan.load("base", TOKEN);
    if (state) {
      const span = store.db.prepare("SELECT MIN(block) AS lo, MAX(block) AS hi FROM probe_scan_transfers").get();
      assert.ok(span.lo == null || (span.lo >= state.first && span.hi <= state.anchor.block), "rows only inside [first, anchor]");
      anchors.push(state.anchor.block);
    }
  }
  assert.ok(incomplete >= 2, `took ${incomplete} incomplete cycles`);
  assert.ok(anchors.every((a, i) => i === 0 || a > anchors[i - 1]), `the anchor advanced every cycle: ${anchors}`);
  assert.ok(last, "caught up");
  assert.deepEqual(sorted(last.got), sorted(last.want));
});

test("a failed chunk never moves the anchor past it; the next cycle (after a restart) resumes and equals a full read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-inc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "altcoin-probe.sqlite");
  const sim = chainFor(BSC);
  let nowMs = T0;
  let store = worker.openProbeStore(path);
  await both(sim, BSC, store.scan, nowMs, 50_000);
  const before = store.scan.load("bsc", TOKEN);
  nowMs += 60 * 60_000; // 8,000 new blocks: two chunks
  sim.failWith((body) => (body.method === "eth_getLogs" && Number(body.params[0].fromBlock) > before.anchor.block + 4_000 ? new Response("down", { status: 502 }) : null));
  await assert.rejects(() => both(sim, BSC, store.scan, nowMs, 50_000), chainMod.IncompleteScanError);
  const during = store.scan.load("bsc", TOKEN);
  assert.ok(during.anchor.block > before.anchor.block && during.anchor.block <= before.anchor.block + 5_000, "the first chunk was kept, the failed one not");
  store.close(); // restart
  sim.failWith(null);
  nowMs += 15 * 60_000;
  store = worker.openProbeStore(path);
  t.after(() => store.close());
  const { got, want } = await both(sim, BSC, store.scan, nowMs, 50_000);
  assert.deepEqual(sorted(got), sorted(want));
});

test("reorgs: inside the overlap the replaced blocks are re-read; deeper, the anchor's hash changes, the token starts over and never returns stale transfers", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE, BASE.density * 2);
  let nowMs = T0;
  await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  // Shallow: the last 30 blocks of the previous head change.
  sim.inject(sim.head - 10, 900_000, sim.reorg(sim.head - 30));
  nowMs += 15 * 60_000;
  let r = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.deepEqual(sorted(r.got), sorted(r.want));
  // Deep: 2,000 blocks below the head change (beyond the overlap). The anchor no longer has its hash, so the token is
  // read again from the window start in the same cycle: no stale transfer survives.
  sim.inject(sim.head - 1_500, 900_000, sim.reorg(sim.head - 2_000));
  nowMs += 15 * 60_000;
  r = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers, budget: 400 });
  assert.deepEqual(sorted(r.got), sorted(r.want));
  assert.ok(r.got.some((x) => x.amount === 900_000 && x.blockNumber === sim.head - 4_500 - 1_500 || x.amount === 900_000));
  assert.ok(r.incCalls.logs >= 8, "re-read the whole window");
});

// ── Review round 1 (pm-95-base-route-review-r1.md): each scenario failed on 1931b07 ──

test("review #1A: a chunk fails after the one before it was kept, then a reorg below the kept part: the next cycle sees the reorg (anchor moved with the kept chunk)", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE, 0); // only the injected transfer: a miss is silent, no other block to notice it
  let nowMs = T0;
  await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  const h1 = sim.head;
  // Cycle 2: 30 minutes later (9,000 new blocks); the second chunk fails.
  nowMs += 30 * 60_000;
  sim.failWith((body) => (body.method === "eth_getLogs" && Number(body.params[0].fromBlock) > h1 + 3_000 ? new Response("down", { status: 502 }) : null));
  await assert.rejects(() => both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers }), chainMod.IncompleteScanError);
  sim.failWith(null);
  // A reorg inside the kept chunk (above the old anchor, below the kept chunk's end) with a large new transfer.
  sim.inject(h1 + 2_000, 999_999, sim.reorg(h1 + 1_000));
  nowMs += 5 * 60_000;
  const { got, want } = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.ok(want.some((x) => x.amount === 999_999));
  assert.deepEqual(sorted(got), sorted(want));
});

test("review #1B: a first fill over several cycles, with a reorg in the part already read between two cycles: never returns the stale part", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE, 0); // only the injected transfer: a miss is silent, no other block to notice it
  let nowMs = T0;
  await assert.rejects(() => both(sim, BASE, store.scan, nowMs, 50_000, { budget: 40, headers: store.headers }), chainMod.IncompleteScanError ?? Error);
  const state = store.scan.load("base", TOKEN);
  const kept = state?.anchor?.block ?? state?.to; // 1931b07 kept the blocks without an anchor
  assert.ok(kept > state.first + 5_000, "the first chunks were kept");
  sim.inject(kept - 1_000, 777_777, sim.reorg(kept - 3_000));
  nowMs += 15 * 60_000;
  const { got, want } = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.ok(want.some((x) => x.amount === 777_777));
  assert.deepEqual(sorted(got), sorted(want));
});

test("review #1C: a node behind the stored progress, then a reorg and the node back: nothing is skipped that was not checked", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  let nowMs = T0;
  await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  const h1 = sim.head;
  const anchor1 = store.scan.load("base", TOKEN).anchor.block;
  // Cycle 2: the node answering is 1,200 blocks behind the previous head.
  nowMs += 60_000;
  const lag = sim.headAt(nowMs) - (h1 - 1_200);
  try {
    const r = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers, lag });
    assert.deepEqual(sorted(r.got), sorted(r.want), "a result, if any, is the full read at that node's head");
  } catch (error) {
    assert.ok(error instanceof chainMod.IncompleteScanError, String(error));
  }
  assert.ok(store.scan.load("base", TOKEN).anchor.block <= anchor1 || store.scan.load("base", TOKEN).anchor.block <= h1 - 1_200 - OVERLAP("base"));
  // A reorg between the lagging head and the previous head, with a large transfer; the node catches up.
  sim.inject(h1 - 800, 888_888, sim.reorg(h1 - 1_000));
  nowMs += 2 * 60_000;
  const { got, want } = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.ok(want.some((x) => x.amount === 888_888));
  assert.deepEqual(sorted(got), sorted(want));
});

test("self-check: a deep reorg between two reads of one cycle (first fill and later cycle): rows of the old branch are never kept under an anchor of the new one", async (t) => {
  for (const atLogs of [1, 2, 3, 8]) {
    const store = worker.openProbeStore(":memory:");
    t.after(() => store.close());
    const sim = chainFor(BASE);
    const window = 2 * 3600_000; // 36,000 blocks: 8 chunks
    let nowMs = T0;
    sim.set(sim.headAt(nowMs));
    const first = sim.head - 36_000;
    let n = 0;
    // Right after the answer to getLogs number `atLogs`, everything from 1,000 blocks after the window start changes.
    const fetchImpl = async (url, init) => {
      const res = await sim.fetchImpl(url, init);
      if (JSON.parse(String(init.body)).method === "eth_getLogs" && ++n === atLogs) sim.inject(first + 2_000, 444_444, sim.reorg(first + 1_000));
      return res;
    };
    try {
      const got = await new ChainReader("base", ["https://x.invalid"], fetchImpl, 200, undefined, {}).transfersIncremental(TOKEN, 18, nowMs - window, 50_000, store.scan, nowMs);
      assert.deepEqual(sorted(got), sorted(await fullRead(BASE, sim, nowMs - window, 50_000)), `same cycle, reorg after getLogs ${atLogs}`);
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      assert.ok(error instanceof chainMod.IncompleteScanError, String(error));
    }
    nowMs += 60_000;
    const { got, want } = await both(sim, BASE, store.scan, nowMs, 50_000, { window });
    assert.ok(want.some((x) => x.amount === 444_444));
    assert.deepEqual(sorted(got), sorted(want), `next cycle, reorg after getLogs ${atLogs}`);
  }
});

test("review #2: two overlapping cycles: the one whose stored state was changed by the other reports incomplete, the state stays consistent", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  const window = 2_000_000; // 10,000 blocks: two chunks
  const nowA = T0;
  sim.set(sim.headAt(nowA));
  const firstA = sim.head - 10_000;
  sim.inject(firstA + 1_000, 500_000, 0);
  // Run A stops before its second getLogs until run B (two minutes later) has finished.
  let release;
  const paused = new Promise((resolve) => { release = resolve; });
  let logsA = 0;
  const fetchA = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "eth_getLogs" && ++logsA === 2) await paused;
    return sim.fetchImpl(url, init);
  };
  const runA = new ChainReader("base", ["https://x.invalid"], fetchA, 200, undefined, {}).transfersIncremental(TOKEN, 18, nowA - window, 50_000, store.scan, nowA);
  const resultA = runA.then((v) => ({ v }), (e) => ({ e }));
  await new Promise((r) => setTimeout(r, 20));
  const nowB = nowA + 120_000;
  const headA = sim.head;
  sim.set(sim.headAt(nowB));
  const gotB = await incReader(BASE, sim).transfersIncremental(TOKEN, 18, nowB - window, 50_000, store.scan, nowB);
  assert.deepEqual(sorted(gotB), sorted(await fullRead(BASE, sim, nowB - window, 50_000)));
  const stateB = store.scan.load("base", TOKEN);
  sim.set(headA);
  release();
  const a = await resultA;
  if (a.e) assert.ok(a.e instanceof chainMod.IncompleteScanError, String(a.e));
  else assert.deepEqual(sorted(a.v), sorted(await fullRead(BASE, sim, nowA - window, 50_000)), "run A returned a full window");
  assert.deepEqual(store.scan.load("base", TOKEN), stateB, "run A did not overwrite run B's state");
  // The state still holds every transfer of [first, anchor].
  sim.set(sim.headAt(nowB + 60_000));
  const next = await incReader(BASE, sim).transfersIncremental(TOKEN, 18, nowB + 60_000 - window, 50_000, store.scan, nowB + 60_000);
  assert.deepEqual(sorted(next), sorted(await fullRead(BASE, sim, nowB + 60_000 - window, 50_000)));
});

test("review #3: a deep reorg that also moves block times: the anchor is checked before the window start is looked up", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  const nowMs = T0;
  await both(sim, BASE, store.scan, nowMs, 50_000, { window: 3_600_000 });
  const first = store.scan.load("base", TOKEN).first;
  // From 100 blocks before the window start, a new branch with times 10 s later: block first − 40 enters the window.
  const fork = sim.reorg(first - 100, 10_000);
  sim.inject(first - 40, 500_000, fork);
  sim.set(sim.head + 100);
  const got = await incReader(BASE, sim).transfersIncremental(TOKEN, 18, nowMs - 3_600_000, 50_000, store.scan, nowMs);
  const want = await fullRead(BASE, sim, nowMs - 3_600_000, 50_000);
  assert.ok(want.some((x) => x.amount === 500_000));
  assert.deepEqual(sorted(got), sorted(want));
});

test("review #4: the same token in other letter case is the same stored token", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  sim.set(sim.headAt(T0));
  const upper = "0x" + "AB".repeat(20);
  await incReader(BASE, sim).transfersIncremental(upper, 18, T0 - 3_600_000, 50_000, store.scan, T0);
  sim.set(sim.headAt(T0 + 60_000));
  const before = sim.calls.logs;
  await incReader(BASE, sim).transfersIncremental(TOKEN, 18, T0 + 60_000 - 3_600_000, 50_000, store.scan, T0 + 60_000);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM probe_scan_state").get().n, 1);
  assert.equal(sim.calls.logs - before, 1, "only the new blocks were read");
});

test("review #5: the window start on a chain at block 0 is block 0, without asking for block −1", async () => {
  const up = upstream({ "x.invalid": timedChain(0, () => Date.now()) });
  const reader = new ChainReader("base", ["https://x.invalid"], up.fetchImpl, 200, undefined, {});
  assert.equal(await reader.blockAt(Date.now() - 1_000, 0, Date.now()), 0);
  assert.equal(up.hits.length, 0);
});

test("randomized: chunk failures, spent budgets, a node behind, shallow and deep reorgs, overlapping cycles and a moving window; every success equals a full re-read", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  let x = Number(process.env.PROBE_RANDOM_SEED ?? 0x9e3779b9) >>> 0; // fixed seed; another one only for local soak runs
  const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  const sim = chainFor(BASE, 0.01);
  const window = 2 * 3600_000; // 36,000 blocks: 8 chunks
  let nowMs = T0;
  const tally = { ok: 0, incomplete: 0, overlapped: 0, midCycle: 0 };
  const run = async (fetchImpl, budget, at) => {
    try {
      const got = await new ChainReader("base", ["https://x.invalid"], fetchImpl, budget, store.headers, {}).transfersIncremental(TOKEN, 18, at - window, 50_000, store.scan, at);
      assert.deepEqual(sorted(got), sorted(await fullRead(BASE, sim, at - window, 50_000)), `cycle at ${at}`);
      tally.ok++;
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      assert.ok(error instanceof chainMod.IncompleteScanError || /budget used up/.test(String(error)), String(error));
      tally.incomplete++;
    }
  };
  for (let cycle = 0; cycle < 120; cycle++) {
    const r = rnd();
    nowMs += r < 0.1 ? 0 : r < 0.2 ? 30_000 : r < 0.85 ? 15 * 60_000 : 2 * 3600_000; // repeats, short gaps, cycles, long pauses
    const lag = rnd() < 0.15 ? Math.floor(rnd() * 1_500) : 0;
    sim.set(sim.headAt(nowMs) - lag);
    const shape = rnd();
    if (shape < 0.15) sim.inject(sim.head - 50, 600_000 + cycle, sim.reorg(sim.head - 1 - Math.floor(rnd() * 500)));
    else if (shape < 0.25) sim.inject(sim.head - 5_000, 700_000 + cycle, sim.reorg(sim.head - 600 - Math.floor(rnd() * 20_000), rnd() < 0.5 ? 0 : 5_000));
    const failAt = rnd() < 0.25 ? Math.floor(rnd() * 4) : -1;
    let logs = 0;
    sim.failWith((body) => (body.method === "eth_getLogs" && logs++ === failAt ? new Response("down", { status: 502 }) : null));
    // Sometimes a deep reorg between two requests of the cycle, after one of its getLogs answers.
    const midAt = rnd() < 0.12 ? 1 + Math.floor(rnd() * 3) : 0;
    const midDepth = 700 + Math.floor(rnd() * 20_000);
    let answered = 0;
    const cycleFetch = async (url, init) => {
      const res = await sim.fetchImpl(url, init);
      if (JSON.parse(String(init.body)).method === "eth_getLogs" && ++answered === midAt) {
        sim.inject(sim.head - midDepth + 50, 800_000 + cycle, sim.reorg(sim.head - midDepth));
        tally.midCycle++;
      }
      return res;
    };
    const budget = rnd() < 0.2 ? 5 + Math.floor(rnd() * 30) : 200;
    if (rnd() < 0.1) {
      // Overlap: another cycle runs to the end while this one waits before one of its getLogs.
      tally.overlapped++;
      let release;
      const paused = new Promise((resolve) => { release = resolve; });
      let n = 0;
      const stopAt = 1 + Math.floor(rnd() * 3);
      const fetchA = async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "eth_getLogs" && ++n === stopAt) await paused;
        return sim.fetchImpl(url, init);
      };
      const a = run(fetchA, budget, nowMs);
      await new Promise((r) => setTimeout(r, 5));
      await run(sim.fetchImpl, 200, nowMs);
      release();
      await a;
    } else {
      await run(cycleFetch, budget, nowMs);
    }
    sim.failWith(null);
  }
  assert.ok(tally.ok >= 40 && tally.incomplete >= 10 && tally.overlapped >= 5 && tally.midCycle >= 3, JSON.stringify(tally));
});

test("storage: idle tokens and rows outside the window are dropped; an old database upgrades in place, old tables keep working, and an unreleased scan table is rebuilt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-inc-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "altcoin-probe.sqlite");
  // A database written by the previous build (no scan tables) plus the scan table of an unreleased build.
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE probe_cases (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, perp TEXT NOT NULL, trig TEXT NOT NULL,
    opened_at INTEGER NOT NULL, card_json TEXT, pushed_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE probe_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO probe_meta VALUES ('generatedAt', '1');
    CREATE TABLE probe_scan_state (chain TEXT NOT NULL, token TEXT NOT NULL, first_block INTEGER NOT NULL, from_ms INTEGER NOT NULL, to_block INTEGER NOT NULL,
      row_count INTEGER NOT NULL DEFAULT 0, overflow INTEGER NOT NULL DEFAULT 0, anchor_block INTEGER, anchor_hash TEXT, updated_ms INTEGER NOT NULL, PRIMARY KEY(chain, token)) WITHOUT ROWID;`);
  old.close();
  const store = worker.openProbeStore(path);
  t.after(() => store.close());
  assert.equal(store.meta("generatedAt"), "1");
  const sim = chainFor(BASE);
  const nowMs = T0;
  await both(sim, BASE, store.scan, nowMs, 50_000);
  assert.ok(store.scan.load("base", TOKEN).rows > 0);
  // The previous build's statements still work on the upgraded file (rollback).
  store.db.prepare("INSERT OR IGNORE INTO probe_cases (id,symbol,perp,trig,opened_at) VALUES (?,?,?,?,?)").run("X-1", "X", "XUSDT", "exit", nowMs);
  store.scan.prune(nowMs + DAY - 1);
  assert.ok(store.scan.load("base", TOKEN), "read within the window: kept");
  store.scan.prune(nowMs + DAY + 1);
  assert.equal(store.scan.load("base", TOKEN), null, "idle for a whole window: dropped");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM probe_scan_transfers").get().n, 0);
});

test("storage: a token past the stored-transfer limit switches to full reads (correct results), and is tried again after an idle window", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = chainFor(BASE);
  const window = 3_600_000;
  sim.set(sim.headAt(T0));
  await incReader(BASE, sim).transfersIncremental(TOKEN, 18, T0 - window, 50_000, store.scan, T0);
  const state = store.scan.load("base", TOKEN);
  const next = { first: state.first, fromMs: state.fromMs, anchor: { block: state.anchor.block + 1, hash: `0x${word(1)}` } };
  const row = { block: next.anchor.block, txIndex: 0, blockHash: next.anchor.hash, tx: `0x${word(2)}`, from: `0x${"11".repeat(20)}`, to: `0x${"22".repeat(20)}`, raw: "1" };
  const saved = store.scan.commit("base", TOKEN, state, next, Array.from({ length: chainMod.MAX_STORED_TRANSFERS }, (_, logIndex) => ({ ...row, logIndex })), false, T0);
  assert.equal(saved.overflow, true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM probe_scan_transfers").get().n, 0);
  const at = T0 + 15 * 60_000;
  const { got, want } = await both(sim, BASE, store.scan, at, 50_000, { window });
  assert.ok(want.length > 0);
  assert.deepEqual(sorted(got), sorted(want));
  assert.equal(store.scan.load("base", TOKEN).overflow, true);
  store.scan.prune(T0 + DAY + 1);
  await both(sim, BASE, store.scan, T0 + DAY + 1, 50_000, { window });
  assert.ok(store.scan.load("base", TOKEN).anchor, "stored again");
});

test("altcoin-probe's request spacing: one send slot every interval across its readers, waiting asynchronously", async () => {
  chainMod.resetProbePacingForTests();
  let now = 1_000_000;
  const waits = [];
  const sent = [];
  const fetchImpl = async () => { sent.push(now); return ok(hex(5)); };
  const opts = { minIntervalMs: 175, clock: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } };
  for (let i = 0; i < 2; i++) {
    const reader = new ChainReader("base", ["https://x.invalid"], fetchImpl, 200, undefined, {}, opts);
    await reader.latest();
    await reader.latest();
  }
  assert.deepEqual(sent.map((s) => s - 1_000_000), [0, 175, 350, 525]);
  assert.deepEqual(waits, [175, 175, 175]);
  chainMod.resetProbePacingForTests();
});

test("altcoin-probe's daily dRPC share: dRPC is left out of its routes once spent, kept across restarts, and reset at UTC midnight", async (t) => {
  const { env } = setup(t, { ALTCOIN_PROBE_DRPC_DAILY_CU: "600" });
  const head = ETH_HEAD;
  const eth = (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok("0x5"));
  const up = upstream({ publicnode: eth, drpc: eth, ankr: () => new Response("", { status: 401 }) });
  const dir = mkdtempSync(join(tmpdir(), "probe-share-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let nowMs = Date.parse("2026-12-24T10:00:00Z");
  const open = () => worker.openProbeStore(join(dir, "p.sqlite"));
  let store = open();
  const read = async () => {
    const reader = new ChainReader("ethereum", [], up.fetchImpl, 200, undefined, env, { paidGuard: worker.probeDrpcShare(store, env, () => nowMs) });
    try {
      await reader.latest();
      // eth_getTransactionCount 500 blocks back: ETH state is historical after 64 blocks → archive route (dRPC first).
      return await reader.rpc("eth_getTransactionCount", [TOKEN, hex(head - 500)]);
    } finally {
      await reader.close();
    }
  };
  for (let i = 0; i < 30; i++) await read(); // 30 × 20 CU = the whole share
  assert.equal(up.hits.filter((h) => h.provider === "drpc").length, 30);
  store.close();
  store = open(); // restart
  t.after(() => store.close());
  await assert.rejects(read, /401|history|budget|share/);
  assert.equal(up.hits.filter((h) => h.provider === "drpc").length, 30, "no dRPC call once the share is spent");
  nowMs = Date.parse("2026-12-25T00:00:01Z");
  await read();
  assert.equal(up.hits.filter((h) => h.provider === "drpc").length, 31, "a new UTC day has a new share");
});

test("altcoin-probe's dRPC share is charged in one atomic statement: two connections to the same file never spend past it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-share-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = worker.openProbeStore(join(dir, "p.sqlite"));
  const b = worker.openProbeStore(join(dir, "p.sqlite"));
  t.after(() => { a.close(); b.close(); });
  const env = { ALTCOIN_PROBE_DRPC_DAILY_CU: "1000" };
  const clock = () => Date.parse("2026-12-25T10:00:00Z");
  const ga = worker.probeDrpcShare(a, env, clock), gb = worker.probeDrpcShare(b, env, clock);
  let granted = 0;
  for (let i = 0; i < 40; i++) if ((i % 2 ? ga : gb).charge("drpc", "eth_getLogs")) granted++; // 60 CU each
  assert.equal(granted, 16, "16 × 60 = 960 ≤ 1,000 < 17 × 60");
  assert.equal(a.meta("drpc-cu:2026-12-25"), "960");
  assert.equal(ga.charge("publicnode", "eth_getLogs"), true, "free nodes are not charged");
});
