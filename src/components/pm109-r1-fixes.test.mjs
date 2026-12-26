import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
const directory = dirname(fileURLToPath(import.meta.url));
const rootDir = join(directory, "..", "..");

function moduleUrl(path, extra = "") {
  const output = ts.transpileModule(readFileSync(path, "utf8") + extra, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: path,
  }).outputText.replace(/from "([^"]+)"/g, (_, specifier) => {
    if (specifier.startsWith("./")) {
      for (const ext of ["", ".tsx", ".ts"]) {
        const target = join(dirname(path), specifier + ext);
        if (existsSync(target) && !target.endsWith("/")) return `from "${moduleUrl(target)}"`;
      }
    }
    if (specifier.startsWith("@/")) {
      const base = join(directory, "..", specifier.slice(2));
      for (const extension of [".ts", ".tsx"]) {
        if (existsSync(base + extension)) return `from "${moduleUrl(base + extension)}"`;
      }
    }
    return `from "${pathToFileURL(require.resolve(specifier)).href}"`;
  });
  return `data:text/javascript;base64,${Buffer.from(output).toString("base64")}`;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.children) return node.children.map(textOf).join("");
  return "";
}

test("R1-2: Home signal feed health state handles review cases a/b/c/d and grace-period expiry", async () => {
  const healthPath = join(rootDir, "src/lib/signal-feed-health.ts");
  assert.ok(existsSync(healthPath), "signal-feed-health.ts must exist to track TG and X errors separately");
  const health = await import(pathToFileURL(healthPath).href);
  const {
    createSignalFeedHealth,
    markStreamDisconnected,
    markStreamConnected,
    markRestSuccess,
    markRestFailure,
    evaluateSignalFeedHealth,
    STREAM_DISCONNECT_GRACE_MS,
    STREAM_STALE_TIMEOUT_MS,
  } = health;

  const t0 = 1_000_000;

  // Case a: normal server restart — both streams disconnect for 3.3s then reconnect -> NEVER shows error.
  let stateA = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateA = markStreamConnected(stateA, "telegram", t0);
  stateA = markStreamConnected(stateA, "x", t0);
  stateA = markStreamDisconnected(stateA, "telegram", t0 + 1000);
  stateA = markStreamDisconnected(stateA, "x", t0 + 1000);
  assert.equal(evaluateSignalFeedHealth(stateA, t0 + 4300).hasError, false, "case a: 3.3s restart must not flash error");
  stateA = markStreamConnected(stateA, "telegram", t0 + 4300);
  stateA = markStreamConnected(stateA, "x", t0 + 4300);
  assert.equal(evaluateSignalFeedHealth(stateA, t0 + 4300).hasError, false);

  // Case b: both streams disconnect & reconnect every 2s for 9s while REST is healthy -> NEVER flashes error.
  let stateB = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  for (let sec = 0; sec < 9; sec += 2) {
    stateB = markStreamDisconnected(stateB, "telegram", t0 + sec * 1000);
    stateB = markStreamDisconnected(stateB, "x", t0 + sec * 1000);
    assert.equal(evaluateSignalFeedHealth(stateB, t0 + sec * 1000 + 1000).hasError, false, `case b: disconnect at ${sec}s must not flash`);
    stateB = markStreamConnected(stateB, "telegram", t0 + (sec + 2) * 1000);
    stateB = markStreamConnected(stateB, "x", t0 + (sec + 2) * 1000);
  }

  // Case c: SSE cannot connect, REST is healthy; manual retry succeeds, 2.3s later SSE errors again -> NO red bar.
  let stateC = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateC = markStreamDisconnected(stateC, "telegram", t0);
  stateC = markStreamDisconnected(stateC, "x", t0);
  stateC = markRestSuccess(stateC, "telegram", t0 + 500);
  stateC = markRestSuccess(stateC, "x", t0 + 500);
  stateC = markStreamDisconnected(stateC, "telegram", t0 + 2800);
  stateC = markStreamDisconnected(stateC, "x", t0 + 2800);
  assert.equal(evaluateSignalFeedHealth(stateC, t0 + 2800).hasError, false, "case c: SSE error 2.3s after healthy REST must not turn red");
  // Even after grace elapses, as long as REST keeps succeeding before stale timeout, stays healthy.
  stateC = markRestSuccess(stateC, "telegram", t0 + STREAM_DISCONNECT_GRACE_MS);
  stateC = markRestSuccess(stateC, "x", t0 + STREAM_DISCONNECT_GRACE_MS);
  assert.equal(evaluateSignalFeedHealth(stateC, t0 + STREAM_DISCONNECT_GRACE_MS + 1000).hasError, false, "case c: healthy fallback REST stays non-error");

  // Case d: TG REST & stream both fail, X REST & stream succeed with 0 items -> TG error MUST persist!
  let stateD = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateD = markStreamDisconnected(stateD, "telegram", t0);
  stateD = markRestFailure(stateD, "telegram", "暂时无法更新，请检查网络后重试");
  stateD = markStreamConnected(stateD, "x", t0 + 100);
  stateD = markRestSuccess(stateD, "x", t0 + 100);
  const evalD = evaluateSignalFeedHealth(stateD, t0 + 200);
  assert.equal(evalD.hasError, true, "case d: TG failure must NOT be cleared by X success");
  assert.ok(evalD.telegramError, "case d: telegramError must be recorded independently");
  assert.equal(evalD.xError, null, "case d: xError must remain null");

  // True disconnect failure: stream stays disconnected AND no fresh read past stale timeout -> error!
  let stateE = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateE = markStreamDisconnected(stateE, "telegram", t0);
  assert.equal(evaluateSignalFeedHealth(stateE, t0 + STREAM_STALE_TIMEOUT_MS + 1000).hasError, true, "disconnected past stale timeout with no fresh read must show error");

  // UnifiedNewsPanel must wire signal-feed-health and never clear TG error when X succeeds.
  const panelSrc = readFileSync(join(rootDir, "src/components/unified-news-panel.tsx"), "utf8");
  assert.match(panelSrc, /signal-feed-health/, "UnifiedNewsPanel must use signal-feed-health");
  assert.doesNotMatch(panelSrc, /if \(!telegramStreamConnected\) \{\s*setFeedFetchError\(/, "must not immediately set error on single SSE onerror");
});

test("R1-5: HoldingPanel add-API dialog clears Key, Secret, and error on cancel/Esc/backdrop/close/save-success, preserves on save-failure", () => {
  const holdingSrc = readFileSync(join(rootDir, "src/components/holding-panel.tsx"), "utf8");
  assert.match(holdingSrc, /const closeApiDialog\s*=/, "HoldingPanel must define unified closeApiDialog helper");
  assert.match(holdingSrc, /closeApiDialog[\s\S]{0,220}setApiKey\(""\)/, "closeApiDialog must clear apiKey");
  assert.match(holdingSrc, /closeApiDialog[\s\S]{0,220}setApiSecret\(""\)/, "closeApiDialog must clear apiSecret");
  assert.match(holdingSrc, /closeApiDialog[\s\S]{0,220}setSaveError\(null\)/, "closeApiDialog must clear saveError");
  assert.doesNotMatch(holdingSrc, /onClick=\{\(\) => setApiDialogOpen\(false\)\}/, "close/cancel buttons must call closeApiDialog instead of raw setApiDialogOpen(false)");
  assert.doesNotMatch(holdingSrc, /if \(event\.key === "Escape"\) setApiDialogOpen\(false\)/, "Escape must call closeApiDialog instead of raw setApiDialogOpen(false)");
  assert.doesNotMatch(holdingSrc, /if \(event\.target === event\.currentTarget\) setApiDialogOpen\(false\)/, "backdrop click must call closeApiDialog instead of raw setApiDialogOpen(false)");
});

test("R1-nice-1 & R1-nice-4: AlphaSummaryCard clears old error on scope switch and times out hung GET reads", async () => {
  const { AlphaSummaryCard } = await import(moduleUrl(join(directory, "alpha-summary-card.tsx")));
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  let resolveSecond12h = null;
  let calls12h = 0;

  globalThis.window = {
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.fetch = (url, init) => {
    const u = String(url);
    if (u.includes("scope=12h")) {
      calls12h += 1;
      if (calls12h === 1) {
        return Promise.resolve({ ok: false, status: 503, json: async () => ({ error: "Service Unavailable" }) });
      }
      return new Promise((resolve, reject) => {
        resolveSecond12h = resolve;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        success: true, status: "empty", configured: true,
        period: { key: "signals-24h", scope: "24h", audience: "signals", inputBudgetVersion: 1, label: "最近 24 小时", startAt: "2026-12-25T00:00:00Z", endAt: "2026-12-26T00:00:00Z", timeZone: "Asia/Shanghai" },
        generatedAt: null, lastAttemptAt: null, model: "test", itemCount: 0,
        sourceCounts: { telegram: 0, x: 0 }, summary: null, error: null,
      }),
    });
  };

  let renderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { endpoint: "/api/signal-summary", readTimeoutMs: 120 }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    assert.match(textOf(renderer.toJSON()), /总结读取失败/, "initial 12h 503 shows failure");

    // Switch to 24h (succeeds)
    const btn24h = renderer.root.findAllByType("button").find(b => textOf(b.children).includes("24h"));
    assert.ok(btn24h);
    await act(async () => {
      btn24h.props.onClick();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 40));
    });
    assert.match(textOf(renderer.toJSON()), /暂无可总结/, "24h loads cleanly");

    // Switch back to 12h (hangs) — immediately during loading, stale 503 error must be cleared!
    const btn12h = renderer.root.findAllByType("button").find(b => textOf(b.children).includes("12h"));
    assert.ok(btn12h);
    await act(async () => {
      btn12h.props.onClick();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 20));
    });
    const loadingText = textOf(renderer.toJSON());
    assert.doesNotMatch(loadingText, /总结读取失败|HTTP 503/, "switching back to 12h must clear previous 503 error while loading");

    // Wait past readTimeoutMs (120ms) -> hung GET read must time out and display error!
    await act(async () => {
      await new Promise(r => setTimeout(r, 160));
    });
    const timedOutText = textOf(renderer.toJSON());
    assert.match(timedOutText, /超时|总结读取失败/, "hung summary GET must time out as read failure");
    assert.ok(resolveSecond12h);
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("R1-nice-1 & R1-nice-2: NewsTerminal clears old error on channel switch and never shows another channel's cached news offline", () => {
  const newsSrc = readFileSync(join(rootDir, "src/components/news-terminal.tsx"), "utf8");
  assert.match(newsSrc, /feedChannel/, "NewsTerminal must track which channel the cached feed belongs to");
  assert.match(newsSrc, /setFeedError\(null\)/, "NewsTerminal must clear old feedError when starting a new channel read");
  assert.match(newsSrc, /feedChannel === channel/, "NewsTerminal must gate cached feed display to the active channel");
});

test("R1-nice-4: fetchWithTimeout aborts hung requests and /settings uses timeout", async () => {
  const helper = await import(pathToFileURL(join(rootDir, "src/lib/friendly-fetch-error.ts")).href);
  assert.equal(typeof helper.fetchWithTimeout, "function", "friendly-fetch-error.ts must export fetchWithTimeout");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
  });
  try {
    await assert.rejects(
      () => helper.fetchWithTimeout("/api/settings", { timeoutMs: 40, timeoutMessage: "设置读取超时，请检查网络后重试" }),
      /设置读取超时/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const settingsSrc = readFileSync(join(rootDir, "src/app/settings/page.tsx"), "utf8");
  assert.match(settingsSrc, /fetchWithTimeout/, "settings page must use fetchWithTimeout for reading settings");
});
