import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GET } from "../app/api/rpc-usage/route.ts";
import { createAdminSessionToken } from "./admin-auth.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { scanBudget } from "./onchain-scan-config.ts";
import { applyOnchainIngest } from "./onchain-scan-ingest.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { ScanRpc } from "./onchain-scan-rpc.ts";
import { buildPushPayload, payloadDigest } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { RpcLocalMeter } from "./rpc-local-meter.ts";
import { readRpcUsage } from "./rpc-usage-reader.ts";

// The reader falls back to ~/.config/signal-hub for provider keys and the lease secret; never read this machine's.
const isolatedHome = mkdtempSync(join(tmpdir(), "rpc-usage-home-"));
process.env.HOME = isolatedHome;
after(() => rmSync(isolatedHome, { recursive: true, force: true }));
const env = { HOME: "/nonexistent", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent" };
const start = Date.parse("2026-12-01T00:00:00Z");
const day = 86400_000;

test("meter keeps day 1 through a 31-day month, counts exact 429, shared opening and valid results only", async () => {
  const store = openScanStore(":memory:");
  let now = start;
  const meter = new RpcMeter(store, { ...scanBudget(env), failureThreshold: 3 }, () => now);
  const before = buildPushPayload(store, meter, env, now);
  let hits = 0;
  const rpc = new ScanRpc(
    "bsc",
    "",
    async () => {
      hits++;
      if (hits === 1) return new Response("", { status: 429 });
      if (hits === 2) return Response.json({ result: "0x10" });
      return Response.json({ error: { code: 3, message: "revert" } });
    },
    meter,
    { attempts: 2, backoffMs: 0 },
  );
  assert.equal(await rpc.latest(), 16);
  now++;
  await assert.rejects(rpc.latest());
  assert.equal(hits, 3);
  assert.equal(payloadDigest(before), payloadDigest(buildPushPayload(store, meter, env, now)));
  for (const category of ["rpc 429", "rpc error", "timeout"]) {
    meter.reserve("base", ["test"]);
    meter.failure("base", ["test"], category);
  }
  assert.throws(() => meter.reserve("ethereum", ["test"]));
  now += 30 * day;
  store.db.prepare("DELETE FROM usage_events").run();
  const { bsc, base, ethereum } = meter.status().totals;
  assert.equal(bsc.lastSuccessMs, start);
  assert.deepEqual(bsc.month, { calls: 3, failures: 1, limited: 1, opens: 0 });
  assert.deepEqual(base.month, { calls: 3, failures: 3, limited: 1, opens: 1 });
  assert.deepEqual(ethereum.month, { calls: 0, failures: 0, limited: 0, opens: 0 });
  assert.equal(bsc.today.calls, 0);
  now += day;
  assert.equal(meter.status().totals.bsc.month.calls, 0);
  store.db.close();
});

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "rpc-panel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("ingest validation, duplicate and older push, legacy status, independent failures and UTC rollover", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "market-alerts"));
  const db = new DatabaseSync(join(root, "market-alerts/altcoin-probe.sqlite"));
  const store = openScanStore(":memory:");
  const now = start + 31 * day - 1000;
  const meter = new RpcMeter(store, scanBudget(env), () => now);
  meter.reserve("base", ["test"]);
  const p = buildPushPayload(store, meter, env, now);
  const send = (v) => applyOnchainIngest(db, JSON.stringify(v), now);
  for (const bad of [{ since: "2026-02-31" }, { month: {} }, { lastSuccessMs: now + 1 }, { extra: "x" }]) {
    const copy = structuredClone(p);
    Object.assign(copy.status.usage.totals.base, bad);
    assert.equal(send(copy).status, 400);
  }
  const bad = structuredClone(p);
  bad.status.usage.totals.other = {};
  assert.equal(send(bad).status, 400);
  assert.equal(send(p).status, 200);
  assert.equal(send(p).body.duplicate, true);
  assert.equal(send({ ...p, generatedAtMs: now - 1, batchId: "old-packet" }).body.stale, true);

  const first = readRpcUsage(now, root);
  assert.equal(first.rows.length, 6);
  for (const row of first.rows) {
    assert.equal(/香港|Orca/i.test(`${row.name} ${row.source} ${row.accountingNote ?? ""}`), false);
  }
  assert.equal(first.rows[0].state, "未统计");
  assert.equal(first.rows[4].month.calls, 1);
  assert.equal(first.rows[4].today.failures, 0);
  assert.equal(first.rows[2].today, null);
  assert.equal(first.scanBudget?.hasNonPublic, false);
  assert.equal(readRpcUsage(now + 1000, root).rows[4].today, null);
  assert.equal(readRpcUsage(now + 1000, root).rows[4].month, null);
  assert.equal(readRpcUsage(now + 1000, root).scanBudget, null);
  assert.equal(readRpcUsage(now + day, root).rows[4].state, "已过期");

  delete p.status.usage.totals;
  assert.equal(send({ ...p, generatedAtMs: now + 1, batchId: "legacy-packet" }).status, 200);
  const legacy = readRpcUsage(now + 1, root).rows[4];
  assert.equal(legacy.today.calls, 1);
  assert.equal(legacy.today.limited, null);
  assert.equal(legacy.month, null);
  db.close();
  store.db.close();
});

test("reader supports alchemy and custom modes with shared 3-chain CU self-cap and provider-switch caveat", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "market-alerts"));
  const db = new DatabaseSync(join(root, "market-alerts/altcoin-probe.sqlite"));
  const store = openScanStore(":memory:");
  const now = start + 15 * day + 3600_000;
  const meter = new RpcMeter(store, scanBudget(env), () => now);
  meter.reserve("bsc", ["eth_getLogs"]);
  meter.reserve("ethereum", ["eth_call"]);
  meter.reserve("base", ["eth_blockNumber"]);

  const mixedEnv = {
    ...env,
    ALCHEMY_API_KEY: "alchemy_demo_key_12345678",
    ONCHAIN_SCAN_BSC_RPC: "https://bsc-paid.example.com/v2/secret",
  };
  const payload = buildPushPayload(store, meter, mixedEnv, now);
  // Simulate Base still on public while BSC is custom and ETH is alchemy.
  payload.status.chains = payload.status.chains.map((c) =>
    c.chain === "base" ? { ...c, mode: "public", host: "base-rpc.publicnode.com" } : c,
  );
  assert.equal(applyOnchainIngest(db, JSON.stringify(payload), now).status, 200);

  const usage = readRpcUsage(now, root);
  assert.equal(usage.rows.length, 7);
  assert.equal(usage.scanBudget?.hasNonPublic, true);
  assert.deepEqual(usage.scanBudget?.chains, ["BSC", "ETH"]);
  assert.equal(usage.scanBudget?.today?.used, 96);
  assert.equal(usage.scanBudget?.today?.cap, 300_000);
  assert.equal(usage.scanBudget?.today?.remaining, 299_904);
  assert.equal(usage.scanBudget?.month?.used, 96);
  assert.equal(usage.scanBudget?.month?.cap, 9_000_000);

  const sharedRow = usage.rows.find((r) => r.id === "shared-cu-budget");
  assert.ok(sharedRow);
  assert.equal(sharedRow.name, "三链自设预算");
  assert.equal(sharedRow.unit, "CU");
  assert.equal(sharedRow.quotaKind, "shared_budget");
  assert.match(sharedRow.accountingNote ?? "", /非第三方账号套餐总额/);
  assert.equal(sharedRow.today?.calls, 96);
  assert.equal(sharedRow.month?.calls, 96);

  const bscRow = usage.rows.find((r) => r.id === "chain:bsc");
  assert.ok(bscRow);
  assert.equal(bscRow.provider, "custom");
  assert.equal(bscRow.quotaKind, "shared_chain");
  assert.match(bscRow.source, /bsc-paid\.example\.com/);
  assert.match(bscRow.accountingNote ?? "", /切换前公共节点调用/);

  const ethRow = usage.rows.find((r) => r.id === "chain:ethereum");
  assert.ok(ethRow);
  assert.equal(ethRow.provider, "alchemy");
  assert.equal(ethRow.quotaKind, "shared_chain");
  assert.match(ethRow.source, /Alchemy/);
  assert.match(ethRow.accountingNote ?? "", /切换前公共节点调用/);

  const baseRow = usage.rows.find((r) => r.id === "chain:base");
  assert.ok(baseRow);
  assert.equal(baseRow.provider, "public");
  assert.equal(baseRow.quotaKind, "unbounded");
  assert.equal(baseRow.accountingNote, null);

  // Across UTC midnight (same month): today budget clears, month budget stays available.
  const nextDay = readRpcUsage(now + day, root);
  assert.equal(nextDay.scanBudget?.today, null);
  assert.equal(nextDay.scanBudget?.month?.used, 96);
  assert.equal(nextDay.rows.find((r) => r.id === "shared-cu-budget")?.state, "已过期");

  // Across UTC month rollover: both today and month clear even when non-public chains exist.
  const nextMonth = readRpcUsage(start + 31 * day, root);
  assert.equal(nextMonth.scanBudget?.today, null);
  assert.equal(nextMonth.scanBudget?.month, null);
  assert.equal(nextMonth.rows.find((r) => r.id === "shared-cu-budget")?.state, "已过期");

  for (const row of usage.rows) {
    assert.equal(/香港|Orca/i.test(`${row.name} ${row.source} ${row.accountingNote ?? ""}`), false);
  }

  db.close();
  store.db.close();
});

test("collector snapshot is numeric and atomic, locked ledger preserves prior export, expiry at six hours", (t) => {
  const root = temp(t);
  const dir = join(root, ".hermes/btw-shadow/muse-gap");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "bsc.sqlite3"));
  const at = Math.floor(Date.now() / 1000);
  db.exec(`CREATE TABLE meter(provider,day,units);
    INSERT INTO meter VALUES('BLOCKPI',${Math.floor(at / 86400)},17),('ANKR',1,999);
    CREATE TABLE package_sample(checked,remaining,accounted,ceiling);
    INSERT INTO package_sample VALUES(${at},120,10,100);
    CREATE TABLE grant_pi(id,checked,accounted,ceiling,until_s);
    INSERT INTO grant_pi VALUES(1,${at},10,100,${at + 86400});`);
  const run = () =>
    spawnSync("python3", ["scripts/export-rpc-usage.py", root], { env: { HOME: root, PATH: process.env.PATH } });
  assert.equal(run().status, 0);
  const file = join(root, "rpc-blockpi.json");
  const data = readFileSync(file, "utf8");
  assert.ok(Object.values(JSON.parse(data)).every(Number.isSafeInteger));
  db.exec("BEGIN EXCLUSIVE");
  assert.equal(run().status, 1);
  assert.equal(readFileSync(file, "utf8"), data);
  db.close();
  const deadline = at * 1000 + 6 * 3600_000;
  const usage = readRpcUsage(deadline - 1, root);
  assert.equal(usage.sampleExpired, false);
  assert.equal(usage.grant.left, 83);
  assert.equal(usage.rows[0].state, "已过期");
  assert.equal(readRpcUsage(deadline, root).sampleExpired, true);
  writeFileSync(file, "bad");
  assert.equal(readRpcUsage(deadline + 60_000, root).sample, null);
});

test("route checks admin session before cached reads and never allows client caching", async (t) => {
  const envVars = { ADMIN_PASSWORD: randomUUID(), ADMIN_SESSION_SECRET: randomUUID(), SIGNAL_HUB_RUNTIME_DIR: temp(t) };
  const saved = process.env;
  process.env = { ...saved, ...envVars };
  t.after(() => {
    process.env = saved;
  });
  const get = (value) => GET({ cookies: { get: () => ({ value }) } });
  const response = get(createAdminSessionToken(envVars));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await response.json()).rows.length, 6);
  for (const token of [undefined, "bad", createAdminSessionToken(envVars, 0)]) {
    const rejected = get(token);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get("Cache-Control"), "private, no-store");
  }
});

test("the one-time migration only backfills covered events and does not double-count after restart", () => {
  const store = openScanStore(":memory:");
  const now = start + 30 * day;
  store.db.exec(`INSERT INTO rpc_usage VALUES ('2026-12-01','bsc','method',1,1,1,0),
    ('2026-12-02','bsc','method',2,2,2,0);
    INSERT INTO usage_events VALUES
    (${start},'bsc','rpc_failure','rate_limit method HTTP 429'),
    (${start + day},'bsc','rpc_failure','rate_limit method HTTP 429'),
    (${start + day},'bsc','rpc_failure','rate_limit method rpc error'),
    (${start + day},'bsc','breaker_open','cap');`);
  for (let i = 0; i < 2; i++) {
    const totals = new RpcMeter(store, scanBudget(env), () => now).status().totals.bsc;
    assert.equal(totals.detailSince, "2026-12-02");
    assert.deepEqual(totals.month, { calls: 3, failures: 3, limited: 1, opens: 1 });
  }
  store.db.close();
});

async function writeLocalBuckets(root, entries, flushedAtMs) {
  let clock = flushedAtMs;
  const meter = new RpcLocalMeter({ now: () => clock, log: () => {} });
  meter.path = join(root, "market-alerts", "rpc-local-usage.sqlite");
  meter.enabled = true;
  for (const e of entries) {
    clock = e.atMs;
    const attempt = meter.begin(e.url, e.body ?? '{"jsonrpc":"2.0","id":1,"method":"eth_call"}', {
      consumer: e.consumer ?? "watch-coin",
      chain: e.chain,
    });
    if (e.failed) meter.fail(attempt, Boolean(e.limited));
  }
  clock = flushedAtMs;
  assert.equal(await meter.flush(), true);
  await meter.drain(2000);
}

test("Step 1A+1B: Ankr estimated cap/no-cap, PublicNode dual-source merge, BlockPI fallback note and other local providers", async (t) => {
  const root = temp(t);
  mkdirSync(join(root, "market-alerts"));
  const now = Date.parse("2026-12-16T08:00:00Z");
  const yesterday = now - day;

  // 1. Official BlockPI RU snapshot (1000 RU today, 5000 RU month)
  writeFileSync(
    join(root, "rpc-blockpi.json"),
    JSON.stringify({
      at: now - 5 * 60_000,
      since: Date.parse("2026-12-01T00:00:00Z"),
      today: 1000,
      month: 5000,
      spent: 10_000,
      checked: now - 10 * 60_000,
      remaining: 45_000_000,
      total: 50_000_000,
      expires: now + 30 * day,
    }),
  );

  // 2. Multi-chain scan status (all public; BSC has 10 calls today, 100 month; Base has 2 calls today)
  const probeDb = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"));
  const scanStore = openScanStore(":memory:");
  let scanClock = yesterday;
  const scanMeter = new RpcMeter(scanStore, scanBudget(env), () => scanClock);
  for (let i = 0; i < 90; i++) scanMeter.reserve("bsc", ["eth_call"]);
  scanClock = now - 6 * 60_000;
  for (let i = 0; i < 10; i++) scanMeter.reserve("bsc", ["eth_call"]);
  scanMeter.failure("bsc", ["eth_call"], "HTTP 429", "rate_limit");
  scanMeter.reserve("base", ["eth_call"]);
  scanMeter.reserve("base", ["eth_call"]);
  const scanPayload = buildPushPayload(scanStore, scanMeter, env, scanClock);
  assert.equal(applyOnchainIngest(probeDb, JSON.stringify(scanPayload), scanClock).status, 200);

  // 3. Site-side local meter: Ankr (BSC), PublicNode (BSC + ETH), BlockPI fallback (BSC), dRPC, Alchemy, custom
  const flushedAt = now - 4 * 60_000;
  await writeLocalBuckets(
    root,
    [
      // Yesterday Ankr x 2 (400 Credits)
      { atMs: yesterday, url: "https://rpc.ankr.com/bsc/secret", chain: "bsc" },
      { atMs: yesterday, url: "https://rpc.ankr.com/bsc/secret", chain: "bsc" },
      // Today Ankr x 3 (600 Credits; 1 limited failure)
      { atMs: flushedAt, url: "https://rpc.ankr.com/bsc/secret", chain: "bsc" },
      { atMs: flushedAt, url: "https://rpc.ankr.com/bsc/secret", chain: "bsc" },
      { atMs: flushedAt, url: "https://rpc.ankr.com/bsc/secret", chain: "bsc", failed: true, limited: true },
      // PublicNode BSC (1 yesterday + 4 today; 1 failure) + ETH (2 today, scan has no ETH data)
      { atMs: yesterday, url: "https://bsc-rpc.publicnode.com", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc", failed: true, limited: false },
      { atMs: flushedAt, url: "https://ethereum-rpc.publicnode.com", chain: "ethereum" },
      { atMs: flushedAt, url: "https://ethereum-rpc.publicnode.com", chain: "ethereum" },
      // BlockPI site local calls on BSC (3) and ETH (2) -> listed per chain objectively, must NOT be added to RU!
      { atMs: flushedAt, url: "https://bsc.blockpi.network/v1/rpc/secret", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc.blockpi.network/v1/rpc/secret", chain: "bsc" },
      { atMs: flushedAt, url: "https://bsc.blockpi.network/v1/rpc/secret", chain: "bsc", failed: true, limited: true },
      { atMs: flushedAt, url: "https://ethereum.blockpi.network/v1/rpc/secret", chain: "ethereum" },
      { atMs: flushedAt, url: "https://ethereum.blockpi.network/v1/rpc/secret", chain: "ethereum" },
      // Other local providers: dRPC, site Alchemy, site custom
      { atMs: flushedAt, url: "https://lb.drpc.org/ogrpc?network=bsc", chain: "bsc" },
      {
        atMs: flushedAt,
        url: "https://bnb-mainnet.g.alchemy.com/v2/secret",
        chain: "bsc",
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs"}',
      },
      { atMs: flushedAt, url: "https://my-node.example.org/rpc", chain: "bsc" },
    ],
    flushedAt,
  );

  // With ANKR_MONTHLY_CAP = 200,000,000 Credits
  const withCap = readRpcUsage(now, root, { ANKR_MONTHLY_CAP: "200000000" });
  for (const row of withCap.rows) {
    assert.equal(/香港|Orca/i.test(`${row.name} ${row.source} ${row.accountingNote ?? ""}`), false);
  }

  assert.equal(withCap.ankrEstimate?.cap, 200_000_000);
  assert.equal(withCap.ankrEstimate?.expired, false);
  assert.equal(withCap.ankrEstimate?.today?.calls, 3);
  assert.equal(withCap.ankrEstimate?.today?.estUnits, 600);
  assert.equal(withCap.ankrEstimate?.month?.calls, 5);
  assert.equal(withCap.ankrEstimate?.month?.estUnits, 1000);
  assert.equal(withCap.ankrEstimate?.month?.remaining, 199_999_000);

  const ankrRow = withCap.rows.find((r) => r.id === "ankr");
  assert.equal(ankrRow?.state, "已采集");
  assert.equal(ankrRow?.quotaKind, "ankr_estimate");
  assert.equal(ankrRow?.today?.calls, 3);
  assert.equal(ankrRow?.today?.estUnits, 600);
  assert.equal(ankrRow?.today?.failures, 1);
  assert.equal(ankrRow?.today?.limited, 1);
  assert.equal(ankrRow?.month?.calls, 5);
  assert.equal(ankrRow?.month?.estUnits, 1000);
  assert.match(ankrRow?.source ?? "", /按 JSON-RPC 请求项估算（200 Credits\/项）/);
  assert.match(ankrRow?.accountingNote ?? "", /200 Credits\/项/);

  // BlockPI official RU stays untouched (1000 / 5000); site local calls listed per chain objectively without inferring fallback
  const blockpiRow = withCap.rows.find((r) => r.id === "blockpi");
  assert.equal(blockpiRow?.today?.calls, 1000);
  assert.equal(blockpiRow?.month?.calls, 5000);
  assert.match(blockpiRow?.accountingNote ?? "", /另含站点本地调用/);
  assert.match(blockpiRow?.accountingNote ?? "", /BSC 今日 3 次 \/ 本月 3 次/);
  assert.match(blockpiRow?.accountingNote ?? "", /ETH 今日 2 次 \/ 本月 2 次/);
  assert.match(blockpiRow?.accountingNote ?? "", /未计入上方 RU/);
  assert.equal(/回退/.test(blockpiRow?.accountingNote ?? ""), false);

  // PublicNode BSC merged (scan 10 + local 4 = 14 today; scan 100 + local 5 = 105 month; failures 1 + 1 = 2)
  const bscRow = withCap.rows.find((r) => r.id === "chain:bsc");
  assert.equal(bscRow?.state, "已采集");
  assert.equal(bscRow?.today?.calls, 14);
  assert.equal(bscRow?.month?.calls, 105);
  assert.equal(bscRow?.today?.failures, 2);
  assert.equal(bscRow?.today?.limited, 1);
  assert.equal(bscRow?.today?.opens, 0);
  assert.match(bscRow?.source ?? "", /全站合并/);

  // PublicNode ETH: scan has no ETH reading, local has 2 -> must NOT be zeroed out
  const ethRow = withCap.rows.find((r) => r.id === "chain:ethereum");
  assert.equal(ethRow?.state, "已采集");
  assert.equal(ethRow?.today?.calls, 2);
  assert.equal(ethRow?.month?.calls, 2);

  // Other local providers surfaced cleanly
  const drpcRow = withCap.rows.find((r) => r.id === "drpc");
  assert.equal(drpcRow?.state, "已采集");
  assert.equal(drpcRow?.today?.calls, 1);
  const localAlchemy = withCap.rows.find((r) => r.id === "local:alchemy");
  assert.equal(localAlchemy?.today?.calls, 1);
  assert.equal(localAlchemy?.today?.estUnits, 60);
  assert.equal(localAlchemy?.today?.estUnit, "CU");
  const localCustom = withCap.rows.find((r) => r.id === "local:custom");
  assert.equal(localCustom?.today?.calls, 1);

  // Without ANKR_MONTHLY_CAP (even within 60s cache window): cap MUST be null, never leaked
  const withoutCap = readRpcUsage(now + 1000, root, { ANKR_MONTHLY_CAP: "" });
  assert.equal(withoutCap.ankrEstimate?.cap, null);
  assert.equal(withoutCap.ankrEstimate?.month?.remaining, null);

  // Stale & cross-UTC-day (same month): local expired (>15m) & rolled over -> today=null, month preserved
  const nextDay = Date.parse("2026-12-17T01:00:00Z");
  const rolled = readRpcUsage(nextDay, root, { ANKR_MONTHLY_CAP: "200000000" });
  assert.equal(rolled.ankrEstimate?.expired, true);
  assert.equal(rolled.ankrEstimate?.today, null);
  assert.equal(rolled.ankrEstimate?.month?.calls, 5);
  assert.equal(rolled.rows.find((r) => r.id === "ankr")?.state, "已过期");
  assert.equal(rolled.rows.find((r) => r.id === "ankr")?.today, null);
  assert.equal(rolled.rows.find((r) => r.id === "chain:bsc")?.state, "已过期");
  assert.equal(rolled.rows.find((r) => r.id === "chain:bsc")?.today, null);
  assert.equal(rolled.rows.find((r) => r.id === "chain:bsc")?.month?.calls, 105);

  probeDb.close();
  scanStore.db.close();
});

test("Step 1A+1B: PublicNode partial-stale merge keeps fresh side alive and isolates site PublicNode when scan is Alchemy", async (t) => {
  const root = temp(t);
  mkdirSync(join(root, "market-alerts"));
  const now = Date.parse("2026-12-16T08:00:00Z");
  const yesterday = now - day;

  // Scan expired yesterday (same month) with 50 BSC calls
  const probeDb = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"));
  const scanStore = openScanStore(":memory:");
  let scanClock = yesterday;
  const scanMeter = new RpcMeter(scanStore, scanBudget(env), () => scanClock);
  for (let i = 0; i < 50; i++) scanMeter.reserve("bsc", ["eth_call"]);
  const stalePayload = buildPushPayload(scanStore, scanMeter, env, scanClock);
  assert.equal(applyOnchainIngest(probeDb, JSON.stringify(stalePayload), scanClock).status, 200);

  // Local meter fresh today with 7 BSC PublicNode calls
  const flushedAt = now - 2 * 60_000;
  await writeLocalBuckets(
    root,
    Array.from({ length: 7 }, () => ({ atMs: flushedAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" })),
    flushedAt,
  );

  const partial = readRpcUsage(now, root, {});
  const bsc = partial.rows.find((r) => r.id === "chain:bsc");
  assert.equal(bsc?.state, "已采集");
  assert.equal(bsc?.today?.calls, 7);
  assert.equal(bsc?.month?.calls, 57);
  assert.match(bsc?.accountingNote ?? "", /多链扫描快照已过期/);

  // Now switch scan to Alchemy on BSC -> site PublicNode BSC must appear as separate row, never merged into Alchemy!
  scanClock = now - 60_000;
  scanMeter.reserve("bsc", ["eth_call"]);
  const alchemyEnv = { ...env, ALCHEMY_API_KEY: "alchemy_demo_key_12345678" };
  const alchemyPayload = buildPushPayload(scanStore, scanMeter, alchemyEnv, scanClock);
  assert.equal(applyOnchainIngest(probeDb, JSON.stringify(alchemyPayload), scanClock).status, 200);

  const separated = readRpcUsage(now + 61_000, root, {});
  const bscAlchemy = separated.rows.find((r) => r.id === "chain:bsc");
  const bscLocalPub = separated.rows.find((r) => r.id === "local:publicnode:bsc");
  assert.equal(bscAlchemy?.provider, "alchemy");
  assert.equal(bscAlchemy?.quotaKind, "shared_chain");
  assert.equal(bscAlchemy?.scanCalls?.today, 1);
  assert.equal(bscAlchemy?.scanFresh, true);
  assert.ok(bscLocalPub);
  assert.equal(bscLocalPub.provider, "public");
  assert.equal(bscLocalPub.origin, "local");
  assert.equal(bscLocalPub.scanCalls, null);
  assert.equal(bscLocalPub.localCalls?.today, 7);
  assert.equal(bscLocalPub.today?.calls, 7);

  probeDb.close();
  scanStore.db.close();
});

test("P2 #3: cross-UTC-day freshness never lets a yesterday fresh source mask an expired today sole contributor (both directions)", async (t) => {
  // Direction A (exact repro): 00:30 UTC; scan at yesterday 23:55 (< 2h, today=null), local at today 00:05 (>= 15m expired, today=7)
  {
    const root = temp(t);
    mkdirSync(join(root, "market-alerts"));
    const now = Date.parse("2026-12-16T00:30:00Z");
    const scanAt = Date.parse("2026-12-15T23:55:00Z");
    const localAt = Date.parse("2026-12-16T00:05:00Z");

    const probeDb = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"));
    const scanStore = openScanStore(":memory:");
    const scanMeter = new RpcMeter(scanStore, scanBudget(env), () => scanAt);
    for (let i = 0; i < 20; i++) scanMeter.reserve("bsc", ["eth_call"]);
    const payload = buildPushPayload(scanStore, scanMeter, env, scanAt);
    assert.equal(applyOnchainIngest(probeDb, JSON.stringify(payload), scanAt).status, 200);

    await writeLocalBuckets(
      root,
      Array.from({ length: 7 }, () => ({ atMs: localAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" })),
      localAt,
    );

    const usage = readRpcUsage(now, root, {});
    const bsc = usage.rows.find((r) => r.id === "chain:bsc");
    assert.equal(bsc?.today?.calls, 7);
    assert.equal(bsc?.month?.calls, 27);
    assert.equal(bsc?.state, "已过期");
    assert.equal(bsc?.periodState?.today, "已过期");
    assert.match(bsc?.periodNote?.today ?? "", /站点本地计量快照已过期/);
    assert.match(bsc?.periodNote?.today ?? "", /多链扫描尚无今日数据/);
    assert.equal(/当前最新数据仅含多链扫描/.test(bsc?.periodNote?.today ?? ""), false);
    assert.equal(bsc?.periodState?.month, "已采集");
    assert.match(bsc?.periodNote?.month ?? "", /本月已合并但本地计量未更新/);

    probeDb.close();
    scanStore.db.close();
  }

  // Direction B: 02:30 UTC; local at yesterday 23:50 (expired, today=null), scan at today 00:10 (> 2h expired, today=10)
  // and same-day reverse: scan expired today 00:05 (> 2h) while local is fresh today 02:25 (< 15m)
  {
    const root = temp(t);
    mkdirSync(join(root, "market-alerts"));
    const now = Date.parse("2026-12-16T02:30:00Z");
    const scanAt = Date.parse("2026-12-16T00:10:00Z");
    const localYesterday = Date.parse("2026-12-15T23:50:00Z");

    const probeDb = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"));
    const scanStore = openScanStore(":memory:");
    const scanMeter = new RpcMeter(scanStore, scanBudget(env), () => scanAt);
    for (let i = 0; i < 10; i++) scanMeter.reserve("bsc", ["eth_call"]);
    const payload = buildPushPayload(scanStore, scanMeter, env, scanAt);
    assert.equal(applyOnchainIngest(probeDb, JSON.stringify(payload), scanAt).status, 200);

    await writeLocalBuckets(
      root,
      Array.from({ length: 5 }, () => ({ atMs: localYesterday, url: "https://bsc-rpc.publicnode.com", chain: "bsc" })),
      localYesterday,
    );

    const bothStaleToday = readRpcUsage(now, root, {});
    const bsc = bothStaleToday.rows.find((r) => r.id === "chain:bsc");
    assert.equal(bsc?.today?.calls, 10);
    assert.equal(bsc?.month?.calls, 15);
    assert.equal(bsc?.state, "已过期");
    assert.equal(bsc?.periodState?.today, "已过期");
    assert.match(bsc?.periodNote?.today ?? "", /多链扫描快照已过期/);
    assert.match(bsc?.periodNote?.today ?? "", /站点本地计量尚无今日数据/);

    // Now local refreshes today at 02:25 UTC while scan stays expired at 00:10 UTC
    const localFreshAt = Date.parse("2026-12-16T02:25:00Z");
    await writeLocalBuckets(
      root,
      Array.from({ length: 3 }, () => ({ atMs: localFreshAt, url: "https://bsc-rpc.publicnode.com", chain: "bsc" })),
      localFreshAt,
    );
    const localFresh = readRpcUsage(now + 61_000, root, {});
    const bsc2 = localFresh.rows.find((r) => r.id === "chain:bsc");
    assert.equal(bsc2?.periodState?.today, "已采集");
    assert.match(bsc2?.periodNote?.today ?? "", /多链扫描快照已过期，今日已合并但多链扫描未更新/);

    probeDb.close();
    scanStore.db.close();
  }
});
