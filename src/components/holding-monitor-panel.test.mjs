import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const source = new URL("./holding-monitor-panel.tsx", import.meta.url);
const runtime = new URL(`./holding-monitor-panel.runtime-${process.pid}.mjs`, import.meta.url);
const originals = { fetch: globalThis.fetch, document: globalThis.document, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
let renderer;
let calls = 0;
let fail = false;
let visibility;
let signal;
const timers = new Map();
let id = 0;
const snapshot = { status: "live", updatedAt: null, lastSuccessAt: null, error: null,
  positions: [{ key: "btc", symbol: "BTCUSDT", side: "LONG", openedAt: "2026-11-30T00:00:00Z", markPrice: 90000, fundingRate: 0.0001, oiChangePct: null, metricsAt: null }],
  events: Array.from({ length: 40 }, (_, i) => ({ id: String(i), title: `record-${i}`, body: "body", occurredAt: new Date(i * 1000).toISOString(), important: i === 39 })) };
function text() { return JSON.stringify(renderer.toJSON()); }
try {
  writeFileSync(runtime, ts.transpileModule(readFileSync(source, "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  globalThis.document = { visibilityState: "visible", addEventListener(name, fn) { visibility = fn; }, removeEventListener(name, fn) { assert.equal(fn, visibility); visibility = null; } };
  globalThis.setTimeout = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  globalThis.fetch = async (url, options) => {
    calls++;
    assert.equal(url, "/api/holdings/monitor");
    assert.equal(options.cache, "no-store");
    signal = options.signal;
    if (fail) throw new Error("offline");
    return Response.json({ success: true, snapshot });
  };
  const { HoldingMonitorPanel } = await import(runtime.href);
  await act(async () => { renderer = TestRenderer.create(React.createElement(HoldingMonitorPanel)); });
  assert.equal(calls, 1);
  assert.match(text(), /监控中/);
  assert.match(text(), /0.01/);
  assert.equal(renderer.root.findAllByType("ol")[0].findAllByType("li").length, 30);
  assert.match(text(), /record-39/);
  assert.doesNotMatch(text(), /record-9"/);
  assert.equal([...timers.values()][0].ms, 60_000);
  document.visibilityState = "hidden";
  await act(async () => visibility());
  assert.equal(timers.size, 0);
  assert.equal(calls, 1);
  document.visibilityState = "visible";
  fail = true;
  await act(async () => visibility());
  assert.equal(calls, 2);
  assert.match(text(), /监控异常/);
  assert.match(text(), /offline/);
  assert.match(text(), /BTCUSDT/);
  fail = false;
  snapshot.status = "stale";
  await act(async () => visibility());
  assert.match(text(), /数据已过期/);
  assert.doesNotMatch(text(), /offline/);
  await act(async () => renderer.unmount());
  renderer = null;
  assert.equal(timers.size, 0);
  assert.equal(visibility, null);
  document.visibilityState = "hidden";
  await act(async () => { renderer = TestRenderer.create(React.createElement(HoldingMonitorPanel)); });
  assert.equal(calls, 3);
  assert.match(text(), /等待监控数据/);
  assert.equal(signal.aborted, false);
} finally {
  if (renderer) await act(async () => renderer.unmount());
  Object.assign(globalThis, originals);
  rmSync(runtime, { force: true });
}
console.log("holding monitor panel: immediate fetch, visibility, cleanup, stale/error and 30-event limit passed");
