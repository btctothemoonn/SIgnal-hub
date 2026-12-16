import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ANKR_CREDITS_PER_CALL, classifyRpcProvider, estimateRpcUnits, meterRpcFetch, readLocalRpcUsage, rpcBodyOutcome,
  RpcLocalMeter, rpcLocalMeter, rpcLocalUsageDbPath, rpcMethods, startRpcLocalMeter,
} from "./rpc-local-meter.ts";
import { ChainReader } from "./altcoin-probe-chain.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";
const DAY1 = Date.parse("2026-12-15T23:59:30Z");
const DAY2 = Date.parse("2026-12-16T00:00:30Z");

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "rpc-local-meter-"));
}
function meterAt(root, clock, extra = {}) {
  const meter = new RpcLocalMeter({ now: () => clock.now, log: () => {}, ...extra });
  meter.path = join(root, "market-alerts", "rpc-local-usage.sqlite");
  meter.enabled = true;
  return meter;
}
const rpcBody = (method, params = []) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const rows = path => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT * FROM rpc_local_usage ORDER BY day, provider, chain, consumer").all().map(r => ({ ...r })); }
  finally { db.close(); }
};

test("host decides the provider; unknown and unparsable hosts are custom", () => {
  assert.equal(classifyRpcProvider(`https://rpc.ankr.com/bsc/${KEY}`), "ankr");
  assert.equal(classifyRpcProvider(`https://bsc.blockpi.network/v1/rpc/${KEY}`), "blockpi");
  assert.equal(classifyRpcProvider(`https://bnb-mainnet.g.alchemy.com/v2/${KEY}`), "alchemy");
  assert.equal(classifyRpcProvider("https://bsc-rpc.publicnode.com"), "publicnode");
  assert.equal(classifyRpcProvider("https://lb.drpc.org/ogrpc?network=bsc&dkey=secret"), "drpc");
  assert.equal(classifyRpcProvider("https://evil-ankr.com.example.org/?key=1"), "custom");
  assert.equal(classifyRpcProvider("https://notankr.com/"), "custom");
  assert.equal(classifyRpcProvider("mock"), "custom");
  assert.equal(classifyRpcProvider(new URL("https://ethereum-rpc.publicnode.com")), "publicnode");
  assert.equal(classifyRpcProvider({ url: "https://rpc.ankr.com/eth" }), "ankr");
});

test("units are estimates per provider; methods come from the body, never the params", () => {
  assert.deepEqual(rpcMethods(rpcBody("eth_getLogs", [{ address: "0xabc", topics: ["method"] }])), ["eth_getLogs"]);
  const batch = JSON.stringify([1, 2, 3].map(id => ({ jsonrpc: "2.0", id, method: "eth_getBlockByNumber", params: ["0x1", false] })));
  assert.deepEqual(rpcMethods(batch), ["eth_getBlockByNumber", "eth_getBlockByNumber", "eth_getBlockByNumber"]);
  assert.deepEqual(rpcMethods(undefined), []);
  assert.equal(estimateRpcUnits("ankr", ["eth_getLogs"]), ANKR_CREDITS_PER_CALL);
  assert.equal(estimateRpcUnits("ankr", rpcMethods(batch)), 3 * ANKR_CREDITS_PER_CALL);
  assert.equal(estimateRpcUnits("alchemy", ["eth_getLogs", "eth_call"]), 86);
  assert.equal(estimateRpcUnits("publicnode", []), 1);
  assert.equal(estimateRpcUnits("blockpi", rpcMethods(batch)), 3);
});

test("JSON-RPC outcomes: only an explicit 429 or rate-limit error is limited", () => {
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1, result: "0x1" }), "ok");
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1, result: null }), "ok");
  assert.equal(rpcBodyOutcome({ error: { code: 429, message: "x" } }), "limited");
  assert.equal(rpcBodyOutcome({ error: { code: -32005, message: "Too Many Requests" } }), "limited");
  assert.equal(rpcBodyOutcome({ error: { code: -32000, message: "rate limit exceeded" } }), "limited");
  assert.equal(rpcBodyOutcome({ error: { code: -32005, message: "query returned more than 10000 results" } }), "failure");
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1 }), "failure");
  assert.equal(rpcBodyOutcome([{ id: 1, result: "0x1" }, { id: 2, error: { code: -32000, message: "header not found" } }]), "failure");
  assert.equal(rpcBodyOutcome([]), "failure");
});

test("attempts aggregate by day, provider, chain and consumer; keys never reach the database", async () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const meter = meterAt(root, clock);
  const ankr = `https://rpc.ankr.com/bsc/${KEY}`;
  const fetchImpl = async url => {
    if (url.includes("ankr")) return json({ jsonrpc: "2.0", id: 1, result: "0x10" });
    if (url.includes("blockpi")) return new Response("slow down", { status: 429 });
    if (url.includes("drpc")) throw new Error(`connect ${url}`);
    return json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "missing trie node" } });
  };
  const bsc = meterRpcFetch(fetchImpl, { consumer: "watch-coin", chain: "bsc" }, meter);
  const call = async (url, method = "eth_blockNumber") => {
    const response = await bsc(url, { method: "POST", body: rpcBody(method) });
    return response.ok ? response.json() : response.status;
  };
  assert.deepEqual(await call(ankr), { jsonrpc: "2.0", id: 1, result: "0x10" });
  assert.deepEqual(await call(ankr, "eth_getLogs"), { jsonrpc: "2.0", id: 1, result: "0x10" });
  assert.equal(await call(`https://bsc.blockpi.network/v1/rpc/${KEY}`), 429);
  await assert.rejects(call(`https://lb.drpc.org/ogrpc?network=bsc&dkey=${KEY}`), /connect/);
  assert.equal((await call("https://bsc-rpc.publicnode.com")).error.message, "missing trie node");
  // Same provider on another chain and consumer, then the next UTC day.
  const probe = meterRpcFetch(fetchImpl, { consumer: "altcoin-probe", chain: "ethereum" }, meter);
  await (await probe(`https://rpc.ankr.com/eth/${KEY}`, { method: "POST", body: rpcBody("eth_call") })).json();
  clock.now = DAY2;
  await call(ankr);

  assert.equal(existsSync(meter.path), false, "nothing is written per request");
  assert.equal(meter.flush(), true);
  const stored = rows(meter.path);
  assert.deepEqual(stored, [
    { day: "2026-12-15", provider: "ankr", chain: "bsc", consumer: "watch-coin", calls: 2, est_units: 400, failures: 0, limited: 0 },
    { day: "2026-12-15", provider: "ankr", chain: "ethereum", consumer: "altcoin-probe", calls: 1, est_units: 200, failures: 0, limited: 0 },
    { day: "2026-12-15", provider: "blockpi", chain: "bsc", consumer: "watch-coin", calls: 1, est_units: 1, failures: 1, limited: 1 },
    { day: "2026-12-15", provider: "drpc", chain: "bsc", consumer: "watch-coin", calls: 1, est_units: 1, failures: 1, limited: 0 },
    { day: "2026-12-15", provider: "publicnode", chain: "bsc", consumer: "watch-coin", calls: 1, est_units: 1, failures: 1, limited: 0 },
    { day: "2026-12-16", provider: "ankr", chain: "bsc", consumer: "watch-coin", calls: 1, est_units: 200, failures: 0, limited: 0 },
  ]);
  // No URL, host, path, query or key anywhere in the file (WAL included).
  const dir = join(root, "market-alerts");
  for (const name of readdirSync(dir)) {
    const raw = readFileSync(join(dir, name)).toString("latin1");
    for (const secret of [KEY, "rpc.ankr.com", "blockpi.network", "dkey", "https://", "/v1/rpc"]) assert.equal(raw.includes(secret), false, `${name} holds ${secret}`);
  }
});

test("batched writes add up across flushes and keep retention cheap", () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const meter = meterAt(root, clock);
  const tag = { consumer: "watch-coin", chain: "bsc" };
  for (let i = 0; i < 1000; i++) meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  assert.equal(meter.pendingBuckets().length, 1, "1000 calls are one pending row");
  assert.equal(meter.flush(), true);
  assert.equal(meter.writes, 1);
  assert.equal(meter.flush(), true, "nothing pending is a no-op");
  assert.equal(meter.writes, 1);
  for (let i = 0; i < 5; i++) meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  meter.flush();
  assert.equal(rows(meter.path)[0].calls, 1005);

  // A row past the 400-day window goes on the next day's first write.
  const db = new DatabaseSync(meter.path);
  db.prepare("INSERT INTO rpc_local_usage VALUES ('2025-01-01','ankr','bsc','watch-coin',1,200,0,0)").run();
  db.close();
  clock.now = DAY2;
  meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  meter.flush();
  assert.deepEqual(rows(meter.path).map(r => r.day), ["2026-12-15", "2026-12-16"]);
});

test("a failed write keeps calls and results unchanged, logs one line without secrets, and retries", async () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const lines = [];
  let broken = true;
  const meter = meterAt(root, clock, {
    log: line => lines.push(line),
    open: path => { if (broken) throw Object.assign(new Error(`disk I/O error at ${path} for https://rpc.ankr.com/bsc/${KEY}`), { code: "ERR_SQLITE_ERROR" }); return new DatabaseSync(path); },
  });
  const ankr = `https://rpc.ankr.com/bsc/${KEY}`;
  const fetchImpl = async () => json({ jsonrpc: "2.0", id: 1, result: "0x2a" });
  const reader = new ChainReader("bsc", [ankr], meterRpcFetch(fetchImpl, { consumer: "altcoin-probe", chain: "bsc" }, meter));
  assert.equal(await reader.latest(), 42);
  assert.equal(meter.flush(), false);
  assert.equal(meter.flush(), false);
  assert.equal(await reader.latest(), 42, "calls keep working while the meter cannot write");
  assert.equal(lines.length, 1, "rate-limited to one line");
  assert.deepEqual(JSON.parse(lines[0]), { event: "rpc.local_meter.write_failed", reason: "ERR_SQLITE_ERROR" });
  assert.equal(lines[0].includes(KEY) || lines[0].includes("ankr"), false);
  broken = false;
  assert.equal(meter.flush(), true);
  assert.equal(rows(meter.path)[0].calls, 2, "counts held through the failures are written once");
  assert.equal(meter.flush(), true);
  assert.equal(rows(meter.path)[0].calls, 2);
});

test("a busy database fails the write fast and loses nothing", () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const meter = meterAt(root, clock);
  const tag = { consumer: "watch-coin", chain: "bsc" };
  meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  meter.flush();
  const other = new DatabaseSync(meter.path);
  other.exec("BEGIN IMMEDIATE");
  meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  const started = performance.now();
  assert.equal(meter.flush(), false);
  assert.ok(performance.now() - started < 1000, "the worker's event loop is not held up");
  other.exec("ROLLBACK");
  other.close();
  assert.equal(meter.flush(), true);
  assert.equal(rows(meter.path)[0].calls, 2);
});

test("an off meter is a pure pass-through: same response object, no counting", async () => {
  const meter = new RpcLocalMeter({ log: () => {} });
  const response = json({ jsonrpc: "2.0", id: 1, result: "0x1" });
  const fetchImpl = async () => response;
  const wrapped = meterRpcFetch(fetchImpl, { consumer: "watch-coin", chain: "bsc" }, meter);
  assert.equal(await wrapped("https://bsc-rpc.publicnode.com", { body: rpcBody("eth_call") }), response);
  assert.equal(Object.hasOwn(response, "json"), false);
  assert.equal(meter.pendingBuckets().length, 0);
  assert.equal(rpcLocalMeter.enabled, false, "the worker-wide meter stays off until the worker starts it");
});

test("odd responses and throwing bodies are counted without changing what the caller sees", async () => {
  const meter = meterAt(tempRoot(), { now: DAY1 });
  const tag = { consumer: "watch-coin", chain: "bsc" };
  const frozen = Object.freeze({ ok: true, status: 200, json: async () => ({ result: "0x1" }) });
  assert.equal(await meterRpcFetch(async () => frozen, tag, meter)("https://x.example", {}), frozen);
  const broken = new Response("not json", { status: 200 });
  await assert.rejects((await meterRpcFetch(async () => broken, tag, meter)("https://x.example", {})).json(), SyntaxError);
  const [bucket] = meter.pendingBuckets();
  assert.equal(bucket.calls, 2);
  assert.equal(bucket.failures, 1);
});

test("watch-coin and altcoin-probe hooks feed the worker-wide meter when it is started", async () => {
  const root = tempRoot();
  assert.equal(startRpcLocalMeter({ SIGNAL_HUB_RUNTIME_DIR: root, RPC_LOCAL_METER: "off" }), false);
  assert.equal(rpcLocalMeter.enabled, false);
  assert.equal(startRpcLocalMeter({ SIGNAL_HUB_RUNTIME_DIR: root }), true);
  try {
    assert.equal(rpcLocalMeter.path, rpcLocalUsageDbPath({ SIGNAL_HUB_RUNTIME_DIR: root }));
    const fetchImpl = async () => json({ jsonrpc: "2.0", id: 1, result: "0x5" });
    const reader = new ChainReader("base", ["https://base-rpc.publicnode.com"], fetchImpl);
    assert.equal(await reader.latest(), 5);
    const { runWatchCoinCycle } = await import("./watch-coin-worker.ts");
    const { openWatchCoinStore } = await import("./watch-coin-store.ts");
    const store = openWatchCoinStore(":memory:");
    // Everything but RPC fails fast; the cycle still asks the BSC node for the head block.
    const watchFetch = async (url, init) => init?.method === "POST" ? json({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "Too Many Requests" } }) : new Response("no", { status: 503 });
    await runWatchCoinCycle({ env: { WATCH_COIN_PUSH: "0" }, store, fetchImpl: watchFetch, nowMs: Date.now() });
    store.close();
  } finally {
    rpcLocalMeter.stop();
  }
  const usage = readLocalRpcUsage(root, Date.now(), {});
  assert.ok(usage);
  const base = usage.rows.find(r => r.chain === "base");
  assert.deepEqual({ provider: base.provider, calls: base.today.calls }, { provider: "publicnode", calls: 1 });
  const bsc = usage.rows.find(r => r.chain === "bsc");
  assert.equal(bsc.provider, "publicnode");
  assert.ok(bsc.today.calls >= 1);
  assert.equal(bsc.today.limited, bsc.today.calls, "each 429 attempt is limited");
});

test("read-only summary: today and this month per provider and chain, null when missing or locked", () => {
  const root = tempRoot();
  assert.equal(readLocalRpcUsage(root, DAY2), null, "no database yet");
  const clock = { now: Date.parse("2026-11-30T12:00:00Z") };
  const meter = meterAt(root, clock);
  const bsc = { consumer: "watch-coin", chain: "bsc" };
  const ankr = `https://rpc.ankr.com/bsc/${KEY}`;
  meter.begin(ankr, rpcBody("eth_call"), bsc); // last month
  clock.now = DAY1;
  meter.begin(ankr, rpcBody("eth_call"), bsc);
  meter.begin(ankr, rpcBody("eth_call"), { consumer: "altcoin-probe", chain: "bsc" });
  clock.now = DAY2;
  const a = meter.begin(ankr, rpcBody("eth_getLogs"), bsc);
  meter.fail(a, true);
  meter.begin("https://ethereum-rpc.publicnode.com", rpcBody("eth_call"), { consumer: "watch-coin", chain: "ethereum" });
  meter.flush();

  const usage = readLocalRpcUsage(root, DAY2, { ANKR_MONTHLY_CAP: "" });
  assert.equal(usage.day, "2026-12-16");
  assert.equal(usage.month, "2026-12");
  assert.equal(usage.since, "2026-11-30");
  assert.equal(usage.flushedMs, DAY2);
  assert.deepEqual(usage.caps, { ankrMonthly: null }, "no cap unless configured");
  assert.deepEqual(usage.rows, [
    { provider: "ankr", chain: "bsc", unit: "credits",
      today: { calls: 1, estUnits: 200, failures: 1, limited: 1 }, month: { calls: 3, estUnits: 600, failures: 1, limited: 1 } },
    { provider: "publicnode", chain: "ethereum", unit: "calls",
      today: { calls: 1, estUnits: 1, failures: 0, limited: 0 }, month: { calls: 1, estUnits: 1, failures: 0, limited: 0 } },
  ]);
  assert.equal(readLocalRpcUsage(root, DAY2, { ANKR_MONTHLY_CAP: "30000000" }).caps.ankrMonthly, 30_000_000);
  assert.equal(readLocalRpcUsage(root, DAY2, { ANKR_MONTHLY_CAP: "lots" }).caps.ankrMonthly, null);

  // The reader never writes: no journal or schema change from a read.
  const before = readdirSync(join(root, "market-alerts")).sort();
  readLocalRpcUsage(root, DAY2);
  assert.deepEqual(readdirSync(join(root, "market-alerts")).sort(), before);

  // An exclusive lock (no WAL readers allowed) gives null within the short busy timeout.
  const locker = new DatabaseSync(meter.path);
  locker.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE rpc_local_usage SET calls = calls WHERE 0;");
  const started = performance.now();
  assert.equal(readLocalRpcUsage(root, DAY2), null);
  assert.ok(performance.now() - started < 1000);
  locker.exec("ROLLBACK");
  locker.close();
  assert.ok(readLocalRpcUsage(root, DAY2));

  // A file that is not this database is null too.
  const other = tempRoot();
  mkdirSync(join(other, "market-alerts"));
  new DatabaseSync(join(other, "market-alerts", "rpc-local-usage.sqlite")).close();
  assert.equal(readLocalRpcUsage(other, DAY2), null);
});
