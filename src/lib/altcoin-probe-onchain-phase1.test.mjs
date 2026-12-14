// 山寨异动链上增强一期 acceptance (handoff appendix C, items 1–4): exchange labels and internal sweeps (CAP), batch
// distribution after a withdrawal (O), same-signer Safe clusters over 72h (CT), and evidence/recovery.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";
import { ChainReader, lookupContracts } from "./altcoin-probe-chain.ts";
import { attachFollowUps, detectDispersals, mergeDispersals, resolveDispersalWindows, summarizeFollowUps } from "./altcoin-probe-dispersal.ts";
import { createLabelLookup, curatedExchangeLabel } from "./altcoin-probe-labels.ts";
import { MULTISIG_RULES, buildClusters, clusterEntries, mergeClusterEntries, ownerKeyOf } from "./altcoin-probe-multisig.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { describeScanError, openProbeStore, pickTriggers, readProbeSnapshot } from "./altcoin-probe-worker.ts";

const curated = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const hot = (chain, exchange) => curated.rows.find(r => r[0] === chain && r[2] === exchange && r[4] === "exchange_hot")[1];
const wallet = (prefix, n) => prefix + n.toString(16).padStart(42 - prefix.length, "0");
const positioning = { oiChange24hPct: null, retailLongShort: null, retailLongShortBefore: null, topLongShort: null };
const caseInput = (extra) => ({
  symbol: "TEST", chain: "ethereum", contract: "0x99991c6aabba5a096f24f250b73580f5179b9999", trigger: "exit",
  nowMs: Date.parse("2026-12-14T12:00:00Z"), openedAtMs: Date.parse("2026-12-14T00:00:00Z"), change24hPct: -3.3,
  totalSupply: null, closes: [], positioning, hlPosition: null, ...extra,
});
function withLookup(fn) {
  const db = new DatabaseSync(":memory:");
  try { return fn(createLabelLookup(db)); } finally { db.close(); }
}
async function withLookupAsync(fn) {
  const db = new DatabaseSync(":memory:");
  try { return await fn(createLabelLookup(db)); } finally { db.close(); }
}

// ── 1. 地址与归集 (CAP) ────────────────────────────────────────────────────────────────────────────────────────────
// Ethereum block 26617688, log 480 (PublicNode receipt + header, 2026-12-14). Only this one transfer is asserted.
const CAP = {
  token: "0x99991c6aabba5a096f24f250b73580f5179b9999",
  tx: "0xf83ed430e5d3efdd47dad776c90673a040b4b875b61efa99e60bbc7908790ecd",
  blockNumber: 26617688,
  blockHash: "0xdc955d88c42f4633dd4ff80faf1ca29f1652a03dd1af9abd6c2fb7d555becb75",
  transactionIndex: 0x62,
  logIndex: 480,
  timestamp: 0x6b1de3ef,
  from: "0x5cbd15d48ac85035f57736dffd3f279f923d267d",
  to: "0xf89d7b9c864f589bbf53a82105107622b35eaa40",
  rawAmount: "189410865225110000000000",
};

async function readCapLog() {
  const hex = (n) => "0x" + n.toString(16);
  const topic = (a) => "0x" + a.slice(2).padStart(64, "0");
  const header = (n) => ({ number: hex(n), hash: n === CAP.blockNumber ? CAP.blockHash : "0x" + n.toString(16).padStart(64, "0"), timestamp: hex(CAP.timestamp - (CAP.blockNumber - n) * 12) });
  const reader = new ChainReader("ethereum", ["mock"], async (_url, req) => {
    const p = JSON.parse(req.body);
    if (Array.isArray(p)) return Response.json(p.map(r => ({ id: r.id, result: header(Number(r.params[0])) })));
    if (p.method === "eth_blockNumber") return Response.json({ result: hex(CAP.blockNumber + 5) });
    if (p.method === "eth_getBlockByNumber") return Response.json({ result: header(Number(p.params[0])) });
    if (p.method === "eth_getLogs") {
      const inRange = Number(p.params[0].fromBlock) <= CAP.blockNumber && CAP.blockNumber <= Number(p.params[0].toBlock);
      return Response.json({ result: inRange ? [{
        topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", topic(CAP.from), topic(CAP.to)],
        data: hex(BigInt(CAP.rawAmount)), blockNumber: hex(CAP.blockNumber), blockHash: CAP.blockHash,
        transactionHash: CAP.tx, transactionIndex: hex(CAP.transactionIndex), logIndex: hex(CAP.logIndex),
      }] : [] });
    }
    throw new Error(p.method);
  });
  return reader.transfers(CAP.token, 18, CAP.timestamp * 1000 - 3600_000, 20_000 / 0.1265);
}

test("CAP log 480: Bybit deposit → Bybit hot wallet is an internal sweep with both ends' evidence", async () => {
  const transfers = await readCapLog();
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].atMs, Date.parse("2026-12-13T00:16:47Z"));
  withLookup((lookup) => {
    assert.equal(lookup("ethereum", CAP.from).role, "exchange_deposit");
    assert.equal(lookup("ethereum", CAP.to).label, "Bybit: Hot Wallet");
    const trace = traceTransfers("ethereum", transfers, lookup);
    assert.deepEqual(trace.flows, [], "an internal sweep is never an external inflow");
    assert.deepEqual(trace.withdrawals, []);
    assert.equal(trace.internalSweeps.length, 1);
    const [sweep] = trace.internalSweeps;
    assert.deepEqual([sweep.exchange, sweep.fromStatus, sweep.attributed], ["Bybit", "已标注", 0]);
    // At the real price (~$0.1265) the sweep is ~$24k: no card at all, and certainly no "未识别地址" card.
    assert.equal(buildProbeCase(caseInput({ trace, price: 0.1265 })), null);
    const card = buildProbeCase(caseInput({ trace, price: 1 }));
    assert.equal(card.tag, "交易所内部归集");
    assert.equal(shouldPush(card), false);
    assert.doesNotMatch(card.headline, /未识别|大户/);
    const [evidence] = card.internalSweeps;
    assert.equal(evidence.from.label, "ByBit Deposit");
    assert.match(evidence.from.source, /Etherscan/);
    assert.equal(evidence.to.label, "Bybit: Hot Wallet");
    assert.match(evidence.to.source, /Etherscan/);
    assert.deepEqual(
      [evidence.transfer.tx, evidence.transfer.blockNumber, evidence.transfer.blockHash, evidence.transfer.transactionIndex, evidence.transfer.logIndex, evidence.transfer.rawAmount],
      [CAP.tx, CAP.blockNumber, CAP.blockHash, CAP.transactionIndex, CAP.logIndex, CAP.rawAmount],
    );
    assert.equal(card.path[0].transfers[0].logIndex, 480);
  });
});

test("CAP without reliable labels stays 待核实: no exchange guessed, no internal sweep claimed", async () => {
  const transfers = await readCapLog();
  const trace = traceTransfers("ethereum", transfers, () => null);
  assert.deepEqual(trace.internalSweeps, []);
  const card = buildProbeCase(caseInput({ trace, price: 1, activeReceipts: transfers }));
  assert.match(card.headline, /未识别地址/);
  assert.equal(card.stats[1].sub, "高活跃 · 归属待核实");
  assert.doesNotMatch(JSON.stringify(card), /Bybit|交易所内部/);

  // Hot wallet labelled, deposit end not: counted as an ordinary inflow whose sender identity is 待核实.
  const hotOnly = (chain, address) => address === CAP.to ? curatedExchangeLabel(chain, address) : null;
  const partial = traceTransfers("ethereum", transfers, hotOnly);
  assert.deepEqual(partial.internalSweeps, []);
  const inflow = buildProbeCase(caseInput({ trace: partial, price: 1 }));
  assert.match(inflow.headline, /未标注地址 0x5cbd（身份待核实）/);
});

test("labels are matched on the full address only, per chain", () => {
  withLookup((lookup) => {
    assert.equal(lookup("ethereum", CAP.to.slice(0, 10) + "0".repeat(32)), null);
    assert.equal(lookup("ethereum", "0xf89d7b9c864f589bbf53a82105107622b35eaa41"), null);
    assert.equal(lookup("ethereum", CAP.to.toUpperCase().replace("0X", "0x")).exchange, "Bybit");
    // The deposit tag is Ethereum-only: a deposit address is never borrowed onto other chains.
    assert.equal(lookup("base", CAP.from), null);
    assert.equal(lookup("bsc", CAP.from), null);
  });
});

test("an external deposit swept by a labelled deposit address is counted once", () => {
  withLookup((lookup) => {
    const user = wallet("0xaa", 1);
    const base = Date.parse("2026-12-13T00:00:00Z");
    const trace = traceTransfers("ethereum", [
      { from: user, to: CAP.from, amount: 1_000_000, atMs: base, blockNumber: 1, logIndex: 0, tx: "0x01" },
      { from: CAP.from, to: CAP.to, amount: 1_000_000, atMs: base + 600_000, blockNumber: 2, logIndex: 0, tx: "0x02" },
    ], lookup);
    assert.deepEqual(trace.flows.map(f => [f.exchange, f.sources, f.amount]), [["Bybit", [user], 1_000_000]]);
    assert.deepEqual(trace.internalSweeps.map(s => [s.amount, s.attributed]), [[1_000_000, 1_000_000]]);
    const card = buildProbeCase(caseInput({ trace, price: 1 }));
    assert.equal(card.tag, "大户充值");
    assert.equal(card.amountTokens, 1_000_000);
  });
});

test("curated exchange labels: every row has a recorded source and covers the five exchanges on three chains", () => {
  const keys = new Set();
  for (const [chain, address, exchange, label, role, source] of curated.rows) {
    assert.match(address, /^0x[0-9a-f]{40}$/);
    assert.ok(["ethereum", "bsc", "base"].includes(chain));
    assert.ok(["exchange_hot", "exchange_deposit"].includes(role));
    assert.ok(label && exchange);
    assert.ok(curated.sources[source], `source ${source}`);
    assert.ok(!keys.has(chain + address), "no duplicate rows");
    keys.add(chain + address);
  }
  for (const exchange of ["Bybit", "Bitget", "Gate.io", "OKX", "KuCoin"])
    for (const chain of ["ethereum", "bsc", "base"])
      assert.ok(curated.rows.some(r => r[0] === chain && r[2] === exchange), `${exchange} on ${chain}`);
  // The existing seed import (label_db) keeps its more specific names.
  const db = new DatabaseSync(":memory:");
  try {
    const lookup = createLabelLookup(db);
    db.prepare("INSERT INTO probe_labels VALUES (?,?,?,?,?,?,?)").run("ethereum", hot("ethereum", "OKX"), "OKX 73", "exchange_hot", "OKX", "label_db", 1);
    assert.equal(lookup("ethereum", hot("ethereum", "OKX")).label, "OKX 73");
  } finally { db.close(); }
});

// ── 2. 提币与拆分 (O, appendix B) ──────────────────────────────────────────────────────────────────────────────────
const BITGET = hot("base", "Bitget");
const O_WALLET = wallet("0x4bd5", 1);
const O_PRICE = 0.836;
const O_AT = Date.parse("2026-12-14T12:00:00Z");
const withdrawal = { from: BITGET, to: O_WALLET, amount: 9_518_000, rawAmount: "9518000", decimals: 0, atMs: O_AT, blockNumber: 1000, blockHash: "0x" + "1".repeat(64), transactionIndex: 0, logIndex: 0, tx: "0x" + "a".repeat(64) };
const leg = (i) => ({ from: O_WALLET, to: wallet("0x7e", i + 1), amount: 5000, rawAmount: "5000", decimals: 0, atMs: O_AT + (i + 1) * 2000, blockNumber: 1001 + i, blockHash: "0x" + (1001 + i).toString(16).padStart(64, "0"), transactionIndex: 0, logIndex: 0, tx: "0x" + (i + 1).toString(16).padStart(64, "0"), inventoryOnly: true });
const legs = (n) => Array.from({ length: n }, (_, i) => leg(i));

function oScan(lookup, transfers, small, nowMs = O_AT + 3600_000) {
  const trace = traceTransfers("base", transfers, lookup);
  const dispersals = detectDispersals({ chain: "base", contract: "token", trace, transfers, small, lookup, nowMs });
  return { trace, dispersals };
}

test("O: withdrawal alone vs withdrawal + 292 small splits give two different cards", () => {
  withLookup((lookup) => {
    const only = oScan(lookup, [withdrawal]);
    assert.deepEqual(only.dispersals, []);
    const a = buildProbeCase(caseInput({ chain: "base", trace: only.trace, price: O_PRICE, dispersals: only.dispersals }));
    assert.equal(a.tag, "提币新地址");

    const split = oScan(lookup, [withdrawal, ...legs(292)]);
    assert.equal(split.dispersals.length, 1);
    const [event] = split.dispersals;
    assert.deepEqual(
      [event.firstAmount, event.distributed, event.remaining, event.recipients, event.origin.exchange],
      [9_518_000, 1_460_000, 8_058_000, 292, "Bitget"],
    );
    // The split never re-enters the withdrawal total.
    assert.equal(split.trace.withdrawals.reduce((s, w) => s + w.amount, 0), 9_518_000);
    const b = buildProbeCase(caseInput({ chain: "base", trace: split.trace, price: O_PRICE, dispersals: split.dispersals }));
    assert.equal(b.tag, "集中提币后批量分发");
    assert.notEqual(a.headline, b.headline);
    assert.deepEqual(
      [b.dispersal.firstAmount, b.dispersal.distributed, b.dispersal.remaining, b.dispersal.recipients],
      [9_518_000, 1_460_000, 8_058_000, 292],
    );
    assert.equal(b.path[0].transfers[0].tx, withdrawal.tx);
    // The card lists at most 200 legs; totals and the count still cover all 292.
    assert.equal(b.path[1].transfers.length, 200);
    assert.match(b.path[1].amountText, /292 笔/);
    assert.equal(shouldPush(a), false);
    assert.equal(shouldPush(b), false);
  });
});

test("O: 230 → 292 snapshots update one event; rescans never double count", () => {
  withLookup((lookup) => {
    const first = oScan(lookup, [withdrawal, ...legs(230)], undefined, O_AT + 1800_000).dispersals;
    let ledger = mergeDispersals([], first, O_AT + 1800_000);
    const second = oScan(lookup, [withdrawal, ...legs(292)], undefined, O_AT + 2100_000).dispersals;
    ledger = mergeDispersals(ledger, second, O_AT + 2100_000);
    ledger = mergeDispersals(ledger, second, O_AT + 2400_000);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].id, first[0].id);
    assert.deepEqual([ledger[0].recipients, ledger[0].distributed, ledger[0].remaining, ledger[0].scans], [292, 1_460_000, 8_058_000, 3]);
    // Early legs that slid out of a later 24h log window stay counted.
    const late = oScan(lookup, [withdrawal, ...legs(292).slice(100)], undefined, O_AT + 2700_000).dispersals;
    ledger = mergeDispersals(ledger, late, O_AT + 2700_000);
    assert.equal(ledger[0].recipients, 292);
  });
});

test("O: untimed small legs from the reader and later actions attach to the original batch", async () => {
  const untimed = legs(292).map((t) => { const copy = { ...t }; delete copy.atMs; return copy; });
  // Without log times the window is pinned by a few verified headers (here: block → time of the fixture).
  const asked = [];
  const getTimes = async (blocks) => { asked.push(...blocks.keys()); return new Map([...blocks.keys()].map(n => [n, O_AT + (n - 1000) * 2000])); };
  const blockTimes = await withLookupAsync((lookup) => resolveDispersalWindows(
    { chain: "base", contract: "token", trace: traceTransfers("base", [withdrawal], lookup), transfers: [withdrawal], small: untimed, lookup, nowMs: O_AT + 3600_000 }, getTimes));
  assert.ok(asked.length <= 3, `only boundary headers are read (${asked.length})`);
  withLookup((lookup) => {
    const trace = traceTransfers("base", [withdrawal], lookup);
    const [event] = detectDispersals({ chain: "base", contract: "token", trace, transfers: [withdrawal], lookup, nowMs: O_AT + 3600_000, blockTimes, small: [
      ...untimed,
      // recipient 1 returns coins to Bitget, recipient 2 forwards them on
      { from: wallet("0x7e", 1), to: BITGET, amount: 5000, rawAmount: "5000", decimals: 0, blockNumber: 2000, blockHash: "0x" + "2".repeat(64), transactionIndex: 0, logIndex: 1, tx: "0x" + "b".repeat(64), inventoryOnly: true },
      { from: wallet("0x7e", 2), to: wallet("0x99", 1), amount: 4000, rawAmount: "4000", decimals: 0, blockNumber: 2001, blockHash: "0x" + "3".repeat(64), transactionIndex: 0, logIndex: 1, tx: "0x" + "c".repeat(64), inventoryOnly: true },
    ]});
    assert.equal(event.recipients, 292);
    // Leg times are known only where a header was read; the rest stay null (never 0 / 1970).
    assert.ok(event.legs.some(l => l.atMs === null));
    assert.ok(event.legs.every(l => l.atMs === null || l.atMs >= O_AT));
    assert.deepEqual(event.followUps.map(f => [f.kind, f.counterparty]), [["exchange_return", "Bitget"], ["secondary_transfer", wallet("0x99", 1)]]);
    const gas = (i) => ({ kind: "gas_topup", recipient: wallet("0x7e", i + 1), counterparty: wallet("0x6a", 1), amount: 0.0004, asset: "native", tx: "0x" + (5000 + i).toString(16).padStart(64, "0"), blockNumber: 3000 + i, logIndex: 0 });
    let linked = attachFollowUps(event, Array.from({ length: 200 }, (_, i) => gas(i)));
    linked = attachFollowUps(linked, [gas(0), { ...gas(500), recipient: wallet("0x55", 1) }]);
    const summary = summarizeFollowUps(linked);
    assert.deepEqual([summary.gas.recipients, summary.exchange.recipients, summary.secondary.recipients], [200, 1, 1]);
    // Follow-ups survive the next merge on the same batch id.
    const [merged] = mergeDispersals([linked], [event], O_AT + 7200_000);
    assert.equal(summarizeFollowUps(merged).gas.recipients, 200);
  });
});

test("O: pools, exchanges and spread-out payouts are not batch distributions", () => {
  withLookup((lookup) => {
    const manyIn = Array.from({ length: 5 }, (_, i) => ({ ...withdrawal, from: wallet("0x33", i + 1), logIndex: i + 1, tx: "0x" + (900 + i).toString(16).padStart(64, "0") }));
    assert.deepEqual(oScan(lookup, [...manyIn, ...legs(50)]).dispersals, [], "a sender with many inbound counterparties looks like a pool");
    const fromExchange = legs(50).map(t => ({ ...t, from: BITGET }));
    assert.deepEqual(oScan(lookup, fromExchange).dispersals, [], "exchange payouts are withdrawals, not a batch");
    const slow = legs(30).map((t, i) => ({ ...t, blockNumber: 1001 + i * 2000, atMs: O_AT + (i + 1) * 4000_000 }));
    assert.deepEqual(oScan(lookup, [withdrawal, ...slow]).dispersals, [], "legs spread over days are not a short burst");
  });
});

test("O: the reader keeps small fan-out logs without fetching any extra block header", async () => {
  const hex = (n) => "0x" + n.toString(16);
  const topic = (a) => "0x" + a.slice(2).padStart(64, "0");
  const logs = [withdrawal, ...legs(292)].map(t => ({
    topics: ["transfer", topic(t.from), topic(t.to)], data: hex(t.amount), blockNumber: hex(t.blockNumber),
    blockHash: t.blockHash, transactionHash: t.tx, transactionIndex: "0x0", logIndex: hex(t.logIndex),
  }));
  const headerCalls = [];
  const header = (n) => ({ number: hex(n), hash: n === 1000 ? withdrawal.blockHash : "0x" + n.toString(16).padStart(64, "0"), timestamp: hex(Math.floor(O_AT / 1000) + (n - 1000) * 2) });
  const mock = async (_url, req) => {
    const p = JSON.parse(req.body);
    if (Array.isArray(p)) { headerCalls.push(...p.map(r => Number(r.params[0]))); return Response.json(p.map(r => ({ id: r.id, result: header(Number(r.params[0])) }))); }
    if (p.method === "eth_blockNumber") return Response.json({ result: hex(1400) });
    if (p.method === "eth_getBlockByNumber") { headerCalls.push(Number(p.params[0])); return Response.json({ result: header(Number(p.params[0])) }); }
    if (p.method === "eth_getLogs") return Response.json({ result: logs });
    throw new Error(p.method);
  };
  let reader = new ChainReader("base", ["mock"], mock);
  const collect = { small: [], max: 5000, minFanout: 20, truncated: false };
  const transfers = await reader.transfers("token", 0, O_AT - 1000, 20_000 / O_PRICE, collect);
  assert.deepEqual(transfers.map(t => t.tx), [withdrawal.tx]);
  assert.equal(collect.small.length, 292);
  const withCollector = headerCalls.splice(0);
  reader = new ChainReader("base", ["mock"], mock);
  await reader.transfers("token", 0, O_AT - 1000, 20_000 / O_PRICE);
  assert.ok(withCollector.includes(1000));
  assert.deepEqual(withCollector.sort(), headerCalls.splice(0).sort(), "collecting the 292 small legs reads no extra header");
  // Pinning the 6h window reads only boundary headers (first/last leg + origin), not one per small log.
  const before = headerCalls.length;
  const blockTimes = await withLookupAsync((lookup) => resolveDispersalWindows(
    { chain: "base", contract: "token", trace: traceTransfers("base", transfers, lookup), transfers, small: collect.small, lookup, nowMs: O_AT + 3600_000 },
    (blocks) => reader.verifiedTimes(blocks)));
  assert.ok(headerCalls.length - before <= 2, `boundary headers only (${headerCalls.length - before})`);
  withLookup((lookup) => {
    const trace = traceTransfers("base", transfers, lookup);
    const dispersals = detectDispersals({ chain: "base", contract: "token", trace, transfers, small: collect.small, lookup, nowMs: O_AT + 3600_000, blockTimes });
    assert.equal(dispersals[0].distributed, 1_460_000);
  });
  const capped = { small: [], max: 100, minFanout: 20, truncated: false };
  await reader.transfers("token", 0, O_AT - 1000, 20_000 / O_PRICE, capped);
  assert.equal(capped.small.length, 100);
  assert.equal(capped.truncated, true);
});

// ── 3. 多签与时间窗 (CT) ──────────────────────────────────────────────────────────────────────────────────────────
const OWNERS = [wallet("0x0a", 1), wallet("0x0a", 2), wallet("0x0a", 3)];
const SAFES = [wallet("0x48", 1), wallet("0xd9", 1), wallet("0x5f", 1)];
const PARTIAL = wallet("0x77", 1); // shares two of three signers
const CT_START = Date.parse("2026-12-12T00:00:00Z");
// Unrounded per-transfer amounts; assertions use their exact sums, never the rounded 2703 万 headline.
const CT_LEGS = [
  ["OKX", 0, 0, 7_123_456.789],
  ["Gate.io", 1, 5, 3_210_987.654],
  ["OKX", 2, 20, 6_876_543.21],
  ["KuCoin", 0, 30, 2_468_013.579],
  ["Bitget", 1, 45, 4_321_098.765],
  ["Gate.io", 2, 60, 3_017_777.777],
  ["KuCoin", 1, 70, 1_111.111],
];
const ctTransfers = (exchangeOf) => CT_LEGS.map(([exchange, safe, hour, amount], i) => ({
  from: exchangeOf(exchange), to: SAFES[safe], amount, rawAmount: String(Math.round(amount * 1000)), decimals: 3,
  atMs: CT_START + hour * 3600_000, blockNumber: 100 + i, blockHash: "0x" + (100 + i).toString(16).padStart(64, "0"),
  transactionIndex: 0, logIndex: i, tx: "0x" + (700 + i).toString(16).padStart(64, "0"),
}));

test("CT: price never triggered the radar, yet three same-signer Safes merge over 72h with exact subtotals", () => {
  // −3.3% on the day: the price trigger opens nothing (proactive scanning needs paid RPC and is out of scope) …
  assert.deepEqual(pickTriggers([], [{ symbol: "CTUSDT", priceChangePercent: "-3.3" }]), []);
  // … but inside an investigation window the ledger is built scan by scan from each 24h log window.
  withLookup((lookup) => {
    const all = [
      ...ctTransfers((x) => hot("ethereum", x)),
      { ...ctTransfers((x) => hot("ethereum", x))[0], to: PARTIAL, amount: 5_000_000, logIndex: 99, tx: "0x" + "e".repeat(64) },
    ];
    const snapshot = (address, owners, balance) => ({ chain: "ethereum", address, threshold: 2, owners, balance, observedAtMs: CT_START });
    const safes = new Map([
      ...SAFES.map((a, i) => [a, snapshot(a, [...OWNERS].reverse(), 1_000_000 * (i + 1))]),
      [PARTIAL, snapshot(PARTIAL, [OWNERS[0], OWNERS[1], wallet("0x0a", 9)], 5_000_000)],
    ]);
    let ledger = [];
    for (const scanHour of [12, 36, 60, 72]) {
      const nowMs = CT_START + scanHour * 3600_000;
      const visible = all.filter(t => t.atMs > nowMs - 24 * 3600_000 && t.atMs <= nowMs);
      const trace = traceTransfers("ethereum", visible, lookup);
      ledger = mergeClusterEntries(ledger, clusterEntries({ chain: "ethereum", contract: "ct", trace, safes }), nowMs);
    }
    ledger = mergeClusterEntries(ledger, [], CT_START + 72 * 3600_000); // idempotent rescan
    const clusters = buildClusters(ledger, safes);
    assert.equal(clusters.length, 2, "partial signer overlap is its own cluster");
    const ct = clusters.find(c => c.ownerKey === ownerKeyOf(OWNERS));
    const exact = (filter) => CT_LEGS.filter(filter).reduce((s, l) => s + l[3], 0);
    assert.equal(ct.total, exact(() => true));
    assert.deepEqual(
      Object.fromEntries(ct.byExchange.map(x => [x.exchange, x.amount])),
      Object.fromEntries(["OKX", "Gate.io", "KuCoin", "Bitget"].map(x => [x, exact(l => l[0] === x)])),
    );
    assert.equal(ct.byExchange.reduce((s, x) => s + x.amount, 0), ct.total);
    assert.deepEqual(ct.safes.map(s => s.address).sort(), [...SAFES].sort());
    assert.deepEqual(Object.fromEntries(ct.safes.map(s => [s.address, s.withdrawn])), Object.fromEntries(SAFES.map((a, i) => [a, exact(l => l[1] === i)])));
    assert.equal(ct.safes.reduce((s, x) => s + x.balance, 0), 6_000_000);
    const card = buildProbeCase(caseInput({ trace: traceTransfers("ethereum", [], lookup), price: 0.144, clusters }));
    assert.equal(card.tag, "多签集中提币");
    assert.equal(card.change24hPct, -3.3);
    assert.equal(card.multisig.total, ct.total);
    assert.equal(card.multisig.byExchange.length, 4);
    assert.equal(card.path.flatMap(r => r.transfers).length, CT_LEGS.length);
    assert.equal(shouldPush(card), false);

    // Rolling window: 73h after the first withdrawal it drops out of the sum.
    const rolled = buildClusters(mergeClusterEntries(ledger, [], CT_START + 73 * 3600_000), safes)
      .find(c => c.ownerKey === ownerKeyOf(OWNERS));
    assert.equal(rolled.total, exact(l => l[2] > 1));
  });
});

test("CT: the signer set recorded at the event is kept when owners change later", () => {
  withLookup((lookup) => {
    const [t0] = ctTransfers((x) => hot("ethereum", x));
    const before = new Map([[SAFES[0], { chain: "ethereum", address: SAFES[0], threshold: 2, owners: OWNERS, balance: null, observedAtMs: t0.atMs }]]);
    let ledger = mergeClusterEntries([], clusterEntries({ chain: "ethereum", contract: "ct", trace: traceTransfers("ethereum", [t0], lookup), safes: before }), t0.atMs);
    const after = new Map([[SAFES[0], { ...before.get(SAFES[0]), owners: [OWNERS[0], wallet("0x0b", 1), wallet("0x0b", 2)] }]]);
    ledger = mergeClusterEntries(ledger, clusterEntries({ chain: "ethereum", contract: "ct", trace: traceTransfers("ethereum", [t0], lookup), safes: after }), t0.atMs + 3600_000);
    assert.deepEqual(ledger.map(e => e.ownerKey), [ownerKeyOf(OWNERS)]);
    assert.equal(MULTISIG_RULES.windowMs, 72 * 3600_000);
  });
});

// ── 4. 证据与恢复 ──────────────────────────────────────────────────────────────────────────────────────────────────
test("restart: ledger, Safe cache and cards survive a reopen; rescans add nothing twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-phase1-"));
  const file = join(dir, "altcoin-probe.sqlite");
  try {
    const now = O_AT + 3600_000;
    let store = openProbeStore(file);
    store.open({ id: "O-1", symbol: "O", perp: "OUSDT", trigger: "gain24h", openedAtMs: now - 3600_000 });
    const ledger = store.ledger("O-1");
    withLookup((lookup) => {
      ledger.dispersals = mergeDispersals(ledger.dispersals, oScan(lookup, [withdrawal, ...legs(230)]).dispersals, now);
    });
    store.saveLedger("O-1", ledger);
    store.saveSafe("ethereum", SAFES[0], { chain: "ethereum", address: SAFES[0], threshold: 2, owners: OWNERS, balance: 1, observedAtMs: now }, now);
    store.saveSafe("ethereum", wallet("0x12", 1), null, now);
    store.close();

    store = openProbeStore(file);
    const resumed = store.ledger("O-1");
    assert.equal(resumed.dispersals[0].recipients, 230);
    withLookup((lookup) => {
      const scan = oScan(lookup, [withdrawal, ...legs(292)]).dispersals;
      resumed.dispersals = mergeDispersals(resumed.dispersals, scan, now + 900_000);
      resumed.dispersals = mergeDispersals(resumed.dispersals, scan, now + 1800_000);
    });
    store.saveLedger("O-1", resumed);
    assert.deepEqual([store.ledger("O-1").dispersals.length, store.ledger("O-1").dispersals[0].recipients, store.ledger("O-1").dispersals[0].distributed], [1, 292, 1_460_000]);
    assert.deepEqual(store.safe("ethereum", SAFES[0], now + 1000).owners, OWNERS);
    assert.equal(store.safe("ethereum", wallet("0x12", 1), now + 1000), null, "cached: not a Safe");
    assert.equal(store.safe("ethereum", SAFES[0], now + MULTISIG_RULES.ownerCacheMs + 1), undefined, "stale cache is re-probed");
    store.pruneMeta(now + 49 * 3600_000);
    assert.equal(store.ledger("O-1").dispersals.length, 1, "ledgers outlive the case (72h), not the 48h case life");
    store.pruneMeta(now + 73 * 3600_000);
    assert.deepEqual(store.ledger("O-1"), { dispersals: [], clusterEntries: [] }, "ledger entries older than 72h are pruned");
    assert.equal(store.safe("ethereum", SAFES[0], now), undefined);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("coverage reasons: missing supply, rate limits and unsupported chains are shown", async () => {
  withLookup((lookup) => {
    const trace = oScan(lookup, [withdrawal, ...legs(292)]);
    const noSupply = buildProbeCase(caseInput({ chain: "base", trace: trace.trace, price: O_PRICE, dispersals: trace.dispersals }));
    assert.match(noSupply.coverage.join(), /总供应量读取失败/);
    const withSupply = buildProbeCase(caseInput({ chain: "base", trace: trace.trace, price: O_PRICE, dispersals: trace.dispersals, totalSupply: 1e9, coverage: ["暂不支持的链：sui，这些链上的转账未追踪"] }));
    assert.match(withSupply.coverage.join(), /流通量缺数据，占比按总供应量计算/);
    assert.match(withSupply.coverage.join(), /sui/);
  });
  assert.match(describeScanError("CT", new Error("base RPC budget used up")), /^CT: 节点限流或请求预算用尽.*保留上一版卡片/);
  assert.match(describeScanError("CT", new Error("RPC HTTP 429")), /节点限流/);
  assert.equal(describeScanError("CT", new Error("decimals unreadable")), "CT: decimals unreadable");

  const responses = {
    "/search": { coins: [{ id: "truth", symbol: "TRUTH", market_cap_rank: 300 }] },
    "/coins/truth": { platforms: { sui: "0x1::truth::TRUTH", ethereum: "" } },
  };
  const info = await lookupContracts("TRUTH", async (url) => {
    const path = new URL(url).pathname.replace(/^\/api\/v3/, "");
    return Response.json(responses[path] ?? {});
  });
  assert.deepEqual(info, { coingeckoId: "truth", contracts: [], unsupported: ["sui"] });

  const store = openProbeStore(":memory:");
  try {
    store.setMeta("coverage", JSON.stringify(["TRUTH：暂不支持的链：sui，未做链上追踪"]));
    assert.deepEqual(readProbeSnapshot(1, store).coverage, ["TRUTH：暂不支持的链：sui，未做链上追踪"]);
  } finally { store.close(); }
});
