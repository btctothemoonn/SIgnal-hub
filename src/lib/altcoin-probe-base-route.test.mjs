// PM #95 base-route (pm-102 report §3.7): altcoin-probe's Base 24 h reads went to the paid archive route (dRPC → Ankr)
// although PublicNode answers them, and every case re-read 24 h every 15 minutes. Part 1: a wrong head or a lagging
// node's "not found" answer can no longer move live reads to the archive route; every such decision is logged with
// fixed fields. Part 2: transfers are read incrementally (new blocks only) with the same result as a full re-read.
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
const BASE_HEAD = 40_000_000; // Base height
const BSC_HEAD = 141_000_000; // a BSC height, as watch-coin and altcoin-probe read it in the same process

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

/** A Base-like chain (2 s blocks ending at `head` now) answering heads, headers (single and batch) and empty logs. */
function baseChain(head, nowS = Math.floor(Date.now() / 1000)) {
  const header = (n) => ({ number: hex(n), timestamp: hex(nowS - (head - n) * 2), hash: `0x${word(n)}` });
  return (body) => {
    if (Array.isArray(body)) return Response.json(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: header(Number(b.params[0])) })));
    if (body.method === "eth_blockNumber") return ok(hex(head));
    if (body.method === "eth_getBlockByNumber") return ok(header(Number(body.params[0])));
    if (body.method === "eth_getLogs") return ok([]);
    return ok("0x12");
  };
}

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

// ── Part 1: routing ──

test("a wrong process-wide Base head (a BSC height) noted after a good one never moves Base 24 h reads off PublicNode", async (t) => {
  const { env } = setup(t);
  const up = upstream({ publicnode: baseChain(BASE_HEAD), drpc: baseChain(BASE_HEAD), ankr: () => new Response("", { status: 401 }) });
  pool.noteChainHead("base", BASE_HEAD);
  pool.noteChainHead("base", BSC_HEAD); // one implausible reading, e.g. another chain's height
  const reader = new ChainReader("base", [], up.fetchImpl, 200, undefined, env);
  try {
    assert.deepEqual(await reader.transfers(TOKEN, 18, Date.now() - 24 * 3600_000, 1), []);
  } finally {
    await reader.close();
  }
  assert.deepEqual(up.providers(), ["publicnode"]);
  assert.ok(up.hits.filter((h) => h.method === "eth_getLogs").length >= 8, "the whole 24 h window was read on PublicNode");
  assert.equal(pool.knownChainHead("base"), BASE_HEAD, "the outlier was not taken");
});

test("a wrong head recorded before the reader starts: the reader's own head decides, and two readings correct the process head", async (t) => {
  const { env } = setup(t);
  const up = upstream({ publicnode: baseChain(BASE_HEAD), drpc: baseChain(BASE_HEAD), ankr: () => new Response("", { status: 401 }) });
  pool.noteChainHead("base", BSC_HEAD); // the first reading of the process was the wrong one
  for (let i = 0; i < 2; i++) {
    const reader = new ChainReader("base", [], up.fetchImpl, 200, undefined, env);
    try {
      await reader.transfers(TOKEN, 18, Date.now() - 24 * 3600_000, 1);
    } finally {
      await reader.close();
    }
  }
  assert.deepEqual(up.providers(), ["publicnode"]);
  assert.equal(pool.knownChainHead("base"), BASE_HEAD, "two consecutive consistent readings replace the wrong head");
  // A single low reading does not lower a good head (an old head still only under-classifies).
  pool.noteChainHead("base", BASE_HEAD - 200_000);
  assert.equal(pool.knownChainHead("base"), BASE_HEAD);
  // A plausible advance is taken at once.
  pool.noteChainHead("base", BASE_HEAD + 5);
  assert.equal(pool.knownChainHead("base"), BASE_HEAD + 5);
});

test("PublicNode \"header not found\" for the block at the head is lag: asked again on PublicNode, never the archive route; old blocks still go to the archive", async (t) => {
  const { env } = setup(t);
  const chain = baseChain(BASE_HEAD);
  let lagging = 1;
  const up = upstream({
    publicnode: (body) => {
      if (body.method === "eth_getBlockByNumber" && Number(body.params[0]) === BASE_HEAD && lagging-- > 0) {
        return rpcError(-32000, "header not found"); // the balanced node behind PublicNode has not seen it yet
      }
      return chain(body);
    },
    drpc: chain,
    ankr: () => new Response("", { status: 401 }),
  });
  const records = [];
  pool.setRpcRouteLogSinkForTests?.((r) => records.push(r));
  const waits = [];
  const reader = new ChainReader("base", [], up.fetchImpl, 200, undefined, env, { sleep: async (ms) => { waits.push(ms); } });
  try {
    assert.equal(await reader.latest(), BASE_HEAD);
    await reader.blockTime(BASE_HEAD);
    assert.deepEqual(up.hits.map((h) => h.provider), ["publicnode", "publicnode", "publicnode"]);
    // Not a regression: a block older than the 7-day window still goes straight to the archive route (dRPC).
    await reader.blockTime(BASE_HEAD - 400_000);
    assert.equal(up.hits.at(-1).provider, "drpc");
  } finally {
    await reader.close();
  }
  assert.deepEqual(records.map((r) => r.rule), ["lag_retry", "age"]);
  assert.equal(records[0].age, 0);
  assert.deepEqual(waits, [2000], "waited about one Base block before asking again");
});

test("PublicNode still behind after the retry: the next live node takes the read, and a real history answer still moves to the archive route", async (t) => {
  const { env } = setup(t);
  const head = 26_683_405;
  const eth = (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok({ number: body.params?.[0], timestamp: "0x1", hash: `0x${word(1)}` }));
  const up = upstream({
    publicnode: (body) => {
      if (body.method === "eth_getBlockByNumber" && Number(body.params[0]) >= head - 2) return rpcError(-32000, "unknown block");
      if (body.method === "eth_getBlockByNumber" && Number(body.params[0]) === head - 5_000) return rpcError(-32000, "missing trie node abc");
      return eth(body);
    },
    drpc: eth,
    ankr: () => new Response("", { status: 401 }),
  });
  const records = [];
  pool.setRpcRouteLogSinkForTests?.((r) => records.push(r));
  const leaseClient = new RpcLeaseClient({ clientId: "altcoin-probe", env, localDb: openRpcLeaseDb(join(env.SIGNAL_HUB_RUNTIME_DIR, "market-alerts", "rpc-lease-broker.sqlite")), runtimeRoot: env.SIGNAL_HUB_RUNTIME_DIR });
  const client = new RpcPoolClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", env, fetchImpl: up.fetchImpl, leaseClient, sleep: async () => {} });
  t.after(() => client.release());
  await client.latest();
  await client.rpc("eth_getBlockByNumber", [hex(head - 1), false]);
  // Head read, then the block on PublicNode three times (two retries), then the next live node.
  assert.deepEqual(up.hits.map((h) => h.provider), ["publicnode", "publicnode", "publicnode", "publicnode", "drpc"]);
  assert.deepEqual(records.map((r) => r.rule), ["lag_retry", "lag_failover"]);
  assert.equal(records[1].suppressed, 0);
  // 5,000 blocks back is inside the ETH log window and far from the head: PublicNode's history answer is believed.
  await client.rpc("eth_getBlockByNumber", [hex(head - 5_000), false]);
  assert.deepEqual(up.hits.slice(-2).map((h) => h.provider), ["publicnode", "drpc"]);
  assert.equal(records.at(-1).rule, "history_answer");
});

test("PublicNode \"block range extends beyond current head block\" on the last getLogs chunk is lag: asked again, the scan completes", async (t) => {
  const { env } = setup(t);
  const chain = baseChain(BASE_HEAD);
  let lagging = 1;
  const up = upstream({
    publicnode: (body) => {
      if (body.method === "eth_getLogs" && Number(body.params[0].toBlock) === BASE_HEAD && lagging-- > 0) {
        return rpcError(-32602, `block range extends beyond current head block: requested ${BASE_HEAD}, head ${BASE_HEAD - 1}`);
      }
      return chain(body);
    },
    drpc: chain,
    ankr: () => new Response("", { status: 401 }),
  });
  const reader = new ChainReader("base", [], up.fetchImpl, 200, undefined, env, { sleep: async () => {} });
  try {
    assert.deepEqual(await reader.transfers(TOKEN, 18, Date.now() - 3600_000, 1), []);
  } finally {
    await reader.close();
  }
  assert.deepEqual(up.providers(), ["publicnode"]);
});

test("routing records have fixed fields only (no URL, key or upstream text) and are rate limited per client, chain and rule", async (t) => {
  const { env, db, dir } = setup(t);
  let nowMs = Date.parse("2026-12-25T00:00:00Z");
  const clock = () => nowMs;
  const up = upstream({ publicnode: baseChain(BASE_HEAD), drpc: baseChain(BASE_HEAD), ankr: () => new Response("", { status: 401 }) });
  const records = [];
  pool.setRpcRouteLogSinkForTests((r) => records.push(r));
  const leaseClient = new RpcLeaseClient({ clientId: "altcoin-probe", env, localDb: db, runtimeRoot: dir, clock });
  const client = new RpcPoolClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", env, fetchImpl: up.fetchImpl, leaseClient, clock });
  t.after(() => client.release());
  await client.latest();
  for (let i = 0; i < 3; i++) await client.rpc("eth_getBlockByNumber", [hex(BASE_HEAD - 400_000 - i), false]);
  nowMs += 10 * 60_000;
  await client.rpc("eth_getBlockByNumber", [hex(BASE_HEAD - 500_000), false]);
  assert.equal(records.length, 2);
  for (const r of records) {
    assert.deepEqual(Object.keys(r).sort(), ["age", "at", "block", "chain", "client", "event", "head", "headSource", "method", "rule", "suppressed", "window"]);
    assert.doesNotMatch(JSON.stringify(r), /https?:|drpc_fake|dkey|ankr\.com/);
  }
  assert.deepEqual(
    records.map(({ rule, chain, client: c, method, age, head, window, headSource, suppressed }) => ({ rule, chain, c, method, age, head, window, headSource, suppressed })),
    [
      { rule: "age", chain: "base", c: "altcoin-probe", method: "eth_getBlockByNumber", age: 400_000, head: BASE_HEAD, window: 302_400, headSource: "client", suppressed: 0 },
      { rule: "age", chain: "base", c: "altcoin-probe", method: "eth_getBlockByNumber", age: 500_000, head: BASE_HEAD, window: 302_400, headSource: "client", suppressed: 2 },
    ],
  );
});

// ── Part 2: incremental reads ──

/**
 * A chain whose transfer logs are a pure function of (block, fork): `fork(n)` names the branch a block belongs to, so
 * a reorg is a change of fork for the blocks above some height. Timestamps follow `blockMs` (BSC: several blocks share
 * a second). Large transfers go through a few addresses so intermediaries and inventory both occur.
 */
function fakeChain({ blockMs, logsPerBlock = 0.3, seed = 7 }) {
  let head = 0;
  let nowS = 0;
  const forks = [];
  const forkOf = (n) => forks.filter((f) => n >= f.from).reduce((v, f) => f.id, 0);
  const timeOf = (n) => Math.floor((nowS * 1000 - (head - n) * blockMs) / 1000);
  const rand = (n, k) => {
    let x = (n * 2654435761 + k * 40503 + seed * 97) >>> 0;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
  const hashOf = (n) => `0x${word(n * 16 + forkOf(n))}`;
  const addrs = Array.from({ length: 12 }, (_, i) => `0x${(0x1000 + i).toString(16).padStart(40, "0")}`);
  const logsAt = (n) => {
    const f = forkOf(n);
    const count = rand(n, 1 + f) < logsPerBlock ? 1 + Math.floor(rand(n, 2 + f) * 3) : 0;
    const out = [];
    for (let i = 0; i < count; i++) {
      const from = addrs[Math.floor(rand(n, 10 + i + f) * addrs.length)];
      const to = addrs[Math.floor(rand(n, 20 + i + f) * addrs.length)];
      const big = rand(n, 30 + i + f) < 0.2;
      const amount = BigInt(Math.floor((big ? 50_000 : 10) * (1 + rand(n, 40 + i + f)) * 1000)) * 10n ** 15n;
      out.push({
        address: TOKEN, topics: [TOPIC, `0x${word(BigInt(from))}`, `0x${word(BigInt(to))}`], data: `0x${amount.toString(16).padStart(64, "0")}`,
        blockNumber: hex(n), blockHash: hashOf(n), transactionHash: `0x${word(n * 100 + i + f * 7)}`, transactionIndex: hex(i), logIndex: hex(i),
      });
    }
    return out;
  };
  const calls = { logs: 0, headers: 0, blocks: 0 };
  let fail = null; // (body) => Response | null
  const handle = (body) => {
    const failed = fail?.(body);
    if (failed) return failed;
    const header = (n) => (n > head ? null : { number: hex(n), timestamp: hex(timeOf(n)), hash: hashOf(n) });
    if (Array.isArray(body)) {
      calls.headers += body.length;
      return Response.json(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: header(Number(b.params[0])) })));
    }
    if (body.method === "eth_blockNumber") return ok(hex(head));
    if (body.method === "eth_getBlockByNumber") { calls.headers++; return ok(header(Number(body.params[0]))); }
    if (body.method === "eth_getLogs") {
      const { fromBlock, toBlock } = body.params[0];
      const from = Number(fromBlock), to = Number(toBlock);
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
    set(h, s) { head = h; nowS = s; },
    get head() { return head; },
    reorg(from) { forks.push({ from, id: forks.length + 1 }); },
    calls,
    failWith(fn) { fail = fn; },
  };
}

const DAY = 24 * 3600_000;
const sortKey = (t) => `${String(t.blockNumber).padStart(12, "0")}:${String(t.logIndex).padStart(6, "0")}`;
const sorted = (list) => [...list].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

/** One cycle at `nowMs`: the incremental read (store kept across cycles) and a full re-read on the same chain. */
async function both(sim, chain, store, nowMs, minTokens, { budget = 200, headers } = {}) {
  sim.set(Math.floor(nowMs / chain.blockMs) - chain.offset, nowMs / 1000);
  const inc = new ChainReader(chain.name, ["https://x.invalid"], sim.fetchImpl, budget, headers, {});
  const full = new ChainReader(chain.name, ["https://x.invalid"], sim.fetchImpl, 10_000, undefined, {});
  const before = { ...sim.calls };
  const got = await inc.transfersIncremental(TOKEN, 18, nowMs - DAY, minTokens, store, nowMs);
  const incCalls = { logs: sim.calls.logs - before.logs, headers: sim.calls.headers - before.headers, blocks: sim.calls.blocks - before.blocks };
  const want = await full.transfers(TOKEN, 18, nowMs - DAY, minTokens);
  return { got, want, incCalls };
}

// Log density keeps a cycle within the 200-request budget (header batches of 20 for every block with a kept transfer).
const BASE = { name: "base", blockMs: 2000, offset: 850_000_000, density: 0.02 };
const BSC = { name: "bsc", blockMs: 450, offset: 3_700_000_000, density: 0.004 };

test("incremental reads equal a full 24 h re-read every cycle (Base and BSC, price changes, window moves), reading only new blocks", async (t) => {
  for (const chain of [BASE, BSC]) {
    const store = worker.openProbeStore(":memory:");
    t.after(() => store.close());
    const sim = fakeChain({ blockMs: chain.blockMs, logsPerBlock: chain.density });
    let nowMs = Date.parse("2026-12-24T00:00:00Z");
    for (let cycle = 0; cycle < 10; cycle++, nowMs += 15 * 60_000) {
      const minTokens = cycle % 3 === 0 ? 40_000 : 60_000; // price moved: large/inventory split changes
      const { got, want, incCalls } = await both(sim, chain, store.scan, nowMs, minTokens, { headers: store.headers });
      assert.ok(want.length > 0);
      assert.deepEqual(sorted(got), sorted(want), `${chain.name} cycle ${cycle}`);
      if (cycle > 0) {
        // Only the new 15 minutes plus the 64-block overlap, and a few headers for the window start.
        assert.ok(incCalls.blocks <= (15 * 60_000) / chain.blockMs + 64 + 2, `${chain.name} cycle ${cycle} read ${incCalls.blocks} blocks`);
        assert.ok(incCalls.logs <= 1, `${chain.name} cycle ${cycle}: ${incCalls.logs} getLogs`);
      }
    }
    const state = store.scan.load(chain.name, TOKEN);
    assert.equal(state.to, sim.head);
    // Rows outside the window were dropped as it moved.
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM probe_scan_transfers WHERE block < ?").get(state.first).n, 0);
  }
});

test("first fill under a small budget continues over several cycles, reports incomplete (never a partial list) and ends equal to a full read", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = fakeChain({ blockMs: 2000, logsPerBlock: BASE.density });
  let nowMs = Date.parse("2026-12-24T00:00:00Z");
  let incomplete = 0;
  let last;
  for (let cycle = 0; cycle < 12 && !last; cycle++, nowMs += 15 * 60_000) {
    try {
      last = await both(sim, BASE, store.scan, nowMs, 50_000, { budget: 23, headers: store.headers }); // ~20 headers + 3 chunks
    } catch (error) {
      // Chunks not read yet (IncompleteScanError) or header checks of a complete range still to do: never a list.
      assert.match(String(error), /budget used up/);
      if (error instanceof chainMod.IncompleteScanError) assert.match(error.message, /保留上一版卡片/);
      incomplete++;
      const state = store.scan.load("base", TOKEN);
      // Everything stored is contiguous from the window start: every stored block lies in [first, to].
      const span = store.db.prepare("SELECT MIN(block) AS lo, MAX(block) AS hi FROM probe_scan_transfers").get();
      if (state) assert.ok(span.lo == null || (span.lo >= state.first && span.hi <= state.to));
    }
  }
  assert.ok(incomplete >= 2, `took ${incomplete} incomplete cycles`);
  assert.ok(last, "caught up");
  assert.deepEqual(sorted(last.got), sorted(last.want));
});

test("a failed chunk never moves the cursor past it; the next cycle (after a restart) resumes and equals a full read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-inc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "altcoin-probe.sqlite");
  const sim = fakeChain({ blockMs: 450, logsPerBlock: BSC.density });
  let nowMs = Date.parse("2026-12-24T00:00:00Z");
  let store = worker.openProbeStore(path);
  await both(sim, BSC, store.scan, nowMs, 50_000);
  const before = store.scan.load("bsc", TOKEN);
  nowMs += 15 * 60_000;
  sim.failWith((body) => (body.method === "eth_getLogs" && Number(body.params[0].toBlock) > before.to + 100 ? new Response("down", { status: 502 }) : null));
  await assert.rejects(() => both(sim, BSC, store.scan, nowMs, 50_000), chainMod.IncompleteScanError);
  const during = store.scan.load("bsc", TOKEN);
  assert.ok(during.to <= before.to + 100, "no block after the failed chunk is marked read");
  store.close(); // restart
  sim.failWith(null);
  nowMs += 15 * 60_000;
  store = worker.openProbeStore(path);
  t.after(() => store.close());
  const { got, want } = await both(sim, BSC, store.scan, nowMs, 50_000);
  assert.deepEqual(sorted(got), sorted(want));
});

test("reorgs: inside the overlap the replaced blocks are re-read; deeper, the token starts over and still never returns stale transfers", async (t) => {
  const store = worker.openProbeStore(":memory:");
  t.after(() => store.close());
  const sim = fakeChain({ blockMs: 2000, logsPerBlock: 0.05 });
  let nowMs = Date.parse("2026-12-24T00:00:00Z");
  await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  // Shallow: the last 30 blocks of the previous head change.
  sim.reorg(sim.head - 30);
  nowMs += 15 * 60_000;
  let r = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.deepEqual(sorted(r.got), sorted(r.want));
  // Deep: 2,000 blocks below the head change (beyond the overlap). The anchor block below the overlap no longer has
  // its hash, so the token is read again from the window start in the same cycle: no stale transfer survives.
  sim.reorg(sim.head - 2_000);
  nowMs += 15 * 60_000;
  const logsBefore = sim.calls.logs;
  r = await both(sim, BASE, store.scan, nowMs, 50_000, { headers: store.headers });
  assert.deepEqual(sorted(r.got), sorted(r.want));
  assert.ok(r.incCalls.logs >= 8, "re-read the whole window");
  assert.ok(sim.calls.logs - logsBefore >= 16);
});

test("storage: idle tokens and rows outside the window are dropped; an old database upgrades in place and old tables keep working", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-inc-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "altcoin-probe.sqlite");
  // A database written by the previous build (no scan tables).
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE probe_cases (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, perp TEXT NOT NULL, trig TEXT NOT NULL,
    opened_at INTEGER NOT NULL, card_json TEXT, pushed_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE probe_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO probe_meta VALUES ('generatedAt', '1');`);
  old.close();
  const store = worker.openProbeStore(path);
  t.after(() => store.close());
  assert.equal(store.meta("generatedAt"), "1");
  const sim = fakeChain({ blockMs: 2000, logsPerBlock: BASE.density });
  const nowMs = Date.parse("2026-12-24T00:00:00Z");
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

test("altcoin-probe's daily dRPC share: dRPC is left out of its routes once spent, kept across restarts, and reset at UTC midnight", async (t) => {
  const { env } = setup(t, { ALTCOIN_PROBE_DRPC_DAILY_CU: "600" });
  const head = 26_683_405;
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
