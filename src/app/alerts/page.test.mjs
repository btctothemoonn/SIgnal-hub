import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
assert.match(read("./page.tsx"), /MarketFocusPage market="crypto"/);
assert.match(read("./equities/page.tsx"), /MarketFocusPage market="equities"/);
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
for (const label of ["休市异动", "开盘跳空", "大涨后破位", "强势榜", "实时异动流", "距开盘", "刷新行情"]) assert.match(equities, new RegExp(label));
assert.match(equities, /EQUITY_BACKTEST/, "shows the replay results next to the live lists");
assert.match(read("../api/market-equities/route.ts"), /getMarketEquityBoardData/);

// Crypto shows the run lifecycle board.
assert.match(source, /MarketRunnerBoard/);
assert.match(source, /getMarketRunnerBoardData/);
const runners = readFileSync(new URL("../../components/market-runner-board.tsx", import.meta.url), "utf8");
assert.match(runners, /\/api\/market-runners/);
for (const label of ["主升中", "庄撤退", "启动观察", "实时异动流", "离场线", "失效条件"]) assert.match(runners, new RegExp(label));
assert.match(runners, /RUNNER_BACKTEST/, "shows the replay results next to the live signals");
assert.match(runners, /刷新行情/, "a manual refresh reads the board at once");
assert.match(runners, /data-live-price/, "the hourly chart is extended to the live quote");
assert.match(read("../api/market-runners/route.ts"), /getMarketRunnerBoardData/);

console.log("ok - alerts page renders the signals board");
