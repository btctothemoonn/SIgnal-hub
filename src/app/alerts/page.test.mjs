import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
assert.match(read("./page.tsx"), /MarketFocusPage market="crypto"/);
assert.match(read("./equities/page.tsx"), /MarketFocusPage market="equities"/);
const source = read("../../components/market-focus-page.tsx");

assert.match(source, /activeNav="alerts"/);
assert.match(source, /MarketSignalsBoard/);
assert.match(source, /getMarketSignalsBoardData/);
assert.match(source, /重点观察/);
assert.match(source, /getBoardWorkerHealth/);
assert.match(source, /观察市场/);

const board = readFileSync(new URL("../../components/market-signals-board.tsx", import.meta.url), "utf8");
assert.match(board, /\/api\/market-signals/);
assert.doesNotMatch(board, /\/alerts\/legacy|全部异动|完整记录入口/);
assert.match(board, /强暴涨/);
assert.match(board, /\/api\/market-signals\?market=equities/, "the minute-alert board now serves US equities only");
assert.doesNotMatch(board, /lifecycle|启动候选|大涨后转弱|突发异动/);
assert.match(board, /market-alert-watchlist/, "keeps the existing watchlist storage key");
assert.doesNotMatch(board, /仅美股|含美股商品/);

// Crypto shows the run lifecycle board; equities keep the minute-alert board above.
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
