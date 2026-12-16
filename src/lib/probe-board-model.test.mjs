import assert from "node:assert/strict";
import {
  buildOverviewMetrics,
  classifyDispersalSource,
  filterProbeItems,
  getScanHealthSummary,
  normalizeProbeItems,
  parseByExchange,
  parseSafeList,
  parseTxHashes,
} from "./probe-board-model.ts";

const BASE_MS = Date.parse("2026-12-16T08:00:00Z");

const baseCase = (overrides = {}) => ({
  id: "EDEN-1",
  symbol: "EDEN",
  chain: "ethereum",
  contract: "0x1559fa1b8f28238fd5d76d9f434ad86fd20d1559",
  openedAtMs: BASE_MS - 3_600_000,
  updatedAtMs: BASE_MS - 600_000,
  trigger: "exit",
  change24hPct: -11.4,
  price: 0.1,
  tag: "项目方充值",
  headline: "多签转入 KuCoin 4720 万枚",
  detail: "经中转地址分 6 笔进入 KuCoin 20",
  amountTokens: 47_200_000,
  amountUsd: 4_720_000,
  amountTone: "sell",
  stats: [],
  path: [
    {
      fromMs: BASE_MS - 3_600_000,
      toMs: BASE_MS - 3_000_000,
      from: "项目多签 0xac76",
      to: "KuCoin 20",
      amount: 47_200_000,
      amountText: "4720 万",
      highlight: true,
    },
  ],
  derivatives: { oiChange24hPct: -14.2, retailLongShort: 1.86, topLongShort: 0.74, hlPosition: "Top 空单净增 $185 万" },
  why: ["测试原因"],
  next: ["盯紧多签余额变化"],
  verdict: "短线抛压明显",
  verdictSource: "minimax",
  priceSeries: [],
  markers: [],
  sources: ["Etherscan"],
  ...overrides,
});

const confirmedDispersalEvent = {
  id: "disp-o-confirmed",
  kind: "dispersal",
  symbol: "O",
  chain: "base",
  contract: "0x0000000000000000000000000000000000000001",
  firstSeenMs: BASE_MS - 7_200_000,
  updatedMs: BASE_MS - 120_000,
  headline: "0x4bd5…43ea 从 Bitget 提出 951.8 万 枚后，分发给 292 个地址共 146 万 枚",
  facts: {
    status: "active",
    source: "0x4bd50000000000000000000000000000000043ea",
    exchange: "Bitget",
    originTx: "0x" + "1".repeat(64),
    originAmount: 9_518_000,
    recipients: 292,
    distributed: 1_460_000,
    remaining: 8_058_000,
    freshRecipients: 290,
    firstLegMs: BASE_MS - 6_000_000,
    lastLegMs: BASE_MS - 300_000,
    growth: "230 → 292",
    checked: 50,
    withGas: 3,
    gasTopups: 2,
    holding: 48,
    heldTokens: 1_400_000,
    exchangeRecipients: 0,
    exchangeAmount: 0,
    secondaryRecipients: 1,
    secondaryAmount: 5_000,
    usedPriorHoldings: false,
    balanceStopped: false,
  },
};

const unknownSourceDispersalEvent = {
  id: "disp-lab-unknown",
  kind: "dispersal",
  symbol: "LAB",
  chain: "bsc",
  contract: "0x0000000000000000000000000000000000000002",
  firstSeenMs: BASE_MS - 9_000_000,
  updatedMs: BASE_MS - 300_000,
  headline: "0x17c6…c63b 分发给 317 个地址共 1049 万 枚（未见交易所提币来源）",
  facts: {
    status: "active",
    source: "0x17c600000000000000000000000000000000c63b",
    exchange: null,
    originTx: null,
    originAmount: null,
    recipients: 317,
    distributed: 10_490_000,
    remaining: 120_000,
    freshRecipients: 110,
    firstLegMs: BASE_MS - 8_000_000,
    lastLegMs: BASE_MS - 600_000,
    growth: "317",
    checked: 0,
    withGas: null,
    gasTopups: null,
    holding: null,
    heldTokens: null,
    exchangeRecipients: 0,
    exchangeAmount: 0,
    secondaryRecipients: 150,
    secondaryAmount: 14_010_000,
    usedPriorHoldings: true,
    balanceStopped: false,
  },
};

const crossChainDispersalEvent = {
  id: "disp-okx-inferred",
  kind: "dispersal",
  symbol: "BTW",
  chain: "bsc",
  contract: "0x0000000000000000000000000000000000000003",
  firstSeenMs: BASE_MS - 5_000_000,
  updatedMs: BASE_MS - 200_000,
  headline: "0x9999…1111 从 OKX 提出 500 万 枚后，分发给 40 个地址共 200 万 枚",
  facts: {
    status: "active",
    source: "0x9999000000000000000000000000000000001111",
    exchange: "OKX 钱包（跨链推断）",
    originTx: "0x" + "2".repeat(64),
    originAmount: 5_000_000,
    recipients: 40,
    distributed: 2_000_000,
    remaining: 3_000_000,
    freshRecipients: 38,
    firstLegMs: BASE_MS - 4_500_000,
    lastLegMs: BASE_MS - 250_000,
    growth: "20 → 40",
  },
};

const closedDispersalEvent = {
  id: "disp-closed",
  kind: "dispersal",
  symbol: "PIEVERSE",
  chain: "bsc",
  contract: "0x0000000000000000000000000000000000000004",
  firstSeenMs: BASE_MS - 80 * 3_600_000,
  updatedMs: BASE_MS - 4 * 3_600_000,
  headline: "0xaaaa…bbbb 从 Gate 提出 300 万 枚后，分发给 25 个地址共 300 万 枚",
  facts: {
    status: "closed",
    source: "0xaaaa00000000000000000000000000000000bbbb",
    exchange: "Gate",
    originAmount: 3_000_000,
    recipients: 25,
    distributed: 3_000_000,
    remaining: 0,
    freshRecipients: 20,
  },
};

const multisigEvent = {
  id: "ms-ct",
  kind: "multisig",
  symbol: "CT",
  chain: "ethereum",
  contract: "0x0000000000000000000000000000000000000005",
  firstSeenMs: BASE_MS - 24 * 3_600_000,
  updatedMs: BASE_MS - 180_000,
  headline: "3 个同签名人多签（3 名签名人）3 天内从 OKX、Gate、KuCoin、Bitget 提出 2702 万 枚（签名人仅按当前状态推断）",
  facts: {
    safes: 3,
    owners: 3,
    total: 27_020_000,
    transfers: 11,
    signerSource: "latest",
    groupRule: "相邻提币间隔 ≤ 72 小时",
    byExchange: "OKX 1901 万（7 笔）；Gate 287 万（2 笔）；KuCoin 275 万（1 笔）；Bitget 239 万（1 笔）",
    safeList:
      "0x1111111111111111111111111111111111111111 2/3 提 1200 万 余 1200 万；0x2222222222222222222222222222222222222222 2/3 提 1502 万 余额未查",
    balance: 12_000_000,
    balanceKnown: "1/3",
    balanceAtMs: BASE_MS - 180_000,
    txs: `${"0x" + "a".repeat(64)},${"0x" + "b".repeat(64)}`,
  },
};

const probeSnapshot = {
  generatedAtMs: BASE_MS,
  dayVerdict: "测试今日判断",
  cases: [
    baseCase({ id: "CAP-sweep", symbol: "CAP", tag: "交易所内部归集", updatedAtMs: BASE_MS - 10_000, amountTone: "neutral" }),
    baseCase({ id: "PEND-1", symbol: "PEND", tag: "大户充值", unverifiedSource: true, updatedAtMs: BASE_MS - 20_000 }),
    baseCase({ id: "EDEN-1", symbol: "EDEN", tag: "项目方充值", updatedAtMs: BASE_MS - 300_000 }),
  ],
  calendar: [],
  errors: [],
};

const onchainSnapshot = {
  receivedAtMs: BASE_MS - 60_000,
  stale: false,
  archived: 8,
  status: {
    generatedAtMs: BASE_MS - 60_000,
    chains: [{ chain: "base", mode: "alchemy", host: "alchemy", intervalMin: 3, cursor: 100, head: 101, lagBlocks: 1, lastScanMs: BASE_MS - 60_000, lastError: null }],
    usage: { day: "2026-12-16", cu: 12000, capCu: 500000, usd: 0.012, headerCalls: 10, headerCap: 1000, breaker: null, byChain: {} },
    coverage: ["仅统计单笔 ≥ 2 万美元的交易所提币"],
  },
  events: [
    closedDispersalEvent,
    confirmedDispersalEvent,
    unknownSourceDispersalEvent,
    crossChainDispersalEvent,
    multisigEvent,
  ],
  profiles: [
    {
      symbol: "O",
      chain: "base",
      contract: "0x0000000000000000000000000000000000000001",
      address: "0x4bd50000000000000000000000000000000043ea",
      label: null,
      reasons: ["批量分发源"],
      sinceMs: BASE_MS - 86_400_000,
      lastActiveMs: BASE_MS - 300_000,
      dormantWake: true,
      dormantSinceMs: null,
      balance: 8_058_000,
      net7d: 8_058_000,
      in90d: 9_518_000,
      out90d: 1_460_000,
      cexIn90d: 9_518_000,
      cexOut90d: 0,
      transfers90d: 293,
      activeDays: 1,
    },
  ],
};

// 1. Priority ordering: Phase-2 active (tier 1) -> Phase-1 confirmed (tier 2) -> Phase-2 closed (tier 3) -> noise (tier 4).
const unified = normalizeProbeItems(probeSnapshot, onchainSnapshot);
assert.equal(unified.length, 8);
assert.deepEqual(
  unified.map((x) => x.priorityTier),
  [1, 1, 1, 1, 2, 3, 4, 4],
  "items are ordered by strict 4-tier priority",
);
assert.equal(unified[4].id, "EDEN-1");
assert.equal(unified[5].id, "disp-closed");
assert.deepEqual(
  unified.slice(6).map((x) => x.id),
  ["CAP-sweep", "PEND-1"],
  "internal sweeps and unverified-source cards sort at the end",
);

// 2. Source-evidence title consistency (gap-doc-1216 §2.2).
const confirmedO = unified.find((x) => x.id === "disp-o-confirmed");
assert.equal(confirmedO.sourceConfidence, "confirmed_exchange");
assert.equal(confirmedO.tag, "提币拆分");
assert.equal(confirmedO.title, "Bitget 提币后拆分");
assert.match(confirmedO.heading, /从 Bitget 提出/);
assert.ok(confirmedO.statusPills.some((p) => p.label.includes("230 → 292")));
assert.ok(confirmedO.statusPills.some((p) => p.label.includes("追踪期补 Gas 2")));

const unknownLab = unified.find((x) => x.id === "disp-lab-unknown");
assert.equal(unknownLab.sourceConfidence, "unknown");
assert.equal(unknownLab.tag, "批量分发");
assert.equal(unknownLab.title, "批量分发，来源待核实");
assert.match(unknownLab.heading, /^批量分发，来源待核实/);
assert.doesNotMatch(unknownLab.title + unknownLab.heading + unknownLab.tag, /集中提币后批量分发|从 .* 提出/);
assert.ok(unknownLab.statusPills.some((p) => p.label === "来源待核实"));
assert.ok(unknownLab.structuredFacts.some((f) => f.label === "来源依据" && f.warn));

const inferredOkx = unified.find((x) => x.id === "disp-okx-inferred");
assert.equal(inferredOkx.sourceConfidence, "cross_chain_inferred");
assert.equal(inferredOkx.tag, "批量分发");
assert.equal(inferredOkx.title, "疑似 OKX（跨链推断）后批量分发");
assert.match(inferredOkx.heading, /疑似 OKX（跨链推断）/);
assert.doesNotMatch(inferredOkx.heading, /从 OKX 提出/);
assert.ok(inferredOkx.statusPills.some((p) => p.label === "来源跨链推断"));
assert.ok(inferredOkx.structuredFacts.some((f) => f.label === "来源依据" && /跨链/.test(f.text)));
assert.equal(inferredOkx.sankey.sourceConfidence, "cross_chain_inferred");

// Also test cross-chain detection via separate exchangeLabel / exchangeInferred fact.
const inferredViaLabel = classifyDispersalSource({
  ...confirmedDispersalEvent,
  facts: {
    ...confirmedDispersalEvent.facts,
    exchange: "OKX",
    exchangeLabel: "OKX 钱包（跨链推断）",
  },
});
assert.equal(inferredViaLabel.confidence, "cross_chain_inferred");
assert.equal(inferredViaLabel.cleanExchange, "OKX");

// Test multisig with cross-chain inferred exchange label.
const inferredMultisig = normalizeProbeItems(
  { generatedAtMs: BASE_MS, dayVerdict: null, cases: [], calendar: [], errors: [] },
  {
    ...onchainSnapshot,
    events: [
      {
        ...multisigEvent,
        id: "ms-inferred",
        headline: "2 个同签名人多签 2 小时内从 OKX 提出 100 万 枚",
        facts: {
          ...multisigEvent.facts,
          byExchange: "OKX 钱包（跨链推断） 100 万（2 笔）",
        },
      },
    ],
  },
)[0];
assert.equal(inferredMultisig.sourceConfidence, "cross_chain_inferred");
assert.doesNotMatch(inferredMultisig.heading, /从 OKX 提出/);
assert.match(inferredMultisig.heading, /疑似 OKX（跨链推断）/);
assert.match(inferredMultisig.exchangeBars[0].exchange, /疑似 OKX（跨链推断）/);

// 3. Parsing helpers: byExchange (string & JSON), safeList, txHashes.
const parsedBars = parseByExchange(multisigEvent.facts);
assert.equal(parsedBars.length, 4);
assert.equal(parsedBars[0].exchange, "OKX");
assert.equal(parsedBars[0].amountTokens, 19_010_000);
assert.equal(parsedBars[0].transfers, 7);

const parsedBarsJson = parseByExchange({
  byExchangeJson: JSON.stringify([
    { exchange: "Gate", amount: 2_870_000, transfers: 2 },
    { exchange: "OKX", amount: 19_010_000, transfers: 7 },
  ]),
});
assert.equal(parsedBarsJson[0].exchange, "OKX");
assert.equal(parsedBarsJson[1].exchange, "Gate");

const safes = parseSafeList(multisigEvent.facts);
assert.equal(safes.length, 2);
assert.equal(safes[0].address, "0x1111111111111111111111111111111111111111");
assert.equal(safes[0].thresholdText, "2/3");
assert.equal(safes[1].balanceText, "余额未查");

const txHashes = parseTxHashes({ originTx: "0x" + "a".repeat(64), txs: `${"0x" + "a".repeat(64)},${"0x" + "b".repeat(64)}` });
assert.equal(txHashes.length, 2);

// 4. Unified filters: hideNoise, category, stars, search.
const noNoise = filterProbeItems(unified, {
  query: "",
  onlyStarred: false,
  starredIds: new Set(),
  category: "all",
  hideNoise: true,
});
assert.equal(noNoise.length, 6);
assert.ok(noNoise.every((item) => !item.isNoise));

const onlyDispersal = filterProbeItems(unified, {
  query: "",
  onlyStarred: false,
  starredIds: new Set(),
  category: "dispersal",
  hideNoise: false,
});
assert.equal(onlyDispersal.length, 4);

const starredOnly = filterProbeItems(unified, {
  query: "",
  onlyStarred: true,
  starredIds: new Set(["ms-ct"]),
  category: "all",
  hideNoise: false,
});
assert.deepEqual(starredOnly.map((x) => x.id), ["ms-ct"]);

const searchCT = filterProbeItems(unified, {
  query: "CTUSDT",
  onlyStarred: false,
  starredIds: new Set(),
  category: "all",
  hideNoise: false,
});
assert.deepEqual(searchCT.map((x) => x.id), ["ms-ct"]);

// 5. Overview metrics: Step-1 pure snapshot mode vs Step-2 HK-local market mode.
const step1Tiles = buildOverviewMetrics(probeSnapshot, onchainSnapshot, unified);
assert.equal(step1Tiles.length, 4);
assert.equal(step1Tiles[0].label, "本期链上异动");
assert.equal(step1Tiles[0].value, "6 条");
assert.match(step1Tiles[0].badge, /\+2 归集\/待核/);
assert.equal(step1Tiles[3].badge, "苏醒 1");

const step2Tiles = buildOverviewMetrics(probeSnapshot, onchainSnapshot, unified, {
  btc: { price: 88_420, change24hPct: -1.8 },
  breadth: { pct7d: 62, up7d: 93, coins: 150 },
  dominance: { btcPct: 58.4, ethPct: 12.1, change24hPct: 0.32 },
});
assert.deepEqual(
  step2Tiles.map((t) => t.label),
  ["BTC / USD", "山寨 7d 普涨度", "BTC 市占率", "本期链上异动"],
);
assert.equal(step2Tiles[0].value, "$88,420");
assert.equal(step2Tiles[1].value, "62%");
assert.equal(step2Tiles[2].value, "58.4%");

// 6. Health summary states.
assert.equal(getScanHealthSummary(onchainSnapshot, probeSnapshot).level, "normal");
assert.equal(getScanHealthSummary({ ...onchainSnapshot, stale: true }, probeSnapshot).level, "warn");
assert.equal(getScanHealthSummary(null, probeSnapshot).level, "offline");

console.log("ok - probe-board-model: ordering, source-evidence titles, parsers, filters, overview tiles, health");
