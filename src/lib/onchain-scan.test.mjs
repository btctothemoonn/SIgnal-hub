// 独立链上扫描 (phase 2) acceptance. Real blocks: the O (Base) and CT (Ethereum) replays of 2026-12-11…14, served
// offline from recordings of scripts/onchain-scan-replay.mjs on public nodes. Synthetic nodes: resume without gaps or
// duplicates, long stops, 429s, the daily/monthly cap and breaker, the header cap, one regression test for each blocker
// of the phase-2 review (R1–R10) and the phase-1 review's counter-examples (B1–B6).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { openProbeStore, readProbeSnapshot } from "./altcoin-probe-worker.ts";
import { createLabelLookup, importProbeLabels } from "./altcoin-probe-labels.ts";
import { readAlchemyKey, scanBudget, scanRpc, chainIntervalMs, contractsOn, SCAN_RULES } from "./onchain-scan-config.ts";
import { batches, checkSafes, contractClusters, detectContract, recordWithdrawals, refreshSafeBalances, updateBatch } from "./onchain-scan-detect.ts";
import { applyOnchainIngest, readOnchainSnapshot, verifyPush } from "./onchain-scan-ingest.ts";
import { RpcMeter, ScanBudgetError } from "./onchain-scan-meter.ts";
import { MULTICALL3, decodeAggregate3, decodeAggregate3Request, encodeAggregate3, encodeAggregate3Result } from "./onchain-scan-multicall.ts";
import { updateProfiles } from "./onchain-scan-profile.ts";
import { scanChain, TRANSFER_TOPIC, SPAN_RECOVERY_RUNS } from "./onchain-scan-reader.ts";
import { replayRange } from "./onchain-scan-replay.ts";
import { buildPushPayload, runOnchainScanTick, safeMessage, scanAndDetect, sendPush } from "./onchain-scan-runner.ts";
import { ScanRpc } from "./onchain-scan-rpc.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { pollSubwallets, registerSubwallets } from "./onchain-scan-subwallets.ts";
import { PUSH_LIMITS } from "./onchain-scan-types.ts";

const curated = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const hot = (chain, exchange) => curated.rows.find((r) => r[0] === chain && r[2] === exchange && r[4] === "exchange_hot")?.[1];
const O_BASE = "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2";
const CT = "0x0a092e544da31150b439a1aaa1a3a2214a867f46";
const LAB = "0x7ec43cf65f1663f820427c62a5780b8f2e25593a";
const BTW = "0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa";
const quietEnv = { ALCHEMY_API_KEY: "", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent", ONCHAIN_SCAN_PUSH_SECRET_FILE: "/nonexistent", HOME: "/nonexistent" };
const H = 3600_000;
const DAY = 24 * H;

// ── offline node from a replay recording ──────────────────────────────────────────────────────────────────────────
// Every attempt of the recorded run is kept in order, failures included (429s, JSON-RPC errors, network errors); each
// request gets its recorded outcomes in the same order, so the offline run retries, backs off and meters exactly as the
// live run did. The scanner's own retry settings match the recording (5 attempts), without the waits.
const replayEnv = { ONCHAIN_SCAN_RPC_ATTEMPTS: "5", ONCHAIN_SCAN_RPC_BACKOFF_MS: "0" };
function recordedFetch(file) {
  const entries = JSON.parse(gunzipSync(readFileSync(new URL(`./onchain-scan-fixtures/${file}`, import.meta.url))).toString("utf8"));
  const key = (body) => { const p = JSON.parse(body); return JSON.stringify([p.method, p.params]); };
  const queues = new Map();
  for (const e of entries) if (e.body) { const k = key(e.body); if (!queues.has(k)) queues.set(k, []); queues.get(k).push(e); }
  const fetchImpl = async (_url, init) => {
    const queue = queues.get(key(init.body));
    if (!queue) throw new Error(`not recorded: ${init.body.slice(0, 160)}`);
    const hit = queue.length > 1 ? queue.shift() : queue[0];
    if (hit.error) throw new TypeError(`fetch failed (recorded ${hit.error})`);
    return new Response(hit.response, { status: hit.status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, entries };
}

test("O · Base 2026-12-14: one batch, Bitget origin, all 500 recipients and 2.5M O (phase-1 B1)", async () => {
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  const { fetchImpl } = recordedFetch("o-base-20261214.json.gz");
  const env = { ...quietEnv, ...replayEnv, ONCHAIN_SCAN_BASE_RPC: "https://base-rpc.publicnode.com" };
  const ids = new Set();
  const out = await replayRange({ chain: "base", fromBlock: 70_300_000, toBlock: 70_345_000, prices: { O: 0.836 }, store, labelDb, fetchImpl, env,
    onStep: () => { for (const b of batches(store, "base", O_BASE)) ids.add(b.id); } });
  const list = batches(store, "base", O_BASE);
  assert.equal(list.length, 1);
  const [b] = list;
  assert.deepEqual([...ids], [b.id], "the same event id across every snapshot");
  assert.equal(b.id, `base:${O_BASE}:0x3a20d2269259e796129d9f8c6bf4772646249b9f89cb3002998621dadce41434:0`);
  assert.equal(b.source, "0x4bd58fac158194365759192cb66033ca9ba243ea");
  assert.equal(b.originExchange, "Bitget");
  assert.ok(Math.abs(b.originAmount - 9_518_245.80177) < 1e-6);
  assert.equal(b.summary.recipients, 500);
  assert.equal(b.summary.legs, 500);
  assert.ok(Math.abs(b.summary.distributed - 2_500_000) < 1e-6);
  assert.ok(Math.abs(b.summary.remaining - 7_018_245.80177) < 1e-6);
  assert.equal(b.summary.freshRecipients, 500);
  // Chain time, not a blocks-per-second constant: 45 min 44 s from first to last leg.
  assert.equal(b.summary.lastLegMs - b.summary.firstLegMs, (45 * 60 + 44) * 1000);
  // The handoff's two snapshots (21:16:18 and 21:21:47 UTC+8) fall inside the same event: 230 → 292 → 500.
  const legsBy = (iso) => store.db.prepare("SELECT COUNT(DISTINCT to_addr) AS n FROM batch_leg WHERE batch_id=? AND at_ms<=?").get(b.id, Date.parse(iso)).n;
  assert.equal(legsBy("2026-12-14T13:16:18Z"), 230);
  assert.equal(legsBy("2026-12-14T13:21:47Z"), 292);
  const growth = b.summary.growth.map((g) => g.recipients);
  assert.deepEqual(growth, [...growth].sort((x, y) => x - y));
  assert.equal(growth.at(-1), 500);
  // Every leg keeps its real evidence: 18-decimal raw amount, exact log time.
  const leg = store.db.prepare("SELECT * FROM batch_leg WHERE batch_id=? ORDER BY block, log_index LIMIT 1").get(b.id);
  assert.equal(leg.raw, "7198678767890866273328");
  assert.ok(Math.abs(leg.amount - 7198.678767890866) < 1e-9, "18-decimal amount from the raw value");
  assert.equal(leg.at_exact, 1);
  assert.ok(leg.at_ms > Date.parse("2026-12-14T12:00:00Z"));
  // Recipients are registered for 72h balance tracking, each from its own leg (R10).
  const subs = store.subwallets(b.id);
  assert.equal(subs.length, 500);
  assert.ok(subs.every((s) => s.untilMs - s.sinceMs === SCAN_RULES.subwalletTrackMs && s.sinceMs >= b.summary.firstLegMs));
  // Real metering: every request of the run (start header included) is billed and summed over all simulated days.
  assert.ok(out.usage.cu > 0);
  assert.equal(out.usage.cu, Object.values(out.usage.byDay).reduce((s, v) => s + v, 0));
  store.close();
});

test("CT · Ethereum 2026-12-11…14: same-signer Safes from four exchanges, signers read at each event block, one stable episode", async () => {
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  const { fetchImpl, entries } = recordedFetch("ct-eth-20261212.json.gz");
  const env = { ...quietEnv, ...replayEnv, ONCHAIN_SCAN_ETH_RPC: "https://rpc.mevblocker.io" };
  const ids = new Set();
  const out = await replayRange({ chain: "ethereum", fromBlock: 26_600_000, toBlock: 26_630_000, prices: { CT: 0.144, PIEVERSE: 4.9 }, store, labelDb, fetchImpl, env,
    onStep: () => { for (const c of contractClusters(store, "ethereum", CT, store.chainNow("ethereum"))) ids.add(c.id); } });
  const clusters = contractClusters(store, "ethereum", CT, store.chainNow("ethereum"));
  assert.equal(clusters.length, 1);
  const [c] = clusters;
  assert.deepEqual([...ids], [c.id], "one episode id from the first sighting to the end (R4)");
  assert.deepEqual(c.safes.map((s) => s.address).sort(), ["0x44a3228b19b1aff59ef27d6951a6781ac6f57f94", "0x4860bb3ac79c873e25153c3646318546e67f9862", "0xd93bbfb7e4ded6e9662b8028c24b96c2b34ef942"]);
  assert.equal(c.owners.length, 3);
  for (const s of c.safes) assert.equal(s.threshold, 2);
  assert.equal(c.basis, "event");
  assert.equal(c.signerSource, "event_block", "signer sets read at each withdrawal's block");
  assert.equal(c.ownersVerified, true);
  // Fan's post: ~2,703万 CT from OKX, Gate, KuCoin and Bitget over three days. The scanner counts withdrawals ≥ $20k
  // (four test transfers of 1,000–10,000 CT, 30,990 CT in all, are below it): 26,998,309 CT.
  assert.deepEqual(c.byExchange.map((x) => x.exchange).sort(), ["Bitget", "Gate.io", "KuCoin", "OKX"]);
  assert.ok(Math.abs(c.total - 26_998_309) < 1, String(c.total));
  assert.equal(c.firstMs, Date.parse("2026-12-11T12:57:35Z"));
  assert.equal(c.lastMs, Date.parse("2026-12-14T13:23:35Z"));
  // Real metering covers every simulated day of the replay, not only the last one.
  assert.ok(Object.keys(out.usage.byDay).length >= 4, JSON.stringify(out.usage.byDay));
  assert.equal(out.usage.cu, Object.values(out.usage.byDay).reduce((s, v) => s + v, 0));
  assert.ok(out.usage.cu > out.today.cu);
  // Every recorded attempt (the node's 429s and the scanner's retries included) is replayed and metered once.
  assert.equal(out.usage.calls, entries.length);
  assert.equal(out.usage.failures, entries.filter((e) => e.error || e.status !== 200 || /"error"\s*:/.test(e.response)).length);
  assert.ok(out.usage.failures > 0, "the recording contains rate-limited attempts");
  store.close();
});

// ── synthetic node ─────────────────────────────────────────────────────────────────────────────────────────────────
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const topic = (a) => `0x${a.slice(2).padStart(64, "0")}`;
const wallet = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const E18 = BigInt(10) ** BigInt(18);
const ok = (id, result) => Response.json({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const safeOwners = (list) => `0x${word(32)}${word(list.length)}${list.map((o) => word(BigInt(o))).join("")}`;

function node(opts) {
  const state = { head: opts.head, calls: [], logs: opts.logs ?? [], fail: opts.fail ?? null, maxRange: opts.maxRange ?? 5000 };
  const T0 = opts.t0 ?? Date.parse("2026-12-14T00:00:00Z");
  const blockMs = opts.blockMs ?? 1000;
  const timeOf = (b) => Math.floor((T0 + b * blockMs) / 1000);
  const fetchImpl = async (_url, init) => {
    const p = JSON.parse(init.body);
    state.calls.push(p.method);
    const injected = state.fail?.(p, state.calls.length);
    if (injected) return injected;
    if (p.method === "eth_blockNumber") return ok(p.id, hex(state.head));
    if (p.method === "eth_getBlockByNumber") { const n = Number(p.params[0]); return ok(p.id, { number: hex(n), hash: `0x${n.toString(16).padStart(64, "0")}`, timestamp: hex(timeOf(n)) }); }
    if (p.method === "eth_getCode") return opts.code ? opts.code(p.params[0], p.params[1], p.id) : ok(p.id, opts.contracts?.has(p.params[0]) ? "0x6080" : "0x");
    if (p.method === "eth_getLogs") {
      const q = p.params[0], from = Number(q.fromBlock), to = Number(q.toBlock);
      if (to - from + 1 > state.maxRange) return rpcError(p.id, -32602, "block range too large");
      const addrs = new Set(q.address.map((a) => a.toLowerCase()));
      return ok(p.id, state.logs.filter((l) => l.block >= from && l.block <= to && addrs.has(l.contract)).map((l) => ({
        address: l.contract, topics: [TRANSFER_TOPIC, topic(l.from), topic(l.to)], data: hex(l.raw), blockNumber: hex(l.block),
        blockHash: `0x${l.block.toString(16).padStart(64, "0")}`, transactionHash: l.tx ?? `0x${(l.block * 1000 + l.logIndex).toString(16).padStart(64, "0")}`,
        transactionIndex: "0x0", logIndex: hex(l.logIndex), removed: false, ...(opts.noTimestamps ? {} : { blockTimestamp: hex(timeOf(l.block)) }),
      })));
    }
    if (p.method === "eth_call") return opts.call ? opts.call(p.params[0], p.params[1], p.id) : ok(p.id, "0x");
    return ok(p.id, null);
  };
  return { state, fetchImpl, timeOf: (b) => timeOf(b) * 1000 };
}

const transfer = (block, logIndex, from, to, tokens, contract = LAB) => ({ block, logIndex, from, to, raw: BigInt(Math.round(tokens * 1e6)) * E18 / BigInt(1e6), contract });
const meterFor = (store, env = quietEnv, now = () => Date.parse("2026-12-14T12:00:00Z")) => new RpcMeter(store, scanBudget(env), now);
const rpcFor = (store, n, env = quietEnv, now) => new ScanRpc("bsc", "https://bsc.test", n.fetchImpl, meterFor(store, env, now));

function scanOnce(store, n, env, { maxSpans, nowMs, backfillBlocks } = {}) {
  const meter = meterFor(store, env, () => nowMs ?? Date.parse("2026-12-14T12:00:00Z"));
  const reader = new ScanRpc("bsc", "https://bsc.test", n.fetchImpl, meter);
  return scanChain({ chain: "bsc", store, reader, contracts: [{ address: LAB, decimals: 18, symbol: "LAB" }, { address: BTW, decimals: 18, symbol: "BTW" }],
    nowMs: nowMs ?? Date.parse("2026-12-14T12:00:00Z"), exactMinTokens: new Map(), headersLeft: () => meter.headersLeft(), backfillBlocks: backfillBlocks ?? 100_000, maxSpans });
}

const keys = (store) => store.db.prepare("SELECT chain||':'||tx||':'||log_index AS k FROM transfer_log ORDER BY block, log_index").all().map((r) => r.k);

test("resume after a failure mid-scan: no gap, no duplicate; the cursor never moves back", async () => {
  const logs = [];
  for (let b = 1; b <= 20_000; b += 7) logs.push(transfer(b, b % 3, wallet(b), wallet(b + 1), 1 + (b % 5)));
  const full = openScanStore(":memory:");
  await scanOnce(full, node({ head: 20_030, logs }), quietEnv, { maxSpans: 100 });
  const expected = keys(full);
  assert.equal(expected.length, logs.length);

  const store = openScanStore(":memory:");
  let gets = 0;
  const flaky = node({ head: 20_030, logs, fail: (p) => (p.method === "eth_getLogs" && ++gets === 4 ? new Response("boom", { status: 502 }) : null) });
  await assert.rejects(scanOnce(store, flaky, quietEnv, { maxSpans: 100 }));
  assert.equal(store.cursor("bsc").block, 2_000 * 3 - 1, "cursor stops at the last committed span");
  await scanOnce(store, flaky, quietEnv, { maxSpans: 100 });
  assert.deepEqual(keys(store), expected);
  const before = store.cursor("bsc").block;
  store.commitSpan("bsc", full.logs("bsc", LAB, 0), { block: 10, hash: null, atMs: null, atExact: false }, Date.now());
  assert.deepEqual(keys(store), expected, "re-reading a committed range is harmless");
  assert.equal(store.cursor("bsc").block, before);
  full.close(); store.close();
});

test("a long stop is caught up over several runs without skipping blocks", async () => {
  const logs = [];
  for (let b = 1; b <= 60_000; b += 11) logs.push(transfer(b, 0, wallet(b), wallet(b + 2), 3));
  const n = node({ head: 10_030, logs });
  const store = openScanStore(":memory:");
  await scanOnce(store, n, quietEnv, { maxSpans: 40 });
  assert.equal(store.cursor("bsc").block, 10_000);
  n.state.head = 60_030; // the scanner was stopped while the chain moved 50,000 blocks
  const behind = [];
  for (let i = 0; i < 5; i++) behind.push((await scanOnce(store, n, quietEnv, { maxSpans: 5 })).behind);
  assert.deepEqual(behind, [40_000, 30_000, 20_000, 10_000, 0]);
  assert.equal(store.logCount("bsc"), logs.length);
  store.close();
});

test("R1: a 429 on the very first span keeps the start; the next run reads the same prefix", async () => {
  // head 1,030 − 30 confirmations = 1,000; 100 blocks back: the first run starts at 900 whatever happens next.
  const logs = [transfer(905, 0, wallet(1), wallet(2), 5), transfer(915, 0, wallet(3), wallet(4), 5), transfer(1_010, 0, wallet(5), wallet(6), 5)];
  let limited = true;
  const n = node({ head: 1_030, logs, fail: (p) => (limited && p.method === "eth_getLogs" ? new Response("{}", { status: 429 }) : null) });
  const store = openScanStore(":memory:");
  await assert.rejects(scanOnce(store, n, quietEnv, { backfillBlocks: 100 }), /429/);
  assert.equal(store.cursor("bsc").block, 899, "the start is stored before the first getLogs");
  limited = false;
  n.state.head = 1_050; // a start recomputed from this head would be 920 and lose 900–919
  await scanOnce(store, n, quietEnv, { backfillBlocks: 100 });
  assert.equal(store.logCount("bsc"), 3, "905 and 915 are read");
  assert.equal(store.cursor("bsc").block, 1_020);
  store.close();
});

test("node range limits halve the span and it grows back after a run of successes", async () => {
  const logs = [transfer(100, 0, wallet(1), wallet(2), 5), transfer(4_000, 1, wallet(3), wallet(4), 5)];
  const store = openScanStore(":memory:");
  const n = node({ head: 6_030, logs, maxRange: 600 });
  await scanOnce(store, n, quietEnv, { backfillBlocks: 6_000, maxSpans: 100 });
  assert.equal(store.logCount("bsc"), 2);
  const halved = Number(store.meta("span:bsc"));
  assert.ok(halved <= 600);
  n.state.maxRange = 1_000_000;
  n.state.head = 6_030 + halved * SPAN_RECOVERY_RUNS * 2;
  await scanOnce(store, n, quietEnv, { maxSpans: SPAN_RECOVERY_RUNS + 1 });
  assert.ok(Number(store.meta("span:bsc")) > halved, "a temporary limit is not kept forever");
  store.close();
});

test("tick: a 429 shows up in the pushed status, the breaker opens after repeated failures, nothing is committed", async () => {
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  const n = node({ head: 1_000, logs: [], fail: () => new Response("{}", { status: 429 }) });
  const fetchImpl = async (url, init) => (String(url).includes("coingecko") ? Response.json({}) : n.fetchImpl(url, init));
  const env = { ...quietEnv, ONCHAIN_SCAN_BSC_RPC: "https://bsc.test", ONCHAIN_SCAN_ETH_RPC: "https://eth.test", ONCHAIN_SCAN_BASE_RPC: "https://base.test", ONCHAIN_SCAN_BREAKER_FAILURES: "3" };
  let now = Date.parse("2026-12-14T00:00:00Z");
  await runOnchainScanTick({ env, fetchImpl, store, labelDb, nowMs: now, force: true, push: false });
  now += 60_000;
  const meter = new RpcMeter(store, scanBudget(env), () => now);
  const status = buildPushPayload(store, meter, env, now).status;
  assert.match(status.chains.find((c) => c.chain === "bsc").lastError, /429/);
  assert.ok(status.coverage.some((t) => /429/.test(t) && /断点/.test(t)));
  assert.ok(meter.breaker(), "breaker open after 3 consecutive failures");
  const before = n.state.calls.length;
  await runOnchainScanTick({ env, fetchImpl, store, labelDb, nowMs: now, force: true, push: false });
  assert.equal(n.state.calls.length, before, "an open breaker sends nothing");
  assert.ok(store.db.prepare("SELECT SUM(blocked) AS n FROM rpc_usage").get().n > 0);
  // Each failure is kept with its kind, so the daily report can count 429s apart from other failures.
  const failures = store.db.prepare("SELECT detail FROM usage_events WHERE kind='rpc_failure'").all().map((r) => r.detail);
  assert.equal(failures.length, store.db.prepare("SELECT SUM(failures) AS n FROM rpc_usage").get().n);
  assert.ok(failures.length >= 3 && failures.every((d) => /^rate_limit \S+ HTTP 429$/.test(d)), failures.join("|"));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE kind='breaker_open'").get().n, 1);
  for (const chain of ["bsc", "ethereum", "base"]) assert.equal(store.cursor(chain), null);
  store.close();
});

test("daily and monthly CU caps: refuse before sending, log the refusal, open until the next UTC day / month", async () => {
  const store = openScanStore(":memory:");
  let now = Date.parse("2026-12-14T23:00:00Z");
  const meter = new RpcMeter(store, { dailyCu: 200, monthlyCu: 1e9, dailyHeaderCalls: 10, failureThreshold: 5, cooldownMs: 60_000 }, () => now);
  let sent = 0;
  const rpc = new ScanRpc("bsc", "https://x", async () => { sent++; return ok(1, "0x1"); }, meter);
  await rpc.rpc("eth_getLogs", []); await rpc.rpc("eth_getLogs", []); await rpc.rpc("eth_getLogs", []); // 180 CU
  await assert.rejects(rpc.rpc("eth_getLogs", []), (e) => e instanceof ScanBudgetError && e.code === "cap");
  await assert.rejects(rpc.rpc("eth_blockNumber", []), (e) => e instanceof ScanBudgetError && e.code === "breaker");
  assert.equal(sent, 3);
  const s = meter.status();
  assert.equal(s.cu, 180);
  assert.equal(s.byChain.bsc.blocked, 2);
  assert.equal(new Date(s.breaker.until).toISOString(), "2026-12-15T00:00:00.000Z");
  assert.ok(store.db.prepare("SELECT 1 FROM usage_events WHERE kind='breaker_open'").get());
  now = Date.parse("2026-12-15T00:00:01Z");
  await rpc.rpc("eth_getLogs", []);
  assert.equal(sent, 4, "a new UTC day starts with a fresh budget");
  const m = openScanStore(":memory:");
  const monthly = new RpcMeter(m, { dailyCu: 1e9, monthlyCu: 100, dailyHeaderCalls: 10, failureThreshold: 5, cooldownMs: 60_000 }, () => now);
  const r2 = new ScanRpc("bsc", "https://x", async () => ok(1, "0x1"), monthly);
  await r2.rpc("eth_getLogs", []);
  await assert.rejects(r2.rpc("eth_getLogs", []), (e) => e instanceof ScanBudgetError && e.code === "month_cap");
  assert.equal(new Date(monthly.breaker().until).toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(monthly.status().monthCu, 60);
  store.close(); m.close();
});

test("header cap: exact times only within the cap, the rest interpolated and marked", async () => {
  const logs = [];
  for (let b = 10; b <= 1_000; b += 10) logs.push(transfer(b, 0, wallet(b), wallet(b + 1), 50));
  const n = node({ head: 1_100, logs, noTimestamps: true });
  const store = openScanStore(":memory:");
  const env = { ...quietEnv, ONCHAIN_SCAN_DAILY_HEADER_CAP: "3" };
  const meter = meterFor(store, env);
  const reader = new ScanRpc("bsc", "https://bsc.test", n.fetchImpl, meter);
  const r = await scanChain({ chain: "bsc", store, reader, contracts: [{ address: LAB, decimals: 18, symbol: "LAB" }], nowMs: Date.parse("2026-12-14T12:00:00Z"),
    exactMinTokens: new Map([[LAB, 10]]), headersLeft: () => meter.headersLeft(), onHeaderCap: () => meter.noteHeaderCap("bsc"), backfillBlocks: 10_000 });
  assert.equal(n.state.calls.filter((m) => m === "eth_getBlockByNumber").length, 3);
  assert.equal(r.exactTimes + r.interpolatedTimes, logs.length);
  const stored = store.logs("bsc", LAB, 0);
  assert.ok(stored.every((l) => l.atMs > 0), "never a zero time");
  assert.ok(stored.filter((l) => !l.atExact).length >= logs.length - 3);
  assert.ok(store.db.prepare("SELECT 1 FROM usage_events WHERE kind='header_cap'").get());
  store.close();
});

// ── event tables ──────────────────────────────────────────────────────────────────────────────────────────────────
const OKX = hot("bsc", "OKX");
const GATE = hot("bsc", "Gate.io") ?? hot("bsc", "Gate");
const T0 = Date.parse("2026-12-10T00:00:00Z");

/** rows: [atMs, block, logIndex, from, to, tokens, contract?]; the cursor moves to the last block, at the newest log time. */
function seed(store, rows) {
  const logs = rows.map(([atMs, block, logIndex, from, to, tokens, contract = LAB]) => ({
    chain: "bsc", contract, tx: `0x${(block * 1000 + logIndex).toString(16).padStart(64, "0")}`, logIndex, blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, "0")}`, transactionIndex: 0, atMs, atExact: true, decimals: 18,
    from, to, rawAmount: (BigInt(Math.round(tokens * 1e6)) * E18 / BigInt(1e6)).toString(), amount: tokens,
  }));
  const max = Math.max(...logs.map((l) => l.blockNumber), store.cursor("bsc")?.block ?? 0);
  const at = Math.max(...logs.map((l) => l.atMs), store.cursor("bsc")?.atMs ?? 0);
  store.commitSpan("bsc", logs, { block: max, hash: null, atMs: at, atExact: true }, Date.now());
}
/** Move the chain cursor (and so chain time) forward without logs. */
const advance = (store, atMs) => { const c = store.cursor("bsc"); store.commitSpan("bsc", [], { block: (c?.block ?? 0) + 1, hash: null, atMs, atExact: true }, Date.now()); };

const lookup = () => createLabelLookup(new DatabaseSync(":memory:"));
const SRC = wallet(0xabc0);
const dispersal = (start, src = SRC, base = 0x5000, firstBlock = 200, amount = 7_000) => Array.from({ length: 20 }, (_, i) => [start + i * 1000, firstBlock + i, 1, src, wallet(base + i), amount]);

test("phase-1 B2: a batch keeps its id, origin and legs past 24h and 50h; a later withdrawal does not erase it", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  for (const at of [T0 + 2 * H, T0 + 25 * H, T0 + 50 * H]) { advance(store, at); detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: at }); }
  let list = batches(store, "bsc", LAB);
  assert.equal(list.length, 1);
  assert.equal(list[0].originAmount, 1_000_000);
  assert.equal(list[0].summary.legs, 20);
  assert.equal(list[0].summary.remaining, 1_000_000 - 140_000);
  seed(store, [[T0 + 51 * H, 900, 0, OKX, SRC, 110_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 52 * H });
  list = batches(store, "bsc", LAB);
  assert.equal(list.length, 1);
  assert.equal(list[0].summary.legs, 20);
  assert.equal(list[0].summary.moreWithdrawn, 110_000);
  // Without an exchange origin the remaining amount is unknown, never invented.
  const s2 = openScanStore(":memory:");
  seed(s2, dispersal(T0, wallet(0xdef0), 0x6000, 300));
  detectContract(s2, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + H });
  const [nb] = batches(s2, "bsc", LAB);
  assert.equal(nb.originTx, null);
  assert.equal(nb.summary.remaining, null);
  assert.equal(nb.summary.legs, 20);
  store.close(); s2.close();
});

test("phase-1 B3: follow-ups count only after the recipient's own leg, once per log, and late ones within 72h", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const r0 = wallet(0x7000);
  const rows = [[T0, 100, 0, OKX, SRC, 500_000], [T0 + 10, 150, 0, r0, OKX, 1_000]]; // r0 → exchange BEFORE receiving
  for (let i = 0; i < 20; i++) rows.push([T0 + H + i * 1000, 200 + i, 1, SRC, i === 0 ? r0 : wallet(0x7000 + i), 4_400]);
  seed(store, rows);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  assert.equal(batches(store, "bsc", LAB)[0].summary.followUps.exchange_return.transfers, 0, "earlier transfer is not a return");
  seed(store, [[T0 + 25.5 * H, 5_000, 3, r0, OKX, 4_400]]);
  for (const at of [T0 + 26 * H, T0 + 27 * H]) detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: at });
  const f = batches(store, "bsc", LAB)[0].summary.followUps.exchange_return;
  assert.deepEqual([f.transfers, f.recipients, f.amount], [1, 1, 4_400]);
  store.close();
});

test("R2: detection follows the blocks read, not the machine clock (cold start, late catch-up, lagging close, prune)", () => {
  const L = lookup();
  // Cold start 12h after the dispersal: found, with its exchange origin.
  const a = openScanStore(":memory:");
  seed(a, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 12 * H });
  assert.equal(batches(a, "bsc", LAB).length, 1);
  assert.equal(batches(a, "bsc", LAB)[0].originAmount, 1_000_000);
  // Catch-up: blocks read in a later run (machine clock far ahead) are still detected.
  const b = openScanStore(":memory:");
  seed(b, [[T0 - H, 50, 0, wallet(1), wallet(2), 5]]);
  detectContract(b, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 12 * H });
  seed(b, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  detectContract(b, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 200 * H });
  assert.equal(batches(b, "bsc", LAB).length, 1, "legs found during a catch-up are not skipped");
  assert.equal(batches(b, "bsc", LAB)[0].status, "active", "machine time does not close it");
  // Lagging: the machine clock is 100h past the start, chain time only ~1h: still open; closes by chain time.
  detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 100 * H });
  assert.equal(batches(a, "bsc", LAB)[0].status, "active");
  advance(a, T0 + 73 * H);
  detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 101 * H });
  assert.equal(batches(a, "bsc", LAB)[0].status, "closed", "closes 72h after the start, in chain time");
  // Prune: logs older than 7 days of chain time go only once every detector has passed them.
  const c = openScanStore(":memory:");
  seed(c, [[T0, 100, 0, wallet(1), wallet(2), 5], [T0 + 8 * DAY, 200, 0, wallet(3), wallet(4), 5]]);
  c.prune(T0 + 30 * DAY, ["bsc"]);
  assert.equal(c.logCount("bsc"), 2, "unprocessed logs are kept");
  for (const coin of contractsOn("bsc")) {
    detectContract(c, { chain: "bsc", contract: coin.address, lookup: L, price: 0.1, nowMs: T0 + 30 * DAY });
    updateProfiles(c, "bsc", coin.address, L);
  }
  c.prune(T0 + 30 * DAY, ["bsc"]);
  assert.equal(c.logCount("bsc"), 1, "the processed 8-day-old log goes, the recent one stays");
  a.close(); b.close(); c.close();
});

test("R3: without a price nothing is decided and the logs wait; the origin is kept once the price arrives (and filled in later)", () => {
  const L = lookup();
  const store = openScanStore(":memory:");
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  const first = detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: null, nowMs: T0 + 2 * H });
  assert.equal(first.waitingForPrice, true);
  assert.equal(batches(store, "bsc", LAB).length, 0, "no batch before its origin can be checked");
  assert.ok(buildPushPayload(store, meterFor(store), quietEnv, T0 + 2 * H).status.coverage.some((t) => /LAB 暂无价格/.test(t)));
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 3 * H });
  const [b] = batches(store, "bsc", LAB);
  assert.equal(b.originExchange, "OKX");
  assert.equal(b.originAmount, 1_000_000);
  // A batch stored without origin is completed in place (same id) when a matching withdrawal appears later.
  const s2 = openScanStore(":memory:");
  const src = wallet(0xdef0);
  seed(s2, dispersal(T0 + H, src, 0x6000, 300));
  detectContract(s2, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  const [nb] = batches(s2, "bsc", LAB);
  assert.equal(nb.originTx, null);
  s2.db.prepare(`INSERT INTO withdrawal (chain, contract, tx, log_index, block, block_hash, tx_index, at_ms, at_exact, exchange, from_addr, to_addr, amount, raw, decimals)
    VALUES ('bsc', ?, ?, 0, 250, ?, 0, ?, 1, 'OKX', ?, ?, 900000, '0', 18)`).run(LAB, `0x${"ab".repeat(32)}`, `0x${"cd".repeat(32)}`, T0, OKX, src);
  const filled = updateBatch(s2, nb, L, T0 + 3 * H);
  assert.equal(filled.id, nb.id);
  assert.equal(filled.originAmount, 900_000);
  assert.equal(batches(s2, "bsc", LAB)[0].originExchange, "OKX");
  store.close(); s2.close();
});

/** A withdrawal into a Safe with known signers (bypassing RPC), for the episode tests. */
function safeWithdrawal(store, { at, block, to, owners, source = "event_block", exchange = "OKX", amount = 100_000, contract = LAB }) {
  const tx = `0x${(block * 1000).toString(16).padStart(64, "0")}`;
  store.db.prepare(`INSERT INTO withdrawal (chain, contract, tx, log_index, block, block_hash, tx_index, at_ms, at_exact, exchange, from_addr, to_addr, amount, raw, decimals)
    VALUES ('bsc', ?, ?, 0, ?, ?, 0, ?, 1, ?, ?, ?, ?, '0', 18)`).run(contract, tx, block, tx, at, exchange, OKX, to, amount);
  store.db.prepare("INSERT OR REPLACE INTO safe_signers (chain, address, block, threshold, owners, owner_key, source, observed_ms) VALUES ('bsc',?,?,2,?,?,?,0)")
    .run(to, block, JSON.stringify(owners), [...owners].sort().join(","), source);
}

test("R4: an accumulation episode keeps one id, is never shown twice, ends 72h after its last withdrawal, and the VPS page drops it", () => {
  const store = openScanStore(":memory:");
  const owners = [wallet(0xa1), wallet(0xb2), wallet(0xc3)];
  const [s1, s2] = [wallet(0x5af1), wallet(0x5af2)];
  for (let d = 0; d <= 14; d++) safeWithdrawal(store, { at: T0 + d * DAY, block: 1_000 + d, to: d % 2 ? s2 : s1, owners });
  const at = (ms) => contractClusters(store, "bsc", LAB, ms, ms);
  const [c] = at(T0 + 14 * DAY);
  assert.equal(c.entries.length, 15);
  const next = at(T0 + 14 * DAY + 1);
  assert.equal(next.length, 1, "one card, not one per look-back window");
  assert.equal(next[0].id, c.id, "the oldest withdrawal leaving a window does not change the id");
  // Signers that arrive late (e.g. after 429s) for an earlier withdrawal join the episode; same id.
  safeWithdrawal(store, { at: T0 - 10 * H, block: 990, to: s2, owners });
  const [c3] = at(T0 + 14 * DAY + 2);
  assert.equal(c3.id, c.id);
  assert.equal(c3.entries.length, 16);
  assert.equal(at(T0 + 14 * DAY + 72 * H + 1).length, 0, "gone 72h after the last withdrawal (chain time)");
  // A withdrawal bridging two episodes merges them into the older id; the newer id is never shown again.
  const other = [wallet(0xd1), wallet(0xd2)];
  const otherKey = [...other].sort().join(",");
  safeWithdrawal(store, { at: T0, block: 2_000, to: wallet(0x6af1), owners: other });
  safeWithdrawal(store, { at: T0 + 4 * DAY, block: 2_004, to: wallet(0x6af2), owners: other });
  safeWithdrawal(store, { at: T0 + 4 * DAY + H, block: 2_005, to: wallet(0x6af1), owners: other });
  const before = contractClusters(store, "bsc", LAB, T0 + 4 * DAY + 2 * H, 0).filter((x) => x.ownerKey === otherKey);
  assert.equal(before.length, 1);
  safeWithdrawal(store, { at: T0 + 2 * DAY, block: 2_002, to: wallet(0x6af2), owners: other });
  const merged = contractClusters(store, "bsc", LAB, T0 + 4 * DAY + 2 * H, 0).filter((x) => x.ownerKey === otherKey);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].entries.length, 4);
  assert.ok(merged[0].id.endsWith(`:0x${(2_000 * 1000).toString(16).padStart(64, "0")}:0`), "the oldest id survives the merge");
  assert.notEqual(merged[0].id, before[0].id);
  // An entry whose signers were only inferred from the current state forms its own episode, never mixed in.
  safeWithdrawal(store, { at: T0 + 4 * DAY + 90 * 60_000, block: 2_006, to: wallet(0x6af3), owners: other, source: "latest" });
  safeWithdrawal(store, { at: T0 + 4 * DAY + 100 * 60_000, block: 2_007, to: wallet(0x6af4), owners: other, source: "latest" });
  const split = contractClusters(store, "bsc", LAB, T0 + 4 * DAY + 2 * H, 0).filter((x) => x.ownerKey === otherKey);
  assert.deepEqual(split.map((x) => x.basis).sort(), ["current", "event"]);
  assert.equal(split.find((x) => x.basis === "event").entries.length, 4);
  // Push → VPS: the page shows exactly the current set; an empty set clears it, the archive keeps the record.
  const hk = new DatabaseSync(":memory:");
  const push = (ms) => {
    advance(store, ms);
    return applyOnchainIngest(hk, JSON.stringify(buildPushPayload(store, meterFor(store, quietEnv, () => ms), quietEnv, ms)), ms);
  };
  assert.equal(push(T0 + 14 * DAY).status, 200);
  const shown = readOnchainSnapshot(hk, T0 + 14 * DAY).events.filter((e) => e.kind === "multisig");
  assert.deepEqual(shown.map((e) => e.id), [c.id]);
  assert.equal(push(T0 + 18 * DAY).status, 200);
  const snap = readOnchainSnapshot(hk, T0 + 18 * DAY);
  assert.equal(snap.events.length, 0, "an empty current set shows nothing");
  assert.ok(snap.archived >= 1, "kept in the 90-day archive");
  store.close(); hk.close();
});

test("R5: code and signers at the event block; a later deployment is still checked; missing state → inference re-read later; 429s back off and recover", async () => {
  const L = lookup();
  const store = openScanStore(":memory:");
  const owners = [wallet(0xa1), wallet(0xb2), wallet(0xc3)];
  const late = wallet(0x5afe9); // receives at block 100, deployed as a Safe at block 150, receives again at 200
  const nohist = [wallet(0x5a1), wallet(0x5a2)]; // the node has no state for their event blocks at first
  let history = false, limited = 0;
  const tagBlock = (tag) => (tag === "latest" ? Infinity : Number(tag));
  const n = node({
    head: 1_000,
    code: (addr, tag, id) => {
      if (limited > 0) { limited--; return new Response("{}", { status: 429 }); }
      if (nohist.includes(addr) && tag !== "latest" && !history) return rpcError(id, -32000, "missing trie node");
      if (addr === late) return ok(id, tagBlock(tag) >= 150 ? "0x6080" : "0x");
      return ok(id, nohist.includes(addr) ? "0x6080" : "0x");
    },
    call: (tx, tag, id) => {
      if (nohist.includes(tx.to) && tag !== "latest" && !history) return rpcError(id, -32000, "missing trie node");
      if (![late, ...nohist].includes(tx.to) || (tx.to === late && tagBlock(tag) < 150)) return ok(id, "0x");
      return ok(id, tx.data === "0xe75235b8" ? `0x${word(2)}` : safeOwners(owners));
    },
  });
  seed(store, [[T0, 100, 0, OKX, late, 300_000], [T0 + H, 200, 0, OKX, late, 300_000], [T0 + 2 * H, 300, 0, OKX, nohist[0], 300_000], [T0 + 3 * H, 310, 0, GATE, nohist[1], 300_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 4 * H });
  const env = { ...quietEnv, ONCHAIN_SCAN_BREAKER_FAILURES: "100" };
  let now = T0 + 4 * H;
  const reader = rpcFor(store, n, env, () => now);
  await checkSafes(store, { chain: "bsc", reader, nowMs: now });
  const status = (addr, block) => store.db.prepare("SELECT status FROM safe_queue WHERE chain='bsc' AND address=? AND block=?").get(addr, block).status;
  assert.equal(status(late, 100), "not_safe", "no code at block 100");
  assert.equal(status(late, 200), "done", "deployed later: the block-200 withdrawal is still checked (no permanent EOA cache)");
  assert.equal(status(nohist[0], 300), "inferred");
  let list = contractClusters(store, "bsc", LAB, T0 + 4 * H);
  assert.equal(list.length, 1);
  assert.equal(list[0].basis, "current", "inferred signers form their own episode, never mixed into a verified one");
  assert.equal(list[0].signerSource, "latest");
  assert.equal(list[0].ownersVerified, false);
  assert.ok(buildPushPayload(store, meterFor(store), quietEnv, now).events.some((e) => /仅按当前状态推断/.test(e.headline)));
  // Later the node serves that state: the entries are re-read at their blocks and move to the verified episode.
  history = true;
  now += SCAN_RULES.historyRetryMs + 1;
  const up = await checkSafes(store, { chain: "bsc", reader, nowMs: now });
  assert.equal(up.upgraded, 2);
  assert.equal(status(nohist[0], 300), "done");
  list = contractClusters(store, "bsc", LAB, T0 + 4 * H);
  assert.equal(list.length, 1);
  assert.equal(list[0].basis, "event");
  assert.equal(list[0].safes.length, 3);
  // Rate limits: six 429s in a row never end the entry; it backs off, is shown as retrying, then succeeds.
  const s2 = openScanStore(":memory:");
  seed(s2, [[T0, 100, 0, OKX, nohist[0], 300_000]]);
  detectContract(s2, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + H });
  limited = 6;
  let t = T0 + H;
  const r2 = rpcFor(s2, n, env, () => t);
  const early = await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t });
  assert.equal(early.retrying, 1);
  assert.equal((await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t + 1 })).checked, 0, "not retried before its backoff");
  for (let i = 1; i < 6; i++) { t += SCAN_RULES.safeRetryMaxMs + 1; await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t }); }
  const q = s2.db.prepare("SELECT status, attempts FROM safe_queue").get();
  assert.deepEqual([q.status, q.attempts], ["pending", 6]);
  assert.ok(buildPushPayload(s2, meterFor(s2), quietEnv, t).status.coverage.some((x) => /多次失败，退避重试/.test(x)));
  t += SCAN_RULES.safeRetryMaxMs + 1;
  await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t });
  assert.equal(s2.db.prepare("SELECT status FROM safe_queue").get().status, "done");
  store.close(); s2.close();
});

test("phase-1 B6: signers come from the withdrawal block; partial overlap never clusters; balances are per token", async () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const [s1, s2] = [wallet(0x5afe1), wallet(0x5afe2)];
  const A = wallet(0xa1), B = wallet(0xb2), C = wallet(0xc3), D = wallet(0xd4);
  // At blocks 100/120 the Safes share only A and B; by "latest" s2's third owner became C as well.
  const owners = { [s1]: () => [A, B, C], [s2]: (tag) => (tag === "latest" ? [A, B, C] : [A, B, D]) };
  const call = (tx, tag, id) => {
    if (tx.to === MULTICALL3) {
      const calls = decodeAggregate3Request(tx.data);
      const bal = { [`${LAB}:${s1}`]: 1_000_000n, [`${LAB}:${s2}`]: 1_000_000n, [`${CT}:${s1}`]: 80_000n, [`${CT}:${s2}`]: 0n };
      return ok(id, encodeAggregate3Result(calls.map((c) => (bal[`${c.target}:0x${c.callData.slice(-40)}`] ?? 0n) * E18)));
    }
    const list = owners[tx.to]?.(tag);
    if (!list) return ok(id, "0x");
    return ok(id, tx.data === "0xe75235b8" ? `0x${word(2)}` : safeOwners(list));
  };
  const n = node({ head: 1_000, contracts: new Set([s1, s2]), call });
  seed(store, [[T0, 100, 0, OKX, s1, 300_000], [T0 + H, 120, 0, GATE, s2, 400_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  const reader = rpcFor(store, n);
  const run = await checkSafes(store, { chain: "bsc", reader, nowMs: T0 + 2 * H });
  assert.equal(run.safes, 2);
  assert.equal(contractClusters(store, "bsc", LAB, T0 + 2 * H).length, 0, "only two shared signers at the event blocks: no cluster");
  await refreshSafeBalances(store, { chain: "bsc", contract: LAB, decimals: 18, reader, safes: [s1, s2], nowMs: T0 + 2 * H });
  await refreshSafeBalances(store, { chain: "bsc", contract: CT, decimals: 18, reader, safes: [s1, s2], nowMs: T0 + 2 * H });
  const bal = (c, a) => store.db.prepare("SELECT amount FROM safe_balance WHERE chain='bsc' AND contract=? AND address=?").get(c, a).amount;
  assert.deepEqual([bal(LAB, s1), bal(LAB, s2), bal(CT, s1), bal(CT, s2)], [1_000_000, 1_000_000, 80_000, 0]);
  store.close();
});

test("R6: a 30-withdrawal episode passes the receiver; one invalid event is skipped without failing the push", () => {
  const store = openScanStore(":memory:");
  const owners = [wallet(0xa1), wallet(0xb2)];
  for (let i = 0; i < 30; i++) safeWithdrawal(store, { at: T0 + i * H, block: 3_000 + i, to: wallet(0x7af0 + (i % 3)), owners });
  advance(store, T0 + 30 * H);
  const payload = buildPushPayload(store, meterFor(store), quietEnv, T0 + 30 * H);
  const [m] = payload.events.filter((e) => e.kind === "multisig");
  assert.equal(m.facts.transfers, 30);
  for (const v of Object.values(m.facts)) if (typeof v === "string") assert.ok(v.length <= PUSH_LIMITS.maxFactChars);
  assert.match(m.facts.txs, /等 30 项$/, "a long list is cut, the total kept");
  assert.match(m.facts.balanceKnown, /^0\/3$/, "the share of Safes with a checked balance is shown");
  const hk = new DatabaseSync(":memory:");
  const res = applyOnchainIngest(hk, JSON.stringify(payload), T0 + 30 * H);
  assert.equal(res.status, 200);
  assert.equal(readOnchainSnapshot(hk, T0 + 30 * H).events.length, 1);
  const bad = { ...payload, batchId: "orca-bad-00000001", generatedAtMs: payload.generatedAtMs + 1,
    events: [...payload.events, { ...m, id: "x:bad", facts: { huge: "y".repeat(5000) } }] };
  const res2 = applyOnchainIngest(hk, JSON.stringify(bad), T0 + 30 * H + 1);
  assert.equal(res2.status, 200);
  assert.equal(res2.body.rejectedEvents, 1);
  assert.equal(readOnchainSnapshot(hk, T0 + 30 * H + 1).events.length, 1, "the valid event is still shown");
  assert.equal(hk.prepare("SELECT updated_ms FROM onchain_scan_status WHERE k='status'").get().updated_ms, bad.generatedAtMs, "status still updated");
  store.close(); hk.close();
});

test("R7: usage bills the UTC day of each request; a JSON-RPC 429 inside HTTP 200 is a failure; the push is signed when sent", async () => {
  const store = openScanStore(":memory:");
  let now = Date.parse("2026-12-14T23:59:59Z");
  const meter = new RpcMeter(store, { dailyCu: 80, monthlyCu: 1e9, dailyHeaderCalls: 1, failureThreshold: 5, cooldownMs: 60_000 }, () => now);
  const rpc = new ScanRpc("bsc", "https://x", async () => ok(1, { number: "0x1", timestamp: "0x1", hash: "0x" }), meter);
  await rpc.rpc("eth_getLogs", []);
  await rpc.rpc("eth_getBlockByNumber", ["0x1", false]);
  now = Date.parse("2026-12-15T00:00:01Z"); // the same run crosses midnight
  await rpc.rpc("eth_getLogs", []); // the 14th's cap would refuse this
  await rpc.rpc("eth_getBlockByNumber", ["0x1", false]); // so would its header cap
  const byDay = Object.fromEntries(store.db.prepare("SELECT day, SUM(cu) AS cu FROM rpc_usage GROUP BY day").all().map((r) => [r.day, r.cu]));
  assert.deepEqual(byDay, { "2026-12-14": 80, "2026-12-15": 80 });
  const s2 = openScanStore(":memory:");
  const m2 = new RpcMeter(s2, scanBudget(quietEnv), () => now);
  const limited = new ScanRpc("bsc", "https://x", async () => rpcError(1, 429, "Your app has exceeded its compute units per second capacity"), m2);
  for (let i = 0; i < 5; i++) await assert.rejects(limited.rpc("eth_getLogs", []), /rpc 429/);
  await assert.rejects(limited.rpc("eth_getLogs", []), (e) => e instanceof ScanBudgetError && e.code === "breaker");
  assert.equal(s2.db.prepare("SELECT SUM(failures) AS n FROM rpc_usage").get().n, 5);
  const secret = "s".repeat(40);
  const payload = buildPushPayload(s2, m2, quietEnv, Date.parse("2026-12-15T00:00:00Z"));
  let headers = null, body = null;
  const sendAt = Date.parse("2026-12-15T00:10:00Z"); // a long run: 10 minutes after the tick started
  await sendPush(payload, { ...quietEnv, ONCHAIN_SCAN_PUSH_URL: "https://hub.test/api/onchain-scan/ingest", ONCHAIN_SCAN_PUSH_SECRET: secret },
    async (_u, init) => { headers = init.headers; body = init.body; return new Response("{}"); }, () => sendAt);
  assert.equal(headers["x-onchain-timestamp"], String(sendAt));
  assert.equal(verifyPush({ secret, signature: headers["x-onchain-signature"], timestamp: headers["x-onchain-timestamp"], body, nowMs: sendAt + 1000 }).ok, true);
  store.close(); s2.close();
});

test("R7: two processes on one database never pass the cap together; a second scanner cannot take the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onchain-meter-"));
  try {
    const db = join(dir, "scan.sqlite");
    const child = join(dir, "child.mjs");
    writeFileSync(child, `import { openScanStore } from ${JSON.stringify(new URL("./onchain-scan-store.ts", import.meta.url).href)};
import { RpcMeter } from ${JSON.stringify(new URL("./onchain-scan-meter.ts", import.meta.url).href)};
const store = openScanStore(process.argv[2]);
const meter = new RpcMeter(store, { dailyCu: 6000, monthlyCu: 1e9, dailyHeaderCalls: 10, failureThreshold: 5, cooldownMs: 60000 }, () => Date.parse("2026-12-14T12:00:00Z"));
let admitted = 0;
for (let i = 0; i < 150; i++) { try { meter.reserve("bsc", ["eth_getLogs"]); admitted++; } catch (e) { if (e.name !== "ScanBudgetError" && !e.code) throw e; } }
console.log(admitted); store.close();`);
    openScanStore(db).close();
    const run = () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", "--no-warnings", child, db]);
      let out = "", err = "";
      p.stdout.on("data", (d) => { out += d; });
      p.stderr.on("data", (d) => { err += d; });
      p.on("exit", (code) => (code === 0 ? resolve(Number(out.trim())) : reject(new Error(`child exit ${code}: ${err}`))));
    });
    const admitted = await Promise.all([run(), run()]);
    assert.equal(admitted[0] + admitted[1], 100, `6000 CU / 60 = 100 calls in total (${admitted})`);
    const store = openScanStore(db);
    assert.equal(store.db.prepare("SELECT SUM(cu) AS cu FROM rpc_usage").get().cu, 6000);
    // Single instance: a live, fresh holder keeps the lock; a dead or stale one does not.
    const t = Date.parse("2026-12-14T12:00:00Z");
    assert.equal(store.acquireLock({ owner: "a", pid: 1, host: "h", atMs: t }, 15 * 60_000).ok, true);
    assert.equal(store.acquireLock({ owner: "b", pid: 2, host: "h", atMs: t + 60_000 }, 15 * 60_000).ok, false);
    assert.equal(store.acquireLock({ owner: "b", pid: 2, host: "h", atMs: t + 60_000 }, 15 * 60_000, () => false).ok, true, "dead holder");
    assert.equal(store.acquireLock({ owner: "c", pid: 3, host: "h", atMs: t + 30 * 60_000 }, 15 * 60_000).ok, true, "stale holder");
    assert.equal(store.refreshLock("b", t + 31 * 60_000), false, "the old holder learns it lost the lock (and stops)");
    assert.equal(store.refreshLock("c", t + 31 * 60_000), true);
    store.releaseLock("c");
    assert.equal(store.acquireLock({ owner: "d", pid: 4, host: "h", atMs: t + 30 * 60_000 }, 15 * 60_000).ok, true, "released");
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R9: breaker reasons, usage events, stored errors and the push never carry the key or the node URL", async () => {
  const key = "AbCdEfGh1234567890IjKlMnOpQrStUv";
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  const env = { ...quietEnv, ALCHEMY_API_KEY: key, ONCHAIN_SCAN_BREAKER_FAILURES: "2" };
  const fetchImpl = async (url) => {
    if (String(url).includes("coingecko")) return Response.json({});
    throw new TypeError(`fetch failed: connect ECONNREFUSED ${url} (key ${key})`);
  };
  const now = Date.parse("2026-12-14T00:00:00Z");
  await runOnchainScanTick({ env, fetchImpl, store, labelDb, nowMs: now, force: true, push: false });
  const dump = JSON.stringify([
    store.db.prepare("SELECT * FROM meta").all(), store.db.prepare("SELECT * FROM usage_events").all(),
    buildPushPayload(store, new RpcMeter(store, scanBudget(env), () => now), env, now),
  ]);
  assert.ok(/breaker_open/.test(dump), "the breaker did open");
  assert.ok(/network error/.test(dump), "the category is kept");
  assert.equal(dump.includes(key), false);
  assert.equal(/alchemy\.com\/v2/.test(dump), false);
  assert.equal(safeMessage(new Error(`x ${key} https://eth-mainnet.g.alchemy.com/v2/${key}`)).includes(key), false);
  store.close();
});

test("R10: 500 sub-wallets are checked every 15 minutes for the full 72h; a late recipient gets its own 72h; expired events never crowd out live ones", async () => {
  const store = openScanStore(":memory:");
  const addrs = Array.from({ length: 500 }, (_, i) => wallet(0x100000 + i));
  const n = node({ head: 1_000, call: (tx, _tag, id) => ok(id, encodeAggregate3Result(decodeAggregate3Request(tx.data).map(() => 1n))) });
  for (let e = 0; e < 31; e++) store.trackSubwallets(`old-${e}`, "bsc", LAB, [{ address: wallet(0x9000 + e), sinceMs: T0 - 10 * DAY + e }], SCAN_RULES.subwalletTrackMs);
  store.trackSubwallets("live", "bsc", LAB, addrs.slice(0, 499).map((a) => ({ address: a, sinceMs: T0 })), SCAN_RULES.subwalletTrackMs);
  store.trackSubwallets("live", "bsc", LAB, [{ address: addrs[499], sinceMs: T0 + 10 * H }], SCAN_RULES.subwalletTrackMs); // late leg
  let now = T0;
  const reader = rpcFor(store, n, { ...quietEnv, ONCHAIN_SCAN_DAILY_CU_CAP: "100000000" }, () => now);
  let rounds = 0;
  for (; now < T0 + 82 * H; now += 15 * 60_000) {
    const r = await pollSubwallets(store, "bsc", reader, now);
    if (r.events) rounds++;
    assert.deepEqual(r.stopped, []);
  }
  const ev = store.subwalletEvent("live");
  assert.equal(ev.stopped, null, "never stopped by the per-event call cap");
  assert.ok(ev.calls <= SCAN_RULES.maxBalanceCallsPerEvent, String(ev.calls));
  const rows = store.subwallets("live");
  const first = rows.find((r) => r.address === addrs[0]), lateRow = rows.find((r) => r.address === addrs[499]);
  assert.ok(first.checkedMs >= T0 + 72 * H - 15 * 60_000, "checked until the end of its 72h");
  assert.equal(lateRow.untilMs, T0 + 82 * H);
  assert.ok(lateRow.checkedMs >= T0 + 82 * H - 15 * 60_000, "the late recipient is tracked 72h from its own leg");
  assert.equal(rounds, 82 * 4, "the live event is polled every round despite 31 expired events");
  store.close();
});

test("profiles: a focus address added before a restart is still backfilled from the stored logs, once", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const who = wallet(0xf00d);
  seed(store, [[T0, 100, 0, OKX, who, 5_000], [T0 + H, 110, 0, who, wallet(2), 1_000]]);
  updateProfiles(store, "bsc", LAB, L); // the mark passes both logs; nobody is in focus yet
  store.focus("bsc", LAB, who, "test", null, T0 + 2 * H); // …the process stops here…
  updateProfiles(store, "bsc", LAB, L);
  const sum = () => store.profileDays("bsc", LAB, who).reduce((s, d) => [s[0] + d.inAmt, s[1] + d.outAmt], [0, 0]);
  assert.deepEqual(sum(), [5_000, 1_000]);
  updateProfiles(store, "bsc", LAB, L);
  assert.deepEqual(sum(), [5_000, 1_000], "never applied twice");
  store.close();
});

test("sub-wallet registration: recipients of active batches, each tracked from its own leg", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  const { batches: list } = detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  registerSubwallets(store, list, store.chainNow("bsc"));
  const rows = store.subwallets(list[0].id);
  assert.equal(rows.length, 20);
  assert.equal(rows.find((r) => r.address === wallet(0x5000 + 19)).sinceMs, T0 + H + 19_000);
  store.close();
});

test("multicall: aggregate3 encoding round-trips", () => {
  const calls = [{ target: MULTICALL3, callData: `0x4d2301cc${"0".repeat(24)}${"ab".repeat(20)}` }, { target: LAB, callData: `0x70a08231${"0".repeat(24)}${"cd".repeat(20)}` }];
  assert.deepEqual(decodeAggregate3Request(encodeAggregate3(calls)), calls);
  assert.deepEqual(decodeAggregate3(encodeAggregate3Result([5n, null, 7n * E18])), [5n, null, 7n * E18]);
});

test("config: Alchemy key from env or file, never in payloads; BTW's BlockPI/Ankr variables are ignored; intervals configurable", () => {
  const key = "abcDEF1234567890";
  assert.equal(readAlchemyKey({ ALCHEMY_API_KEY: key }), key);
  assert.equal(readAlchemyKey({ HOME: "/h" }, (p) => { assert.equal(p, "/h/.config/signal-hub/alchemy-key"); return `${key}\n`; }), key);
  assert.equal(readAlchemyKey({ HOME: "/h" }, () => { throw new Error("ENOENT"); }), null);
  const env = { ...quietEnv, WATCH_COIN_BSC_RPC: "https://blockpi.example/v1/rpc/secret", PROBE_BSC_RPC: "https://ankr.example/bsc/secret" };
  assert.equal(scanRpc("bsc", env).url, "https://bsc-rpc.publicnode.com");
  assert.equal(scanRpc("base", { ...env, ALCHEMY_API_KEY: key }).url, `https://base-mainnet.g.alchemy.com/v2/${key}`);
  assert.equal(chainIntervalMs("base", {}), 3 * 60_000);
  assert.equal(chainIntervalMs("bsc", {}), 15 * 60_000);
  assert.equal(chainIntervalMs("ethereum", { ONCHAIN_SCAN_ETH_INTERVAL_MIN: "30" }), 30 * 60_000);
  assert.equal(safeMessage(new Error(`fetch https://eth-mainnet.g.alchemy.com/v2/${key} failed`)).includes(key), false);
  assert.equal(safeMessage(new Error(`bad ${key}`), { ALCHEMY_API_KEY: key }).includes(key), false, "a short key is masked when known");
  const store = openScanStore(":memory:");
  const withKey = { ...quietEnv, ALCHEMY_API_KEY: key };
  const payload = buildPushPayload(store, new RpcMeter(store, scanBudget(withKey)), withKey, Date.now());
  assert.equal(JSON.stringify(payload).includes(key), false);
  assert.equal(payload.status.chains.find((c) => c.chain === "base").host, "base-mainnet.g.alchemy.com");
  store.close();
});

test("batch lifetime: legs after 72h are not counted and the batch closes with its summary kept", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const rows = [[T0, 100, 0, OKX, SRC, 1_000_000]];
  for (let i = 0; i < 20; i++) rows.push([T0 + H + i, 200 + i, 0, SRC, wallet(0x8000 + i), 1_000]);
  seed(store, rows);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  seed(store, [[T0 + 73 * H, 9_000, 0, SRC, wallet(0x9999), 50_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 74 * H });
  const [b] = batches(store, "bsc", LAB);
  assert.equal(b.summary.legs, 20);
  assert.equal(b.status, "closed");
  assert.equal(SCAN_RULES.batchLifeMs, 72 * H);
  assert.equal(updateBatch(store, b, L, T0 + 75 * H).summary.legs, 20, "a closed batch keeps its final summary");
  store.close();
});

// ── round 2 (phase-2 review r2: B1–B5, small suggestions S1–S3) ─────────────────────────────────────────────────────
const twoBatches = () => [
  [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H, SRC, 0x5000, 200)],
  [[T0 + 80 * H, 5_000, 0, OKX, SRC, 2_000_000], ...dispersal(T0 + 81 * H, SRC, 0x6000, 5_100)],
];

test("r2 B1: one source, two batches 80h apart: found by a normal run, a catch-up after a stop, one cold pass, and after a missing price", () => {
  const L = lookup();
  const check = (store, label) => {
    const list = batches(store, "bsc", LAB);
    assert.equal(list.length, 2, label);
    assert.deepEqual(list.map((b) => b.originAmount), [1_000_000, 2_000_000], label);
    assert.deepEqual(list.map((b) => b.summary.legs), [20, 20], label);
  };
  const [first, second] = twoBatches();
  // Normal: runs at 2h and 82h.
  const a = openScanStore(":memory:");
  seed(a, first); detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  seed(a, second); detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 82 * H });
  check(a, "normal");
  // Stopped after 2h, the next run reads up to 82h at once (the first batch is still "active" when it starts).
  const b = openScanStore(":memory:");
  seed(b, first); detectContract(b, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  seed(b, [...second]); advance(b, T0 + 82 * H);
  detectContract(b, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 200 * H });
  check(b, "catch-up");
  // Cold start over both.
  const c = openScanStore(":memory:");
  seed(c, [...first, ...second]);
  detectContract(c, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 82 * H });
  check(c, "cold pass");
  // Price missing for the whole range, then available.
  const d = openScanStore(":memory:");
  seed(d, [...first, ...second]);
  detectContract(d, { chain: "bsc", contract: LAB, lookup: L, price: null, nowMs: T0 + 82 * H });
  assert.equal(batches(d, "bsc", LAB).length, 0);
  detectContract(d, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 83 * H });
  check(d, "price backlog");
  for (const x of [a, b, c, d]) x.close();
});

test("r2 B2: when the bridging withdrawal loses its signer evidence, an episode with a 120h gap is split again", () => {
  const owners = [wallet(0xe1), wallet(0xe2)];
  const key = [...owners].sort().join(",");
  const build = () => {
    const store = openScanStore(":memory:");
    safeWithdrawal(store, { at: T0, block: 4_000, to: wallet(0x8a1), owners, source: "latest" });
    safeWithdrawal(store, { at: T0 + 60 * H, block: 4_060, to: wallet(0x8a2), owners, source: "latest" });
    safeWithdrawal(store, { at: T0 + 120 * H, block: 4_120, to: wallet(0x8a3), owners, source: "latest" });
    safeWithdrawal(store, { at: T0 + 121 * H, block: 4_121, to: wallet(0x8a4), owners, source: "latest" });
    const [ep] = contractClusters(store, "bsc", LAB, T0 + 122 * H);
    assert.equal(ep.safes.length, 4);
    assert.equal(ep.firstMs, T0);
    return { store, id: ep.id };
  };
  const after = (store, id, label) => {
    const shown = contractClusters(store, "bsc", LAB, T0 + 122 * H).filter((c) => c.ownerKey === key);
    assert.equal(shown.length, 1, label);
    assert.equal(shown[0].firstMs, T0 + 120 * H, `${label}: no longer bridged back to 0h`);
    assert.deepEqual(shown[0].safes.map((x) => x.address).sort(), [wallet(0x8a3), wallet(0x8a4)].sort());
    assert.notEqual(shown[0].id, id, "the later run is its own episode");
    const old = store.db.prepare("SELECT first_ms, last_ms, status FROM safe_episode WHERE id=?").get(id);
    assert.deepEqual([old.first_ms, old.last_ms, old.status], [T0, T0, "open"], `${label}: the old id keeps only the 0h entry`);
  };
  // (a) Re-read at its block with another signer set.
  const a = build();
  a.store.db.prepare("UPDATE safe_signers SET owners=?, owner_key=?, source='event_block' WHERE address=?").run(JSON.stringify([wallet(0xf1), wallet(0xf2)]), [wallet(0xf1), wallet(0xf2)].sort().join(","), wallet(0x8a2));
  after(a.store, a.id, "re-read");
  // (b) Proved not to be a Safe: its signer row is deleted.
  const b = build();
  b.store.db.prepare("DELETE FROM safe_signers WHERE address=?").run(wallet(0x8a2));
  after(b.store, b.id, "not a Safe");
  a.store.close(); b.store.close();
});

test("r2 B3: no state at the event block and a negative answer now is not a verdict: re-read at the event block later", async () => {
  const L = lookup();
  const owners = [wallet(0xa1), wallet(0xb2)];
  const [gone, notNow] = [wallet(0x5c1), wallet(0x5c2)]; // no code now / code now but no Safe interface now
  let history = false;
  const n = node({
    head: 1_000,
    code: (addr, tag, id) => {
      if (tag !== "latest" && !history) return rpcError(id, -32000, "missing trie node");
      if (tag === "latest") return ok(id, addr === gone ? "0x" : "0x6080");
      return ok(id, "0x6080");
    },
    call: (tx, tag, id) => {
      if (tag !== "latest" && !history) return rpcError(id, -32000, "missing trie node");
      if (tag === "latest") return ok(id, "0x");
      return ok(id, tx.data === "0xe75235b8" ? `0x${word(2)}` : safeOwners(owners));
    },
  });
  const store = openScanStore(":memory:");
  seed(store, [[T0, 100, 0, OKX, gone, 300_000], [T0 + H, 110, 0, GATE, notNow, 300_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  let now = T0 + 2 * H;
  const reader = rpcFor(store, n, { ...quietEnv, ONCHAIN_SCAN_BREAKER_FAILURES: "100" }, () => now);
  await checkSafes(store, { chain: "bsc", reader, nowMs: now });
  const q = (a) => store.db.prepare("SELECT status, history_attempts, next_ms FROM safe_queue WHERE address=?").get(a);
  for (const a of [gone, notNow]) {
    assert.equal(q(a).status, "pending", "not judged from the current state");
    assert.equal(q(a).next_ms, now + SCAN_RULES.historyRetryMs);
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM addr_code").get().n, 0, "nothing cached from latest");
  history = true;
  now += SCAN_RULES.historyRetryMs + 1;
  await checkSafes(store, { chain: "bsc", reader, nowMs: now });
  for (const a of [gone, notNow]) assert.equal(q(a).status, "done", "a Safe at its event block after all");
  assert.equal(contractClusters(store, "bsc", LAB, T0 + 2 * H)[0].basis, "event");
  // Without history ever: after historyMaxAttempts re-reads it stays unknown (never "not a Safe"), re-read daily, shown as a gap.
  const s2 = openScanStore(":memory:");
  history = false;
  seed(s2, [[T0, 100, 0, OKX, gone, 300_000]]);
  detectContract(s2, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + H });
  let t = T0 + H;
  const r2 = rpcFor(s2, n, { ...quietEnv, ONCHAIN_SCAN_BREAKER_FAILURES: "100" }, () => t);
  for (let i = 0; i < SCAN_RULES.historyMaxAttempts; i++) { await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t }); t += SCAN_RULES.historyRetryMs + 1; }
  const gap = s2.db.prepare("SELECT status, next_ms, updated_ms FROM safe_queue").get();
  assert.equal(gap.status, "pending");
  assert.equal(gap.next_ms - gap.updated_ms, SCAN_RULES.historyUnknownRetryMs, "re-read once a day");
  assert.ok(buildPushPayload(s2, meterFor(s2), quietEnv, t).status.coverage.some((x) => /无法判定，每天重查/.test(x)));
  history = true;
  t = gap.next_ms;
  await checkSafes(s2, { chain: "bsc", reader: r2, nowMs: t });
  assert.equal(s2.db.prepare("SELECT status FROM safe_queue").get().status, "done", "checked once the node has the state again");
  store.close(); s2.close();
});

test("r2 B4: a replay on a custom (possibly paid) node cannot skip the budget; it bills the production meter", async () => {
  let sent = 0;
  const fetchImpl = async () => { sent++; return ok(1, "0x1"); };
  const env = { ...quietEnv, ONCHAIN_SCAN_BSC_RPC: "https://paid.example/v2/abc" };
  const store = openScanStore(":memory:");
  await assert.rejects(replayRange({ chain: "bsc", fromBlock: 1_000, toBlock: 3_000, prices: {}, store, labelDb: new DatabaseSync(":memory:"), fetchImpl, env }), /production budget/);
  assert.equal(sent, 0);
  const prod = openScanStore(":memory:");
  const budget = new RpcMeter(prod, { dailyCu: 1, monthlyCu: 1, dailyHeaderCalls: 1, failureThreshold: 5, cooldownMs: 60_000 }, Date.now);
  await assert.rejects(replayRange({ chain: "bsc", fromBlock: 1_000, toBlock: 3_000, prices: {}, store, labelDb: new DatabaseSync(":memory:"), fetchImpl, env, budget }),
    (e) => e instanceof ScanBudgetError);
  assert.equal(sent, 0, "refused by the production caps before sending");
  assert.ok(prod.db.prepare("SELECT SUM(blocked) AS n FROM rpc_usage").get().n >= 1);
  store.close(); prod.close();
});

test("r2 B5: a late leg before the batch stops is tracked, and follow-ups count for 72h from each recipient's own leg", () => {
  const L = lookup();
  const store = openScanStore(":memory:");
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H)]);
  let r = detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  registerSubwallets(store, r.batches, store.chainNow("bsc"));
  const late = wallet(0x5f00), mid = wallet(0x5000 + 3);
  // Read after a stop: a new recipient at 71h (inside the 72h window), the batch's window ends at 72h, resumed at 73h.
  seed(store, [[T0 + 71 * H, 7_000, 1, SRC, late, 7_000]]);
  advance(store, T0 + 73 * H);
  r = detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 73 * H });
  registerSubwallets(store, r.batches, store.chainNow("bsc"));
  const [b] = batches(store, "bsc", LAB);
  assert.equal(b.status, "closed");
  assert.equal(b.summary.recipients, 21);
  assert.equal(store.subwallets(b.id).length, 21, "the late recipient is tracked too");
  assert.equal(store.subwallets(b.id).find((x) => x.address === late).untilMs, T0 + 143 * H);
  // After the batch closed: the late recipient returns coins at 75h, an early one at 72.5h (inside its own 72h), another at 80h (outside).
  seed(store, [[T0 + 72.5 * H, 7_100, 0, mid, OKX, 1_000], [T0 + 75 * H, 7_200, 0, late, OKX, 7_000], [T0 + 80 * H, 7_300, 0, wallet(0x5000 + 4), OKX, 500]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 81 * H });
  const f = batches(store, "bsc", LAB)[0].summary.followUps.exchange_return;
  assert.deepEqual([f.transfers, f.recipients, f.amount], [2, 2, 8_000]);
  assert.equal(batches(store, "bsc", LAB)[0].summary.legs, 21, "no new legs after the window");
  store.close();
});

test("r2 S1/S2: a long live episode keeps its first withdrawal after pruning; unusable answers count towards the breaker", async () => {
  const store = openScanStore(":memory:");
  const owners = [wallet(0xa1), wallet(0xb2)];
  for (let d = 0; d <= 92; d++) safeWithdrawal(store, { at: T0 + d * DAY, block: 6_000 + d, to: d % 2 ? wallet(0x9a2) : wallet(0x9a1), owners });
  const [before] = contractClusters(store, "bsc", LAB, T0 + 92 * DAY);
  store.prune(T0 + 92 * DAY, ["bsc"]);
  const [kept] = contractClusters(store, "bsc", LAB, T0 + 92 * DAY);
  assert.deepEqual([kept.id, kept.firstMs, kept.total], [before.id, T0, 93 * 100_000]);
  const m = openScanStore(":memory:");
  const meter = new RpcMeter(m, scanBudget(quietEnv), () => T0);
  const rpc = new ScanRpc("bsc", "https://x", async () => ok(1, null), meter);
  for (let i = 0; i < 5; i++) await assert.rejects(rpc.latest(), /bad height/);
  assert.ok(meter.breaker(), "five unusable heights open the breaker");
  store.close(); m.close();
});

// ── round 3 (phase-2 final review: blockers 1–4) ──────────────────────────────────────────────────────────────────
test("r3 #1: a first window rejected by the pool/router check does not swallow the source's later batch (two runs and one cold pass)", () => {
  const L = lookup();
  // 1h: SRC fans out to 20 wallets but received from 5 counterparties just before (pool-like): rejected. 80h: a 2M
  // withdrawal from OKX, 81h: 20 new wallets. That second batch must be found however the blocks are read.
  const first = [...Array.from({ length: 5 }, (_, i) => [T0 + i * 1000, 90 + i, 0, wallet(0xc000 + i), SRC, 10_000]), ...dispersal(T0 + H, SRC, 0x5000, 200, 2_000)];
  const second = [[T0 + 80 * H, 5_000, 0, OKX, SRC, 2_000_000], ...dispersal(T0 + 81 * H, SRC, 0x6000, 5_100)];
  const check = (store, label) => {
    const list = batches(store, "bsc", LAB);
    assert.equal(list.length, 1, label);
    assert.equal(list[0].originAmount, 2_000_000, label);
    assert.equal(list[0].summary.legs, 20, label);
  };
  const a = openScanStore(":memory:");
  seed(a, first); detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  assert.equal(batches(a, "bsc", LAB).length, 0, "the pool-like window is rejected");
  seed(a, second); detectContract(a, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 82 * H });
  check(a, "two runs");
  const b = openScanStore(":memory:");
  seed(b, [...first, ...second]);
  detectContract(b, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 82 * H });
  check(b, "cold pass");
  a.close(); b.close();
});

test("r3 #2: overlapping batches of one source never share a leg or an inflow", () => {
  const L = lookup();
  const store = openScanStore(":memory:");
  // 0h withdrawal, 1h 20 legs; 70h another withdrawal and a 71h leg (still inside batch one's window); 81h 20 legs.
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H, SRC, 0x5000, 200),
    [T0 + 70 * H, 4_900, 0, OKX, SRC, 2_000_000], [T0 + 71 * H, 4_950, 1, SRC, wallet(0x5900), 7_000],
    ...dispersal(T0 + 81 * H, SRC, 0x6000, 5_100)]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 82 * H });
  const [one, two] = batches(store, "bsc", LAB);
  assert.deepEqual([one.originAmount, two.originAmount], [1_000_000, 2_000_000]);
  assert.deepEqual([one.summary.legs, two.summary.legs], [21, 20], "the 71h leg belongs to batch one only");
  const shared = store.db.prepare("SELECT tx, log_index, COUNT(*) AS n FROM batch_leg GROUP BY tx, log_index HAVING n > 1").all();
  assert.deepEqual(shared, [], "no leg recorded twice");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM batch_leg").get().n, 41);
  assert.equal(one.summary.moreWithdrawn, 0, "batch two's origin is not batch one's inflow");
  store.close();
});

test("r3 #3: evidence arriving out of order: the split pieces get distinct ids and the displayed card has no 120h gap", () => {
  const owners = [wallet(0xe1), wallet(0xe2)];
  const key = [...owners].sort().join(",");
  const store = openScanStore(":memory:");
  safeWithdrawal(store, { at: T0 + 120 * H, block: 4_120, to: wallet(0x8a3), owners, source: "latest" });
  safeWithdrawal(store, { at: T0 + 121 * H, block: 4_121, to: wallet(0x8a4), owners, source: "latest" });
  const [shown] = contractClusters(store, "bsc", LAB, T0 + 122 * H);
  safeWithdrawal(store, { at: T0 + 60 * H, block: 4_060, to: wallet(0x8a2), owners, source: "latest" });
  contractClusters(store, "bsc", LAB, T0 + 122 * H);
  safeWithdrawal(store, { at: T0, block: 4_000, to: wallet(0x8a1), owners, source: "latest" });
  const [bridged] = contractClusters(store, "bsc", LAB, T0 + 122 * H);
  assert.equal(bridged.id, shown.id);
  assert.equal(bridged.firstMs, T0);
  store.db.prepare("DELETE FROM safe_signers WHERE address=?").run(wallet(0x8a2));
  const now = contractClusters(store, "bsc", LAB, T0 + 122 * H).filter((c) => c.ownerKey === key);
  assert.equal(now.length, 1);
  assert.equal(now[0].firstMs, T0 + 120 * H, "no longer bridged back to 0h");
  assert.equal(now[0].id, shown.id, "the card keeps the id it was shown with");
  const pieces = store.db.prepare("SELECT id, first_ms, last_ms FROM safe_episode WHERE status='open' AND owner_key=? ORDER BY first_ms").all(key);
  assert.deepEqual(pieces.map((p) => [p.first_ms, p.last_ms]), [[T0, T0], [T0 + 120 * H, T0 + 121 * H]]);
  assert.equal(new Set(pieces.map((p) => p.id)).size, 2, "distinct ids");
  store.close();
});

test("r3 #4: the first scan past a recipient's cutoff still counts its last return inside the window", () => {
  const L = lookup();
  const store = openScanStore(":memory:");
  const late = wallet(0x5f00);
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H), [T0 + 71 * H, 7_000, 1, SRC, late, 7_000]]);
  advance(store, T0 + 73 * H);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 73 * H });
  advance(store, T0 + 142.75 * H);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 142.75 * H });
  // The late recipient (tracked to 143h) returns 500 at 142.9h; the next scan's cursor is already at 145h.
  seed(store, [[T0 + 142.9 * H, 9_000, 0, late, OKX, 500], [T0 + 143.5 * H, 9_010, 0, late, OKX, 300]]);
  advance(store, T0 + 145 * H);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 145 * H });
  let [b] = batches(store, "bsc", LAB);
  assert.equal(b.summary.followUps.exchange_return.amount, 500, "inside the window counted, the 143.5h one not");
  assert.equal(b.summary.throughMs, T0 + 145 * H);
  // Settled: later runs leave it alone.
  advance(store, T0 + 150 * H);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 150 * H });
  [b] = batches(store, "bsc", LAB);
  assert.equal(b.summary.throughMs, T0 + 145 * H);
  store.close();
});

test("query plans: every lookup of one address uses an address index, never a chain-wide time or contract scan", async () => {
  // Shadow run 2026-12-14: without table statistics SQLite chose the (chain, at_ms) index for "this sender within 6h",
  // so openBatches scanned the whole chain once per sender (BSC LAB: 600 senders × 0.35 s; the first run never finished).
  const store = openScanStore(":memory:");
  const seen = new Set();
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => { seen.add(sql); return prepare(sql); };
  const labelDb = new DatabaseSync(":memory:");
  const { fetchImpl } = recordedFetch("o-base-20261214.json.gz");
  const env = { ...quietEnv, ...replayEnv, ONCHAIN_SCAN_BASE_RPC: "https://base-rpc.publicnode.com" };
  await replayRange({ chain: "base", fromBlock: 70_300_000, toBlock: 70_345_000, prices: { O: 0.836 }, store, labelDb, fetchImpl, env });
  const [b] = batches(store, "base", O_BASE);
  store.focus("base", O_BASE, b.source, "test", null, Date.now());
  updateProfiles(store, "base", O_BASE, lookup());
  const single = [...seen].filter((sql) => /\b(transfer_log|withdrawal)\b/.test(sql) && /^\s*SELECT/i.test(sql) && /\b(from_addr|to_addr)\s*(=\s*\?|IN\s*\()/.test(sql));
  assert.ok(single.length >= 6, `captured ${single.length} address lookups`);
  for (const sql of single) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
    assert.doesNotMatch(plan, /transfer_log_time|withdrawal_time|SCAN (transfer_log|withdrawal)\b/, `${sql.replace(/\s+/g, " ")}\n  → ${plan}`);
    assert.doesNotMatch(plan, /transfer_log_contract \(chain=\? AND contract=\?( AND block[<>]\?)*( AND block[<>]\?)?\)/, `${sql.replace(/\s+/g, " ")}\n  → ${plan}`);
  }
  store.close();
});

function overlappingBatches() {
  const X = wallet(0x7100);
  // 0h OKX 1M, 1h 20 legs; 70h OKX 2M (batch two's origin, inside batch one's window); 71h an ordinary 4,000 inflow and
  // a 3,000 transfer to OKX (both inside batch one's window); 81h 20 legs; 90h a 1,000 transfer to OKX (batch two only).
  const part1 = [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(T0 + H, SRC, 0x5000, 200),
    [T0 + 70 * H, 4_900, 0, OKX, SRC, 2_000_000], [T0 + 71 * H, 4_950, 0, X, SRC, 4_000], [T0 + 71 * H + 60_000, 4_951, 0, SRC, OKX, 3_000]];
  const part2 = [...dispersal(T0 + 81 * H, SRC, 0x6000, 5_100), [T0 + 90 * H, 5_500, 0, SRC, OKX, 1_000]];
  return { part1, part2 };
}

test("r4: one source's overlapping batches: every inflow and outflow has one owner; rounds and one pass give the same amounts and push", () => {
  const L = lookup();
  const { part1, part2 } = overlappingBatches();
  const run = (store, at) => detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: at });
  const view = (store, label) => {
    const list = batches(store, "bsc", LAB);
    assert.equal(list.length, 2, label);
    const meter = new RpcMeter(store, scanBudget(quietEnv), () => T0 + 200 * H);
    const pushed = buildPushPayload(store, meter, quietEnv, T0 + 200 * H).events.filter((e) => e.kind === "dispersal" && e.contract === LAB)
      .map((e) => [e.id, e.facts.originAmount, e.facts.legs, e.facts.distributed, e.facts.moreWithdrawn, e.facts.otherIn, e.facts.toExchange, e.facts.otherOut, e.facts.remaining]);
    return { funds: list.map((b) => [b.id, b.originAmount, b.summary.legs, b.summary.distributed, b.summary.moreWithdrawn, b.summary.otherIn, b.summary.toExchange, b.summary.otherOut, b.summary.remaining]), pushed };
  };
  // One pass straight to 82h (then settled at 200h).
  const a = openScanStore(":memory:");
  seed(a, [...part1, ...part2]); run(a, T0 + 91 * H); advance(a, T0 + 200 * H); run(a, T0 + 200 * H);
  // Rounds: 2h, 74h (batch one is past its last recipient's cutoff and settles), 82h, 91h, 200h.
  const b = openScanStore(":memory:");
  seed(b, part1.filter((r) => r[0] <= T0 + 2 * H)); run(b, T0 + 2 * H);
  seed(b, part1.filter((r) => r[0] > T0 + 2 * H)); advance(b, T0 + 74 * H); run(b, T0 + 74 * H);
  assert.equal(batches(b, "bsc", LAB).length, 1);
  assert.equal(batches(b, "bsc", LAB)[0].summary.moreWithdrawn, 2_000_000, "before batch two exists the 70h withdrawal is batch one's inflow");
  seed(b, part2.filter((r) => r[0] <= T0 + 82 * H)); run(b, T0 + 82 * H);
  seed(b, part2.filter((r) => r[0] > T0 + 82 * H)); advance(b, T0 + 91 * H); run(b, T0 + 91 * H);
  advance(b, T0 + 200 * H); run(b, T0 + 200 * H);
  const one = view(a, "one pass"), rounds = view(b, "rounds");
  assert.deepEqual(rounds.funds, one.funds, "same amounts per batch");
  assert.deepEqual(rounds.pushed, one.pushed, "same pushed facts");
  const [first, second] = one.funds;
  // [id, origin, legs, distributed, moreWithdrawn, otherIn, toExchange, otherOut, remaining]
  assert.deepEqual(first.slice(1), [1_000_000, 20, 140_000, 0, 4_000, 3_000, 0, 1_000_000 + 4_000 - 140_000 - 3_000]);
  assert.deepEqual(second.slice(1), [2_000_000, 20, 140_000, 0, 0, 1_000, 0, 2_000_000 - 140_000 - 1_000]);
  const owners = a.db.prepare("SELECT tx, log_index, COUNT(*) AS n FROM batch_flow GROUP BY tx, log_index HAVING n > 1").all();
  assert.deepEqual(owners, [], "no flow owned twice");
  for (const x of [a, b]) x.close();
});

test("r4 suggestion: a pending Safe re-check stops once every withdrawal it was queued for has been pruned", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const safe = wallet(0x7300);
  seed(store, [[T0, 100, 0, OKX, safe, 1_000_000]]);
  recordWithdrawals(store, { chain: "bsc", contract: LAB, lookup: L, minTokens: 1, nowMs: T0 });
  store.db.prepare("UPDATE safe_queue SET history_attempts=8, next_ms=? WHERE address=?").run(T0 + 91 * 24 * H, safe);
  const kept = wallet(0x7301);
  seed(store, [[T0 + 89 * 24 * H, 200, 0, OKX, kept, 1_000_000]]);
  recordWithdrawals(store, { chain: "bsc", contract: LAB, lookup: L, minTokens: 1, nowMs: T0 + 89 * 24 * H });
  store.prune(T0 + 91 * 24 * H, ["bsc"]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM withdrawal WHERE to_addr=?").get(safe).n, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM safe_queue WHERE address=?").get(safe).n, 0, "orphaned re-check removed");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM safe_queue WHERE address=?").get(kept).n, 1, "a queued check with its withdrawal stays");
  store.close();
});

// Round 5: real file-backed reopen, with fault injection at each multi-statement boundary.
function diskScan(t) {
  const dir = mkdtempSync(join(tmpdir(), "scan-history-"));
  const file = join(dir, "scan.sqlite");
  let store = openScanStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, reopen() { store.close(); store = openScanStore(file); return store; } };
}

const atHour = (h) => T0 + h * H;
function runLab(store, h, price = 0.1) {
  advance(store, atHour(h));
  return detectContract(store, { chain: "bsc", contract: LAB, lookup: lookup(), price, nowMs: atHour(h) });
}

function pushedAmounts(store, h) {
  const meter = meterFor(store, quietEnv, () => atHour(h));
  return buildPushPayload(store, meter, quietEnv, atHour(h)).events
    .filter((e) => e.kind === "dispersal" && e.contract === LAB)
    .map(({ id, facts: f }) => [id, f.originAmount, f.legs, f.distributed, f.moreWithdrawn, f.otherIn, f.toExchange, f.remaining])
    .sort(([a], [b]) => a.localeCompare(b));
}

function checkBothBatches(store) {
  const [first, second] = batches(store, "bsc", LAB);
  const expected = [
    [first.id, 1_000_000, 20, 140_000, 0, 4_000, 3_000, 861_000],
    [second.id, 2_000_000, 20, 140_000, 0, 0, 1_000, 1_859_000],
  ];
  assert.deepEqual(pushedAmounts(store, 91), expected, "both batches still visible, matched by id");
  runLab(store, 92);
  assert.deepEqual(pushedAmounts(store, 92), expected);
  assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM batch_flow f JOIN batch b
    ON b.chain=f.chain AND b.origin_tx=f.tx AND b.origin_log=f.log_index`).get().n, 0);
  runLab(store, 200);
  assert.deepEqual(pushedAmounts(store, 200), [expected[1]], "only the second batch is still visible");
  assert.deepEqual(batches(store, "bsc", LAB).map((b) => b.summary.remaining), [861_000, 1_859_000]);
}

for (const [step, trigger] of [
  ["take the origin", "BEFORE DELETE ON batch_flow WHEN OLD.amount=2000000"],
  ["reprice the settled batch", "BEFORE UPDATE OF summary ON batch WHEN OLD.origin_amount=1000000"],
  ["write the new summary", "BEFORE UPDATE OF summary ON batch WHEN OLD.origin_amount=2000000"],
]) {
  test("r5: roll back opening, claim, flows and progress together on failure to " + step, (t) => {
    const disk = diskScan(t);
    const { store } = disk;
    const { part1, part2 } = overlappingBatches();
    seed(store, part1);
    const [first] = runLab(store, 74).batches;
    assert.equal(first.summary.moreWithdrawn, 2_000_000);
    const mark = store.meta("batchMark:bsc:" + LAB);
    seed(store, part2.slice(0, -1));
    store.db.exec(`CREATE TEMP TRIGGER interrupted ${trigger} BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
    assert.throws(() => runLab(store, 82), /test interruption/);
    assert.equal(store.db.isTransaction, false);
    const resumed = disk.reopen();
    assert.deepEqual(batches(resumed, "bsc", LAB), [first]);
    assert.equal(resumed.meta("batchMark:bsc:" + LAB), mark);
    assert.equal(resumed.db.prepare("SELECT batch_id FROM batch_flow WHERE amount=2000000").get()?.batch_id, first.id);
    seed(resumed, part2.slice(-1));
    runLab(resumed, 91);
    checkBothBatches(resumed);
  });
}

test("r5: an old caller cannot reopen a settled batch or overwrite a later claim", (t) => {
  const { store } = diskScan(t);
  const { part1, part2 } = overlappingBatches();
  seed(store, part1);
  const [stale] = runLab(store, 74).batches;
  seed(store, part2);
  const [latest] = runLab(store, 91).batches;
  assert.equal(latest.summary.remaining, 861_000);
  assert.equal(latest.updatedMs, atHour(91));
  assert.deepEqual(updateBatch(store, stale, lookup(), atHour(72)), latest);
  assert.deepEqual(batches(store, "bsc", LAB)[0], latest);
  checkBothBatches(store);
});

for (const hasFlow of [true, false]) {
  test("r5: repair pre-existing interrupted claim, old flow present = " + hasFlow, (t) => {
    const disk = diskScan(t);
    const { store } = disk;
    const { part1, part2 } = overlappingBatches();
    seed(store, part1);
    const [first] = runLab(store, 74).batches;
    const oldFlow = store.db.prepare("SELECT * FROM batch_flow WHERE amount=2000000").get();
    seed(store, part2);
    runLab(store, 91);
    // b64a1d6 may have committed the opening, with or without the deletion, before it could update the old summary.
    store.db.prepare("UPDATE batch SET summary=? WHERE id=?").run(JSON.stringify(first.summary), first.id);
    if (hasFlow) store.db.prepare("INSERT INTO batch_flow VALUES (?,?,?,?,?,?,?)").run(...Object.values(oldFlow));
    store.db.exec("DELETE FROM meta WHERE k LIKE 'batchFlowV2%'");
    const resumed = disk.reopen();
    runLab(resumed, 91);
    checkBothBatches(resumed);
  });
}

const oldTransfers = () => [
  [T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(atHour(1)),
  [atHour(2), 300, 0, wallet(0x7100), SRC, 4_000], [atHour(3), 400, 0, SRC, OKX, 3_000],
  [atHour(4), 500, 0, wallet(0x5000), OKX, 500],
];

function assertHistory(store) {
  const [b] = batches(store, "bsc", LAB);
  assert.equal(b.status, "closed");
  const s = b.summary;
  assert.deepEqual([s.legs, s.otherIn, s.toExchange, s.remaining, s.followUps.exchange_return.amount], [20, 4_000, 3_000, 861_000, 500]);
}

// Let all other marks advance so the contract under test is the only possible reason to keep old logs.
function pruneHistory(store, h) {
  advance(store, atHour(h));
  for (const coin of contractsOn("bsc")) {
    for (const kind of ["profileBlock", "batchMark", "withdrawalMark"]) {
      if (coin.address !== LAB || kind === "profileBlock") store.setMeta(kind + ":bsc:" + coin.address, String(store.cursor("bsc").block));
    }
  }
  store.prune(atHour(h), ["bsc"]);
}

test("r5: a price gap past seven days preserves and then books all retained transfers exactly once", (t) => {
  const disk = diskScan(t);
  seed(disk.store, oldTransfers());
  assert.equal(runLab(disk.store, 200, null).waitingForPrice, true);
  pruneHistory(disk.store, 200);
  assert.equal(disk.store.logCount("bsc"), 24);
  const store = disk.reopen();
  runLab(store, 200);
  assertHistory(store);
  runLab(store, 201);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM batch_flow").get().n, 2);
  pruneHistory(store, 201);
  assert.equal(store.logCount("bsc"), 0);
  runLab(store, 202);
  assertHistory(store);
});

function legacyScan(t) {
  const disk = diskScan(t);
  seed(disk.store, oldTransfers());
  runLab(disk.store, 74);
  assertHistory(disk.store);
  advance(disk.store, atHour(200));
  // Recreate a pre-batch_flow database, whose only durable money/return evidence may be the old summary.
  disk.store.db.exec("DROP TABLE batch_flow; DELETE FROM meta WHERE k LIKE 'batchFlowV%'");
  return disk;
}

test("r5: legacy migration rebuilds still-retained logs older than a week, even after reopening twice", (t) => {
  const disk = legacyScan(t);
  disk.reopen();
  const store = disk.reopen();
  pruneHistory(store, 200);
  assert.equal(store.logCount("bsc"), 24, "cleanup cannot run ahead of pending migration");
  const prepare = store.db.prepare.bind(store.db);
  const plans = [], creditPlans = [];
  store.db.prepare = (sql) => {
    if (sql.includes("batch_leg") && sql.includes("transfer_log")) {
      // Legacy coverage looks up each leg by tx/log. The separate mixed-funds check
      // starts with a recipient and probes the leg PK for each incoming log.
      const target = sql.includes("INDEXED BY transfer_log_to") ? creditPlans : plans;
      target.push(prepare("EXPLAIN QUERY PLAN " + sql).all().map((r) => r.detail).join(" | "));
    }
    return prepare(sql);
  };
  runLab(store, 200);
  assertHistory(store);
  assert.ok(creditPlans.length);
  for (const plan of creditPlans) {
    assert.match(plan, /SEARCH t USING INDEX transfer_log_to .*chain=\? AND contract=\? AND to_addr=\?/);
    assert.match(plan, /SEARCH l USING PRIMARY KEY .*batch_id=\? AND tx=\? AND log_index=\?/);
  }
  assert.ok(plans.length);
  for (const plan of plans) {
    assert.doesNotMatch(plan, /transfer_log_time|SCAN (transfer_log|t)\b/);
    assert.match(plan, /chain=\? AND tx=\? AND log_index=\?/);
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM batch_flow").get().n, 2);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM batch_rebuild").get().n, 0);
  pruneHistory(store, 200);
  assert.equal(store.logCount("bsc"), 0);
  const resumed = disk.reopen();
  runLab(resumed, 201);
  assertHistory(resumed);
});

for (const [gap, sql] of [
  ["all raw logs", "DELETE FROM transfer_log"],
  ["a pruned prefix", "DELETE FROM transfer_log WHERE block<=300"],
  ["the only ordinary inflow", "DELETE FROM transfer_log WHERE block=300"],
  ["the only recipient return", "DELETE FROM transfer_log WHERE block=500"],
  ["the prefix after V1 reset", `DELETE FROM transfer_log WHERE block<=300;
    INSERT INTO meta VALUES ('batchFlowV1','1'); UPDATE batch SET summary=json_set(summary, '$.throughMs', NULL)`],
]) {
  test("r5: preserve legacy settlement byte-for-byte when missing " + gap, (t) => {
    const disk = legacyScan(t);
    disk.store.db.exec(sql);
    const row = (s) => s.db.prepare("SELECT id,summary,updated_ms,status FROM batch").get();
    const original = row(disk.store);
    for (const h of [200, 201]) {
      const store = disk.reopen();
      assert.deepEqual(row(store), original, "opening a database must not invalidate a settlement");
      runLab(store, h);
      assertHistory(store);
      assert.deepEqual(row(store), original);
      assert.equal(store.db.prepare("SELECT status FROM batch_rebuild WHERE batch_id=?").get(original.id)?.status, "incomplete");
    }
  });
}

test("r5: interrupted migration leaves the previous settlement and retries its full rebuild", (t) => {
  const disk = legacyScan(t);
  const original = batches(disk.store, "bsc", LAB);
  const store = disk.reopen();
  store.db.exec("CREATE TEMP TRIGGER fail_flow BEFORE INSERT ON batch_flow BEGIN SELECT RAISE(ABORT,'stop migration'); END");
  assert.throws(() => runLab(store, 200), /stop migration/);
  assert.deepEqual(batches(store, "bsc", LAB), original);
  const resumed = disk.reopen();
  runLab(resumed, 201);
  assertHistory(resumed);
  assert.equal(resumed.db.prepare("SELECT COUNT(*) AS n FROM batch_flow").get().n, 2);
});

test("r5: a late origin fill and the earlier settlement also roll back as one unit", (t) => {
  const disk = diskScan(t);
  const { store } = disk, { part1, part2 } = overlappingBatches();
  seed(store, part1.filter((r) => r[0] < atHour(70)));
  runLab(store, 2);
  seed(store, part1.filter((r) => r[0] >= atHour(70)));
  runLab(store, 74, 0.001); // Below the withdrawal threshold but already a source wallet inflow.
  seed(store, part2.slice(0, -1));
  const [first, second] = runLab(store, 82).batches;
  assert.equal(first.summary.moreWithdrawn, 2_000_000);
  assert.equal(second.originTx, null);
  store.setMeta("withdrawalMark:bsc:" + LAB, "4899");
  recordWithdrawals(store, { chain: "bsc", contract: LAB, lookup: lookup(), minTokens: 1, nowMs: atHour(83) });
  store.db.exec(`CREATE TEMP TRIGGER late BEFORE UPDATE OF summary ON batch WHEN OLD.origin_amount=1000000
    BEGIN SELECT RAISE(ROLLBACK, 'late claim interrupted'); END`);
  assert.throws(() => updateBatch(store, second, lookup(), atHour(83)), /late claim interrupted/);
  const resumed = disk.reopen();
  assert.deepEqual(batches(resumed, "bsc", LAB), [first, second]);
  seed(resumed, part2.slice(-1));
  const result = runLab(resumed, 91);
  assert.deepEqual(result.batches, batches(resumed, "bsc", LAB), "return the corrected sibling, not the pre-claim snapshot");
  assert.equal(result.batches[1].id, second.id);
  checkBothBatches(resumed);
});

test("r5: a direct refresh of a fully settled batch cannot erase its returns after ordinary cleanup", (t) => {
  const { store } = diskScan(t);
  seed(store, oldTransfers());
  const [old] = runLab(store, 74).batches;
  pruneHistory(store, 200);
  assert.equal(store.logCount(), 0);
  assert.deepEqual(updateBatch(store, old, lookup(), atHour(200)), old);
  assertHistory(store);
});

test("r5: a migration can remove verified overlapping credits without treating them as missing evidence", (t) => {
  const disk = diskScan(t), { part1, part2 } = overlappingBatches();
  seed(disk.store, [...part1, ...part2]);
  runLab(disk.store, 91);
  // Results written by 63e382b before batch_flow: both owners included the same ordinary inflow.
  disk.store.db.exec(`DROP TABLE batch_flow; DELETE FROM meta WHERE k LIKE 'batchFlowV%';
    UPDATE batch SET summary=json_set(summary,'$.moreWithdrawn',2000000,'$.remaining',2861000) WHERE origin_amount=1000000;
    UPDATE batch SET summary=json_set(summary,'$.otherIn',4000,'$.remaining',1863000) WHERE origin_amount=2000000`);
  // The retained range is now entirely older than seven days. The old age filter would zero all non-leg amounts.
  advance(disk.store, atHour(300));
  const store = disk.reopen();
  runLab(store, 300);
  const expected = [[4_000, 3_000, 0, 861_000], [0, 1_000, 0, 1_859_000]];
  const amounts = (s) => batches(s, "bsc", LAB).map(({ summary: b }) => [b.otherIn, b.toExchange, b.moreWithdrawn, b.remaining]);
  assert.deepEqual(amounts(store), expected);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM batch_rebuild").get().n, 0);
  const reopened = disk.reopen();
  runLab(reopened, 301);
  assert.deepEqual(amounts(reopened), expected);
});

// A label update is independent of the scanner DB. Use the real lookup, including own_db precedence, across reopens.
function upgradeSample(t, h, rows = oldTransfers()) {
  const disk = diskScan(t);
  const labels = new DatabaseSync(":memory:");
  t.after(() => labels.close());
  const read = createLabelLookup(labels);
  const label = (address, role = "exchange_hot") => importProbeLabels(labels, [
    { chain: "bsc", address, label: "New label", role, exchange: "Bybit", source: "own_db" },
  ]);
  const detect = (store, hour) => {
    advance(store, atHour(hour));
    return detectContract(store, { chain: "bsc", contract: LAB, lookup: read, price: 0.1, nowMs: atHour(hour) }).batches[0];
  };
  seed(disk.store, rows);
  const before = detect(disk.store, h);
  // A V1 file already has batch_flow, but has not registered the V2 reconciliation pass.
  disk.store.db.exec("DELETE FROM meta WHERE k LIKE 'batchFlowV%' AND k<>'batchFlowV1'");
  return { ...disk, before, label, read, detect, clear: () => labels.exec("DELETE FROM probe_labels") };
}

const duplicateOuts = (store) => store.db.prepare(`SELECT COUNT(*) AS n FROM batch_flow f JOIN batch_leg l
  ON l.batch_id=f.batch_id AND l.tx=f.tx AND l.log_index=f.log_index`).get().n;
const rebuild = (store) => store.db.prepare("SELECT status FROM batch_rebuild").get()?.status;

for (const role of ["exchange_hot", "dex"]) {
  test("r6: a settled leg survives a new " + role + " label exactly once across migrations", (t) => {
    const sample = upgradeSample(t, 74);
    assertHistory(sample.store);
    const original = pushedAmounts(sample.store, 74);
    sample.label(wallet(0x5000), role);
    for (const h of [91, 92, 93]) {
      const store = sample.reopen();
      if (h === 92) sample.clear();
      if (h === 93) sample.label(wallet(0x5000), role);
      sample.detect(store, h);
      assert.deepEqual(pushedAmounts(store, h), original);
      assertHistory(store);
      assert.equal(duplicateOuts(store), 0);
      assert.equal(rebuild(store), undefined);
    }
  });
}

test("r6: ownership is per log, including two logs of one transaction and a later transfer to the same recipient", (t) => {
  const sample = upgradeSample(t, 6);
  const addr = wallet(0x5000);
  sample.label(addr);
  const store = sample.reopen();
  // Use the same tx as an existing leg but another log index.
  seed(store, [[atHour(1), 200, 2, SRC, addr, 1_200], [atHour(8), 600, 0, SRC, addr, 2_300]]);
  store.db.exec("UPDATE transfer_log SET tx=(SELECT tx FROM batch_leg WHERE block=200) WHERE block=200 AND log_index=2");
  for (const h of [10, 11, 80]) {
    const { summary: s } = sample.detect(store, h);
    assert.deepEqual([s.legs, s.distributed, s.toExchange, s.remaining], [20, 140_000, 6_500, 857_500]);
    assert.equal(duplicateOuts(store), 0);
  }
});

test("r6: an ordinary active refresh also honors stored legs after labels change", (t) => {
  const sample = upgradeSample(t, 6);
  sample.label(wallet(0x5000));
  // No migration queued until reopening.
  const b = sample.detect(sample.store, 8);
  assert.equal(duplicateOuts(sample.store), 0);
  assert.equal(b.summary.remaining, 861_000);
  sample.clear();
  assert.equal(sample.detect(sample.store, 9).summary.remaining, 861_000);
});

for (const prune of [false, true]) {
  test("r6: remove a persisted V2 double debit on a settled batch " + (prune ? "after cleanup" : "with raw logs"), (t) => {
    const sample = upgradeSample(t, 74);
    // Reproduce a V2 file after its old migration already ran and cleared the queue.
    sample.store.setMeta("batchFlowV2", "1");
    sample.store.db.exec(`INSERT INTO batch_flow SELECT 'bsc',tx,log_index,batch_id,'to_exchange',amount,at_ms FROM batch_leg WHERE block=200;
      UPDATE batch SET summary=json_set(summary,'$.toExchange',10000,'$.remaining',854000)`);
    assert.equal(duplicateOuts(sample.store), 1);
    if (prune) pruneHistory(sample.store, 200);
    sample.label(wallet(0x5000));
    for (const h of prune ? [201, 202] : [91, 92]) {
      const store = sample.reopen();
      sample.detect(store, h);
      assert.equal(duplicateOuts(store), 0);
      assertHistory(store);
      assert.equal(rebuild(store), undefined);
    }
  });
}

const nextLeg = () => [atHour(8), 600, 0, SRC, wallet(0x7200), 50_000];

function assertCaughtUp(b) {
  const s = b.summary;
  assert.deepEqual([s.recipients, s.legs, s.distributed, s.remaining], [21, 21, 190_000, 811_000]);
}

test("r6: an inbound label change is not a gap, new legs, unlabelling and settlement survive reopening", (t) => {
  const sample = upgradeSample(t, 6);
  sample.label(wallet(0x7100));
  const store = sample.reopen();
  const first = sample.detect(store, 7).summary;
  assert.deepEqual([first.moreWithdrawn, first.otherIn, first.remaining], [4_000, 0, 861_000]);
  assert.equal(rebuild(store), undefined);
  seed(store, [nextLeg()]);
  const b = sample.detect(store, 10);
  assertCaughtUp(b);
  assert.deepEqual(pushedAmounts(store, 10)[0].slice(1), [1_000_000, 21, 190_000, 4_000, 0, 3_000, 811_000]);
  sample.clear();
  const resumed = sample.reopen();
  const restored = sample.detect(resumed, 11);
  assertCaughtUp(restored);
  assert.equal(restored.summary.otherIn, 4_000);
  assert.equal(restored.summary.moreWithdrawn, 0);
  assert.equal(sample.detect(resumed, 72).status, "active");
  assert.equal(sample.detect(resumed, 73).status, "closed");
  for (const h of [144, 145, 200]) {
    assertCaughtUp(sample.detect(resumed, h));
    assert.equal(pushedAmounts(resumed, h).length, h <= 144 ? 1 : 0);
  }
});

test("r6: a V2 incomplete batch resumes even when the contract mark already passed the new transfer", (t) => {
  const sample = upgradeSample(t, 6);
  sample.store.setMeta("batchFlowV2", "1");
  sample.store.db.exec("INSERT INTO batch_rebuild SELECT id,'incomplete' FROM batch");
  seed(sample.store, [nextLeg()]);
  advance(sample.store, atHour(10));
  sample.store.setMeta("batchMark:bsc:" + LAB, String(sample.store.cursor("bsc").block));
  sample.label(wallet(0x7100));
  const store = sample.reopen();
  assertCaughtUp(detectContract(store, { chain: "bsc", contract: LAB, lookup: sample.read, price: 0.1, nowMs: atHour(10) }).batches[0]);
  assert.equal(rebuild(store), undefined);
  sample.clear();
  const b = sample.detect(sample.reopen(), 200);
  assertCaughtUp(b);
  assert.equal(b.status, "closed");
});

test("r6: a recipient return changing class is still the same evidence, including several kinds per wallet", (t) => {
  const other = wallet(0x7300);
  const sample = upgradeSample(t, 6, [...oldTransfers(), [atHour(5), 510, 0, wallet(0x5000), other, 200]]);
  sample.label(other);
  const store = sample.reopen();
  const s = sample.detect(store, 7).summary;
  assert.equal(rebuild(store), undefined);
  assert.deepEqual(s.followUps.exchange_return, { amount: 700, transfers: 2, recipients: 1 });
  assert.equal(s.followUps.secondary_transfer.amount, 0);
});

test("r6: a relabelled non-leg outflow and recipient return can change class", (t) => {
  const sample = upgradeSample(t, 6);
  sample.label(OKX, "dex");
  const store = sample.reopen();
  const s = sample.detect(store, 7).summary;
  assert.equal(rebuild(store), undefined);
  assert.deepEqual([s.toExchange, s.otherOut, s.remaining], [0, 3_000, 861_000]);
  assert.equal(s.followUps.swap.amount, 500);
});

test("r6: the payload expires by chain time even if detection failed before closing a stale active row", (t) => {
  const sample = upgradeSample(t, 6);
  const store = sample.reopen();
  advance(store, atHour(144));
  assert.equal(pushedAmounts(store, 500).length, 1, "wall time does not expire a lagging chain");
  advance(store, atHour(144) + 1);
  assert.equal(pushedAmounts(store, 500).length, 0);
});

test("r6: a real pruned prefix protects totals, exits the payload and resumes from retained evidence", (t) => {
  const sample = upgradeSample(t, 6);
  seed(sample.store, [nextLeg()]);
  pruneHistory(sample.store, 200);
  assert.equal(sample.store.logCount("bsc"), 1);
  for (const h of [200, 201, 500]) {
    const store = sample.reopen();
    const b = sample.detect(store, h);
    assert.equal(rebuild(store), "incomplete");
    assert.deepEqual(b.summary, sample.before.summary);
    assert.deepEqual(pushedAmounts(store, h), []);
    assert.equal(b.status, "closed");
    pruneHistory(store, h);
    assert.equal(store.logCount("bsc"), 1, "the unbooked transfer remains recoverable");
  }
  const store = sample.reopen();
  seed(store, oldTransfers());
  const recovered = sample.detect(store, 501);
  assertCaughtUp(recovered);
  assert.equal(recovered.status, "closed");
  assert.equal(rebuild(store), undefined);
  assert.deepEqual(pushedAmounts(store, 501), []);
  pruneHistory(store, 502);
  assert.equal(store.logCount("bsc"), 0);
});

test("r6: pruning keeps the unresolved batch and new recipient returns, not unrelated or out-of-window logs", (t) => {
  const sample = upgradeSample(t, 6);
  sample.store.db.exec("DELETE FROM transfer_log WHERE block=300");
  const store = sample.reopen();
  const gap = sample.detect(store, 7);
  assert.equal(rebuild(store), "incomplete");
  assert.deepEqual(gap.summary, sample.before.summary);
  seed(store, [nextLeg(), [atHour(9), 601, 0, wallet(0x7200), OKX, 100],
    [atHour(10), 602, 0, wallet(0x7900), wallet(0x7901), 200], [atHour(150), 610, 0, SRC, OKX, 1_500]]);
  sample.detect(store, 500);
  pruneHistory(store, 500);
  assert.equal(store.logCount(), 25);
  assert.deepEqual(Array.from(store.logsBetween("bsc", LAB, 501, 610), (l) => l.blockNumber), [600, 601]);
  seed(store, [oldTransfers().find((row) => row[1] === 300)]);
  const resumed = sample.reopen();
  const b = sample.detect(resumed, 501);
  assertCaughtUp(b);
  assert.equal(b.summary.followUps.exchange_return.amount, 600);
  assert.equal(rebuild(resumed), undefined);
});

test("r6: a newly labelled leg cannot cover a missing outflow in a pre-flow settlement", (t) => {
  const sample = upgradeSample(t, 74);
  sample.store.db.exec("DROP TABLE batch_flow; DELETE FROM transfer_log WHERE block=400; DELETE FROM meta WHERE k='batchFlowV1'");
  sample.label(wallet(0x5000));
  const store = sample.reopen();
  assert.deepEqual(sample.detect(store, 91), sample.before);
  assert.equal(rebuild(store), "incomplete");
  assert.equal(duplicateOuts(store), 0);
});

test("r6: removing and restoring a label cannot charge a converted leg twice", (t) => {
  const sample = upgradeSample(t, 6);
  sample.label(OKX, "unknown");
  const store = sample.reopen();
  for (const h of [7, 10, 80]) {
    if (h === 10) sample.clear();
    const { summary: s } = sample.detect(store, h);
    assert.deepEqual([s.distributed, s.toExchange, s.remaining], [143_000, 0, 861_000]);
    assert.equal(rebuild(store), undefined);
    assert.equal(duplicateOuts(store), 0);
  }
});

test("r6: a failed V2 correction leaves both ledgers intact for the next attempt", (t) => {
  const sample = upgradeSample(t, 74);
  sample.store.setMeta("batchFlowV2", "1");
  sample.store.db.exec(`INSERT INTO batch_flow SELECT 'bsc',tx,log_index,batch_id,'other_out',amount,at_ms FROM batch_leg WHERE block=200;
    UPDATE batch SET summary=json_set(summary,'$.otherOut',7000,'$.remaining',854000)`);
  const store = sample.reopen();
  const old = batches(store, "bsc", LAB);
  store.db.exec("CREATE TEMP TRIGGER stop AFTER UPDATE OF summary ON batch BEGIN SELECT RAISE(ABORT,'interrupted correction'); END");
  assert.throws(() => sample.detect(store, 91), /interrupted correction/);
  assert.deepEqual(batches(store, "bsc", LAB), old);
  assert.equal(duplicateOuts(store), 1);
  const resumed = sample.reopen();
  sample.detect(resumed, 92);
  assertHistory(resumed);
  assert.equal(duplicateOuts(resumed), 0);
});

test("r6: a real gap closes on time and an interrupted retry does not consume its checkpoint", (t) => {
  const sample = upgradeSample(t, 6);
  sample.store.db.exec("DELETE FROM transfer_log WHERE block=300");
  const store = sample.reopen();
  seed(store, [nextLeg()]);
  assert.equal(sample.detect(store, 72).status, "active");
  assert.equal(sample.detect(store, 73).status, "closed");
  assert.equal(pushedAmounts(store, 73).length, 1);
  assert.deepEqual(sample.detect(store, 145).summary, sample.before.summary);
  assert.deepEqual(pushedAmounts(store, 145), []);
  seed(store, oldTransfers());
  store.db.exec("CREATE TEMP TRIGGER stop AFTER INSERT ON batch_leg WHEN NEW.amount=50000 BEGIN SELECT RAISE(ABORT,'interrupted retry'); END");
  assert.throws(() => sample.detect(store, 146), /interrupted retry/);
  assert.equal(rebuild(store), "incomplete");
  assert.deepEqual(batches(store, "bsc", LAB)[0].summary, sample.before.summary);
  const resumed = sample.reopen();
  assertCaughtUp(sample.detect(resumed, 147));
  assert.equal(rebuild(resumed), undefined);
  assert.deepEqual(pushedAmounts(resumed, 147), []);
});

test("r6: a pending evidence retry cannot re-register expired wallets for tracking", (t) => {
  const sample = upgradeSample(t, 6);
  sample.store.db.exec("DELETE FROM transfer_log WHERE block=300");
  const store = sample.reopen();
  const waiting = sample.detect(store, 7);
  assert.equal(registerSubwallets(store, [waiting], store.chainNow("bsc")), 20);
  const expired = sample.detect(store, 500);
  pruneHistory(store, 500);
  assert.equal(rebuild(store), "incomplete");
  assert.equal(store.subwallets(expired.id).length, 0);
  assert.equal(registerSubwallets(store, [expired], store.chainNow("bsc")), 0);
  assert.equal(store.subwalletEvent(expired.id), null);
});

const labPayload = (store, h) => buildPushPayload(store, meterFor(store, quietEnv, () => atHour(h)), quietEnv, atHour(h));

test("accuracy: interrupted V1 ledger has a different 7000 debit than the committed summary", (t) => {
  const rows = oldTransfers().filter(r => r[1] !== 300);
  rows.find(r => r[1] === 400)[5] = 7000;
  const sample = upgradeSample(t, 6, rows);
  sample.label(wallet(0x5000));
  sample.store.db.exec(`DELETE FROM batch_flow;
    INSERT INTO batch_flow SELECT 'bsc',tx,log_index,batch_id,'to_exchange',amount,at_ms FROM batch_leg WHERE block=200`);
  pruneHistory(sample.store, 168.5);
  for (const h of [169, 200]) {
    const store = sample.reopen();
    const b = sample.detect(store, h);
    assert.equal(rebuild(store), "incomplete");
    assert.deepEqual([b.summary.toExchange, b.summary.remaining], [7000, 853000]);
  }
  const store = sample.reopen();
  seed(store, [rows[0]]);
  assert.equal(sample.detect(store, 201).summary.remaining, 853000);
  assert.equal(rebuild(store), undefined);
  assert.equal(duplicateOuts(store), 0);
});

test("accuracy: another batch's other_in cannot unpin a pending recipient's return", (t) => {
  const b = wallet(0x7200);
  const sample = upgradeSample(t, 6, [...oldTransfers(), [atHour(5), 510, 0, OKX, b, 1_000_000],
    ...dispersal(atHour(5.1), b, 0x8000, 520)]);
  seed(sample.store, [nextLeg(), [atHour(9), 601, 0, b, OKX, 100]]);
  pruneHistory(sample.store, 168.5);
  const store = sample.reopen();
  sample.detect(store, 200);
  assert.equal(store.db.prepare("SELECT kind FROM batch_flow WHERE amount=50000").get().kind, "other_in");
  pruneHistory(store, 200);
  seed(store, [oldTransfers()[0]]);
  const a = sample.detect(store, 201);
  assertCaughtUp(a);
  assert.equal(a.summary.followUps.exchange_return.amount, 600);
  assert.equal(rebuild(store), undefined);
  assert.equal(sample.detect(sample.reopen(), 202).summary.followUps.exchange_return.amount, 600);
});

test("accuracy: 207000 wallet outflow is bounded by one 7000 share", (t) => {
  const { store } = diskScan(t);
  const a = wallet(0x5000);
  seed(store, [...dispersal(atHour(1)), [atHour(2), 301, 0, wallet(77), a, 200000],
    [atHour(3), 302, 0, a, wallet(78), 207000]]);
  runLab(store, 4);
  const { facts: f } = labPayload(store, 4).events[0];
  assert.deepEqual([f.distributed, f.walletTotalOut, f.walletSecondaryAmount, f.secondaryAmount, f.attributionUncertain],
    [140000, 207000, 207000, 7000, true]);
});

test("accuracy: all four destinations share a chronological balance and future legs do not fund past debits", (t) => {
  const a = wallet(0x5000), dex = wallet(0x8888);
  const sample = upgradeSample(t, 1.5, dispersal(atHour(1)));
  sample.label(dex, "dex");
  seed(sample.store, [[atHour(2), 300, 0, a, OKX, 2000], [atHour(2), 300, 1, a, dex, 3000],
    [atHour(2), 300, 2, a, wallet(78), 5000], [atHour(2), 300, 3, a, SRC, 4000],
    [atHour(3), 310, 0, SRC, a, 900], [atHour(3), 310, 1, a, SRC, 900]]);
  sample.detect(sample.store, 4);
  const f = labPayload(sample.store, 4).events[0].facts;
  assert.deepEqual([f.exchangeAmount, f.swapAmount, f.secondaryAmount, f.backToSource, f.walletTotalOut],
    [2000, 3000, 2000, 900, 14900]);
});

test("accuracy: first qualifying scan, chain time and HK receipt survive refresh and replay", (t) => {
  const disk = diskScan(t);
  seed(disk.store, oldTransfers());
  disk.store.setMeta("backfillThrough:bsc", "500");
  runLab(disk.store, 6);
  const first = labPayload(disk.store, 7);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  applyOnchainIngest(db, JSON.stringify(first), atHour(8));
  const store = disk.reopen();
  runLab(store, 9);
  const second = labPayload(store, 10);
  second.events[0].firstReceivedMs = 1;
  applyOnchainIngest(db, JSON.stringify(second), atHour(11));
  applyOnchainIngest(db, JSON.stringify(first), atHour(12));
  const [e] = readOnchainSnapshot(db, atHour(12)).events;
  assert.deepEqual([e.firstSeenMs, e.firstDetectedMs, e.firstReceivedMs, e.historicalBackfill], [T0, atHour(6), atHour(8), true]);
});

test("accuracy: a Safe episode qualifies only once a second Safe is recognized", (t) => {
  const disk = diskScan(t);
  const owners = [wallet(0xa1), wallet(0xb2)];
  safeWithdrawal(disk.store, { at: T0, block: 100, to: wallet(100), owners });
  advance(disk.store, atHour(1));
  assert.equal(labPayload(disk.store, 1).events.length, 0);
  safeWithdrawal(disk.store, { at: atHour(2), block: 200, to: wallet(101), owners });
  advance(disk.store, atHour(2));
  const [c] = contractClusters(disk.store, "bsc", LAB, atHour(2), atHour(3));
  const [e] = labPayload(disk.reopen(), 4).events;
  assert.deepEqual([e.id, e.firstSeenMs, e.firstDetectedMs, e.historicalBackfill], [c.id, T0, atHour(3), false]);
});

test("accuracy: phase one immediately picks up 292 splits by exact origin and discards cached AI", (t) => {
  const { store } = diskScan(t);
  const probe = openProbeStore(":memory:");
  t.after(() => probe.close());
  seed(store, [[T0, 100, 0, OKX, SRC, 9_518_000],
    ...Array.from({ length: 292 }, (_, i) => [atHour(1), 200 + i, 1, SRC, wallet(0x5000 + i), 5000])]);
  runLab(store, 2);
  const trace = traceTransfers("bsc", store.logs("bsc", LAB, T0), lookup());
  const card = buildProbeCase({ symbol: "LAB", chain: "bsc", contract: LAB, trigger: "running", nowMs: atHour(2),
    openedAtMs: T0, price: 1, change24hPct: 0, totalSupply: null, closes: [[T0, 1]], trace, hlPosition: null,
    positioning: { oiChange24hPct: null, retailLongShort: null, retailLongShortBefore: null, topLongShort: null } });
  probe.open({ ...card, perp: "LABUSDT" });
  probe.saveCard(card.id, { ...card, verdict: "偏囤币信号", verdictSource: "minimax" }, []);
  const read = () => readProbeSnapshot(atHour(5), probe).cases[0];
  const p = labPayload(store, 3), [event] = p.events;
  const wrong = [{ chain: "base" }, { contract: BTW }, { facts: { ...event.facts, originLog: 1 } },
    { facts: { ...event.facts, originTx: "other" } }];
  applyOnchainIngest(probe.db, JSON.stringify({ ...p, events: wrong.map((w, i) => ({ ...event, ...w, id: "decoy-" + i })) }), atHour(3));
  assert.equal(read().dispersals, undefined);
  applyOnchainIngest(probe.db, JSON.stringify(labPayload(store, 4)), atHour(4));
  const updated = read();
  assert.equal(updated.id, card.id);
  assert.doesNotMatch(JSON.stringify(updated), /提币新地址|囤币/);
  assert.match(updated.verdict, /146 万.*805\.8 万/);
  assert.deepEqual([updated.amountTokens, updated.amountUsd, shouldPush(updated)], [9518000, 9518000, false]);
  const [d] = updated.dispersals;
  assert.deepEqual([d.eventId, d.distributed, d.remaining, d.recipients], [event.id, 1460000, 8058000, 292]);
  assert.doesNotMatch(card.verdict, /囤币/);
});

async function modelRounds() {
  const { cycles, real, u, token, tr } = await import("./altcoin-probe-test-fixtures.mjs");
  const origin = tr(real, u, 1, 9_518_000);
  const prepare = recipients => (db, nowMs) => {
    const distributed = recipients * 5000;
    const event = { id: "stable-leg-id", kind: "dispersal", chain: origin.chain, contract: token, symbol: "DEMO",
      firstSeenMs: origin.atMs, updatedMs: nowMs, headline: "批量分发",
      facts: { originTx: origin.tx, originLog: origin.logIndex, source: u, distributed, recipients, remaining: origin.amount - distributed } };
    const p = { v: 1, batchId: "demo-" + nowMs, generatedAtMs: nowMs, events: [event], profiles: [],
      status: { chains: [], usage: {}, coverage: [] } };
    assert.equal(applyOnchainIngest(db, JSON.stringify(p), nowMs).status, 200);
  };
  const round = (verdict, n) => ({ txs: [origin], prepare: n ? prepare(n) : undefined,
    model: { verdict, why: ["依据一", "依据二"], next: ["去向", "余额"] } });
  return { cycles, round };
}

test("accuracy: AI cache follows evidence on the same event id, with no withdrawal notification", async () => {
  const { cycles, round } = await modelRounds();
  const [a, b, c, d] = await cycles([round("已观察到提币"), round("已分发146万，余805.8万", 292),
    round("不应调用"), round("偏囤币信号", 500)]);
  assert.equal(a.card.verdictSource, "minimax");
  assert.match(b.prompts[0], /"distributed":1460000/);
  assert.match(b.prompts[0], /"remaining":8058000/);
  assert.equal(b.card.verdict, c.card.verdict);
  assert.deepEqual(c.prompts, []);
  assert.equal(d.card.verdictSource, "rule");
  assert.match(d.card.verdict, /250 万.*701\.8 万/);
  assert.equal(d.card.dispersals[0].eventId, b.card.dispersals[0].eventId);
  assert.equal(d.events.length, 0);
});

test("accuracy: the qualifying leg distinguishes the startup backfill from the next live span", async (t) => {
  const { store } = diskScan(t);
  const b = wallet(0x8199);
  const n = node({ head: 330, t0: T0, logs: [
    ...dispersal(T0).map(([, ...r]) => transfer(...r)),
    ...dispersal(T0, b, 0x9000, 282).map(([, ...r]) => transfer(...r)),
  ] });
  await scanOnce(store, n, quietEnv, { nowMs: atHour(1) });
  const detect = h => detectContract(store, { chain: "bsc", contract: LAB, lookup: lookup(), price: 1, nowMs: atHour(h) });
  detect(1);
  n.state.head = 332;
  await scanOnce(store, n, quietEnv, { nowMs: atHour(2) });
  detect(2);
  const events = labPayload(store, 3).events;
  assert.deepEqual(events.map(e => [e.facts.source, e.historicalBackfill, e.firstDetectedMs]).sort(),
    [[SRC, true, atHour(1)], [b, false, atHour(2)]].sort());
});

test("accuracy: mixed receipts remain uncertain even when a small debit fits the batch", (t) => {
  const { store } = diskScan(t);
  const r = wallet(0x5000);
  seed(store, [...dispersal(atHour(1)), [atHour(2), 300, 0, wallet(0xacdc), r, 200000],
    [atHour(3), 301, 0, r, OKX, 100]]);
  runLab(store, 4);
  const { facts: f } = labPayload(store, 4).events[0];
  assert.deepEqual([f.walletTotalOut, f.attributableTotalUpper, f.exchangeAmount, f.attributionUncertain], [100, 100, 100, true]);
});

test("accuracy: an out-of-order HK receipt never rolls back the snapshot or loses the receipt time", (t) => {
  const { store } = diskScan(t);
  seed(store, oldTransfers());
  runLab(store, 6);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  applyOnchainIngest(db, JSON.stringify({ ...labPayload(store, 8), events: [] }), atHour(8));
  const late = applyOnchainIngest(db, JSON.stringify(labPayload(store, 7)), atHour(9));
  assert.equal(late.body.stale, true);
  assert.deepEqual(readOnchainSnapshot(db, atHour(9)).events, []);
  applyOnchainIngest(db, JSON.stringify(labPayload(store, 10)), atHour(11));
  assert.equal(readOnchainSnapshot(db, atHour(11)).events[0].firstReceivedMs, atHour(9));
});

for (const late of [false, true]) {
  test("review55 B1: prior funds survive pruning and restart " + (late ? "before" : "after") + " the first debit", (t) => {
    const disk = diskScan(t);
    const recipient = wallet(0x5000);
    const debit = [atHour(late ? 21 : 3), 500, 0, recipient, OKX, 100];
    seed(disk.store, [[atHour(-150), 90, 0, wallet(0x7000), recipient, 200_000],
      ...dispersal(atHour(1)), ...(late ? [] : [debit])]);
    for (const h of [4, 20]) {
      runLab(disk.store, h);
      const f = labPayload(disk.store, h).events[0].facts;
      assert.equal(f.attributionUncertain, !late);
      assert.equal(f.freshRecipients, 19);
    }
    pruneHistory(disk.store, 20);
    assert.equal(Array.from(disk.store.logsBetween("bsc", LAB, -1, 90)).length, 0);
    for (const h of [21, 74, 75]) {
      const store = disk.reopen();
      if (h === 21 && late) seed(store, [debit]);
      runLab(store, h);
      const f = labPayload(store, h).events[0].facts;
      assert.deepEqual([f.attributionUncertain, f.walletTotalOut, f.attributableTotalUpper, f.freshRecipients],
        [true, 100, 100, 19]);
    }
  });
}

test("review55 B2: waiting for price preserves the live span between two backfills", async (t) => {
  const disk = diskScan(t);
  const labelDb = new DatabaseSync(":memory:");
  t.after(() => labelDb.close());
  const historical = wallet(0xb111), catchup = wallet(0xb222);
  const n = node({ head: 330, t0: T0, logs: [
    ...dispersal(T0, historical, 0x6000, 100), ...dispersal(T0, SRC, 0x7000, 282),
    ...dispersal(T0, catchup, 0x8000, 303),
  ].map(([, ...r]) => transfer(...r)) });
  for (const [hour, head, from, to] of [[1, 330, 0, 300], [2, 332, 301, 302], [3, 5332, 303, 5302]]) {
    n.state.head = head;
    const store = disk.reopen();
    const tick = await scanAndDetect({ chain: "bsc", store, labelDb, env: quietEnv, fetchImpl: n.fetchImpl,
      meter: meterFor(store), nowMs: atHour(hour), prices: hour === 3 ? { LAB: 1 } : {} });
    assert.deepEqual([tick.result.fromBlock, tick.result.toBlock], [from, to]);
  }
  const events = labPayload(disk.reopen(), 4).events;
  assert.deepEqual(events.map(e => [e.facts.source, e.firstDetectedMs, e.historicalBackfill]).sort(),
    [[historical, atHour(3), true], [SRC, atHour(3), false], [catchup, atHour(3), true]].sort());
});

test("review55 B3: reject double-counted withdrawal in model text without caching it", async () => {
  const { cycles, round } = await modelRounds();
  const badWhy = round("观察去向");
  badWhy.model.why[0] = "共提币10,978,000枚";
  const badNext = round("观察去向");
  badNext.model.next[1] = "继续关注提币１４６万枚";
  const [a, b, c, d, e, f] = await cycles([
    round("提币"), round("合计提币1097.8万枚", 292), badWhy, badNext,
    round("已观察到拆分"), round("不应调用"),
  ]);
  assert.equal(a.card.amountTokens, 9518000);
  for (const item of [b, c, d]) {
    assert.equal(item.prompts.length, 1);
    assert.equal(item.card.verdictSource, "rule");
    assert.match(item.card.verdict, /146 万.*805\.8 万/);
    assert.doesNotMatch(JSON.stringify(item.card), /1097\.8|10,978,000|１４６/);
  }
  assert.equal(e.prompts.length, 1);
  assert.equal(e.card.verdictSource, "minimax");
  assert.deepEqual(f.prompts, []);
  assert.equal(f.events.length, 0);
});

test("review55 B3: discard a conflicting saved model result before the next worker run", async (t) => {
  const { cycles, round } = await modelRounds();
  const [result] = await cycles([round("已观察到拆分", 292)]);
  const store = openProbeStore(":memory:");
  t.after(() => store.close());
  const card = result.card;
  store.open({ ...card, perp: "DEMOUSDT" });
  store.saveCard(card.id, { ...card, verdict: "合计提币1097.8万枚", verdictEvidence: "legacy" }, []);
  const [read] = readProbeSnapshot(card.updatedAtMs, store).cases;
  assert.equal(read.verdictSource, "rule");
  assert.match(read.verdict, /146 万.*805\.8 万/);
  assert.equal(store.openCases(card.updatedAtMs)[0].verdictEvidence, undefined);
});

test("hot sender: 200,000 transfers inside 6h, threshold reached on the final log", (t) => {
  const { store } = diskScan(t);
  // Generate on disk, so the test itself never holds the history in JS. Even the first leg must be preserved.
  store.db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<199999)
    INSERT INTO transfer_log (chain, tx, log_index, contract, block, block_hash, tx_index, at_ms, at_exact, decimals,
      from_addr, to_addr, raw, amount)
    SELECT 'bsc', printf('0x%064x',n), n%10, ?, 100+n/10, '', 0, ?+(n/10)*450, 1, 18, ?,
      printf('0x%040x', 8192+CASE WHEN n=199999 THEN 19 ELSE n%19 END), '1000000000000000000', 1 FROM seq`)
    .run(LAB, T0, SRC);
  const atMs = T0 + 19_999 * 450;
  store.commitSpan("bsc", [], { block: 20_099, hash: null, atMs, atExact: true }, atMs);
  const result = detectContract(store, { chain: "bsc", contract: LAB, lookup: () => null, price: 1, nowMs: atMs });
  assert.equal(result.opened, 1);
  const [b] = result.batches;
  assert.equal(b.startBlock, 100);
  assert.equal(b.summary.recipients, 20);
  assert.equal(b.summary.legs, 200_000);
  assert.equal(b.summary.distributed, 200_000);
  assert.equal(b.summary.lastLegMs, atMs);
  assert.equal(store.meta("batchMark:bsc:" + LAB), "20099");
});

test("block checkpoints: a failed second range resumes on disk with a 6h window crossing the boundary", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  const first = dispersal(T0 + H, SRC, 0x2000, 100);
  const second = dispersal(T0 + 2 * H, wallet(0xcafe), 0x3000, 32_090);
  seed(store, [...first, ...second]);
  const key = "batchMark:bsc:" + LAB;
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta
    WHEN NEW.k='${key}' AND CAST(NEW.v AS INTEGER)>32099 BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
  assert.throws(() => runLab(store, 3), /test interruption/);
  const resumed = disk.reopen();
  assert.equal(resumed.meta(key), "32099");
  assert.deepEqual(batches(resumed, "bsc", LAB).map((b) => b.summary.legs), [20]);
  const result = runLab(resumed, 3);
  assert.equal(result.opened, 1);
  assert.deepEqual(result.batches.map((b) => b.summary.legs), [20, 20]);
  assert.equal(resumed.meta(key), String(resumed.cursor("bsc").block));
});

test("withdrawal and profile checkpoints commit only complete blocks and resume without counting twice", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  seed(store, [[T0, 100, 0, OKX, SRC, 200_000], [T0, 100, 1, OKX, SRC, 300_000], [T0 + H, 50_000, 0, OKX, SRC, 400_000]]);
  const L = lookup();
  const record = (s) => recordWithdrawals(s, { chain: "bsc", contract: LAB, lookup: L, minTokens: 1, nowMs: T0 + H });
  store.db.exec("CREATE TEMP TRIGGER interrupted BEFORE INSERT ON withdrawal WHEN NEW.block=50000 BEGIN SELECT RAISE(ABORT, 'test interruption'); END");
  assert.throws(() => record(store), /test interruption/);
  const resumed = disk.reopen();
  assert.equal(resumed.meta("withdrawalMark:bsc:" + LAB), "32099");
  assert.equal(resumed.db.prepare("SELECT count(*) AS n FROM withdrawal").get().n, 2);
  assert.equal(record(resumed).added, 1);
  resumed.focus("bsc", LAB, SRC, "test", null, T0);
  resumed.db.exec("CREATE TEMP TRIGGER failProfile BEFORE INSERT ON profile_daily WHEN NEW.in_amt=400000 BEGIN SELECT RAISE(ABORT, 'test interruption'); END");
  assert.throws(() => updateProfiles(resumed, "bsc", LAB, L), /test interruption/);
  const again = disk.reopen();
  assert.equal(again.meta("profileBlock:bsc:" + LAB), "32099");
  assert.equal(updateProfiles(again, "bsc", LAB, L).applied, 1);
  assert.equal(again.profileDays("bsc", LAB, SRC).reduce((sum, day) => sum + day.inAmt, 0), 900_000);
});

test("checkpoint restart keeps the rejected pool window and still finds the next distribution", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  const deposits = Array.from({ length: 4 }, (_, i) => [T0 - 71 * H, 100, i, wallet(0x8100 + i), SRC, 5_000]);
  // At 4h these counterparties are older than 72h. Without the rejected 0..6h window a restart
  // would combine the 19 legs at 4h with the one at 8h and open a spurious batch.
  seed(store, [...deposits, ...dispersal(T0), ...dispersal(T0 + 4 * H, SRC, 0x6000, 300).slice(0, 19),
    [T0 + 8 * H, 40_000, 0, SRC, wallet(0x7000), 123], ...dispersal(T0 + 16 * H, SRC, 0x9000, 40_100)]);
  store.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON meta WHEN NEW.k='batchMark:bsc:${LAB}'
    AND CAST(NEW.v AS INTEGER)>32099 BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
  assert.throws(() => runLab(store, 17), /test interruption/);
  const resumed = disk.reopen();
  const result = runLab(resumed, 17);
  assert.deepEqual(result.batches.map((b) => [b.startBlock, b.summary.legs]), [[40_100, 20]]);
  assert.equal(resumed.meta("batchRejected:bsc:" + LAB), "[]");
});

test("outgoing iterator bounds chain time inclusively and orders senders across the former 500-address split", () => {
  const store = openScanStore(":memory:");
  const addresses = Array.from({ length: 501 }, (_, i) => wallet(0x8000 + i));
  seed(store, [[T0 - 1, 1, 0, addresses[0], SRC, 1], [T0, 2, 1, addresses[500], SRC, 2],
    [T0, 2, 2, addresses[0], SRC, 3], [T0 + H, 3, 0, addresses[1], SRC, 4], [T0 + H + 1, 4, 0, addresses[1], SRC, 5]]);
  const rows = store.logsFrom("bsc", LAB, addresses, { afterBlock: -1, fromMs: T0, toMs: T0 + H });
  assert.deepEqual(Array.from(rows, (r) => r.amount), [2, 3, 4]);
  store.close();
});

test("a price gap after a partial withdrawal commit cannot reopen a rejected pool window", (t) => {
  // At 0h four inbound counterparties disqualify 0..6h. At +4h all four have aged out.
  // Dropping the exclusion at the withdrawal checkpoint lets 19 recipients at +4h join one at +8h.
  const send = (block, hour, to, n) => Array.from({ length: n }, (_, i) => [atHour(hour), block, i, SRC, wallet(to + i), 1]);
  const rows = [
    ...Array.from({ length: 4 }, (_, i) => [atHour(-71), 100 + i, 0, wallet(1000 + i), SRC, 1]),
    ...send(568_100, 0, 2000, 20), ...send(600_099, 4, 3000, 19), ...send(632_100, 8, 4000, 1),
  ];
  const input = { chain: "bsc", contract: LAB, lookup: () => null, price: 1, nowMs: atHour(8) };
  for (const [interrupt, missing] of [[false, false], [true, false], [true, true]]) {
    const disk = diskScan(t);
    let store = disk.store;
    seed(store, rows);
    if (interrupt) {
      store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta
        WHEN NEW.k='withdrawalMark:bsc:${LAB}' AND CAST(NEW.v AS INTEGER)>600099
        BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`);
      assert.throws(() => detectContract(store, input), /simulated interruption/);
      store = disk.reopen();
      assert.equal(store.meta("withdrawalMark:bsc:" + LAB), "600099");
    }
    if (missing) {
      const waiting = detectContract(store, { ...input, price: null });
      assert.equal(waiting.waitingForPrice, true);
      assert.deepEqual(waiting.batches, []);
      store = disk.reopen();
    }
    assert.deepEqual(detectContract(store, input).batches.map((b) => [b.startBlock, b.summary.legs]), []);
    assert.equal(store.meta("batchMark:bsc:" + LAB), "632100");
    assert.equal(store.meta("withdrawalMark:bsc:" + LAB), "632100");
    seed(store, send(696_100, 16, 5000, 20));
    const next = detectContract(store, { ...input, nowMs: atHour(16) });
    assert.deepEqual(next.batches.map((b) => [b.startBlock, b.summary.legs]), [[696_100, 20]]);
  }
});

test("pruning between batch checkpoints cannot erase the start of a pending 6h window", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  seed(store, [[atHour(-10), 10, 0, wallet(1), wallet(2), 1]]);
  runLab(store, -9);
  const early = dispersal(T0, SRC, 0x2000, 100).slice(0, 19);
  seed(store, [...early, [atHour(4), 32_100, 0, wallet(4), wallet(5), 1],
    [atHour(6), 64_100, 0, SRC, wallet(0x3000), 7_000]]);
  // The profile can already be current after a long price gap. Two batch ranges commit, then the third fails.
  runLab(store, 200, null);
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta WHEN NEW.k='batchMark:bsc:${LAB}'
    AND CAST(NEW.v AS INTEGER)>64099 BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
  assert.throws(() => runLab(store, 200), /test interruption/);
  const resumed = disk.reopen();
  assert.equal(resumed.meta("batchMark:bsc:" + LAB), "64099");
  pruneHistory(resumed, 200);
  assert.equal(resumed.db.prepare("SELECT COUNT(*) AS n FROM transfer_log WHERE block=10").get().n, 0);
  const result = runLab(resumed, 200);
  assert.deepEqual(result.batches.map((b) => [b.startBlock, b.summary.legs]), [[100, 20]]);
  pruneHistory(resumed, 201);
  assert.equal(resumed.logCount("bsc"), 0, "release the replay history after reaching the head");
});

test("interrupted backfill and profile mark writes never duplicate flows when the focus set grows", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  const L = lookup();
  const other = wallet(0x8123);
  seed(store, [[T0, 100, 0, SRC, other, 5], [atHour(5), 40_000, 0, other, SRC, 7]]);
  store.focus("bsc", LAB, SRC, "test", null, T0);
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta WHEN NEW.k='profileBlock:bsc:${LAB}'
    AND CAST(NEW.v AS INTEGER)>32099 BEGIN SELECT RAISE(ABORT, 'profile interruption'); END`);
  assert.throws(() => updateProfiles(store, "bsc", LAB, L), /profile interruption/);
  const resumed = disk.reopen();
  resumed.focus("bsc", LAB, other, "test", null, atHour(5));
  resumed.db.exec("CREATE TEMP TRIGGER interrupted BEFORE UPDATE OF backfilled ON focus_addr BEGIN SELECT RAISE(ABORT, 'backfill interruption'); END");
  assert.throws(() => updateProfiles(resumed, "bsc", LAB, L), /backfill interruption/);
  const again = disk.reopen();
  assert.equal(again.profileDays("bsc", LAB, other).length, 0);
  assert.equal(updateProfiles(again, "bsc", LAB, L).applied, 3);
  assert.equal(updateProfiles(again, "bsc", LAB, L).applied, 0);
  for (const [address, incoming, outgoing] of [[SRC, 7, 5], [other, 5, 7]]) {
    const days = again.profileDays("bsc", LAB, address);
    assert.equal(days.reduce((n, d) => n + d.inAmt, 0), incoming);
    assert.equal(days.reduce((n, d) => n + d.outAmt, 0), outgoing);
  }
});

test("repeated restarts and a moving head commit withdrawal queues and batch origins only once", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  const second = wallet(0x8abc);
  seed(store, [[T0, 100, 0, OKX, SRC, 1_000_000], ...dispersal(atHour(1)),
    [atHour(5), 40_000, 0, OKX, second, 2_000_000], ...dispersal(atHour(6), second, 0x7000, 40_100)]);
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta WHEN NEW.k='withdrawalMark:bsc:${LAB}'
    AND CAST(NEW.v AS INTEGER)>32099 BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
  assert.throws(() => runLab(store, 7), /test interruption/);
  const count = (s, table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  for (const hour of [8, 9]) {
    const resumed = disk.reopen();
    assert.equal(runLab(resumed, hour, null).waitingForPrice, true);
    assert.equal(count(resumed, "withdrawal"), 1);
    assert.equal(count(resumed, "safe_queue"), 1);
  }
  const again = disk.reopen();
  for (const hour of [10, 11]) {
    const result = runLab(again, hour);
    assert.deepEqual(result.batches.map((b) => [b.originAmount, b.summary.legs, b.summary.distributed]),
      [[1_000_000, 20, 140_000], [2_000_000, 20, 140_000]]);
    assert.equal(count(again, "withdrawal"), 2);
    assert.equal(count(again, "safe_queue"), 2);
    assert.equal(count(again, "batch_leg"), 40);
    assert.equal(again.meta("batchMark:bsc:" + LAB), String(again.cursor("bsc").block));
  }
});

test("merge: streaming dispersal across 32k checkpoint records exact qualifyingBlock against backfill ranges", (t) => {
  const disk = diskScan(t);
  const { store } = disk;
  // First 19 legs lie inside a historical backfill range; the 20th qualifying leg lands in live blocks after a 32k checkpoint.
  const early = dispersal(T0, SRC, 0x2000, 100).slice(0, 19);
  const live = [atHour(5), 40_000, 0, SRC, wallet(0x2000 + 19), 7_000];
  store.markBackfill("bsc", 1, 32_099);
  seed(store, [...early, live]);
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON meta
    WHEN NEW.k='batchMark:bsc:${LAB}' AND CAST(NEW.v AS INTEGER)>32099
    BEGIN SELECT RAISE(ABORT, 'checkpoint interruption'); END`);
  assert.throws(() => runLab(store, 6), /checkpoint interruption/);
  const resumed = disk.reopen();
  assert.equal(resumed.meta("batchMark:bsc:" + LAB), "32099");
  assert.equal(resumed.meta("batchReplayFrom:bsc:" + LAB), "-1");
  const result = runLab(resumed, 6);
  assert.equal(result.opened, 1);
  const [b] = result.batches;
  assert.equal(b.startBlock, 100);
  assert.equal(b.summary.legs, 20);
  // Because qualifyingBlock is 40_000 (outside backfill 1..32_099), it is recognized as live, not historical backfill.
  assert.deepEqual(resumed.discovery(b.id), { firstDetectedMs: atHour(6), historicalBackfill: false });
  assert.equal(resumed.meta("batchReplayFrom:bsc:" + LAB), null);
});

test("merge: streaming hot sender preserves chronological attribution, prior funding, and interpolated time counts", (t) => {
  const { store } = diskScan(t);
  const hotRecipient = wallet(0x9000);
  const cleanRecipient = wallet(0x9001);
  // Prior funding for hotRecipient before the batch starts, plus a self-transfer that must not count as prior funding.
  seed(store, [
    [atHour(-2), 50, 0, wallet(0x7777), hotRecipient, 500],
    [atHour(-1), 60, 0, cleanRecipient, cleanRecipient, 999],
  ]);
  // 20,000 repeated transfers to 19 recipients + final 20th recipient in one 6h window, with half interpolated timestamps.
  store.db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<19999)
    INSERT INTO transfer_log (chain, tx, log_index, contract, block, block_hash, tx_index, at_ms, at_exact, decimals,
      from_addr, to_addr, raw, amount)
    SELECT 'bsc', printf('0x%064x', 1000000+n), n%10, ?, 100+n/10, '', 0, ?+(n/10)*450, n%2, 18, ?,
      printf('0x%040x', 36864+CASE WHEN n=19999 THEN 19 ELSE n%19 END), '1000000000000000000', 1 FROM seq`)
    .run(LAB, T0, SRC);
  const lastLegMs = T0 + 1_999 * 450;
  // Follow-up debits: cleanRecipient spends 300 to OKX (within its 1053 batch credit), hotRecipient spends 2000 to OKX (exceeds its 1053 credit).
  seed(store, [
    [lastLegMs + 1_000, 3_000, 0, cleanRecipient, OKX, 300],
    [lastLegMs + 2_000, 3_001, 0, hotRecipient, OKX, 2_000],
  ]);
  const res = detectContract(store, { chain: "bsc", contract: LAB, lookup: lookup(), price: 1, nowMs: lastLegMs + 3_000 });
  assert.equal(res.opened, 1);
  const [b] = res.batches;
  assert.equal(b.summary.legs, 20_000);
  assert.equal(b.summary.recipients, 20);
  assert.equal(b.summary.timesInterpolated, 10_000);
  assert.equal(b.summary.freshRecipients, 19);
  assert.equal(b.summary.followUps.exchange_return.amount, 2_300);
  // hotRecipient received ceil(19999/19)=1053 tokens from the batch (n=0,19,...,19988 -> 1053), cleanRecipient received 1053 -> limits = 300 + 1053 = 1353.
  assert.equal(b.summary.attribution.limits.exchange_return, 1_353);
  assert.equal(b.summary.attribution.uncertain, true);
  assert.deepEqual(b.summary.attribution.priorFunding, [hotRecipient]);
  // Verify priorIn stays anchored on transfer_log_to instead of scanning transfer_log_sender_time per recipient.
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM transfer_log INDEXED BY transfer_log_to
    WHERE chain=? AND contract=? AND to_addr=? AND from_addr<>to_addr AND (block<? OR (block=? AND log_index<?)) LIMIT 1`)
    .all("bsc", LAB, hotRecipient, 100, 100, 0).map((r) => String(r.detail)).join(" ");
  assert.match(plan, /transfer_log_to \(chain=\? AND contract=\? AND to_addr=\?\)/);
});
