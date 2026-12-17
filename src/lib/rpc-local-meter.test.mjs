import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  ANKR_CREDITS_PER_CALL, ChildWriter, classifyRpcProvider, estimateRpcUnits, isRateLimitError, meterRpcFetch, readLocalRpcUsage,
  rpcBodyOutcome, RpcLocalMeter, rpcLocalMeter, rpcLocalUsageDbPath, rpcMethods, startRpcLocalMeter, stopRpcLocalMeter,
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

const SINGLE_PROBE = { batch: false, requireResult: true };
const SINGLE_WATCH = { batch: false, requireResult: false };
const BATCH = { batch: true, requireResult: true };

test("rate limits: HTTP/JSON-RPC 429 or whole-word rate-limit text, never a revert or a range cap", () => {
  assert.equal(isRateLimitError({ code: 429, message: "x" }), true);
  assert.equal(isRateLimitError({ code: -32005, message: "Too Many Requests" }), true);
  assert.equal(isRateLimitError({ code: -32000, message: "rate limit exceeded" }), true);
  assert.equal(isRateLimitError({ code: -32000, message: "Rate-limited, retry later" }), true);
  // Review R1 #2: a contract revert whose reason says "rate limit", and a log-range cap containing "separate limit".
  assert.equal(isRateLimitError({ code: 3, message: "execution reverted: rate limit exceeded" }), false);
  assert.equal(isRateLimitError({ code: -32000, message: "execution reverted: rate limit exceeded" }), false);
  assert.equal(isRateLimitError({ code: -32005, message: "query exceeds separate limit for log ranges" }), false);
  assert.equal(isRateLimitError({ code: -32005, message: "query returned more than 10000 results" }), false);
  assert.equal(isRateLimitError({ code: -32000, message: "accelerate limited" }), false);
  assert.equal(isRateLimitError(null), false);
  assert.equal(rpcBodyOutcome({ id: 1, error: { code: 3, message: "execution reverted: rate limit exceeded" } }, SINGLE_PROBE), "failure");
  assert.equal(rpcBodyOutcome({ id: 1, error: { code: -32005, message: "query exceeds separate limit for log ranges" } }, SINGLE_WATCH), "failure");
});

test("outcomes follow the request shape and the calling client's own parse", () => {
  // ChainReader.rpc: needs an object with a result key and no error.
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1, result: "0x1" }, SINGLE_PROBE), "ok");
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1, result: null }, SINGLE_PROBE), "ok");
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1 }, SINGLE_PROBE), "failure");
  assert.equal(rpcBodyOutcome([{ id: 1, result: "0x1" }], SINGLE_PROBE), "failure", "batch-shaped answer to a single call");
  assert.equal(rpcBodyOutcome("0x1", SINGLE_PROBE), "failure");
  assert.equal(rpcBodyOutcome(null, SINGLE_PROBE), "failure");
  assert.equal(rpcBodyOutcome({ error: { code: 429, message: "x" } }, SINGLE_PROBE), "limited");
  // watch-coin rpcClient: only a truthy error (or a null body) fails; it returns result as is otherwise.
  assert.equal(rpcBodyOutcome({ jsonrpc: "2.0", id: 1 }, SINGLE_WATCH), "ok");
  assert.equal(rpcBodyOutcome([{ id: 1, result: "0x1" }], SINGLE_WATCH), "ok");
  assert.equal(rpcBodyOutcome(null, SINGLE_WATCH), "failure");
  assert.equal(rpcBodyOutcome({ error: { code: -32000, message: "header not found" } }, SINGLE_WATCH), "failure");
  // ChainReader batch: any array passes (items are re-read singly); anything else fails.
  assert.equal(rpcBodyOutcome([{ id: 1, result: null }, { id: 2, error: { code: -32000, message: "x" } }], BATCH), "ok");
  assert.equal(rpcBodyOutcome([], BATCH), "ok");
  // Review R2 #2: a null item makes loadHeaders throw (r.id) and move on; a rate-limited item is limited.
  assert.equal(rpcBodyOutcome([null], BATCH), "failure");
  assert.equal(rpcBodyOutcome([{ id: 1, result: {} }, undefined], BATCH), "failure");
  assert.equal(rpcBodyOutcome([{ id: 1, result: null }, { id: 2, error: { code: 429, message: "x" } }], BATCH), "limited");
  assert.equal(rpcBodyOutcome([null, { id: 2, error: { code: -32005, message: "too many requests" } }], BATCH), "limited");
  assert.equal(rpcBodyOutcome([{ id: 2, error: { code: 3, message: "execution reverted: rate limit" } }], BATCH), "ok");
  assert.equal(rpcBodyOutcome({ id: 1, result: "0x1" }, BATCH), "failure");
  assert.equal(rpcBodyOutcome({ error: { code: 429, message: "slow down" } }, BATCH), "limited");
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
  assert.equal(await meter.flush(), true);
  await meter.drain(2000);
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

test("batched writes add up across flushes and keep retention cheap", async () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const meter = meterAt(root, clock);
  const tag = { consumer: "watch-coin", chain: "bsc" };
  for (let i = 0; i < 1000; i++) meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  assert.equal(meter.pendingBuckets().length, 1, "1000 calls are one pending row");
  assert.equal(await meter.flush(), true);
  assert.equal(meter.writes, 1);
  assert.equal(await meter.flush(), true, "nothing pending is a no-op");
  assert.equal(meter.writes, 1);
  for (let i = 0; i < 5; i++) meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  await meter.flush();
  assert.equal(rows(meter.path)[0].calls, 1005);

  // A row past the 400-day window goes on the next day's first write.
  const db = new DatabaseSync(meter.path);
  db.prepare("INSERT INTO rpc_local_usage VALUES ('2025-01-01','ankr','bsc','watch-coin',1,200,0,0)").run();
  db.close();
  clock.now = DAY2;
  meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
  await meter.flush();
  assert.deepEqual(rows(meter.path).map(r => r.day), ["2026-12-15", "2026-12-16"]);
  await meter.drain(2000);
});

test("a failed write keeps calls and results unchanged, logs one line without secrets, and retries", async () => {
  const root = tempRoot();
  const clock = { now: DAY1 };
  const lines = [];
  let broken = true;
  const written = [];
  const writer = {
    async write(buckets) {
      if (broken) return { status: "not_written", reason: "SQLITE_IOERR" };
      written.push(...buckets);
      return { status: "written" };
    },
    abandon() {},
  };
  const meter = meterAt(root, clock, { log: line => lines.push(line), writer });
  const ankr = `https://rpc.ankr.com/bsc/${KEY}`;
  const fetchImpl = async () => json({ jsonrpc: "2.0", id: 1, result: "0x2a" });
  const reader = new ChainReader("bsc", [ankr], meterRpcFetch(fetchImpl, { consumer: "altcoin-probe", chain: "bsc" }, meter));
  assert.equal(await reader.latest(), 42);
  assert.equal(await meter.flush(), false);
  assert.equal(await meter.flush(), false);
  assert.equal(await reader.latest(), 42, "calls keep working while the meter cannot write");
  assert.equal(lines.length, 1, "rate-limited to one line");
  assert.deepEqual(JSON.parse(lines[0]), { event: "rpc.local_meter.write_failed", reason: "SQLITE_IOERR" });
  broken = false;
  assert.equal(await meter.flush(), true);
  assert.equal(written.length, 1);
  assert.equal(written[0].calls, 2, "counts held through the failures are written once");
  assert.equal(await meter.flush(), true);
  assert.equal(written.length, 1);
});

test("the real writer process reports a disk failure as one secret-free line", async () => {
  const root = tempRoot();
  mkdirSync(join(root, "market-alerts"));
  chmodSync(join(root, "market-alerts"), 0o500);
  const lines = [];
  const meter = meterAt(root, { now: DAY1 }, { log: line => lines.push(line) });
  meter.begin(`https://rpc.ankr.com/bsc/${KEY}`, rpcBody("eth_call"), { consumer: "watch-coin", chain: "bsc" });
  assert.equal(await meter.flush(), false);
  assert.equal(meter.pendingBuckets()[0].calls, 1, "kept for the next try");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).event, "rpc.local_meter.write_failed");
  for (const secret of [KEY, "ankr", "https://", root]) assert.equal(lines[0].includes(secret), false);
  chmodSync(join(root, "market-alerts"), 0o700);
  assert.equal(await meter.flush(), true);
  assert.equal(rows(meter.path)[0].calls, 1);
  await meter.drain(2000);
});

test("a locked database never stalls the event loop; the write lands once the lock goes", async () => {
  const root = tempRoot();
  const meter = meterAt(root, { now: DAY1 });
  const tag = { consumer: "watch-coin", chain: "bsc" };
  try {
    meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
    assert.equal(await meter.flush(), true);
    const other = new DatabaseSync(meter.path);
    let pending;
    try {
      other.exec("BEGIN IMMEDIATE");
      meter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), tag);
      // Check progress through the lock wait. A single late tick can just be scheduler jitter.
      let settled = false;
      let ticks = 0;
      let maxLate = 0;
      const started = performance.now();
      pending = meter.flush().finally(() => { settled = true; });
      while (performance.now() - started < 400) {
        const due = performance.now() + 5;
        await new Promise(resolve => setTimeout(resolve, 5));
        ticks++;
        maxLate = Math.max(maxLate, performance.now() - due);
      }
      console.log(`# timer lateness while locked: max ${maxLate.toFixed(2)} ms over ${ticks} ticks`);
      assert.ok(ticks >= 20, `only ${ticks} timer ticks while the database was locked`);
      assert.equal(settled, false, "the write must still be pending while the database is locked");
    } finally {
      other.close(); // Closing rolls back the open transaction and releases the lock.
    }
    assert.equal(await pending, true, "the writer process waited for the lock, then wrote");
    assert.equal(rows(meter.path)[0].calls, 2);
  } finally {
    await meter.drain(2000);
    rmSync(root, { recursive: true, force: true });
  }
});

test("drain writes the rest within its limit and drops it after; process.exit does no I/O", async () => {
  const hang = { closed: false, write: () => new Promise(() => {}), abandon() { this.closed = true; } };
  const stuck = meterAt(tempRoot(), { now: DAY1 }, { writer: hang });
  stuck.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), { consumer: "watch-coin", chain: "bsc" });
  const started = performance.now();
  assert.equal(await stuck.drain(100), false);
  assert.ok(performance.now() - started < 1000);
  assert.equal(hang.closed, true);
  assert.equal(stuck.pendingBuckets().length, 0, "dropped after the limit");
  assert.equal(stuck.enabled, false);

  // Child processes: a graceful stop writes; process.exit(3) keeps its code, returns fast and writes nothing.
  const dir = tempRoot();
  const script = join(dir, "child.mjs");
  writeFileSync(script, `import { rpcLocalMeter, startRpcLocalMeter, stopRpcLocalMeter } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "rpc-local-meter.ts")).href)};
startRpcLocalMeter({ SIGNAL_HUB_RUNTIME_DIR: process.argv[2] });
rpcLocalMeter.begin("https://rpc.ankr.com/bsc/x", '{"method":"eth_call"}', { consumer: "watch-coin", chain: "bsc" });
if (process.argv[3] === "exit") process.exit(3);
await rpcLocalMeter.flush();
rpcLocalMeter.begin("https://rpc.ankr.com/bsc/x", '{"method":"eth_call"}', { consumer: "watch-coin", chain: "bsc" });
console.log(await stopRpcLocalMeter());
`);
  const run = (root, mode) => spawnSync(process.execPath, [...process.execArgv, "--no-warnings", script, root, mode], { encoding: "utf8", timeout: 20_000 });
  const graceful = tempRoot();
  const ok = run(graceful, "stop");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "true");
  assert.equal(rows(rpcLocalUsageDbPath({ SIGNAL_HUB_RUNTIME_DIR: graceful }))[0].calls, 2);
  const abrupt = tempRoot();
  const exited = run(abrupt, "exit");
  assert.equal(exited.status, 3, exited.stderr);
  assert.equal(existsSync(join(abrupt, "market-alerts")), false, "no exit-time write");
});

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (check, ms) => { const end = performance.now() + ms; while (!check() && performance.now() < end) await new Promise(r => setTimeout(r, 10)); return check(); };

test("a stuck write never holds the stop past its one deadline (review R2 #1)", async () => {
  const root = tempRoot();
  const path = rpcLocalUsageDbPath({ SIGNAL_HUB_RUNTIME_DIR: root });
  const writer = new ChildWriter(path, { fault: "stall" });
  rpcLocalMeter.start(path, { writer });
  rpcLocalMeter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), { consumer: "watch-coin", chain: "bsc" });
  const inflight = rpcLocalMeter.flush();
  assert.ok(await waitFor(() => writer.pid !== null, 2000));
  const pid = writer.pid;
  await new Promise(r => setTimeout(r, 300)); // the child is now inside its transaction, blocked
  rpcLocalMeter.begin("https://bsc-rpc.publicnode.com", rpcBody("eth_call"), { consumer: "watch-coin", chain: "bsc" });
  const started = performance.now();
  assert.equal(await stopRpcLocalMeter(500), false);
  const took = performance.now() - started;
  console.log(`# stopRpcLocalMeter(500) with a stuck write returned in ${took.toFixed(0)} ms`);
  assert.ok(took < 650, `took ${took.toFixed(0)} ms`);
  assert.ok(await waitFor(() => !alive(pid), 2000), "the stuck writer was killed");
  assert.equal(await inflight, false);
  const settledIn = performance.now() - started - took;
  console.log(`# the killed write settled ${settledIn.toFixed(0)} ms after the stop returned`);
  assert.ok(settledIn < 1000, "settled on disconnect/exit, not on the 30 s write timer");
  assert.equal(rpcLocalMeter.droppedCalls, 2, "the killed write's count and the cleared pending count are both dropped");
  assert.deepEqual(rpcLocalMeter.pendingBuckets(), []);
  assert.equal(rows(path).length, 0, "the killed transaction left nothing behind");

  // Whole process: the default 2 s stop with a stuck write ends the process within the deadline plus a margin.
  const script = join(tempRoot(), "stall.mjs");
  writeFileSync(script, `import { ChildWriter, rpcLocalMeter, stopRpcLocalMeter } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "rpc-local-meter.ts")).href)};
const path = process.argv[2] + "/x.sqlite";
const writer = new ChildWriter(path, { fault: "stall" });
rpcLocalMeter.start(path, { writer });
rpcLocalMeter.begin("https://rpc.ankr.com/bsc/x", '{"method":"eth_call"}', { consumer: "watch-coin", chain: "bsc" });
void rpcLocalMeter.flush();
await new Promise(r => setTimeout(r, 300));
const t0 = performance.now();
const ok = await stopRpcLocalMeter();
console.log(JSON.stringify({ ok, ms: Math.round(performance.now() - t0), pid: writer.pid }));
`);
  const t0 = performance.now();
  const child = spawnSync(process.execPath, [...process.execArgv, "--no-warnings", script, tempRoot()], { encoding: "utf8", timeout: 20_000 });
  const wall = performance.now() - t0;
  assert.equal(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout.trim());
  console.log(`# default stop with a stuck write: stop ${out.ms} ms, whole process ${wall.toFixed(0)} ms`);
  assert.equal(out.ok, false);
  assert.ok(out.ms >= 1900 && out.ms < 2150, `stop took ${out.ms} ms`);
  assert.ok(wall < 4000, `process lived ${wall.toFixed(0)} ms`);
});

test("a writer that dies after COMMIT and before answering is never replayed (review R2 #3)", async () => {
  const root = tempRoot();
  const path = join(root, "market-alerts", "rpc-local-usage.sqlite");
  const lines = [];
  const meter = meterAt(root, { now: DAY1 }, { log: line => lines.push(line), writer: new ChildWriter(path, { fault: "crash-after-commit" }) });
  const ankr = `https://rpc.ankr.com/bsc/${KEY}`;
  const reader = new ChainReader("bsc", [ankr], meterRpcFetch(async () => json({ jsonrpc: "2.0", id: 1, result: "0x2a" }), { consumer: "altcoin-probe", chain: "bsc" }, meter));
  assert.equal(await reader.latest(), 42);
  assert.equal(await meter.flush(), false, "no answer: outcome unknown");
  assert.equal(rows(path)[0].calls, 1, "the commit did land");
  assert.deepEqual(meter.pendingBuckets(), [], "so the counts are not put back");
  assert.equal(meter.droppedCalls, 1);
  assert.equal(JSON.parse(lines[0]).reason, "writer_exit");
  assert.equal(await meter.flush(), true);
  assert.equal(rows(path)[0].calls, 1, "one RPC stays one row count (was 2 in the review)");
  await meter.drain(2000);

  // The same crash while drain waits on it: flush and drain both report false, nothing is written twice.
  const root2 = tempRoot();
  const path2 = join(root2, "market-alerts", "rpc-local-usage.sqlite");
  const meter2 = meterAt(root2, { now: DAY1 }, { writer: new ChildWriter(path2, { fault: "crash-after-commit" }) });
  meter2.begin(ankr, rpcBody("eth_call"), { consumer: "altcoin-probe", chain: "bsc" });
  const inflight = meter2.flush();
  assert.equal(await meter2.drain(2000), false, "an unknown in-flight write is not reported as success");
  assert.equal(await inflight, false);
  assert.equal(rows(path2)[0].calls, 1);
  assert.equal(meter2.droppedCalls, 1);
});

class FakeChild extends EventEmitter {
  constructor(script) { super(); this.connected = false; this.pid = undefined; this.script = script; this.sends = 0; }
  kill() { return false; }
  unref() {}
  disconnect() {}
  send(message, callback) {
    this.sends += 1;
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
    process.nextTick(() => (callback ? callback(epipe) : this.emit("error", epipe)));
    return false;
  }
}

test("a failed spawn and a later EPIPE never crash the worker; the batch waits for the next minute", async () => {
  const eagain = Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN", errno: -11, syscall: "spawn" });
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
  const children = [];
  // 1) The spawn fails asynchronously, then a stray EPIPE follows on the same child (the reviewer's sequence).
  const failing = () => {
    const child = new FakeChild();
    children.push(child);
    process.nextTick(() => child.emit("error", eagain));
    setTimeout(() => child.emit("error", epipe), 20);
    return child;
  };
  const meter = meterAt(tempRoot(), { now: DAY1 }, { writer: new ChildWriter("/unused.sqlite", { spawn: failing }) });
  const rpc = meterRpcFetch(async () => json({ jsonrpc: "2.0", id: 1, result: "0x2a" }), { consumer: "watch-coin", chain: "bsc" }, meter);
  const call = async () => (await (await rpc("https://rpc.ankr.com/bsc", { method: "POST", body: rpcBody("eth_call") })).json()).result;
  assert.equal(await call(), "0x2a");
  assert.equal(await meter.flush(), false);
  await new Promise(r => setTimeout(r, 50)); // the stray EPIPE has fired by now
  assert.equal(children[0].sends, 0, "nothing is sent to a child that never started");
  assert.equal(await call(), "0x2a", "RPC keeps working");
  assert.deepEqual(meter.pendingBuckets().map(b => b.calls), [2], "the failed batch went back to memory");
  assert.equal(meter.droppedCalls, 0);

  // 2) The child starts but the send fails with EPIPE: also not written, also kept.
  const sendFails = () => { const child = new FakeChild(); children.push(child); process.nextTick(() => child.emit("spawn")); return child; };
  const meter2 = meterAt(tempRoot(), { now: DAY1 }, { writer: new ChildWriter("/unused.sqlite", { spawn: sendFails }) });
  meter2.begin("https://rpc.ankr.com/bsc", rpcBody("eth_call"), { consumer: "watch-coin", chain: "bsc" });
  assert.equal(await meter2.flush(), false);
  children.at(-1).emit("error", epipe); // a late error still has a listener
  assert.deepEqual(meter2.pendingBuckets().map(b => b.calls), [1]);
});

test("with no processes left to spawn (RLIMIT_NPROC=0) a flush fails quietly and the worker lives on", { skip: process.platform !== "linux" || process.getuid?.() === 0 || spawnSync("prlimit", ["--version"]).status !== 0 }, () => {
  const script = join(tempRoot(), "nproc.mjs");
  writeFileSync(script, `import { spawnSync } from "node:child_process";
import { RpcLocalMeter, meterRpcFetch } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "rpc-local-meter.ts")).href)};
const lines = [];
const m = new RpcLocalMeter({ log: l => lines.push(l) }); m.path = process.argv[2] + "/x.sqlite"; m.enabled = true;
const rpc = meterRpcFetch(async () => new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}'), { consumer: "watch-coin", chain: "bsc" }, m);
const call = async () => (await (await rpc("https://rpc.ankr.com/bsc", { body: '{"method":"eth_call"}' })).json()).result;
const first = await call();
const limited = spawnSync("prlimit", ["--pid", String(process.pid), "--nproc=0:"]).status;
const flushed = await m.flush();
await new Promise(r => setTimeout(r, 300));
const second = await call();
console.log(JSON.stringify({ first, limited, flushed, second, pending: m.pendingBuckets().map(b => b.calls), lines }));
`);
  const run = spawnSync(process.execPath, [...process.execArgv, "--no-warnings", script, tempRoot()], { encoding: "utf8", timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim());
  assert.equal(out.limited, 0, "prlimit applied");
  assert.deepEqual(out, { first: "0x1", limited: 0, flushed: false, second: "0x1", pending: [2], lines: [out.lines[0]] });
  assert.equal(JSON.parse(out.lines[0]).event, "rpc.local_meter.write_failed");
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

test("a batch-shaped answer to a single call fails that node once and falls back (review R1 #3)", async () => {
  const meter = meterAt(tempRoot(), { now: DAY1 });
  const urls = [`https://rpc.ankr.com/bsc/${KEY}`, "https://bsc-rpc.publicnode.com"];
  const fetchImpl = async url => url.includes("ankr") ? json([{ jsonrpc: "2.0", id: 1, result: "0x1" }]) : json({ jsonrpc: "2.0", id: 1, result: "0x7" });
  const reader = new ChainReader("bsc", urls, meterRpcFetch(fetchImpl, { consumer: "altcoin-probe", chain: "bsc" }, meter));
  assert.equal(await reader.latest(), 7, "ChainReader moved on to the second node");
  const byProvider = Object.fromEntries(meter.pendingBuckets().map(b => [b.provider, b]));
  assert.deepEqual([byProvider.ankr.calls, byProvider.ankr.failures, byProvider.ankr.limited], [1, 1, 0]);
  assert.deepEqual([byProvider.publicnode.calls, byProvider.publicnode.failures], [1, 0]);

  // A batch request that gets an array back is fine even with failed items; a single object back is a failure.
  const batchFetch = meterRpcFetch(async () => json([{ id: 5, result: null }]), { consumer: "altcoin-probe", chain: "base" }, meter);
  const batchBody = JSON.stringify([{ jsonrpc: "2.0", id: 5, method: "eth_getBlockByNumber", params: ["0x5", false] }]);
  await (await batchFetch("https://base-rpc.publicnode.com", { method: "POST", body: batchBody })).json();
  const objectBack = meterRpcFetch(async () => json({ jsonrpc: "2.0", id: 5, result: "0x1" }), { consumer: "altcoin-probe", chain: "base" }, meter);
  const response = await objectBack("https://base-rpc.publicnode.com", { method: "POST", body: ` ${batchBody}` });
  await response.json();
  await assert.rejects(response.json(), TypeError, "a second read is the caller's own error");
  const base = meter.pendingBuckets().find(b => b.chain === "base");
  assert.deepEqual([base.calls, base.failures], [2, 1], "one failure per attempt, never two");
});

const HASH5 = `0x${"ab".repeat(32)}`;
const header5 = { number: "0x5", timestamp: "0x6553f100", hash: HASH5 };
function headerNode(batchAnswer) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body)) return json(url.includes("ankr") ? batchAnswer : body.map(r => ({ jsonrpc: "2.0", id: r.id, result: header5 })));
    return json({ jsonrpc: "2.0", id: body.id, result: header5 });
  };
}

test("a [null] batch answer fails that node once and the headers come from the next one (review R2 #2)", async () => {
  const meter = meterAt(tempRoot(), { now: DAY1 });
  const urls = [`https://rpc.ankr.com/bsc/${KEY}`, "https://bsc-rpc.publicnode.com"];
  const reader = new ChainReader("bsc", urls, meterRpcFetch(headerNode([null]), { consumer: "altcoin-probe", chain: "bsc" }, meter));
  await reader.loadHeaders(new Map([[5, HASH5]]));
  assert.equal(await reader.blockTime(5), 0x6553f100 * 1000);
  const byProvider = Object.fromEntries(meter.pendingBuckets().map(b => [b.provider, b]));
  assert.deepEqual([byProvider.ankr.calls, byProvider.ankr.failures, byProvider.ankr.limited], [1, 1, 0]);
  assert.deepEqual([byProvider.publicnode.calls, byProvider.publicnode.failures], [1, 0]);
});

test("a 429 item inside a batch is limited, once, even though the item is re-read singly (review R2 #2)", async () => {
  const meter = meterAt(tempRoot(), { now: DAY1 });
  const urls = [`https://rpc.ankr.com/bsc/${KEY}`, "https://bsc-rpc.publicnode.com"];
  const answer = [{ jsonrpc: "2.0", id: 5, error: { code: 429, message: "Too Many Requests" } }];
  const reader = new ChainReader("bsc", urls, meterRpcFetch(headerNode(answer), { consumer: "altcoin-probe", chain: "bsc" }, meter));
  await reader.loadHeaders(new Map([[5, HASH5]]));
  assert.equal(await reader.blockTime(5), 0x6553f100 * 1000);
  const [ankr, ...others] = meter.pendingBuckets();
  assert.equal(ankr.provider, "ankr");
  assert.deepEqual([ankr.calls, ankr.failures, ankr.limited], [2, 1, 1], "batch attempt limited; the single re-read was fine");
  assert.equal(others.length, 0, "the batch array was accepted, so no fallback to the second node");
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
    assert.equal(await stopRpcLocalMeter(), true);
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

test("read-only summary: today and this month per provider and chain, null when missing or locked", async () => {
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
  assert.equal(await meter.flush(), true);
  await meter.drain(2000);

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
