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

test("R2-1: Live SSE ignores isolated REST errors until stream disconnects, without masking never-read failures", async () => {
  const healthPath = join(rootDir, "src/lib/signal-feed-health.ts");
  const {
    createSignalFeedHealth,
    markStreamDisconnected,
    markStreamConnected,
    markRestFailure,
    evaluateSignalFeedHealth,
  } = await import(pathToFileURL(healthPath).href);

  const t0 = 2_000_000;

  // 1) Both streams connected with data, then TG and X each fail REST once -> must NOT light up (even 5+ min later).
  let stateBoth = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateBoth = markStreamConnected(stateBoth, "telegram", t0, true);
  stateBoth = markStreamConnected(stateBoth, "x", t0, true);
  stateBoth = markRestFailure(stateBoth, "telegram", "暂时无法更新，请检查网络后重试");
  stateBoth = markRestFailure(stateBoth, "x", "暂时无法更新，请检查网络后重试");
  const evalBoth16s = evaluateSignalFeedHealth(stateBoth, t0 + 16_000);
  assert.equal(evalBoth16s.hasError, false, "live SSE + one-off TG/X REST failures must not show red bar");
  assert.equal(evalBoth16s.telegramError, null);
  assert.equal(evalBoth16s.xError, null);
  assert.equal(evaluateSignalFeedHealth(stateBoth, t0 + 314_000).hasError, false, "live SSE must remain green across quiet window");

  // 2) Both streams connected, only X fails REST once -> must NOT light up; once X stream disconnects -> lights up.
  let stateXOnly = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateXOnly = markStreamConnected(stateXOnly, "telegram", t0, true);
  stateXOnly = markStreamConnected(stateXOnly, "x", t0, true);
  stateXOnly = markRestFailure(stateXOnly, "x", "暂时无法更新，请检查网络后重试");
  assert.equal(evaluateSignalFeedHealth(stateXOnly, t0 + 16_000).hasError, false, "live SSE + X-only REST failure must not show red bar");
  stateXOnly = markStreamDisconnected(stateXOnly, "x", t0 + 20_000);
  const evalXDisconnected = evaluateSignalFeedHealth(stateXOnly, t0 + 20_000);
  assert.equal(evalXDisconnected.hasError, true, "once X stream disconnects, REST error must be adopted");
  assert.ok(evalXDisconnected.xError);
  assert.equal(evalXDisconnected.telegramError, null);

  // 3) Stream disconnected AND REST fails -> still lights up immediately.
  let stateDisconnected = createSignalFeedHealth({ xEnabled: true, nowMs: t0 });
  stateDisconnected = markStreamDisconnected(stateDisconnected, "telegram", t0);
  stateDisconnected = markRestFailure(stateDisconnected, "telegram", "暂时无法更新，请检查网络后重试");
  const evalDisc = evaluateSignalFeedHealth(stateDisconnected, t0 + 100);
  assert.equal(evalDisc.hasError, true, "disconnected stream + REST failure must still show error");
  assert.ok(evalDisc.telegramError);

  // 4) Never read data (lastReadOkAtMs === null) and stream just opened without data -> MUST report REST failure
  //    so empty homepage does not misreport a real failure as "暂无已采集信号".
  let stateNeverRead = createSignalFeedHealth({
    xEnabled: true,
    nowMs: t0,
    initialTelegramOk: false,
    initialXOk: false,
  });
  stateNeverRead = markStreamConnected(stateNeverRead, "telegram", t0 + 50, false);
  stateNeverRead = markStreamConnected(stateNeverRead, "x", t0 + 50, false);
  stateNeverRead = markRestFailure(stateNeverRead, "telegram", "暂时无法更新，请检查网络后重试");
  const evalNeverRead = evaluateSignalFeedHealth(stateNeverRead, t0 + 100);
  assert.equal(evalNeverRead.hasError, true, "never-read source with empty onopen stream must not hide real REST failure");
  assert.ok(evalNeverRead.telegramError);
  assert.equal(evalNeverRead.xError, null);

  // Once data arrives over SSE, error clears and subsequent isolated REST errors while connected stay quiet.
  stateNeverRead = markStreamConnected(stateNeverRead, "telegram", t0 + 200, true);
  assert.equal(evaluateSignalFeedHealth(stateNeverRead, t0 + 200).hasError, false);
  stateNeverRead = markRestFailure(stateNeverRead, "telegram", "暂时无法更新，请检查网络后重试");
  assert.equal(evaluateSignalFeedHealth(stateNeverRead, t0 + 16_000).hasError, false);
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

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const priors = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };

  const fakeSetTimeout = (fn, ms = 0, ...args) => {
    const id = nextId++;
    timers.set(id, { id, fn, args, dueAt: now + Math.max(0, Number(ms) || 0), interval: null });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const fakeSetInterval = (fn, ms = 0, ...args) => {
    const id = nextId++;
    const step = Math.max(1, Number(ms) || 1);
    timers.set(id, { id, fn, args, dueAt: now + step, interval: step });
    return id;
  };
  const fakeClearInterval = (id) => {
    timers.delete(id);
  };

  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearInterval;
  globalThis.window = {
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (ms) => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.dueAt <= target && (!earliest || timer.dueAt < earliest.dueAt || (timer.dueAt === earliest.dueAt && timer.id < earliest.id))) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      now = earliest.dueAt;
      if (earliest.interval !== null) {
        earliest.dueAt = now + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      await act(async () => {
        earliest.fn(...earliest.args);
        await flushMicrotasks();
      });
    }
    now = target;
    await act(async () => {
      await flushMicrotasks();
    });
  };

  return {
    advanceBy,
    schedule(ms, fn) {
      return fakeSetTimeout(fn, ms);
    },
    restore() {
      Object.assign(globalThis, priors);
    },
  };
}

function makeSummaryResponse(scope, headline) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      status: "generated",
      configured: true,
      period: {
        key: `signals-${scope}`,
        scope,
        audience: "signals",
        inputBudgetVersion: 1,
        label: scope === "today" ? "最近 24 小时" : "最近 12 小时",
        startAt: "2026-12-25T00:00:00Z",
        endAt: "2026-12-26T00:00:00Z",
        timeZone: "Asia/Shanghai",
      },
      generatedAt: "2026-12-26T04:00:00Z",
      lastAttemptAt: "2026-12-26T04:00:00Z",
      model: "test-model",
      itemCount: 3,
      sourceCounts: { telegram: 2, x: 1 },
      summary: {
        headline,
        stocks: [],
        crypto: [],
      },
      error: null,
    }),
  };
}

test("R2-2: AlphaSummaryCard allows 20s/40s reads, times out at 90s without blaming network, and ignores late responses after scope switch", async () => {
  const { AlphaSummaryCard } = await import(moduleUrl(join(directory, "alpha-summary-card.tsx")));

  // 1) 20s and 40s delayed responses both render normally under default 90s timeout.
  for (const delayMs of [20_000, 40_000]) {
    const clock = createFakeClock();
    const headline = `${delayMs / 1000}秒后正常返回的总结`;
    globalThis.fetch = (_url, init) =>
      new Promise((resolve, reject) => {
        const timerId = clock.schedule(delayMs, () => resolve(makeSummaryResponse("12h", headline)));
        init?.signal?.addEventListener(
          "abort",
          () => {
            globalThis.clearTimeout(timerId);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });

    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { endpoint: "/api/signal-summary" }));
      });
      await clock.advanceBy(0);
      await clock.advanceBy(delayMs - 1);
      assert.doesNotMatch(textOf(renderer.toJSON()), /总结读取失败|还没读取到/, `must stay loading just before ${delayMs}ms`);
      await clock.advanceBy(1);
      const rendered = textOf(renderer.toJSON());
      assert.match(rendered, new RegExp(headline), `must display summary after ${delayMs}ms`);
      assert.doesNotMatch(rendered, /总结读取失败/, `must not show read failure after ${delayMs}ms`);
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
      clock.restore();
    }
  }

  // 2) Hung response does not fail before 90s, fails at 90s with wording that does not blame network.
  {
    const clock = createFakeClock();
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });

    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { endpoint: "/api/signal-summary" }));
      });
      await clock.advanceBy(0);
      await clock.advanceBy(89_000);
      assert.doesNotMatch(textOf(renderer.toJSON()), /总结读取失败|还没读取到/, "hung request must not time out before 90s");
      await clock.advanceBy(1_000);
      const timedOutText = textOf(renderer.toJSON());
      assert.match(timedOutText, /总结读取失败/, "hung request must show read failure at 90s");
      assert.match(timedOutText, /总结还没读取到，请稍后重新读取/, "timeout message must guide retry without blaming network");
      assert.doesNotMatch(timedOutText, /网络/, "timeout copy must not blame network");
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
      clock.restore();
    }
  }

  // 3) Switching scope while an earlier request is in flight: late response from old scope never overwrites new scope.
  {
    const clock = createFakeClock();
    let resolveLate12h = null;
    let signal12hAborted = false;
    globalThis.fetch = (url, init) => {
      const u = String(url);
      if (u.includes("scope=12h")) {
        init?.signal?.addEventListener("abort", () => {
          signal12hAborted = true;
        }, { once: true });
        // Intentionally ignore abort so the old promise settles late after the user switched to 24h.
        return new Promise((resolve) => {
          resolveLate12h = resolve;
        });
      }
      return new Promise((resolve, reject) => {
        const timerId = clock.schedule(2_000, () => resolve(makeSummaryResponse("today", "24小时最新总结")));
        init?.signal?.addEventListener(
          "abort",
          () => {
            globalThis.clearTimeout(timerId);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };

    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { endpoint: "/api/signal-summary" }));
      });
      await clock.advanceBy(0);
      assert.ok(resolveLate12h, "initial 12h request must be in flight");

      // Switch to 24h after 1s and let 24h finish at 3s.
      await clock.advanceBy(1_000);
      const btn24h = renderer.root.findAllByType("button").find((b) => textOf(b.children).includes("24h"));
      assert.ok(btn24h);
      await act(async () => {
        btn24h.props.onClick();
      });
      assert.equal(signal12hAborted, true, "switching scope must abort previous 12h request");
      await clock.advanceBy(0);
      await clock.advanceBy(2_000);
      assert.match(textOf(renderer.toJSON()), /24小时最新总结/, "24h summary must render");

      // Now let the old 12h request arrive late at 25s -> must NOT overwrite 24h!
      await clock.advanceBy(22_000);
      await act(async () => {
        resolveLate12h(makeSummaryResponse("12h", "迟到的12小时旧总结"));
      });
      await clock.advanceBy(0);
      const afterLate = textOf(renderer.toJSON());
      assert.match(afterLate, /24小时最新总结/, "24h summary must remain visible after late 12h response");
      assert.doesNotMatch(afterLate, /迟到的12小时旧总结/, "late 12h response must never overwrite active 24h scope");
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
      clock.restore();
    }
  }
});
