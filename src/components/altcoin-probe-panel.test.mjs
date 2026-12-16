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

  const render = async (props) => {
    await act(async () => {
      const element = React.createElement(AltcoinProbePanel, props);
      if (renderer) renderer.update(element);
      else renderer = TestRenderer.create(element);
    });
    return renderer.root.findByProps({ "data-altcoin-probe": true });
  };

  // 1. Phase-1 fixture snapshot: master-detail defaults to first sorted item selected (ENA is newest at -10m).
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
  const fullText = text(section);
  assert.match(fullText, /山寨异动/);
  assert.match(fullText, /3 条异动/);

  const dayVerdict = section.findByProps({ "data-day-verdict": true });
  assert.match(dayVerdict.props.className, /border-l-orange-500/);
  assert.match(text(dayVerdict), /今日判断/);

  assert.equal(section.findAll((node) => node.props["data-probe-errors"] !== undefined).length, 0);
  assert.equal(section.findAll((node) => node.props["data-probe-empty"] !== undefined).length, 0);

  // Tag badge tones & amount formatting.
  assert.match(section.findByProps({ "data-probe-tag": "项目方充值" }).props.className, /text-danger/);
  assert.match(section.findByProps({ "data-probe-tag": "大户充值" }).props.className, /text-danger/);
  assert.match(section.findByProps({ "data-probe-tag": "名人买入" }).props.className, /text-success/);

  const edenCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  assert.match(text(edenCard), /EDEN/);
  assert.match(text(edenCard), /-11\.4%/);
  assert.match(text(edenCard), /4720 万枚/);
  assert.match(text(edenCard), /≈ 472 万美元/);

  // 2. Click EDEN to open it in the master-detail right pane.
  await act(async () => {
    edenCard.findAllByType("button")[0].props.onClick();
  });
  const edenDetail = section.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  assert.equal(edenDetail.findByProps({ "data-probe-stats": true }).children.length, 4);

  const pathBlock = edenDetail.findByProps({ "data-probe-path": true });
  const receipt = pathBlock.findByProps({ href: `https://etherscan.io/tx/${tx}#eventlog` });
  assert.ok(receipt);
  assert.match(text(pathBlock), /区块 26587499/);
  assert.match(text(pathBlock), /19:16:23 UTC/);
  assert.match(text(pathBlock), /100\.05 EDEN/);
  assert.match(text(pathBlock), /归因约 99 枚/);
  assert.match(text(pathBlock), /日志 483/);
  const highlightedRows = pathBlock.findAll((node) => node.props["data-path-highlight"] === "true");
  assert.equal(highlightedRows.length, 1);
  assert.match(text(highlightedRows[0]), /KuCoin 20/);

  // Chart and markers legend present, with largest marker getting largest bubble dot.
  const chartBlock = edenDetail.findByProps({ "data-probe-chart": "EDEN" });
  const markerList = chartBlock.findByProps({ "data-probe-chart-markers": true });
  assert.equal(markerList.children.length, 3);
  const dotWidths = markerList.children.map((li) => Number.parseInt(li.children[0].props.style.width, 10));
  assert.ok(dotWidths[2] > dotWidths[1], "largest marker amount renders a larger bubble");

  // Inline **bold** parsing in why & next + AI 判断 badge.
  const whyBlock = edenDetail.findByProps({ "data-probe-why": true });
  assert.ok(whyBlock.findAllByType("strong").length >= 3);
  assert.doesNotMatch(text(whyBlock), /\*\*/);
  const nextBlock = edenDetail.findByProps({ "data-probe-next": true });
  assert.ok(nextBlock.findAllByType("strong").length >= 3);
  assert.doesNotMatch(text(nextBlock), /\*\*/);
  assert.match(text(edenDetail.findByProps({ "data-probe-sources": true })), /Safe 多签探测/);
  assert.equal(text(edenDetail.findByProps({ "data-ai-verdict": "true" })), "AI 判断");

  // 3. Click ZETA (verdictSource === "rule" -> no AI 判断 badge), then close detail panel.
  const zetaCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[1].id });
  await act(async () => {
    zetaCard.findAllByType("button")[0].props.onClick();
  });
  const zetaDetail = section.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[1].id });
  assert.equal(zetaDetail.findAll((node) => node.props["data-ai-verdict"] !== undefined).length, 0);

  await act(async () => {
    section.findByProps({ "data-probe-close-detail": true }).props.onClick();
  });
  assert.equal(section.findAll((node) => node.props["data-probe-detail"] !== undefined).length, 0);

  // 4. Unified Phase-1 + Phase-2 merge: Sankey, exchange bars, source-evidence titles, noise hiding, stars, ops drawer, poster.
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
        id: "o-disp-1",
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
          exchangeRecipients: 0,
          exchangeAmount: 0,
          secondaryRecipients: 0,
          secondaryAmount: 0,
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
        id: "btw-crosschain-1",
        kind: "dispersal",
        symbol: "BTW",
        chain: "bsc",
        contract: "0x0000000000000000000000000000000000000003",
        firstSeenMs: BASE_MS - 5_000_000,
        updatedMs: BASE_MS - 30_000,
        headline: "0x9999…1111 从 OKX 提出 500 万 枚后，分发给 40 个地址共 200 万 枚",
        facts: {
          status: "active",
          source: "0x9999000000000000000000000000000000001111",
          exchange: "OKX 钱包（跨链推断）",
          originAmount: 5_000_000,
          recipients: 40,
          distributed: 2_000_000,
          remaining: 3_000_000,
          freshRecipients: 35,
        },
      },
      {
        id: "ct-ms-1",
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
    profiles: [
      {
        symbol: "O",
        chain: "base",
        contract: "0x0000000000000000000000000000000000000001",
        address: "0x4bd50000000000000000000000000000000043ea",
        label: null,
        reasons: ["批量分发源"],
        sinceMs: BASE_MS - 86_400_000,
        lastActiveMs: BASE_MS - 10_000,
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

  // Remount fresh so initial auto-select picks top tier-1 item ("o-disp-1").
  await act(async () => {
    renderer.unmount();
    renderer = null;
  });
  const combined = await render({ snapshot: combinedProbe, onchainSnapshot });

  // Top item is O dispersal with Sankey flow chart rendered immediately without clicking.
  assert.ok(combined.findByProps({ "data-probe-detail": "o-disp-1" }));
  assert.ok(combined.findByProps({ "data-probe-sankey": "O" }));
  assert.match(text(combined.findByProps({ "data-unified-item": "o-disp-1" })), /Bitget 提币后拆分/);

  // Source-evidence alignment checks on LAB (unknown) and BTW (cross-chain inferred).
  const labCard = combined.findByProps({ "data-unified-item": "lab-unknown-1" });
  assert.match(text(labCard), /批量分发，来源待核实/);
  assert.doesNotMatch(text(labCard), /集中提币后批量分发/);

  const btwCard = combined.findByProps({ "data-unified-item": "btw-crosschain-1" });
  assert.match(text(btwCard), /疑似 OKX（跨链推断）/);
  assert.doesNotMatch(text(btwCard), /从 OKX 提出/);

  // Select CT multisig -> exchange bar chart + Safe explorer link visible.
  const ctCard = combined.findByProps({ "data-unified-item": "ct-ms-1" });
  await act(async () => {
    ctCard.findAllByType("button")[0].props.onClick();
  });
  assert.ok(combined.findByProps({ "data-probe-exchange-bars": "CT" }));
  assert.ok(
    combined.findByProps({ href: "https://etherscan.io/address/0x1111111111111111111111111111111111111111" }),
  );

  // CAP internal sweep is rendered at the end by default, then hidden via one-click toggle.
  const unifiedListIds = combined
    .findAll((node) => node.props["data-unified-item"] !== undefined)
    .map((node) => node.props["data-unified-item"]);
  assert.equal(unifiedListIds[unifiedListIds.length - 1], "CAP-sweep-1");

  await act(async () => {
    combined.findByProps({ "data-probe-hide-noise": true }).props.onClick();
  });
  assert.equal(
    combined.findAll((node) => node.props["data-unified-item"] === "CAP-sweep-1").length,
    0,
    "one-click toggle hides internal sweeps",
  );
  // Restore noise toggle.
  await act(async () => {
    combined.findByProps({ "data-probe-hide-noise": true }).props.onClick();
  });

  // Star toggle & 关注 tab.
  await act(async () => {
    combined.findByProps({ "data-probe-star": "o-disp-1" }).props.onClick();
  });
  await act(async () => {
    combined.findByProps({ "data-probe-tab-starred": true }).props.onClick();
  });
  assert.equal(
    combined.findAll((node) => node.props["data-unified-item"] !== undefined).length,
    1,
  );
  await act(async () => {
    combined.findByProps({ "data-probe-tab-all": true }).props.onClick();
  });

  // Collapsible ops drawer reveals data-onchain-scan and RPC CU details on demand.
  assert.equal(combined.findAll((node) => node.props["data-probe-ops-drawer"] !== undefined).length, 0);
  await act(async () => {
    combined.findByProps({ "data-probe-ops-toggle": true }).props.onClick();
  });
  const opsDrawer = combined.findByProps({ "data-probe-ops-drawer": true });
  assert.ok(opsDrawer.findByProps({ "data-onchain-scan": true }));
  assert.match(text(opsDrawer), /8,420/);

  // Daily Poster view preserves source-evidence wording and switches back cleanly.
  await act(async () => {
    combined.findByProps({ "data-probe-daily-btn": true }).props.onClick();
  });
  const poster = combined.findByProps({ "data-probe-daily-poster": true });
  const posterText = text(poster);
  assert.match(posterText, /批量分发，来源待核实/);
  assert.match(posterText, /疑似 OKX（跨链推断）/);
  assert.doesNotMatch(posterText, /从 OKX 提出/);
  assert.doesNotMatch(posterText, /集中提币后批量分发/);
  await act(async () => {
    poster.findByProps({ "data-poster-back": true }).props.onClick();
  });

  // 5. Unified search filters cases, onchain events, derivatives, calendar, and profiles.
  const searchInput = combined.findByProps({ "data-symbol-search": true });
  await act(async () => {
    searchInput.props.onChange({ target: { value: "edenusdt" } });
  });
  assert.equal(combined.findAll((node) => node.props["data-unified-item"] !== undefined).length, 1);
  assert.match(text(combined.findByProps({ "data-probe-derivatives": true })), /EDEN/);
  assert.doesNotMatch(text(combined.findByProps({ "data-probe-derivatives": true })), /ZETA/);
  assert.match(text(combined.findByProps({ "data-probe-calendar": true })), /EDEN 生态激励解锁/);
  assert.doesNotMatch(text(combined.findByProps({ "data-probe-calendar": true })), /FOMC 利率决议/);

  await act(async () => {
    searchInput.props.onChange({ target: { value: "NOTFOUND" } });
  });
  assert.match(text(combined.findByProps({ "data-probe-empty": true })), /没有匹配「NOTFOUND」的尽调案例/);

  await act(async () => {
    combined.findByProps({ "aria-label": "清空搜索" }).props.onClick();
  });
  assert.equal(combined.findAll((node) => node.props["data-unified-item"] !== undefined).length, 8);

  // 6. Additional tag colors & base/bsc explorer links.
  for (const [chain, host] of [
    ["base", "basescan.org"],
    ["bsc", "bscscan.com"],
  ]) {
    const card = structuredClone(snapshot.cases[0]);
    card.chain = chain;
    card.id = `${chain}-1`;
    card.path[0].transfers[0].chain = chain;
    await act(async () => {
      renderer.unmount();
      renderer = null;
    });
    const view = await render({ snapshot: { ...snapshot, cases: [card] } });
    assert.ok(view.findByProps({ href: `https://${host}/tx/${tx}#eventlog` }));
  }

  await act(async () => {
    renderer.unmount();
    renderer = null;
  });
  const emptySection = await render({
    snapshot: {
      generatedAtMs: ALTCOIN_PROBE_FIXTURE.generatedAtMs,
      dayVerdict: null,
      cases: [],
      calendar: [],
      errors: ["Binance OI 请求超时", "Arkham 标签限流"],
    },
  });
  assert.equal(emptySection.findAll((node) => node.props["data-day-verdict"] !== undefined).length, 0);
  assert.match(text(emptySection.findByProps({ "data-probe-empty": true })), /暂无尽调/);
  assert.match(text(emptySection.findByProps({ "data-probe-errors": true })), /Binance OI 请求超时；Arkham 标签限流/);

  // 7. Page wiring check: /alerts/probe passes both probe and onchain snapshots to AltcoinProbePanel.
  const focusSource = readFileSync(join(directory, "market-focus-page.tsx"), "utf8");
  assert.match(focusSource, /AltcoinProbePanel/);
  assert.match(focusSource, /readProbeSnapshotSafe/);
  assert.match(focusSource, /readOnchainSnapshotSafe/);

  console.log("ok - altcoin probe panel: unified master-detail, sankey, bars, source-evidence titles, noise toggle, stars, poster, search, empty & errors");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  for (const file of Object.values(runtimeFiles)) rmSync(file, { force: true });
}
