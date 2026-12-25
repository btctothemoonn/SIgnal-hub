import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load } from "cheerio";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
const directory = dirname(fileURLToPath(import.meta.url));

function moduleUrl(path, extra = "") {
  const output = ts.transpileModule(readFileSync(path, "utf8") + extra, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: path,
  }).outputText.replace(/from "([^"]+)"/g, (_, specifier) => {
    if (specifier.startsWith("./")) {
      const target = join(dirname(path), specifier + (specifier.endsWith(".tsx") ? "" : ".tsx"));
      if (existsSync(target)) return `from "${moduleUrl(target)}"`;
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

const { AlphaSummaryCard, AlphaSummaryScopeResult, formatSummaryHeadlineLines } = await import(moduleUrl(
  join(directory, "alpha-summary-card.tsx"), "\nexport { AlphaSummaryScopeResult };\n",
));
const { SignalSummaryEvents } = await import(moduleUrl(join(directory, "signal-summary-events.tsx")));

function event(overrides = {}) {
  return {
    title: "协议升级进入测试阶段",
    change: "维护者披露公开测试网的启动日期。",
    whyTrack: "测试结果将影响正式升级节奏。",
    evidenceType: "reported",
    watch: ["观察测试网启动公告与首批运行记录。"],
    invalidate: ["若团队撤回日程，停止跟踪当前窗口。"],
    sourceIds: ["tg-1"],
    sources: [{ id: "tg-1", source: "Telegram", author: "研究频道", createdAt: "2026-10-01T03:00:00Z", link: "https://t.me/research/123" }],
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    success: true, status: "generated", configured: true,
    period: { key: "signals-12h", scope: "12h", audience: "signals", inputBudgetVersion: 1, label: "最近 12 小时", startAt: "2026-10-01T00:00:00Z", endAt: "2026-10-01T12:00:00Z", timeZone: "Asia/Shanghai" },
    generatedAt: "2026-10-01T04:15:00Z", lastAttemptAt: "2026-10-02T01:20:00Z", model: "test-model",
    itemCount: 2, sourceCounts: { telegram: 1, x: 1 },
    coverage: { candidateCount: 50, selectedCount: 2, startAt: "2026-10-01T03:00:00Z", endAt: "2026-10-01T04:00:00Z" },
    summary: {
      headline: "市场观点集中在算力与加密资产。",
      consensus: ["旧版共识"], watchlist: ["旧版列表"], risks: ["旧版风险"],
      authors: [{ name: "研究频道", sourceCount: 2, coreView: "仍需等待正式公告", alpha: ["公告决定后续节奏"], watch: ["公开测试"] }], events: [event()],
      stocks: [
        { target: "NVDA", opinions: [{ author: "@alice", view: "看好算力需求。" }, { author: "@bob", view: "估值仍需观察。" }] },
        { target: "TSLA", opinions: [{ author: "@alice", view: "等待交付数据。" }] },
      ],
      crypto: [{ target: "BTC", opinions: [{ author: "@carol", view: "关注资金流入。" }] }],
    },
    error: null,
    ...overrides,
  };
}

function markup(value, audience = "signals") {
  return renderToStaticMarkup(React.createElement(AlphaSummaryScopeResult, { audience, compact: true, scope: "12h", snapshot: value, manualMessage: null }));
}

function eventsMarkup(value) {
  return renderToStaticMarkup(React.createElement(SignalSummaryEvents, {
    events: value.summary.events, history: value.summary.eventHistory, timeZone: value.period.timeZone,
  }));
}

function tracking(state, id, overrides = {}) {
  return {
    id, state, firstSeenAt: "2026-10-01T03:00:00Z", lastSeenAt: "2026-10-02T04:00:00Z",
    lastChangedAt: "2026-10-02T04:00:00Z", previousGeneratedAt: "2026-10-01T04:15:00Z",
    newSourceIds: [], note: "本轮没有可核实的新进展，继续观察。", ...overrides,
  };
}

test("Signal continuity displays changed events first and retains each event's stable identity", () => {
  const value = snapshot();
  value.summary.events = [
    event({ title: "持续观察的旧事件", tracking: tracking("continuing", "event-old") }),
    event({ title: "本轮新增事件", tracking: tracking("new", "event-new") }),
    event({ title: "有进展的旧事件", tracking: tracking("updated", "event-updated") }),
    event({ title: "被来源撤回的事件", tracking: tracking("invalidated", "event-invalid", { note: "团队撤回了原定计划。" }) }),
  ];
  const html = eventsMarkup(value);
  for (const state of ["新增", "有新进展", "继续观察", "失效"]) assert.ok(html.includes(state), state);
  assert.ok(html.indexOf("本轮新增事件") < html.indexOf("持续观察的旧事件"));
  assert.ok(html.indexOf("有进展的旧事件") < html.indexOf("持续观察的旧事件"));
  assert.ok(html.indexOf("被来源撤回的事件") < html.indexOf("持续观察的旧事件"));
  assert.match(html, /data-signal-event-id="event-updated"/);
  assert.match(html, /团队撤回了原定计划/);
  assert.match(html, /首次跟踪[：:]\s*2026\/10\/01 11:00/);
});

test("Signal progress distinguishes newly cited originals while keeping earlier evidence", () => {
  const value = snapshot();
  value.summary.events = [event({
    tracking: tracking("updated", "event-upgrade", { newSourceIds: ["x-new"], note: "团队发布了首轮测试结果。" }),
    sourceIds: ["tg-1", "x-new"],
    sources: [
      event().sources[0],
      { id: "x-new", source: "X", author: "@maintainer", createdAt: "2026-10-02T03:00:00Z", link: "https://x.com/maintainer/status/456" },
    ],
  })];
  const html = eventsMarkup(value);
  assert.match(html, /团队发布了首轮测试结果/);
  assert.match(html, /href="https:\/\/t\.me\/research\/123"/);
  assert.match(html, /href="https:\/\/x\.com\/maintainer\/status\/456"/);
  assert.equal((html.match(/data-signal-new-evidence/g) ?? []).length, 1);
});

test("Signal events omitted from the current selection remain accessible as history without being labelled invalidated", () => {
  const value = snapshot();
  value.summary.events = [event({ title: "当前事件", tracking: tracking("new", "active") })];
  value.summary.eventHistory = [
    value.summary.events[0],
    event({ title: "此前仍在观察的事件", tracking: tracking("continuing", "history") }),
  ];
  const html = eventsMarkup(value);
  assert.match(html, /data-signal-event-history/);
  assert.match(html, /此前仍在观察的事件/);
  assert.equal((html.match(/data-signal-event-id="active"/g) ?? []).length, 1);
  const history = html.slice(html.indexOf("data-signal-event-history"));
  assert.doesNotMatch(history, /失效|<details[^>]*\sopen(?:=|>)/);
});

test("Signal events show their evidence class, observation conditions, and original sources", () => {
  const html = eventsMarkup(snapshot());
  assert.match(html, /协议升级进入测试阶段/);
  assert.match(html, /维护者披露公开测试网/);
  assert.match(html, /测试结果将影响正式升级节奏/);
  assert.match(html, /来源陈述/);
  assert.match(html, /观察测试网启动公告/);
  assert.match(html, /若团队撤回日程/);
  assert.match(html, /href="https:\/\/t\.me\/research\/123"/);
  assert.match(html, /Telegram/);
  assert.match(html, /研究频道/);
  assert.match(html, /2026\/10\/01 11:00/);
  assert.doesNotMatch(html, /旧版共识|旧版列表|旧版风险/);
  assert.doesNotMatch(html, /<details[^>]*\sopen(?:=|>)/);
});

test("Signal event classes distinguish author opinion and AI inference from reported statements", () => {
  const value = snapshot();
  value.summary.events = [event({ title: "作者预测", evidenceType: "opinion" }), event({ title: "推断候选", evidenceType: "inference" })];
  const html = eventsMarkup(value);
  assert.match(html, /作者观点/);
  assert.match(html, /AI 推断/);
  assert.doesNotMatch(html, /已核实|已证实/);
});

test("Signal tracking cards never exceed five events", () => {
  const value = snapshot();
  value.summary.events = Array.from({ length: 7 }, (_, index) => event({ title: `跟踪事件 ${index + 1}` }));
  const html = eventsMarkup(value);
  assert.match(html, /跟踪事件 5/);
  assert.doesNotMatch(html, /跟踪事件 6|跟踪事件 7/);
});

test("Legacy summaries keep their headline and honestly disclose missing target classifications", () => {
  const value = snapshot();
  delete value.summary.stocks;
  delete value.summary.crypto;
  for (const audience of ["signals"]) {
    const html = markup(value, audience);
    assert.match(html, /市场观点集中在算力与加密资产/);
    assert.match(html, /旧版总结正在更新标的分类/);
    assert.doesNotMatch(html, /本期暂无相关标的观点|旧版共识|旧版列表|旧版风险|仍需等待正式公告|协议升级进入测试阶段/);
  }
});

test("Initial summary loading never claims that there are no target opinions", () => {
  const initial = markup(null);
  assert.match(initial, /读取|加载/);
  assert.doesNotMatch(initial, /本期暂无相关标的观点|旧版总结正在更新标的分类/);
});

test("New summaries with empty categories report the absence of target opinions", () => {
  const value = snapshot();
  value.summary.stocks = [];
  value.summary.crypto = [];
  const html = markup(value);
  assert.equal((html.match(/本期暂无相关标的观点/g) ?? []).length, 2);
  assert.doesNotMatch(html, /旧版总结正在更新标的分类|暂无值得跟踪的事件/);
});

test("An absent category remains pending even when the other category is explicitly empty", () => {
  const value = snapshot();
  delete value.summary.stocks;
  value.summary.crypto = [];
  const html = markup(value);
  const stocks = html.match(/<section[^>]*aria-label="股票"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  const crypto = html.match(/<section[^>]*aria-label="币圈"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(stocks, "stocks category should be visible");
  assert.ok(crypto, "crypto category should be visible");
  assert.match(stocks, /旧版总结正在更新标的分类/);
  assert.doesNotMatch(stocks, /本期暂无相关标的观点/);
  assert.match(crypto, /本期暂无相关标的观点/);
});

test("Signal unknown successful generation time is labelled honestly", () => {
  const html = markup(snapshot({ generatedAt: null, status: "error", success: false, error: "模型超时" }));
  const fields = load(html)("[data-signal-summary-freshness] dl").text();
  assert.match(fields, /上次成功生成[：:]\s*未知/);
  assert.match(fields, /本次尝试[：:]\s*2026\/10\/02 09:20/);
});

test("Signal freshness distinguishes missing coverage from an empty sample", () => {
  const legacy = load(markup(snapshot({ coverage: null })));
  assert.equal(legacy("dl dd").last().text(), "2 条 · 实际消息时间范围未知");
  const empty = load(markup(snapshot({
    status: "empty", generatedAt: null, summary: null, itemCount: 0,
    coverage: { candidateCount: 0, selectedCount: 0, startAt: null, endAt: null },
  })));
  assert.deepEqual(empty("dl dd").toArray().map((field) => empty(field).text()), [
    "暂无", "0 条 / 候选 0 条", "暂无消息时间范围",
  ]);
});

test("Summary headline renders as readable body paragraphs for both long cached paragraphs and structured multi-line output", () => {
  assert.deepEqual(formatSummaryHeadlineLines("算力需求与加密资产观点继续分化。"), ["算力需求与加密资产观点继续分化。"]);

  const longCached =
    "最近12小时内，市场关注点主要集中在加密货币的板块轮动、衍生品清算以及AI与半导体产业链的宏观进展上。" +
    "AI方面，媒体报道日本芯片厂扩产因基建与劳动力短缺放缓，同时Omdia大幅上调2027年DRAM价格与收入预测；AI应用端与硬件融合持续受到讨论。" +
    "币圈方面，ENA因Aurther Hayes喊单热度回升，HYPE、UNI、ETH等标的出现大额质押赎回、投降式抛售与机构大户建仓多空操作。";
  const splitCached = formatSummaryHeadlineLines(longCached);
  assert.equal(splitCached.length, 3);
  assert.equal(splitCached.join(""), longCached);

  const cachedDoc = load(markup(snapshot({ summary: { ...snapshot().summary, headline: longCached } })));
  assert.equal(cachedDoc('section[aria-label="总结"] h2').text(), "总结");
  assert.equal(cachedDoc("[data-signal-summary-headline] p").length, 3);
  assert.equal(cachedDoc("[data-signal-summary-headline]").text(), longCached);
  assert.doesNotMatch(cachedDoc("[data-signal-summary-headline]").html() ?? "", /text-lg|text-xl|text-2xl|<h2/);

  const structured = "市场聚焦AI半导体产业链分化与加密板块轮动。\n股票/AI：日本芯片厂扩产放缓，Omdia上调2027年DRAM预测。\n币圈：ENA热度回升，HYPE、UNI、ETH出现大额赎回与多空建仓。";
  const structuredDoc = load(markup(snapshot({ summary: { ...snapshot().summary, headline: structured } })));
  const paragraphs = structuredDoc("[data-signal-summary-headline] p").toArray().map((el) => structuredDoc(el).text());
  assert.deepEqual(paragraphs, [
    "市场聚焦AI半导体产业链分化与加密板块轮动。",
    "股票/AI：日本芯片厂扩产放缓，Omdia上调2027年DRAM预测。",
    "币圈：ENA热度回升，HYPE、UNI、ETH出现大额赎回与多空建仓。",
  ]);
  const labels = structuredDoc("[data-signal-summary-headline] p span.font-semibold").toArray().map((el) => structuredDoc(el).text());
  assert.deepEqual(labels, ["股票/AI：", "币圈："]);
});

for (const audience of ["signals"]) {
  test(`${audience} presents a single summary followed by target-grouped stock and crypto opinions`, () => {
    const html = markup(snapshot(), audience);
    assert.equal((html.match(/市场观点集中在算力与加密资产/g) ?? []).length, 1);
    assert.match(html, /总结/);
    const stocks = html.match(/<section[^>]*aria-label="股票"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    const crypto = html.match(/<section[^>]*aria-label="币圈"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(stocks, "stocks category should be visible");
    assert.ok(crypto, "crypto category should be visible");
    assert.match(stocks, /NVDA[\s\S]*@alice[\s\S]*看好算力需求[\s\S]*@bob[\s\S]*估值仍需观察/);
    assert.match(stocks, /TSLA[\s\S]*@alice[\s\S]*等待交付数据/);
    assert.doesNotMatch(stocks, /BTC|关注资金流入/);
    assert.match(crypto, /BTC[\s\S]*@carol[\s\S]*关注资金流入/);
    assert.doesNotMatch(crypto, /NVDA|TSLA|看好算力需求/);
    assert.doesNotMatch(html, /核心共识|Watchlist|旧版共识|旧版列表|旧版风险|来源观点|仍需等待正式公告|协议升级进入测试阶段|<details/);
    if (audience === "signals") assert.match(html, /上次成功生成/);
    else assert.doesNotMatch(html, /上次成功生成|本次尝试/);
  });
}

function fakePage(responses) {
  const priors = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
  const timers = new Map();
  const listeners = new Set();
  const page = { calls: 0, listeners, timers, document: { visibilityState: "visible" } };
  let nextId = 0;
  const add = (fn, ms) => { nextId += 1; timers.set(nextId, { fn, ms }); return nextId; };
  globalThis.window = { setTimeout: add, setInterval: add, clearTimeout: (id) => timers.delete(id), clearInterval: (id) => timers.delete(id) };
  page.document.addEventListener = (name, fn) => { if (name === "visibilitychange") listeners.add(fn); };
  page.document.removeEventListener = (_, fn) => listeners.delete(fn);
  globalThis.document = page.document;
  globalThis.fetch = async () => { page.calls += 1; return { json: responses }; };
  page.waiting = (ms) => [...timers.values()].filter((timer) => timer.ms === ms).length;
  page.fire = async (ms, keep = false) => {
    const found = [...timers].find(([, timer]) => timer.ms === ms);
    assert.ok(found, `a ${ms} ms timer is waiting`);
    if (!keep) timers.delete(found[0]);
    await act(async () => { found[1].fn(); });
  };
  page.show = async (visibilityState) => {
    page.document.visibilityState = visibilityState;
    await act(async () => { listeners.forEach((fn) => fn()); });
  };
  page.restore = () => { Object.assign(globalThis, priors); };
  return page;
}
const RECHECK = 45_000;
const pollMsOf = (page) => [...page.timers.values()].find((timer) => timer.ms > RECHECK).ms;

test("A refreshing summary is fetched once more after 45 s, never in a chain, and not while the page is hidden", async () => {
  const page = fakePage(async () => snapshot({ refreshing: true }));
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { audience: "signals" })); });
    const pollMs = pollMsOf(page);
    await page.fire(0);
    assert.equal(page.calls, 1);
    assert.equal(page.waiting(RECHECK), 1);
    await page.fire(RECHECK);
    assert.equal(page.calls, 2);
    assert.equal(page.waiting(RECHECK), 0, "a second refreshing answer starts no further recheck");

    await page.fire(pollMs, true);
    assert.equal(page.calls, 3);
    await page.show("hidden");
    await page.fire(RECHECK);
    assert.equal(page.calls, 3, "a hidden page skips the recheck");
    await page.show("visible");
    assert.equal(page.calls, 4, "the skipped recheck runs once when the page is visible again");
    assert.equal(page.waiting(RECHECK), 0);
    await page.show("hidden");
    await page.show("visible");
    assert.equal(page.calls, 4, "nothing was skipped, so nothing is fetched");

    await page.show("hidden");
    for (let i = 0; i < 3; i += 1) await page.fire(pollMs, true);
    assert.equal(page.calls, 4, "a hidden page does not poll");
    await page.show("visible");
    assert.equal(page.calls, 5, "several skipped polls are caught up with one request");
    await act(async () => { renderer.unmount(); });
    renderer = null;
    assert.equal(page.timers.size, 0);
    assert.equal(page.listeners.size, 0);
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    page.restore();
  }
});

test("Leaving the page while the answer is being read leaves no recheck timer behind", async () => {
  let leave;
  // The snapshot is already accepted when the component goes away: cleanup runs before load() resumes.
  const page = fakePage(async () => ({ ...snapshot(), get refreshing() { leave(); return true; } }));
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { audience: "signals" })); });
    leave = () => { leave = () => {}; renderer.unmount(); };
    await page.fire(0);
    assert.equal(page.calls, 1);
    assert.equal(page.listeners.size, 0, "unmounted");
    assert.equal(page.timers.size, 0, "no timer is left after unmount");
  } finally { page.restore(); }
});

test("Signal retained-summary errors and real sample coverage stay visible with header metadata hidden", async () => {
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  const priorFetch = globalThis.fetch;
  const timers = [];
  globalThis.window = { setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval() { return 99; }, clearInterval() {} };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
  globalThis.fetch = async () => ({ json: async () => snapshot({ status: "error", success: false, error: "模型超时" }) });
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { audience: "signals", showHeaderMeta: false })); });
    await act(async () => { timers.shift()(); });
    const text = (node) => typeof node === "string" ? node : node?.children?.map(text).join("") ?? "";
    const result = text(renderer.toJSON());
    assert.match(result, /更新失败，正在显示上次总结/);
    assert.match(result, /模型超时/);
    assert.match(result, /上次成功生成[：:]\s*2026\/10\/01 12:15/);
    assert.match(result, /本次尝试[：:]\s*2026\/10\/02 09:20/);
    assert.match(result, /2026\/10\/01 11:00[\s\S]*2026\/10\/01 12:00/);
    assert.match(result, /2 条[\s\S]*50 条/);
    assert.match(result, /市场观点集中在算力与加密资产/);
    assert.match(result, /NVDA[\s\S]*@alice[\s\S]*看好算力需求/);
    assert.doesNotMatch(result, /协议升级进入测试阶段/);
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    globalThis.window = priorWindow;
    globalThis.document = priorDocument;
    globalThis.fetch = priorFetch;
  }
});

test("Signal optional header success time also includes the date and uses the summary timezone", async () => {
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  const priorFetch = globalThis.fetch;
  const timers = [];
  globalThis.window = { setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval() { return 99; }, clearInterval() {} };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
  globalThis.fetch = async () => ({ json: async () => snapshot() });
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(AlphaSummaryCard, { audience: "signals" })); });
    await act(async () => { timers.shift()(); });
    const text = (node) => typeof node === "string" ? node : node?.children?.map(text).join("") ?? "";
    const spans = renderer.root.findAllByType("span");
    const generationMeta = spans.find((node) => node.children.some((child) => child?.type === "span" && ["更新", "成功"].includes(text(child))));
    assert.ok(generationMeta, "optional header must identify the successful generation time");
    assert.match(text(generationMeta), /2026\/10\/01 12:15/);
  } finally {
    if (renderer) await act(async () => { renderer.unmount(); });
    globalThis.window = priorWindow;
    globalThis.document = priorDocument;
    globalThis.fetch = priorFetch;
  }
});

test("opinion authors with bound sources link to the original post; others stay plain text", () => {
  const value = snapshot();
  value.summary.stocks[0].opinions[0] = {
    author: "@alice",
    view: "看好算力需求。",
    sources: [
      { id: "x:1001", link: "https://x.com/alice/status/1001" },
      { id: "x:1002", link: "https://x.com/alice/status/1002" },
    ],
  };
  const html = markup(value);
  const link = html.match(/<a[^>]*data-summary-opinion-source[^>]*>@alice<\/a>/)?.[0];
  assert.ok(link, "an author with sources should be a link");
  assert.match(link, /href="https:\/\/x\.com\/alice\/status\/1001"/);
  assert.match(link, /target="_blank"/);
  assert.match(link, /rel="noopener noreferrer"/);
  assert.match(link, /title="定位到第 1\/2 条原帖"/);
  // Each source has its own numbered link.
  const numbered = [...html.matchAll(/<a[^>]*data-summary-opinion-source-index="(\d)"[^>]*>/g)];
  assert.deepEqual(numbered.map((match) => match[1]), ["1", "2"]);
  assert.match(numbered[1][0], /href="https:\/\/x\.com\/alice\/status\/1002"/);
  assert.match(numbered[1][0], /aria-label="@alice 来源 2"/);
  assert.doesNotMatch(html, /<a[^>]*>@bob<\/a>/, "an author without sources stays plain text");
  value.summary.stocks[0].opinions[0].sources.pop();
  assert.doesNotMatch(markup(value), /data-summary-opinion-source-index/, "a single source gets no numbered links");
  assert.match(html, /@bob[\s\S]*估值仍需观察/);
});

test("evidence written by somebody else never becomes the author's link", () => {
  const value = snapshot();
  value.summary.stocks[0].opinions[0] = {
    author: "@carol",
    view: "引用别人的话。",
    sources: [{ id: "x:2001", link: "https://x.com/alice/status/2001", author: "Alice", authorMismatch: true }],
  };
  const html = markup(value);
  assert.doesNotMatch(html, /<a[^>]*data-summary-opinion-source=[^>]*>@carol<\/a>/, "the name stays plain text");
  assert.match(html, /<span class="font-medium">@carol<\/span>/);
  const chip = html.match(/<a[^>]*data-summary-opinion-source-index="1"[^>]*>/)?.[0];
  assert.ok(chip, "the evidence stays reachable as a numbered link");
  assert.match(chip, /data-summary-source-author-mismatch="true"/);
  assert.match(chip, /title="[^"]*Alice（非署名本人，仅作相关证据）"/);
});

test("clicking an author asks the feed to locate the posts and only opens the link when the feed cannot", () => {
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  const events = new EventTarget();
  globalThis.window = events;
  const value = snapshot();
  value.summary.stocks[0].opinions[0] = {
    author: "@alice",
    view: "看好算力需求。",
    sources: [
      { id: "x:1001", link: "https://x.com/alice/status/1001" },
      { id: "x:1002", link: "https://x.com/wayne/status/1002", author: "Wayne", layer: "reply", container: { id: "x:1003", link: "https://x.com/kawz/status/1003" } },
    ],
  };
  let renderer;
  try {
    act(() => {
      renderer = TestRenderer.create(React.createElement(AlphaSummaryScopeResult, { audience: "signals", compact: true, scope: "12h", snapshot: value, manualMessage: null }));
    });
    const [anchor] = renderer.root.findAll((node) => node.type === "a" && node.props["data-summary-opinion-source"]);
    const second = renderer.root.find((node) => node.type === "a" && node.props["data-summary-opinion-source-index"] === 2);
    const click = (overrides = {}, target = anchor) => {
      let prevented = false;
      target.props.onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() { prevented = true; }, ...overrides });
      return prevented;
    };

    assert.equal(click(), false, "no feed on the page: the browser opens the original post");

    const requests = [];
    let held = new Set(["x:1001"]);
    const locate = (event) => {
      requests.push(event.detail.targets.map((target) => ({ ...target })));
      if (event.detail.targets.some((target) => held.has(target.id) || held.has(target.containerId))) event.detail.handled = true;
    };
    events.addEventListener("signal-hub:feed-locate", locate);
    assert.equal(click(), true, "the feed holds a post: stay on the page and scroll to it");
    assert.deepEqual(requests.at(-1), [{ id: "x:1001" }], "the author goes to the first source only");
    held = new Set(["x:1003"]);
    assert.equal(click({}, second), true, "the numbered link reaches the replied-to post through its container");
    assert.deepEqual(requests.at(-1), [{ id: "x:1002", containerId: "x:1003", layer: "reply" }]);
    assert.equal(second.props.href, "https://x.com/wayne/status/1002", "fallback opens the real original, not the container");
    held = new Set();
    assert.equal(click({}, second), false, "not in the feed: open the original post");

    const before = requests.length;
    assert.equal(click({ metaKey: true }), false, "modified clicks keep the browser's new-tab behaviour");
    assert.equal(requests.length, before, "modified clicks do not move the feed");
    events.removeEventListener("signal-hub:feed-locate", locate);
  } finally {
    renderer?.unmount();
    globalThis.window = priorWindow;
    globalThis.document = priorDocument;
  }
});

test("targets with resolved contracts link to /news?symbol= while non-contract targets stay plain text", () => {
  const value = snapshot();
  value.summary.stocks = [
    { target: "NVDA（英伟达）", symbol: "xyz:NVDA", opinions: [{ author: "Alice", view: "看好算力需求。" }] },
    { target: "COHR（Coherent）", symbol: "xyz:COHR", venue: "hyperliquid", opinions: [{ author: "Alice", view: "光模块扩产。" }] },
    { target: "HOYA", opinions: [{ author: "Bob", view: "日股无合约。" }] },
    { target: "泡泡玛特", opinions: [{ author: "Bob", view: "港股无合约。" }] },
  ];
  value.summary.crypto = [
    { target: "BTC（比特币）", symbol: "BTC", opinions: [{ author: "Carol", view: "资金流入。" }] },
    { target: "WLD", symbol: "WLD", opinions: [{ author: "Carol", view: "生态观察。" }] },
    { target: "Hyperliquid", symbol: "HYPE", venue: "hyperliquid", opinions: [{ author: "Carol", view: "HL 原生。" }] },
    { target: "Bitget", opinions: [{ author: "Carol", view: "交易所动态。" }] },
  ];

  const html = markup(value);
  const stocks = html.match(/<section[^>]*aria-label="股票"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
  const crypto = html.match(/<section[^>]*aria-label="币圈"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";

  const assertTargetLink = (section, label, symbol, venue) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = section.match(new RegExp(`<h4[^>]*text-accent[^>]*><a([^>]*)>${escaped}`));
    assert.ok(match, `expected ${label} to render as an accent link`);
    const attrs = match[1];
    const params = new URLSearchParams({ symbol });
    if (venue === "hyperliquid") params.set("venue", "hyperliquid");
    const expectedHref = `/news?${params.toString()}`.replace(/&/g, "&amp;");
    assert.ok(attrs.includes(`href="${expectedHref}"`), `expected href="${expectedHref}" in ${attrs}`);
    assert.match(attrs, new RegExp(`title="前往新闻交易查看 ${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} K 线与下单"`));
    assert.match(attrs, /data-summary-target-link="true"/);
    assert.match(attrs, new RegExp(`data-summary-target-symbol="${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  };

  assertTargetLink(stocks, "NVDA（英伟达）", "xyz:NVDA");
  assertTargetLink(stocks, "COHR（Coherent）", "xyz:COHR", "hyperliquid");
  assert.match(stocks, /<h4[^>]*text-accent[^>]*>HOYA<\/h4>/);
  assert.match(stocks, /<h4[^>]*text-accent[^>]*>泡泡玛特<\/h4>/);
  assert.doesNotMatch(stocks, /href="\/news\?symbol=HOYA"/);

  assertTargetLink(crypto, "BTC（比特币）", "BTC");
  assertTargetLink(crypto, "WLD", "WLD");
  assertTargetLink(crypto, "Hyperliquid", "HYPE", "hyperliquid");
  assert.match(crypto, /<h4[^>]*text-accent[^>]*>Bitget<\/h4>/);
  assert.equal((html.match(/data-summary-target-link="true"/g) ?? []).length, 5);
});
