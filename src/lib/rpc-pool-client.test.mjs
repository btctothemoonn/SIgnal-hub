import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { scanBudget } from "./onchain-scan-config.ts";
import { RpcMeter, ScanBudgetError } from "./onchain-scan-meter.ts";
import { readerFor } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { handleLeaseCommand, openRpcLeaseDb, readRpcLeaseSnapshot } from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import { rpcLocalMeter } from "./rpc-local-meter.ts";
import {
  resetP0DegradedBudgetForTests,
  resetRpcPoolStateForTests,
  RpcPoolClient,
  RpcPoolError,
  segmentGetLogsFilter,
} from "./rpc-pool-client.ts";
import {
  DRPC_MAX_GETLOGS_RANGE,
  isRpcPoolEnabled,
  readDrpcKey,
  resolveProviderEndpoint,
} from "./rpc-pool-config.ts";

const NOW = Date.parse("2026-12-19T11:00:00Z");
const TEST_SECRET = "rpc-pool-client-secret-0123456789abcdef0123456789";

function tempDir(t) {
  // Pacing slots and chain heads are process-wide: start every test from a clean slate.
  resetRpcPoolStateForTests();
  const dir = mkdtempSync(join(tmpdir(), "rpc-pool-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("feature flag defaults to off for zero regression, and dRPC key loads cleanly from local file without leaking", (t) => {
  const dir = tempDir(t);
  const cfgDir = join(dir, ".config", "signal-hub");
  mkdirSync(cfgDir, { recursive: true });
  const fakeKey = "drpc_synthetic_test_key_AbCdEf1234567890";
  writeFileSync(join(cfgDir, "drpc-key"), `${fakeKey}\n`);

  const baseEnv = { HOME: dir };
  assert.equal(isRpcPoolEnabled(baseEnv), false);
  assert.equal(readDrpcKey(baseEnv), fakeKey);

  const url = resolveProviderEndpoint("drpc", "bsc", baseEnv);
  assert.ok(url?.includes("lb.drpc.org/ogrpc?network=bsc&dkey="));
  assert.ok(url?.includes(fakeKey));
});

test("dRPC eth_getLogs strictly enforces 100-block max range segmentation and merges logs without leaking key on error", async (t) => {
  const dir = tempDir(t);
  const cfgDir = join(dir, ".config", "signal-hub");
  mkdirSync(cfgDir, { recursive: true });
  const fakeKey = "drpc_secret_key_never_print_9876543210";
  writeFileSync(join(cfgDir, "drpc-key"), `${fakeKey}\n`);

  // Pure segmentation helper check: 250 blocks -> [100, 100, 50]
  const seg = segmentGetLogsFilter(
    { address: "0x1111111111111111111111111111111111111111", fromBlock: "0x64", toBlock: "0x15d" }, // 100..349 = 250 blocks
    DRPC_MAX_GETLOGS_RANGE,
  );
  assert.equal(seg.truncated, false);
  assert.equal(seg.segments.length, 3);
  assert.deepEqual(
    seg.segments.map((s) => [Number(s.fromBlock), Number(s.toBlock)]),
    [
      [100, 199],
      [200, 299],
      [300, 349],
    ],
  );

  // Full RpcPoolClient execution routed to dRPC
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_DRPC_MONTHLY_CAP: "50000000",
    RPC_DRPC_MIN_INTERVAL_MS: "0", // pacing has its own test (fake clock); keep this one fast
  };
  const leaseClient = new RpcLeaseClient({
    clientId: "onchain-scan",
    env,
    localDb: db,
    runtimeRoot: dir,
    clock: () => NOW,
  });

  const observedRanges = [];
  const fetchImpl = async (url, init) => {
    assert.ok(url.includes("lb.drpc.org"));
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.method, "eth_getLogs");
    const filter = body.params[0];
    const from = Number(filter.fromBlock);
    const to = Number(filter.toBlock);
    assert.ok(to - from + 1 <= 100, `dRPC getLogs span ${to - from + 1} exceeded 100 blocks`);
    observedRanges.push([from, to]);
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: [{ blockNumber: filter.fromBlock, logIndex: "0x0" }],
    });
  };

  const client = new RpcPoolClient({
    clientId: "onchain-scan",
    chain: "base",
    priority: "P1",
    requireArchive: true, // forces dRPC (no ankr configured for base, no publicnode for archive)
    env,
    fetchImpl,
    leaseClient,
    clock: () => NOW,
  });

  const logs = await client.rpc("eth_getLogs", [
    { address: "0x1111111111111111111111111111111111111111", fromBlock: "0x64", toBlock: "0x15d" },
  ]);
  assert.equal(observedRanges.length, 3);
  assert.deepEqual(observedRanges, [
    [100, 199],
    [200, 299],
    [300, 349],
  ]);
  assert.equal(logs.length, 3);
  await leaseClient.releaseAll();

  // Verify usage reconciled in broker DB (3 * 60 CU = 180 CU) and zero key leakage anywhere in snapshot
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.drpc.usedMonth, 180);
  assert.equal(snap.providers.drpc.callsMonth, 3);
  assert.equal(JSON.stringify(snap).includes(fakeKey), false);

  // Now simulate upstream error echoing the full URL + key -> RpcPoolClient must redact key completely!
  const leakyClient = new RpcPoolClient({
    clientId: "onchain-scan",
    chain: "base",
    priority: "P1",
    requireArchive: true,
    env,
    // PM #95 R1: releaseAll ends a lease client's cycle (no new leases after it), so a new cycle gets a new client.
    leaseClient: new RpcLeaseClient({ clientId: "onchain-scan", env, localDb: db, runtimeRoot: dir, clock: () => NOW + 2_000 }),
    clock: () => NOW + 2_000,
    fetchImpl: async (url) => {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: `execution reverted at ${url} with key=${fakeKey}` },
      });
    },
  });
  await assert.rejects(
    () => leakyClient.rpc("eth_call", [{ to: "0x0", data: "0x" }, "latest"]),
    (error) => {
      assert.ok(error instanceof RpcPoolError);
      assert.equal(error.kind, "revert");
      assert.equal(error.message.includes(fakeKey), false, "dRPC key must never leak in error message");
      assert.equal(error.message.includes("dkey="), false, "query string must never leak in error message");
      return true;
    },
  );
});

test("graceful degradation & local cooldown when lease broker is unreachable (P1/P2 degrade to PublicNode or pause; P0 keeps running)", async (t) => {
  const dir = tempDir(t);
  let now = NOW;
  let brokerCalls = 0;
  let publicCalls = 0;

  const env = {
    HOME: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://broker.invalid/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_ANKR_BSC_URL: "https://rpc.ankr.com/bsc/fake_ankr_token_12345678",
    RPC_LEASE_UNAVAILABLE_COOLDOWN_MS: "60000",
  };

  const fetchImpl = async (url) => {
    if (url.includes("broker.invalid")) {
      brokerCalls += 1;
      throw new Error("ECONNREFUSED broker down");
    }
    if (url.includes("publicnode.com")) {
      publicCalls += 1;
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1234" });
    }
    throw new Error(`unexpected paid call to ${url} while broker down for P1`);
  };

  const sharedLeaseClient = new RpcLeaseClient({
    clientId: "altcoin-probe",
    env,
    fetchImpl,
    clock: () => now,
  });

  // P1 live call degrades immediately to PublicNode and opens 60s broker-unreachable cooldown
  const p1Live = new RpcPoolClient({
    clientId: "altcoin-probe",
    chain: "bsc",
    priority: "P1",
    requireArchive: false,
    env,
    fetchImpl,
    leaseClient: sharedLeaseClient,
    clock: () => now,
  });

  assert.equal(await p1Live.latest(), 0x1234);
  assert.equal(p1Live.activeProvider, "publicnode");
  assert.equal(brokerCalls, 1);
  assert.equal(publicCalls, 1);

  // Second call within 60s cooldown must NOT hit the unreachable broker again!
  now += 10_000;
  assert.equal(await p1Live.latest(), 0x1234);
  assert.equal(brokerCalls, 1, "broker-unreachable cooldown must prevent spamming unreachable broker");
  assert.equal(publicCalls, 2);

  // P2 archive-only call pauses cleanly instead of blindly spending paid quota or falling back to pruned PublicNode
  const p2Archive = new RpcPoolClient({
    clientId: "watch-coin",
    chain: "bsc",
    priority: "P2",
    requireArchive: true,
    env,
    fetchImpl,
    leaseClient: sharedLeaseClient,
    clock: () => now,
  });
  await assert.rejects(
    () => p2Archive.latest(),
    (err) => err instanceof RpcPoolError && err.kind === "degraded",
  );

  // P0 live call still succeeds smoothly via PublicNode fallback
  const p0Live = new RpcPoolClient({
    clientId: "watch-coin",
    chain: "bsc",
    priority: "P0",
    requireArchive: false,
    env,
    fetchImpl,
    leaseClient: sharedLeaseClient,
    clock: () => now,
  });
  assert.equal(await p0Live.latest(), 0x1234);
  assert.equal(publicCalls, 3);
});

test("429 rate-limit trips shared broker circuit breaker and automatically fails over to next provider", async (t) => {
  const dir = tempDir(t);
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_ANKR_BSC_URL: "https://rpc.ankr.com/bsc/fake_ankr_token_12345678",
    DRPC_API_KEY: "fake_drpc_key_for_failover_12345",
    RPC_DRPC_MIN_INTERVAL_MS: "0",
  };
  const leaseClient = new RpcLeaseClient({
    clientId: "watch-coin",
    env,
    localDb: db,
    runtimeRoot: dir,
    clock: () => NOW,
  });

  const hits = [];
  const fetchImpl = async (url) => {
    // PM #95: live BSC reads go to PublicNode first; its 429 must fail over to the next live provider (dRPC).
    if (url.includes("publicnode.com")) {
      hits.push("publicnode");
      return new Response("rate limited", { status: 429 });
    }
    if (url.includes("ankr.com")) {
      hits.push("ankr");
      return new Response("rate limited", { status: 429 });
    }
    if (url.includes("drpc.org")) {
      hits.push("drpc");
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x2a" });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const client = new RpcPoolClient({
    clientId: "watch-coin",
    chain: "bsc",
    priority: "P0",
    requireArchive: false,
    env,
    fetchImpl,
    leaseClient,
    clock: () => NOW,
  });

  assert.equal(await client.latest(), 42);
  assert.deepEqual(hits, ["publicnode", "drpc"]);
  assert.equal(client.activeProvider, "drpc");

  // Verify broker opened shared breaker on PublicNode so other workers skip it, but only briefly (2 min for a
  // PublicNode 429) so live traffic returns to the free node instead of burning quota for 15 minutes.
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.publicnode.status, "breaker_open");
  assert.equal(snap.providers.publicnode.breakerUntilMs, NOW + 2 * 60_000);
  assert.equal(snap.providers.ankr.status === "breaker_open", false, "Ankr sits last and was never tried");

  await leaseClient.releaseAll();
});

test("consumer integration: altcoin-probe ChainReader and onchain-scan readerFor route through shared pool when enabled", async (t) => {
  const dir = tempDir(t);
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  const store = openScanStore(":memory:");
  t.after(() => {
    db.close();
    store.close();
  });

  const env = {
    HOME: dir,
    SIGNAL_HUB_RUNTIME_DIR: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    DRPC_API_KEY: "consumer_test_drpc_key_1234567890",
  };
  const leaseClient = new RpcLeaseClient({
    clientId: "onchain-scan",
    env,
    localDb: db,
    runtimeRoot: dir,
    clock: () => NOW,
  });

  const seenHosts = [];
  const fetchImpl = async (url, init) => {
    seenHosts.push(new URL(String(url)).host);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "eth_blockNumber") {
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x100" });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: [] });
  };

  // onchain-scan readerFor routes live reads to PublicNode first when RPC_POOL_MODE=local, metering into ScanStore too
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("base", env, fetchImpl, meter, { priority: "P1", leaseClient });
  assert.equal(await reader.latest(), 256);
  assert.equal(seenHosts[0], "base-rpc.publicnode.com");
  assert.equal(meter.status().byChain.base.calls, 1);

  // altcoin-probe ChainReader routes through pool when RPC_POOL_MODE=local and closes lease cleanly
  const probeReader = new ChainReader("base", ["https://base-rpc.publicnode.com"], fetchImpl, 50, undefined, env);
  try {
    assert.equal(await probeReader.latest(), 256);
  } finally {
    await probeReader.close();
  }
  assert.equal(seenHosts[1], "base-rpc.publicnode.com");

  await leaseClient.releaseAll();
});

test("R1 P0-2: near-expired cached lease flushes 70% consumed usage before eviction, and ±4m clock skew preserves lease TTL", async (t) => {
  const dir = tempDir(t);
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://broker.local/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_DRPC_MONTHLY_CAP: "50000000",
    DRPC_API_KEY: "clock_skew_test_drpc_key_12345678",
  };

  // Server clock is 4 minutes behind client clock (inside ±5m HMAC window, bigger than 3m TTL!)
  let serverNow = NOW;
  let clientNow = NOW + 4 * 60_000;

  const brokerFetch = async (_url, init) => {
    const out = handleLeaseCommand({
      db,
      body: String(init?.body ?? "{}"),
      nowMs: serverNow,
      root: dir,
      env,
    });
    return Response.json(out.body, { status: out.status });
  };

  const client = new RpcLeaseClient({
    clientId: "worker-skew",
    env,
    fetchImpl: brokerFetch,
    clock: () => clientNow,
  });

  // Acquire 10,000 CU lease (server TTL = 180s). Even though client clock is +4m ahead of server expiresAtMs,
  // relative local TTL keeps the lease cached!
  const first = await client.ensureLease({
    chain: "base",
    priority: "P1",
    providers: ["drpc"],
    minUnits: 60,
    requestedUnits: 10_000,
  });
  assert.equal(first.ok, true);

  // Consume 7,000 CU (70% < 80% lowHeadroom threshold -> not yet flushed!)
  await client.recordUsage(first.lease, { units: 7_000, calls: 100 });

  // Advance 60s: still cached under relative TTL (same leaseId!)
  serverNow += 60_000;
  clientNow += 60_000;
  const stillCached = await client.ensureLease({
    chain: "base",
    priority: "P1",
    providers: ["drpc"],
    minUnits: 60,
  });
  assert.equal(stillCached.ok, true);
  assert.equal(stillCached.lease.leaseId, first.lease.leaseId);

  // Advance to 176s (within 10s expiry flush margin): ensureLease MUST flush the 7,000 CU BEFORE acquiring a new lease!
  serverNow += 116_000;
  clientNow += 116_000;
  const second = await client.ensureLease({
    chain: "base",
    priority: "P1",
    providers: ["drpc"],
    minUnits: 60,
    requestedUnits: 10_000,
  });
  assert.equal(second.ok, true);
  assert.notEqual(second.lease.leaseId, first.lease.leaseId);

  // PM #95 R1: dRPC grants are charged up front; the near-expiry release settles the first lease at the 7,000 CU it
  // used plus the 60 CU the `stillCached` caller reserved and never settled (refunding the rest), and the second,
  // still open lease stays charged in full. R2: that unsettled 60 CU keeps the first lease open (shrunk to 7,060)
  // until the call settles or the lease expires.
  const firstRow = db.prepare("SELECT status, granted_units, used_units, prepaid_units FROM rpc_leases WHERE lease_id = ?").get(first.lease.leaseId);
  assert.deepEqual({ ...firstRow }, { status: "active", granted_units: 7_060, used_units: 7_000, prepaid_units: 7_060 }, "7,000 CU consumed before near-expiry eviction must be reconciled");
  const snap = readRpcLeaseSnapshot(dir, serverNow, env);
  assert.equal(snap.providers.drpc.usedMonth, 7_060 + second.lease.grantedUnits);
  assert.equal(snap.providers.drpc.callsMonth, 100);
  await client.releaseAll();
});

test("R1 P1-1: dRPC 100 CU cap strictly stops 5,000-block segmented getLogs at 1 call (60 CU <= 100 CU) and never mixes units across providers", async (t) => {
  const dir = tempDir(t);
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    // PM #95: dRPC also has a daily ceiling floor(cap × 0.9 / 31); 3,100 CU/month -> 90 CU/day, i.e. room for exactly
    // one eth_getLogs segment (60 CU) today.
    RPC_DRPC_MONTHLY_CAP: "3100",
    RPC_DRPC_MIN_INTERVAL_MS: "0",
    DRPC_API_KEY: "cap_100_drpc_test_key_1234567890",
  };
  const leaseClient = new RpcLeaseClient({
    clientId: "onchain-scan",
    env,
    localDb: db,
    runtimeRoot: dir,
    clock: () => NOW,
  });

  let httpCalls = 0;
  const client = new RpcPoolClient({
    clientId: "onchain-scan",
    chain: "base",
    priority: "P0",
    requireArchive: true,
    env,
    leaseClient,
    clock: () => NOW,
    fetchImpl: async () => {
      httpCalls += 1;
      return Response.json({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });

  // 5,000 blocks (50 segments × 60 CU = 3,000 CU) MUST stop after segment 1 (60 CU) and reject with budget error!
  await assert.rejects(
    () =>
      client.rpc("eth_getLogs", [
        { address: "0x1111111111111111111111111111111111111111", fromBlock: "0x1", toBlock: "0x1388" },
      ]),
    (err) => err instanceof RpcPoolError && err.kind === "budget",
  );
  assert.equal(httpCalls, 1, "dRPC must stop after 1 segment (60 CU) and never breach its 90 CU daily ceiling");

  await leaseClient.releaseAll();
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.drpc.usedMonth, 60);

  // Per-provider unit isolation: Ankr Credits (200) must NOT evict a cached dRPC lease holding 150 CU (> 60 CU needed),
  // and falling back from Ankr to PublicNode must request in PublicNode calls (20), NOT 4,000 Credits!
  const isoDir = tempDir(t);
  const isoDb = openRpcLeaseDb(join(isoDir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => isoDb.close());
  const isoEnv = {
    HOME: isoDir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_ANKR_MONTHLY_CAP: "100", // too small for 200 Credits/call -> denied
    RPC_DRPC_MONTHLY_CAP: "5167", // daily ceiling floor(5167 × 0.9 / 31) = 150 CU: 2x eth_getLogs (120 CU), < 200 Ankr Credits
  };
  const isoClient = new RpcLeaseClient({
    clientId: "unit-iso",
    env: isoEnv,
    localDb: isoDb,
    runtimeRoot: isoDir,
    clock: () => NOW,
  });

  const l1 = await isoClient.ensureLease({
    chain: "bsc",
    priority: "P0",
    providers: ["ankr", "drpc", "publicnode"],
    methods: ["eth_getLogs"],
  });
  assert.equal(l1.ok, true);
  assert.equal(l1.lease.provider, "drpc");
  assert.equal(l1.lease.grantedUnits, 150);

  // Next call with ["ankr", "drpc", "publicnode"] must reuse the cached 150 CU dRPC lease (NOT compare against 200 Ankr Credits!)
  const l2 = await isoClient.ensureLease({
    chain: "bsc",
    priority: "P0",
    providers: ["ankr", "drpc", "publicnode"],
    methods: ["eth_getLogs"],
  });
  assert.equal(l2.ok, true);
  assert.equal(l2.lease.leaseId, l1.lease.leaseId);

  // Exhaust dRPC and fall back to PublicNode: grantedUnits must be 20 calls (NOT 4,000 Ankr Credits!)
  await isoClient.recordUsage(l1.lease, { units: 120, calls: 2 });
  const l3 = await isoClient.ensureLease({
    chain: "bsc",
    priority: "P0",
    providers: ["ankr", "drpc", "publicnode"],
    methods: ["eth_getLogs"],
  });
  assert.equal(l3.ok, true);
  assert.equal(l3.lease.provider, "publicnode");
  assert.equal(l3.lease.grantedUnits, 20);
  await isoClient.releaseAll();
});

test("R1 P1-3: altcoin-probe never meters control-plane lease calls as custom RPC failures, and onchain-scan P2 denial never trips global breaker", async (t) => {
  const dir = tempDir(t);
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  const store = openScanStore(":memory:");
  t.after(() => {
    db.close();
    store.close();
  });

  const env = {
    HOME: dir,
    SIGNAL_HUB_RUNTIME_DIR: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
    DRPC_API_KEY: "p13_test_drpc_key_1234567890",
  };

  // 1. Start global rpcLocalMeter with in-memory no-op writer and run ChainReader in lease mode
  rpcLocalMeter.start(join(dir, "unused.sqlite"), {
    intervalMs: 60_000,
    writer: { write: async () => ({ status: "written" }), abandon() {} },
  });
  t.after(async () => {
    await rpcLocalMeter.drain(100);
  });

  const fetchImpl = async (url, init) => {
    if (String(url).includes("/api/rpc-quota/lease")) {
      const out = handleLeaseCommand({ db, body: String(init?.body ?? "{}"), nowMs: NOW, root: dir, env });
      return Response.json(out.body, { status: out.status });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x99" });
  };

  const reader = new ChainReader("base", ["https://base-rpc.publicnode.com"], fetchImpl, 50, undefined, env);
  assert.equal(await reader.latest(), 0x99);
  await reader.close();

  const buckets = rpcLocalMeter.pendingBuckets();
  assert.equal(
    buckets.some((b) => b.provider === "custom"),
    false,
    "control-plane /api/rpc-quota/lease calls must NEVER be metered as custom RPCs",
  );
  assert.equal(buckets.filter((b) => b.provider === "publicnode" && b.failures === 0).length, 1);

  // 2. onchain-scan P2 hitting lease budget/degraded refusal 6 times in a row must throw ScanBudgetError and NEVER open breaker!
  const budgetEnv = {
    HOME: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://broker.down.invalid/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_PUBLICNODE_BASE_URL: "",
  };
  const meter = new RpcMeter(store, { ...scanBudget(budgetEnv), failureThreshold: 3 }, () => NOW);
  const { reader: scanReader } = readerFor(
    "base",
    budgetEnv,
    async () => { throw new Error("unreachable"); },
    meter,
    {
      priority: "P2",
      leaseClient: new RpcLeaseClient({
        clientId: "onchain-scan",
        env: budgetEnv,
        fetchImpl: async () => { throw new Error("broker offline"); },
        clock: () => NOW,
      }),
    },
  );
  // Override route so P2 has no publicnode fallback (or simulate archive/budget denial): use PooledScanRpc with denied broker
  const denyLeaseClient = new RpcLeaseClient({
    clientId: "onchain-scan",
    env: { ...env, RPC_DRPC_MONTHLY_CAP: "10" }, // too small for any call
    localDb: db,
    runtimeRoot: dir,
    clock: () => NOW,
  });
  const { reader: p2DeniedReader } = readerFor(
    "base",
    { ...env, RPC_POOL_MODE: "local", RPC_DRPC_MONTHLY_CAP: "10" },
    async () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" }),
    meter,
    { priority: "P2", leaseClient: denyLeaseClient },
  );
  // Force a budget error by mocking fetch to fail only on broker and testing archive/budget path directly:
  // Even easier: test scanReader when P2 hits degraded/budget (no publicnode in custom route or via 503 on publicnode? No, test P2 archive denial via budget!)
  const poolDenied = new RpcPoolClient({
    clientId: "onchain-scan",
    chain: "base",
    priority: "P2",
    requireArchive: true,
    env: { ...env, RPC_POOL_MODE: "local", RPC_DRPC_MONTHLY_CAP: "10" },
    leaseClient: denyLeaseClient,
    fetchImpl: async () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" }),
  });
  await assert.rejects(() => poolDenied.latest(), (e) => e instanceof RpcPoolError && e.kind === "budget");

  // Trigger 5 consecutive budget denials through readerFor (simulating P2 sub-wallet denial without PublicNode):
  const noPubEnv = {
    HOME: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_DRPC_MONTHLY_CAP: "10",
    RPC_POOL_CONFIG_FILE: join(dir, "pool-no-pub.json"),
    DRPC_API_KEY: "p13_test_drpc_key_1234567890",
  };
  writeFileSync(join(dir, "pool-no-pub.json"), JSON.stringify({ routing: { "base:live": ["drpc"] } }));
  const { reader: p2NoPub } = readerFor("base", noPubEnv, fetchImpl, meter, {
    priority: "P2",
    leaseClient: new RpcLeaseClient({ clientId: "onchain-scan", env: noPubEnv, localDb: db, runtimeRoot: dir, clock: () => NOW }),
  });
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => p2NoPub.latest(), (err) => err instanceof ScanBudgetError);
  }
  assert.equal(meter.breaker(), null, "P2 lease budget refusal must NEVER trip the global circuit breaker");
  assert.equal(meter.status().totals.base.today.limited, 0, "P2 lease refusal must NEVER pollute HTTP 429 count");
  void scanReader;
  void p2DeniedReader;
});

test("R1 P2-1, P2-3 & P3-2: P0 degraded fallback excludes BlockPI and bounds calls across instances; 404 never triggers cooldown; batch rejects >100-block dRPC getLogs", async (t) => {
  resetP0DegradedBudgetForTests();
  const dir = tempDir(t);
  let now = NOW;

  // P2-1: Broker down, PublicNode fails, route has [blockpi, ankr, publicnode]. P0 must NEVER touch BlockPI and must share cap=2 across instances!
  const p21Env = {
    HOME: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://broker.down.invalid/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_BLOCKPI_BSC_URL: "https://bsc.blockpi.network/v1/rpc/fake_blockpi_key_1234",
    RPC_ANKR_BSC_URL: "https://rpc.ankr.com/bsc/fake_ankr_key_12345678",
  };
  const hitProviders = [];
  const p21Fetch = async (url) => {
    const s = String(url);
    if (s.includes("broker.down")) throw new Error("ECONNREFUSED");
    if (s.includes("publicnode")) return new Response("err", { status: 502 });
    if (s.includes("blockpi")) {
      hitProviders.push("blockpi");
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" });
    }
    if (s.includes("ankr")) {
      hitProviders.push("ankr");
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7" });
    }
    throw new Error(`unexpected ${s}`);
  };

  const inst1 = new RpcPoolClient({
    clientId: "watch-coin-p21",
    chain: "bsc",
    priority: "P0",
    env: p21Env,
    fetchImpl: p21Fetch,
    clock: () => now,
    p0DegradedMaxCalls: 2,
  });
  assert.equal(await inst1.latest(), 7);
  assert.equal(await inst1.latest(), 7);

  // Fresh instance in same 15m window (simulating next 5-minute watch-coin cycle) MUST share the cap=2 and refuse a 3rd paid call!
  const inst2 = new RpcPoolClient({
    clientId: "watch-coin-p21",
    chain: "bsc",
    priority: "P0",
    env: p21Env,
    fetchImpl: p21Fetch,
    clock: () => now + 5 * 60_000,
    p0DegradedMaxCalls: 2,
  });
  await assert.rejects(() => inst2.latest(), (e) => e instanceof RpcPoolError && e.kind === "degraded");
  assert.deepEqual(hitProviders, ["ankr", "ankr"], "P0 degraded fallback must NEVER call BlockPI and must enforce cross-instance cap");

  // P2-3: 404 lease not found on report/release must NOT set brokerDownUntilMs
  const db = openRpcLeaseDb(join(dir, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());
  let force404OnRelease = true;
  const p23Env = {
    HOME: dir,
    RPC_POOL_MODE: "lease",
    RPC_LEASE_URL: "https://broker.ok/api/rpc-quota/lease",
    RPC_LEASE_SECRET: TEST_SECRET,
  };
  const leaseClient404 = new RpcLeaseClient({
    clientId: "client-404",
    env: p23Env,
    clock: () => now,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      if (parsed.action === "release" && force404OnRelease) {
        force404OnRelease = false;
        return Response.json({ ok: false, error: "lease not found" }, { status: 404 });
      }
      const out = handleLeaseCommand({ db, body: String(init?.body ?? "{}"), nowMs: now, root: dir, env: p23Env });
      return Response.json(out.body, { status: out.status });
    },
  });
  const got = await leaseClient404.ensureLease({ chain: "bsc", priority: "P0", providers: ["ankr"], methods: ["eth_blockNumber"] });
  assert.equal(got.ok, true);
  await leaseClient404.releaseAll(); // triggers 404
  assert.equal(leaseClient404.brokerUnreachableUntilMs, 0, "HTTP 404 must NEVER trip broker-unreachable cooldown");
  // PM #95 R1: releaseAll closes the client for its cycle: a later acquire is refused as closed (never as a broker
  // outage), and the next cycle's client acquires immediately.
  const closedGot = await leaseClient404.ensureLease({ chain: "bsc", priority: "P0", providers: ["ankr"], methods: ["eth_blockNumber"] });
  assert.equal(closedGot.ok, false);
  assert.equal(closedGot.reason, "client_closed");
  assert.equal(closedGot.brokerUnreachable, false);
  const nextClient = new RpcLeaseClient({
    clientId: "client-404",
    env: p23Env,
    clock: () => now,
    fetchImpl: async (_url, init) => {
      const out = handleLeaseCommand({ db, body: String(init?.body ?? "{}"), nowMs: now, root: dir, env: p23Env });
      return Response.json(out.body, { status: out.status });
    },
  });
  const nextGot = await nextClient.ensureLease({ chain: "bsc", priority: "P0", providers: ["ankr"], methods: ["eth_blockNumber"] });
  assert.equal(nextGot.ok, true, "next acquire after 404 must succeed immediately");
  await nextClient.releaseAll();

  // P3-2: batch() defensively refuses >100-block eth_getLogs on dRPC
  const batchEnv = {
    HOME: dir,
    RPC_POOL_MODE: "local",
    RPC_LEASE_SECRET: TEST_SECRET,
    DRPC_API_KEY: "p32_batch_drpc_key_1234567890",
  };
  const batchPool = new RpcPoolClient({
    clientId: "batch-guard",
    chain: "base",
    priority: "P1",
    requireArchive: true,
    env: batchEnv,
    leaseClient: new RpcLeaseClient({ clientId: "batch-guard", env: batchEnv, localDb: db, runtimeRoot: dir, clock: () => now }),
    fetchImpl: async () => Response.json([]),
  });
  await assert.rejects(
    () =>
      batchPool.batch([
        { jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x200" }] },
      ]),
    (e) => e instanceof RpcPoolError && e.kind === "range",
  );
});
