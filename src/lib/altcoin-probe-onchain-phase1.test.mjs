// 山寨异动链上增强一期 acceptance, scope after the 12-14 decision: exchange labels and internal sweeps (CAP), 待核实
// display, and evidence integrity. Batch splits and cross-day multisig grouping moved to phase 2 (onchain-scan).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";
import { ChainReader, lookupContracts } from "./altcoin-probe-chain.ts";
import { createLabelLookup, curatedExchangeLabel } from "./altcoin-probe-labels.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { aiRewrite, describeScanError, openProbeStore, readProbeSnapshot } from "./altcoin-probe-worker.ts";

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
  let result;
  try { result = fn(createLabelLookup(db)); } catch (error) { db.close(); throw error; }
  if (result instanceof Promise) return result.finally(() => db.close());
  db.close();
  return result;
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
  assert.match(inflow.headline, /未标注地址 0x5cbd.*来源待核实/);
  assert.equal(inflow.unverifiedSource, true);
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

// ── 2. 待核实与证据等级（第 1、2 轮复审 B4 / #7 / #8 / S1）──────────────────────────────────────────────────────────
const T0 = Date.UTC(2026, 11, 10);
const USER = wallet("0xaa", 8), HOLDER = wallet("0xaa", 6);
const tr = (from, to, i, amount, extra = {}) => ({
  chain: "ethereum", from, to, amount, tx: "0x" + (i + 500).toString(16).padStart(64, "0"), blockNumber: 5000 + i,
  blockHash: "0x" + i.toString(16).padStart(64, "0"), transactionIndex: 7, logIndex: i,
  rawAmount: String(BigInt(amount) * 10n ** 18n), decimals: 18, atMs: T0 + i * 12000, ...extra,
});
const sum = (rows) => rows.reduce((n, r) => n + r.amount, 0);

test("internal sweeps: totals use all 21 labelled sweeps; only the list is capped at 20", () => {
  withLookup((lookup) => {
    const trace = traceTransfers("ethereum", Array.from({ length: 21 }, (_, i) => tr(CAP.from, CAP.to, i, 20000)), lookup);
    assert.equal(trace.internalSweeps.length, 21);
    assert.deepEqual(trace.pending, []);
    const card = buildProbeCase(caseInput({ trace, price: 1 }));
    assert.equal(card.tag, "交易所内部归集");
    assert.equal(card.amountTokens, 420000);
    assert.equal(card.internalSweeps.length, 20);
    assert.match(card.detail, /^21 笔两端已标注/);
    assert.match(card.detail, /明细只列前 20 笔/);
  });
});

test("unexplained inventory is kept as 待核实: traced + confirmed internal + pending = what arrived", () => {
  withLookup((lookup) => {
    // 50k seen in, 1.5M sent to a labelled hot wallet: 50k traced, 1.45M pending, nothing called internal.
    const a = traceTransfers("ethereum", [tr(USER, HOLDER, 1, 50000), tr(HOLDER, CAP.to, 2, 1_500_000)], lookup);
    assert.deepEqual(a.internalSweeps, []);
    assert.equal(sum(a.flows), 50000);
    assert.deepEqual(a.pending.map(p => [p.amount, p.reason]), [[1_450_000, "来源未追溯"]]);
    assert.equal(sum(a.flows) + sum(a.pending), 1_500_000);
    const card = buildProbeCase(caseInput({ trace: a, price: 1 }));
    assert.equal(card.unverifiedSource, true);
    assert.equal(card.amountTokens, 1_450_000);
    assert.match(card.headline, /来源待核实/);
    assert.deepEqual(card.pending, { amount: 1_450_000, transfers: 1, reasons: ["来源未追溯"] });
    assert.equal(shouldPush(card), false);
    // 800k in, 1M out: the 200k difference is pending, not an inferred internal sweep.
    const b = traceTransfers("ethereum", [tr(USER, HOLDER, 1, 800000), tr(HOLDER, CAP.to, 2, 1_000_000)], lookup);
    assert.equal(sum(b.flows), 800000);
    assert.equal(b.internalSweeps[0]?.fromStatus, "行为推断");
    assert.deepEqual(b.pending.map(p => [p.amount, p.reason]), [[200000, "推断充值地址"]]);
    // One more token out: no longer a deposit address, and the 200,001 still does not vanish.
    const c = traceTransfers("ethereum", [tr(USER, HOLDER, 1, 800000), tr(HOLDER, CAP.to, 2, 1_000_001)], lookup);
    assert.equal(sum(c.flows) + sum(c.pending), 1_000_001);
    assert.deepEqual(c.pending.map(p => p.amount), [200001]);
  });
});

test("hot-only inflow without an upstream is shown but never pushed; a traced deposit counts once", () => {
  withLookup((lookup) => {
    const hotOnly = traceTransfers("ethereum", [tr(HOLDER, CAP.to, 2, 1_500_000)], lookup);
    const card = buildProbeCase(caseInput({ trace: hotOnly, price: 1 }));
    assert.equal(card.tag, "大户充值");
    assert.equal(card.unverifiedSource, true);
    assert.match(card.headline, /未标注地址.*来源待核实/);
    assert.deepEqual(hotOnly.flows, [], "no upstream: never counted as external inflow");
    assert.equal(shouldPush(card), false);
    const traced = traceTransfers("ethereum", [tr(USER, CAP.from, 1, 300000), tr(CAP.from, CAP.to, 2, 300000)], lookup);
    assert.equal(sum(traced.flows), 300000);
    assert.equal(traced.internalSweeps[0].attributed, 300000);
    assert.deepEqual(traced.pending, []);
    assert.equal(buildProbeCase(caseInput({ trace: traced, price: 1 })).unverifiedSource, undefined);
  });
});

test("cross-chain (:eoa) labels stay inferred through internal sweeps and push decisions", () => {
  const eoa = curated.rows.filter(r => r[0] === "ethereum" && r[2] === "OKX" && r[5].endsWith(":eoa") && r[4] === "exchange_hot");
  assert.ok(eoa.length >= 2);
  const listed = curated.rows.find(r => !r[5].endsWith(":eoa"));
  assert.equal(curatedExchangeLabel(eoa[0][0], eoa[0][1]).source, "inferred");
  assert.match(curatedExchangeLabel(eoa[0][0], eoa[0][1]).label, /跨链推断/);
  assert.equal(curatedExchangeLabel(listed[0], listed[1]).source, "label_db");
  withLookup((lookup) => {
    // Both ends known only by cross-chain inference: not a confirmed internal sweep; the 1.1M is pending.
    const both = traceTransfers("ethereum", [tr(eoa[0][1], eoa[1][1], 1, 1_100_000)], lookup);
    assert.equal(both.internalSweeps[0].fromStatus, "跨链推断");
    assert.deepEqual(both.pending.map(p => [p.amount, p.reason]), [[1_100_000, "跨链推断标签"]]);
    const card = buildProbeCase(caseInput({ trace: both, price: 1 }));
    assert.notEqual(card.tag, "交易所内部归集");
    assert.equal(shouldPush(card), false);
    // A WalletSimple sending 1.2M to an exchange wallet labelled only on another chain: shown, not pushed.
    const ws = wallet("0xbb", 1);
    const withWs = (c, a) => a === ws ? { address: a, chain: c, label: "WalletSimple", role: "multisig", source: "label_db", walletSimple: { threshold: 2, owners: 3 } } : lookup(c, a);
    const inferredDest = buildProbeCase(caseInput({ trace: traceTransfers("ethereum", [tr(ws, eoa[0][1], 1, 1_200_000)], withWs), price: 1 }));
    assert.equal(inferredDest.unverifiedSource, true);
    assert.equal(shouldPush(inferredDest), false);
    assert.match(inferredDest.why.join(), /跨链推断/);
    const verifiedDest = buildProbeCase(caseInput({ trace: traceTransfers("ethereum", [tr(ws, CAP.to, 1, 1_200_000)], withWs), price: 1 }));
    assert.equal(shouldPush(verifiedDest), true, "control: the same flow into a hot wallet labelled on this chain");
  });
});

// ── 3. 证据完整性与覆盖说明 ──────────────────────────────────────────────────────────────────────────────────────
const hexN = (n) => "0x" + n.toString(16);
const pad = (n) => "0x" + n.toString(16).padStart(64, "0");
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
function mockReader(logs, header) {
  return new ChainReader("ethereum", ["mock"], async (_url, req) => {
    const p = JSON.parse(req.body);
    if (Array.isArray(p)) return Response.json(p.map((a) => ({ id: a.id, result: header(Number(a.params[0])) })));
    return Response.json({ result: p.method === "eth_blockNumber" ? hexN(1000) : p.method === "eth_getBlockByNumber" ? header(Number(p.params[0])) : logs });
  });
}
const plainHeader = (n) => ({ number: hexN(n), hash: pad(n), timestamp: hexN(1700000000 + (n - 1000) * 12) });

test("mixed block hashes at one height fail the scan, small logs included", async () => {
  const logs = Array.from({ length: 20 }, (_, i) => ({ topics: [TOPIC, pad(20), pad(4000 + i)], transactionHash: pad(200 + i), transactionIndex: hexN(i + 1), logIndex: hexN(i + 7), blockNumber: hexN(999), blockHash: pad(i === 0 ? 999 : 998), data: hexN(7000) }));
  logs.unshift({ topics: [TOPIC, pad(BigInt(CAP.to)), pad(20)], transactionHash: pad(99), transactionIndex: "0x0", logIndex: "0x0", blockNumber: hexN(999), blockHash: pad(999), data: hexN(200000) });
  await assert.rejects(mockReader(logs, plainHeader).transfers(wallet("0x99", 9), 0, 1700000000000 - 20000, 20000), /inconsistent block hashes at 999/);
});

test("a log whose block hash differs from the header already read at that height fails the scan", async () => {
  // The reader has read the head header (block 1000) before fetching logs; a log at 1000 naming another block is rejected.
  const logs = [{ topics: [TOPIC, pad(20), pad(21)], transactionHash: pad(5), transactionIndex: "0x0", logIndex: "0x0", blockNumber: hexN(1000), blockHash: pad(0xdead), data: hexN(500000) }];
  await assert.rejects(mockReader(logs, plainHeader).transfers(wallet("0x99", 9), 0, 1700000000000 - 20000, 20000), /inconsistent block hashes at 1000/);
});

test("coverage reasons: missing supply and unsupported chains are shown; rate limits keep the previous card", async () => {
  withLookup((lookup) => {
    const trace = traceTransfers("ethereum", Array.from({ length: 6 }, (_, i) => tr(CAP.from, CAP.to, i, 20000)), lookup);
    const noSupply = buildProbeCase(caseInput({ trace, price: 1 }));
    assert.match(noSupply.coverage.join(), /总供应量读取失败/);
    const withSupply = buildProbeCase(caseInput({ trace, price: 1, totalSupply: 1e9, coverage: ["暂不支持的链：sui，这些链上的转账未追踪"] }));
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

test("internal-sweep cards keep their rule text (no model call)", async () => {
  await withLookup(async (lookup) => {
    const trace = traceTransfers("ethereum", Array.from({ length: 6 }, (_, i) => tr(CAP.from, CAP.to, i, 20000)), lookup);
    const card = buildProbeCase(caseInput({ trace, price: 1 }));
    let called = 0;
    await aiRewrite(card, { AI_SUMMARY_BASE_URL: "https://example.invalid", AI_SUMMARY_API_KEY: "fixture" }, async () => {
      called++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ verdict: "mock", why: ["x", "y"], next: ["x", "y"] }) } }] });
    });
    assert.equal(called, 0);
  });
});
