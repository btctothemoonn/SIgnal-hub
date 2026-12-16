import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildProbeCase } from "./altcoin-probe-case.ts";
import { createLabelLookup } from "./altcoin-probe-labels.ts";
import { batches, detectContract } from "./onchain-scan-detect.ts";
import { batchEvent } from "./onchain-scan-runner.ts";
import { openScanStore } from "./onchain-scan-store.ts";
import { registerSubwallets } from "./onchain-scan-subwallets.ts";
import {
  buildOverviewMetrics,
  classifyDispersalSource,
  computeSankeyBranches,
  filterProbeItems,
  getScanHealthSummary,
  normalizeProbeItems,
  parseByExchange,
  parseSafeList,
  parseTxHashes,
} from "./probe-board-model.ts";

const H = 3_600_000;
const BASE_MS = Date.parse("2026-12-16T08:00:00Z");

const hexAddr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const txHash = (n) => `0x${n.toString(16).padStart(64, "0")}`;

function seedScanTransfers(store, chain, contract, rows) {
  const logs = rows.map(([atMs, block, logIndex, from, to, amount], idx) => ({
    chain,
    contract,
    tx: txHash(block * 1000 + logIndex + idx + 1),
    logIndex,
    blockNumber: block,
    blockHash: txHash(block + 10_000),
    transactionIndex: 0,
    atMs,
    atExact: true,
    decimals: 18,
    from: from.toLowerCase(),
    to: to.toLowerCase(),
    rawAmount: String(BigInt(Math.round(amount)) * 10n ** 18n),
    amount,
  }));
  const maxBlock = Math.max(...logs.map((l) => l.blockNumber), store.cursor(chain)?.block ?? 0);
  const maxMs = Math.max(...logs.map((l) => l.atMs), store.cursor(chain)?.atMs ?? 0);
  store.commitSpan(chain, logs, { block: maxBlock, hash: null, atMs: maxMs, atExact: true }, maxMs);
}

function advanceChain(store, chain, atMs) {
  const c = store.cursor(chain);
  store.commitSpan(chain, [], { block: (c?.block ?? 0) + 1, hash: null, atMs, atExact: true }, atMs);
}

const makeOnchainSnap = (events, refMs, profiles = []) => ({
  receivedAtMs: refMs,
  stale: false,
  archived: events.length,
  status: {
    generatedAtMs: refMs,
    chains: [
      {
        chain: "bsc",
        mode: "alchemy",
        host: "bnb-mainnet.g.alchemy.com",
        intervalMin: 15,
        cursor: 10_000,
        head: 10_001,
        lagBlocks: 1,
        lastScanMs: refMs,
        lastError: null,
      },
    ],
    usage: {
      day: "2026-12-16",
      cu: 12_000,
      capCu: 500_000,
      usd: 0.012,
      headerCalls: 10,
      headerCap: 1000,
      breaker: null,
      byChain: {},
    },
    coverage: ["仅统计单笔 ≥ 2 万美元的交易所提币"],
  },
  events,
  profiles,
});

const emptyProbeSnap = (nowMs = BASE_MS) => ({
  generatedAtMs: nowMs,
  dayVerdict: null,
  cases: [],
  calendar: [],
  errors: [],
});

// ──────────────────────────────────────────────────────────────────────────────
// Blocker 1 + Blocker 3: Real detectContract -> batchEvent -> normalizeProbeItems
// using BSC cross-chain inferred OKX wallet (0x0003b5aa5e30e97fcc596bb5d0f3a75255e08d4e)
// and late leg at 71h / closed at 73h / follow-up return at 75h & 81h.
// ──────────────────────────────────────────────────────────────────────────────
{
  const labelDb = new DatabaseSync(":memory:");
  labelDb.exec(
    "CREATE TABLE IF NOT EXISTS probe_labels (chain TEXT, address TEXT, label TEXT, role TEXT, exchange TEXT, source TEXT, PRIMARY KEY (chain, address))",
  );
  const lookup = createLabelLookup(labelDb);
  const OKX_BSC_INFERRED = "0x0003b5aa5e30e97fcc596bb5d0f3a75255e08d4e";
  const labelRow = lookup("bsc", OKX_BSC_INFERRED);
  assert.ok(labelRow, "curated BSC OKX cross-chain inferred label exists");
  assert.equal(labelRow.source, "inferred");
  assert.match(labelRow.label, /跨链推断/);

  const LAB = "0x7ec43cf65f1663f820427c62a5780b8f2e25593a";
  const SRC = hexAddr(0xabc0);
  const T0 = BASE_MS - 100 * H;
  const store = openScanStore(":memory:");

  const initialLegs = Array.from({ length: 20 }, (_, i) => [
    T0 + H + i * 1000,
    200 + i,
    0,
    SRC,
    hexAddr(0x5000 + i),
    7_000,
  ]);
  seedScanTransfers(store, "bsc", LAB, [
    [T0, 100, 0, OKX_BSC_INFERRED, SRC, 1_000_000],
    ...initialLegs,
  ]);
  let det = detectContract(store, { chain: "bsc", contract: LAB, lookup, price: 0.1, nowMs: T0 + 2 * H });
  registerSubwallets(store, det.batches, store.chainNow("bsc"));

  // Late leg at 71h, advance chain to 73h so batch closes while late subwallet is tracked to 143h.
  const LATE_WALLET = hexAddr(0x5f00);
  const MID_WALLET = hexAddr(0x5003);
  seedScanTransfers(store, "bsc", LAB, [[T0 + 71 * H, 7_000, 1, SRC, LATE_WALLET, 7_000]]);
  advanceChain(store, "bsc", T0 + 73 * H);
  det = detectContract(store, { chain: "bsc", contract: LAB, lookup, price: 0.1, nowMs: T0 + 73 * H });
  registerSubwallets(store, det.batches, store.chainNow("bsc"));

  const [b73] = batches(store, "bsc", LAB);
  assert.equal(b73.status, "closed");
  const ev73 = batchEvent(store, b73, "LAB", 18);
  // Real v1 push strips label grade and sends bare "OKX".
  assert.equal(ev73.facts.exchange, "OKX");
  assert.equal(ev73.facts.trackUntilMs, T0 + 143 * H);

  const [item73] = normalizeProbeItems(emptyProbeSnap(T0 + 73 * H), makeOnchainSnap([ev73], T0 + 73 * H));

  // Blocker 1: Missing on-chain label grade MUST downgrade to pending verification (never confirmed OKX!).
  assert.equal(item73.sourceConfidence, "unverified_exchange");
  assert.equal(item73.tag, "批量分发");
  assert.match(item73.title, /来源待核实/);
  assert.doesNotMatch(item73.title, /OKX 提币后拆分/);
  assert.doesNotMatch(item73.heading, /从 OKX 提出/);
  assert.ok(item73.statusPills.some((p) => p.label === "来源待核实"));
  assert.ok(item73.structuredFacts.some((f) => f.label === "来源依据" && f.warn));

  // Blocker 3: At t=73h (trackUntilMs = 143h), batch closed new legs but subwallets are STILL tracked!
  assert.equal(item73.subwalletTrackState, "active");
  assert.equal(item73.priorityTier, 1);
  assert.ok(item73.statusPills.some((p) => p.label === "分发窗口已结束"));
  assert.ok(item73.statusPills.some((p) => p.label.startsWith("子钱包追踪至 ")));
  assert.ok(!item73.statusPills.some((p) => p.label.includes("已结束 72h")));
  assert.doesNotMatch(item73.watchPoint, /仅保留复盘参考|仅供复盘|72 小时追踪窗口已结束/);
  assert.match(item73.watchPoint, /子钱包仍持续追踪至/);

  // A different wallet's deposit funds most of the first child's 207k transfer.
  // Replay separately so the subsequent 81h / 145h exchange-return checks stay unchanged.
  const mixed = openScanStore(":memory:");
  try {
    seedScanTransfers(mixed, "bsc", LAB, [
      [T0, 100, 0, OKX_BSC_INFERRED, SRC, 1_000_000],
      ...initialLegs,
      [T0 + 2 * H, 301, 0, hexAddr(77), hexAddr(0x5000), 200_000],
      [T0 + 3 * H, 302, 0, hexAddr(0x5000), hexAddr(78), 207_000],
    ]);
    const nowMs = T0 + 4 * H;
    detectContract(mixed, { chain: "bsc", contract: LAB, lookup, price: 0.1, nowMs });
    const ev = batchEvent(mixed, batches(mixed, "bsc", LAB)[0], "LAB", 18);
    const [item] = normalizeProbeItems(emptyProbeSnap(nowMs), makeOnchainSnap([ev], nowMs));
    assert.match(item.watchPoint, /钱包实际总转出 20\.7 万枚.*本批可归因上限 7,000枚.*归因不确定/);
  } finally {
    mixed.close();
  }

  // Continue replay to t=81h: 2 recipients return 8,000 tokens to exchange.
  seedScanTransfers(store, "bsc", LAB, [
    [T0 + 72.5 * H, 7_150, 0, MID_WALLET, OKX_BSC_INFERRED, 1_000],
    [T0 + 75 * H, 7_200, 0, LATE_WALLET, OKX_BSC_INFERRED, 7_000],
  ]);
  advanceChain(store, "bsc", T0 + 81 * H);
  detectContract(store, { chain: "bsc", contract: LAB, lookup, price: 0.1, nowMs: T0 + 81 * H });
  const [b81] = batches(store, "bsc", LAB);
  const ev81 = batchEvent(store, b81, "LAB", 18);
  const [item81] = normalizeProbeItems(emptyProbeSnap(T0 + 81 * H), makeOnchainSnap([ev81], T0 + 81 * H));
  assert.equal(ev81.facts.exchangeRecipients, 2);
  assert.equal(ev81.facts.exchangeAmount, 8_000);
  assert.match(item81.watchPoint, /已有 2 个收款地址回流交易所/);
  assert.ok(item81.statusPills.some((p) => p.label.includes("回流交易所")));

  // Past trackUntilMs (t=145h): both distribution and subwallet tracking ended.
  const [item145] = normalizeProbeItems(emptyProbeSnap(T0 + 145 * H), makeOnchainSnap([ev81], T0 + 145 * H));
  assert.equal(item145.subwalletTrackState, "ended");
  assert.equal(item145.priorityTier, 3);
  assert.ok(item145.statusPills.some((p) => p.label === "子钱包追踪已截止"));

  // Closed batch with missing trackUntilMs/lastLegMs (insufficient evidence): never claim "保留复盘参考".
  const closedNoCutoff = {
    ...ev73,
    id: "closed-no-cutoff",
    facts: { ...ev73.facts, trackUntilMs: null, lastLegMs: null, exchangeRecipients: 0, gasTopups: null },
  };
  const [itemNoCutoff] = normalizeProbeItems(
    emptyProbeSnap(T0 + 73 * H),
    makeOnchainSnap([closedNoCutoff], T0 + 73 * H),
  );
  assert.equal(itemNoCutoff.subwalletTrackState, "unknown");
  assert.doesNotMatch(itemNoCutoff.watchPoint, /保留复盘参考|仅供复盘/);

  // Blocker 4: Real source wallet sends 853,000 back to exchange at 5h -> remaining = 0!
  const storeZeroRem = openScanStore(":memory:");
  seedScanTransfers(storeZeroRem, "bsc", LAB, [
    [T0, 100, 0, OKX_BSC_INFERRED, SRC, 1_000_000],
    ...initialLegs,
    [T0 + 4 * H, 400, 0, SRC, LATE_WALLET, 7_000],
    [T0 + 5 * H, 500, 0, SRC, OKX_BSC_INFERRED, 853_000],
  ]);
  detectContract(storeZeroRem, { chain: "bsc", contract: LAB, lookup, price: 0.1, nowMs: T0 + 6 * H });
  const [bZero] = batches(storeZeroRem, "bsc", LAB);
  const evZero = batchEvent(storeZeroRem, bZero, "LAB", 18);
  assert.equal(evZero.facts.distributed, 147_000);
  assert.equal(evZero.facts.toExchange, 853_000);
  assert.equal(evZero.facts.remaining, 0);

  const [itemZero] = normalizeProbeItems(emptyProbeSnap(T0 + 6 * H), makeOnchainSnap([evZero], T0 + 6 * H));
  const sankeyLayout = computeSankeyBranches(itemZero.sankey);
  assert.equal(sankeyLayout.canRenderSankey, true);
  assert.equal(sankeyLayout.zeroRemaining, true);
  assert.deepEqual(
    sankeyLayout.branches.map((b) => b.kind),
    ["distributed", "toExchange"],
    "zero remaining MUST NOT produce a remaining flow branch; other exchange outflow is drawn explicitly",
  );
  assert.ok(Math.abs(sankeyLayout.branches[0].pct - 14.7) < 0.2);
  assert.ok(Math.abs(sankeyLayout.branches[1].pct - 85.3) < 0.2);
  assert.match(itemZero.sankey.note, /推算剩余 0 枚/);

  store.close();
  storeZeroRem.close();
  labelDb.close();
}

// ──────────────────────────────────────────────────────────────────────────────
// Blocker 1 extra cases: unknown source, explicit cross-chain inferred,
// explicit on-chain verified (for future codex/probe-accuracy-fix), and multisig.
// ──────────────────────────────────────────────────────────────────────────────
{
  const baseEv = {
    id: "disp-check",
    kind: "dispersal",
    symbol: "O",
    chain: "base",
    contract: hexAddr(1),
    firstSeenMs: BASE_MS - 2 * H,
    updatedMs: BASE_MS - 60_000,
    headline: "0x4bd5…43ea 从 Bitget 提出 951.8 万 枚后，分发给 292 个地址共 146 万 枚",
    facts: {
      status: "active",
      source: "0x4bd50000000000000000000000000000000043ea",
      exchange: "Bitget",
      originAmount: 9_518_000,
      recipients: 292,
      distributed: 1_460_000,
      remaining: 8_058_000,
      freshRecipients: 290,
      growth: "230 → 292",
    },
  };

  // Unknown source
  const [unknownItem] = normalizeProbeItems(
    emptyProbeSnap(),
    makeOnchainSnap([{ ...baseEv, id: "u1", facts: { ...baseEv.facts, exchange: null, originAmount: null } }], BASE_MS),
  );
  assert.equal(unknownItem.sourceConfidence, "unknown");
  assert.equal(unknownItem.title, "批量分发，来源待核实");
  assert.doesNotMatch(unknownItem.title + unknownItem.heading, /集中提币后批量分发|从 .* 提出/);

  // Explicit cross-chain inferred grade
  const inferredCheck = classifyDispersalSource({
    ...baseEv,
    facts: { ...baseEv.facts, exchange: "OKX", exchangeSource: "inferred", exchangeLabel: "OKX 钱包（跨链推断）" },
  });
  assert.equal(inferredCheck.confidence, "cross_chain_inferred");
  assert.equal(inferredCheck.cleanExchange, "OKX");

  const [inferredItem] = normalizeProbeItems(
    emptyProbeSnap(),
    makeOnchainSnap(
      [{ ...baseEv, id: "i1", facts: { ...baseEv.facts, exchange: "OKX", exchangeSource: "inferred", exchangeLabel: "OKX 钱包（跨链推断）" } }],
      BASE_MS,
    ),
  );
  assert.equal(inferredItem.sourceConfidence, "cross_chain_inferred");
  assert.equal(inferredItem.title, "疑似 OKX（跨链推断）后批量分发");
  assert.match(inferredItem.heading, /疑似 OKX（跨链推断）/);
  assert.doesNotMatch(inferredItem.heading, /从 OKX 提出/);

  // Explicit verified grade (when backend passes exchangeSource: "label_db" or exchangeVerified: true)
  const [verifiedItem] = normalizeProbeItems(
    emptyProbeSnap(),
    makeOnchainSnap(
      [{ ...baseEv, id: "v1", facts: { ...baseEv.facts, exchangeSource: "label_db" } }],
      BASE_MS,
    ),
  );
  assert.equal(verifiedItem.sourceConfidence, "confirmed_exchange");
  assert.equal(verifiedItem.tag, "提币拆分");
  assert.equal(verifiedItem.title, "Bitget 提币后拆分");
  assert.match(verifiedItem.heading, /从 Bitget 提出/);

  // Real v1 multisig push (bare exchange names, no verification grade) -> downgraded to unverified_exchange.
  const msRealV1 = {
    id: "ms-ct-v1",
    kind: "multisig",
    symbol: "CT",
    chain: "ethereum",
    contract: hexAddr(5),
    firstSeenMs: BASE_MS - 24 * H,
    updatedMs: BASE_MS - 120_000,
    headline: "3 个同签名人多签（3 名签名人）3 天内从 OKX、Gate、KuCoin、Bitget 提出 2702 万 枚",
    facts: {
      safes: 3,
      owners: 3,
      total: 27_020_000,
      transfers: 11,
      signerSource: "event_block",
      byExchange: "OKX 1901 万（7 笔）；Gate 287 万（2 笔）；KuCoin 275 万（1 笔）；Bitget 239 万（1 笔）",
      safeList: `${hexAddr(0x1111)} 2/3 提 1200 万 余 1200 万；${hexAddr(0x2222)} 2/3 提 1502 万 余额未查`,
      balance: 12_000_000,
      balanceKnown: "1/3",
      txs: `${txHash(1)},${txHash(2)}`,
    },
  };
  const [msV1Item] = normalizeProbeItems(emptyProbeSnap(), makeOnchainSnap([msRealV1], BASE_MS));
  assert.equal(msV1Item.sourceConfidence, "unverified_exchange");
  assert.equal(msV1Item.tag, "多签收币");
  assert.match(msV1Item.title, /来源待核实/);
  assert.doesNotMatch(msV1Item.heading, /从 OKX、Gate、KuCoin、Bitget 提出/);
  assert.ok(msV1Item.statusPills.some((p) => p.label === "来源待核实"));

  // Verified multisig via byExchangeJson
  const [msVerifiedItem] = normalizeProbeItems(
    emptyProbeSnap(),
    makeOnchainSnap(
      [
        {
          ...msRealV1,
          id: "ms-ct-verified",
          facts: {
            ...msRealV1.facts,
            byExchangeJson: JSON.stringify([
              { exchange: "OKX", amount: 19_010_000, transfers: 7, source: "label_db" },
              { exchange: "Gate", amount: 2_870_000, transfers: 2, source: "label_db" },
            ]),
          },
        },
      ],
      BASE_MS,
    ),
  );
  assert.equal(msVerifiedItem.sourceConfidence, "confirmed_exchange");
  assert.equal(msVerifiedItem.tag, "多签提币");
}

// ──────────────────────────────────────────────────────────────────────────────
// Blocker 2: Real buildProbeCase -> normalizeProbeItems -> buildOverviewMetrics
// (1) High-activity unknown recipient ("大额转入") must NOT count as inflow or confirmed USD.
// (2) Cross-chain inferred withdrawal ("提币新地址") must NOT count as confirmed USD
//     or keep definitive "从 OKX（跨链推断） 提出" wording.
// (3) Mixed verified + inferred withdrawal counts ONLY the verified hop in confirmed USD.
// ──────────────────────────────────────────────────────────────────────────────
{
  const baseBuildInput = {
    symbol: "TST",
    chain: "bsc",
    contract: hexAddr(0x7777),
    openedAtMs: BASE_MS - 2 * H,
    nowMs: BASE_MS - 300_000,
    trigger: "gain24h",
    change24hPct: 45,
    price: 1,
    totalSupply: 100_000_000,
    positioning: { oiChange24hPct: 10, retailLongShort: 1.1, topLongShort: 1.2 },
    hlPosition: null,
    closes: [[BASE_MS - H, 1], [BASE_MS, 1]],
  };

  // (1) High-activity unidentified receiver getting 200,000 @ $1
  const unknownReceiver = hexAddr(0x8888);
  const unknownReceiptCase = buildProbeCase({
    ...baseBuildInput,
    trace: {
      flows: [],
      withdrawals: [],
      internalSweeps: [],
      pending: [],
      path: [],
      nodes: new Map(),
      exchanges: [],
    },
    activeReceipts: [
      {
        chain: "bsc",
        tx: txHash(88),
        blockNumber: 500,
        blockHash: txHash(500),
        transactionIndex: 0,
        logIndex: 0,
        atMs: BASE_MS - H,
        from: hexAddr(0x9999),
        to: unknownReceiver,
        rawAmount: "200000000000000000000000",
        decimals: 18,
        amount: 200_000,
      },
    ],
  });
  assert.ok(unknownReceiptCase);
  assert.equal(unknownReceiptCase.tag, "大额转入");

  const unkSnap = { generatedAtMs: BASE_MS, dayVerdict: null, cases: [unknownReceiptCase], calendar: [], errors: [] };
  const [unkItem] = normalizeProbeItems(unkSnap, null);
  assert.equal(unkItem.category, "other", "unknown-owner receipt is NOT exchange inflow selling pressure");
  assert.equal(unkItem.sourceConfidence, "unknown");
  assert.equal(unkItem.confirmedAmountUsd, 0);
  const unkTiles = buildOverviewMetrics(unkSnap, null, [unkItem]);
  assert.equal(unkTiles[2].value, "暂无", "unknown-owner receipt must NOT count toward confirmed USD");
  assert.doesNotMatch(unkTiles[2].sub, /进所抛压 1/);

  // (2) Single inferred OKX withdrawal of 200,000 @ $1
  const inferredWdCase = buildProbeCase({
    ...baseBuildInput,
    trace: {
      flows: [],
      withdrawals: [
        {
          exchange: "OKX",
          inferred: true,
          to: hexAddr(0xaaaa),
          amount: 200_000,
          atMs: BASE_MS - H,
          transfer: {
            chain: "bsc",
            tx: txHash(89),
            blockNumber: 501,
            blockHash: txHash(501),
            transactionIndex: 0,
            logIndex: 0,
            atMs: BASE_MS - H,
            from: "0x0003b5aa5e30e97fcc596bb5d0f3a75255e08d4e",
            to: hexAddr(0xaaaa),
            rawAmount: "200000000000000000000000",
            decimals: 18,
            amount: 200_000,
          },
        },
      ],
      internalSweeps: [],
      pending: [],
      path: [],
      nodes: new Map(),
      exchanges: [],
    },
  });
  assert.ok(inferredWdCase);
  assert.match(inferredWdCase.headline, /从 OKX（跨链推断） 提出/);

  const infSnap = { generatedAtMs: BASE_MS, dayVerdict: null, cases: [inferredWdCase], calendar: [], errors: [] };
  const [infItem] = normalizeProbeItems(infSnap, null);
  assert.equal(infItem.sourceConfidence, "cross_chain_inferred");
  assert.equal(infItem.confirmedAmountUsd, 0, "inferred withdrawal must NOT count toward confirmed USD");
  assert.doesNotMatch(infItem.heading, /从 OKX（跨链推断） 提出/);
  assert.match(infItem.heading, /疑似 OKX（跨链推断）/);
  const infTiles = buildOverviewMetrics(infSnap, null, [infItem]);
  assert.equal(infTiles[2].value, "暂无");

  // (3) Mixed verified Binance 300k + inferred OKX 200k @ $1 -> only 300k counts as confirmed!
  const mixedWdCase = buildProbeCase({
    ...baseBuildInput,
    trace: {
      flows: [],
      withdrawals: [
        {
          exchange: "Binance",
          inferred: false,
          to: hexAddr(0xbbbb),
          amount: 300_000,
          atMs: BASE_MS - H,
          transfer: {
            chain: "bsc",
            tx: txHash(90),
            blockNumber: 502,
            blockHash: txHash(502),
            transactionIndex: 0,
            logIndex: 0,
            atMs: BASE_MS - H,
            from: hexAddr(0x1234),
            to: hexAddr(0xbbbb),
            rawAmount: "300000000000000000000000",
            decimals: 18,
            amount: 300_000,
          },
        },
        {
          exchange: "OKX",
          inferred: true,
          to: hexAddr(0xcccc),
          amount: 200_000,
          atMs: BASE_MS - H,
          transfer: {
            chain: "bsc",
            tx: txHash(91),
            blockNumber: 503,
            blockHash: txHash(503),
            transactionIndex: 0,
            logIndex: 0,
            atMs: BASE_MS - H,
            from: "0x0003b5aa5e30e97fcc596bb5d0f3a75255e08d4e",
            to: hexAddr(0xcccc),
            rawAmount: "200000000000000000000000",
            decimals: 18,
            amount: 200_000,
          },
        },
      ],
      internalSweeps: [],
      pending: [],
      path: [],
      nodes: new Map(),
      exchanges: [],
    },
  });
  assert.ok(mixedWdCase);
  const mixSnap = { generatedAtMs: BASE_MS, dayVerdict: null, cases: [mixedWdCase], calendar: [], errors: [] };
  const [mixItem] = normalizeProbeItems(mixSnap, null);
  assert.equal(mixItem.sourceConfidence, "cross_chain_inferred");
  assert.equal(mixItem.confirmedAmountUsd, 300_000, "mixed case counts only the verified Binance 300k hop");
  const mixTiles = buildOverviewMetrics(mixSnap, null, [mixItem]);
  assert.equal(mixTiles[2].value, "30 万美元");
}

// ──────────────────────────────────────────────────────────────────────────────
// Parsers, filters, Step-2 market strip slot, and health summary.
// ──────────────────────────────────────────────────────────────────────────────
{
  const parsedBars = parseByExchange({
    byExchange: "OKX 1901 万（7 笔）；Gate 287 万（2 笔）；KuCoin 275 万（1 笔）；Bitget 239 万（1 笔）",
  });
  assert.equal(parsedBars.length, 4);
  assert.equal(parsedBars[0].exchange, "OKX");
  assert.equal(parsedBars[0].amountTokens, 19_010_000);
  assert.equal(parsedBars[0].transfers, 7);

  const safes = parseSafeList({
    safeList: `${hexAddr(0x1111)} 2/3 提 1200 万 余 1200 万；${hexAddr(0x2222)} 2/3 提 1502 万 余额未查`,
  });
  assert.equal(safes.length, 2);
  assert.equal(safes[0].address, hexAddr(0x1111));
  assert.equal(safes[1].balanceText, "余额未查");

  assert.equal(parseTxHashes({ originTx: txHash(1), txs: `${txHash(1)},${txHash(2)}` }).length, 2);

  const snap = emptyProbeSnap();
  const step2Tiles = buildOverviewMetrics(snap, null, [], {
    btc: { price: 88_420, change24hPct: -1.8 },
    breadth: { pct7d: 62, up7d: 93, coins: 150 },
    dominance: { btcPct: 58.4, ethPct: 12.1, change24hPct: 0.32 },
  });
  assert.deepEqual(
    step2Tiles.map((t) => t.label),
    ["BTC / USD", "山寨 7d 普涨度", "BTC 市占率", "本期链上异动"],
  );

  const itemsForFilter = [
    { id: "a", symbol: "O", chain: "base", contract: hexAddr(1), tag: "批量分发", title: "t", pathSummary: "p", category: "dispersal", isNoise: false },
    { id: "b", symbol: "CAP", chain: "bsc", contract: hexAddr(2), tag: "交易所内部归集", title: "t", pathSummary: "p", category: "noise", isNoise: true },
  ];
  assert.equal(
    filterProbeItems(itemsForFilter, { query: "", onlyStarred: false, starredIds: new Set(), category: "all", hideNoise: true }).length,
    1,
  );
  assert.equal(getScanHealthSummary(null, snap).level, "offline");
  assert.equal(getScanHealthSummary(makeOnchainSnap([], BASE_MS), snap).level, "normal");
  assert.equal(getScanHealthSummary({ ...makeOnchainSnap([], BASE_MS), stale: true }, snap).level, "warn");
}

console.log("ok - probe-board-model: real-push blockers #1-#4, parsers, filters, Step-2 strip, health");
