import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "holding-risk.tsx"), "utf8");
const temporary = join(directory, `holding-risk.runtime-${process.pid}.mjs`);
const contextRuntime = join(directory, `market-context.for-holding-risk-${process.pid}.mjs`);
const lib = (name) => pathToFileURL(join(directory, "..", "lib", `${name}.ts`)).href;

const text = (node) => node.children.map(child => (typeof child === "string" || typeof child === "number" ? String(child) : text(child))).join("");

let renderer;
try {
  const compilerOptions = { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
  // The freshness badge comes from the shared market-context component.
  writeFileSync(contextRuntime, ts.transpileModule(readFileSync(join(directory, "market-context.tsx"), "utf8"), { compilerOptions, fileName: "market-context.tsx" })
    .outputText.replace('"@/lib/market-calendar"', `"${lib("market-calendar")}"`).replace('"@/lib/market-temperature"', `"${lib("market-temperature")}"`).replace('"@/lib/calendar-display"', `"${lib("calendar-display")}"`), "utf8");
  writeFileSync(temporary, ts.transpileModule(source, { compilerOptions, fileName: "holding-risk.tsx" })
    .outputText.replace('"./use-holding-refresh"', '"./use-holding-refresh.ts"').replace('"@/lib/holding-risk"', `"${lib("holding-risk")}"`).replace('"@/lib/holding-display"', `"${lib("holding-display")}"`)
    .replace('"@/components/market-context"', `"${pathToFileURL(contextRuntime).href}"`), "utf8");
  const { PortfolioRiskCard, PositionRiskLine, buildRiskRows } = await import(`${pathToFileURL(temporary).href}?run=${Date.now()}`);

  const position = (over) => ({ symbol: "AAAUSDT", side: "LONG", amount: 10, entryPrice: 90, markPrice: 80, unrealizedPnl: -100, liquidationPrice: 60,
    leverage: 3, marginType: "cross", notional: 800, peakTracking: { favorablePrice: 100 }, ...over });
  const snapshot = (positions) => ({ futuresPositions: positions, summary: { futuresMarginBalance: 1000 } });
  const positions = [
    position(),
    position({ symbol: "BBBUSDT", markPrice: 78, liquidationPrice: 77, notional: 780 }),
    position({ symbol: "NEWUSDT", peakTracking: undefined, notional: 200 }),
  ];
  const risk = {
    rules: { trailPct: 25, minTrailPct: 1, maxTrailPct: 90, approachPct: 5, clusterCorrelation: 0.7, scenarioPct: -10 },
    settings: { "BBBUSDT:LONG": 20 },
    stats: { computedAt: "2026-12-10T08:00:00.000Z", windowHours: 720, pairs: [{ a: "AAAUSDT", b: "BBBUSDT", correlation: 0.9 }],
      symbols: { AAAUSDT: { benchmark: "BTCUSDT", beta: 2, correlation: 0.8, returns: 700 }, BBBUSDT: { benchmark: "BTCUSDT", beta: 1, correlation: 0.8, returns: 700 } } },
    runner: [{ symbol: "AAAUSDT", stage: "exit", strength: "strong" }],
    equities: [],
  };
  const rows = buildRiskRows(positions, snapshot(positions), risk);
  assert.deepEqual(rows.map(r => r.risk.trailPct), [25, 20, 25], "the saved override applies to its position only");
  assert.equal(rows[1].risk.trailPrice, 80, "20% under the 100 high");

  const saved = [];
  await act(async () => {
    renderer = TestRenderer.create(React.createElement("div", null,
      ...rows.map(row => React.createElement(PositionRiskLine, { key: row.symbol, row, risk, onSaveTrail: async pct => { saved.push([row.symbol, pct]); } })),
      React.createElement(PortfolioRiskCard, { rows, snapshot: snapshot(positions), risk, error: null })));
  });
  const lines = renderer.root.findAllByProps({ "data-position-risk": true });
  assert.equal(lines.length, 3);
  assert.match(text(lines[0]), /离场线 \$75 还有 6\.3%/);
  assert.match(text(lines[0]), /打到离场线亏 \$50\.00（合约权益 5\.0%）/);
  assert.match(text(lines[0]), /妖币雷达 · 庄撤退 · 强/);
  assert.equal(lines[0].findByProps({ "data-position-runner": true }).props.href, "/alerts#coin-AAAUSDT");
  assert.match(text(lines[1]), /已跌破/, "78 is under the 80 line of a 20% trail");
  assert.match(text(lines[1]), /回撤 20%（自定义）/);
  assert.equal(lines[1].findAllByProps({ "data-liquidation-first": true }).length, 0, "through the line already: liquidation is no longer first");
  assert.match(text(lines[2]), /离场线 计算中/);

  // Nothing that is missing may look normal.
  const lost = buildRiskRows([
    position({ peakTracking: { favorablePrice: 80, trusted: false } }), position({ liquidationPrice: 0 }),
    position({ get liquidationPrice() { return 60; }, markPrice: { valueOf() { throw new Error("broken"); } } }),
  ], snapshot(positions), risk);
  await act(async () => renderer.update(React.createElement("div", null, ...lost.map((row, i) => React.createElement(PositionRiskLine, { key: i, row, risk, onSaveTrail: async () => {} })))));
  const lostText = renderer.root.findAllByProps({ "data-position-risk": true }).map(text);
  assert.match(lostText[0], /离场线 暂不可用（历史峰值未取到）/);
  assert.match(lostText[1], /交易所未提供强平价/);
  assert.match(lostText[2], /离场线 暂不可用（计算失败）/);
  assert.doesNotMatch(lostText[0], /打到离场线亏|交易所未提供/);

  const tight = buildRiskRows([position({ liquidationPrice: 77 })], snapshot([]), risk)[0];
  await act(async () => renderer.update(React.createElement(PositionRiskLine, { row: tight, risk, onSaveTrail: async () => {} })));
  assert.match(text(renderer.root.findByProps({ "data-liquidation-first": true })), /会先爆仓 · 强平 \$77/);
  assert.match(text(renderer.root.findByProps({ "data-loss-to-stop": true })), /打到强平亏 \$30\.00/);

  // Editing the trail %: the button opens a form; save sends the number, 恢复 clears the override.
  await act(async () => renderer.update(React.createElement(PositionRiskLine, { row: rows[1], risk, onSaveTrail: async pct => { saved.push(["BBBUSDT", pct]); } })));
  await act(async () => renderer.root.findByProps({ "data-trail-edit": true }).props.onClick());
  await act(async () => renderer.root.findByType("input").props.onChange({ target: { value: "30" } }));
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  await act(async () => renderer.root.findByProps({ "data-trail-edit": true }).props.onClick());
  await act(async () => renderer.root.findAllByType("button").find(b => text(b).startsWith("恢复")).props.onClick());
  assert.deepEqual(saved, [["BBBUSDT", 30], ["BBBUSDT", null]]);

  await act(async () => renderer.update(React.createElement(PortfolioRiskCard, { rows, snapshot: snapshot(positions), risk, error: null })));
  const card = text(renderer.root.findByProps({ "data-holding-portfolio-risk": true }));
  assert.match(card, /实际杠杆1\.78x/);
  assert.match(card, /BTC 等值敞口\+\$2,380/);
  assert.match(card, /BTC 跌 10% 约 -\$238/);
  assert.match(card, /1 个仓位离场线计算中，未计入/);
  assert.match(card, /AAA 多 · BBB 多/);
  assert.match(card, /缺数据：NEW/);

  await act(async () => renderer.update(React.createElement(PortfolioRiskCard, { rows, snapshot: snapshot(positions), risk: null, error: "持仓风控暂时不可用" })));
  const waiting = text(renderer.root.findByProps({ "data-holding-portfolio-risk": true }));
  assert.match(waiting, /beta 计算中/);
  assert.match(waiting, /持仓风控暂时不可用/);
  assert.equal(renderer.root.findByProps({ "data-freshness-label": "更新" }).props["data-freshness"], "missing", "no stats yet");
  console.log("ok - holding risk line and portfolio card render trail, liquidation order and exposure");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  rmSync(temporary, { force: true });
  rmSync(contextRuntime, { force: true });
}
