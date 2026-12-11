import assert from "node:assert/strict";
import { matchesSymbolQuery, normalizeSymbolQuery } from "./symbol-search.ts";

assert.equal(normalizeSymbolQuery("  $BTC  "), "btc");
assert.equal(normalizeSymbolQuery("#PEPE"), "pepe");
assert.equal(normalizeSymbolQuery(""), "");

// Empty query always matches.
assert.equal(matchesSymbolQuery("", ["BTCUSDT"]), true);
assert.equal(matchesSymbolQuery("   ", []), true);

// Case-insensitive substring match against symbols and Chinese/English names.
assert.equal(matchesSymbolQuery("pepe", ["PEPEUSDT", "PEPE"]), true);
assert.equal(matchesSymbolQuery("$pepe", ["PEPEUSDT", "PEPE"]), true);
assert.equal(matchesSymbolQuery("PEPEUSDT", ["PEPEUSDT", "PEPE"]), true);
assert.equal(matchesSymbolQuery("STRKUSDT", ["STRK"]), true);
assert.equal(matchesSymbolQuery("英伟达", ["NVDAUSDT", "NVDA", "英伟达"]), true);
assert.equal(matchesSymbolQuery("nvdl", ["NVDAUSDT", "NVDA", "英伟达", "NVDLUSDT", "NVDL"]), true);

// Non-matching queries return false.
assert.equal(matchesSymbolQuery("SOL", ["BTCUSDT", "BTC"]), false);
assert.equal(matchesSymbolQuery("ETHUSDT", ["STRK"]), false);

console.log("ok - symbol search normalization and matching");
