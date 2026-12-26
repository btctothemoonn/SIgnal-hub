import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { liveHint, liveWinRate } from "../../lib/scorecard-format.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

// The 复盘 page reads the precomputed snapshot; it never scans the ledger per request.
const page = read("./page.tsx");
assert.match(page, /activeNav="review"/);
assert.match(page, /getScorecardData/);
assert.match(page, /SignalScorecard/);
const view = read("../../lib/signal-scorecard-view.ts");
assert.match(view, /readScorecard\(\)/);
assert.doesNotMatch(view, /ledger\.list\(/, "the web process only reads the hourly snapshot");
const route = read("../api/scorecard/route.ts");
assert.match(route, /getScorecardData/);
assert.match(route, /no-store/);

const shell = read("../../components/app-shell.tsx");
assert.match(shell, /key: "review", label: "复盘", href: "\/review"/);

const card = read("../../components/signal-scorecard.tsx");
for (const label of ["观察信号", "最近信号", "上线以来", "近 30 天", "妖币雷达", "样本不足", "回测"]) {
  assert.match(card, new RegExp(label));
}
assert.doesNotMatch(card, /aria-label="交易信号"/);
assert.doesNotMatch(card, /未显示优势/);
assert.match(card, /scorecardObservationVerdict/);
assert.match(card, /\/api\/scorecard/);
// Watched signals with a simulated-trade backtest show the trade table before their first live trade.
assert.match(card, /group\.mode === "trade" \|\| bt\?\.trades !== undefined/);
// 2026-12 layout: no KPI strip; monitored card restores status light + progressbar while display stays 观察.
assert.doesNotMatch(card, /KpiStrip|KpiTile/);
for (const label of ["展开详细数据与规则", "展开窗口表与规则", "主升", "其余", "最近信号明细", "含迟到", "不亮灯", "口径说明", "每页", "进行中", "已结算", "迟到"]) {
  assert.match(card, new RegExp(label));
}
assert.match(card, /group\.key === "run"/);
assert.match(card, /aria-expanded/);
assert.match(card, /ENTRY_PAGE = 20/);
assert.match(card, /role="progressbar"/);
// Watched groups with simulated trades show closed / running trades (counts.tradeOpen), never a subtraction;
// the cases live in signal-ledger.test.mjs (observeSummary / progressCell).
assert.match(card, /progressCell\(group\)/);
assert.match(read("../../lib/scorecard-format.ts"), /模拟交易 已平仓 \/ 进行中/);
assert.doesNotMatch(card, /counts\.total - group\.counts\.late/);
assert.doesNotMatch(card, /tradeOpen \?\? group\.counts\.open/, "no fallback to horizon open counts");

// The radar's KPI tiles show the backtest next to the live record and link here.
const runnerBoard = read("../../components/market-runner-board.tsx");
assert.match(runnerBoard, /回测\/实盘/);
assert.match(runnerBoard, /href="\/review"/);
// US equities left the review on 2026-12-08: no live numbers or link on their board, no market filter or equity
// groups on this page (an older snapshot's equity rows are filtered out).
const equityBoard = read("../../components/market-equity-board.tsx");
assert.doesNotMatch(equityBoard, /回测\/实盘|href="\/review"|scorecard/);
assert.doesNotMatch(card, /<option value="equities">/);
assert.match(card, /group\.market === "crypto"/);
assert.match(card, /entry\.market === "crypto"/);
assert.doesNotMatch(read("../../lib/market-equities-view.ts"), /boardScorecard/);

assert.equal(liveWinRate(undefined), "—");
assert.equal(liveWinRate({ n: 0, winRatePct: null, profitFactor: null, status: "insufficient" }), "—");
assert.equal(liveWinRate({ n: 12, winRatePct: 41.67, profitFactor: 1.3, status: "insufficient" }), "42%");
assert.equal(liveHint(undefined, 1.5), "回测盈亏比 1.5 · 实盘尚无结算");
assert.equal(liveHint({ n: 12, winRatePct: 41.67, profitFactor: 1.3, status: "insufficient" }, 1.5), "实盘 12 笔 · 盈亏比 1.3 · 样本不足");
assert.equal(liveHint({ n: 25, winRatePct: 40, profitFactor: null, status: "ok" }, 1.5), "实盘 25 笔");

console.log("ok - review page renders the signal scorecard");
