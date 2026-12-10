import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
assert.match(read("./page.tsx"), /MarketFocusPage market="crypto"/);
assert.match(read("./equities/page.tsx"), /MarketFocusPage market="equities"/);
assert.match(read("./probe/page.tsx"), /MarketFocusPage market="probe"/);
const source = read("../../components/market-focus-page.tsx");

assert.match(source, /activeNav="alerts"/);
assert.match(source, /重点观察/);
assert.match(source, /getBoardWorkerHealth/);
assert.match(source, /观察市场/);
assert.doesNotMatch(source, /MarketSignalsBoard|getMarketSignalsBoardData/, "the minute-alert card board is retired");

// US equities: the session board (off-hours moves, gaps, breakdowns, strong names, minute flow).
assert.match(source, /MarketEquityBoard/);
assert.match(source, /getMarketEquityBoardData/);
const equities = read("../../components/market-equity-board.tsx");
assert.match(equities, /\/api\/market-equities/);
for (const label of ["盘外异动", "开盘跳空", "大涨后破位", "强势榜", "实时异动流", "常规开盘", "刷新行情"]) assert.match(equities, new RegExp(label));
assert.match(equities, /EQUITY_BACKTEST/, "shows the replay results next to the live lists");
assert.match(read("../api/market-equities/route.ts"), /getMarketEquityBoardData/);
// 2026-12-08: AI watchlist only, category overview filtering every list, Asian contracts as a 24h block.
for (const label of ["分类涨跌", "亚洲 AI 合约 · 24h", "显示全部", "领涨", "领跌", "24h 成交额"]) assert.match(equities, new RegExp(label));
assert.match(equities, /inCategory\(data\.flow\.waves\)/);
// No server cap before the category filter: a quiet category must not fall behind 500+ waves of another.
assert.doesNotMatch(read("../../lib/market-equities-view.ts"), /waves\.slice\(/);
assert.match(read("../../lib/market-equities-view.ts"), /usWatchSymbols\(signals\.readBoardSymbols\("equities"\), held\)/);

// Crypto shows the run lifecycle board.
assert.match(source, /MarketRunnerBoard/);
assert.match(source, /getMarketRunnerBoardData/);
const runners = readFileSync(new URL("../../components/market-runner-board.tsx", import.meta.url), "utf8");
assert.match(runners, /\/api\/market-runners/);
for (const label of ["主升中", "庄撤退", "启动观察", "实时异动流", "离场线", "失效条件"]) assert.match(runners, new RegExp(label));
assert.match(runners, /RUNNER_BACKTEST/, "shows the replay results next to the live signals");
assert.match(runners, /刷新行情/, "a manual refresh reads the board at once");
assert.match(runners, /data-live-price/, "the hourly chart is extended to the live quote");
assert.match(runners, /dateTimeFormatter\.format\(coin\.peakAt\)/, "shows the peak timestamp next to the peak price");
assert.match(read("../api/market-runners/route.ts"), /getMarketRunnerBoardData/);
// Derivatives on the cards: OI in contracts, OI off its peak since the move began, and the last hour's liquidations.
for (const label of ["OI 24h", "OI 较峰值", "爆仓 1h", "数据不全"]) assert.match(runners, new RegExp(label));
assert.match(runners, /oiOffPeakWarnPct/);
assert.match(read("../../lib/market-runners-view.ts"), /getRecentLiquidations/);
// The notes quote the 517-coin replay, and 主升 is presented as a watch, not an entry.
assert.match(runners, /B\.coins/);
assert.match(runners, /只作观察，不是买点/);

// Tier 2 (2026-12-03): market temperature and the event calendar on top, data-age badges, event tags on cards.
for (const name of ["MarketTemperatureStrip", "EventCalendarStrip", "MacroEventTag", "FreshnessBadge"]) assert.match(runners, new RegExp(name));
for (const name of ["EventCalendarStrip", "EarningsTag", "FreshnessBadge"]) assert.match(equities, new RegExp(name));
assert.match(read("../../lib/market-runners-view.ts"), /readMarketContext\(signals, "crypto", nowMs\)/);
assert.match(read("../../lib/market-equities-view.ts"), /readMarketContext\(signals, "equities", nowMs, boardSymbols\)/);
assert.match(readFileSync(new URL("../../../scripts/market-opportunity-worker.mjs", import.meta.url), "utf8"), /runMarketSignalsCycle\(\{ context: \{\} \}\)/,
  "the worker turns on the temperature and calendar refresh");

console.log("ok - alerts page renders the signals board");
