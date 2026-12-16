import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GET } from "../app/api/rpc-usage/route.ts";
import { createAdminSessionToken } from "./admin-auth.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { scanBudget } from "./onchain-scan-config.ts";
import { applyOnchainIngest } from "./onchain-scan-ingest.ts";
import { RpcMeter } from "./onchain-scan-meter.ts";
import { ScanRpc } from "./onchain-scan-rpc.ts";
import { buildPushPayload, payloadDigest } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { readRpcUsage } from "./rpc-usage-reader.ts";

const env = { HOME: "/nonexistent", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent" };
const start = Date.parse("2026-12-01T00:00:00Z");
const day = 86400_000;

test("meter keeps day 1 through a 31-day month, counts exact 429, shared opening and valid results only", async () => {
  const store = openScanStore(":memory:");
  let now = start;
  const meter = new RpcMeter(store, { ...scanBudget(env), failureThreshold: 3 }, () => now);
  const before = buildPushPayload(store, meter, env, now);
  let hits = 0;
  const rpc = new ScanRpc("bsc", "", async () => {
    hits++;
    if (hits === 1) return new Response("", { status: 429 });
    if (hits === 2) return Response.json({ result: "0x10" });
    return Response.json({ error: { code: 3, message: "revert" } });
  }, meter, { attempts: 2, backoffMs: 0 });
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

test("ingest validation, duplicate and older push, legacy status, independent failures and UTC rollover", t => {
  const root = temp(t);
  mkdirSync(join(root, "market-alerts"));
  const db = new DatabaseSync(join(root, "market-alerts/altcoin-probe.sqlite"));
  const store = openScanStore(":memory:");
  const now = start + 31 * day - 1000;
  const meter = new RpcMeter(store, scanBudget(env), () => now);
  meter.reserve("base", ["test"]);
  const p = buildPushPayload(store, meter, env, now);
  const send = v => applyOnchainIngest(db, JSON.stringify(v), now);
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
  assert.equal(first.rows[0].state, "未统计");
  assert.equal(first.rows[4].month.calls, 1);
  assert.equal(first.rows[4].today.failures, 0);
  assert.equal(first.rows[2].today, null);
  assert.equal(readRpcUsage(now + 1000, root).rows[4].today, null);
  assert.equal(readRpcUsage(now + 1000, root).rows[4].month, null);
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

test("collector snapshot is numeric and atomic, locked ledger preserves prior export, expiry at six hours", t => {
  const root = temp(t);
  const dir = join(root, ".hermes/btw-shadow/muse-gap");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "bsc.sqlite3"));
  const at = Math.floor(Date.now()/1000);
  db.exec(`CREATE TABLE meter(provider,day,units);
    INSERT INTO meter VALUES('BLOCKPI',${Math.floor(at/86400)},17),('ANKR',1,999);
    CREATE TABLE package_sample(checked,remaining,accounted,ceiling);
    INSERT INTO package_sample VALUES(${at},120,10,100);
    CREATE TABLE grant_pi(id,checked,accounted,ceiling,until_s);
    INSERT INTO grant_pi VALUES(1,${at},10,100,${at + 86400});`);
  const run = () => spawnSync("python3", ["scripts/export-rpc-usage.py", root], { env: { HOME: root, PATH: process.env.PATH } });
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

test("route checks admin session before cached reads and never allows client caching", async t => {
  const env = { ADMIN_PASSWORD: randomUUID(), ADMIN_SESSION_SECRET: randomUUID(), SIGNAL_HUB_RUNTIME_DIR: temp(t) };
  const saved = process.env;
  process.env = { ...saved, ...env };
  t.after(() => { process.env = saved; });
  const get = value => GET({ cookies: { get: () => ({ value }) } });
  const response = get(createAdminSessionToken(env));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await response.json()).rows.length, 6);
  for (const token of [undefined, "bad", createAdminSessionToken(env, 0)]) {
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
