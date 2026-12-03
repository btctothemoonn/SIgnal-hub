import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const directory = dirname(fileURLToPath(import.meta.url));
const temporary = join(directory, `market-context.runtime-${process.pid}.mjs`);
const lib = (name) => pathToFileURL(join(directory, "..", "lib", `${name}.ts`)).href;
const text = (node) => node.children.map(child => (typeof child === "string" || typeof child === "number" ? String(child) : text(child))).join("");

const H = 3_600_000, D = 24 * H;
let renderer;
try {
  writeFileSync(temporary, ts.transpileModule(readFileSync(join(directory, "market-context.tsx"), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: "market-context.tsx",
  }).outputText.replace('"@/lib/market-calendar"', `"${lib("market-calendar")}"`).replace('"@/lib/market-temperature"', `"${lib("market-temperature")}"`), "utf8");
  const { EarningsTag, EventCalendarStrip, FreshnessBadge, MacroEventTag, MarketTemperatureStrip, freshnessLevel } = await import(`${pathToFileURL(temporary).href}?run=${Date.now()}`);

  const now = Date.parse("2026-12-03T12:00:00Z"); // 20:00 Beijing
  assert.equal(freshnessLevel(now - 60_000, now, 120_000, 600_000), "fresh");
  assert.equal(freshnessLevel(now - 300_000, now, 120_000, 600_000), "late");
  assert.equal(freshnessLevel(now - 900_000, now, 120_000, 600_000), "stale");
  assert.equal(freshnessLevel(null, now, 120_000, 600_000), "missing");

  const render = async (element) => {
    await act(async () => { if (renderer) renderer.update(element); else renderer = TestRenderer.create(element); });
    return renderer.root;
  };
  let root = await render(React.createElement("div", null,
    React.createElement(FreshnessBadge, { label: "报价", atMs: now - 30_000, nowMs: now, warnMs: 120_000, staleMs: 600_000 }),
    React.createElement(FreshnessBadge, { label: "阶段", atMs: now - 3 * H, nowMs: now, warnMs: H, staleMs: 2 * H, failed: true }),
    React.createElement(FreshnessBadge, { label: "日历", atMs: now - 2 * D, nowMs: now, warnMs: D, staleMs: 3 * D }),
    React.createElement(FreshnessBadge, { label: "温度", atMs: null, nowMs: now, warnMs: H, staleMs: 2 * H, empty: "等待计算" })));
  const badges = root.findAll(node => node.props["data-freshness"] !== undefined);
  assert.deepEqual(badges.map(b => b.props["data-freshness"]), ["fresh", "stale", "late", "missing"]);
  assert.equal(text(badges[0]), "报价 19:59 · 刚刚");
  assert.equal(text(badges[1]), "阶段 17:00 · 3 小时前 · 刷新失败");
  assert.match(text(badges[2]), /^日历 12\/01 20:00 · 2 天前$/, "another day shows the date");
  assert.equal(text(badges[3]), "温度 等待计算");

  // Temperature strip: BTC against its averages, breadth, dominance, and the research caveat.
  const temperature = { okAt: now, error: null, value: {
    hourMs: now - 2 * H, computedAt: new Date(now).toISOString(),
    btc: { price: 99_000, sma20: 100_000, sma50: 90_000, change24hPct: 1.2, change7dPct: -3.4 },
    breadth: { coins: 216, up7d: 130, pct7d: 60.2, coins24h: 214, up24h: 100, pct24h: 46.7 },
    dominance: { btcPct: 56.63, ethPct: 10.16, btcChange24hPct: -1.84, updatedAt: new Date(now - 30 * 60_000).toISOString() },
  } };
  root = await render(React.createElement(MarketTemperatureStrip, { temperature, nowMs: now }));
  const strip = text(root.findByProps({ "data-market-temperature": true }));
  assert.match(strip, /\$99,000/);
  assert.match(strip, /50 日线上方 \+10\.0%/);
  assert.match(strip, /20 日线下方 -1\.0%/);
  assert.match(strip, /7 天 -3\.4%/);
  assert.match(strip, /山寨普涨度 · 7 天60%/);
  assert.match(strip, /216 个合约中 130 个高于 7 天前/);
  assert.match(strip, /BTC 市占率56\.6%/);
  assert.match(strip, /24h -1\.84%/);
  assert.match(strip, /不是买卖信号/);
  assert.match(strip, /两段方向相反/);
  assert.equal(root.findByProps({ "data-freshness-label": "数据" }).props["data-freshness"], "fresh", "the hour closed an hour ago");
  root = await render(React.createElement(MarketTemperatureStrip, { temperature: null, nowMs: now }));
  assert.match(text(root.findByProps({ "data-market-temperature": true })), /尚未计算/);

  // Calendar: macro for crypto; equities adds the board's earnings. Releases within 24 hours are flagged.
  const events = [
    { id: "nfp", kind: "macro", source: "forexfactory", atMs: Date.parse("2026-12-04T13:30:00Z"), title: "非农就业",
      rows: [{ title: "Non-Farm Employment Change", forecast: "92K", previous: "165K" }] },
    { id: "fomc", kind: "fomc", source: "fed", atMs: Date.parse("2026-12-09T19:00:00Z"), title: "FOMC 利率决议", detail: "含经济预测（点阵图），14:30 美东发布会" },
    { id: "earn", kind: "earnings", source: "finnhub", atMs: Date.parse("2026-12-08T21:05:00Z"), title: "NVDA 财报", symbol: "NVDAUSDT", timing: "amc" },
    { id: "earn-amd", kind: "earnings", source: "finnhub", atMs: Date.parse("2026-12-08T21:05:00Z"), title: "AMD 财报", symbol: "AMDUSDT", timing: "amc" },
    { id: "old", kind: "macro", source: "forexfactory", atMs: now - 3 * D, title: "CPI" },
  ];
  const calendar = { events, sources: [
    { source: "fed", okAt: now - H, error: null, events: 1 },
    { source: "forexfactory", okAt: now - 30 * H, error: "HTTP 503", events: 2 },
  ] };
  root = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "crypto" }));
  let section = root.findByProps({ "data-event-calendar": true });
  assert.deepEqual(section.findAll(node => node.props["data-calendar-event"] !== undefined).map(node => node.props["data-calendar-event"]), ["macro", "fomc"]);
  const calendarText = text(section);
  assert.match(calendarText, /21:30非农就业预期 92K/, "Beijing time; 25.5 hours ahead is not flagged yet");
  root = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now + 4 * H, market: "crypto" }));
  assert.match(text(root.findByProps({ "data-event-calendar": true })), /21:30非农就业24 小时内/, "flagged within a day");
  root = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "crypto" }));
  section = root.findByProps({ "data-event-calendar": true });
  assert.match(calendarText, /预期 92K · 前值 165K/);
  assert.match(calendarText, /点阵图/);
  assert.doesNotMatch(calendarText, /NVDA/, "no earnings on the crypto board; the past CPI is not listed (checked above)");
  assert.deepEqual(section.findAll(node => node.props["data-freshness"] !== undefined).map(node => node.props["data-freshness"]), ["fresh", "stale"]);
  assert.match(calendarText, /刷新失败/);
  root = await render(React.createElement(EventCalendarStrip, { calendar, nowMs: now, market: "equities" }));
  section = root.findByProps({ "data-event-calendar": true });
  assert.match(text(section), /美东 12\/8 盘后财报 NVDA、AMD/, "one line per session, with the US date, under the Beijing day it lands on");
  assert.match(text(section), /未来 14 天/);
  root = await render(React.createElement(EventCalendarStrip, { calendar: { events: [], sources: [] }, nowMs: now, market: "crypto" }));
  assert.match(text(root.findByProps({ "data-event-calendar": true })), /没有已公布的重要事件/);

  // Tags on the cards.
  root = await render(React.createElement("div", null,
    React.createElement(MacroEventTag, { events, atMs: Date.parse("2026-12-04T20:00:00Z") }),
    React.createElement(MacroEventTag, { events, atMs: Date.parse("2026-12-06T20:00:00Z") }),
    React.createElement(EarningsTag, { events, symbol: "NVDAUSDT", nowMs: Date.parse("2026-12-06T00:00:00Z") }),
    React.createElement(EarningsTag, { events, symbol: "NVDAUSDT", nowMs: Date.parse("2026-12-09T12:00:00Z") }),
    React.createElement(EarningsTag, { events, symbol: "TSLAUSDT", nowMs: now })));
  const tags = root.findAll(node => node.props["data-event-tag"] !== undefined);
  assert.deepEqual(tags.map(tag => text(tag)), ["非农就业 前后触发", "财报 美东 12/8 盘后", "美东 12/8 已发财报"]);
  assert.match(tags[1].props.className, /warning/, "earnings within three days");
  console.log("ok - freshness badges, temperature strip, calendar and event tags render");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  rmSync(temporary, { force: true });
}
