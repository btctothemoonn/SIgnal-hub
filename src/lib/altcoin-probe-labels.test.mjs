import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLabelLookup, importProbeLabels, mapSeedLabel } from "./altcoin-probe-labels.ts";

const address = "0x0123456789abcdef0123456789abcdef01234567";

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
