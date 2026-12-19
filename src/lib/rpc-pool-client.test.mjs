import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { scanBudget } from "./onchain-scan-config.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { readerFor } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { openRpcLeaseDb, readRpcLeaseSnapshot } from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import { RpcPoolClient, RpcPoolError, segmentGetLogsFilter } from "./rpc-pool-client.ts";
import {
  DRPC_MAX_GETLOGS_RANGE,
  isRpcPoolEnabled,
  readDrpcKey,
  resolveProviderEndpoint,
} from "./rpc-pool-config.ts";

const NOW = Date.parse("2026-12-19T11:00:00Z");
const TEST_SECRET = "rpc-pool-client-secret-0123456789abcdef0123456789";

function tempDir(t) {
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
    leaseClient,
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
  assert.deepEqual(hits, ["ankr", "drpc"]);
  assert.equal(client.activeProvider, "drpc");

  // Verify broker opened shared breaker on Ankr so other workers skip Ankr immediately!
  const snap = readRpcLeaseSnapshot(dir, NOW + 1_000, env);
  assert.equal(snap.providers.ankr.status, "breaker_open");
  assert.ok(snap.providers.ankr.breakerUntilMs > NOW);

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

  // onchain-scan readerFor routes to dRPC when RPC_POOL_MODE=local and meters into local ScanStore too
  const meter = new RpcMeter(store, scanBudget(env), () => NOW);
  const { reader } = readerFor("base", env, fetchImpl, meter, { priority: "P1", leaseClient });
  assert.equal(await reader.latest(), 256);
  assert.equal(seenHosts[0], "lb.drpc.org");
  assert.equal(meter.status().byChain.base.calls, 1);

  // altcoin-probe ChainReader routes through pool when RPC_POOL_MODE=local and closes lease cleanly
  const probeReader = new ChainReader("base", ["https://base-rpc.publicnode.com"], fetchImpl, 50, undefined, env);
  try {
    assert.equal(await probeReader.latest(), 256);
  } finally {
    await probeReader.close();
  }
  assert.equal(seenHosts[1], "lb.drpc.org");

  await leaseClient.releaseAll();
});
