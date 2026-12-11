import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyRunnerEarly, isRunnerSymbol } from "../../src/lib/market-runners.ts";
import { LEDGER_RULES, runnerEarlyLedgerEntry, simulateLong } from "../../src/lib/signal-ledger.ts";

const root = process.argv[2];
if (!root) throw new Error("Usage: node research/runner-early/live-parity.mjs <research-data-dir>");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const frozen = read(new URL("./rule-2.json", import.meta.url)).rule;
const study = ["train", "validation"].flatMap(phase => read(join(root, "study-2", `${phase}-features.json`)).rows);
const symbols = readFileSync(new URL("../runner-derivatives/symbols.txt", import.meta.url), "utf8").trim().split(/\s+/);
const at = time => new Date(time).toISOString();
const key = (symbol, time) => `${symbol} ${at(time)}`;
const expected = new Map(study.filter(row => frozen.every(({ indicator, threshold }) => row[indicator] >= threshold))
  .map(row => [key(row.symbol, row.time), row]));
const reproduced = new Map();
const rolling = new Set();
const differences = [];
const H = 3_600_000;
const start = Date.parse("2026-05-01T00:00:00Z");
const end = Date.parse("2026-12-01T00:00:00Z");
const hold = LEDGER_RULES.long.maxHours;

for (const symbol of symbols.filter(isRunnerSymbol)) {
  const path = join(root, "bars", `${symbol}.json`);
  if (!existsSync(path)) continue;
  const bars = read(path).filter(bar => bar[0] < end)
    .map(([hourMs, , high, low, close, quoteVolume, takerBuyQuote]) => ({ hourMs, high, low, close, quoteVolume, takerBuyQuote }));
  const first = bars.findIndex(bar => bar.hourMs >= start);
  if (first < 0) continue;
  let liveState, studyState;
  for (let i = first; i < bars.length && bars[i].hourMs + H < end; i++) {
    const signalAt = bars[i].hourMs + H;
    const id = key(symbol, signalAt);
    const studyShadow = studyState?.shadow;
    const liveShadow = liveState?.shadow;
    const full = classifyRunnerEarly(symbol, bars, i, studyState, start);
    const live = classifyRunnerEarly(symbol, bars, i, liveState);
    studyState = full.state;
    liveState = live.state;
    if (!full.signal && !live.signal && !expected.has(id)) continue;

    const future = bars.slice(i + 1, i + 1 + hold);
    const gap = future.findIndex((bar, k) => bar.hourMs !== signalAt + k * H);
    const contiguous = gap === -1 ? future : future.slice(0, gap);
    const signal = full.signal ?? live.signal;
    const trade = signal && simulateLong(runnerEarlyLedgerEntry(signal, signalAt), contiguous).trade;
    if (full.signal && trade) reproduced.set(id, trade);
    if (live.signal) rolling.add(id);

    if (live.signal && !expected.has(id)) {
      const why = studyShadow
        ? `样本完整 E0 链被 ${at(studyShadow.entryAt)} 的影子持仓占用，线上样本起点重建的影子链不同`
        : full.signal && !trade
          ? gap === -1 ? "研究样本截止时仍持仓，线上会在收盘时记账" : "研究因后续缺 K 线而剔除，线上会在收盘时记账"
          : "研究起始日期限制了 E0 预热，滚动窗口允许样本前的小时线参与预热";
      differences.push([symbol, at(signalAt), "多发", why]);
    }
    if (!live.signal && expected.has(id)) {
      const why = liveShadow
        ? `滚动窗口重建的影子持仓于 ${at(liveShadow.entryAt)} 入场，该根收盘仍被占用`
        : "滚动窗口缺少足够的判定历史";
      differences.push([symbol, at(signalAt), "少发", why]);
    }
  }
}

const lost = [...expected.keys()].filter(id => !reproduced.has(id));
const unexpected = [...reproduced.keys()].filter(id => !expected.has(id));
const grossMismatch = [...reproduced].filter(([id, trade]) => expected.has(id) &&
  Math.abs(trade.grossPct - expected.get(id).main * 100) > 0.000051).map(([id]) => id);
console.log(JSON.stringify({
  expected: expected.size,
  studyCooldownMatched: expected.size - lost.length, lost, unexpected, grossMismatch,
  rollingMatched: [...expected.keys()].filter(id => rolling.has(id)).length,
  rollingSignals: rolling.size,
  extra: [...rolling].filter(id => !expected.has(id)).length,
  missing: [...expected.keys()].filter(id => !rolling.has(id)).length,
}, null, 2));
for (const row of differences.sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))) {
  console.log(`| ${row.join(" | ")} |`);
}
if (lost.length || unexpected.length || grossMismatch.length) process.exitCode = 1;
