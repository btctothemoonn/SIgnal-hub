import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createLabelLookup } from "./altcoin-probe-labels.ts";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { activeReceipts, openProbeStore, readProbeSnapshot } from "./altcoin-probe-worker.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";

const lookup = (chain, address) =>
  address === "ex"
    ? { chain, address, role: "exchange_hot", exchange: "EX", label: "EX", source: "label_db" }
    : null;
const t = (from, to, amount, atMs, logIndex) => ({
  from,
  to,
  amount,
  atMs,
  tx: "tx" + logIndex,
  blockNumber: 1,
  transactionIndex: 0,
  logIndex,
});

test("an earlier sweep cannot receive credit from a later deposit in the same block", () => {
  assert.deepEqual(
    traceTransfers("ethereum", [t("a", "r", 100, 1000, 5), t("r", "ex", 100, 1000, 2)], lookup).flows,
    [],
  );
});
test("inventory consumed before a sweep stays consumed; later replenishment cannot fund earlier unrelated paths", () => {
  const transfers = [
    t("a", "r", 100, 1000, 1),
    t("r", "other", 20, 2000, 2),
    t("r", "ex", 100, 3000, 3),
    t("b", "r", 20, 4000, 4),
  ];
  const result = traceTransfers("ethereum", transfers, lookup);
  assert.equal(result.flows[0].amount, 80);
  assert.deepEqual(result.flows[0].sources, ["a"]);
  assert.deepEqual(result.path.flatMap((row) => row.transfers.map((x) => x.tx)).sort(), ["tx1", "tx3"]);
});
test("nonce-only exchange labels create neither a deposit nor a withdrawal", () => {
  const nonceLabel = (chain, address) =>
    address === "ex" ? { ...lookup(chain, address), source: "nonce" } : null;
  const trace = traceTransfers(
    "ethereum",
    [t("a", "ex", 2e6, 1000, 0), t("ex", "b", 2e6, 2000, 1)],
    nonceLabel,
  );
  assert.deepEqual(trace.flows, []);
  assert.deepEqual(trace.withdrawals, []);
});

const fixture = JSON.parse(readFileSync(new URL("./altcoin-probe-receipts.json", import.meta.url), "utf8"));
test("high nonce annotates a large receipt without exchange attribution or push", async () => {
  const transfers = [t("sender", "unknown", 2e6, 1000, 0)];
  const trace = traceTransfers("base", transfers, lookup);
  const reader = { rpc: async (method, params) => {
    assert.equal(method, "eth_getTransactionCount");
    assert.deepEqual(params, ["unknown", "0x1"]);
    return "0x30d40";
  } };
  const receipts = await activeReceipts(reader, trace, transfers, 1);
  const input = { symbol: "TEST", chain: "base", contract: "token", trigger: "exit",
    nowMs: 1000, openedAtMs: 1000, change24hPct: 0, price: 1, totalSupply: null, closes: [],
    trace, positioning: { oiChange24hPct: null, retailLongShort: null, topLongShort: null }, hlPosition: null };
  const card = buildProbeCase({ ...input, activeReceipts: receipts });
  assert.match(card.headline, /未识别地址（高活跃）/);
  assert.doesNotMatch(JSON.stringify(card), /交易所|充值|提币/);
  assert.equal(card.path[0].transfers[0].tx, transfers[0].tx);
  assert.equal(shouldPush(card), false);
  assert.deepEqual(await activeReceipts({ rpc: async () => "0x1" }, trace, transfers, 1), []);
  assert.equal(buildProbeCase(input), null);
});
for (const symbol of ["ZETA", "STRK"])
  test(symbol + " RPC logs survive exact timestamp lookup, attribution and SQLite roundtrip", async () => {
    const logs = fixture.filter((r) => r.symbol === symbol);
    const hex = (n) => "0x" + n.toString(16);
    const hexBlock = (n) => "0x" + n.toString(16).padStart(64, "0");
    const topic = (a) => "0x" + a.slice(2).padStart(64, "0");
    const headers = new Map(logs.map((r) => [r.blockNumber, r.atMs]));
    const first = logs[0],
      last = logs.at(-1);
    // Variable block intervals ensure interpolation cannot accidentally pass.
    const head = last.blockNumber + 10;
    const time = (n) =>
      headers.get(n) ??
      (n < first.blockNumber
        ? first.atMs - (first.blockNumber - n) * 12000
        : last.atMs + (n - last.blockNumber) * 12000);
    const reader = new ChainReader("ethereum", ["mock"], async (_url, req) => {
      const payload = JSON.parse(req.body);
      const header = (tag) => ({
        number: tag,
        timestamp: hex(time(Number(tag)) / 1000),
        hash: hexBlock(Number(tag)),
      });
      if (Array.isArray(payload))
        return Response.json(payload.toReversed().map((r) => ({ id: r.id, result: header(r.params[0]) })));
      const { method, params } = payload;
      let result;
      if (method === "eth_blockNumber") result = hex(head);
      else if (method === "eth_getBlockByNumber") result = header(params[0]);
      else if (method === "eth_getLogs")
        result = logs
          .filter(
            (r) => r.blockNumber >= Number(params[0].fromBlock) && r.blockNumber <= Number(params[0].toBlock),
          )
          .map((r) => ({
            topics: ["transfer", topic(r.from), topic(r.to)],
            data: hex(BigInt(r.rawAmount)),
            blockNumber: hex(r.blockNumber),
            blockHash: hexBlock(r.blockNumber),
            transactionHash: r.tx,
            transactionIndex: hex(r.transactionIndex),
            logIndex: hex(r.logIndex),
          }));
      else throw Error(method);
      return Response.json({ result });
    });
    const transfers = await reader.transfers(first.token, 18, first.atMs - 12000, 1);
    assert.deepEqual(
      transfers.map((r) => r.atMs),
      logs.map((r) => r.atMs),
    );
    const labels = new DatabaseSync(":memory:");
    let trace;
    try {
      const lookup = createLabelLookup(labels);
      assert.equal(lookup("ethereum", last.to).exchange, symbol === "STRK" ? "Binance" : "Bitvavo");
      assert.equal(lookup("base", last.to), null);
      trace = traceTransfers("ethereum", transfers, lookup);
    } finally { labels.close(); }
    const card = buildProbeCase({
      symbol,
      chain: "ethereum",
      contract: first.token,
      trigger: "exit",
      nowMs: last.atMs,
      openedAtMs: first.atMs,
      change24hPct: 0,
      price: 1,
      totalSupply: null,
      closes: [],
      trace,
      positioning: {
        oiChange24hPct: null,
        retailLongShort: null,
        retailLongShortBefore: null,
        topLongShort: null,
      },
      hlPosition: null,
    });
    const store = openProbeStore(":memory:");
    try {
      store.open({ ...card, perp: symbol + "USDT" });
      store.saveCard(card.id, card, []);
      const saved = readProbeSnapshot(last.atMs, store).cases[0];
      assert.equal(
        saved.amountTokens,
        symbol === "STRK" ? 9054296 : Number(5435713130593424373729895n) / 1e18,
      );
      const evidence = saved.path.flatMap((row) => row.transfers);
      assert.ok(evidence.every(t => t.chain === "ethereum"));
      assert.deepEqual(
        evidence.map((r) => [r.tx, r.blockNumber, r.transactionIndex, r.logIndex, r.atMs, r.rawAmount]),
        logs.map((r) => [r.tx, r.blockNumber, r.transactionIndex, r.logIndex, r.atMs, r.rawAmount]),
      );
    } finally {
      store.close();
    }
  });
test("legacy unverified cards and pending v1 sends do not escape during rollout", () => {
  const store = openProbeStore(":memory:"),
    signals = openMarketSignalsStore(":memory:");
  try {
    store.open({ id: "old", symbol: "STRK", perp: "STRKUSDT", trigger: "exit", openedAtMs: 1000 });
    store.saveCard("old", { headline: "old" }, ["大户充值"]);
    store.setMeta("dayVerdict", "old");
    assert.deepEqual(readProbeSnapshot(1000, store).cases, []);
    assert.equal(readProbeSnapshot(1000, store).dayVerdict, null);
    assert.deepEqual(store.openCases(1000)[0].pushed, ["大户充值"]);
    assert.equal(
      signals.revalidate(
        {
          source: "signals",
          stage: "altcoin_probe",
          ruleVersion: "altcoin-probe-v1",
          expiresAt: new Date(100000).toISOString(),
        },
        2000,
      ),
      false,
    );
  } finally {
    store.close();
    signals.close();
  }
});

test("unrelated project and whale funding at one deposit cannot produce a million-dollar project push", () => {
  const labels = (chain, address) =>
    address === "project"
      ? { address, chain, role: "project", source: "own_db", label: "foundation" }
      : lookup(chain, address);
  const trace = traceTransfers(
    "ethereum",
    [
      t("project", "relay", 20_000, 1000, 1),
      t("whale", "relay", 990_000, 2000, 2),
      t("relay", "ex", 1_010_000, 3000, 3),
    ],
    labels,
  );
  assert.deepEqual(
    trace.flows.map((f) => [f.sources, f.amount]),
    [
      [["whale"], 990_000],
      [["project"], 20_000],
    ],
  );
  assert.ok(trace.flows.every((f) => f.amount < 1_000_000));
  assert.deepEqual(
    trace.path.at(-1).transfers.map((t) => [t.amount, t.creditedAmount]),
    [[1_010_000, 990_000]],
  );
});

test("sub-threshold debits spend the relay's inventory, including at the collector entry point", async () => {
  const wallet = (n) => "0x" + n.toString(16).padStart(40, "0");
  const hash = (n) => "0x" + n.toString(16).padStart(64, "0");
  const source = wallet(1),
    relay = wallet(2),
    exchange = wallet(3),
    token = wallet(4);
  const transfers = [
    [source, relay, 1e6],
    ...Array.from({ length: 100 }, (_, i) => [relay, wallet(10 + i), 1e4]),
    [relay, exchange, 1e6],
  ];
  const topic = (a) => "0x" + a.slice(2).padStart(64, "0");
  const reader = new ChainReader("base", ["mock"], async (_url, req) => {
    const { method, params } = JSON.parse(req.body);
    if (method === "eth_blockNumber") return Response.json({ result: "0x1" });
    if (method === "eth_getBlockByNumber")
      return Response.json({ result: { number: params[0], timestamp: "0x2", hash: hash(1) } });
    const logs = transfers.map(([from, to, amount], i) => ({
      topics: ["transfer", topic(from), topic(to)],
      data: "0x" + amount.toString(16),
      blockHash: hash(1),
      blockNumber: "0x1",
      transactionHash: hash(i + 10),
      transactionIndex: "0x0",
      logIndex: "0x" + i.toString(16),
    }));
    return Response.json({ result: logs });
  });
  const logs = await reader.transfers(token, 0, 2000, 20_000);
  assert.equal(logs.filter((t) => t.inventoryOnly).length, 100);
  assert.deepEqual(
    traceTransfers("base", logs, (chain, address) =>
      address === exchange
        ? { address, chain, role: "exchange_hot", exchange: "EX", label: "EX", source: "label_db" }
        : null,
    ).flows,
    [],
  );
});

test("busy tokens fit the RPC budget and use the hash and exact timestamp of each mined block", async () => {
  const hash = (n) => "0x" + n.toString(16).padStart(64, "0");
  const hex = (n) => "0x" + n.toString(16);
  const header = (n) => ({ number: hex(n), hash: hash(n), timestamp: hex(1000 + n * 2) });
  let calls = 0,
    batches = 0,
    wrongHash = false;
  const mocked = async (_url, req) => {
    calls++;
    const p = JSON.parse(req.body);
    if (Array.isArray(p)) {
      batches++;
      assert.ok(p.length <= 20);
      return Response.json(
        p
          .toReversed()
          .map((r) => ({
            id: r.id,
            result: { ...header(Number(r.params[0])), ...(wrongHash ? { hash: hash(999) } : {}) },
          })),
      );
    }
    if (p.method === "eth_blockNumber") return Response.json({ result: hex(181) });
    if (p.method === "eth_getBlockByNumber") return Response.json({ result: header(Number(p.params[0])) });
    const logs = Array.from({ length: 180 }, (_, i) => i + 1).map((n) => ({
      topics: ["transfer", hash(1), hash(2)],
      data: "0xff",
      blockNumber: hex(n),
      blockHash: hash(n),
      transactionHash: hash(n),
      transactionIndex: "0x0",
      logIndex: "0x0",
    }));
    return Response.json({ result: logs });
  };
  const read = () => new ChainReader("bsc", ["mock"], mocked, 30).transfers("token", 0, 1002000, 1);
  const found = await read();
  assert.equal(found.length, 180);
  assert.equal(found.at(-1).atMs, 1360000);
  assert.ok(calls <= 30 && batches > 0);
  const store = openProbeStore(":memory:");
  try {
    const resume = (budget) => new ChainReader("bsc", ["mock"], mocked, budget, store.headers)
      .transfers("token", 0, 1002000, 1);
    const coldCalls = calls;
    batches = 0;
    await assert.rejects(resume(coldCalls - 3), /budget used up/);
    assert.ok(batches > 0);
    batches = 0;
    assert.deepEqual(await resume(coldCalls - 3), found);
    assert.equal(batches, 3, "only unfinished header batches are requested again");
    assert.equal(store.headers.get("base", 120, hash(120)), undefined);
    assert.equal(store.headers.get("bsc", 120, hash(999)), undefined);
    assert.equal(store.headers.get("bsc", 120, hash(120)), 1240000);
    store.headers.prune(2000000);
    assert.equal(store.headers.get("bsc", 120, hash(120)), undefined);
  } finally { store.close(); }
  wrongHash = true;
  await assert.rejects(read, /changed block/);
});
