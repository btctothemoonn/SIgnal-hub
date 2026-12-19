import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { GET as leaseRouteGet, POST as leaseRoutePost } from "../app/api/rpc-quota/lease/route.ts";
import { proxy } from "../proxy.ts";
import {
  handleLeaseCommand,
  openRpcLeaseDb,
  readRpcLeaseSnapshot,
  RPC_LEASE_SIGNATURE_HEADER,
  RPC_LEASE_TIMESTAMP_HEADER,
  signLeaseRequest,
  verifyLeaseRequest,
} from "./rpc-lease-broker.ts";
import { readRpcUsage } from "./rpc-usage-reader.ts";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const TEST_SECRET = "rpc-lease-test-secret-0123456789abcdef0123456789";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "rpc-lease-broker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeBlockpi(root, overrides = {}) {
  const base = {
    at: NOW - 60_000,
    since: Date.parse("2026-12-01T00:00:00Z"),
    today: 1_000_000,
    month: 15_000_000,
    spent: 15_000_000,
    checked: NOW - 120_000,
    remaining: 35_000_000,
    total: 50_000_000,
    expires: Date.parse("2027-01-08T00:00:00Z"),
    ceiling: 40_000_000,
    until: NOW + 3 * 86_400_000,
    ...overrides,
  };
  writeFileSync(join(root, "rpc-blockpi.json"), JSON.stringify(base));
}

test("concurrent multi-client lease contention never over-allocates, reclaims expired leases, and reconciles idempotently", (t) => {
  const root = tempRoot(t);
  const dbPath = join(root, "market-alerts", "rpc-lease-broker.sqlite");
  const dbA = openRpcLeaseDb(dbPath);
  const dbB = openRpcLeaseDb(dbPath);
  t.after(() => {
    dbA.close();
    dbB.close();
  });

  // Configure Ankr monthly cap to 1,000,000 Credits; two clients race for P0 leases of 600,000 each.
  const env = {
    HOME: root,
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_ANKR_MONTHLY_CAP: "1000000",
    RPC_ANKR_BSC_URL: "https://rpc.ankr.com/bsc/fake_test_token_12345678",
  };

  const reqA = JSON.stringify({
    action: "acquire",
    clientId: "worker-a",
    provider: "ankr",
    chain: "bsc",
    priority: "P0",
    requestedUnits: 600_000,
    ttlMs: 60_000,
  });
  const reqB = JSON.stringify({
    action: "acquire",
    clientId: "worker-b",
    provider: "ankr",
    chain: "bsc",
    priority: "P0",
    requestedUnits: 600_000,
    ttlMs: 60_000,
  });

  // First client gets 600,000; second client can only get the remaining 400,000 (total <= 1,000,000, never over-allocated!).
  const resA = handleLeaseCommand({ db: dbA, body: reqA, nowMs: NOW, root, env });
  const resB = handleLeaseCommand({ db: dbB, body: reqB, nowMs: NOW, root, env });
  const resC = handleLeaseCommand({
    db: dbA,
    body: JSON.stringify({
      action: "acquire",
      clientId: "worker-c",
      provider: "ankr",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 100_000,
    }),
    nowMs: NOW,
    root,
    env,
  });

  assert.equal(resA.status, 200);
  assert.equal(resA.body.granted, true);
  assert.equal(resA.body.lease.grantedUnits, 600_000);

  assert.equal(resB.status, 200);
  assert.equal(resB.body.granted, true);
  assert.equal(resB.body.lease.grantedUnits, 400_000);

  // Pool is 100% leased out -> third client is cleanly denied.
  assert.equal(resC.status, 200);
  assert.equal(resC.body.granted, false);
  assert.equal(resC.body.reason, "quota_exhausted");

  // Worker A reports 150,000 used twice (idempotent -> never double-counted) and releases unused 450,000.
  const reportBody = JSON.stringify({
    action: "report",
    leaseId: resA.body.lease.leaseId,
    clientId: "worker-a",
    usedUnits: 150_000,
    calls: 750,
    failures: 1,
    limited: 0,
  });
  assert.equal(handleLeaseCommand({ db: dbA, body: reportBody, nowMs: NOW + 5_000, root, env }).status, 200);
  assert.equal(handleLeaseCommand({ db: dbA, body: reportBody, nowMs: NOW + 6_000, root, env }).status, 200);

  const releaseRes = handleLeaseCommand({
    db: dbA,
    body: JSON.stringify({
      action: "release",
      leaseId: resA.body.lease.leaseId,
      clientId: "worker-a",
      usedUnits: 150_000,
      calls: 750,
      failures: 1,
      limited: 0,
    }),
    nowMs: NOW + 10_000,
    root,
    env,
  });
  assert.equal(releaseRes.body.releasedUnits, 450_000);

  // Check snapshot: usedMonth must be exactly 150,000 (not 300,000), worker B still holds 400,000 active -> 450,000 available!
  let snap = readRpcLeaseSnapshot(root, NOW + 10_000, env);
  assert.equal(snap.providers.ankr.usedMonth, 150_000);
  assert.equal(snap.providers.ankr.activeLeasedUnits, 400_000);
  assert.equal(snap.providers.ankr.availableUnits, 450_000);

  // Advance clock past worker B's 60s TTL (simulating crashed worker B): expired lease is reclaimed automatically!
  const afterExpiry = handleLeaseCommand({
    db: dbA,
    body: JSON.stringify({
      action: "acquire",
      clientId: "worker-c",
      provider: "ankr",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 850_000,
    }),
    nowMs: NOW + 65_000,
    root,
    env,
  });
  assert.equal(afterExpiry.body.granted, true);
  assert.equal(afterExpiry.body.lease.grantedUnits, 850_000);

  snap = readRpcLeaseSnapshot(root, NOW + 65_000, env);
  assert.equal(snap.providers.ankr.activeLeaseCount, 1);
  assert.equal(snap.providers.ankr.availableUnits, 0);
});

test("btw-shadow 2x daily RU reserve is strictly protected from P0/P1/P2 tasks, with safe fallback when sample is missing", (t) => {
  const root = tempRoot(t);
  const db = openRpcLeaseDb(join(root, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: root,
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_BLOCKPI_MONTHLY_CAP: "50000000",
    RPC_BTW_SHADOW_RESERVE_MULTIPLIER: "2.0",
    RPC_BTW_SHADOW_FALLBACK_DAILY_RU: "1500000",
  };

  // Case 1: Missing rpc-blockpi.json -> safe fallback reserve = 1.5M * 2 = 3.0M RU
  let snap = readRpcLeaseSnapshot(root, NOW, env);
  assert.equal(snap.btwReserve.source, "fallback");
  assert.equal(snap.btwReserve.reserveRu, 3_000_000);

  // Case 2: Fresh rpc-blockpi.json with today = 2,000,000 RU, remaining = 4,100,000 RU -> 2x reserve = 4,000,000 RU!
  // Only 100,000 RU is above the btw-shadow reserve; heavy P2/P1/P0 tasks can NEVER touch the 4,000,000 RU reserve.
  writeBlockpi(root, {
    today: 2_000_000,
    month: 20_000_000,
    spent: 20_000_000,
    remaining: 4_100_000,
    total: 50_000_000,
  });

  snap = readRpcLeaseSnapshot(root, NOW, env);
  assert.equal(snap.btwReserve.source, "measured_2x");
  assert.equal(snap.btwReserve.dailyRu, 2_000_000);
  assert.equal(snap.btwReserve.reserveRu, 4_000_000);
  assert.equal(snap.providers.blockpi.availableUnits, 100_000);

  // P2 heavy batch is blocked by watermark
  const p2 = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "onchain-scan",
      provider: "blockpi",
      chain: "bsc",
      priority: "P2",
      requestedUnits: 50_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  assert.equal(p2.body.granted, false);
  assert.equal(p2.body.reason, "watermark_p2_protected");

  // P1 is also blocked (< 20% remaining above reserve)
  const p1 = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "altcoin-probe",
      provider: "blockpi",
      chain: "bsc",
      priority: "P1",
      requestedUnits: 50_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  assert.equal(p1.body.granted, false);
  assert.equal(p1.body.reason, "watermark_p1_protected");

  // Even P0 can take at most the 100,000 RU above the 4,000,000 RU reserve, never 1 RU of the reserve!
  const p0First = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      provider: "blockpi",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 250_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  assert.equal(p0First.body.granted, true);
  assert.equal(p0First.body.lease.grantedUnits, 100_000);

  // Next P0 request hits hard btw-shadow protection
  const p0Second = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      provider: "blockpi",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 1_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  assert.equal(p0Second.body.granted, false);
  assert.equal(p0Second.body.reason, "quota_exhausted");

  // When rawRemaining <= reserveRu directly, denial explicitly names btw_shadow_reserved
  writeBlockpi(root, {
    today: 2_000_000,
    month: 20_000_000,
    spent: 20_000_000,
    remaining: 3_500_000,
    total: 50_000_000,
  });
  const p0BlockedByReserve = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      provider: "blockpi",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 1_000,
    }),
    nowMs: NOW + 1_000,
    root,
    env,
  });
  assert.equal(p0BlockedByReserve.body.granted, false);
  assert.equal(p0BlockedByReserve.body.reason, "btw_shadow_reserved");
});

test("BlockPI plan contraction and post-expiry downgrade automatically tighten caps, grant sizes, and degrade P2/P1", (t) => {
  const root = tempRoot(t);
  const db = openRpcLeaseDb(join(root, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: root,
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_BLOCKPI_MONTHLY_CAP: "50000000",
    RPC_BLOCKPI_POST_EXPIRY_CAP: "0",
  };

  // Start on 50M plan with plenty of remaining -> P2 gets normal lease (up to 100k)
  writeBlockpi(root, {
    today: 500_000,
    month: 5_000_000,
    spent: 5_000_000,
    remaining: 45_000_000,
    total: 50_000_000,
    expires: Date.parse("2027-01-08T00:00:00Z"),
  });

  const beforeShrink = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      provider: "blockpi",
      chain: "bsc",
      priority: "P2",
      requestedUnits: 100_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  assert.equal(beforeShrink.body.granted, true);
  assert.equal(beforeShrink.body.lease.grantedUnits, 100_000);

  // Plan dynamically shrinks to 2,000,000 RU (remaining 1,800,000 RU, btw reserve = 1,000,000 RU -> allocatableCap = 1,000,000 RU)
  writeBlockpi(root, {
    today: 500_000,
    month: 5_000_000,
    spent: 5_000_000,
    remaining: 1_800_000,
    total: 2_000_000,
    expires: Date.parse("2027-01-08T00:00:00Z"),
  });

  const snapShrunk = readRpcLeaseSnapshot(root, NOW + 10_000, env);
  assert.equal(snapShrunk.btwReserve.planShrunk, true);
  assert.equal(snapShrunk.providers.blockpi.planShrunk, true);
  assert.equal(snapShrunk.providers.blockpi.monthlyCap, 2_000_000);

  // Grant size is tightened automatically (<= 10% of 1,000,000 allocatableCap = 100,000; further capped for smaller pools)
  writeBlockpi(root, {
    today: 200_000,
    month: 2_000_000,
    spent: 2_000_000,
    remaining: 900_000,
    total: 1_000_000,
    expires: Date.parse("2027-01-08T00:00:00Z"),
  });
  const shrunkLease = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      provider: "blockpi",
      chain: "bsc",
      priority: "P0",
      requestedUnits: 250_000,
    }),
    nowMs: NOW + 20_000,
    root,
    env,
  });
  assert.equal(shrunkLease.body.granted, true);
  // allocatableCap = 1,000,000 - 400,000 = 600,000 -> shrunk maxSingleLease = 60,000 (tightened from 250,000!)
  assert.equal(shrunkLease.body.lease.grantedUnits, 60_000);

  // Plan expires (e.g., after 2027-01-08) -> effectiveCap drops to postExpiryCap (0), leases denied & degraded
  const afterExpiryMs = Date.parse("2027-01-09T00:00:00Z");
  writeBlockpi(root, {
    at: afterExpiryMs - 60_000,
    checked: afterExpiryMs - 120_000,
    today: 200_000,
    month: 1_000_000,
    spent: 1_000_000,
    remaining: 1_000_000,
    total: 50_000_000,
    expires: Date.parse("2027-01-08T00:00:00Z"),
  });

  const expiredRes = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      providers: ["blockpi", "publicnode"],
      chain: "bsc",
      priority: "P0",
      requestedUnits: 1_000,
    }),
    nowMs: afterExpiryMs,
    root,
    env,
  });
  assert.equal(expiredRes.body.granted, true);
  assert.equal(expiredRes.body.lease.provider, "publicnode");
  assert.equal(expiredRes.body.rejections.blockpi, "plan_expired");
});

test("priority QoS watermarks degrade P2 at <=40% and P1 at <=20% while keeping P0 admitted", (t) => {
  const root = tempRoot(t);
  const db = openRpcLeaseDb(join(root, "market-alerts", "rpc-lease-broker.sqlite"));
  t.after(() => db.close());

  const env = {
    HOME: root,
    RPC_LEASE_SECRET: TEST_SECRET,
    RPC_DRPC_MONTHLY_CAP: "1000000",
    DRPC_API_KEY: "test_drpc_key_never_leaked_9999",
  };

  // Burn 650,000 CU (35% remaining): P2 (>40%) must degrade to publicnode, P1 (>20%) still gets dRPC.
  const seed = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "seed",
      provider: "drpc",
      chain: "ethereum",
      priority: "P0",
      requestedUnits: 500_000,
    }),
    nowMs: NOW,
    root,
    env,
  });
  handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "release",
      leaseId: seed.body.lease.leaseId,
      clientId: "seed",
      usedUnits: 650_000,
      calls: 1000,
    }),
    nowMs: NOW + 1_000,
    root,
    env,
  });

  const p2Try = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "onchain-scan",
      providers: ["drpc", "publicnode"],
      chain: "ethereum",
      priority: "P2",
      requestedUnits: 10_000,
    }),
    nowMs: NOW + 2_000,
    root,
    env,
  });
  assert.equal(p2Try.body.granted, true);
  assert.equal(p2Try.body.lease.provider, "publicnode");
  assert.equal(p2Try.body.rejections.drpc, "watermark_p2_protected");

  const p1Try = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "altcoin-probe",
      providers: ["drpc", "publicnode"],
      chain: "ethereum",
      priority: "P1",
      requestedUnits: 10_000,
    }),
    nowMs: NOW + 2_000,
    root,
    env,
  });
  assert.equal(p1Try.body.granted, true);
  assert.equal(p1Try.body.lease.provider, "drpc");

  // Burn another 200,000 CU (total 850,000 -> 15% remaining): P1 now degrades too, P0 stays admitted!
  handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "release",
      leaseId: p1Try.body.lease.leaseId,
      clientId: "altcoin-probe",
      usedUnits: 200_000,
      calls: 200,
    }),
    nowMs: NOW + 3_000,
    root,
    env,
  });

  const p1Degraded = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "altcoin-probe",
      providers: ["drpc", "publicnode"],
      chain: "ethereum",
      priority: "P1",
      requestedUnits: 10_000,
    }),
    nowMs: NOW + 4_000,
    root,
    env,
  });
  assert.equal(p1Degraded.body.lease.provider, "publicnode");
  assert.equal(p1Degraded.body.rejections.drpc, "watermark_p1_protected");

  const p0Admitted = handleLeaseCommand({
    db,
    body: JSON.stringify({
      action: "acquire",
      clientId: "watch-coin",
      providers: ["drpc", "publicnode"],
      chain: "ethereum",
      priority: "P0",
      requestedUnits: 10_000,
    }),
    nowMs: NOW + 4_000,
    root,
    env,
  });
  assert.equal(p0Admitted.body.granted, true);
  assert.equal(p0Admitted.body.lease.provider, "drpc");

  // Verify dRPC key NEVER leaks into broker snapshot or /api/rpc-usage output!
  const usage = readRpcUsage(NOW + 4_000, root, env);
  const serialized = JSON.stringify(usage);
  assert.equal(serialized.includes("test_drpc_key_never_leaked_9999"), false);
  assert.ok(usage.leasePool);
  assert.equal(usage.leasePool.providers.drpc.status, "degraded_p1");
  assert.equal(usage.rows.find((r) => r.id === "drpc")?.quotaKind, "drpc_pool");
});

test("HTTP lease route enforces dedicated HMAC auth, rejects unauthorized/stale/oversized calls, and proxy allowlists exact path only", async (t) => {
  const root = tempRoot(t);
  const savedEnv = process.env;
  t.after(() => {
    process.env = savedEnv;
  });

  // Proxy allows exact /api/rpc-quota/lease without browser cookie, rejects sub-paths
  const exactProxy = proxy(new NextRequest("https://hub.example/api/rpc-quota/lease", { method: "POST" }));
  assert.equal(exactProxy.headers.get("x-middleware-next"), "1");
  const subPathProxy = proxy(new NextRequest("https://hub.example/api/rpc-quota/lease/extra", { method: "POST" }));
  assert.equal(subPathProxy.status, 401);

  // Route returns 405 on GET
  assert.equal(leaseRouteGet().status, 405);

  // Disabled when RPC_LEASE_SECRET is unset (503)
  process.env = { ...savedEnv, HOME: root, SIGNAL_HUB_RUNTIME_DIR: root };
  delete process.env.RPC_LEASE_SECRET;
  delete process.env.RPC_LEASE_SECRET_FILE;
  const disabledRes = await leaseRoutePost(
    new Request("https://hub.example/api/rpc-quota/lease", {
      method: "POST",
      body: JSON.stringify({ action: "status" }),
    }),
  );
  assert.equal(disabledRes.status, 503);

  // Enable dedicated secret
  process.env = {
    ...savedEnv,
    HOME: root,
    SIGNAL_HUB_RUNTIME_DIR: root,
    RPC_LEASE_SECRET: TEST_SECRET,
  };

  const nowMs = Date.now();
  const body = JSON.stringify({
    action: "acquire",
    clientId: "orca-scanner",
    provider: "ankr",
    chain: "bsc",
    priority: "P1",
    requestedUnits: 10_000,
  });

  // Missing signature -> 401
  const noSig = await leaseRoutePost(new Request("https://hub.example/api/rpc-quota/lease", { method: "POST", body }));
  assert.equal(noSig.status, 401);

  // Wrong secret -> 401
  const badSig = await leaseRoutePost(
    new Request("https://hub.example/api/rpc-quota/lease", {
      method: "POST",
      headers: {
        [RPC_LEASE_TIMESTAMP_HEADER]: String(nowMs),
        [RPC_LEASE_SIGNATURE_HEADER]: signLeaseRequest("wrong-secret-0123456789abcdef0123456789", nowMs, body),
      },
      body,
    }),
  );
  assert.equal(badSig.status, 401);

  // Stale timestamp (>5 min) -> 401
  const staleTs = nowMs - 10 * 60_000;
  const staleRes = await leaseRoutePost(
    new Request("https://hub.example/api/rpc-quota/lease", {
      method: "POST",
      headers: {
        [RPC_LEASE_TIMESTAMP_HEADER]: String(staleTs),
        [RPC_LEASE_SIGNATURE_HEADER]: signLeaseRequest(TEST_SECRET, staleTs, body),
      },
      body,
    }),
  );
  assert.equal(staleRes.status, 401);

  // Oversized body (>64 KiB) -> 413
  const bigBody = "x".repeat(70 * 1024);
  const bigRes = await leaseRoutePost(
    new Request("https://hub.example/api/rpc-quota/lease", {
      method: "POST",
      headers: {
        [RPC_LEASE_TIMESTAMP_HEADER]: String(nowMs),
        [RPC_LEASE_SIGNATURE_HEADER]: signLeaseRequest(TEST_SECRET, nowMs, bigBody),
        "content-length": String(Buffer.byteLength(bigBody)),
      },
      body: bigBody,
    }),
  );
  assert.equal(bigRes.status, 413);

  // Valid signed request -> 200 and grants lease
  const validRes = await leaseRoutePost(
    new Request("https://hub.example/api/rpc-quota/lease", {
      method: "POST",
      headers: {
        [RPC_LEASE_TIMESTAMP_HEADER]: String(nowMs),
        [RPC_LEASE_SIGNATURE_HEADER]: signLeaseRequest(TEST_SECRET, nowMs, body),
      },
      body,
    }),
  );
  assert.equal(validRes.status, 200);
  const json = await validRes.json();
  assert.equal(json.ok, true);
  assert.equal(json.granted, true);
  assert.equal(json.lease.provider, "ankr");
  assert.equal(json.lease.grantedUnits, 10_000);

  // Direct verifyLeaseRequest sanity
  assert.equal(
    verifyLeaseRequest({
      secret: TEST_SECRET,
      signature: signLeaseRequest(TEST_SECRET, nowMs, body),
      timestamp: String(nowMs),
      body,
      nowMs,
    }).ok,
    true,
  );
});
