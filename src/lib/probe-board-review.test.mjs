import assert from "node:assert/strict";
import test from "node:test";
import { cycle, infer, real, token, tr, u, v, ws } from "./altcoin-probe-test-fixtures.mjs";
import { applyOnchainIngest } from "./onchain-scan-ingest.ts";
import { buildOverviewMetrics, normalizeProbeItems } from "./probe-board-model.ts";

function board(cases, events = []) {
  const probe = { cases, calendar: [], errors: [] };
  const onchain = events.length ? { events, profiles: [], status: { chains: [], usage: { cu: 0 } } } : null;
  const items = normalizeProbeItems(probe, onchain);
  const tiles = buildOverviewMetrics(probe, onchain, items);
  return { items, flow: tiles.find(t => t.id === "flow-usd"), tracking: tiles.find(t => t.id === "tracking") };
}

const rewrite = {
  verdict: "主路径 120 万枚，另有 80 万枚待核实",
  why: ["转入 OKX", "另有跨链推断标签 80 万枚待核实"],
  next: ["观察归集", "核对地址"],
};

for (const inferredFirst of [true, false]) {
  const order = inferredFirst ? "inferred first" : "confirmed first";
  for (const model of [undefined, rewrite]) {
    const source = model ? "minimax" : "rule";
    test("verified deposit excludes only the pending amount, " + source + ", " + order, async () => {
      const { card } = await cycle([
        tr(ws, infer, inferredFirst ? 1 : 2, 800_000), tr(ws, real, inferredFirst ? 2 : 1, 1_200_000),
      ], { model });
      assert.equal(card.verdictSource, source);
      assert.match(card.why.join(" "), /跨链推断/);
      assert.equal(card.pending.amount, 800_000);
      const { items: [item], flow } = board([card]);
      assert.equal(item.confirmedAmountUsd, 1_200_000);
      assert.equal(item.sourceConfidence, "confirmed_exchange");
      assert.equal(flow.value, "120 万美元");
      assert.match(flow.sub, /进所抛压 1/);
      assert.ok(item.statusPills.some(p => p.label === "另有 80 万枚待核实"));
      assert.match(item.rigorNotes.join(" "), /待核实 800,000 枚/);
    });
  }

  test("mixed withdrawal counts just the verified transfer, " + order, async () => {
    const { card } = await cycle([
      tr(infer, v, inferredFirst ? 1 : 2, 400_000), tr(real, u, inferredFirst ? 2 : 1, 600_000),
    ]);
    const { items: [item], flow } = board([card]);
    assert.equal(item.amountTokens, 1_000_000);
    assert.equal(item.confirmedAmountUsd, 600_000);
    assert.equal(flow.value, "60 万美元");
  });
}

test("multi-hop project deposit counts the credited amount once and still respects inferred paths", async () => {
  const { card } = await cycle([tr(ws, real, 1, 1_200_000), tr(ws, infer, 2, 800_000)]);
  const terminal = card.path[0];
  const relay = { ...terminal, from: "项目方钱包", to: "中转地址", highlight: false };
  const project = { ...card, tag: "项目方充值", path: [relay, { ...terminal, from: relay.to }] };
  assert.equal(board([project]).flow.value, "120 万美元");
  const inferred = { ...project, path: [relay, { ...terminal, to: "OKX（跨链推断）" }] };
  assert.equal(board([inferred]).items[0].confirmedAmountUsd, 0);
  assert.equal(board([{ ...project, unverifiedSource: true }]).items[0].confirmedAmountUsd, 0);
});

const origin = tr(real, u, 1, 9_518_000);
const batch = {
  id: "split-292", kind: "dispersal", chain: origin.chain, contract: token, symbol: "DEMO",
  firstSeenMs: origin.atMs, updatedMs: origin.atMs + 60_000, headline: "批量分发",
  facts: {
    originTx: origin.tx, originLog: origin.logIndex, source: u, originAmount: origin.amount,
    distributed: 1_460_000, recipients: 292, remaining: 8_058_000,
  },
};

function ingest(db, nowMs) {
  const payload = {
    v: 1, generatedAtMs: nowMs, batchId: "split-292-demo", events: [batch], profiles: [],
    status: { chains: [], usage: {}, coverage: [] },
  };
  assert.equal(applyOnchainIngest(db, JSON.stringify(payload), nowMs).status, 200);
}

test("exact origin match uses a neutral distribution card, without doubling the scan or the withdrawal", async () => {
  const { card } = await cycle([origin], { prepare: ingest });
  assert.equal(card.dispersals[0].eventId, batch.id);
  const { items, tracking, flow } = board([card], [batch]);
  const item = items.find(i => i.sourceKind === "probe");
  assert.equal(item.category, "dispersal");
  assert.equal(item.tag, "批量分发");
  assert.equal(item.probeCase.tag, "大额转入");
  assert.equal(item.tone, "neutral");
  assert.equal(item.confirmedAmountUsd, origin.amount);
  assert.equal(item.amountDisplay, "951.8 万枚");
  assert.match(item.structuredFacts.map(f => f.text).join(" "), /292 个地址.*146 万.*805\.8 万/);
  assert.doesNotMatch(JSON.stringify(item.rigorNotes), /仅因高活跃/);
  assert.match(flow.sub, /进所抛压 0/);
  assert.equal(tracking.value, "1 项");
});

test("matching a distribution neither certifies an unknown origin nor promotes an inferred withdrawal", async () => {
  const { card } = await cycle([origin, tr(infer, v, 2, 400_000)], { prepare: ingest });
  const { items: [mixed] } = board([card]);
  assert.equal(mixed.sourceConfidence, "cross_chain_inferred");
  assert.equal(mixed.confirmedAmountUsd, origin.amount);
  const { items: [unknown] } = board([{ ...card, withdrawal: false }]);
  assert.equal(unknown.category, "dispersal");
  assert.equal(unknown.sourceConfidence, "unknown");
  assert.equal(unknown.confirmedAmountUsd, 0);
  assert.doesNotMatch(unknown.sourceEvidenceNote ?? "", /仅因高活跃/);
  const { items: [unlinked] } = board([{ ...card, withdrawal: false, dispersals: [] }]);
  assert.equal(unlinked.category, "other");
  assert.match(unlinked.sourceEvidenceNote, /高活跃/);
});

function followUp(fields) {
  const { items: [item] } = board([], [{ ...batch, facts: { ...batch.facts, ...fields } }]);
  return { item, details: item.structuredFacts.map(f => f.text).join(" ") };
}

test("a mixed wallet spent 207000 but at most 7000 belong to this batch", () => {
  const { item, details } = followUp({
    walletTotalOut: 207_000, attributableTotalUpper: 7_000, attributionUncertain: true,
    secondaryRecipients: 1, walletSecondaryAmount: 207_000, secondaryAmount: 7_000,
  });
  assert.match(details, /钱包实际总转出 20\.7 万枚/);
  assert.match(details, /本批可归因上限 7,000枚/);
  assert.match(details, /二次转出.*20\.7 万枚.*7,000枚/);
  assert.ok(item.statusPills.some(p => p.label === "归因不确定"));
  assert.match(item.watchPoint, /归因不确定/);
});

test("the total is independent of any one destination and zero is a known ceiling", () => {
  const { item, details } = followUp({
    walletTotalOut: 210_000, attributableTotalUpper: 7_000, attributionUncertain: true,
    exchangeRecipients: 1, walletExchangeAmount: 3_000, exchangeAmount: 0,
    secondaryRecipients: 1, walletSecondaryAmount: 207_000, secondaryAmount: 7_000,
  });
  assert.match(details, /钱包实际总转出 21 万枚/);
  assert.match(details, /回流交易所.*3,000枚.*上限 0枚/);
  assert.match(item.watchPoint, /3,000枚/);
  assert.doesNotMatch(item.watchPoint, /集中抛压/);
});

test("migrated unknown limits never turn into zero, even when there are known receipts", () => {
  const { item, details } = followUp({
    walletTotalOut: 207_000, attributableTotalUpper: null, attributionUncertain: true,
    exchangeRecipients: 1, walletExchangeAmount: 207_000, exchangeAmount: null,
  });
  assert.match(details, /本批可归因上限 未知/);
  assert.match(item.watchPoint, /20\.7 万枚/);
  assert.doesNotMatch(item.watchPoint, /（0枚）/);
});

test("legacy amounts remain observations with no invented total or ceiling", () => {
  const { item, details } = followUp({ secondaryRecipients: 1, secondaryAmount: 7_000, exchangeRecipients: 2, exchangeAmount: 8_000 });
  assert.match(details, /二次转出.*7,000枚/);
  assert.match(item.watchPoint, /8,000枚/);
  assert.doesNotMatch(details, /上限|钱包实际总转出|归因不确定/);
});

test("even when the wallet and ceiling agree, the ceiling is not a confirmed destination", () => {
  const { item, details } = followUp({
    walletTotalOut: 7_000, attributableTotalUpper: 7_000, attributionUncertain: false,
    secondaryRecipients: 1, walletSecondaryAmount: 7_000, secondaryAmount: 7_000,
  });
  assert.match(details, /钱包实际总转出 7,000枚.*本批可归因上限 7,000枚/);
  assert.doesNotMatch(details + JSON.stringify(item.statusPills), /归因不确定/);
});

test("a partial new snapshot cannot promote a category ceiling to an observed wallet amount", () => {
  const { details } = followUp({ attributableTotalUpper: 7_000, secondaryRecipients: 1, secondaryAmount: 7_000 });
  assert.match(details, /钱包实际总转出 未知.*本批可归因上限 7,000枚/);
  assert.match(details, /二次转出 1 个地址.*钱包 未知.*上限 7,000枚/);
});

test("a small positive wallet spend and a zero batch ceiling remain distinguishable", () => {
  const { details } = followUp({
    walletTotalOut: 0.00001, attributableTotalUpper: 0, attributionUncertain: true,
    secondaryRecipients: 1, walletSecondaryAmount: 0.00001, secondaryAmount: 0,
  });
  assert.match(details, /钱包实际总转出 <0\.0001枚.*本批可归因上限 0枚/);
});
