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
const contextFile = join(directory, `market-context.calendar-runtime-${process.pid}.mjs`);
const calendarFile = join(directory, `event-calendar.runtime-${process.pid}.mjs`);
const text = (node) => node.children.map(child => (typeof child === "string" || typeof child === "number" ? String(child) : text(child))).join("");
const transpile = (name, replacements) => {
  let out = ts.transpileModule(readFileSync(join(directory, name), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: name,
  }).outputText;
  for (const [from, to] of replacements) out = out.replaceAll(`"${from}"`, `"${to}"`);
  return out;
};

const H = 3_600_000, D = 24 * H;
let renderer;
try {
  const libs = ["market-calendar", "calendar-display", "equity-holdings", "market-temperature"].map(name => [`@/lib/${name}`, lib(name)]);
  writeFileSync(contextFile, transpile("market-context.tsx", libs), "utf8");
  writeFileSync(calendarFile, transpile("event-calendar.tsx", [...libs, ["@/components/market-context", pathToFileURL(contextFile).href]]), "utf8");
  const { EventCalendarStrip } = await import(`${pathToFileURL(calendarFile).href}?run=${Date.now()}`);
  const { contractHoldings } = await import(lib("equity-holdings"));

  const now = Date.parse("2026-12-08T06:27:00Z"); // Tue 14:27 UTC+8
  const earn = (ticker, atIso, timing) => ({ id: `earn:${ticker}`, kind: "earnings", source: "finnhub", title: `${ticker} 财报`, symbol: `${ticker}USDT`, timing, atMs: Date.parse(atIso) });
  const events = [
    { id: "fomc", kind: "fomc", source: "fed", atMs: Date.parse("2026-12-09T19:00:00Z"), title: "FOMC 利率决议", detail: "含经济预测（点阵图），14:30 美东发布会" },
    { id: "cpi", kind: "macro", source: "forexfactory", atMs: Date.parse("2026-12-10T13:30:00Z"), title: "CPI", rows: [{ title: "CPI m/m", forecast: "-0.1%", previous: "0.4%" }] },
    earn("AVGO", "2026-12-09T21:05:00Z", "amc"), earn("ADBE", "2026-12-09T21:05:00Z", "amc"),
    earn("NVDA", "2026-12-15T21:05:00Z", "amc"), earn("ORCL", "2026-12-14T21:05:00Z", "amc"),
    { id: "old", kind: "macro", source: "forexfactory", atMs: now - 10 * D, title: "PPI" },
  ];
  const calendar = { events, sources: [{ source: "fed", okAt: now - H, error: null, events: 1 }, { source: "finnhub", okAt: now - 30 * H, error: "HTTP 429", events: 4 }] };
  const holdings = {
    positions: contractHoldings([{ symbol: "NVDAUSDT", side: "LONG" }, { symbol: "SOXLUSDT", side: "LONG" }], new Set(["NVDAUSDT", "SOXLUSDT"])),
    contractsAt: new Date(now - 2 * 60_000).toISOString(), stocksAt: null,
  };
  const render = async (element) => {
    await act(async () => { if (renderer) renderer.update(element); else renderer = TestRenderer.create(element); });
    return renderer.root.findByProps({ "data-event-calendar": true });
  };

  // Equities with holdings.
  let section = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "equities", holdings }));
  const all = text(section);
  assert.match(all, /UTC\+8（新加坡时间）· 未来 14 天/);
  assert.doesNotMatch(all, /北京时间|美东 12/, "no New York dates or Beijing labels left");
  assert.doesNotMatch(all, /PPI/, "past releases are not listed");
  // Holdings strip: NVDA's own earnings, SOXL's constituents.
  const strip = section.findByProps({ "data-holdings-strip": true });
  assert.match(text(strip.findByProps({ "data-holding": "NVDA" })), /NVDA合约 多财报 12\/16 ≈05:00/);
  assert.match(text(strip.findByProps({ "data-holding": "SOXX" })), /SOXL 3x 多/);
  assert.match(text(strip.findByProps({ "data-holding": "SOXX" })), /成分股 AVGO 12\/10 ≈05:00/);
  assert.match(text(strip), /影响全部持仓FOMC 利率决议 12\/10 03:00 · CPI 12\/10 21:30/);
  // Next up: FOMC, the AVGO/ADBE session, CPI…, each with a countdown.
  const next = section.findAll(node => node.props["data-next-up"] !== undefined);
  assert.deepEqual(next.map(node => node.props["data-next-up"]), ["fomc", "earnings", "macro", "earnings"]);
  assert.match(text(next[0]), /03:00FOMC 利率决议点阵图 · 03:30 发布会还有 1 天 12 小时/);
  assert.match(text(next[1]), /AVGO、ADBE 财报/);
  // Desktop grid: three weeks from Monday 12/7, today marked; AVGO is highlighted as related to SOXL.
  const grid = section.findByProps({ "data-calendar-grid": true });
  assert.equal(grid.findAll(node => node.props["data-calendar-day"] !== undefined && typeof node.type === "string").length, 21);
  assert.equal(grid.find(node => node.props["data-today"] === true && typeof node.type === "string").props["data-calendar-day"], "2026-12-08");
  const dec10 = grid.find(node => node.props["data-calendar-day"] === "2026-12-10" && typeof node.type === "string");
  const rows = dec10.findAll(node => node.props["data-calendar-event"] !== undefined && typeof node.type === "string");
  assert.deepEqual(rows.map(row => [row.props["data-calendar-event"], row.props["data-mine"] ?? null]), [["fomc", null], ["earnings", "related"], ["macro", null]]);
  assert.match(text(rows[1]), /≈05:00AVGO、ADBE财报盘后 05:00–05:30 · AVGO：NVDA AI 芯片同业、SOXL 成分股/);
  const nvda = grid.find(node => node.props["data-calendar-day"] === "2026-12-16" && typeof node.type === "string");
  assert.equal(nvda.find(node => node.props["data-calendar-event"] === "earnings" && typeof node.type === "string").props["data-mine"], "held");
  // Compact sizing: empty weeks shrink further, and empty weekend columns narrow.
  const emptyWeekDay = grid.find(node => node.props["data-calendar-day"] === "2026-12-21" && typeof node.type === "string");
  assert.match(dec10.props.className, /\bmin-h-12\b/);
  assert.match(emptyWeekDay.props.className, /\bmin-h-7\b/);
  assert.doesNotMatch(dec10.props.className, /\bmin-h-24\b/);
  const gridHeader = grid.children[0];
  assert.match(gridHeader.props.className, /0\.45fr/);
  // Weekend event restores equal 7-column grid.
  const weekendSection = await render(React.createElement(EventCalendarStrip, {
    calendar: { ...calendar, events: [...events, { id: "sun", kind: "macro", source: "forexfactory", atMs: Date.parse("2026-12-13T12:00:00Z"), title: "周末测试" }] },
    nowMs: now, market: "equities", holdings,
  }));
  assert.match(weekendSection.findByProps({ "data-calendar-grid": true }).children[0].props.className, /\bgrid-cols-7\b/);
  section = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "equities", holdings }));
  // Phone timeline: a 「现在」 line on today.
  const timeline = section.findByProps({ "data-calendar-timeline": true });
  assert.match(text(timeline.findByProps({ "data-now-line": true })), /现在 14:27/);
  // Freshness: sources plus holdings.
  assert.deepEqual(section.findAll(node => node.props["data-freshness"] !== undefined).map(node => [node.props["data-freshness-label"], node.props["data-freshness"]]),
    [["美联储", "fresh"], ["财报", "late"], ["持仓", "fresh"]]);

  // Crypto: macro only, no holdings, no earnings.
  section = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "crypto" }));
  assert.doesNotMatch(text(section), /AVGO|持仓/);
  assert.match(text(section), /未来 7 天/);
  assert.equal(section.findAll(node => node.props["data-holdings-strip"] !== undefined).length, 0);
  section = await render(React.createElement(EventCalendarStrip, { calendar: { events: [], sources: [] }, nowMs: now, market: "crypto" }));
  assert.match(text(section), /没有已公布的重要事件/);
  console.log("ok - event calendar: UTC+8 grid, timeline, next up and holdings");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  rmSync(contextFile, { force: true });
  rmSync(calendarFile, { force: true });
}
