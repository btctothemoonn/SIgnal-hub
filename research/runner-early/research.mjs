import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [root, mode] = process.argv.slice(2);
const study = ["study-train", "study-validation"].includes(mode);
if (!root || (!["need", "run"].includes(mode) && !study)) {
  throw new Error("Usage: node research.mjs <data-directory> need|run|study-train|study-validation");
}

const H = 3_600_000;
const END = Date.parse("2026-12-01T00:00:00Z");
const START = Date.parse("2026-05-01T00:00:00Z");
const SPLIT = Date.parse("2026-09-01T00:00:00Z");
const MAIN = { hours: 336, stop: 0.15, trail: 0.25 };
const REFERENCE = { hours: 168, stop: 0.08, trail: 0.15 };
const FEE = 0.002;
const symbols = readFileSync(new URL("../runner-derivatives/symbols.txt", import.meta.url), "utf8")
  .trim().split(/\s+/).filter(symbol => !["BTCUSDT", "ETHUSDT"].includes(symbol));
const old = new Set(symbols.slice(0, 367));

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function isEarly(bars, i) {
  const close = bars[i][4];
  if (close / bars[i - 1][4] < 1.03) return false;
  const last24 = bars.slice(i - 24, i);
  if (close <= Math.max(...last24.map(bar => bar[2]))) return false;
  const recent = bars.slice(i - 167, i + 1);
  if (close >= Math.min(...recent.map(bar => bar[3])) * 1.25) return false;
  if (recent.slice(-24).reduce((sum, bar) => sum + bar[5], 0) < 5_000_000) return false;
  return bars[i][5] >= 3 * median(bars.slice(i - 168, i).map(bar => bar[5]));
}

function trade(bars, entry, { hours, stop, trail }) {
  const price = bars[entry][4];
  let peak = price;
  for (let i = entry + 1; i <= entry + hours; i++) {
    const bar = bars[i];
    if (!bar || bar[0] !== bars[i - 1][0] + H) {
      return { exit: i - 1, gross: null, missing: bar ? "gap" : "end" };
    }
    if (bar[3] <= price * (1 - stop)) return { exit: i, gross: -stop };
    peak = Math.max(peak, bar[4]);
    if (bar[4] < peak * (1 - trail) || i === entry + hours) {
      return { exit: i, gross: bar[4] / price - 1 };
    }
  }
}

function firstLaterRun(bars, consecutive, entry) {
  const end = bars[entry][0] + 336 * H;
  for (let i = entry + 1; i < bars.length && bars[i][0] <= end; i++) {
    if (bars[i][0] + H >= END || consecutive[i] <= 336) continue;
    const close = bars[i][4];
    const low = Math.min(...bars.slice(i - 167, i + 1).map(bar => bar[3]));
    if (close / low - 1 < 0.5) continue;
    const high = Math.max(...bars.slice(i - 71, i + 1).map(bar => bar[2]));
    if (close >= high * 0.95) {
      return { hours: (bars[i][0] - bars[entry][0]) / H, gain: close / bars[entry][4] - 1 };
    }
  }
  return null;
}

function fundingBefore(funding, time) {
  let left = 0;
  let right = funding.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (funding[middle][0] < time) left = middle + 1;
    else right = middle;
  }
  return funding[left - 1]?.[1] ?? null;
}

const date = time => new Date(time).toISOString().slice(0, 10);
const need = {};
const rows = [];
const dropped = { gap: 0, end: 0 };
const referenceDropped = { gap: 0, end: 0 };
let covered = 0;

for (const symbol of symbols) {
  const history = readJson(`${root}/bars/${symbol}.json`);
  const bars = history?.filter(bar => bar[0] >= START && bar[0] < END);
  if (!bars?.length) continue;
  covered++;
  const consecutive = [];
  for (let i = 0; i < bars.length; i++) {
    consecutive[i] = bars[i][0] === bars[i - 1]?.[0] + H ? consecutive[i - 1] + 1 : 1;
  }

  const deriv = mode === "need" ? null : readJson(`${root}/deriv/${symbol}.json`);
  const historyOffset = study ? history.findIndex(bar => bar[0] === bars[0][0]) : 0;
  const dates = new Set();
  for (let i = 335; i < bars.length; i++) {
    const time = bars[i][0] + H;
    if (mode === "study-train" && time >= SPLIT) break;
    if (time >= END || consecutive[i] < 336 || !isEarly(bars, i)) continue;
    const main = trade(bars, i, MAIN);
    if (main.missing) {
      dropped[main.missing]++;
      i = main.exit;
      continue;
    }

    dates.add(date(time));
    dates.add(date(time - 4 * H));
    if (study && (mode === "study-train" || time >= SPLIT)) {
      const recent = bars.slice(i - 168, i);
      const [, , , , close, qv, tbq] = bars[i];
      const baseline = median(recent.map(bar => bar[5]));
      let high = -Infinity;
      const index = i + historyOffset;
      for (let j = index - 1; j >= Math.max(0, index - 720); j--) {
        if (history[j + 1][0] - history[j][0] !== H) break;
        high = Math.max(high, history[j][2]);
      }
      const now = deriv?.oi[time];
      const previous = deriv?.oi[time - 4 * H];
      rows.push({
        symbol, time, main: main.gross, oiNow: now ?? null,
        F1: Number.isFinite(now) && previous > 0 ? now / previous - 1 : null,
        F3: fundingBefore(deriv?.fr ?? [], time),
        F4: baseline > 0 ? qv / baseline : null,
        F5: qv > 0 ? tbq / qv : null,
        F6: Math.max(...recent.map(bar => bar[2])) / Math.min(...recent.map(bar => bar[3])) - 1,
        F7: high > 0 ? close / high - 1 : null,
        F9: close / bars[i - 1][4] - 1,
        F10: old.has(symbol) ? "老币" : "新币",
      });
    }
    if (mode === "run") {
      const reference = trade(bars, i, REFERENCE);
      if (reference.missing) referenceDropped[reference.missing]++;
      const now = deriv?.oi[time];
      const previous = deriv?.oi[time - 4 * H];
      rows.push({
        symbol, time, main: main.gross, reference: reference.gross,
        oi: Number.isFinite(now) && previous > 0 ? now / previous - 1 : null,
        funding: fundingBefore(deriv?.fr ?? [], time),
        lead: firstLaterRun(bars, consecutive, i),
      });
    }
    i = main.exit;
  }
  if (dates.size) need[symbol] = [...dates].sort();
}

if (study) {
  console.log(JSON.stringify(rows));
  process.exit(0);
}

const filesNeeded = Object.entries(need).flatMap(([symbol, days]) =>
  days.map(day => `${root}/data/metrics/${symbol}/${day}.zip`));
if (mode === "need") {
  writeFileSync(`${root}/need.json`, JSON.stringify(need));
  console.log({ listed: symbols.length, covered, signalSymbols: Object.keys(need).length, metricsDays: filesNeeded.length, dropped });
  process.exit(0);
}

function stats(trades, method, fee = FEE) {
  const returns = trades.filter(row => row[method] !== null).map(row => row[method] - fee);
  const wins = returns.filter(value => value > 0);
  const sum = values => values.reduce((total, value) => total + value, 0);
  const gain = sum(wins);
  const loss = -sum(returns.filter(value => value < 0));
  const n = returns.length;
  return n ? { n, win: wins.length / n, mean: sum(returns) / n, pf: loss ? gain / loss : gain ? Infinity : null } : { n };
}

const percent = value => value == null ? "—" : `${(value * 100).toFixed(2)}%`;
const number = value => value == null ? "—" : value.toFixed(3);
const groups = {
  E0: () => true,
  H1: row => row.oi === null ? null : row.oi >= 0.10,
  H2: row => row.funding === null ? null : row.funding <= 0,
  H3: row => row.oi === null || row.funding === null ? null : row.oi >= 0.10 && row.funding <= 0,
};
const periods = {
  全样本: () => true,
  前段: row => row.time < SPLIT,
  验证段: row => row.time >= SPLIT,
  老币: row => old.has(row.symbol),
  新币: row => !old.has(row.symbol),
};

function splitRows(label, period) {
  const eligible = rows.filter(periods[period]);
  return [true, false].map(value => eligible.filter(row => groups[label](row) === value));
}

const cell = value => value.n ? `${value.n} / ${percent(value.win)} / ${percent(value.mean)} / ${number(value.pf)}` : "0 / — / — / —";
const metricsDownloaded = filesNeeded.filter(existsSync).length;
for (const [key, value] of Object.entries({
  名单币数: symbols.length,
  有K线币数: covered,
  有E0成交币数: Object.keys(need).length,
  所需metrics文件: filesNeeded.length,
  已下载metrics文件: metricsDownloaded,
  metrics文件缺失比例: percent(filesNeeded.length ? 1 - metricsDownloaded / filesNeeded.length : null),
  E0成交笔数: rows.length,
  主口径中断丢弃: dropped.gap,
  主口径末尾丢弃: dropped.end,
  参考口径中断丢弃: referenceDropped.gap,
  参考口径末尾丢弃: referenceDropped.end,
})) console.log(`- ${key}：${value}`);
for (const [label, test] of Object.entries(groups).slice(1)) {
  const missing = rows.filter(row => test(row) === null).length;
  console.log(`- ${label} 缺失：${missing}/${rows.length}（${percent(missing / rows.length)}）`);
}
console.log(`- E0 毛收益盈亏比：${number(stats(rows, "main", 0).pf)}`);

for (const [method, title] of [["main", "主口径"], ["reference", "参考口径"]]) {
  console.log(`\n## ${title}\n\n| 假设 | 样本 | 信号组 | 对照组 |\n| --- | --- | --- | --- |`);
  for (const label of Object.keys(groups)) {
    for (const period of Object.keys(periods)) {
      const [signal, control] = splitRows(label, period);
      console.log(`| ${label} | ${period} | ${cell(stats(signal, method))} | ${label === "E0" ? "—" : cell(stats(control, method))} |`);
    }
  }
}

console.log("\n## 提前量\n\n| 信号组 | 14 天内触发主升 | 中位提前小时 | 主升入场价相对涨幅中位数 |\n| --- | --- | --- | --- |");
for (const [label, test] of Object.entries(groups)) {
  const signal = rows.filter(row => test(row) === true);
  const paired = signal.flatMap(row => row.lead ? [row.lead] : []);
  console.log(`| ${label} | ${paired.length}/${signal.length}（${percent(signal.length ? paired.length / signal.length : null)}） | ${median(paired.map(lead => lead.hours)) ?? "—"} | ${percent(median(paired.map(lead => lead.gain)))} |`);
}

console.log("\n## 采纳判定\n\n| 假设 | 1. 笔数（全/前/验） | 2. 盈亏比（全/前/验） | 3. 盈亏比差（前/验） | 判定 |\n| --- | --- | --- | --- | --- |");
const status = pass => pass ? "通过" : "不通过";
for (const label of Object.keys(groups).slice(1)) {
  const [[all], [early, earlyControl], [validation, validationControl]] =
    ["全样本", "前段", "验证段"].map(period => splitRows(label, period).map(group => stats(group, "main")));
  const earlyEdge = early.pf == null || earlyControl.pf == null ? null : early.pf - earlyControl.pf;
  const validationEdge = validation.pf == null || validationControl.pf == null ? null : validation.pf - validationControl.pf;
  const countPass = all.n >= 100 && early.n >= 30 && validation.n >= 30;
  const pfPass = all.pf >= 1.15 && early.pf >= 1.05 && validation.pf >= 1.05;
  const edgePass = earlyEdge >= 0.15 && validationEdge >= 0.15;
  console.log(`| ${label} | ${all.n} / ${early.n} / ${validation.n}，${status(countPass)} | ${[all.pf, early.pf, validation.pf].map(number).join(" / ")}，${status(pfPass)} | ${number(earlyEdge)} / ${number(validationEdge)}，${status(edgePass)} | **${status(countPass && pfPass && edgePass)}** |`);
}
