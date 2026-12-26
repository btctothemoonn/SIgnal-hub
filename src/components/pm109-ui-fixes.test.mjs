import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

test("PM109-01: /settings handles network failure, stops loading, avoids fake empty list, lets health tab open, retries GET only", () => {
  const settingsSrc = readFileSync(join(rootDir, "src/app/settings/page.tsx"), "utf8");
  assert.match(settingsSrc, /try\s*\{[\s\S]*?fetch(?:WithTimeout)?\("\/api\/settings"[\s\S]*?\}\s*catch/, "fetchSettings must catch network/parse failures");
  assert.match(settingsSrc, /finally\s*\{[\s\S]*?setLoading\(false\)/, "initial load must always end loading in finally");
  assert.match(settingsSrc, /重试读取/, "settings error state must provide a read-only retry button");
  assert.match(settingsSrc, /activeKind === "health"[\s\S]*?loading\s*\?/, "health tab must not be blocked behind settings loading state");
});

test("PM109-03: /holding add-API dialog renders above bottom nav, caps height to dvh, scrolls body, pins footer", () => {
  const holdingSrc = readFileSync(join(rootDir, "src/components/holding-panel.tsx"), "utf8");
  assert.match(holdingSrc, /z-\[(?:80|90|100)\]/, "dialog must sit above mobile bottom nav (z-50)");
  assert.match(holdingSrc, /max-h-\[calc\(100dvh-/, "dialog form must cap height to visible viewport (dvh)");
  assert.match(holdingSrc, /overflow-y-auto/, "dialog body must scroll independently in short viewports");
  assert.match(holdingSrc, /data-holding-api-dialog-footer/, "dialog footer with Cancel/Save must be pinned with shrink-0");
});

test("PM109-05: AlphaSummaryCard distinguishes fetch failure from loading and retries via GET (not POST)", async () => {
  const { AlphaSummaryCard } = await import(moduleUrl(join(directory, "alpha-summary-card.tsx")));
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const calls = [];
  let shouldFail = true;
  globalThis.window = {
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    if (shouldFail) throw new TypeError("Failed to fetch");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true, status: "empty", configured: true,
        period: { key: "signals-12h", scope: "12h", audience: "signals", inputBudgetVersion: 1, label: "最近 12 小时", startAt: "2026-12-26T00:00:00Z", endAt: "2026-12-26T12:00:00Z", timeZone: "Asia/Shanghai" },
        generatedAt: null, lastAttemptAt: null, model: "test", itemCount: 0,
        sourceCounts: { telegram: 0, x: 0 }, summary: null, error: null,
      }),
    };
  };
  let renderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { endpoint: "/api/signal-summary" }));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    const failedText = textOf(renderer.toJSON());
    assert.doesNotMatch(failedText, /正在读取总结与样本信息|正在读取本地缓存/, "must not stay stuck in loading after network failure");
    assert.match(failedText, /读取失败/, "must clearly indicate read failure");
    assert.doesNotMatch(failedText, /Failed to fetch/, "must not expose raw English error");

    const retryBtn = renderer.root.findAllByType("button").find(btn => textOf(btn.children).includes("重新读取"));
    assert.ok(retryBtn, "must provide a read-only 重新读取 button");
    shouldFail = false;
    await act(async () => {
      retryBtn.props.onClick();
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    assert.deepEqual(calls.map(c => c.method), ["GET", "GET"], "retry must use GET only and never trigger POST generation");
    const emptyText = textOf(renderer.toJSON());
    assert.match(emptyText, /暂无可总结的消息|当前周期还没有可总结的消息/, "after GET succeeds with empty status, shows true empty state");
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("PM109-06: /news distinguishes 503/network failure from unconfigured collector and offers read-only retry", () => {
  const newsSrc = readFileSync(join(rootDir, "src/components/news-terminal.tsx"), "utf8");
  assert.match(newsSrc, /feedError && !(?:visibleFeed|feed)/, "initial news load failure must be handled separately from empty/disabled");
  assert.match(newsSrc, /新闻读取失败/, "initial news error must clearly say 新闻读取失败");
  assert.match(newsSrc, /重试读取/, "news error must offer read-only retry");
  assert.match(newsSrc, /(?:visibleFeed|feed)\?\.status\.enabled === false/, "only show 采集待启用 when server explicitly reports enabled === false");
});

test("PM109-07: /news channel bell button is not crushed by mobile tab padding and has adequate tap target", () => {
  const css = readFileSync(join(rootDir, "src/components/news-terminal.module.css"), "utf8");
  assert.doesNotMatch(css, /\.channelTabs button\s*\{\s*padding:\s*6px 10px;/, "mobile padding rule must target role=tab only, not bell buttons");
  assert.match(css, /\.channelTabs button\[role="tab"\]/, "mobile padding must apply only to text tab buttons");
  assert.match(css, /\.channelSoundButton[\s\S]*?(?:min-width:\s*3[02]px|width:\s*3[02]px)/, "bell button must be at least 30-32px wide");
});

test("PM109-09: DailyBriefPanel formats update time in fixed Asia/Shanghai (UTC+8) to prevent React 418", async () => {
  const briefSrc = readFileSync(join(rootDir, "src/components/daily-brief-panel.tsx"), "utf8");
  assert.match(briefSrc, /timeZone:\s*["']Asia\/Shanghai["']/, "formatTime must pin Asia/Shanghai timezone");
  assert.match(briefSrc, /UTC\+8/, "update time display must explicitly label UTC+8");

  const { DailyBriefPanel } = await import(moduleUrl(join(directory, "daily-brief-panel.tsx")));
  const html = renderToStaticMarkup(React.createElement(DailyBriefPanel, {
    initialSnapshot: {
      success: true,
      status: "cached",
      configured: true,
      period: { dateKey: "2026-12-26", label: "2026-12-26 简报", timeZone: "Asia/Shanghai" },
      generatedAt: "2026-12-26T05:05:00.000Z", // 13:05 Asia/Shanghai, 00:05 America/New_York
      model: "gemini",
      sourceCounts: { Reuters: 3 },
      brief: { title: "测试简报", marketPulse: "平稳", watchVariables: [], priorityLine: "", items: [] },
      error: null,
    },
    initialHistory: [],
  }));
  assert.match(html, /12\/26 13:05\s*UTC\+8/, "must render 13:05 UTC+8 regardless of server/local timezone");
});

test("PM109-13: Home source label removes opacity-50 and copy/link buttons have >=32px hit targets", () => {
  const homeSrc = readFileSync(join(rootDir, "src/components/unified-news-panel.tsx"), "utf8");
  assert.doesNotMatch(homeSrc, /text-\[11px\] uppercase opacity-50/, "source label must not apply secondary opacity-50 over text-muted");
  assert.match(homeSrc, /CopyButton[\s\S]{0,600}min-h-8 min-w-8/, "home CopyButton must be at least 32x32");
  const newsCss = readFileSync(join(rootDir, "src/components/news-terminal.module.css"), "utf8");
  assert.match(newsCss, /\.newsActions button\s*\{[^}]*min-width:\s*32px[^}]*min-height:\s*32px/s, "news copy button must be at least 32x32");
});

test("PM109-14: SignalScorecard reports refresh failure while preserving previous data and last success time", async () => {
  const { SignalScorecard } = await import(moduleUrl(join(directory, "signal-scorecard.tsx")));
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalSelf = globalThis.self;
  globalThis.window = {
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
  };
  globalThis.self = globalThis.window;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: "Service Unavailable" }) });
  let renderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(SignalScorecard, {
        initialData: {
          generatedAt: "2026-12-26T05:00:00.000Z",
          startedAt: Date.parse("2026-12-03T00:00:00.000Z"),
          snapshot: {
            computedAt: "2026-12-26T04:00:00.000Z",
            startedAt: Date.parse("2026-12-03T00:00:00.000Z"),
            feePct: 0.1,
            minTrades: 20,
            total: 1,
            groups: { all: [], recent: [] },
            entries: [],
          },
        },
      }));
    });
    const refreshBtn = renderer.root.findAllByType("button").find(btn => btn.props["aria-label"] === "刷新记分卡");
    assert.ok(refreshBtn);
    await act(async () => {
      await refreshBtn.props.onClick();
    });
    const text = textOf(renderer.toJSON());
    assert.match(text, /刷新失败，仍显示上次结果/, "must show failure banner while keeping old scorecard snapshot");
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    globalThis.self = originalSelf;
  }
});

test("PM109-15: Home Hynix curve & feed never leak raw 'Failed to fetch' and distinguish fetch error from empty feed", async () => {
  const { friendlyFetchError } = await import("../lib/friendly-fetch-error.ts");
  assert.equal(friendlyFetchError(new TypeError("Failed to fetch")), "暂时无法更新，请检查网络后重试");
  assert.equal(friendlyFetchError("fetch failed"), "暂时无法更新，请检查网络后重试");
  assert.equal(friendlyFetchError("Load failed"), "暂时无法更新，请检查网络后重试");
  assert.equal(friendlyFetchError("hynix premium HTTP 503"), "暂时无法更新，请检查网络后重试");
  assert.equal(friendlyFetchError("服务器维护中"), "服务器维护中");

  const hynixSrc = readFileSync(join(rootDir, "src/components/stocks-hynix-premium-curve.tsx"), "utf8");
  assert.doesNotMatch(hynixSrc, /\/fetch failed\/i/, "must use unified friendly fetch error mapping instead of narrow /fetch failed/i");
  assert.match(hynixSrc, /暂时无法更新/, "must show friendly Chinese update failure wording");
  const homeSrc = readFileSync(join(rootDir, "src/components/unified-news-panel.tsx"), "utf8");
  assert.match(homeSrc, /暂时无法读取信号列表|暂时无法更新/, "home feed must report fetch failure instead of pretending empty");
  assert.match(homeSrc, /重新读取/, "home feed failure must offer read-only retry");
});
