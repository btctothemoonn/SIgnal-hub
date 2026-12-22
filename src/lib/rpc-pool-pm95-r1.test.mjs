// PM #95 review round 1 (pm-95-review-r1.md): one regression per must-fix item and per adopted suggestion. Each test
// reproduces the reviewer's scenario on fake upstreams and a temp broker ledger; every one fails on a7a0a93.
// New exports are read through namespace imports so this file also loads (and fails) against the pre-fix code.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ChainReader } from "./altcoin-probe-chain.ts";
import * as probeWorker from "./altcoin-probe-worker.ts";
import { scanBudget } from "./onchain-scan-config.ts";
import { checkSafes, readSafe } from "./onchain-scan-detect.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { replayRange } from "./onchain-scan-replay.ts";
import { readerFor } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import * as broker from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import * as pool from "./rpc-pool-client.ts";
import { readRpcUsage } from "./rpc-usage-reader.ts";
import { openWatchCoinStore } from "./watch-coin-store.ts";
import * as watchWorker from "./watch-coin-worker.ts";
import { runBlockpiSample } from "../../scripts/blockpi-sample.mjs";

const { handleLeaseCommand, openRpcLeaseDb, readRpcLeaseSnapshot } = broker;
const { RpcPoolClient, RpcPoolError } = pool;

const NOW = Date.parse("2026-12-22T03:00:00Z");
const SECRET = "rpc-pm95-r1-secret-0123456789abcdef0123456789abcd";
const ADDR = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const OWNER_A = "0x3333333333333333333333333333333333333333";
const OWNER_B = "0x4444444444444444444444444444444444444444";
const BLOCKPI_KEY = "blockpi_fake_key_0123456789";
const BLOCKPI_BSC = `https://bsc.blockpi.network/v1/rpc/${BLOCKPI_KEY}`;
const ANKR_ETH = "https://rpc.ankr.com/eth/disabled_ankr_key_0123456789";
const ANKR_BSC = "https://rpc.ankr.com/bsc/disabled_ankr_key_0123456789";
const PLAN_EXPIRES = Date.parse("2027-01-08T05:15:28Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const hex = (n) => `0x${n.toString(16)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const addrWord = (a) => a.slice(2).padStart(64, "0");

function setup(t, extraEnv = {}) {
  pool.resetRpcPoolStateForTests?.();
  pool.resetP0DegradedBudgetForTests?.();
  const dir = mkdtempSync(join(tmpdir(), "rpc-pm95-r1-"));
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = {
    HOME: dir,
    SIGNAL_HUB_RUNTIME_DIR: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: SECRET,
    DRPC_API_KEY: "drpc_fake_key_for_pm95_r1_tests_1234",
    RPC_ANKR_ETH_URL: ANKR_ETH,
    RPC_ANKR_BASE_URL: "https://rpc.ankr.com/base/disabled_ankr_key_0123456789",
    RPC_ANKR_BSC_URL: ANKR_BSC,
    RPC_DRPC_MIN_INTERVAL_MS: "0",
    ...extraEnv,
  };
  return { dir, db, env };
}

function writeBlockpiSnapshot(dir, { at = NOW, checked = at - 60_000, remaining = 40_000_000, expires = PLAN_EXPIRES } = {}) {
  writeFileSync(
    join(dir, "rpc-blockpi.json"),
    JSON.stringify({ at, since: at, today: 0, month: 0, spent: 0, checked, remaining, total: 50_000_000, expires }),
  );
}

function hostOf(url) {
  const h = new URL(String(url)).host;
  if (h.includes("publicnode")) return "publicnode";
  if (h.includes("drpc")) return "drpc";
  if (h.includes("ankr")) return "ankr";
  if (h.includes("blockpi")) return "blockpi";
  return h;
}

/** Fake upstream: `handlers[provider](body)` returns a Response (or a promise of one); every attempt is logged. */
function upstream(handlers) {
  const hits = [];
  const fetchImpl = async (url, init) => {
    const provider = hostOf(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    hits.push({ provider, method: Array.isArray(body) ? "batch" : body.method, params: body.params });
    const handler = handlers[provider];
    if (!handler) return new Response("not found", { status: 404 });
    return handler(body);
  };
  const count = (provider, method) => hits.filter((h) => h.provider === provider && (!method || h.method === method)).length;
  return { hits, fetchImpl, count, providers: () => hits.map((h) => h.provider) };
}

const ok = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });
const rpcError = (code, message, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: 1, error: { code, message } }, { status });
const ankrDisabled = () =>
  Response.json({ error: "message: API key disabled, json-rpc code: -32051, rest code: 403" }, { status: 401 });

function localLease(db, dir, env, clientId = "pm95-r1", clock = () => NOW) {
  return new RpcLeaseClient({ clientId, env, localDb: db, runtimeRoot: dir, clock });
}

function leaseRows(db) {
  return db.prepare("SELECT lease_id, provider, status, granted_units, used_units, calls FROM rpc_leases ORDER BY issued_ms").all();
}

const activeLeases = (db) => db.prepare("SELECT COUNT(*) AS n FROM rpc_leases WHERE status = 'active'").get().n;

// ── Item 1: missing history is never stored as "no transfers" or "not a Safe" ──

test("R1 #1 watch-coin: archive route unavailable and PublicNode answers [] for the old range: cursor stays, chain step fails", async (t) => {
  const { dir, env } = setup(t, { RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC, WATCH_COIN_PUSH: "0" });
  // No rpc-blockpi.json: BlockPI is closed (fail-closed); Ankr key disabled (401).
  const head = 140_000_000;
  const cursor = 139_970_000;
  const up = upstream({
    publicnode: (body) => {
      if (body.method === "eth_blockNumber") return ok(hex(head));
      if (body.method === "eth_getLogs") return ok([]);
      return ok("0x0");
    },
    ankr: ankrDisabled,
  });
  const store = openWatchCoinStore(":memory:");
  t.after(() => store.close());
  store.commitBlocks("BTW", { toBlock: cursor, nowMs: NOW - 60_000, large: [], flows: [] });
  const result = await watchWorker.runWatchCoinCycle({ env, nowMs: NOW, store, fetchImpl: up.fetchImpl, coin: "BTW" });
  assert.equal(store.readCursor("BTW").block, cursor, "cursor must not move past unread blocks");
  assert.ok(result.errors.some((e) => e.startsWith("chain:")), `chain step must fail: ${JSON.stringify(result.errors)}`);
  assert.equal(up.count("publicnode", "eth_getLogs"), 0, "an old range is never read from PublicNode");
  assert.equal(existsSync(dir), true);
});

test("R1 #1 onchain-scan: getLogs on an old range with every archive node failing rejects; PublicNode is never asked", async (t) => {
  const { db, dir, env } = setup(t);
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const head = 26_683_405;
  const up = upstream({
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok([])),
    drpc: () => rpcError(27, "Unknown state", 400),
    ankr: ankrDisabled,
  });
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("ethereum", env, up.fetchImpl, meter, { priority: "P1", leaseClient: localLease(db, dir, env, "onchain-scan") });
  await reader.latest();
  await assert.rejects(() => reader.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(head - 70_000), toBlock: hex(head - 68_001) }], Array.isArray));
  assert.equal(up.count("publicnode", "eth_getLogs"), 0);
});

test("R1 #1 onchain-scan Safe queue: dRPC code 27 at the event block and PublicNode getCode \"0x\" never ends as not_safe", async (t) => {
  const { db, dir, env } = setup(t);
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const head = 26_683_405;
  const block = head - 10_000;
  const up = upstream({
    // PublicNode has no state that old but (in this fake) answers "0x"; at latest it is not a Safe either.
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok("0x")),
    drpc: () => rpcError(27, "Unknown state", 400),
    ankr: ankrDisabled,
  });
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("ethereum", env, up.fetchImpl, meter, { priority: "P1", leaseClient: localLease(db, dir, env, "onchain-scan") });
  await reader.latest();
  store.db.prepare("INSERT INTO safe_queue (chain, address, block, status, next_ms, updated_ms) VALUES ('ethereum', ?, ?, 'pending', 0, ?)").run(SAFE, block, NOW);
  await checkSafes(store, { chain: "ethereum", reader, nowMs: NOW });
  const row = store.db.prepare("SELECT status FROM safe_queue WHERE address = ?").get(SAFE);
  assert.notEqual(row.status, "not_safe", "no verdict without state at the event block");
  assert.equal(up.hits.some((h) => h.provider === "publicnode" && h.method === "eth_getCode" && h.params[1] !== "latest"), false);
});

test("R1 #1 readSafe: a historical eth_call answered with result null is a failure, never \"not a Safe\"", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_ETH_URL: "" });
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const head = 26_683_405;
  const up = upstream({
    publicnode: () => ok(hex(head)),
    drpc: () => ok(null),
  });
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("ethereum", env, up.fetchImpl, meter, { priority: "P1", leaseClient: localLease(db, dir, env, "onchain-scan") });
  await reader.latest();
  await assert.rejects(() => readSafe(reader, SAFE, hex(head - 10_000)));
});

// ── Item 2: altcoin-probe Safe probes use the reader's pooled client ──

test("R1 #2 altcoin-probe: with the pool on, Safe probes go through the pool (not PROBE_ETH_RPC[0]), count against the budget, revert = not a Safe", async (t) => {
  const { db, dir, env } = setup(t, { PROBE_ETH_RPC: ANKR_ETH });
  const threshold = `0x${word(2)}`;
  const owners = `0x${word(32)}${word(2)}${addrWord(OWNER_A)}${addrWord(OWNER_B)}`;
  let revert = false;
  const up = upstream({
    publicnode: (body) => {
      if (revert) return rpcError(3, "execution reverted");
      return ok(body.params[0].data === "0xe75235b8" ? threshold : owners);
    },
    ankr: ankrDisabled,
  });
  const trace = { nodes: new Map([[SAFE, { address: SAFE, creditedToExchange: 1_000 }]]), pending: [], flows: [] };
  const base = () => null;
  assert.equal(typeof probeWorker.enrichSources, "function", "enrichSources must be exported for this check");
  const reader = new ChainReader("ethereum", ["unused"], up.fetchImpl, 200, undefined, env);
  t.after(() => reader.close());
  const lookup = await probeWorker.enrichSources("ethereum", base, trace, reader, env);
  const entity = lookup("ethereum", SAFE);
  assert.equal(entity?.safe?.threshold, 2);
  assert.equal(up.count("ankr"), 0, "the disabled PROBE_ETH_RPC entry is never used for Safe probes");
  assert.equal(up.count("publicnode", "eth_call"), 2);

  // A revert is a normal "not a Safe" answer: no label, no error.
  revert = true;
  const reverted = await probeWorker.enrichSources("ethereum", base, trace, reader, env);
  assert.equal(reverted("ethereum", SAFE), null);

  // Every HTTP attempt counts against the per-coin budget (2 calls needed, budget 1: no label).
  const tight = new ChainReader("ethereum", ["unused"], up.fetchImpl, 1, undefined, env);
  t.after(() => tight.close());
  revert = false;
  const capped = await probeWorker.enrichSources("ethereum", base, trace, tight, env);
  assert.equal(capped("ethereum", SAFE), null);
  void db;
  void dir;
});

// ── Item 3: leases end with the cycle ──

test("R1 #3 a call still failing over after releaseAll never takes a new (orphan) lease", async (t) => {
  const { db, dir, env } = setup(t);
  let releaseSlow;
  const slow = new Promise((resolve) => (releaseSlow = resolve));
  const up = upstream({
    publicnode: (body) => (body.params[0].data === "0x01" ? rpcError(3, "execution reverted") : slow.then(() => new Response("busy", { status: 503 }))),
    drpc: () => ok("0x2a"),
    ankr: ankrDisabled,
  });
  const leaseClient = localLease(db, dir, env, "watch-coin");
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl: up.fetchImpl, leaseClient, clock: () => NOW });
  const fast = client.rpc("eth_call", [{ to: ADDR, data: "0x01" }, "latest"]);
  const late = client.rpc("eth_call", [{ to: ADDR, data: "0x02" }, "latest"]);
  await assert.rejects(fast);
  // The step failed (Promise.all would reject here) and the cycle releases its leases...
  await leaseClient.releaseAll();
  // ...then the slow branch gets its 503 and fails over.
  releaseSlow();
  await late.catch(() => undefined);
  await leaseClient.releaseAll();
  assert.equal(activeLeases(db), 0, `no lease may stay active: ${JSON.stringify(leaseRows(db))}`);
  assert.equal(up.count("drpc"), 0);
});

test("R1 #3 watch-coin waits for every branch before a step fails (allSettledOrThrow)", async () => {
  assert.equal(typeof watchWorker.allSettledOrThrow, "function");
  let lateDone = false;
  const late = new Promise((resolve) => setTimeout(() => { lateDone = true; resolve(1); }, 20));
  await assert.rejects(() => watchWorker.allSettledOrThrow([Promise.reject(new Error("first")), late]), /first/);
  assert.equal(lateDone, true, "the step ends only after every branch settled");
});

test("R1 #3 a release that fails is retried (bounded) until the broker confirms it", async (t) => {
  const { db, dir, env: base } = setup(t);
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  let failReleases = 1;
  const releases = [];
  const fetchImpl = async (_url, init) => {
    const body = String(init?.body ?? "{}");
    const action = JSON.parse(body).action;
    if (action === "release") {
      releases.push(action);
      if (failReleases-- > 0) return new Response("unavailable", { status: 503 });
    }
    const out = handleLeaseCommand({ db, body, nowMs: NOW, root: dir, env });
    return Response.json(out.body, { status: out.status });
  };
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl, clock: () => NOW });
  const got = await leaseClient.ensureLease({ chain: "bsc", priority: "P0", providers: ["publicnode"], methods: ["eth_call"] });
  assert.equal(got.ok, true);
  await leaseClient.recordUsage(got.lease, { units: 1, calls: 1 });
  await leaseClient.releaseAll();
  await leaseClient.releaseAll();
  const rows = leaseRows(db);
  assert.equal(rows[0].status, "released");
  assert.equal(rows[0].calls, 1);
  assert.ok(releases.length >= 2 && releases.length <= 3, `bounded retries, got ${releases.length}`);
});

test("R1 #3 an acquire whose answer was lost is retried with the same requestId: one lease, not two", async (t) => {
  const { db, dir, env: base } = setup(t);
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  let clock = NOW;
  let loseNext = true;
  const fetchImpl = async (_url, init) => {
    const body = String(init?.body ?? "{}");
    const out = handleLeaseCommand({ db, body, nowMs: clock, root: dir, env });
    if (JSON.parse(body).action === "acquire" && loseNext) {
      loseNext = false;
      throw new Error("socket hang up"); // committed on the broker, answer lost on the way back
    }
    return Response.json(out.body, { status: out.status });
  };
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl, clock: () => clock });
  const input = { chain: "bsc", priority: "P0", providers: ["publicnode"], methods: ["eth_call"] };
  const first = await leaseClient.ensureLease(input);
  assert.equal(first.ok, false);
  clock += 120_000; // past the local broker-unreachable cooldown, still inside the broker's dedup window
  const second = await leaseClient.ensureLease(input);
  assert.equal(second.ok, true);
  await leaseClient.unreserve(second.lease, second.reservedUnits); // the caller's reservation settles (no call made)
  await leaseClient.releaseAll();
  assert.equal(leaseRows(db).length, 1, `one lease only: ${JSON.stringify(leaseRows(db))}`);
  assert.equal(activeLeases(db), 0);
});

test("R1 #3 replayRange never uses the shared pool (no lease is left behind), even with RPC_POOL_MODE set", async (t) => {
  const { dir, env } = setup(t, { ALCHEMY_API_KEY: "", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent", ONCHAIN_SCAN_PUSH_SECRET_FILE: "/nonexistent" });
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const labelDb = new DatabaseSync(":memory:");
  t.after(() => labelDb.close());
  const from = 26_600_000;
  const up = upstream({
    publicnode: (body) => {
      if (body.method === "eth_blockNumber") return ok(hex(from + 1_000));
      if (body.method === "eth_getBlockByNumber") {
        const n = Number(body.params[0]);
        return ok({ number: hex(n), timestamp: hex(1_766_000_000 + (n - from) * 12), hash: `0x${word(n)}` });
      }
      if (body.method === "eth_getLogs") return ok([]);
      return ok("0x");
    },
  });
  await replayRange({ chain: "ethereum", fromBlock: from, toBlock: from + 20, stepBlocks: 10, prices: {}, store, labelDb, fetchImpl: up.fetchImpl, env });
  assert.ok(up.hits.length > 0);
  const ledger = join(dir, "market-alerts", "rpc-lease-broker.sqlite");
  const db = new DatabaseSync(ledger);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rpc_leases").get().n, 0, "the replay reads its own node, outside the pool");
});

// ── Item 4: dRPC quota can never be handed out twice ──

test("R1 #4 the reviewer's 40 CU day: a lease released near expiry with a call in flight never lets more than 40 CU out", async (t) => {
  const { db, dir, env } = setup(t, { RPC_DRPC_DAILY_CAP: "40", RPC_ANKR_ETH_URL: "" });
  let clock = NOW;
  let releaseSecond;
  const secondDone = new Promise((resolve) => (releaseSecond = resolve));
  let drpcCalls = 0;
  const fetchImpl = async () => {
    drpcCalls += 1;
    if (drpcCalls === 2) await secondDone;
    return ok({ number: "0x1", timestamp: "0x1", hash: `0x${word(1)}` });
  };
  const leaseClient = localLease(db, dir, env, "probe", () => clock);
  const client = new RpcPoolClient({ clientId: "probe", chain: "ethereum", priority: "P1", requireArchive: true, env, fetchImpl, leaseClient, clock: () => clock });
  const call = () => client.rpc("eth_getBlockByNumber", ["0x1", false]);
  await call(); // 20 CU at t = 0
  clock = NOW + 169_000;
  const second = call(); // in flight from t = 169 s
  await new Promise((resolve) => setTimeout(resolve, 5));
  clock = NOW + 171_000;
  const third = call().then(() => "sent", (e) => e);
  await new Promise((resolve) => setTimeout(resolve, 5));
  clock = NOW + 172_000;
  releaseSecond();
  await second;
  const thirdOutcome = await third;
  await leaseClient.releaseAll();
  assert.ok(drpcCalls * 20 <= 40, `dRPC got ${drpcCalls * 20} CU against a 40 CU day (third: ${thirdOutcome})`);
  const charged = db.prepare("SELECT SUM(used_units) AS u FROM rpc_pool_usage WHERE provider = 'drpc'").get().u;
  assert.ok(charged >= drpcCalls * 20, `ledger ${charged} must cover what was sent (${drpcCalls * 20})`);
});

test("R1 #4 the reviewer's 31-day stress (scaled): clients that crash before reporting can never push real dRPC use past the caps", async (t) => {
  // Monthly cap 31,000 CU -> daily ceiling floor(31,000 x 0.9 / 31) = 900 CU. Each day 2 clients take a 400 CU lease,
  // send 15 calls (300 CU, below the 80% report threshold) and die without reporting; then normal clients take leases
  // until the broker says no. Every call really sent is counted against what the broker allowed.
  const { db, dir, env } = setup(t, { RPC_DRPC_MONTHLY_CAP: "31000" });
  const dailyCap = 900;
  let clock = Date.parse("2027-01-01T00:10:00Z");
  const input = { chain: "base", priority: "P1", providers: ["drpc"], methods: ["eth_blockNumber"] };
  let monthTotal = 0;
  for (let day = 0; day < 31; day++) {
    let sentToday = 0;
    for (let crash = 0; crash < 2; crash++) {
      const dying = localLease(db, dir, env, `crash-${day}-${crash}`, () => clock);
      for (let i = 0; i < 15; i++) {
        const got = await dying.ensureLease(input);
        if (!got.ok) break;
        await dying.recordUsage(got.lease, { units: 20, calls: 1 });
        sentToday += 20;
      }
      // process dies: no report, no release
    }
    clock += 200_000; // the dead clients' leases expire
    const normal = localLease(db, dir, env, `normal-${day}`, () => clock);
    for (let i = 0; i < 200; i++) {
      const got = await normal.ensureLease(input);
      if (!got.ok) break;
      await normal.recordUsage(got.lease, { units: 20, calls: 1 });
      sentToday += 20;
    }
    await normal.releaseAll();
    assert.ok(sentToday <= dailyCap, `day ${day + 1}: ${sentToday} CU sent against a ${dailyCap} CU daily ceiling`);
    monthTotal += sentToday;
    clock += DAY - 200_000;
  }
  assert.ok(monthTotal <= 31_000, `month: ${monthTotal} CU sent against 31,000`);
});

test("R1 #4 control plane unreachable: P0 never falls back to dRPC (no offline allowance)", async (t) => {
  const { env: base } = setup(t, { RPC_ANKR_ETH_URL: "" });
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://broker.down.invalid/api/rpc-quota/lease" };
  const up = upstream({ publicnode: () => new Response("busy", { status: 503 }), drpc: () => ok("0x2a") });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("broker.down")) throw new Error("ECONNREFUSED");
    return up.fetchImpl(url, init);
  };
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl, clock: () => NOW });
  await assert.rejects(() => client.rpc("eth_call", [{ to: ADDR, data: "0x" }, "latest"]));
  assert.equal(up.count("drpc"), 0);
});

// ── Items 5 and 6: BlockPI sampler ──

const BLOCKPI_ENV = { RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC };
const packageAnswer = (expireTime = PLAN_EXPIRES) => ({
  jsonrpc: "2.0",
  id: 1,
  result: { totalCount: 1, details: [{ skuName: "Free", ruTotalAmount: 50_000_000, ruLeftAmount: 42_000_000, expireTime }] },
});

function samplerDirs(t) {
  const root = mkdtempSync(join(tmpdir(), "rpc-pm95-r1-sampler-"));
  const home = mkdtempSync(join(tmpdir(), "rpc-pm95-r1-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  return { root, home };
}

function acquireBlockpi(root, nowMs, priority = "P0") {
  const db = openRpcLeaseDb(join(root, "market-alerts", "rpc-lease-broker.sqlite"));
  try {
    return handleLeaseCommand({
      db, root, nowMs, env: { HOME: root, ...BLOCKPI_ENV },
      body: JSON.stringify({ action: "acquire", clientId: "t", providers: ["blockpi"], chain: "bsc", priority, requestedUnits: 1_000 }),
    }).body;
  } finally {
    db.close();
  }
}

test("R1 #5 sampler failures keep only fixed categories: no upstream text in the state file, the snapshot or the log line", async (t) => {
  const MARK = "UPSTREAM_ECHO_MARKER_7f3a";
  const answers = [
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: `${MARK}-code`, message: `${MARK} message` } }),
    () => new Response(`${MARK} not json at all`, { status: 200 }),
    () => new Response(`${MARK} gateway`, { status: 502 }),
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: `${MARK} message` } }),
  ];
  for (const answer of answers) {
    const { root, home } = samplerDirs(t);
    const out = await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW, fetchImpl: async () => answer(), home });
    assert.equal(out.status, "sample_failed");
    const files = ["rpc-blockpi.json", "rpc-blockpi-sampler.json"].map((f) => readFileSync(join(root, f), "utf8"));
    for (const text of [...files, out.message ?? ""]) assert.equal(text.includes(MARK), false, `leak: ${text}`);
    const state = JSON.parse(files[1]);
    assert.match(state.lastFailure, /^(timeout|network|bad_answer|error|http_[1-5]\d\d|rpc_-?\d{1,6})$/);
  }
});

test("R1 #6 a failed sample stops new BlockPI leases at once (not 6 h later); the next good sample reopens them", async (t) => {
  const { root, home } = samplerDirs(t);
  let fail = false;
  const fetchImpl = async () => (fail ? new Response("down", { status: 503 }) : Response.json(packageAnswer()));
  await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW, fetchImpl, home });
  assert.equal(acquireBlockpi(root, NOW + 1_000).granted, true);
  fail = true;
  await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW + HOUR, fetchImpl, home });
  const denied = acquireBlockpi(root, NOW + HOUR + 1_000);
  assert.equal(denied.granted, false, "P0 must not get BlockPI after a failed sample");
  fail = false;
  await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW + HOUR + 15 * 60_000, fetchImpl, home });
  assert.equal(acquireBlockpi(root, NOW + HOUR + 15 * 60_000 + 1_000).granted, true);
});

test("R1 #6 a BlockPI lease never outlives the plan: TTL capped at expiry and re-checked before every send", async (t) => {
  const { db, dir, env } = setup(t, { RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC });
  let clock = PLAN_EXPIRES - 28_000; // 05:15:00
  writeBlockpiSnapshot(dir, { at: clock, checked: clock - 60_000 });
  const up = upstream({ blockpi: () => ok([]), ankr: ankrDisabled });
  const leaseClient = localLease(db, dir, env, "watch-coin", () => clock);
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "bsc", priority: "P2", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient, clock: () => clock });
  const read = () => client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_010) }]);
  await read();
  const lease = leaseRows(db).find((r) => r.provider === "blockpi");
  const expires = db.prepare("SELECT expires_ms FROM rpc_leases WHERE lease_id = ?").get(lease.lease_id).expires_ms;
  assert.ok(expires <= PLAN_EXPIRES, `lease expires ${new Date(expires).toISOString()} after the plan`);
  clock = PLAN_EXPIRES + 2_000; // 05:15:30
  writeBlockpiSnapshot(dir, { at: clock - 30_000, checked: clock - 90_000 });
  await assert.rejects(read);
  assert.equal(up.count("blockpi"), 1, "no BlockPI request after the plan expired");
  await leaseClient.releaseAll();
});

test("R1 #6 the usage page and the broker agree on an expired plan that still shows a positive balance", (t) => {
  const { dir } = setup(t);
  const checked = PLAN_EXPIRES + 60_000;
  writeBlockpiSnapshot(dir, { at: checked, checked, remaining: 1_000_000, expires: PLAN_EXPIRES });
  const usage = readRpcUsage(checked + 1_000, dir, { HOME: dir });
  const pi = broker.readBlockpiSnapshotForBroker(dir, checked + 1_000);
  assert.equal(pi.planExpired, true);
  assert.notEqual(usage.plan, null, "the expired plan is shown, not dropped");
  assert.equal(usage.sampleExpired, true, "and its balance is not shown as usable");
});

// ── Item 7: batch classification and re-checks after the pacing wait ──

test("R1 #7 batch: HTTP 400 + code 15 is a rate limit (breaker opens, limited counted)", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_BASE_URL: "" });
  const up = upstream({ drpc: () => rpcError(15, "You reached free plan rate limit", 400) });
  const client = new RpcPoolClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env), clock: () => NOW });
  await assert.rejects(
    () => client.batch([{ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["0x1", false] }]),
    (err) => err instanceof RpcPoolError && err.kind === "rate_limit",
  );
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.drpc.status, "breaker_open");
  assert.equal(snap.providers.drpc.limitedToday, 1);
});

test("R1 #7 batch: an item with code 19 is a node failure (fail over), never returned as a success", async (t) => {
  const { db, dir, env } = setup(t);
  const header = { number: "0x1", timestamp: "0x5", hash: `0x${word(1)}` };
  const up = upstream({
    drpc: () => Response.json([{ jsonrpc: "2.0", id: 1, error: { code: 19, message: "Temporary internal error" } }]),
    ankr: () => Response.json([{ jsonrpc: "2.0", id: 1, result: header }]),
  });
  const leaseClient = localLease(db, dir, env);
  const client = new RpcPoolClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient, clock: () => NOW });
  const out = await client.batch([{ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["0x1", false] }]);
  assert.deepEqual(out, [{ jsonrpc: "2.0", id: 1, result: header }]);
  assert.deepEqual(up.providers(), ["drpc", "ankr"]);
  await leaseClient.releaseAll();
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.drpc.failuresToday, 1);
});

test("R1 #7 calls queued for a dRPC send slot re-check after the wait: after code 15 the other 19 are not sent", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_ETH_URL: "", RPC_DRPC_MIN_INTERVAL_MS: "1000" });
  const up = upstream({
    publicnode: () => new Response("Too Many Requests", { status: 429 }),
    drpc: () => rpcError(15, "You reached free plan rate limit"),
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.ceil(ms / 200)));
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env), clock: () => NOW, sleep });
  const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => client.latest()));
  assert.ok(outcomes.every((o) => o.status === "rejected"));
  assert.equal(up.count("drpc"), 1, `dRPC got ${up.count("drpc")} requests after answering code 15`);
});

// ── Suggestions 1 and 3 ──

test("R1 suggestion 1: a cached dRPC lease never takes latest reads away from PublicNode while PublicNode is healthy", async (t) => {
  const { db, dir, env } = setup(t);
  const head = 26_683_405;
  const up = upstream({
    publicnode: () => ok(hex(head)),
    drpc: () => ok("0x6080"),
  });
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env), clock: () => NOW });
  await client.latest();
  await client.rpc("eth_getCode", [ADDR, hex(head - 500)]); // old state: archive route (dRPC lease now cached)
  for (let i = 0; i < 21; i++) await client.latest();
  assert.equal(up.count("drpc", "eth_blockNumber"), 0);
  assert.equal(up.count("publicnode", "eth_blockNumber"), 22);
});

test("R1 suggestion 3: an empty BlockPI package is re-checked once a day, not every hour", async (t) => {
  const { root, home } = samplerDirs(t);
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return Response.json({ jsonrpc: "2.0", id: 1, result: { totalCount: 0, details: [] } });
  };
  for (let m = 0; m < 23 * 60; m += 5) await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW + m * 60_000, fetchImpl, home });
  assert.equal(calls, 1);
  await runBlockpiSample({ root, env: BLOCKPI_ENV, nowMs: NOW + DAY, fetchImpl, home });
  assert.equal(calls, 2);
  assert.equal(JSON.parse(readFileSync(join(root, "rpc-blockpi.json"), "utf8")).remaining, 0);
  assert.equal(acquireBlockpi(root, NOW + DAY + 1_000).granted, false);
});
