import assert from "node:assert/strict";
import { test } from "node:test";
import { contractHoldings, holdingLabel, holdingRelations, holdingsFor, stockHoldings } from "./equity-holdings.ts";

test("contracts: stock contracts only, leveraged products folded, Korean names shown", () => {
  const held = contractHoldings([
    { symbol: "NVDLUSDT", side: "LONG" }, { symbol: "SOXSUSDT", side: "LONG" }, { symbol: "SKHYNIXUSDT", side: "SHORT" },
    { symbol: "BTCUSDT", side: "LONG" }, { symbol: "GOOGLUSDT", side: "LONG" },
  ], new Set(["NVDLUSDT", "SOXSUSDT", "SKHYNIXUSDT", "GOOGLUSDT"]));
  assert.deepEqual(held.map(h => [h.ticker, h.name, h.side, h.instrument, h.multiple ?? null]), [
    ["NVDA", "NVDA", "LONG", "NVDLUSDT", 2], ["SOXX", "SOXX", "LONG", "SOXSUSDT", -3],
    ["SKHYNIX", "SK海力士", "SHORT", "SKHYNIXUSDT", null], ["GOOG", "GOOG", "LONG", "GOOGLUSDT", null],
  ]);
  assert.deepEqual(held.map(holdingLabel), ["NVDL 2x 多", "SOXS 反向 3x 多", "合约 空", "合约 多"]);
  assert.equal(holdingsFor("NVDAUSDT", held).length, 1, "the NVDA row shows the NVDL position");
  assert.equal(holdingsFor("GOOGUSDT", held).length, 1, "GOOGL and GOOG are one company");
});

test("Tiger stocks and options: an option counts toward its underlying, a long put is bearish", () => {
  const held = stockHoldings([
    { kind: "equity", symbol: "TSLA", quantity: 10 },
    { kind: "option", symbol: "NVDA 261218P00150000", quantity: 2, option: { underlying: "NVDA", type: "PUT" } },
    { kind: "option", symbol: "AMD 261218C00200000", quantity: -1, option: { underlying: "AMD", type: "CALL" } },
    { kind: "equity", symbol: "ZERO", quantity: 0 },
  ]);
  assert.deepEqual(held.map(h => [h.ticker, h.side, h.source]), [["TSLA", "LONG", "stock"], ["NVDA", "SHORT", "option"], ["AMD", "SHORT", "option"]]);
  assert.deepEqual(held.map(holdingLabel), ["现货 多", "期权 空", "期权 空"]);
});

test("relations from the hand-kept map, never for a name held directly", () => {
  const held = contractHoldings([{ symbol: "SOXLUSDT", side: "LONG" }, { symbol: "SKHYNIXUSDT", side: "LONG" }], new Set(["SOXLUSDT", "SKHYNIXUSDT"]));
  assert.deepEqual(holdingRelations("MUUSDT", held), [
    { held: "SOXX", heldName: "SOXL", reason: "成分股" }, { held: "SKHYNIX", heldName: "SK海力士", reason: "存储同业" },
  ]);
  assert.deepEqual(holdingRelations("SNDK", held), [{ held: "SKHYNIX", heldName: "SK海力士", reason: "存储同业" }]);
  assert.deepEqual(holdingRelations("ORCL", held), []);
  const withMu = [...held, ...contractHoldings([{ symbol: "MUUSDT", side: "LONG" }], new Set(["MUUSDT"]))];
  assert.deepEqual(holdingRelations("MU", withMu), [], "held directly: shown as a holding, not a relation");
});

test("an Asian leveraged contract counts as its stock (CSOPSKHYNIX2L → SKHYNIX), 2026-12-08", () => {
  const held = contractHoldings([{ symbol: "CSOPSKHYNIX2LUSDT", side: "LONG" }], new Set(["CSOPSKHYNIX2LUSDT", "SKHYNIXUSDT"]));
  assert.deepEqual(held.map(h => [h.ticker, h.name, h.instrument, h.multiple]), [["SKHYNIX", "SK海力士", "CSOPSKHYNIX2LUSDT", 2]]);
  assert.equal(holdingsFor("SKHYNIXUSDT", held).length, 1, "the folded SKHYNIX row is marked and pinned");
  assert.equal(holdingLabel(held[0]), "CSOPSKHYNIX2L 2x 多");
});
