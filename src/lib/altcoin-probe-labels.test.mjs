import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildProbeCase } from "./altcoin-probe-case.ts";
import { createLabelLookup, importProbeLabels, mapSeedLabel } from "./altcoin-probe-labels.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";

const address = "0x0123456789abcdef0123456789abcdef01234567";

test("STRK replay names Binance 151 and the 2/3 WalletSimple without attributing project ownership", () => {
  const db = new DatabaseSync(":memory:");
  const wallet = "0x7e65bb7ae3e7bf4fc08fbf9ecf06816cb1882320";
  const relay = "0xb8ff000000000000000000000000000000000000";
  const deposit = "0x112c5698e6ce9ab30ad4654de9005c2481f3e333";
  const binance = "0x690c3eebf6ee237f00fc96f9766282f096c191cc";
  const now = Date.parse("2026-12-08T20:00:00Z");
  try {
    const lookup = createLabelLookup(db);
    assert.equal(lookup("ethereum", binance.toUpperCase()).label, "Binance 151");
    assert.equal(lookup("base", wallet), null);
    assert.equal(lookup("bsc", binance), null);
    const trace = traceTransfers("ethereum", [
      { from: wallet, to: relay, amount: 9054296, atMs: Date.parse("2026-12-08T19:16:23Z"), tx: "1" },
      { from: relay, to: deposit, amount: 9054680, atMs: Date.parse("2026-12-08T19:42:11Z"), tx: "2" },
      { from: deposit, to: binance, amount: 9054680, atMs: Date.parse("2026-12-08T19:48:11Z"), tx: "3" },
    ], lookup);
    const card = buildProbeCase({
      symbol: "STRK", chain: "ethereum", contract: address, trigger: "running", nowMs: now, openedAtMs: now,
      price: 0.15, change24hPct: 0, totalSupply: null, closes: [], hlPosition: null, trace,
      positioning: { oiChange24hPct: null, retailLongShort: null, retailLongShortBefore: null, topLongShort: null },
    });
    assert.equal(card.tag, "大户充值");
    assert.match(card.headline, /2\/3 WalletSimple 多签 0x7e65 32 分钟内打进 Binance/);
    assert.equal(card.stats[1].sub, "2/3 WalletSimple");
    assert.equal(card.path[0].from, "多签 0x7e65");
    assert.equal(card.path.at(-1).to, "Binance 151 热钱包");
    assert.equal(card.amountTokens, 9054680);
    assert.doesNotMatch(card.why.join(" "), /项目方|直接充值/);

    importProbeLabels(db, [{ ...lookup("ethereum", binance), label: "Binance manual", source: "own_db" }]);
    assert.equal(lookup("ethereum", binance).label, "Binance manual");
  } finally {
    db.close();
  }
});

test("maps named exchange wallets, market makers, bridges and DEX routers", () => {
  const cases = [
    ["KuCoin 20", ["kucoin"], "exchange_hot", "KuCoin"],
    ["Coinbase: Cold Wallet 2", ["exchange"], "exchange_hot", "Coinbase"],
    ["Deribit 1", ["exchange"], "exchange_hot", "Deribit"],
    ["Wintermute: Wallet 1", ["wintermute"], "market_maker"],
    ["Jump Trading 1", [], "market_maker"],
    ["DWF Labs 1", [], "market_maker"],
    ["Flowdesk 1", [], "market_maker"],
    ["GSR Markets 1", [], "market_maker"],
    ["Amber Group 1", [], "market_maker"],
    ["Cumberland DRW 1", [], "market_maker"],
    ["Base: L2 Standard Bridge", ["bridge"], "bridge"],
    ["Uniswap: Universal Router", ["uniswap", "router"], "dex"],
  ];
  for (const [label, tags, role, exchange] of cases) {
    assert.deepEqual(mapSeedLabel("ethereum", address, label, tags), {
      address, chain: "ethereum", label, role, source: "label_db",
      ...(exchange ? { exchange } : {}),
    });
  }
  assert.equal(mapSeedLabel("ethereum", address, "Uniswap: Pool", ["dex"]), null);
  assert.equal(mapSeedLabel("ethereum", address, "KuCoin: User Deposit", ["exchange"]), null);
  assert.equal(mapSeedLabel("ethereum", address, "Maker: Treasury", ["maker"]), null);
  assert.equal(mapSeedLabel("ethereum", address, "Generic Protocol: Router", ["router"]), null);
  assert.equal(mapSeedLabel("base", "0x1985EA6E...2Fdb25c87", "Coinbase 35", ["exchange"]), null);
});

test("lookup is case insensitive and chain scoped, with manual overrides", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const lookup = createLabelLookup(db);
    const seeded = mapSeedLabel("ethereum", address, "KuCoin 20", ["kucoin"]);
    assert.equal(lookup("ethereum", address), null);
    importProbeLabels(db, [{ ...seeded, address: address.toUpperCase() }]);
    assert.deepEqual(lookup("ethereum", address.toUpperCase()), seeded);
    // Exchange hot wallets are the same EOA on every EVM chain: borrowed from Ethereum, marked inferred.
    assert.deepEqual(lookup("base", address), { ...seeded, chain: "base", source: "inferred" });
    const mm = "0x00000000000000000000000000000000000000aa";
    importProbeLabels(db, [mapSeedLabel("ethereum", mm, "Wintermute", ["market-maker"])]);
    assert.equal(lookup("base", mm), null);
    const manual = { ...seeded, label: "KuCoin: verified wallet", source: "own_db" };
    importProbeLabels(db, [manual]);
    importProbeLabels(db, [seeded]);
    assert.deepEqual(lookup("ethereum", address), manual);
    assert.equal(db.prepare("SELECT count(*) AS count FROM probe_labels").get().count, 3);
  } finally {
    db.close();
  }
});

test("rolls back the entire import when an entry is invalid", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const lookup = createLabelLookup(db);
    const entry = mapSeedLabel("ethereum", address, "KuCoin 20", ["kucoin"]);
    assert.throws(() => importProbeLabels(db, [entry, { ...entry, address: "0xincomplete" }]), /Invalid probe label/);
    assert.equal(lookup("ethereum", address), null);
  } finally {
    db.close();
  }
});
