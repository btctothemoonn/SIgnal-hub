// PM #95 regressions: live/archive routing order, PublicNode fallback, dRPC codes 15/19/27, 100-block segments and
// pacing, dRPC daily ceiling, and concurrent lease acquisition (single flight, reservations, no lost usage).
// New exports are read through namespace imports so this file also runs (and fails) against the pre-fix code.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { scanBudget } from "./onchain-scan-config.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { readerFor } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import * as broker from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import * as pool from "./rpc-pool-client.ts";
import * as poolConfig from "./rpc-pool-config.ts";

const { handleLeaseCommand, openRpcLeaseDb, readRpcLeaseSnapshot } = broker;
const { RpcPoolClient, RpcPoolError } = pool;
const { loadRpcPoolConfig } = poolConfig;

const NOW = Date.parse("2026-12-22T03:00:00Z");
const SECRET = "rpc-pm95-secret-0123456789abcdef0123456789abcdef";
const ADDR = "0x1111111111111111111111111111111111111111";
const ANKR_ETH = "https://rpc.ankr.com/eth/disabled_ankr_key_0123456789";
const ANKR_BSC = "https://rpc.ankr.com/bsc/disabled_ankr_key_0123456789";
const BLOCKPI_BSC = "https://bsc.blockpi.network/v1/rpc/blockpi_fake_key_0123456789";
const hex = (n) => `0x${n.toString(16)}`;

function setup(t, extraEnv = {}) {
  pool.resetRpcPoolStateForTests?.();
  pool.resetP0DegradedBudgetForTests?.();
  const dir = mkdtempSync(join(tmpdir(), "rpc-pm95-"));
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
    DRPC_API_KEY: "drpc_fake_key_for_pm95_tests_123456",
    RPC_ANKR_ETH_URL: ANKR_ETH,
    RPC_ANKR_BASE_URL: "https://rpc.ankr.com/base/disabled_ankr_key_0123456789",
    RPC_ANKR_BSC_URL: ANKR_BSC,
    RPC_DRPC_MIN_INTERVAL_MS: "0",
    ...extraEnv,
  };
  return { dir, db, env };
}

/** A fresh BlockPI sample (as the standalone sampler writes it) so the broker admits BlockPI leases. */
function writeBlockpiSnapshot(dir, at = NOW) {
  writeFileSync(
    join(dir, "rpc-blockpi.json"),
    JSON.stringify({
      at,
      since: at,
      today: 0,
      month: 0,
      spent: 0,
      checked: at - 60_000,
      remaining: 40_000_000,
      total: 50_000_000,
      expires: Date.parse("2027-01-08T05:15:28Z"),
    }),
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

/** Fake upstream: `handlers[provider](body)` returns a Response; every attempt is logged. */
function upstream(handlers) {
  const hits = [];
  const fetchImpl = async (url, init) => {
    const provider = hostOf(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    hits.push({ provider, method: Array.isArray(body) ? "batch" : body.method, params: body.params });
    const handler = handlers[provider];
    if (!handler) throw new Error(`unexpected provider ${provider}`);
    return handler(body);
  };
  return { hits, fetchImpl, providers: () => hits.map((h) => h.provider) };
}

const ok = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });
const rpcError = (code, message, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: 1, error: { code, message } }, { status });
const ankrDisabled = () =>
  Response.json({ error: "message: API key disabled, json-rpc code: -32051, rest code: 403" }, { status: 401 });

function localLease(db, dir, env, clientId = "pm95") {
  return new RpcLeaseClient({ clientId, env, localDb: db, runtimeRoot: dir, clock: () => NOW });
}

function newClient(opts) {
  return new RpcPoolClient({ clock: () => NOW, ...opts });
}

// ── 1. Routing order ──

test("default routes: live = PublicNode first, archive = dRPC first (ETH/Base) or BlockPI first (BSC), Ankr always last", () => {
  const { routing } = loadRpcPoolConfig({ HOME: "/nonexistent-pm95" });
  assert.deepEqual(routing["bsc:live"], ["publicnode", "blockpi", "drpc", "ankr"]);
  assert.deepEqual(routing["ethereum:live"], ["publicnode", "drpc", "ankr"]);
  assert.deepEqual(routing["base:live"], ["publicnode", "drpc", "ankr"]);
  assert.deepEqual(routing["bsc:archive"], ["blockpi", "ankr"]);
  assert.deepEqual(routing["ethereum:archive"], ["drpc", "ankr"]);
  assert.deepEqual(routing["base:archive"], ["drpc", "ankr"]);
  for (const [key, route] of Object.entries(routing)) {
    assert.equal(route.at(-1), "ankr", `${key}: Ankr must be last`);
  }
});

test("rpc-pool.json route overrides can never put dRPC or PublicNode on the BSC archive route", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-pm95-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "rpc-pool.json");
  writeFileSync(file, JSON.stringify({ routing: { "bsc:archive": ["drpc", "publicnode", "blockpi", "ankr"] } }));
  const { routing } = loadRpcPoolConfig({ HOME: dir, RPC_POOL_CONFIG_FILE: file });
  assert.deepEqual(routing["bsc:archive"], ["blockpi", "ankr"]);
});

// ── 2. PublicNode fallback and archive classification ──

test("ETH live read: PublicNode HTTP 503 falls back to dRPC; the disabled Ankr key is never reached", async (t) => {
  const { db, dir, env } = setup(t);
  const up = upstream({
    publicnode: () => new Response("busy", { status: 503 }),
    drpc: () => ok("0x2a"),
    ankr: ankrDisabled,
  });
  const client = newClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  assert.equal(await client.rpc("eth_call", [{ to: ADDR, data: "0x" }, "latest"]), "0x2a");
  assert.deepEqual(up.providers(), ["publicnode", "drpc"]);
});

test("PublicNode history refusal with unknown head moves the read to the archive route (not to the next live node)", async (t) => {
  const { db, dir, env } = setup(t);
  writeBlockpiSnapshot(dir);
  const up = upstream({
    publicnode: () => rpcError(-32602, "Archive requests require a personal token. Get one at: https://www.allnodes.com"),
    blockpi: () => ok([{ logIndex: "0x0" }]),
    drpc: () => rpcError(27, "Unknown state"),
    ankr: ankrDisabled,
  });
  const client = newClient({
    clientId: "altcoin-probe", chain: "bsc", priority: "P1", env: { ...env, RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC },
    fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env),
  });
  const logs = await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_099) }]);
  assert.equal(logs.length, 1);
  assert.deepEqual(up.providers(), ["publicnode", "blockpi"], "BSC history goes to BlockPI, never dRPC");
});

test("with a known head, an old BSC read goes straight to BlockPI; a recent one stays on PublicNode", async (t) => {
  const { db, dir, env } = setup(t);
  writeBlockpiSnapshot(dir);
  const head = 140_000_000;
  const up = upstream({
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok([])),
    blockpi: () => ok([]),
  });
  const client = newClient({
    clientId: "altcoin-probe", chain: "bsc", priority: "P1", env: { ...env, RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC },
    fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env),
  });
  assert.equal(await client.latest(), head);
  await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(head - 1_000), toBlock: hex(head) }]);
  await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(head - 100_000), toBlock: hex(head - 95_001) }]);
  await client.rpc("eth_call", [{ to: ADDR, data: "0x" }, hex(head - 50_000)]);
  assert.deepEqual(up.providers(), ["publicnode", "publicnode", "blockpi", "blockpi"]);
});

test("altcoin-probe ChainReader and onchain-scan readers mark historical reads as archive", async (t) => {
  const { db, dir, env } = setup(t, { RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC });
  // ChainReader builds its own pool client on the real clock, so the BlockPI sample must be fresh in real time.
  writeBlockpiSnapshot(dir, Date.now());
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const head = 26_683_405;
  const up = upstream({
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok("0x6080")),
    drpc: () => ok("0x6080"),
    blockpi: (body) => (body.method === "eth_blockNumber" ? ok(hex(140_000_000)) : ok([])),
  });
  // onchain-scan: getCode at an event block 500 blocks back on Ethereum (PublicNode keeps ~127 blocks of state).
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("ethereum", env, up.fetchImpl, meter, { priority: "P1", leaseClient: localLease(db, dir, env, "onchain-scan") });
  await reader.latest();
  await reader.rpc("eth_getCode", [ADDR, hex(head - 500)]);
  assert.deepEqual(up.providers(), ["publicnode", "drpc"]);

  // altcoin-probe (BSC): 24 h transfer windows reach far beyond PublicNode's ~1-2 h of BSC history.
  up.hits.length = 0;
  const bscHead = 140_000_000;
  const upBsc = upstream({
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(bscHead)) : ok([])),
    blockpi: () => ok([]),
  });
  const probe = new ChainReader("bsc", [], upBsc.fetchImpl, 50, undefined, env);
  try {
    assert.equal(await probe.latest(), bscHead);
    await probe.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(bscHead - 190_000), toBlock: hex(bscHead - 185_001) }]);
  } finally {
    await probe.close();
  }
  assert.deepEqual(upBsc.providers(), ["publicnode", "blockpi"]);
});

test("a read judged historical fails (retryable) when every archive provider fails: no last try on PublicNode (PM #95 R1)", async (t) => {
  const { db, dir, env } = setup(t);
  const head = 26_683_405;
  const up = upstream({
    publicnode: (body) => (body.method === "eth_blockNumber" ? ok(hex(head)) : ok([{ logIndex: "0x1" }])),
    drpc: () => new Response("upstream down", { status: 502 }),
    ankr: ankrDisabled,
  });
  const client = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  await client.latest();
  // PublicNode may answer an old range with [] (it would be stored as "no transfers"): the read must fail instead.
  await assert.rejects(
    () => client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(head - 20_000), toBlock: hex(head - 19_950) }]),
    (err) => err instanceof RpcPoolError && err.transient,
  );
  assert.deepEqual(up.providers(), ["publicnode", "drpc", "ankr"]);
});

// ── 3. dRPC error codes ──

test("dRPC code 15 is a rate limit: shared breaker opens, limited is counted, and the read moves to the next node", async (t) => {
  const { db, dir, env } = setup(t);
  const up = upstream({
    drpc: () => rpcError(15, "Too fast, slow down"), // code alone must decide, whatever the wording
    ankr: () => ok("0x2a"),
  });
  const leaseClient = localLease(db, dir, env);
  const client = newClient({ clientId: "watch-coin", chain: "ethereum", priority: "P2", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient });
  assert.equal(await client.rpc("eth_call", [{ to: ADDR, data: "0x" }, "0x1"]), "0x2a");
  assert.deepEqual(up.providers(), ["drpc", "ankr"]);
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.drpc.status, "breaker_open");
  assert.equal(snap.providers.drpc.limitedToday, 1);
  await leaseClient.releaseAll();
});

test("dRPC code 19 in the middle of a segmented eth_getLogs fails the whole read over; partial or empty logs are never returned", async (t) => {
  const { db, dir, env } = setup(t);
  let drpcCalls = 0;
  const up = upstream({
    drpc: (body) => {
      drpcCalls += 1;
      // Live check 2026-12-22: dRPC sends code 19 with HTTP 500.
      return drpcCalls === 2 ? rpcError(19, "Temporary internal error", 500) : ok([{ blockNumber: body.params[0].fromBlock }]);
    },
    ankr: () => ok([{ blockNumber: "0x1" }, { blockNumber: "0x2" }, { blockNumber: "0x3" }]),
  });
  const client = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  const logs = await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1), toBlock: hex(250) }]);
  assert.equal(logs.length, 3, "answer comes from the next node, not the 1 log dRPC returned before failing");
  assert.deepEqual(up.providers(), ["drpc", "drpc", "ankr"]);

  // With no other node the read rejects: code 19 is never "no logs".
  const only = setup(t, { RPC_ANKR_ETH_URL: "" });
  const solo = upstream({ drpc: () => rpcError(19, "Temporary internal error") });
  const soloClient = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", requireArchive: true, env: only.env, fetchImpl: solo.fetchImpl, leaseClient: localLease(only.db, only.dir, only.env) });
  await assert.rejects(
    () => soloClient.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1), toBlock: hex(50) }]),
    (err) => err instanceof RpcPoolError && err.kind === "rpc",
  );
  // Same with the HTTP 500 the live endpoint actually uses: a node failure, never "no logs".
  const only500 = setup(t, { RPC_ANKR_ETH_URL: "" });
  const solo500 = upstream({ drpc: () => rpcError(19, "Temporary internal error", 500) });
  const client500 = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", requireArchive: true, env: only500.env, fetchImpl: solo500.fetchImpl, leaseClient: localLease(only500.db, only500.dir, only500.env) });
  await assert.rejects(
    () => client500.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1), toBlock: hex(50) }]),
    (err) => err instanceof RpcPoolError && err.transient,
  );
});

test("dRPC code 27 (Unknown state) is missing history: next archive node answers, or the read rejects as history", async (t) => {
  const { db, dir, env } = setup(t);
  // Live check 2026-12-22: dRPC sends code 27 with HTTP 400.
  const up = upstream({ drpc: () => rpcError(27, "Unknown state", 400), ankr: () => ok([{ logIndex: "0x0" }]) });
  const client = newClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  const logs = await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(5), toBlock: hex(9) }]);
  assert.equal(logs.length, 1);
  assert.deepEqual(up.providers(), ["drpc", "ankr"]);

  const only = setup(t, { RPC_ANKR_BASE_URL: "" });
  const solo = upstream({ drpc: () => rpcError(27, "Unknown state", 400) });
  const soloClient = newClient({ clientId: "altcoin-probe", chain: "base", priority: "P1", requireArchive: true, env: only.env, fetchImpl: solo.fetchImpl, leaseClient: localLease(only.db, only.dir, only.env) });
  await assert.rejects(
    () => soloClient.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(5), toBlock: hex(9) }]),
    (err) => err instanceof RpcPoolError && err.kind === "history",
  );
});

test("eth_getLogs answered with a non-list is a failure, never an empty result", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_ETH_URL: "" });
  const up = upstream({ drpc: () => ok(null) });
  const client = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  await assert.rejects(
    () => client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(5), toBlock: hex(9) }]),
    (err) => err instanceof RpcPoolError && err.kind === "bad_response",
  );
});

// ── 4. 100-block boundary and pacing ──

test("dRPC eth_getLogs: 100 blocks inclusive is one request, 101 blocks is two (100 + 1)", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_ETH_URL: "" });
  const up = upstream({ drpc: () => ok([]) });
  const client = newClient({ clientId: "altcoin-probe", chain: "ethereum", priority: "P1", requireArchive: true, env, fetchImpl: up.fetchImpl, leaseClient: localLease(db, dir, env) });
  await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_099) }]);
  assert.equal(up.hits.length, 1);
  up.hits.length = 0;
  await client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_100) }]);
  assert.deepEqual(
    up.hits.map((h) => [Number(h.params[0].fromBlock), Number(h.params[0].toBlock)]),
    [[1_000, 1_099], [1_100, 1_100]],
  );
});

test("dRPC requests are paced at least RPC_DRPC_MIN_INTERVAL_MS apart (default 1 s), across segments and clients", async (t) => {
  const { db, dir, env } = setup(t, { RPC_ANKR_ETH_URL: "", RPC_DRPC_MIN_INTERVAL_MS: "" });
  assert.equal(loadRpcPoolConfig(env).providers.drpc.minIntervalMs, 1_000);
  let clock = NOW;
  const sent = [];
  const fetchImpl = async () => {
    sent.push(clock);
    return ok([]);
  };
  const sleep = async (ms) => {
    clock += ms;
  };
  const leaseClient = new RpcLeaseClient({ clientId: "pace", env, localDb: db, runtimeRoot: dir, clock: () => clock });
  const mk = () => new RpcPoolClient({ clientId: "pace", chain: "ethereum", priority: "P1", requireArchive: true, env, fetchImpl, leaseClient, clock: () => clock, sleep });
  await mk().rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1), toBlock: hex(300) }]);
  await mk().rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1), toBlock: hex(50) }]);
  assert.equal(sent.length, 4);
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i] - sent[i - 1] >= 1_000, `gap ${sent[i] - sent[i - 1]} ms`);
});

// ── 5. dRPC daily ceiling ──

test("dRPC daily ceiling = floor(monthly cap × 0.9 / 31); env may lower it but never raise it", () => {
  const base = { HOME: "/nonexistent-pm95" };
  assert.equal(loadRpcPoolConfig(base).providers.drpc.dailyCap, 1_451_612);
  assert.equal(loadRpcPoolConfig({ ...base, RPC_DRPC_DAILY_CAP: "5000000" }).providers.drpc.dailyCap, 1_451_612);
  assert.equal(loadRpcPoolConfig({ ...base, RPC_DRPC_DAILY_CAP: "800000" }).providers.drpc.dailyCap, 800_000);
  assert.equal(loadRpcPoolConfig({ ...base, RPC_DRPC_MONTHLY_CAP: "45000000" }).providers.drpc.dailyCap, 1_306_451);
  assert.ok(1_451_612 * 31 <= 50_000_000 * 0.9);
});

test("broker stops granting dRPC once today's usage reaches the daily ceiling, even with monthly quota left", (t) => {
  const { db, dir, env } = setup(t);
  const acquire = (units, nowMs = NOW) =>
    handleLeaseCommand({
      db, root: dir, env, nowMs,
      body: JSON.stringify({ action: "acquire", clientId: "c", providers: ["drpc"], chain: "ethereum", priority: "P0", requestedUnits: units }),
    }).body;
  const first = acquire(500_000);
  assert.equal(first.granted, true);
  handleLeaseCommand({
    db, root: dir, env, nowMs: NOW + 1,
    body: JSON.stringify({ action: "release", leaseId: first.lease.leaseId, clientId: "c", usedUnits: 1_451_000, calls: 1 }),
  });
  const capped = acquire(10_000, NOW + 2);
  assert.equal(capped.granted, true);
  assert.equal(capped.lease.grantedUnits, 612, "grant is clipped to what is left of today's ceiling");
  handleLeaseCommand({
    db, root: dir, env, nowMs: NOW + 3,
    body: JSON.stringify({ action: "release", leaseId: capped.lease.leaseId, clientId: "c", usedUnits: 612, calls: 1 }),
  });
  const denied = acquire(60, NOW + 4);
  assert.equal(denied.granted, false);
  assert.equal(denied.reason, "daily_cap_reached");
  // Next UTC day the ceiling resets.
  const tomorrow = acquire(60, Date.parse("2026-12-23T00:00:05Z"));
  assert.equal(tomorrow.granted, true);
});

// ── 6. Concurrent lease acquisition ──

function delayedBroker(db, dir, env, counter) {
  return async (_url, init) => {
    const body = String(init?.body ?? "{}");
    const action = JSON.parse(body).action;
    counter[action] = (counter[action] ?? 0) + 1;
    await new Promise((r) => setTimeout(r, 5));
    const out = handleLeaseCommand({ db, body, nowMs: NOW, root: dir, env });
    return Response.json(out.body, { status: out.status });
  };
}

function leaseRows(db) {
  return db.prepare("SELECT lease_id, status, granted_units, used_units, calls FROM rpc_leases ORDER BY issued_ms").all();
}

test("20 concurrent calls on one lease client acquire ONE lease; all 20 calls are reported and nothing expires", async (t) => {
  const { db, dir, env: base } = setup(t);
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  const counter = {};
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl: delayedBroker(db, dir, env, counter), clock: () => NOW });
  const up = upstream({ publicnode: () => ok("0x01") });
  const client = newClient({ clientId: "watch-coin", chain: "ethereum", priority: "P0", env, fetchImpl: up.fetchImpl, leaseClient });
  const results = await Promise.all(Array.from({ length: 20 }, () => client.rpc("eth_call", [{ to: ADDR, data: "0x" }, "latest"])));
  assert.equal(results.length, 20);
  assert.equal(counter.acquire, 1, "one broker acquire for 20 concurrent callers");
  await leaseClient.releaseAll();
  const rows = leaseRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "released");
  assert.equal(rows[0].calls, 20);
  assert.equal(rows[0].used_units, 20);
  // Nothing left active: the broker can never later expire an orphan lease from this cycle.
  broker.reclaimExpiredLeases(db, NOW + 10 * 60_000);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rpc_leases WHERE status = 'expired'").get().n, 0);
});

test("concurrent callers never spend more than a lease grants: 25 callers on 20-unit leases take two leases", async (t) => {
  const { db, dir, env: base } = setup(t);
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  const counter = {};
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl: delayedBroker(db, dir, env, counter), clock: () => NOW });
  const input = { chain: "bsc", priority: "P0", providers: ["publicnode"], methods: ["eth_call"] };
  const results = await Promise.all(Array.from({ length: 25 }, () => leaseClient.ensureLease(input)));
  assert.ok(results.every((r) => r.ok));
  const perLease = new Map();
  for (const r of results) perLease.set(r.lease.leaseId, (perLease.get(r.lease.leaseId) ?? 0) + 1);
  assert.equal(counter.acquire, 2);
  for (const [id, holders] of perLease) {
    const granted = results.find((r) => r.lease.leaseId === id).lease.grantedUnits;
    assert.ok(holders <= granted, `${holders} holders on a ${granted}-unit lease`);
  }
  await Promise.all(results.map((r) => leaseClient.recordUsage(r.lease, { units: 1, calls: 1 })));
  await leaseClient.releaseAll();
  const rows = leaseRows(db);
  assert.equal(rows.reduce((sum, r) => sum + r.calls, 0), 25, "every call reported, none dropped");
  assert.ok(rows.every((r) => r.status === "released" && r.used_units <= r.granted_units));
});

test("a lease replaced or released while a call is in flight still gets that call's usage", async (t) => {
  const { db, dir, env: base } = setup(t);
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  const counter = {};
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl: delayedBroker(db, dir, env, counter), clock: () => NOW });
  const input = { chain: "bsc", priority: "P0", providers: ["publicnode"], methods: ["eth_call"], requestedUnits: 2 };
  const a = await leaseClient.ensureLease(input);
  const b = await leaseClient.ensureLease(input);
  assert.equal(a.lease.leaseId, b.lease.leaseId);
  // Lease full (2 of 2 reserved): the next caller retires it and takes a fresh lease while a and b are in flight.
  const c = await leaseClient.ensureLease(input);
  assert.notEqual(c.lease.leaseId, a.lease.leaseId);
  await leaseClient.recordUsage(a.lease, { units: 1, calls: 1 });
  await leaseClient.recordUsage(b.lease, { units: 1, calls: 1, failures: 1 });
  await leaseClient.recordUsage(c.lease, { units: 1, calls: 1 });
  await leaseClient.releaseAll();
  // A straggler recording after releaseAll is still reported against its (released) lease.
  await leaseClient.recordUsage(c.lease, { units: 0, calls: 1 });
  const rows = leaseRows(db);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "released"));
  assert.deepEqual(rows.map((r) => r.calls), [2, 2]);
  assert.equal(db.prepare("SELECT SUM(calls) AS n FROM rpc_pool_usage").get().n, 4);
});
