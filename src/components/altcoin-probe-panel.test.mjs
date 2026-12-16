import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const directory = dirname(fileURLToPath(import.meta.url));
const lib = (name) => pathToFileURL(join(directory, "..", "lib", `${name}.ts`)).href;
const tmp = (name) => join(directory, `${name}.runtime-${process.pid}.mjs`);

const runtimeFiles = {
  fixture: tmp("altcoin-probe-fixture"),
  searchInput: tmp("symbol-search-input"),
  logo: tmp("signal-logo"),
  model: tmp("probe-board-model"),
  visuals: tmp("probe-flow-visuals"),
  poster: tmp("probe-daily-poster"),
  onchain: tmp("onchain-scan-panel"),
  panel: tmp("altcoin-probe-panel"),
};

const text = (node) =>
  node.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : text(child)))
    .join("");

const transpile = (filePath, replacements = []) => {
  let out = ts.transpileModule(readFileSync(filePath, "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filePath,
  }).outputText;
  for (const [from, to] of replacements) {
    out = out.replaceAll(`"${from}"`, `"${to}"`);
  }
  return out;
};

function makeMockCanvasFactory(recordedTexts, recordedOps) {
  return () => {
    const canvas = {
      width: 0,
      height: 0,
      getContext(type) {
        if (type !== "2d") return null;
        return {
          font: "",
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          scale() {},
          save() {},
          restore() {},
          beginPath() {},
          closePath() {},
          moveTo() {},
          lineTo() {},
          arcTo() {},
          bezierCurveTo() {
            recordedOps.push("bezierCurveTo");
          },
          fill() {},
          stroke() {
            recordedOps.push("stroke");
          },
          fillRect() {},
          createRadialGradient() {
            return { addColorStop() {} };
          },
          measureText(str) {
            return { width: String(str).length * 7 };
          },
          fillText(str) {
            recordedTexts.push(String(str));
          },
        };
      },
      toDataURL() {
        return `data:image/png;base64,MOCK_${canvas.width}x${canvas.height}`;
      },
    };
    return canvas;
  };
}

let renderer;
try {
  writeFileSync(
    runtimeFiles.fixture,
    transpile(join(directory, "..", "lib", "altcoin-probe-fixture.ts"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
    ]),
    "utf8",
  );
  writeFileSync(runtimeFiles.searchInput, transpile(join(directory, "symbol-search-input.tsx")), "utf8");
  writeFileSync(runtimeFiles.logo, transpile(join(directory, "signal-logo.tsx")), "utf8");
  writeFileSync(
    runtimeFiles.model,
    transpile(join(directory, "..", "lib", "probe-board-model.ts"), [
      ["./altcoin-probe-types.ts", lib("altcoin-probe-types")],
      ["./onchain-scan-types.ts", lib("onchain-scan-types")],
      ["./symbol-search.ts", lib("symbol-search")],
    ]),
    "utf8",
  );
  writeFileSync(
    runtimeFiles.visuals,
    transpile(join(directory, "probe-flow-visuals.tsx"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
      ["@/lib/probe-board-model", pathToFileURL(runtimeFiles.model).href],
    ]),
    "utf8",
  );
  writeFileSync(
    runtimeFiles.poster,
    transpile(join(directory, "probe-daily-poster.tsx"), [
      ["@/components/signal-logo", pathToFileURL(runtimeFiles.logo).href],
      ["@/components/probe-flow-visuals", pathToFileURL(runtimeFiles.visuals).href],
      ["@/lib/probe-board-model", pathToFileURL(runtimeFiles.model).href],
    ]),
    "utf8",
  );
  writeFileSync(
    runtimeFiles.onchain,
    transpile(join(directory, "onchain-scan-panel.tsx"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
      ["@/lib/onchain-scan-types", lib("onchain-scan-types")],
      ["@/lib/probe-board-model", pathToFileURL(runtimeFiles.model).href],
    ]),
    "utf8",
  );
  writeFileSync(
    runtimeFiles.panel,
    transpile(join(directory, "altcoin-probe-panel.tsx"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
      ["@/lib/onchain-scan-types", lib("onchain-scan-types")],
      ["@/lib/symbol-search", lib("symbol-search")],
      ["@/lib/probe-board-model", pathToFileURL(runtimeFiles.model).href],
      ["@/components/symbol-search-input", pathToFileURL(runtimeFiles.searchInput).href],
      ["@/components/onchain-scan-panel", pathToFileURL(runtimeFiles.onchain).href],
      ["@/components/probe-flow-visuals", pathToFileURL(runtimeFiles.visuals).href],
      ["@/components/probe-daily-poster", pathToFileURL(runtimeFiles.poster).href],
    ]),
    "utf8",
  );

  const { ALTCOIN_PROBE_FIXTURE } = await import(`${pathToFileURL(runtimeFiles.fixture).href}?run=${Date.now()}`);
  const { AltcoinProbePanel } = await import(`${pathToFileURL(runtimeFiles.panel).href}?run=${Date.now()}`);
  const { ProbeSankeyFlow } = await import(`${pathToFileURL(runtimeFiles.visuals).href}?run=${Date.now()}`);
  const { exportDailyPosterPng } = await import(`${pathToFileURL(runtimeFiles.poster).href}?run=${Date.now()}`);
  const { buildOverviewMetrics, normalizeProbeItems } = await import(`${pathToFileURL(runtimeFiles.model).href}?run=${Date.now()}`);

  const render = async (props) => {
    await act(async () => {
      const element = React.createElement(AltcoinProbePanel, props);
      if (renderer) renderer.update(element);
      else renderer = TestRenderer.create(element);
    });
    return renderer.root.findByProps({ "data-altcoin-probe": true });
  };

  // 1. Phase-1 fixture snapshot: master-detail defaults to first sorted item selected.
  const snapshot = structuredClone(ALTCOIN_PROBE_FIXTURE);
  const tx = "0x" + "a".repeat(64);
  snapshot.cases[0].path[0].transfers = [
    {
      tx,
      atMs: Date.parse("2026-12-08T19:16:23Z"),
      rawAmount: "100050000000000000000",
      decimals: 18,
      amount: 100.05,
      creditedAmount: 99,
      blockNumber: 26587499,
      blockHash: "0x" + "b".repeat(64),
      transactionIndex: 12,
      logIndex: 483,
    },
  ];
  const section = await render({ snapshot });
  assert.match(text(section), /山寨异动/);
  assert.match(text(section), /3 条异动/);
  assert.match(text(section.findByProps({ "data-day-verdict": true })), /今日判断/);

  const edenCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  await act(async () => {
    edenCard.findAllByType("button")[0].props.onClick();
  });
  const edenDetail = section.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  assert.equal(edenDetail.findByProps({ "data-probe-stats": true }).children.length, 4);
  assert.ok(edenDetail.findByProps({ href: `https://etherscan.io/tx/${tx}#eventlog` }));
  assert.equal(text(edenDetail.findByProps({ "data-ai-verdict": "true" })), "AI 判断");

  const zetaCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[1].id });
  await act(async () => {
    zetaCard.findAllByType("button")[0].props.onClick();
  });
  assert.equal(
    section.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[1].id }).findAll((n) => n.props["data-ai-verdict"] !== undefined).length,
    0,
  );
  await act(async () => {
    section.findByProps({ "data-probe-close-detail": true }).props.onClick();
  });
  assert.equal(section.findAll((node) => node.props["data-probe-detail"] !== undefined).length, 0);

  // 2. Blocker 4 SVG regression: zero remaining with 853k toExchange MUST NOT draw a remaining branch!
  let sankeyRenderer;
  await act(async () => {
    sankeyRenderer = TestRenderer.create(
      React.createElement(ProbeSankeyFlow, {
        data: {
          chain: "bsc",
          symbol: "LAB",
          exchange: "OKX",
          sourceConfidence: "unverified_exchange",
          sourceEvidenceNote: "待核实",
          sourceAddress: "0x000000000000000000000000000000000000abc0",
          originAmount: 1_000_000,
          distributed: 147_000,
          remaining: 0,
          recipients: 21,
          freshRecipients: 21,
          moreWithdrawn: 0,
          otherIn: 0,
          toExchange: 853_000,
          otherOut: 0,
          usedPriorHoldings: false,
          note: "源地址推算剩余 0 枚（图中不画剩余流）。",
        },
        forceNarrow: false,
      }),
    );
  });
  const sankeyRoot = sankeyRenderer.root;
  assert.equal(
    sankeyRoot.findAll((n) => n.props["data-sankey-branch"] === "remaining").length,
    0,
    "zero remaining must not render any SVG remaining branch",
  );
  const distGroups = sankeyRoot.findAll((n) => n.props["data-sankey-branch"] === "distributed");
  const toExGroups = sankeyRoot.findAll((n) => n.props["data-sankey-branch"] === "toExchange");
  assert.ok(distGroups.length > 0 && toExGroups.length > 0);
  assert.ok(
    Number(toExGroups[0].props["data-sankey-thickness"]) > Number(distGroups[0].props["data-sankey-thickness"]) * 4,
    "85.3% toExchange stream must be visually much thicker than 14.7% distributed stream",
  );
  assert.match(text(sankeyRoot), /OKX（待核）/);
  await act(async () => sankeyRenderer.unmount());

  // 3. Unified Phase-1 + real v1 Phase-2 snapshot (bare exchange names without grade -> downgraded to 待核实!)
  const BASE_MS = ALTCOIN_PROBE_FIXTURE.generatedAtMs;
  const combinedProbe = structuredClone(snapshot);
  combinedProbe.cases.push({
    ...combinedProbe.cases[0],
    id: "CAP-sweep-1",
    symbol: "CAP",
    tag: "交易所内部归集",
    amountTone: "neutral",
    updatedAtMs: BASE_MS + 60_000,
    headline: "Bybit 内部归集 120 万枚",
  });

  const onchainSnapshot = {
    receivedAtMs: BASE_MS,
    stale: false,
    archived: 6,
    status: {
      generatedAtMs: BASE_MS,
      chains: [
        { chain: "base", mode: "alchemy", host: "alchemy", intervalMin: 3, cursor: 1000, head: 1002, lagBlocks: 2, lastScanMs: BASE_MS, lastError: null },
      ],
      usage: { day: "2026-12-16", cu: 8420, capCu: 500000, usd: 0.008, monthCu: 120000, headerCalls: 5, headerCap: 1000, breaker: null, byChain: {} },
      coverage: ["仅统计单笔 ≥ 2 万美元的交易所提币；不含 Sui 等非 EVM 链"],
    },
    events: [
      {
        // Real v1 push shape: bare exchange "Bitget" without label grade!
        id: "o-disp-v1",
        kind: "dispersal",
        symbol: "O",
        chain: "base",
        contract: "0x0000000000000000000000000000000000000001",
        firstSeenMs: BASE_MS - 3_600_000,
        updatedMs: BASE_MS - 10_000,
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
          growth: "230 → 292",
          checked: 50,
          withGas: 4,
          gasTopups: 2,
          holding: 49,
          heldTokens: 1_440_000,
        },
      },
      {
        id: "lab-unknown-1",
        kind: "dispersal",
        symbol: "LAB",
        chain: "bsc",
        contract: "0x0000000000000000000000000000000000000002",
        firstSeenMs: BASE_MS - 7_200_000,
        updatedMs: BASE_MS - 20_000,
        headline: "0x17c6…c63b 分发给 317 个地址共 1049 万 枚（未见交易所提币来源）",
        facts: {
          status: "active",
          source: "0x17c600000000000000000000000000000000c63b",
          exchange: null,
          originAmount: null,
          recipients: 317,
          distributed: 10_490_000,
          remaining: null,
          freshRecipients: 100,
        },
      },
      {
        id: "ct-ms-v1",
        kind: "multisig",
        symbol: "CT",
        chain: "ethereum",
        contract: "0x0000000000000000000000000000000000000005",
        firstSeenMs: BASE_MS - 86_400_000,
        updatedMs: BASE_MS - 40_000,
        headline: "3 个同签名人多签（3 名签名人）3 天内从 OKX、Gate 提出 2188 万 枚",
        facts: {
          safes: 3,
          owners: 3,
          total: 21_880_000,
          transfers: 9,
          signerSource: "latest",
          byExchange: "OKX 1901 万（7 笔）；Gate 287 万（2 笔）",
          safeList: "0x1111111111111111111111111111111111111111 2/3 提 1901 万 余 1901 万",
          balance: 19_010_000,
          balanceKnown: "1/3",
          txs: "0x" + "c".repeat(64),
        },
      },
    ],
    profiles: [],
  };

  await act(async () => {
    renderer.unmount();
    renderer = null;
  });
  const combined = await render({ snapshot: combinedProbe, onchainSnapshot });

  // O v1 push (bare "Bitget") must NOT render definitive "Bitget 提币后拆分" or "从 Bitget 提出".
  const oDetail = combined.findByProps({ "data-probe-detail": "o-disp-v1" });
  assert.doesNotMatch(text(oDetail), /从 Bitget 提出/);
  assert.match(text(oDetail), /来源待核实/);

  // The expanded audit, overview and poster must use the same wallet / batch distinction.
  const attributed = structuredClone(onchainSnapshot);
  Object.assign(attributed.events[0].facts, {
    walletTotalOut: 207_000, attributableTotalUpper: 7_000, attributionUncertain: true,
    secondaryRecipients: 1, walletSecondaryAmount: 207_000, secondaryAmount: 7_000,
  });
  const current = await render({ snapshot: combinedProbe, onchainSnapshot: attributed });
  const audit = current.findByProps({ "data-probe-detail": "o-disp-v1" }).findByType("dl");
  assert.match(text(audit), /钱包实际总转出20\.7 万枚/);
  assert.match(text(audit), /本批可归因上限7,000枚/);
  assert.match(text(audit), /归因不确定/);
  assert.match(text(audit), /二次转出1 个地址.*20\.7 万枚.*7,000枚/);

  // Daily Poster preview matches downgraded wording.
  await act(async () => {
    combined.findByProps({ "data-probe-daily-btn": true }).props.onClick();
  });
  const poster = combined.findByProps({ "data-probe-daily-poster": true });
  assert.doesNotMatch(text(poster), /从 Bitget 提出/);
  assert.doesNotMatch(text(poster), /从 OKX、Gate 提出/);
  assert.match(text(poster), /批量分发，来源待核实/);
  assert.match(text(poster), /归因不确定/);
  assert.match(text(poster), /钱包实际总转出 20\.7 万枚.*本批可归因上限 7,000枚/);
  await act(async () => {
    poster.findByProps({ "data-poster-back": true }).props.onClick();
  });

  // Noise hiding toggle.
  await render({ snapshot: combinedProbe, onchainSnapshot });
  await act(async () => {
    combined.findByProps({ "data-probe-hide-noise": true }).props.onClick();
  });
  assert.equal(combined.findAll((node) => node.props["data-unified-item"] === "CAP-sweep-1").length, 0);

  // 4. Blocker 5 regression: Daily Poster PNG export with 12+ events & 10 derivatives MUST cover
  //    100% of preview items, draw the main chart, paginate without silent drop, and report failure clearly.
  const twelveEvents = Array.from({ length: 12 }, (_, idx) => ({
    id: `disp-bulk-${idx + 1}`,
    kind: "dispersal",
    symbol: `TOK${idx + 1}`,
    chain: "base",
    contract: `0x${String(idx + 1).padStart(40, "0")}`,
    firstSeenMs: BASE_MS - (idx + 1) * 60_000,
    updatedMs: BASE_MS - idx * 10_000,
    headline: `0x0000…000${idx + 1} 分发给 30 个地址`,
    facts: {
      status: "active",
      source: `0x${String(idx + 100).padStart(40, "0")}`,
      exchange: idx === 0 ? "Bitget" : null,
      originAmount: idx === 0 ? 5_000_000 : null,
      recipients: 30 + idx,
      distributed: 1_000_000 + idx * 10_000,
      remaining: idx === 0 ? 4_000_000 : 100_000,
      freshRecipients: 25,
    },
  }));
  const tenDerivativesCases = Array.from({ length: 10 }, (_, idx) => ({
    ...snapshot.cases[0],
    id: `DRV-${idx + 1}`,
    symbol: `DRV${idx + 1}`,
    updatedAtMs: BASE_MS - (idx + 20) * 60_000,
  }));
  const bulkProbe = { ...snapshot, cases: tenDerivativesCases };
  const bulkOnchain = { ...onchainSnapshot, events: twelveEvents };
  const bulkItems = normalizeProbeItems(bulkProbe, bulkOnchain);
  const bulkMetrics = buildOverviewMetrics(bulkProbe, bulkOnchain, bulkItems);

  const textsAll = [];
  const opsAll = [];
  const downloads = [];
  const fullExport = exportDailyPosterPng(
    {
      generatedAtMs: BASE_MS,
      metrics: bulkMetrics,
      items: bulkItems,
      dayVerdict: "批量导出测试",
    },
    {
      maxPageHeight: 1600,
      createCanvas: makeMockCanvasFactory(textsAll, opsAll),
      onDownload(filename, dataUrl) {
        downloads.push({ filename, dataUrl });
        return true;
      },
    },
  );
  assert.equal(fullExport.ok, true);
  assert.equal(fullExport.exportedItems, bulkItems.length, "all 22 preview items exported without silent cap");
  assert.equal(fullExport.exportedDerivatives, 10, "all 10 derivative rows exported without silent cap");
  assert.equal(fullExport.hasMainChart, true, "featured Sankey chart drawn on Canvas");
  assert.ok(fullExport.totalPages >= 2, "long poster cleanly splits into numbered pages");
  assert.equal(downloads.length, fullExport.totalPages);
  assert.ok(opsAll.includes("bezierCurveTo"), "Sankey Bezier curves drawn on Canvas");
  for (let i = 1; i <= 12; i += 1) {
    assert.ok(textsAll.includes(`TOK${i}`), `TOK${i} present in PNG output`);
  }
  for (let i = 1; i <= 10; i += 1) {
    assert.ok(textsAll.includes(`DRV${i}`), `DRV${i} present in PNG output`);
  }
  assert.ok(textsAll.some((t) => t.includes("资金分流")), "main chart title present in PNG output");
  assert.ok(textsAll.some((t) => t.includes("第 1/")), "page numbering shown on split poster");

  // Partial download failure must return ok:false and explicit incomplete message.
  let callCount = 0;
  const partialExport = exportDailyPosterPng(
    { generatedAtMs: BASE_MS, metrics: bulkMetrics, items: bulkItems, dayVerdict: null },
    {
      maxPageHeight: 1600,
      createCanvas: makeMockCanvasFactory([], []),
      onDownload() {
        callCount += 1;
        return callCount === 1;
      },
    },
  );
  assert.equal(partialExport.ok, false);
  assert.ok(partialExport.failedPages.length >= 1);
  assert.match(partialExport.message, /导出不完整/);

  // 5. Page wiring check.
  const focusSource = readFileSync(join(directory, "market-focus-page.tsx"), "utf8");
  assert.match(focusSource, /AltcoinProbePanel/);
  assert.match(focusSource, /readProbeSnapshotSafe/);
  assert.match(focusSource, /readOnchainSnapshotSafe/);

  console.log("ok - altcoin probe panel: master-detail, zero-remaining sankey, real v1 downgrade, full paginated PNG with main chart");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  for (const file of Object.values(runtimeFiles)) rmSync(file, { force: true });
}
