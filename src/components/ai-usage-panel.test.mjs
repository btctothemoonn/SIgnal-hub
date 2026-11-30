import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

const source = readFileSync(new URL("./ai-usage-panel.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const component = {};
new Function("exports", "require", outputText)(component, createRequire(import.meta.url));

const legacy = { calls: 1, errors: 0, tokenSamples: 0, inputTokens: null, outputTokens: null, totalTokens: null, avgDurationMs: null };
const totals = { calls: 1, errors: 1, tokenSamples: 1, inputTokens: 12, outputTokens: 0, totalTokens: 12, avgDurationMs: 120 };
const originalFetch = globalThis.fetch;
let view;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
try {
  globalThis.fetch = async () => Response.json({
    totals, byDay: [{ ...legacy, day: "2026-10-29" }],
    byProvider: [{ ...totals, providerId: "minimax", model: "MiniMax-M3" }],
  });
  await act(async () => { view = TestRenderer.create(React.createElement(component.AiUsagePanel)); });
  const content = JSON.stringify(view.toJSON());
  assert.match(content, /1 成功 \/ 1 失败 · Token 12（输入 12 \/ 输出 0）· 平均耗时 120 ms/);
  assert.match(content, /Token 未记录（输入 未记录 \/ 输出 未记录）· 平均耗时 未记录/);
  assert.match(content, /MiniMax-M3/);
} finally {
  await act(async () => view?.unmount());
  globalThis.fetch = originalFetch;
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
}
console.log("ok - AI usage panel renders reported, zero and unknown metrics");
