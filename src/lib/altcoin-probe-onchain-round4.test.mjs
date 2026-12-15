// Reproductions from the 2bb6d93 review. No live RPC, model, or push requests.
import assert from "node:assert/strict";
import test from "node:test";
import { addr, cycle, cycles, dep, hot, infer, real, real2, tr, u, v, ws } from "./altcoin-probe-test-fixtures.mjs";
import { buildProbePush } from "./altcoin-probe-worker.ts";

test("direct 2/3 Safe deposit is verified with or without a separate $20k relay", async () => {
  for (const amount of [0, 19_999, 20_000]) {
    const side = amount ? [tr(u, v, 2, amount), tr(v, real, 3, amount)] : [];
    const result = await cycle([tr(u, hot, 1, 1_200_000), ...side], { safes: [u] });
    assert.deepEqual(result.safeCalls, [[u, "threshold"], [u, "owners"]]);
    assert.equal(result.card.tag, "大户充值");
    assert.equal(result.card.amountTokens, 1_200_000);
    assert.equal(result.card.pending, undefined);
    assert.equal(result.queued, 1);
    assert.match(result.events[0].body, /2\/3 多签.*Bybit 120 万枚/);
    assert.doesNotMatch(result.events[0].body, /项目方/);
  }
});

test("unconfirmed senders stay pending, even with a side path; no probes for inferred destinations or internal sweeps", async () => {
  for (const side of [[], [tr(u, v, 2, 20_000), tr(v, real, 3, 20_000)]]) {
    const result = await cycle([tr(u, hot, 1, 1_200_000), ...side]);
    assert.deepEqual(result.safeCalls, [[u, "threshold"]]);
    assert.equal(result.card.pending.amount, 1_200_000);
    assert.equal(result.card.unverifiedSource, true);
    assert.equal(result.queued, 0);
  }
  const skipped = await cycle([tr(u, infer, 1, 1_100_000), tr(dep, hot, 2, 1_200_000)], { safes: [u, dep] });
  assert.deepEqual(skipped.safeCalls, []);
  assert.equal(skipped.queued, 0);
});

test("direct and routed sources share six probes, ranked by amount and deduplicated by full address", async () => {
  const others = Array.from({ length: 7 }, (_, i) => addr(400 + i));
  const routed = addr(800);
  const result = await cycle([
    tr(ws, real, 1, 3_000_000), // WalletSimple needs no Safe probe.
    ...others.map((a, i) => tr(a, hot, 2 + i, 500_000 + i * 100_000)),
    tr(u, hot, 10, 700_000), tr(u, hot, 11, 700_000),
    tr(routed, v, 12, 1_300_000), tr(v, real, 13, 1_300_000),
  ]);
  const expected = [u, routed, ...others.slice(-4).reverse()];
  assert.deepEqual(result.safeCalls, expected.map(a => [a, "threshold"]));
});

test("a failed owner query cannot turn a threshold alone into a verified deposit", async () => {
  const result = await cycle([tr(u, hot, 1, 1_200_000)], { safes: [u], ownersUnavailable: true });
  assert.deepEqual(result.safeCalls, [[u, "threshold"], [u, "owners"]]);
  assert.equal(result.card.unverifiedSource, true);
  assert.equal(result.card.pending.amount, 1_200_000);
  assert.equal(result.queued, 0);
});

test("a shared relay ranks each source's actual credit, not the whole group's amount or unrelated transfers", async () => {
  const small = addr(450);
  const direct = Array.from({ length: 5 }, (_, i) => addr(460 + i));
  const result = await cycle([
    tr(u, v, 1, 1_100_000), tr(small, v, 2, 30_000), tr(v, real, 3, 1_130_000),
    tr(small, addr(470), 4, 4_000_000),
    ...direct.map((a, i) => tr(a, hot, 5 + i, 700_000 - i * 50_000)),
  ], { safes: [u, small, ...direct] });
  assert.deepEqual(result.safeCalls, [u, ...direct].flatMap(a => [[a, "threshold"], [a, "owners"]]));
});

const verified = tr(ws, real, 1, 900_000);
const initial = [verified, tr(ws, infer, 2, 800_000)];
const response = n => ({
  verdict: "已核实 90 万枚，另有 " + n + " 万枚待核实",
  why: ["已转入交易所", "其中 " + n + " 万枚待核实"],
  next: ["观察归集", "核对 " + n + " 万枚待核实"],
});

test("after restart the $1.08M alert has only the current 190万 pending, never the cached 80万", async () => {
  const [first, second] = await cycles([
    { txs: initial, model: response(80) },
    { txs: [...initial, tr(ws, infer, 303, 1_100_000)], model: response(190), price: 1.2 },
  ]);
  assert.equal(first.queued, 0);
  assert.equal(first.card.verdictSource, "minimax");
  assert.ok(!("verdictEvidence" in first.card), "the private cache key must not leak into the page snapshot");
  assert.match(first.prompts[0], /80 万枚/);
  assert.equal(second.queued, 1);
  assert.equal(second.card.amountTokens, 900_000);
  assert.equal(second.card.amountUsd, 1_080_000);
  assert.equal(second.card.pending.amount, 1_900_000);
  assert.doesNotMatch([second.card.verdict, ...second.card.why, ...second.card.next].join(), /80 万枚/);
  assert.match(second.events[0].body, /打进 OKX 90 万枚/);
  assert.doesNotMatch(second.events[0].body, /80 万枚/);
  assert.equal(second.events[0].body.match(/190 万枚待核实/g)?.length, 1);
});

test("a model that repeats the pending amount cannot duplicate it in the notification", async () => {
  const { card, events } = await cycle(initial, { model: response(80), price: 1.2 });
  assert.equal(card.verdictSource, "minimax");
  assert.equal(events[0].body.match(/80 万枚待核实/g)?.length, 1);
  assert.doesNotMatch(buildProbePush({ ...card, verdict: response(99).verdict }, card.updatedAtMs).body, /99 万枚/);
});

test("unchanged cards reuse the model; clearing pending or changing its reason invalidates every cached line", async () => {
  for (const txs of [[verified], [verified, tr(u, hot, 2, 800_000)]]) {
    const [first, same, changed] = await cycles([
      { txs: initial, model: response(80) }, { txs: initial, model: response(81) }, { txs, price: 1.2 },
    ]);
    assert.deepEqual(same.prompts, []);
    assert.equal(same.card.verdict, first.card.verdict);
    assert.equal(changed.card.verdictSource, "rule");
    assert.doesNotMatch(changed.events[0].body, /跨链推断/);
    if (txs.length === 1) assert.doesNotMatch(changed.events[0].body, /待核实/);
    else assert.match(changed.events[0].body, /80 万枚待核实（来源未追溯）/);
  }
});

test("identical display text and token count cannot carry a verdict across wallets or replaced logs", async () => {
  for (const changed of [tr(ws, real2, 1, 900_000), tr(ws, real, 3, 900_000)]) {
    const [a, b] = await cycles([
      { txs: [verified], model: { ...response(80), verdict: "原钱包的旧判断" } },
      { txs: [changed] },
    ]);
    assert.equal(a.card.headline, b.card.headline);
    assert.equal(a.card.verdictSource, "minimax");
    assert.equal(b.card.verdictSource, "rule");
    assert.doesNotMatch(b.card.verdict, /旧判断/);
  }
});

test("same-size pending transfers from different wallets cannot reuse the previous explanation", async () => {
  const [a, b] = await cycles([
    { txs: [verified, tr(u, hot, 2, 800_000)], model: response(80) },
    { txs: [verified, tr(v, hot, 3, 800_000)] },
  ]);
  assert.deepEqual(a.card.pending, b.card.pending);
  assert.deepEqual(a.card.path, b.card.path);
  assert.equal(a.card.verdictSource, "minimax");
  assert.equal(b.card.verdictSource, "rule");
});

test("deposit evidence uses the credited OKX wallet, independent of the first observed OKX label", async () => {
  for (const inferredFirst of [true, false]) {
    const { card, events } = await cycle([
      tr(ws, infer, inferredFirst ? 1 : 2, 800_000), tr(ws, real, inferredFirst ? 2 : 1, 1_200_000),
    ]);
    const terminal = card.path.find(row => row.highlight);
    assert.equal(terminal.transfers[0].to, real);
    assert.ok(card.why[0].includes(terminal.to));
    assert.doesNotMatch(card.why[0], /跨链推断/);
    assert.equal(card.amountTokens, 1_200_000);
    assert.equal(card.pending.amount, 800_000);
    assert.match(events[0].body, /另有 80 万枚待核实（跨链推断标签）/);
  }
});

test("same-name withdrawals grade every wallet, marker and amount separately, in either order", async () => {
  for (const inferredFirst of [true, false]) {
    const { card } = await cycle([
      tr(real, u, inferredFirst ? 2 : 1, 600_000), tr(infer, v, inferredFirst ? 1 : 2, 400_000),
    ], { model: response(80) });
    assert.equal(card.amountTokens, 1_000_000);
    assert.equal(card.path.length, 2);
    assert.equal(card.markers.length, 2);
    for (const row of card.path) {
      const inferred = row.transfers[0].from === infer;
      assert.equal(row.from, inferred ? "OKX（跨链推断）" : "OKX");
      assert.equal(card.markers.find(m => m.amount === row.amount).text.includes("跨链推断"), inferred);
    }
    assert.match(card.headline, /OKX 60 万枚/);
    assert.match(card.headline, /OKX（跨链推断） 40 万枚/);
    assert.match(card.verdict, /OKX（跨链推断） 40 万枚/);
    assert.match(card.why.join(), /40 万枚/);
    assert.doesNotMatch(card.why.join(), /转出的交易所地址只有/);
  }
});
