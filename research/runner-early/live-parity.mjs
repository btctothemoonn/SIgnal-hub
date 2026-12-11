import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyRunnerEarly, isRunnerSymbol, RUNNER_RULES, runnerEarlySetup } from "../../src/lib/market-runners.ts";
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
const actual = new Map();
const differences = [];
const H = 3_600_000;
const start = Date.parse("2026-05-01T00:00:00Z");
const end = Date.parse("2026-12-01T00:00:00Z");
const warmup = RUNNER_RULES.early.minHours - 1;
const hold = LEDGER_RULES.long.maxHours;

for (const symbol of symbols.filter(isRunnerSymbol)) {
  const path = join(root, "bars", `${symbol}.json`);
  if (!existsSync(path)) continue;
  const bars = read(path).filter(bar => bar[0] < end)
    .map(([hourMs, , high, low, close, quoteVolume, takerBuyQuote]) => ({ hourMs, high, low, close, quoteVolume, takerBuyQuote }));
  const first = bars.findIndex(bar => bar.hourMs >= start);
  if (first < 0) continue;
  let studyPosition = null, livePosition = null;
  for (let i = first + warmup; i < bars.length && bars[i].hourMs + H < end; i++) {
    if (bars[i].hourMs - bars[i - warmup].hourMs !== warmup * H) continue;
    const setup = runnerEarlySetup(symbol, bars, i);
    if (!setup) continue;
    const { signalAt } = setup;
    const id = key(symbol, signalAt);
    const candidate = classifyRunnerEarly(symbol, bars, false, i);
    const future = bars.slice(i + 1, i + 1 + hold);
    const entry = runnerEarlyLedgerEntry(setup, signalAt);
    if (!studyPosition || signalAt > studyPosition.through) {
      // The published study skips E0 entries until exit, then filters completed trades by F5/F7.
      const gap = future.findIndex((bar, k) => bar.hourMs !== signalAt + k * H);
      const contiguous = gap === -1 ? future : future.slice(0, gap);
      const trade = simulateLong(entry, contiguous).trade;
      studyPosition = { signalAt, eligible: Boolean(candidate), trade, gap: gap !== -1,
        through: trade?.exitAt ?? (contiguous.at(-1)?.hourMs ?? bars[i].hourMs) + H };
      if (candidate && trade) reproduced.set(id, trade);
    }
    if (!candidate) continue;
    if (livePosition && signalAt <= livePosition.through) {
      if (expected.has(id)) differences.push({ symbol, signalAt, reason:
        `线上 ${at(livePosition.signalAt)} 入场，持仓至 ${at(livePosition.through)}` });
      continue;
    }
    const trade = simulateLong(entry, future).trade;
    livePosition = { signalAt, through: trade?.exitAt ?? end };
    actual.set(id, trade);
    if (!expected.has(id)) {
      const position = studyPosition;
      let reason;
      if (position.signalAt === signalAt) {
        reason = position.gap ? "研究因结算期间缺 K 线剔除" : "研究因样本截止未平仓剔除";
      } else {
        const state = position.trade ? position.eligible ? "E0 通过 F5/F7" : "E0 未过 F5/F7" : position.gap ? "E0 后续缺 K 线" : "E0 样本截止未平仓";
        reason = `研究 ${at(position.signalAt)} ${state}，冷却至 ${at(position.through)}`;
      }
      differences.push({ symbol, signalAt, reason });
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
  onlineCooldownMatched: [...expected.keys()].filter(id => actual.has(id)).length,
  onlineSignals: actual.size, onlineClosed: [...actual.values()].filter(Boolean).length,
  missing: [...expected.keys()].filter(id => !actual.has(id)),
}, null, 2));
for (const { symbol, signalAt, reason } of differences.sort((a, b) => a.signalAt - b.signalAt || a.symbol.localeCompare(b.symbol))) {
  console.log(`| ${symbol} | ${at(signalAt)} | ${expected.has(key(symbol, signalAt)) ? "仅研究" : "仅线上规则"} | ${reason} |`);
}
if (lost.length || unexpected.length || grossMismatch.length) process.exitCode = 1;
