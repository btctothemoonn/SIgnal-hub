import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const directory = dirname(fileURLToPath(import.meta.url));
const componentPath = join(directory, "holding-panel.tsx");
const temporaryComponentPath = join(
  directory,
  `holding-panel.runtime-${process.pid}.mjs`,
);
const temporaryStubsPath = join(
  directory,
  `holding-panel.runtime-stubs-${process.pid}.mjs`,
);
const temporaryStubsImport = `./holding-panel.runtime-stubs-${process.pid}.mjs`;

const originals = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
const listeners = new Set();
const intervals = new Map();
const timeouts = new Map();
const requests = [];
let timerId = 0;
let renderer;
let cachedSnapshot = null;

function renderedText(node) {
  return node.children
    .map((child) =>
      typeof child === "string" || typeof child === "number"
        ? String(child)
        : renderedText(child),
    )
    .join("");
}

try {
  writeFileSync(
    temporaryStubsPath,
    `
import React from "react";

export function USStockHoldingPanel() {
  return React.createElement("div", { "data-us-stock-holding-stub": true });
}

export function HoldingMonitorPanel() {
  return React.createElement("div", { "data-holding-monitor-stub": true });
}

export function analyzeFuturesPositions() {
  return { biasLabel: "Neutral", netExposureLeverage: 0 };
}

export function getBinanceDisplayTotalEquity() {
  return 0;
}

export function buildFuturesExposureRows(positions) {
  return positions.map((position, index) => ({
    position,
    asset: position.symbol.replace("USDT", ""),
    rank: index + 1,
    direction: position.side === "SHORT" ? "空" : "多",
    absNotional: Math.abs(position.notional),
    exposurePercent: 100,
    pnlPercent: 10,
    liquidationDistancePercent: 45,
    isTopExposure: true,
  }));
}

export function summarizeFuturesExposure() {
  return {
    totalNotional: 0,
    longNotional: 0,
    shortNotional: 0,
    longPercent: 0,
    shortPercent: 0,
    bias: "方向中性",
  };
}

export function writeBrowserStorage() {}

const risk = { risk: null, error: null, reload() {}, async saveTrail() {} };
export function useHoldingRisk() { return risk; }

export function buildRiskRows() {
  return [];
}

export function PositionRiskLine() {
  return null;
}

export function PortfolioRiskCard() {
  return React.createElement("div", { "data-portfolio-risk-stub": true });
}
`,
    "utf8",
  );

  const componentOutput = ts
    .transpileModule(readFileSync(componentPath, "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: componentPath,
    })
    .outputText.replace('"./use-holding-refresh"', '"./use-holding-refresh.ts"').replaceAll(
      /from "@\/[^"]+";/g,
      `from "${temporaryStubsImport}";`,
    );
  writeFileSync(temporaryComponentPath, componentOutput, "utf8");

  globalThis.window = {
    localStorage: {
      getItem() {
        return cachedSnapshot;
      },
      setItem() {},
      removeItem() {},
    },
    setTimeout(fn, ms) { timeouts.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { intervals.set(++timerId, { fn, ms }); return timerId; },
    clearInterval(id) { intervals.delete(id); },
  };

  globalThis.document = {
    visibilityState: "visible",
    addEventListener(_, fn) { listeners.add(fn); },
    removeEventListener(_, fn) { listeners.delete(fn); },
  };
  globalThis.fetch = (url, { signal }) => new Promise(resolve => requests.push({ url, signal, resolve }));
  const tick = async () => {
    assert.deepEqual([...intervals.values()].map(t => t.ms), [30_000]);
    await act(async () => [...intervals.values()][0].fn());
  };
  const visibility = async state => {
    document.visibilityState = state;
    await act(async () => listeners.forEach(fn => fn()));
  };
  const { HoldingPanel } = await import(
    `${pathToFileURL(temporaryComponentPath).href}?run=${Date.now()}`
  );

  await act(async () => {
    renderer = TestRenderer.create(React.createElement(HoldingPanel));
  });

  const binanceTab = renderer.root.findByProps({ id: "holding-tab-binance" });
  const usStocksTab = renderer.root.findByProps({
    id: "holding-tab-us-stocks",
  });

  assert.equal(binanceTab.props["aria-selected"], true);
  assert.equal(usStocksTab.props["aria-selected"], false);
  assert.equal(
    renderer.root.findByProps({ id: "holding-panel-binance" }).props.role,
    "tabpanel",
  );

  await act(async () => {
    usStocksTab.props.onClick();
  });

  assert.equal(
    renderer.root.findByProps({ id: "holding-tab-us-stocks" }).props[
      "aria-selected"
    ],
    true,
  );
  assert.equal(
    renderer.root.findByProps({ id: "holding-panel-us-stocks" }).props.role,
    "tabpanel",
  );

  await act(async () => {
    renderer.unmount();
  });
  renderer = undefined;
  cachedSnapshot = JSON.stringify({
    exchange: "binance",
    accountMode: "standard",
    updatedAt: "2026-08-23T08:00:00.000Z",
    spotBalances: [],
    futuresPositions: [
      {
        symbol: "BTCUSDT",
        side: "LONG",
        amount: 1,
        entryPrice: 100,
        markPrice: 110,
        unrealizedPnl: 10,
        liquidationPrice: 60,
        leverage: 5,
        marginType: "cross",
        notional: 110,
        peakTracking: {
          symbol: "BTCUSDT",
          side: "LONG",
          openedAt: "2026-08-22T06:00:00.000Z",
          openedAtSource: "trades",
          favorablePrice: 130,
          drawdownPercent: 15.38,
          checkedAt: "2026-08-23T08:00:00.000Z",
          status: "live",
        },
      },
    ],
    summary: {
      spotAssetCount: 0,
      futuresPositionCount: 1,
      futuresWalletBalance: 1_000,
      futuresUnrealizedPnl: 10,
      futuresMarginBalance: 1_010,
      futuresAvailableBalance: 900,
      futuresLongNotional: 110,
      futuresShortNotional: 0,
      futuresGrossNotional: 110,
      futuresNetNotional: 110,
    },
    warnings: [],
  });

  await act(async () => {
    renderer = TestRenderer.create(React.createElement(HoldingPanel));
  });
  const peakDrawdownNodes = renderer.root.findAllByProps({
    "data-position-peak-drawdown": true,
  });
  assert.equal(
    peakDrawdownNodes.length,
    1,
    "each futures row should display its peak drawdown",
  );
  const peakDrawdown = peakDrawdownNodes[0];
  const peakDrawdownText = renderedText(peakDrawdown);
  assert.match(peakDrawdownText, /峰值回撤/);
  assert.match(peakDrawdownText, /15\.4%/);
  assert.match(peakDrawdownText, /最高.*\$130\.00/);

  assert.equal(renderer.root.findAllByProps({ "data-holding-monitor-stub": true }).length, 1);
  assert.equal(renderer.root.findAllByProps({ "data-portfolio-risk-stub": true }).length, 1, "the portfolio risk card sits next to the positions");
  await act(async () => renderer.root.findByProps({ id: "holding-tab-us-stocks" }).props.onClick());
  assert.equal(renderer.root.findAllByProps({ "data-holding-monitor-stub": true }).length, 0);
  await act(async () => renderer.root.findByProps({ id: "holding-tab-tracked-accounts" }).props.onClick());
  assert.equal(renderer.root.findAllByProps({ "data-holding-monitor-stub": true }).length, 0);
  await act(async () => renderer.root.findByProps({ id: "holding-tab-binance" }).props.onClick());
  assert.equal(renderer.root.findAllByProps({ "data-holding-monitor-stub": true }).length, 1);

  // Exercise slow reads, foreground catch-up and switching tabs with live requests.
  assert.deepEqual([...timeouts.values()].map(t => t.ms), [0]);
  const [initialId, initial] = [...timeouts.entries()][0];
  timeouts.delete(initialId);
  await act(async () => { initial.fn(); });
  assert.equal(requests.length, 1);
  const firstRead = requests.shift();
  assert.equal(firstRead.url, "/api/holdings/binance");
  await act(async () => firstRead.resolve(Response.json({ success: true, snapshot: JSON.parse(cachedSnapshot) })));
  await tick();
  assert.deepEqual(requests.map(r => r.url), ["/api/holdings/binance"]);
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(renderer.root.findAllByProps({ "data-position-peak-drawdown": true }).length, 1);
  const refresh = renderer.root.findAllByType("button").find(b => renderedText(b) === "刷新");
  assert.equal(refresh.props.disabled, false, "a silent refresh keeps manual refresh available");
  await act(async () => { refresh.props.onClick(); });
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].url, "/api/holdings/binance?refresh=1");
  await visibility("hidden");
  assert.equal(intervals.size, 0);
  assert.equal(requests[1].signal.aborted, true);
  await visibility("visible");
  assert.equal(requests[2].url, "/api/holdings/binance");
  await act(async () => renderer.root.findByProps({ id: "holding-tab-tracked-accounts" }).props.onClick());
  assert.equal(requests[2].signal.aborted, true);
  await tick();
  assert.equal(requests[3].url, "/api/holdings/tracked?profile=alex");
  const trackedRefresh = renderer.root.findAllByType("button").find(b => renderedText(b).includes("刷新") && !b.props.role);
  await act(async () => { trackedRefresh.props.onClick(); });
  assert.equal(requests[4].url, "/api/holdings/tracked?profile=alex&refresh=1");
  assert.equal(requests[3].signal.aborted, true);
  await act(async () => renderer.unmount());
  renderer = undefined;
  assert.equal(requests[4].signal.aborted, true);
  assert.equal(timeouts.size + intervals.size + listeners.size, 0);

  console.log("ok - holding panel defaults to Binance and keeps tabs interactive");
} finally {
  if (renderer) {
    await act(async () => {
      renderer.unmount();
    });
  }
  Object.assign(globalThis, originals);
  rmSync(temporaryComponentPath, { force: true });
  rmSync(temporaryStubsPath, { force: true });
}
