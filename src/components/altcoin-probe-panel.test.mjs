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
const panelFile = join(directory, `altcoin-probe-panel.runtime-${process.pid}.mjs`);
const fixtureFile = join(directory, `altcoin-probe-fixture.runtime-${process.pid}.mjs`);
const searchInputFile = join(directory, `symbol-search-input.runtime-${process.pid}.mjs`);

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
  for (const [from, to] of replacements) out = out.replaceAll(`"${from}"`, `"${to}"`);
  return out;
};

let renderer;
try {
  writeFileSync(
    fixtureFile,
    transpile(join(directory, "..", "lib", "altcoin-probe-fixture.ts"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
    ]),
    "utf8",
  );
  writeFileSync(
    searchInputFile,
    transpile(join(directory, "symbol-search-input.tsx")),
    "utf8",
  );
  writeFileSync(
    panelFile,
    transpile(join(directory, "altcoin-probe-panel.tsx"), [
      ["@/lib/altcoin-probe-types", lib("altcoin-probe-types")],
      ["@/lib/symbol-search", lib("symbol-search")],
      ["@/components/symbol-search-input", pathToFileURL(searchInputFile).href],
    ]),
    "utf8",
  );

  const { ALTCOIN_PROBE_FIXTURE } = await import(`${pathToFileURL(fixtureFile).href}?run=${Date.now()}`);
  const { AltcoinProbePanel } = await import(`${pathToFileURL(panelFile).href}?run=${Date.now()}`);

  const render = async (snapshot) => {
    await act(async () => {
      const element = React.createElement(AltcoinProbePanel, { snapshot });
      if (renderer) renderer.update(element);
      else renderer = TestRenderer.create(element);
    });
    return renderer.root.findByProps({ "data-altcoin-probe": true });
  };

  // 1. Fixture snapshot renders dayVerdict, 3 cases, derivatives, and calendar.
  const snapshot = structuredClone(ALTCOIN_PROBE_FIXTURE);
  const tx = "0x" + "a".repeat(64);
  snapshot.cases[0].path[0].transfers = [{ tx, atMs: Date.parse("2026-12-08T19:16:23Z"), rawAmount: "100050000000000000000",
    decimals: 18, amount: 100.05, creditedAmount: 99, blockNumber: 26587499, logIndex: 483 }];
  const section = await render(snapshot);
  const fullText = text(section);
  assert.match(fullText, /山寨尽调/);
  assert.match(fullText, /3 个案例/);

  const dayVerdict = section.findByProps({ "data-day-verdict": true });
  assert.match(dayVerdict.props.className, /border-l-orange-500/);
  assert.match(text(dayVerdict), /今日判断/);

  assert.equal(section.findAll((node) => node.props["data-probe-errors"] !== undefined).length, 0);
  assert.equal(section.findAll((node) => node.props["data-probe-empty"] !== undefined).length, 0);

  // Tag badge tones & amount formatting.
  const edenTag = section.findByProps({ "data-probe-tag": "项目方充值" });
  assert.match(edenTag.props.className, /text-danger/);
  const zetaTag = section.findByProps({ "data-probe-tag": "大户充值" });
  assert.match(zetaTag.props.className, /text-danger/);
  const enaTag = section.findByProps({ "data-probe-tag": "名人买入" });
  assert.match(enaTag.props.className, /text-success/);

  const edenCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  assert.match(text(edenCard), /EDEN/);
  assert.match(text(edenCard), /-11\.4%/);
  assert.match(text(edenCard), /4720 万枚/);
  assert.match(text(edenCard), /≈ 472 万美元/);

  const enaCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[2].id });
  assert.match(text(enaCard), /\+14\.8%/);
  assert.match(text(enaCard), /1250 万枚/);
  assert.match(text(enaCard), /≈ 775 万美元/);

  // 2. Click EDEN to expand detail panel (verdictSource === "minimax").
  const edenButton = edenCard.findByType("button");
  assert.equal(edenButton.props["aria-expanded"], false);
  await act(async () => {
    edenButton.props.onClick();
  });
  assert.equal(edenCard.findByType("button").props["aria-expanded"], true);
  const edenDetail = edenCard.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[0].id });
  const stats = edenDetail.findByProps({ "data-probe-stats": true });
  assert.equal(stats.children.length, 4);

  const pathBlock = edenDetail.findByProps({ "data-probe-path": true });
  const receipt = pathBlock.findByProps({href: `https://etherscan.io/tx/${tx}#eventlog`});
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

  // Inline **bold** parsing in why & next.
  const whyBlock = edenDetail.findByProps({ "data-probe-why": true });
  const whyStrongs = whyBlock.findAllByType("strong");
  assert.ok(whyStrongs.length >= 3);
  assert.doesNotMatch(text(whyBlock), /\*\*/);
  const nextBlock = edenDetail.findByProps({ "data-probe-next": true });
  assert.ok(nextBlock.findAllByType("strong").length >= 3);
  assert.doesNotMatch(text(nextBlock), /\*\*/);

  // Sources and AI 判断 badge.
  assert.match(text(edenDetail.findByProps({ "data-probe-sources": true })), /Safe 多签探测/);
  assert.equal(text(edenDetail.findByProps({ "data-ai-verdict": "true" })), "AI 判断");

  // 3. Click ZETA to expand (verdictSource === "rule" -> no AI 判断 badge).
  const zetaCard = section.findByProps({ "data-probe-case": ALTCOIN_PROBE_FIXTURE.cases[1].id });
  await act(async () => {
    zetaCard.findByType("button").props.onClick();
  });
  const zetaDetail = zetaCard.findByProps({ "data-probe-detail": ALTCOIN_PROBE_FIXTURE.cases[1].id });
  assert.equal(zetaDetail.findAll((node) => node.props["data-ai-verdict"] !== undefined).length, 0);

  // Collapse EDEN again.
  await act(async () => {
    edenCard.findByType("button").props.onClick();
  });
  assert.equal(edenCard.findAll((node) => node.props["data-probe-detail"] !== undefined).length, 0);

  // 4. Bottom two columns: derivatives + calendar.
  const derivatives = section.findByProps({ "data-probe-derivatives": true });
  assert.match(text(derivatives), /EDEN/);
  assert.match(text(derivatives), /ZETA/);
  assert.match(text(derivatives), /ENA/);
  assert.match(text(derivatives), /Top 空单净增 \$185 万/);

  const calendar = section.findByProps({ "data-probe-calendar": true });
  assert.match(text(calendar), /FOMC 利率决议/);
  assert.match(text(calendar), /EDEN 生态激励解锁/);

  // 4b. Symbol search filters cases, derivatives, and calendar; clearing restores all.
  const searchInput = section.findByProps({ "data-symbol-search": true });
  await act(async () => {
    searchInput.props.onChange({ target: { value: "edenusdt" } });
  });
  assert.equal(section.findAll((node) => node.props["data-probe-case"] !== undefined).length, 1);
  assert.match(text(section.findByProps({ "data-probe-derivatives": true })), /EDEN/);
  assert.doesNotMatch(text(section.findByProps({ "data-probe-derivatives": true })), /ZETA/);
  assert.match(text(section.findByProps({ "data-probe-calendar": true })), /EDEN 生态激励解锁/);
  assert.doesNotMatch(text(section.findByProps({ "data-probe-calendar": true })), /FOMC 利率决议/);
  assert.match(text(section.findByProps({ "data-symbol-search-summary": true })), /匹配 1 个案例/);

  await act(async () => {
    searchInput.props.onChange({ target: { value: "NOTFOUND" } });
  });
  assert.equal(section.findAll((node) => node.props["data-probe-case"] !== undefined).length, 0);
  assert.match(text(section.findByProps({ "data-probe-empty": true })), /没有匹配「NOTFOUND」的尽调案例/);

  await act(async () => {
    section.findByProps({ "aria-label": "清空搜索" }).props.onClick();
  });
  assert.equal(section.findAll((node) => node.props["data-probe-case"] !== undefined).length, 3);

  // 5. Additional tag colors (提币新地址=blue, 量化空军=yellow).
  const extraTagsSection = await render({
    ...ALTCOIN_PROBE_FIXTURE,
    cases: [
      { ...ALTCOIN_PROBE_FIXTURE.cases[0], id: "NEW-1", tag: "提币新地址", amountTone: "neutral" },
      { ...ALTCOIN_PROBE_FIXTURE.cases[1], id: "QUANT-1", tag: "量化空军", amountTone: "sell" },
    ],
  });
  assert.match(extraTagsSection.findByProps({ "data-probe-tag": "提币新地址" }).props.className, /text-blue-/);
  assert.match(extraTagsSection.findByProps({ "data-probe-tag": "量化空军" }).props.className, /text-warning/);

  // 6. Empty state, hidden dayVerdict when null, and errors notice when non-empty.
  for (const [chain, host] of [["base", "basescan.org"], ["bsc", "bscscan.com"]]) {
    const card = structuredClone(snapshot.cases[0]);
    card.chain = chain;
    card.id = chain + "-1";
    card.path[0].transfers[0].chain = chain;
    const view = await render({ ...snapshot, cases: [card] });
    const entry = view.findByProps({ "data-probe-case": card.id });
    await act(async () => { entry.findByType("button").props.onClick(); });
    assert.ok(entry.findByProps({href: `https://${host}/tx/${tx}#eventlog`}));
  }

  const emptySection = await render({
    generatedAtMs: ALTCOIN_PROBE_FIXTURE.generatedAtMs,
    dayVerdict: null,
    cases: [],
    calendar: [],
    errors: ["Binance OI 请求超时", "Arkham 标签限流"],
  });
  assert.equal(emptySection.findAll((node) => node.props["data-day-verdict"] !== undefined).length, 0);
  assert.equal(text(emptySection.findByProps({ "data-probe-empty": true })), "暂无尽调");
  assert.match(
    text(emptySection.findByProps({ "data-probe-errors": true })),
    /Binance OI 请求超时；Arkham 标签限流/,
  );

  // 7. Page wiring check: /alerts/probe is its own tab that mounts AltcoinProbePanel.
  const focusSource = readFileSync(join(directory, "market-focus-page.tsx"), "utf8");
  assert.match(focusSource, /AltcoinProbePanel/);
  assert.match(focusSource, /readProbeSnapshot/);

  console.log("ok - altcoin probe panel: dayVerdict, tags, expand/collapse, path, chart markers, bold, AI badge, empty & errors");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  rmSync(panelFile, { force: true });
  rmSync(fixtureFile, { force: true });
  rmSync(searchInputFile, { force: true });
}
