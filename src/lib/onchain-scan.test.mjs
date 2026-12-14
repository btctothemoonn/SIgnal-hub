// 独立链上扫描 (phase 2) acceptance. Real blocks: the O (Base) and CT (Ethereum) replays of 2026-12-13/14, served
// offline from recordings of scripts/onchain-scan-replay.mjs on public nodes. Synthetic nodes: resume without gaps or
// duplicates, long stops, 429s, the daily cap / breaker, the header cap, and the phase-1 review's counter-examples.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { createLabelLookup } from "./altcoin-probe-labels.ts";
import { readAlchemyKey, scanBudget, scanRpc, chainIntervalMs, SCAN_RULES } from "./onchain-scan-config.ts";
import { batches, checkSafes, contractClusters, detectContract, refreshSafeBalances, updateBatch } from "./onchain-scan-detect.ts";
import { RpcMeter, ScanBudgetError, meteredFetch } from "./onchain-scan-meter.ts";
import { MULTICALL3, decodeAggregate3, decodeAggregate3Request, encodeAggregate3, encodeAggregate3Result } from "./onchain-scan-multicall.ts";
import { scanChain, TRANSFER_TOPIC } from "./onchain-scan-reader.ts";
import { replayRange } from "./onchain-scan-replay.ts";
import { buildPushPayload, runOnchainScanTick, safeMessage } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { ChainReader } from "./altcoin-probe-chain.ts";

const curated = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const hot = (chain, exchange) => curated.rows.find((r) => r[0] === chain && r[2] === exchange && r[4] === "exchange_hot")[1];
const O_BASE = "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2";
const CT = "0x0a092e544da31150b439a1aaa1a3a2214a867f46";
const LAB = "0x7ec43cf65f1663f820427c62a5780b8f2e25593a";
const BTW = "0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa";
const quietEnv = { ALCHEMY_API_KEY: "", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent", HOME: "/nonexistent" };

// ── offline node from a replay recording ──────────────────────────────────────────────────────────────────────────
function recordedFetch(file) {
  const entries = JSON.parse(gunzipSync(readFileSync(new URL(`./onchain-scan-fixtures/${file}`, import.meta.url))).toString("utf8"));
  const key = (body) => { const p = JSON.parse(body); return JSON.stringify([p.method, p.params]); };
  const map = new Map();
  for (const e of entries) if (e.body) map.set(key(e.body), e);
  const fetchImpl = async (_url, init) => {
    const hit = map.get(key(init.body));
    if (!hit) throw new Error(`not recorded: ${init.body.slice(0, 160)}`);
    return new Response(hit.response, { status: hit.status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, entries };
}

async function replayO(store, onStep) {
  const labelDb = new DatabaseSync(":memory:");
  const { fetchImpl } = recordedFetch("o-base-20261214.json.gz");
  const env = { ...quietEnv, ONCHAIN_SCAN_BASE_RPC: "https://base-rpc.publicnode.com" };
  return replayRange({ chain: "base", fromBlock: 70_300_000, toBlock: 70_345_000, prices: { O: 0.836 }, store, labelDb, fetchImpl, env, onStep });
}

test("O · Base 2026-12-14: one batch, Bitget origin, all 500 recipients and 2.5M O (review B1)", async () => {
  const store = openScanStore(":memory:");
  const ids = new Set();
  await replayO(store, () => { for (const b of batches(store, "base", O_BASE)) ids.add(b.id); });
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
  // Recipients are registered for 72h balance tracking.
  assert.equal(store.subwallets(b.id).length, 500);
  store.close();
});

test("CT · Ethereum 2026-12-11…14: same-signer Safes withdrawing from several exchanges, signers read at each event block", async () => {
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  const { fetchImpl } = recordedFetch("ct-eth-20261212.json.gz");
  const env = { ...quietEnv, ONCHAIN_SCAN_ETH_RPC: "https://rpc.mevblocker.io" };
  const out = await replayRange({ chain: "ethereum", fromBlock: 26_600_000, toBlock: 26_630_000, prices: { CT: 0.144, PIEVERSE: 4.9 }, store, labelDb, fetchImpl, env });
  const clusters = contractClusters(store, "ethereum", CT, out.endMs);
  assert.ok(clusters.length >= 1);
  const [c] = clusters;
  assert.ok(c.safes.length >= 2);
  const safes = c.safes.map((s) => s.address);
  assert.deepEqual(safes.sort(), ["0x44a3228b19b1aff59ef27d6951a6781ac6f57f94", "0x4860bb3ac79c873e25153c3646318546e67f9862", "0xd93bbfb7e4ded6e9662b8028c24b96c2b34ef942"]);
  assert.equal(c.owners.length, 3);
  for (const s of c.safes) assert.equal(s.threshold, 2);
  assert.equal(c.signerSource, "event_block", "signer sets read at each withdrawal's block");
  assert.equal(c.ownersVerified, true);
  // Fan's post: ~2,703万 CT from OKX, Gate, KuCoin and Bitget over three days. The scanner counts withdrawals ≥ $20k
  // (four test transfers of 1,000–10,000 CT, 30,990 CT in all, are below it): 26,998,309 CT.
  assert.deepEqual(c.byExchange.map((x) => x.exchange).sort(), ["Bitget", "Gate.io", "KuCoin", "OKX"]);
  assert.ok(Math.abs(c.total - 26_998_309) < 1, String(c.total));
  assert.equal(c.firstMs, Date.parse("2026-12-11T12:57:35Z"));
  assert.equal(c.lastMs, Date.parse("2026-12-14T13:23:35Z"));
  assert.equal(c.total, c.byExchange.reduce((s, x) => s + x.amount, 0));
  store.close();
});

// ── synthetic node ─────────────────────────────────────────────────────────────────────────────────────────────────
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const topic = (a) => `0x${a.slice(2).padStart(64, "0")}`;
const wallet = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const E18 = BigInt(10) ** BigInt(18);

function node(opts) {
  const state = { head: opts.head, calls: [], logs: opts.logs ?? [], fail: opts.fail ?? null };
  const T0 = opts.t0 ?? Date.parse("2026-12-14T00:00:00Z");
  const blockMs = opts.blockMs ?? 1000;
  const timeOf = (b) => Math.floor((T0 + b * blockMs) / 1000);
  const fetchImpl = async (_url, init) => {
    const p = JSON.parse(init.body);
    state.calls.push(p.method);
    const injected = state.fail?.(p, state.calls.length);
    if (injected) return injected;
    const ok = (result) => Response.json({ jsonrpc: "2.0", id: p.id, result });
    if (p.method === "eth_blockNumber") return ok(hex(state.head));
    if (p.method === "eth_getBlockByNumber") { const n = Number(p.params[0]); return ok({ number: hex(n), hash: `0x${n.toString(16).padStart(64, "0")}`, timestamp: hex(timeOf(n)) }); }
    if (p.method === "eth_getCode") return ok(opts.contracts?.has(p.params[0]) ? "0x6080" : "0x");
    if (p.method === "eth_getLogs") {
      const q = p.params[0], from = Number(q.fromBlock), to = Number(q.toBlock);
      if (to - from + 1 > (opts.maxRange ?? 5000)) return Response.json({ jsonrpc: "2.0", id: p.id, error: { code: -32602, message: "block range too large" } });
      const addrs = new Set(q.address.map((a) => a.toLowerCase()));
      return ok(state.logs.filter((l) => l.block >= from && l.block <= to && addrs.has(l.contract)).map((l) => ({
        address: l.contract, topics: [TRANSFER_TOPIC, topic(l.from), topic(l.to)], data: hex(l.raw), blockNumber: hex(l.block),
        blockHash: `0x${l.block.toString(16).padStart(64, "0")}`, transactionHash: l.tx ?? `0x${(l.block * 1000 + l.logIndex).toString(16).padStart(64, "0")}`,
        transactionIndex: "0x0", logIndex: hex(l.logIndex), removed: false, ...(opts.noTimestamps ? {} : { blockTimestamp: hex(timeOf(l.block)) }),
      })));
    }
    if (p.method === "eth_call") return opts.call ? opts.call(p.params[0], p.params[1], p.id) : ok("0x");
    return ok(null);
  };
  return { state, fetchImpl, timeOf: (b) => timeOf(b) * 1000 };
}

const transfer = (block, logIndex, from, to, tokens, contract = LAB) => ({ block, logIndex, from, to, raw: BigInt(Math.round(tokens * 1e6)) * E18 / BigInt(1e6), contract });

function scanOnce(store, n, env, { maxSpans, nowMs, headersLeft } = {}) {
  const meter = new RpcMeter(store, scanBudget(env), () => nowMs ?? Date.parse("2026-12-14T12:00:00Z"));
  const reader = new ChainReader("bsc", ["https://bsc.test"], meteredFetch(n.fetchImpl, meter, "bsc"), 1e9);
  return scanChain({ chain: "bsc", store, reader, contracts: [{ address: LAB, decimals: 18, symbol: "LAB" }, { address: BTW, decimals: 18, symbol: "BTW" }],
    nowMs: nowMs ?? Date.parse("2026-12-14T12:00:00Z"), exactMinTokens: new Map(), headersLeft: headersLeft ?? (() => meter.headersLeft()), backfillBlocks: 100_000, maxSpans });
}

const keys = (store) => store.db.prepare("SELECT chain||':'||tx||':'||log_index AS k FROM transfer_log ORDER BY block, log_index").all().map((r) => r.k);

test("resume after a failure mid-scan: no gap, no duplicate", async () => {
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
  const cursorAfterFailure = store.cursor("bsc").block;
  assert.equal(cursorAfterFailure, 2_000 * 3 - 1, "cursor stops at the last committed span");
  await scanOnce(store, flaky, quietEnv, { maxSpans: 100 });
  assert.deepEqual(keys(store), expected);
  // Re-reading an already committed range is harmless (insert-or-ignore by tx + log index).
  store.commitSpan("bsc", full.logs("bsc", LAB, 0), { block: store.cursor("bsc").block, hash: null, atMs: null }, Date.now());
  assert.deepEqual(keys(store), expected);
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

test("node range limits halve the span; HTTP 429 is reported and leaves the cursor in place", async () => {
  const logs = [transfer(100, 0, wallet(1), wallet(2), 5), transfer(4_000, 1, wallet(3), wallet(4), 5)];
  const store = openScanStore(":memory:");
  await scanOnce(store, node({ head: 6_000, logs, maxRange: 600 }), quietEnv);
  assert.equal(store.logCount("bsc"), 2);
  assert.ok(Number(store.meta("span:bsc")) <= 600);

  const limited = openScanStore(":memory:");
  const n429 = node({ head: 6_000, logs, fail: (p) => (p.method === "eth_getLogs" ? new Response("{}", { status: 429 }) : null) });
  await assert.rejects(scanOnce(limited, n429, quietEnv), /429/);
  assert.equal(limited.cursor("bsc"), null, "nothing committed, nothing skipped");
  limited.close(); store.close();
});

test("tick: a 429 shows up in the pushed status, the breaker opens after repeated failures, the cursor holds", async () => {
  const store = openScanStore(":memory:");
  const labelDb = new DatabaseSync(":memory:");
  // The node answers every call with 429 (rate limited).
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
  for (const chain of ["bsc", "ethereum", "base"]) assert.equal(store.cursor(chain), null);
  store.close();
});

test("daily CU cap: refuses before sending, logs the refusal, opens until the next UTC day", async () => {
  const store = openScanStore(":memory:");
  let now = Date.parse("2026-12-14T23:00:00Z");
  const meter = new RpcMeter(store, { dailyCu: 200, dailyHeaderCalls: 10, failureThreshold: 5, cooldownMs: 60_000 }, () => now);
  let sent = 0;
  const f = meteredFetch(async () => { sent++; return Response.json({ result: "0x1" }); }, meter, "bsc");
  const call = (method) => f("https://x", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
  await call("eth_getLogs"); await call("eth_getLogs"); await call("eth_getLogs"); // 180 CU
  await assert.rejects(call("eth_getLogs"), (e) => e instanceof ScanBudgetError && e.code === "cap");
  await assert.rejects(call("eth_blockNumber"), (e) => e instanceof ScanBudgetError && e.code === "breaker");
  assert.equal(sent, 3);
  const s = meter.status();
  assert.equal(s.cu, 180);
  assert.equal(s.byChain.bsc.blocked, 2);
  assert.equal(new Date(s.breaker.until).toISOString(), "2026-12-15T00:00:00.000Z");
  assert.ok(store.db.prepare("SELECT 1 FROM usage_events WHERE kind='breaker_open'").get());
  now = Date.parse("2026-12-15T00:00:01Z");
  await call("eth_getLogs");
  assert.equal(sent, 4, "a new UTC day starts with a fresh budget");
  store.close();
});

test("header cap: exact times only within the cap, the rest interpolated and marked", async () => {
  const logs = [];
  for (let b = 10; b <= 1_000; b += 10) logs.push(transfer(b, 0, wallet(b), wallet(b + 1), 50));
  const n = node({ head: 1_100, logs, noTimestamps: true });
  const store = openScanStore(":memory:");
  const env = { ...quietEnv, ONCHAIN_SCAN_DAILY_HEADER_CAP: "3" };
  const meter = new RpcMeter(store, scanBudget(env), () => Date.parse("2026-12-14T12:00:00Z"));
  const reader = new ChainReader("bsc", ["https://bsc.test"], meteredFetch(n.fetchImpl, meter, "bsc"), 1e9);
  const r = await scanChain({ chain: "bsc", store, reader, contracts: [{ address: LAB, decimals: 18, symbol: "LAB" }], nowMs: Date.parse("2026-12-14T12:00:00Z"),
    exactMinTokens: new Map([[LAB, 10]]), headersLeft: () => meter.headersLeft(), onHeaderCap: () => meter.noteHeaderCap("bsc"), backfillBlocks: 10_000 });
  assert.equal(n.state.calls.filter((m) => m === "eth_getBlockByNumber").length, 3);
  assert.equal(r.exactTimes + r.interpolatedTimes, logs.length);
  assert.ok(r.interpolatedTimes >= logs.length - 3);
  const stored = store.logs("bsc", LAB, 0);
  assert.ok(stored.every((l) => l.atMs > 0), "never a zero time");
  assert.ok(stored.filter((l) => !l.atExact).length >= logs.length - 3);
  assert.ok(store.db.prepare("SELECT 1 FROM usage_events WHERE kind='header_cap'").get());
  store.close();
});

// ── review counter-examples on the event tables ───────────────────────────────────────────────────────────────────
const OKX = hot("bsc", "OKX");
const GATE = hot("bsc", "Gate.io") ?? hot("bsc", "Gate");
const H = 3600_000;
const T0 = Date.parse("2026-12-10T00:00:00Z");

function seed(store, rows) {
  // rows: [atMs, block, logIndex, from, to, tokens, contract?]
  const byBlock = rows.map(([atMs, block, logIndex, from, to, tokens, contract = LAB]) => ({
    chain: "bsc", contract, tx: `0x${(block * 1000 + logIndex).toString(16).padStart(64, "0")}`, logIndex, blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, "0")}`, transactionIndex: 0, atMs, atExact: true, decimals: 18,
    from, to, rawAmount: (BigInt(Math.round(tokens * 1e6)) * E18 / BigInt(1e6)).toString(), amount: tokens,
  }));
  const max = Math.max(...byBlock.map((l) => l.blockNumber), store.cursor("bsc")?.block ?? 0);
  store.commitSpan("bsc", byBlock, { block: max, hash: null, atMs: null }, Date.now());
}

const lookup = () => createLabelLookup(new DatabaseSync(":memory:"));
const SRC = wallet(0xabc0);

test("review B2: a batch keeps its id, origin and legs past 24h and 50h; a later withdrawal does not erase it", () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const rows = [[T0, 100, 0, OKX, SRC, 1_000_000]];
  for (let i = 0; i < 20; i++) rows.push([T0 + H + i * 1000, 200 + i, 1, SRC, wallet(0x5000 + i), 7_000]);
  seed(store, rows);
  for (const at of [T0 + 2 * H, T0 + 25 * H, T0 + 50 * H]) detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: at });
  let list = batches(store, "bsc", LAB);
  assert.equal(list.length, 1);
  assert.equal(list[0].originAmount, 1_000_000);
  assert.equal(list[0].summary.legs, 20);
  assert.equal(list[0].summary.remaining, 1_000_000 - 140_000);
  // Another withdrawal into the same source after the batch: an inflow of the same batch, legs untouched.
  seed(store, [[T0 + 51 * H, 900, 0, OKX, SRC, 110_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 52 * H });
  list = batches(store, "bsc", LAB);
  assert.equal(list.length, 1);
  assert.equal(list[0].summary.legs, 20);
  assert.equal(list[0].summary.moreWithdrawn, 110_000);
  // Without an exchange origin the remaining amount is unknown, never invented.
  const s2 = openScanStore(":memory:");
  const other = wallet(0xdef0);
  seed(s2, Array.from({ length: 20 }, (_, i) => [T0 + i * 1000, 300 + i, 0, other, wallet(0x6000 + i), 7_000]));
  detectContract(s2, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + H });
  const [nb] = batches(s2, "bsc", LAB);
  assert.equal(nb.originTx, null);
  assert.equal(nb.summary.remaining, null);
  assert.equal(nb.summary.legs, 20);
  store.close(); s2.close();
});

test("review B3: follow-ups count only after the recipient's own leg, once per log, and late ones within 72h", () => {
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

test("review B6: Safe signers come from the withdrawal block; balances are per token", async () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const [s1, s2] = [wallet(0x5afe1), wallet(0x5afe2)];
  const A = wallet(0xa1), B = wallet(0xb2), C = wallet(0xc3), D = wallet(0xd4);
  // At block 100/120 the Safes share only A and B; by "latest" s2's third owner became C as well.
  const owners = { [s1]: () => [A, B, C], [s2]: (block) => (block === "latest" ? [A, B, C] : [A, B, D]) };
  const word = (v) => BigInt(v).toString(16).padStart(64, "0");
  const call = (tx, tag, id) => {
    if (tx.to === MULTICALL3) {
      const calls = decodeAggregate3Request(tx.data);
      const bal = { [`${LAB}:${s1}`]: 1_000_000n, [`${LAB}:${s2}`]: 1_000_000n, [`${CT}:${s1}`]: 80_000n, [`${CT}:${s2}`]: 0n };
      return Response.json({ id, result: encodeAggregate3Result(calls.map((c) => (bal[`${c.target}:0x${c.callData.slice(-40)}`] ?? 0n) * E18)) });
    }
    const list = owners[tx.to]?.(tag);
    if (!list) return Response.json({ id, result: "0x" });
    if (tx.data === "0xe75235b8") return Response.json({ id, result: `0x${word(2)}` });
    return Response.json({ id, result: `0x${word(32)}${word(list.length)}${list.map((o) => word(BigInt(o))).join("")}` });
  };
  const n = node({ head: 1_000, contracts: new Set([s1, s2]), call });
  seed(store, [[T0, 100, 0, OKX, s1, 300_000], [T0 + H, 120, 0, GATE, s2, 400_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 2 * H });
  const meter = new RpcMeter(store, scanBudget(quietEnv), () => T0 + 2 * H);
  const reader = new ChainReader("bsc", ["https://bsc.test"], meteredFetch(n.fetchImpl, meter, "bsc"), 1e9);
  const run = await checkSafes(store, { chain: "bsc", reader, rpcUrl: "https://bsc.test", fetchImpl: meteredFetch(n.fetchImpl, meter, "bsc"), nowMs: T0 + 2 * H });
  assert.equal(run.safes, 2);
  assert.equal(contractClusters(store, "bsc", LAB, T0 + 2 * H).length, 0, "only two shared signers at the event blocks: no cluster");
  // Same Safes, both tokens: balances never cross tokens.
  await refreshSafeBalances(store, { chain: "bsc", contract: LAB, decimals: 18, reader, safes: [s1, s2], nowMs: T0 + 2 * H });
  await refreshSafeBalances(store, { chain: "bsc", contract: CT, decimals: 18, reader, safes: [s1, s2], nowMs: T0 + 2 * H });
  const bal = (c, a) => store.db.prepare("SELECT amount FROM safe_balance WHERE chain='bsc' AND contract=? AND address=?").get(c, a).amount;
  assert.deepEqual([bal(LAB, s1), bal(LAB, s2), bal(CT, s1), bal(CT, s2)], [1_000_000, 1_000_000, 80_000, 0]);
  store.close();
});

test("review B6/B8: identical signers cluster; a node without history falls back to current signers and says so; small withdrawals are probed", async () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const safes = [wallet(0x5a1), wallet(0x5a2), wallet(0x5a3)];
  const owners = [wallet(0xa1), wallet(0xb2), wallet(0xc3)];
  const word = (v) => BigInt(v).toString(16).padStart(64, "0");
  const call = (tx, tag, id) => {
    if (tag !== "latest") return Response.json({ id, error: { code: -32000, message: "missing trie node" } });
    if (!safes.includes(tx.to)) return Response.json({ id, result: "0x" });
    if (tx.data === "0xe75235b8") return Response.json({ id, result: `0x${word(2)}` });
    return Response.json({ id, result: `0x${word(32)}${word(3)}${owners.map((o) => word(BigInt(o))).join("")}` });
  };
  const n = node({ head: 1_000, contracts: new Set(safes), call });
  // $30k and $80k withdrawals at $0.1: both ≥ $20k, both recorded and probed (no second $50k gate).
  seed(store, [[T0, 100, 0, OKX, safes[0], 300_000], [T0 + H, 120, 0, GATE, safes[1], 800_000], [T0 + 2 * H, 130, 0, OKX, safes[2], 250_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + 3 * H });
  const meter = new RpcMeter(store, scanBudget(quietEnv), () => T0 + 3 * H);
  const reader = new ChainReader("bsc", ["https://bsc.test"], meteredFetch(n.fetchImpl, meter, "bsc"), 1e9);
  await checkSafes(store, { chain: "bsc", reader, rpcUrl: "https://bsc.test", fetchImpl: meteredFetch(n.fetchImpl, meter, "bsc"), nowMs: T0 + 3 * H });
  const [c] = contractClusters(store, "bsc", LAB, T0 + 3 * H);
  assert.equal(c.safes.length, 3);
  assert.equal(c.total, 1_350_000);
  assert.equal(c.signerSource, "latest");
  assert.deepEqual(c.byExchange.map((x) => x.exchange).sort(), ["Gate.io", "OKX"].sort());
  // 72h after the last withdrawal the episode is over.
  assert.equal(contractClusters(store, "bsc", LAB, T0 + 2 * H + 72 * H + 1).length, 0);
  store.close();
});

test("review B8: probe failures (429) stay queued, are retried, and are visible", async () => {
  const store = openScanStore(":memory:");
  const L = lookup();
  const target = wallet(0x5a9);
  let limited = true;
  const n = node({ head: 1_000, contracts: new Set([target]), fail: (p) => (limited && p.method === "eth_getCode" ? new Response("{}", { status: 429 }) : null) });
  seed(store, [[T0, 100, 0, OKX, target, 300_000]]);
  detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: T0 + H });
  const meter = new RpcMeter(store, scanBudget(quietEnv), () => T0 + H);
  const reader = new ChainReader("bsc", ["https://bsc.test"], meteredFetch(n.fetchImpl, meter, "bsc"), 1e9);
  const first = await checkSafes(store, { chain: "bsc", reader, rpcUrl: "https://bsc.test", fetchImpl: n.fetchImpl, nowMs: T0 + H });
  assert.deepEqual([first.failed, first.pending], [1, 1]);
  const payload = buildPushPayload(store, meter, quietEnv, T0 + H);
  assert.ok(payload.status.coverage.some((t) => /多签识别待查 1/.test(t)));
  limited = false;
  const second = await checkSafes(store, { chain: "bsc", reader, rpcUrl: "https://bsc.test", fetchImpl: n.fetchImpl, nowMs: T0 + 2 * H });
  assert.equal(second.pending, 0);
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
  rows.push([T0 + 73 * H, 9_000, 0, SRC, wallet(0x9999), 50_000]);
  seed(store, rows);
  for (const at of [T0 + 2 * H, T0 + 74 * H]) detectContract(store, { chain: "bsc", contract: LAB, lookup: L, price: 0.1, nowMs: at });
  const [b] = batches(store, "bsc", LAB);
  assert.equal(b.summary.legs, 20);
  assert.equal(b.status, "closed");
  assert.equal(SCAN_RULES.batchLifeMs, 72 * H);
  // A closed batch is not recomputed (its summary is final even after the raw logs expire).
  assert.equal(updateBatch(store, b, L, T0 + 75 * H).summary.legs, 20);
  store.close();
});
