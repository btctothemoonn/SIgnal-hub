// PM #95 final review (pm-95-review-r2.md), "上线前必须修": one regression set per item, under the reviewer's conditions.
// 1. dRPC leases across UTC midnight (and month end); 2. catch-up scans longer than 15 min; 3. usage that completes
// while a release is on its way (BlockPI). Every test here fails on 63a2f77.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { scanBudget } from "./onchain-scan-config.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { scanAndDetect } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import * as broker from "./rpc-lease-broker.ts";
import { RpcLeaseClient } from "./rpc-lease-client.ts";
import * as pool from "./rpc-pool-client.ts";

const { handleLeaseCommand, openRpcLeaseDb, readRpcLeaseSnapshot } = broker;
const { RpcPoolClient } = pool;

const SECRET = "rpc-pm95-r2-secret-0123456789abcdef0123456789abcd";
const ADDR = "0x1111111111111111111111111111111111111111";
const BLOCKPI_BSC = "https://bsc.blockpi.network/v1/rpc/blockpi_fake_key_0123456789";
const hex = (n) => `0x${n.toString(16)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function setup(t, extraEnv = {}) {
  pool.resetRpcPoolStateForTests?.();
  pool.resetP0DegradedBudgetForTests?.();
  const dir = mkdtempSync(join(tmpdir(), "rpc-pm95-r2-"));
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
    DRPC_API_KEY: "drpc_fake_key_for_pm95_r2_tests_1234",
    RPC_ANKR_ETH_URL: "",
    RPC_ANKR_BASE_URL: "",
    RPC_ANKR_BSC_URL: "",
    RPC_DRPC_MIN_INTERVAL_MS: "0",
    ...extraEnv,
  };
  return { dir, db, env };
}

const ok = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });

/** Lease client talking to the temp broker over a fake HTTP control plane; counts commands, optional per-action gate. */
function brokerFetch(db, dir, env, clock, counter = {}, gates = {}) {
  return async (_url, init) => {
    const body = String(init?.body ?? "{}");
    const action = JSON.parse(body).action;
    counter[action] = (counter[action] ?? 0) + 1;
    if (gates[action]) await gates[action]();
    const out = handleLeaseCommand({ db, body, nowMs: clock(), root: dir, env });
    return Response.json(out.body, { status: out.status });
  };
}

const usageByDay = (db, provider) =>
  Object.fromEntries(
    db.prepare("SELECT day, SUM(used_units) AS u FROM rpc_pool_usage WHERE provider = ? GROUP BY day").all(provider).map((r) => [r.day, r.u]),
  );

// ── Item 1: a dRPC unit charged to one UTC day is never sent on the next ──

/** Every dRPC send, keyed by the UTC day of the (simulated) send time. */
function drpcDays(clock) {
  const sent = {};
  const fetchImpl = async () => {
    const day = utcDay(clock());
    sent[day] = (sent[day] ?? 0) + 1;
    return ok({ number: "0x1", timestamp: "0x1", hash: `0x${word(1)}` });
  };
  return { sent, fetchImpl };
}

function assertDaysWithinCap(db, sent, cuPerCall, dailyCap) {
  const ledger = usageByDay(db, "drpc");
  for (const [day, calls] of Object.entries(sent)) {
    assert.ok(calls * cuPerCall <= dailyCap, `${day}: ${calls * cuPerCall} CU sent against a ${dailyCap} CU day`);
    assert.ok((ledger[day] ?? 0) >= calls * cuPerCall, `${day}: ledger ${ledger[day] ?? 0} < ${calls * cuPerCall} CU sent`);
  }
}

test("R2 #1 the reviewer's case: lease taken 23:59:55 on Dec 31, reused after midnight; Jan 1 never sends more than its 40 CU and the ledger covers it", async (t) => {
  const { db, dir, env: base } = setup(t, { RPC_DRPC_DAILY_CAP: "40" });
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  let now = Date.parse("2026-12-31T23:59:55Z");
  const clock = () => now;
  const { sent, fetchImpl } = drpcDays(clock);
  const mk = (id) => {
    const leaseClient = new RpcLeaseClient({ clientId: id, env, fetchImpl: brokerFetch(db, dir, env, clock), clock });
    return { leaseClient, client: new RpcPoolClient({ clientId: id, chain: "ethereum", priority: "P0", requireArchive: true, env, fetchImpl, leaseClient, clock }) };
  };
  const call = (c) => c.client.rpc("eth_getBlockByNumber", ["0x1", false]).then(() => "sent", () => "refused");
  const a = mk("client-a");
  await call(a); // 23:59:55
  now = Date.parse("2027-01-01T00:00:02Z");
  await call(a); // cached lease of Dec 31, now on Jan 1
  await a.leaseClient.releaseAll();
  const b = mk("client-b");
  now += 1_000;
  await call(b);
  now += 1_000;
  await call(b);
  await b.leaseClient.releaseAll();
  assertDaysWithinCap(db, sent, 20, 40);
  // Month end too: January's ledger holds everything sent in January.
  const jan = db.prepare("SELECT SUM(used_units) AS u FROM rpc_pool_usage WHERE provider = 'drpc' AND day >= '2027-01-01'").get().u ?? 0;
  assert.ok(jan >= (sent["2027-01-01"] ?? 0) * 20);
});

test("R2 #1 the 10 s early-retirement edge: a lease ending at midnight is retired at 23:59:50 without an acquire loop, and nothing it was charged for is sent on the new day", async (t) => {
  const { db, dir, env: base } = setup(t, { RPC_DRPC_DAILY_CAP: "60" });
  const env = { ...base, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  let now = Date.parse("2026-12-31T23:59:40Z");
  const clock = () => now;
  const counter = {};
  const { sent, fetchImpl } = drpcDays(clock);
  const leaseClient = new RpcLeaseClient({ clientId: "client-a", env, fetchImpl: brokerFetch(db, dir, env, clock, counter), clock });
  const client = new RpcPoolClient({ clientId: "client-a", chain: "ethereum", priority: "P0", requireArchive: true, env, fetchImpl, leaseClient, clock });
  const call = () => client.rpc("eth_getBlockByNumber", ["0x1", false]).then(() => "sent", () => "refused");
  assert.equal(await call(), "sent"); // 23:59:40
  now = Date.parse("2026-12-31T23:59:51Z");
  await call(); // inside the 10 s margin of a lease that ends at midnight
  assert.ok((counter.acquire ?? 0) <= 3, `acquires: ${counter.acquire}`);
  now = Date.parse("2027-01-01T00:00:05Z");
  for (let i = 0; i < 4; i += 1) {
    await call();
    now += 1_000;
  }
  await leaseClient.releaseAll();
  assertDaysWithinCap(db, sent, 20, 60);
});

test("R2 #1 grants and renewals of a dRPC lease end at the UTC midnight after the grant; none is granted in the last 15 s of a day", (t) => {
  const { db, dir, env } = setup(t);
  const command = (body, nowMs) => handleLeaseCommand({ db, root: dir, env, nowMs, body: JSON.stringify(body) }).body;
  const midnight = Date.parse("2027-01-01T00:00:00Z");
  const acquire = (nowMs) =>
    command({ action: "acquire", clientId: "c", providers: ["drpc"], chain: "base", priority: "P1", requestedUnits: 400 }, nowMs);
  const lease = acquire(midnight - 120_000);
  assert.equal(lease.granted, true);
  assert.ok(lease.lease.expiresAtMs <= midnight, `expires ${new Date(lease.lease.expiresAtMs).toISOString()}`);
  const renewed = command({ action: "renew", leaseId: lease.lease.leaseId, clientId: "c", usedUnits: 20, additionalUnits: 100 }, midnight - 30_000);
  assert.ok(renewed.expiresAtMs <= midnight, `renewed to ${new Date(renewed.expiresAtMs).toISOString()}`);
  const late = acquire(midnight - 9_000);
  assert.equal(late.granted, false);
  // After midnight a new lease is charged to the new day.
  const next = acquire(midnight + 1_000);
  assert.equal(next.granted, true);
  assert.ok(usageByDay(db, "drpc")["2027-01-01"] >= next.lease.grantedUnits);
  // Expiry at midnight keeps the old day's charge (granted 400 + renewed 100) on the old day.
  const old = db.prepare("SELECT status FROM rpc_leases WHERE lease_id = ?").get(lease.lease.leaseId);
  assert.equal(old.status, "expired");
  assert.ok(usageByDay(db, "drpc")["2026-12-31"] >= 500);
});

// ── Item 2: a catch-up longer than 15 min keeps old blocks on the archive route ──

async function longScan(t, { chain, head, backfillBlocks, httpMs, window, extraEnv = {} }) {
  const { db, dir, env } = setup(t, {
    ...extraEnv,
    ALCHEMY_API_KEY: "",
    ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent",
    ONCHAIN_SCAN_PUSH_SECRET_FILE: "/nonexistent",
  });
  let now = Date.parse("2026-12-22T03:00:00Z");
  const start = now;
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => {
    Date.now = realNow;
  });
  const logs = [];
  const fetchImpl = async (url, init) => {
    now += httpMs; // every HTTP attempt takes simulated time
    const host = new URL(String(url)).host;
    const provider = host.includes("publicnode") ? "publicnode" : host.includes("drpc") ? "drpc" : host;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "eth_blockNumber") return ok(hex(head));
    if (body.method === "eth_getBlockByNumber") {
      const n = Number(body.params[0]);
      return ok({ number: hex(n), timestamp: hex(1_766_000_000 + n), hash: `0x${word(n)}` });
    }
    if (body.method === "eth_getLogs") {
      logs.push({ provider, from: Number(body.params[0].fromBlock), to: Number(body.params[0].toBlock) });
      return ok([]);
    }
    return ok("0x");
  };
  const store = openScanStore(":memory:");
  t.after(() => store.close());
  const labelDb = new DatabaseSync(":memory:");
  t.after(() => labelDb.close());
  const meter = new RpcMeter(store, scanBudget(env), () => now);
  const leaseClient = new RpcLeaseClient({ clientId: "onchain-scan", env, localDb: db, runtimeRoot: dir, clock: () => now });
  const tickResult = await scanAndDetect({ chain, env, fetchImpl, store, meter, labelDb, nowMs: start, clock: () => now, priority: "P1", leaseClient, ...(backfillBlocks ? { backfillBlocks } : {}) });
  await leaseClient.releaseAll();
  const elapsed = now - start;
  const old = logs.filter((l) => head - l.from > window);
  return { logs, old, elapsed, cursor: store.cursor(chain)?.block, tickResult };
}

test("R2 #2 ETH: a catch-up 100,000 blocks behind that runs past 15 min reads every old range from the archive, never PublicNode", async (t) => {
  const head = 1_048_576;
  const out = await longScan(t, { chain: "ethereum", head, backfillBlocks: 100_000, httpMs: 2_500, window: 9_000 });
  assert.ok(out.elapsed > 15 * 60_000, `scan took only ${out.elapsed / 60_000} min`);
  assert.ok(out.old.length > 0);
  const leaked = out.old.filter((l) => l.provider === "publicnode");
  assert.deepEqual(leaked, [], `old ranges read from PublicNode: ${JSON.stringify(leaked.slice(0, 3))}`);
});

// PM #95 base-route: Base's default live window is now 3,024,000 blocks (7 days of 200 ms blocks), so a default cold
// start (432,000 blocks = 24 h) stays on PublicNode; the R2 property is kept with a window set below the cold start.
test("R2 #2 Base: a default cold start (432,000 blocks back) past a 302,400-block live window that runs past 15 min reads every old range from the archive, never PublicNode", async (t) => {
  const head = 1_048_576;
  const out = await longScan(t, { chain: "base", head, httpMs: 1_250, window: 302_400, extraEnv: { RPC_LIVE_WINDOW_BASE_LOGS: "302400", RPC_LIVE_WINDOW_BASE_STATE: "302400" } });
  assert.ok(out.elapsed > 15 * 60_000, `scan took only ${out.elapsed / 60_000} min`);
  assert.ok(out.old.length > 0);
  const leaked = out.old.filter((l) => l.provider === "publicnode");
  assert.deepEqual(leaked, [], `old ranges read from PublicNode: ${JSON.stringify(leaked.slice(0, 3))}`);
});

// ── Item 3: usage that completes while a release is on its way ──

function blockpiSetup(t) {
  const ctx = setup(t, { RPC_BLOCKPI_BSC_URL: BLOCKPI_BSC });
  const env = { ...ctx.env, RPC_POOL_MODE: "lease", RPC_LEASE_URL: "https://hub.example/api/rpc-quota/lease" };
  const t0 = Date.parse("2026-12-22T03:00:00Z");
  writeFileSync(
    join(ctx.dir, "rpc-blockpi.json"),
    JSON.stringify({ at: t0, since: t0, today: 0, month: 0, spent: 0, checked: t0 - 60_000, remaining: 40_000_000, total: 50_000_000, expires: Date.parse("2027-01-08T05:15:28Z") }),
  );
  return { ...ctx, env, t0 };
}

const blockpiRows = (db) =>
  db.prepare("SELECT status, granted_units, used_units, calls FROM rpc_leases WHERE provider = 'blockpi' ORDER BY issued_ms").all();

test("R2 #3 the reviewer's case: a getLogs that completes while the near-expiry release is on its way is still reported (3 calls, 225 RU)", async (t) => {
  const { db, dir, env, t0 } = blockpiSetup(t);
  let now = t0;
  const clock = () => now;
  let openRelease;
  let holdRelease = false;
  const releaseGate = new Promise((resolve) => (openRelease = resolve));
  const gates = { release: () => (holdRelease ? releaseGate : undefined) };
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl: brokerFetch(db, dir, env, clock, {}, gates), clock });
  let finishSecond;
  const secondGate = new Promise((resolve) => (finishSecond = resolve));
  let blockpiCalls = 0;
  const fetchImpl = async () => {
    blockpiCalls += 1;
    if (blockpiCalls === 2) await secondGate;
    return ok([]);
  };
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "bsc", priority: "P2", requireArchive: true, env, fetchImpl, leaseClient, clock });
  const read = () => client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_010) }]);
  await read();
  now = t0 + 169_000;
  const second = read();
  await tick();
  now = t0 + 171_000;
  holdRelease = true;
  const third = read(); // retires the old lease: release (used 75, in flight 75) is held on the way
  await tick();
  finishSecond(); // the second call completes during the release
  await second;
  openRelease();
  await third;
  await leaseClient.releaseAll();
  const rows = blockpiRows(db);
  assert.equal(blockpiCalls, 3);
  assert.ok(rows.every((r) => r.status === "released"), JSON.stringify(rows));
  assert.equal(rows.reduce((s, r) => s + r.calls, 0), 3, JSON.stringify(rows));
  assert.equal(rows.reduce((s, r) => s + r.used_units, 0), 225, JSON.stringify(rows));
});

test("R2 #3 BlockPI: units still in flight at release stay counted as out until the call settles (no over-stated balance)", async (t) => {
  const { db, dir, env, t0 } = blockpiSetup(t);
  let now = t0;
  const clock = () => now;
  const leaseClient = new RpcLeaseClient({ clientId: "watch-coin", env, fetchImpl: brokerFetch(db, dir, env, clock), clock });
  let finishSecond;
  const secondGate = new Promise((resolve) => (finishSecond = resolve));
  let blockpiCalls = 0;
  const fetchImpl = async () => {
    blockpiCalls += 1;
    if (blockpiCalls === 2) await secondGate;
    return ok([]);
  };
  const client = new RpcPoolClient({ clientId: "watch-coin", chain: "bsc", priority: "P2", requireArchive: true, env, fetchImpl, leaseClient, clock });
  const read = () => client.rpc("eth_getLogs", [{ address: ADDR, fromBlock: hex(1_000), toBlock: hex(1_010) }]);
  await read();
  now = t0 + 169_000;
  const second = read();
  await tick();
  now = t0 + 171_000;
  await read(); // retires and releases the old lease while the second call is still out
  const during = readRpcLeaseSnapshot(dir, now, env).providers.blockpi;
  const newLease = blockpiRows(db).at(-1);
  const heldOnNew = newLease.granted_units - newLease.used_units;
  assert.ok(during.activeLeasedUnits - heldOnNew >= 75, `in-flight 75 RU must stay counted: ${JSON.stringify(during)}`);
  finishSecond();
  await second;
  await leaseClient.releaseAll();
  const after = readRpcLeaseSnapshot(dir, now + 1_000, env).providers.blockpi;
  assert.equal(after.activeLeasedUnits, 0);
  assert.equal(blockpiRows(db).reduce((s, r) => s + r.used_units, 0), 225);
});
