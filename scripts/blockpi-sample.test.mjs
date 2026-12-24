// PM #95: standalone BlockPI sampler — success, failure, staleness (fail-closed in the broker), plan expiry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { handleLeaseCommand, openRpcLeaseDb, readBlockpiSnapshotForBroker } from "../src/lib/rpc-lease-broker.ts";
import {
  BLOCKPI_OPENAPI_URL,
  blockpiKey,
  parsePackageAnswer,
  runBlockpiSample,
  SNAPSHOT_FILE,
} from "./blockpi-sample.mjs";

const NOW = Date.parse("2026-12-22T03:00:00Z");
const EXPIRES = Date.parse("2027-01-08T05:15:28.788Z");
const KEY = "blockpiSampleTestKey_0123456789";
const ENV = { WATCH_COIN_BSC_RPC: `https://rpc.ankr.com/bsc/xyz, https://bsc.blockpi.network/v1/rpc/${KEY}` };
const HOUR = 3_600_000;

function dirs(t) {
  const root = mkdtempSync(join(tmpdir(), "blockpi-sample-"));
  const home = mkdtempSync(join(tmpdir(), "blockpi-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  return { root, home };
}

for (const viaLink of [false, true]) {
  test(`CLI reaches the missing-config check via ${viaLink ? "the current release symlink" : "the real path"}`, (t) => {
    const { root, home } = dirs(t);
    const repo = dirname(import.meta.dirname);
    const release = viaLink ? join(home, "signal-hub-current") : repo;
    if (viaLink) symlinkSync(repo, release, "dir");
    const result = spawnSync(process.execPath, [join(release, "scripts", "blockpi-sample.mjs"), root], {
      cwd: release, env: { HOME: home }, encoding: "utf8", timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^blockpi-sample: no BlockPI BSC URL in env/);
    assert.deepEqual(readdirSync(root), []);
  });
}

test("import stays idle with another entry, missing argv[1] or a nonexistent path", (t) => {
  const { home } = dirs(t);
  const url = new URL("./blockpi-sample.mjs", import.meta.url);
  const code = `await import(${JSON.stringify(url.href)}); console.log("imported");`;
  for (const args of [[import.meta.filename], [], [join(home, "missing.mjs")]]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, ...args], {
      cwd: home, env: { HOME: home }, encoding: "utf8", timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "imported");
    assert.equal(result.stderr, "");
  }
});

function packageAnswer(left = 42_689_240, expireTime = EXPIRES) {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: { totalCount: 1, details: [{ skuName: "Free", ruTotalAmount: 50_000_000, ruLeftAmount: left, expireTime }] },
  };
}

function api(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const value = typeof answer === "function" ? answer() : answer;
    if (value instanceof Response) return value;
    return Response.json(value);
  };
  return { calls, fetchImpl };
}

const snapshot = (root) => JSON.parse(readFileSync(join(root, SNAPSHOT_FILE), "utf8"));

function acquireBlockpi(root, nowMs) {
  const db = openRpcLeaseDb(join(root, "market-alerts", "rpc-lease-broker.sqlite"));
  try {
    return handleLeaseCommand({
      db, root, nowMs,
      env: { HOME: root, RPC_BLOCKPI_BSC_URL: `https://bsc.blockpi.network/v1/rpc/${KEY}` },
      body: JSON.stringify({ action: "acquire", clientId: "t", providers: ["blockpi"], chain: "bsc", priority: "P1", requestedUnits: 1_000 }),
    }).body;
  } finally {
    db.close();
  }
}

test("key comes from env URLs only; answers are validated strictly", () => {
  assert.equal(blockpiKey(ENV), KEY);
  assert.equal(blockpiKey({ RPC_BLOCKPI_BSC_URL: `https://bsc.blockpi.network/v1/rpc/${KEY}` }), KEY);
  assert.equal(blockpiKey({ WATCH_COIN_BSC_RPC: "https://bsc-rpc.publicnode.com" }), null);
  assert.deepEqual(parsePackageAnswer(packageAnswer()), { remaining: 42_689_240, total: 50_000_000, expires: EXPIRES });
  assert.deepEqual(parsePackageAnswer({ jsonrpc: "2.0", id: 1, result: { totalCount: 0, details: [] } }), { none: true });
  assert.throws(() => parsePackageAnswer({ error: { code: 401, message: "bad key" } }));
  assert.throws(() => parsePackageAnswer(packageAnswer(60_000_000)), /bad_answer/);
});

test("success: official sample written in the existing format, atomically, and the broker admits BlockPI", async (t) => {
  const { root, home } = dirs(t);
  const { calls, fetchImpl } = api(packageAnswer());
  const out = await runBlockpiSample({ root, env: ENV, nowMs: NOW, fetchImpl, home });
  assert.equal(out.status, "sampled");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BLOCKPI_OPENAPI_URL);
  assert.equal(calls[0].body.method, "blockpi_packageExpiration");
  assert.deepEqual(calls[0].body.params, [{ apiKey: KEY }]);
  assert.deepEqual(snapshot(root), {
    at: NOW, since: NOW, today: 0, month: 0, spent: 0,
    checked: NOW, remaining: 42_689_240, total: 50_000_000, expires: EXPIRES,
  });
  assert.equal(statSync(join(root, SNAPSHOT_FILE)).mode & 0o777, 0o600);
  assert.equal(readdirSync(root).some((f) => f.endsWith(".tmp")), false, "no temp file left behind");
  assert.ok(!JSON.stringify(out).includes(KEY) && !readFileSync(join(root, SNAPSHOT_FILE), "utf8").includes(KEY));

  const pi = readBlockpiSnapshotForBroker(root, NOW + 60_000);
  assert.equal(pi.snapshotStale, false);
  assert.equal(pi.sampleExpired, false);
  const lease = acquireBlockpi(root, NOW + 60_000);
  assert.equal(lease.granted, true, JSON.stringify(lease));
});

test("between hourly checks the file is refreshed without calling BlockPI", async (t) => {
  const { root, home } = dirs(t);
  const { calls, fetchImpl } = api(packageAnswer());
  await runBlockpiSample({ root, env: ENV, nowMs: NOW, fetchImpl, home });
  const quiet = await runBlockpiSample({ root, env: ENV, nowMs: NOW + 5 * 60_000, fetchImpl, home });
  assert.equal(quiet.status, "fresh");
  assert.equal(quiet.message, undefined, "no log line on an unchanged state");
  assert.equal(calls.length, 1);
  assert.equal(snapshot(root).at, NOW + 5 * 60_000);
  assert.equal(snapshot(root).checked, NOW);
  await runBlockpiSample({ root, env: ENV, nowMs: NOW + HOUR, fetchImpl, home });
  assert.equal(calls.length, 2);
  assert.equal(snapshot(root).checked, NOW + HOUR);
});

test("failure closes BlockPI at once (snapshot without package fields) until a sample succeeds again", async (t) => {
  const { root, home } = dirs(t);
  let fail = false;
  const { calls, fetchImpl } = api(() => (fail ? new Response("down", { status: 503 }) : packageAnswer()));
  await runBlockpiSample({ root, env: ENV, nowMs: NOW, fetchImpl, home });
  fail = true;
  const failed = await runBlockpiSample({ root, env: ENV, nowMs: NOW + HOUR, fetchImpl, home });
  assert.equal(failed.status, "sample_failed");
  assert.match(failed.message, /http_503/);
  // PM #95 R1: the previous sample stays only in the sampler's state file (diagnosis), never in the snapshot.
  assert.equal(snapshot(root).checked, undefined);
  assert.equal(JSON.parse(readFileSync(join(root, "rpc-blockpi-sampler.json"), "utf8")).sample.checked, NOW);
  assert.equal(acquireBlockpi(root, NOW + HOUR + 1_000).reason, "blockpi_snapshot_stale");
  // Retries are spaced 15 min apart and the journal line is printed once per state change.
  const again = await runBlockpiSample({ root, env: ENV, nowMs: NOW + HOUR + 5 * 60_000, fetchImpl, home });
  assert.equal(calls.length, 2);
  assert.equal(again.message, undefined);
  assert.equal(again.status, "sample_failed");
  assert.equal(acquireBlockpi(root, NOW + HOUR + 5 * 60_000 + 1_000).reason, "blockpi_snapshot_stale");
  // The next successful sample reopens BlockPI.
  fail = false;
  const back = await runBlockpiSample({ root, env: ENV, nowMs: NOW + HOUR + 15 * 60_000, fetchImpl, home });
  assert.equal(back.status, "sampled");
  assert.equal(calls.length, 3);
  assert.equal(acquireBlockpi(root, NOW + HOUR + 15 * 60_000 + 1_000).granted, true);
});

test("if the sampler stops, the file goes stale after 15 min and the broker closes BlockPI as before", async (t) => {
  const { root, home } = dirs(t);
  await runBlockpiSample({ root, env: ENV, nowMs: NOW, fetchImpl: api(packageAnswer()).fetchImpl, home });
  assert.equal(acquireBlockpi(root, NOW + 16 * 60_000).reason, "blockpi_snapshot_stale");
});

test("plan expiry (2027-01-08): broker answers plan_expired quietly and BlockPI is asked only once a day", async (t) => {
  const { root, home } = dirs(t);
  const { calls, fetchImpl } = api(packageAnswer());
  await runBlockpiSample({ root, env: ENV, nowMs: EXPIRES - 30 * 60_000, fetchImpl, home });
  const after = EXPIRES + 60_000;
  const first = await runBlockpiSample({ root, env: ENV, nowMs: after, fetchImpl, home });
  assert.equal(first.status, "plan_expired");
  assert.match(first.message, /expired/);
  // The last package call was 30 min before expiry: the next one is due 24 h after it, not sooner.
  for (let m = 5; m < 23 * 60; m += 5) {
    const out = await runBlockpiSample({ root, env: ENV, nowMs: after + m * 60_000, fetchImpl, home });
    assert.equal(out.message, undefined, "no log spam after expiry");
  }
  assert.equal(calls.length, 1, "no package calls within a day of the last one");
  // Sample now older than 6 h, but the plan expiry is what the broker reports (quiet denial, no error).
  const verdict = acquireBlockpi(root, after + 23 * HOUR - 5 * 60_000);
  assert.equal(verdict.granted, false);
  assert.equal(verdict.reason, "plan_expired");
  await runBlockpiSample({ root, env: ENV, nowMs: after + 24 * HOUR, fetchImpl, home });
  assert.equal(calls.length, 2, "one recheck a day (in case the plan was renewed)");

  // BlockPI later reports no package at all: remaining 0, still a quiet denial.
  const none = api({ jsonrpc: "2.0", id: 1, result: { totalCount: 0, details: [] } });
  const day = await runBlockpiSample({ root, env: ENV, nowMs: after + 48 * HOUR, fetchImpl: none.fetchImpl, home });
  assert.equal(day.status, "no_package");
  assert.equal(snapshot(root).remaining, 0);
  assert.equal(acquireBlockpi(root, after + 48 * HOUR).granted, false);
});

test("btw-shadow ledger back: sampler steps aside and does not write; missing key fails loudly without writing", async (t) => {
  const { root, home } = dirs(t);
  mkdirSync(join(home, ".hermes", "btw-shadow", "muse-gap"), { recursive: true });
  writeFileSync(join(home, ".hermes", "btw-shadow", "muse-gap", "bsc.sqlite3"), "");
  const { calls, fetchImpl } = api(packageAnswer());
  const out = await runBlockpiSample({ root, env: ENV, nowMs: NOW, fetchImpl, home });
  assert.equal(out.status, "btw_shadow_active");
  assert.equal(calls.length, 0);
  assert.throws(() => statSync(join(root, SNAPSHOT_FILE)));

  const other = dirs(t);
  const noKey = await runBlockpiSample({ root: other.root, env: {}, nowMs: NOW, fetchImpl, home: other.home });
  assert.equal(noKey.status, "no_key");
  assert.throws(() => statSync(join(other.root, SNAPSHOT_FILE)));
});
