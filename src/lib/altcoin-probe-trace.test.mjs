import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { traceTransfers } from "./altcoin-probe-trace.ts";

// Real EDEN (Ethereum) transfers ≥ 1M tokens, 2026-12-08 23:20 – 12-09 01:50 UTC+8, from publicnode eth_getLogs.
const eden = JSON.parse(readFileSync(new URL("./altcoin-probe-eden-fixture.json", import.meta.url), "utf8"));
const KUCOIN = "0x58edf78281334335effa23101bbe3371b6a36a51";
const SAFES = ["0xac76d02b1d1ea4d37a7576504b800e113ff9a3bd", "0x107a0cdba237d6d8ea317f4f72e795bf912c6ebb"];
const lookup = (chain, a) => {
  if (a === KUCOIN) return { address: a, chain, label: "KuCoin 20", role: "exchange_hot", exchange: "KuCoin", source: "label_db" };
  if (SAFES.includes(a)) return { address: a, chain, label: "多签", role: "multisig", safe: { threshold: 3, owners: 4 }, source: "safe_probe" };
  return null;
};

test("a later receipt cannot fund an earlier sweep", () => {
  const legs = [
    { from: "source", to: "relay", atMs: 2000, blockNumber: 12, amount: 100, tx: "in" },
    { from: "relay", to: KUCOIN, atMs: 1000, blockNumber: 11, amount: 100, tx: "out" },
  ];
  const trace = traceTransfers("ethereum", legs, lookup);
  assert.deepEqual(trace.flows, []);
  assert.deepEqual(trace.path, []);
});

test("EDEN: two multisigs → one relay → split → KuCoin, credited ~4720 万", () => {
  const r = traceTransfers("ethereum", eden, lookup);
  assert.equal(r.flows.length, 1);
  const f = r.flows[0];
  assert.equal(f.exchange, "KuCoin");
  assert.deepEqual([...f.sources].sort(), [...SAFES].sort());
  assert.ok(Math.abs(f.amount - 47_200_000) < 300_000, `amount ${f.amount}`);
  assert.equal(f.depositAddresses.length, 6);
  assert.ok(f.hops >= 3);
});

test("EDEN path table: sources, layers, highlighted sweep into KuCoin", () => {
  const { path } = traceTransfers("ethereum", eden, lookup);
  assert.equal(path[0].from, "多签 0xac76");
  assert.equal(path[0].to, "中转 0x8679");
  const last = path.at(-1);
  assert.equal(last.highlight, true);
  assert.equal(last.to, "KuCoin 20 热钱包");
  assert.equal(last.from, "6 个充值地址");
  assert.match(last.amountText, /^47\d\d 万$/);
  for (const row of path) console.log(new Date(row.fromMs + 8 * 3600e3).toISOString().slice(5, 16), row.from, "→", row.to, row.amountText);
});
