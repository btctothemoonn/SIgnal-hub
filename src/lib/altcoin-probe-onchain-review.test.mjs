// 山寨异动一期 review (438bef1) regression tests: every repro of blockers B1–B8 and suggestions S1–S3, rebuilt from the
// review package (real O Base logs, events.mjs, cycle.mjs, cycle-extra.mjs, coverage.mjs). Offline: RPC is mocked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { DISPERSAL_RULES, attachFollowUps, detectDispersals, mergeDispersals, resolveDispersalWindows } from "./altcoin-probe-dispersal.ts";
import { createLabelLookup, curatedExchangeLabel } from "./altcoin-probe-labels.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { aiRewrite, openProbeStore, readProbeSnapshot, runAltcoinProbeCycle } from "./altcoin-probe-worker.ts";

const curated = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const positioning = { oiChange24hPct: null, retailLongShort: null, retailLongShortBefore: null, topLongShort: null };
const hex = (n) => "0x" + n.toString(16);
const word = (x) => BigInt(x).toString(16).padStart(64, "0");
const hash = (n) => "0x" + word(n);
const addr = (n) => "0x" + n.toString(16).padStart(40, "0");
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

async function withLookup(fn) {
  const db = new DatabaseSync(":memory:");
  try { return await fn(createLabelLookup(db)); } finally { db.close(); }
}

// ── B1 / B5: real O replay (Base, 2,478 logs, review package) ──────────────────────────────────────────────────────
const O = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/altcoin-probe-o-base-logs.json.gz", import.meta.url)))).logs;
const O_WALLET = "0x4bd58fac158194365759192cb66033ca9ba243ea";
const O_TOKEN = "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2";

async function replayO({ stripLogTimes }) {
  const logs = stripLogTimes ? O.map((l) => { const copy = { ...l }; delete copy.blockTimestamp; return copy; }) : O;
  const byBlock = new Map(O.map((t) => [Number(t.blockNumber), t]));
  const truth = O.filter((l) => l.topics[1].endsWith(O_WALLET.slice(2)));
  assert.equal(truth.length, 500);
  const header = (n) => ({ number: hex(n), timestamp: byBlock.get(n)?.blockTimestamp ?? hex(1797251400 + Math.floor((n - 70305126) / 5)), hash: byBlock.get(n)?.blockHash ?? hash(n) });
  const start = 1797251400000, price = 0.836;
  const out = [];
  let merged = [];
  for (const length of [230, 292, 500]) {
    const head = length === 500 ? 70335125 : Number(truth[length - 1].blockNumber);
    const nowMs = Number(header(head).timestamp) * 1000;
    let headerReads = 0;
    const reader = new ChainReader("base", ["offline"], async (_url, req) => {
      const p = JSON.parse(req.body);
      if (Array.isArray(p)) { headerReads += p.length; return Response.json(p.map((r) => ({ id: r.id, result: header(Number(r.params[0])) }))); }
      if (p.method === "eth_blockNumber") return Response.json({ result: hex(head) });
      if (p.method === "eth_getBlockByNumber") { headerReads++; return Response.json({ result: header(Number(p.params[0])) }); }
      assert.equal(p.method, "eth_getLogs");
      const f = p.params[0];
      return Response.json({ result: logs.filter((t) => Number(t.blockNumber) >= Number(f.fromBlock) && Number(t.blockNumber) <= Number(f.toBlock)) });
    }, 400);
    const collect = { small: [], max: 5000, minFanout: 20, truncated: false };
    const transfers = await reader.transfers(O_TOKEN, 18, start, 20000 / price, collect);
    const afterScan = headerReads;
    await withLookup(async (lookup) => {
      const trace = traceTransfers("base", transfers, lookup);
      const input = { chain: "base", contract: O_TOKEN, trace, transfers, small: collect.small, lookup, nowMs };
      const blockTimes = await resolveDispersalWindows(input, (b) => reader.verifiedTimes(b));
      merged = mergeDispersals(merged, detectDispersals({ ...input, blockTimes }), nowMs);
      const event = merged.find((d) => d.source === O_WALLET);
      const card = buildProbeCase({ symbol: "O", chain: "base", contract: O_TOKEN, trigger: "exit", nowMs, openedAtMs: start, price, change24hPct: -3, totalSupply: null, closes: [], trace, dispersals: merged, positioning, hlPosition: null });
      const truthNow = truth.filter((t) => Number(t.blockNumber) <= head);
      out.push({ event, card, truthNow, windowHeaders: headerReads - afterScan, events: merged.length });
    });
  }
  return out;
}

for (const stripLogTimes of [false, true]) {
  test(`B1/B5 real O: one event grows 230 → 292 → 500 recipients, 2.5M O, by chain time (${stripLogTimes ? "verified headers" : "log blockTimestamp"})`, async () => {
    const rounds = await replayO({ stripLogTimes });
    assert.deepEqual(rounds.map((r) => r.event.recipients), [230, 292, 500]);
    assert.deepEqual(rounds.map((r) => r.events), [1, 1, 1]);
    for (const { event, truthNow } of rounds) {
      // Exact: raw amounts of the legs equal the raw amounts of the real logs.
      assert.equal(event.legs.reduce((s, l) => s + BigInt(l.rawAmount), 0n), truthNow.reduce((s, t) => s + BigInt(t.data), 0n));
      assert.equal(event.truncated, false);
      assert.equal(event.origin.exchange, "Bitget");
    }
    const last = rounds.at(-1);
    assert.ok(Math.abs(last.event.distributed - 2_500_000) < 1e-6);
    assert.equal(last.event.legs.reduce((s, l) => s + BigInt(l.rawAmount), 0n), 2_500_000n * 10n ** 18n);
    // B5: per-leg evidence keeps the real transaction index, chain time and 18 decimals.
    const leg = last.card.path.at(-1).transfers[0];
    const first = last.truthNow[0];
    assert.equal(leg.transactionIndex, Number(first.transactionIndex));
    assert.equal(leg.transactionIndex, 9);
    assert.equal(leg.decimals, 18);
    assert.equal(leg.blockHash, first.blockHash.toLowerCase());
    if (!stripLogTimes) assert.equal(leg.atMs, Number(first.blockTimestamp) * 1000);
    else assert.ok(leg.timeUnknown || leg.atMs === Number(first.blockTimestamp) * 1000);
    assert.ok(Number.isNaN(leg.atMs) || leg.atMs > Date.UTC(2026, 0, 1), "never 1970");
    assert.equal(last.card.tag, "集中提币后批量分发");
    assert.equal(shouldPush(last.card), false);
    // Without log times only a handful of boundary headers are read (binary search), never one per small log.
    for (const r of rounds) assert.ok(r.windowHeaders <= 30, `window headers ${r.windowHeaders}`);
  });
}

// ── events.mjs: B2 / B3 / B4 / B5 / S2 ─────────────────────────────────────────────────────────────────────────────
const CHAIN = "ethereum";
const DEPOSIT = "0x5cbd15d48ac85035f57736dffd3f279f923d267d";
const HOT = "0xf89d7b9c864f589bbf53a82105107622b35eaa40";
const WALLET = addr(6), OTHER = addr(7), USER = addr(8), CONTRACT = addr(800);
const T0 = Date.UTC(2026, 11, 10);
const tr = (from, to, i, amount = 5000, extra = {}) => ({
  from, to, chain: CHAIN, amount, tx: hash(i + 500), blockNumber: 5000 + i, blockHash: hash(i), transactionIndex: 7, logIndex: i,
  rawAmount: String(BigInt(amount) * 10n ** 18n), decimals: 18, atMs: T0 + i * 12000, inventoryOnly: amount < 20000, ...extra,
});
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
async function book(list, more = {}) {
  return withLookup((lookup) => {
    const timed = list.filter((v) => !v.inventoryOnly), small = list.filter((v) => v.inventoryOnly);
    const trace = traceTransfers(CHAIN, timed, lookup);
    const d = detectDispersals({ chain: CHAIN, contract: CONTRACT, trace, transfers: timed, small, lookup, nowMs: T0 + 86400000 });
    const card = buildProbeCase({ symbol: "X", chain: CHAIN, contract: CONTRACT, trigger: "exit", nowMs: T0 + 86400000, openedAtMs: T0, price: 1, change24hPct: 0, totalSupply: null, closes: [], positioning, hlPosition: null, trace, dispersals: d, ...more });
    return { trace, d, card, lookup };
  });
}
const split = many(20, (i) => tr(WALLET, addr(i + 101), 100 + i, 7000));
const origin = tr(HOT, WALLET, 5, 1_000_000);

test("B4 internal sweeps: totals use all 21 sweeps; only the list is capped at 20", async () => {
  const s = await book(many(21, (i) => tr(DEPOSIT, HOT, i, 20000)));
  assert.equal(s.trace.internalSweeps.length, 21);
  assert.equal(s.card.tag, "交易所内部归集");
  assert.equal(s.card.amountTokens, 420000);
  assert.equal(s.card.internalSweeps.length, 20);
  assert.match(s.card.detail, /^21 笔/);
  assert.match(s.card.detail, /明细只列前 20 笔/);
});

test("B4 an unlabelled sender that sends far more than it received is not an inferred deposit; hot-only inflow never pushes", async () => {
  const s = await book([tr(USER, WALLET, 1, 50000), tr(WALLET, HOT, 2, 1_500_000)]);
  assert.deepEqual(s.trace.internalSweeps, [], "the 1.45M of unexplained inventory is not called internal");
  // Only the traced 50k is attributed (below the card threshold); the unexplained rest is not credited anywhere.
  assert.equal(s.trace.flows.reduce((n, f) => n + f.amount, 0), 50000);
  assert.ok(s.card === null || s.card.tag !== "交易所内部归集");
  const s2 = await book([tr(WALLET, HOT, 2, 1_500_000)]);
  assert.equal(s2.card.tag, "大户充值");
  assert.equal(s2.card.unverifiedSource, true);
  assert.match(s2.card.headline, /未标注地址.*身份待核实/);
  assert.equal(shouldPush(s2.card), false, "no upstream: may be an unlabelled deposit address of the exchange");
  // Positive: 300k into a labelled deposit address, then swept, counts once as an external inflow.
  const s3 = await book([tr(USER, DEPOSIT, 1, 300000), tr(DEPOSIT, HOT, 2, 300000)]);
  assert.equal(s3.trace.flows[0].amount, 300000);
  assert.equal(s3.trace.internalSweeps[0].attributed, 300000);
  assert.equal(s3.card.amountTokens, 300000);
  assert.equal(s3.card.unverifiedSource, undefined);
});

test("B2 rolling window: when the origin ages out, the batch keeps its id, origin and 20 legs (no duplicate event)", async () => {
  const s = await book([origin, ...split]);
  const detached = await book(split);
  assert.equal(detached.d[0].origin, null);
  assert.equal(detached.d[0].remaining, null, "no withdrawal evidence: no remainder claim");
  const complete = mergeDispersals(s.d, detached.d, T0 + 86400000);
  assert.equal(complete.length, 1);
  assert.equal(complete[0].id, s.d[0].id);
  assert.equal(complete[0].firstAmount, 1_000_000);
  assert.equal(complete[0].legs.length, 20);
  assert.equal(mergeDispersals(s.d, s.d, T0 + 86400000).length, 1);
  // Origin-less batch: its own tag, never "提币", and 18-decimal raw evidence.
  assert.equal(detached.card.tag, "批量分发");
  assert.match(detached.card.headline, /未见提币来源/);
  assert.equal(detached.card.dispersal.firstAmount, null);
  const leg = detached.card.path[0].transfers[0];
  assert.equal(leg.decimals, 18);
  assert.equal(leg.rawAmount, "7000000000000000000000");
  assert.equal(leg.transactionIndex, 7);
});

test("B2 a later withdrawal to the same sender is other inflow, never erasing the earlier batch", async () => {
  const s = await book([origin, ...split, tr(HOT, WALLET, 133, 300000)]);
  assert.equal(s.d.length, 1);
  assert.equal(s.d[0].legs.length, 20);
  assert.equal(s.d[0].firstAmount, 1_000_000);
  assert.equal(s.d[0].otherIn, 300000);
  assert.equal(s.card.tag, "集中提币后批量分发");
  // Mixed inventory: 110k withdrawn, 140k sent → 30k unattributed, remaining 0, both shown.
  const m = await book([tr(HOT, WALLET, 2, 110000), ...split]);
  assert.deepEqual([m.d[0].firstAmount, m.d[0].distributed, m.d[0].unattributed, m.d[0].remaining], [110000, 140000, 30000, 0]);
  assert.match(m.card.detail, /3万枚来自未观测到的库存|30000枚来自未观测到的库存|未观测到的库存/);
});

test("B3 follow-ups: a move before the receipt is not a return; reclassification replaces; no gas line", async () => {
  const before = await book([...split, tr(HOT, WALLET, 3, 1_000_000), tr(addr(101), HOT, 1, 9000)]);
  assert.equal(before.d[0].followUps.length, 0, "block 5001 precedes the receipt at 5100");
  assert.doesNotMatch(JSON.stringify(before.card.stats), /补 Gas/);
  assert.doesNotMatch(before.card.next.join(), /补 Gas/);
  const next = await book([origin, ...split, tr(addr(101), OTHER, 124, 5000)]);
  assert.equal(next.d[0].followUps.length, 1);
  assert.equal(next.d[0].followUps[0].kind, "secondary_transfer");
  const reclass = attachFollowUps(next.d[0], [{ ...next.d[0].followUps[0], kind: "exchange_return", counterparty: "Bybit" }]);
  assert.equal(reclass.followUps.length, 1);
  assert.equal(reclass.followUps[0].kind, "exchange_return");
  // "first receipt" is a counted fact, not a claim: one recipient had received the token before.
  const prior = await book([tr(HOT, WALLET, 3, 1_000_000), ...split, tr(OTHER, addr(101), 1, 5000)]);
  assert.equal(prior.d[0].freshRecipients, 19);
  assert.match(prior.card.why[1], /19 个在已扫描日志里此前没收过该币/);
});

test("S2 bounds: legs and follow-ups past the caps mark totals as 至少 and drop the exact remainder", async () => {
  const outs = many(DISPERSAL_RULES.maxLegsPerEvent + 200, (i) => tr(WALLET, addr(100 + i), 100 + i, 100, { atMs: T0 + i * 1000 }));
  const big = await book([tr(HOT, WALLET, 5, 2_000_000, { atMs: T0 }), ...outs]);
  assert.equal(big.d[0].legs.length, DISPERSAL_RULES.maxLegsPerEvent);
  assert.equal(big.d[0].truncated, true);
  assert.equal(big.d[0].remaining, null);
  assert.match(big.card.headline, /至少/);
  assert.match(big.card.detail, /剩余 —（有截断）/);
  assert.equal(big.card.path.at(-1).transfers.length, 200, "display cap only");
  const f = await book([origin, ...split, ...many(520, (i) => tr(addr(101), OTHER, 200 + i, 2))]);
  assert.equal(f.d[0].followUps.length, DISPERSAL_RULES.maxFollowUpsPerEvent);
  assert.equal(f.d[0].followUpsTruncated, true);
  assert.equal(f.card.dispersal.followUps.truncated, true);
  assert.match(f.card.stats[2].sub, /后续动作有截断/);
});

// ── coverage.mjs: B5 fork / S3 AI ──────────────────────────────────────────────────────────────────────────────────
test("B5 mixed block hashes at one height fail the scan, small logs included", async () => {
  const contract = addr(999);
  const logs = many(20, (i) => ({ topics: [TRANSFER, hash(20), hash(4000 + i)], transactionHash: hash(200 + i), transactionIndex: hex(i + 1), logIndex: hex(i + 7), blockNumber: hex(999), blockHash: hash(i === 0 ? 999 : 998), data: hex(7000) }));
  logs.unshift({ topics: [TRANSFER, hash(BigInt(HOT)), hash(20)], transactionHash: hash(99), transactionIndex: "0x0", logIndex: "0x0", blockNumber: hex(999), blockHash: hash(999), data: hex(200000) });
  const header = (n) => ({ number: hex(n), hash: hash(n), timestamp: hex(1700000000 + (n - 1000) * 12) });
  const reader = new ChainReader("ethereum", ["mock"], async (_url, req) => {
    const p = JSON.parse(req.body);
    if (Array.isArray(p)) return Response.json(p.map((a) => ({ id: a.id, result: header(Number(a.params[0])) })));
    return Response.json({ result: p.method === "eth_blockNumber" ? hex(1000) : p.method === "eth_getBlockByNumber" ? header(Number(p.params[0])) : logs });
  });
  await assert.rejects(reader.transfers(contract, 0, 1700000000000 - 20000, 20000, { max: 5000, minFanout: 20, small: [] }), /inconsistent block hashes at 999/);
});

test("S3 the new on-chain cards never call the model", async () => {
  const s = await book([origin, ...split]);
  for (const tag of ["集中提币后批量分发", "批量分发", "多签集中提币", "交易所内部归集"]) {
    let called = 0;
    await aiRewrite({ ...s.card, tag }, { AI_SUMMARY_BASE_URL: "https://example.invalid", AI_SUMMARY_API_KEY: "fixture" }, async () => {
      called++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ verdict: "mock", why: ["x", "y"], next: ["x", "y"] }) } }] });
    });
    assert.equal(called, 0, tag);
  }
});

test("S1 cross-chain (:eoa) curated rows are graded inferred and say so", () => {
  const eoa = curated.rows.find((r) => r[5].endsWith(":eoa"));
  const listed = curated.rows.find((r) => !r[5].endsWith(":eoa"));
  const a = curatedExchangeLabel(eoa[0], eoa[1]);
  assert.equal(a.source, "inferred");
  assert.match(a.label, /跨链推断/);
  const b = curatedExchangeLabel(listed[0], listed[1]);
  assert.equal(b.source, "label_db");
  assert.doesNotMatch(b.label, /跨链推断/);
});

// ── cycle.mjs / cycle-extra.mjs: B3 / B6 / B7 / B8 through runAltcoinProbeCycle ──────────────────────────────────────
const START = Date.UTC(2026, 11, 12), H = 3600000;
const hotOf = (x) => curated.rows.find((r) => r[0] === "ethereum" && r[2] === x && r[4] === "exchange_hot")[1];
const SA = addr(201), SB = addr(202), A = addr(1001), B = addr(1002);
const blockAt = (h) => 100000 + Math.round(h * 300);
const tsOf = (b) => START / 1000 + 12 * (b - 100000);
const head = (b) => ({ number: hex(b), hash: hash(b), timestamp: hex(tsOf(b)) });
function transfer(from, to, h, amount, i) {
  const b = blockAt(h);
  return { blockNumber: hex(b), blockHash: hash(b), transactionHash: hash(i + 10000), transactionIndex: "0x7", logIndex: hex(i), topics: [TRANSFER, hash(from), hash(to)], data: hash(BigInt(amount) * 10n ** 18n) };
}
const reserves = (offset = 0) => [transfer(hotOf("OKX"), SA, offset, 200000, 1), transfer(hotOf("Gate.io"), SB, offset + 0.1, 200000, 2)];
function openCase(store, symbol, token, h = 0) {
  store.open({ id: symbol + "-" + (START + h * H), symbol, perp: symbol + "USDT", trigger: "exit", openedAtMs: START + h * H });
  store.saveContracts(symbol, [{ chain: "ethereum", address: token }], START + h * H);
}
async function run(store, hr, books, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, request = {}) => {
    if (url.includes("/ticker/24hr")) return Response.json(opts.tickers ?? []);
    if (url.includes("/klines")) return Response.json([[START, "0", "0", "0", String(opts.price ?? 1)]]);
    if (url.includes("/futures/data/")) return Response.json([]);
    if (url.includes("hyperliquid")) return Response.json({});
    const p = JSON.parse(request.body);
    if (Array.isArray(p)) { calls.push(...p); return Response.json(p.map((x) => ({ id: x.id, result: head(Number(x.params[0])) }))); }
    calls.push(p);
    const ok = (result) => Response.json({ id: p.id, result });
    if (p.method === "eth_blockNumber") return ok(hex(blockAt(hr)));
    if (p.method === "eth_getBlockByNumber") return ok(head(Number(p.params[0])));
    if (p.method === "eth_getTransactionCount") return ok("0x0");
    if (p.method === "eth_getLogs") {
      const f = p.params[0];
      if (opts.failToken === f.address) return new Response(null, { status: 429 });
      return ok((books[f.address] ?? []).filter((l) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock)));
    }
    if (p.method === "eth_call") {
      const [{ data, to }, tag] = p.params;
      if (data === "0x313ce567") return ok(hex(18));
      if (data === "0x18160ddd") return ok(hash(10n ** 28n));
      if (data.startsWith("0x70a08231")) return ok(hash(BigInt(to === A ? 1000000 : 80000) * 10n ** 18n));
      if (opts.rateLimit) return new Response(null, { status: 429 });
      if (![SA, SB, ...(opts.moreSafes ?? [])].includes(to)) return ok("0x");
      if (data === "0xe75235b8") return ok(hash(2));
      if (data === "0xa0e67e2b") {
        const historical = opts.rotated && to === SB && (tag === "latest" ? blockAt(hr) : Number(tag)) < blockAt(0.5);
        return ok("0x" + [32, 3, 5001, 5002, historical ? 5004 : 5003].map(word).join(""));
      }
    }
    throw new Error("unexpected " + p.method);
  };
  const t = START + hr * H;
  const cycle = await runAltcoinProbeCycle({ env: { MARKET_SIGNALS_DB: ":memory:", ALTCOIN_PROBE_PUSH: "0" }, fetchImpl, nowMs: t, store });
  const snapshot = readProbeSnapshot(t, store);
  const ethCalls = calls.filter((x) => x.method === "eth_call");
  return {
    snapshot, cycle, calls,
    balances: ethCalls.filter((x) => x.params[0].data.startsWith("0x70a08231")),
    ownerQueries: ethCalls.filter((x) => x.params[0].data === "0xa0e67e2b"),
    thresholdQueries: ethCalls.filter((x) => x.params[0].data === "0xe75235b8"),
  };
}

test("B6 signers are read at the withdrawal block: a later owner change does not merge two Safes", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "ALPHA", A);
    const r = await run(s, 1, { [A]: reserves() }, { rotated: true });
    assert.ok(r.ownerQueries.length >= 2);
    assert.ok(r.ownerQueries.every((q) => q.params[1] !== "latest"), "owners asked at the event block");
    assert.notEqual(r.snapshot.cases[0].tag, "多签集中提币", "sets differed at the time: no cluster");
    // Without rotation the same two Safes do form one cluster, marked as verified at the event.
    const s2 = openProbeStore(":memory:");
    try {
      openCase(s2, "ALPHA", A);
      const ok = await run(s2, 1, { [A]: reserves() });
      assert.equal(ok.snapshot.cases[0].tag, "多签集中提币");
      assert.equal(ok.snapshot.cases[0].multisig.ownersVerified, true);
    } finally { s2.close(); }
  } finally { s.close(); }
});

test("B6 balances are per token: a second coin on the same Safes reads its own balance", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "ALPHA", A);
    const first = await run(s, 1, { [A]: reserves(), [B]: reserves(0.2) });
    assert.deepEqual(first.snapshot.cases.find((c) => c.symbol === "ALPHA").multisig.safes.map((x) => x.balance), [1000000, 1000000]);
    openCase(s, "BETA", B, 1.5);
    const second = await run(s, 2, { [A]: reserves(), [B]: reserves(0.2) });
    const beta = second.snapshot.cases.find((c) => c.symbol === "BETA");
    assert.deepEqual(beta.multisig.safes.map((x) => x.balance), [80000, 80000]);
    assert.ok(second.balances.some((c) => c.params[0].to === B), "token B balance was read, not taken from token A's cache");
  } finally { s.close(); }
});

test("B8 Safe probe 429s: the card keeps its ledger, the error and a coverage note are shown", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    const first = await run(s, 1, { [A]: reserves() }, { rateLimit: true });
    assert.ok(first.cycle.errors.some((e) => /多签探测失败/.test(e)), JSON.stringify(first.cycle.errors));
    assert.ok(first.snapshot.cases[0].coverage.some((c) => /多签探测失败/.test(c)));
    const s2 = openProbeStore(":memory:");
    try {
      openCase(s2, "CT", A);
      await run(s2, 1, { [A]: reserves() });
      const later = await run(s2, 8, { [A]: reserves() }, { rateLimit: true });
      assert.equal(later.snapshot.cases[0].tag, "多签集中提币");
      assert.ok(later.snapshot.cases[0].coverage.some((c) => /多签探测失败/.test(c)));
      assert.match(later.snapshot.cases[0].headline, /至少/);
    } finally { s2.close(); }
  } finally { s.close(); }
});

test("B8 probe rotation: cached candidates do not use the allowance, so the two Safes behind six others are reached", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    const cut = many(6, (i) => transfer(hotOf("OKX"), addr(270 + i), 0, 300000, i + 20));
    const pack = { [A]: [...cut, ...reserves()] };
    const r1 = await run(s, 1, pack);
    assert.equal(r1.thresholdQueries.length, 6);
    assert.ok(r1.snapshot.cases[0].coverage.some((c) => /还有 2 个提币地址本轮未探测/.test(c)));
    const r2 = await run(s, 1.5, pack);
    assert.equal(r2.thresholdQueries.length, 2);
    assert.equal(r2.snapshot.cases[0].tag, "多签集中提币");
    assert.equal(s.ledger("coin:CT").clusterEntries.length, 2);
  } finally { s.close(); }
});

test("B8 every tracked withdrawal is a candidate: 30k + 80k Safes make a 110k cluster", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    const r = await run(s, 1, { [A]: reserves(0).map((x, i) => ({ ...x, data: hash(BigInt(i === 0 ? 30000 : 80000) * 10n ** 18n) })) });
    assert.deepEqual(s.ledger("coin:CT").clusterEntries.map((t) => t.amount).sort((a, b) => a - b), [30000, 80000]);
    assert.equal(r.snapshot.cases[0].tag, "多签集中提币");
    assert.equal(r.snapshot.cases[0].amountTokens, 110000);
  } finally { s.close(); }
});

test("B7 a coin that keeps triggering keeps one case and one card; the ledger outlives the 48h case", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    const q = { [A]: reserves(6) };
    await run(s, 7, q);
    const second = await run(s, 25, q, { tickers: [{ symbol: "CTUSDT", priceChangePercent: "48" }] });
    assert.equal(second.cycle.opened, 0);
    assert.equal(second.snapshot.cases.length, 1);
    // Renewed at 25h, so still open at 49h with the same withdrawals counted once.
    const third = await run(s, 49, q);
    assert.equal(third.snapshot.cases.length, 1);
    assert.equal(third.snapshot.cases[0].amountTokens, 400000);
    assert.equal(s.ledger("coin:CT").clusterEntries.length, 2);
  } finally { s.close(); }
});

test("B7 an outage resumes from the last completed block: the 15h withdrawal is recovered at 42h", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    const q = { [A]: [...reserves(0.5), transfer(hotOf("KuCoin"), SA, 15, 300000, 3)] };
    const one = await run(s, 1, q);
    assert.equal(one.snapshot.cases[0].amountTokens, 400000);
    const outage = await run(s, 16, q, { failToken: A });
    assert.match(outage.cycle.errors.join(), /节点限流/);
    assert.equal(outage.snapshot.cases[0].amountTokens, 400000);
    const restored = await run(s, 42, q);
    assert.equal(restored.snapshot.cases[0].amountTokens, 700000);
    const fromBlock = Math.min(...restored.calls.filter((r) => r.method === "eth_getLogs").map((r) => Number(r.params[0].fromBlock)));
    assert.equal(fromBlock, blockAt(1) + 1);
  } finally { s.close(); }
});

test("B7 an outage longer than the 72h ledger leaves a gap that the card shows", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "CT", A);
    await run(s, 1, { [A]: reserves(0.5) });
    openCase(s, "CT", A, 80);
    const later = await run(s, 80, { [A]: reserves(79) });
    const progress = s.progress("ethereum", A);
    assert.equal(progress.gaps.length, 1);
    assert.equal(progress.gaps[0].fromBlock, blockAt(1) + 1);
    assert.ok(later.snapshot.cases[0].coverage.some((c) => /节点中断：.*未扫描/.test(c)));
  } finally { s.close(); }
});

test("B2/B3 rolling case: origin ages out without a duplicate batch; a return 24.5h later is still caught", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "DEMO", A);
    const source = addr(601);
    const inflow = transfer(hotOf("Bitget"), source, 0, 1000000, 1);
    const legs = many(20, (i) => transfer(source, addr(10000 + i), 1 + i / 100, 7000, 10 + i));
    const onward = transfer(addr(10000), hotOf("OKX"), 25.5, 4400, 67);
    const q = { [A]: [inflow, ...legs, onward] };
    const rows = [];
    for (const when of [2, 24.5, 26]) {
      const r = await run(s, when, q);
      const events = s.ledger("coin:DEMO").dispersals;
      rows.push({ tag: r.snapshot.cases[0]?.tag, events: events.length, legs: events.reduce((a, x) => a + x.legs.length, 0), amount: r.snapshot.cases[0]?.amountTokens, returns: events.map((x) => x.followUps.filter((f) => f.kind === "exchange_return").length) });
    }
    assert.deepEqual(rows.map((r) => [r.events, r.legs, r.amount]), [[1, 20, 1000000], [1, 20, 1000000], [1, 20, 1000000]]);
    assert.deepEqual(rows.map((r) => r.returns), [[0], [0], [1]]);
    assert.equal(rows[2].tag, "集中提币后批量分发");
  } finally { s.close(); }
});

test("B3 a source that is also a large intermediary still has its recipients' small returns tracked", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "DEMO", A);
    const source = addr(601);
    const q = { [A]: [
      transfer(hotOf("Bitget"), source, 0, 1000000, 1),
      ...many(20, (i) => transfer(source, addr(10000 + i), 1 + i / 100, 7000, 10 + i)),
      transfer(addr(10000), hotOf("OKX"), 6, 4400, 67),
      transfer(source, addr(10050), 10, 30000, 69),
    ] };
    const r = await run(s, 11, q);
    const events = s.ledger("coin:DEMO").dispersals;
    assert.equal(events.length, 1);
    assert.equal(events[0].followUps.length, 1);
    assert.deepEqual(r.cycle.errors, []);
  } finally { s.close(); }
});

test("B3 a batch made only of small transfers is still detected (no early skip), as 批量分发", async () => {
  const s = openProbeStore(":memory:");
  try {
    openCase(s, "DEMO", A);
    const source = addr(601);
    const r = await run(s, 2, { [A]: many(20, (i) => transfer(source, addr(10000 + i), 1 + i / 100, 7000, 10 + i)) });
    assert.equal(s.ledger("coin:DEMO").dispersals.length, 1);
    assert.equal(r.snapshot.cases[0].tag, "批量分发");
    assert.equal(r.snapshot.cases[0].dispersal.distributed, 140000);
    assert.equal(r.snapshot.cases[0].dispersal.remaining, null);
  } finally { s.close(); }
});
