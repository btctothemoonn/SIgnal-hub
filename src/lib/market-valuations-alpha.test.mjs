import assert from "node:assert/strict";
import { contractUnit, fillAlphaValuations, pickByPrice } from "./market-valuations-alpha.ts";

assert.deepEqual(contractUnit("1000PEPEUSDT"), { base: "PEPE", multiplier: 1000 });
assert.deepEqual(contractUnit("BLUAIUSDT"), { base: "BLUAI", multiplier: 1 });
assert.equal(pickByPrice([{ p: 1 }, { p: 1.1 }], (x) => x.p, 1), null, "two close candidates are ambiguous");
assert.deepEqual(pickByPrice([{ p: 1 }, { p: 50 }], (x) => x.p, 1.05), { p: 1 });
assert.deepEqual(pickByPrice([{ p: 1, c: 5 }, { p: 1, c: 900 }], (x) => x.p, 1, (x) => x.c), { p: 1, c: 900 }, "a 10x-larger coin beats its bridged copy");
assert.equal(pickByPrice([{ p: 1, c: 200 }, { p: 1, c: 900 }], (x) => x.p, 1, (x) => x.c), null, "comparable caps stay ambiguous");

const markets = [{ symbol: "BLUAIUSDT", price: 0.00615 }, { symbol: "1000ABCUSDT", price: 2 }, { symbol: "OKUSDT", price: 1 }];
const missing = markets.map(({ symbol }) => ({ symbol, marketCapUsd: null, fdvUsd: null }));
const tokens = [
  { symbol: "BLUAI", price: "0.00607", marketCap: "7453834.6", fdv: "60698978.9" },
  { symbol: "BLUAI", price: "3.2", marketCap: "1", fdv: "1" },
  { symbol: "ABC", price: "0.002", marketCap: "500", fdv: "900" },
  { symbol: "OK", price: "9", marketCap: "1", fdv: "1" },
];
const filled = await fillAlphaValuations(markets, missing, { fetchImpl: async () => Response.json({ data: tokens }) });
assert.deepEqual(filled, [
  { symbol: "BLUAIUSDT", marketCapUsd: 7453834.6, fdvUsd: 60698978.9 },
  { symbol: "1000ABCUSDT", marketCapUsd: 500, fdvUsd: 900 },
  { symbol: "OKUSDT", marketCapUsd: null, fdvUsd: null },
]);
const kept = [{ symbol: "BLUAIUSDT", marketCapUsd: 1, fdvUsd: null }];
assert.deepEqual(await fillAlphaValuations(markets, kept, { fetchImpl: async () => Response.json({ data: tokens }) }),
  [{ symbol: "BLUAIUSDT", marketCapUsd: 1, fdvUsd: 60698978.9 }]);
let calls = 0;
const complete = [{ symbol: "BLUAIUSDT", marketCapUsd: 1, fdvUsd: 2 }];
assert.deepEqual(await fillAlphaValuations(markets, complete, { fetchImpl: async () => { calls++; return Response.json({}); } }), complete);
assert.equal(calls, 0);
assert.deepEqual(await fillAlphaValuations(markets, missing, { fetchImpl: async () => { throw new Error("offline"); } }), missing);
console.log("ok - Binance Alpha fills gaps only from the token priced like the contract");
