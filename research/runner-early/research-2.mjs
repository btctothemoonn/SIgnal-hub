import { readFileSync, writeFileSync } from "node:fs";

const [root, phase] = process.argv.slice(2);
if (!root || !["train", "validation"].includes(phase)) {
  throw new Error("Usage: node research-2.mjs <data-directory> train|validation");
}

const metrics = ["OI4h", "OI24h", "资金费", "放量倍数", "主动买入占比",
  "起涨前横盘宽度", "距 30 天高点", "BTC 24h 涨跌", "1h 涨幅", "新老币"];
const read = path => JSON.parse(readFileSync(path, "utf8"));
const file = name => new URL(name, import.meta.url);
const data = stage => read(`${root}/study-2/${stage}-features.json`);
const print = value => value == null ? "—" : value.toFixed(3);
const raw = value => JSON.stringify(value, (_, item) => item === Infinity ? "Infinity" : item, 2);

function stats(rows) {
  let gain = 0;
  let loss = 0;
  for (const row of rows) {
    const net = row.main - 0.002;
    if (net > 0) gain += net;
    if (net < 0) loss -= net;
  }
  return { n: rows.length, pf: loss ? gain / loss : gain ? Infinity : null };
}

function quantile(sorted, p) {
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
}

function edge(group, other) {
  if (group.pf == null || other.pf == null) return null;
  if (group.pf === other.pf) return 0;
  return group.pf - other.pf;
}

function ends(id, rows) {
  const valid = rows.filter(row => row[id] != null);
  const missing = rows.length - valid.length;
  if (id === "F10") {
    const bins = ["老币", "新币"].map(value => stats(valid.filter(row => row[id] === value)));
    return { id, missing, cutoffs: ["老币", "新币"], bins };
  }
  if (!valid.length) return { id, missing, cutoffs: [], bins: Array.from({ length: 5 }, () => stats([])) };
  const sorted = valid.map(row => row[id]).sort((a, b) => a - b);
  const cutoffs = [0.2, 0.4, 0.6, 0.8].map(p => quantile(sorted, p));
  if (cutoffs[0] === cutoffs[3]) throw new Error(`${id}: Q1 and Q5 boundaries coincide`);
  const groups = Array.from({ length: 5 }, () => []);
  for (const row of valid) {
    const value = row[id];
    const index = value >= cutoffs[3] ? 4 : cutoffs.findIndex(cutoff => value <= cutoff);
    groups[index].push(row);
  }
  return { id, missing, cutoffs, bins: groups.map(stats) };
}

function candidate({ id, cutoffs, bins }) {
  const low = bins[0];
  const high = bins.at(-1);
  const preferLow = (low.pf ?? -Infinity) >= (high.pf ?? -Infinity);
  const [best, other] = preferLow ? [low, high] : [high, low];
  const delta = edge(best, other);
  const checks = { pf: best.pf >= 1.15, n: best.n >= 30, edge: delta >= 0.30 };
  const condition = {
    indicator: id,
    direction: id === "F10" ? "==" : preferLow ? "<=" : ">=",
    threshold: preferLow ? cutoffs[0] : cutoffs.at(-1),
  };
  return { condition, best, other, delta, checks, eligible: Object.values(checks).every(Boolean) };
}

function compare(rows, conditions) {
  const group = [];
  const comparison = [];
  let comparisonMissing = 0;
  for (const row of rows) {
    const missing = conditions.some(({ indicator }) => row[indicator] == null);
    const match = !missing && conditions.every(({ indicator, direction, threshold }) => {
      const value = row[indicator];
      if (direction === "<=") return value <= threshold;
      if (direction === ">=") return value >= threshold;
      return value === threshold;
    });
    (match ? group : comparison).push(row);
    if (missing) comparisonMissing++;
  }
  const [signal, control] = [stats(group), stats(comparison)];
  return { e0: stats(rows), signal, control, comparisonMissing, delta: edge(signal, control) };
}

function train() {
  const { rows, oiDays, oiMissingDays } = data("train");
  const tables = metrics.map((_, i) => ends(`F${i + 1}`, rows));
  const candidates = tables.map(candidate);
  const ranked = candidates.filter(item => item.eligible)
    .sort((a, b) => b.best.pf - a.best.pf);
  const top = ranked.slice(0, 2).map(item => item.condition);
  const intersection = top.length === 2 ? compare(rows, top).signal.n : null;
  const rule = !top.length ? null : intersection !== null && intersection < 30 ? top.slice(0, 1) : top;
  return { e0: stats(rows), oiDays, oiMissingDays, tables, candidates, ranked, intersection, rule };
}

const cell = group => `${group.n} / ${print(group.pf)}`;
const status = pass => pass ? "通过" : "未通过";
const describe = ({ indicator, direction, threshold }) => `${indicator} ${direction} ${threshold}`;

function trainingReport(result) {
  const table = result.tables.map(({ id, bins, cutoffs, missing }, i) => {
    const cells = bins.map(cell);
    if (id === "F10") cells.splice(1, 0, "—", "—", "—");
    return `| ${id} ${metrics[i]} | ${missing} | ${cells.join(" | ")} | ${cutoffs.join(" / ")} |`;
  });
  const checks = result.candidates.map(({ condition, best, other, delta, checks, eligible }) =>
    `| ${describe(condition)} | ${cell(best)} | ${cell(other)} | ${print(delta)} | ${status(checks.pf)} | ${status(checks.n)} | ${status(checks.edge)} | ${status(eligible)} |`);
  const selected = result.rule ? result.rule.map(describe).join(" 且 ") : "无";
  const ranking = result.ranked.map(item => item.condition.indicator).join("、") || "无";
  const choice = result.intersection == null ? "" :
    `前两项交集 ${result.intersection} 笔，${result.intersection < 30 ? "低于 30 笔，回退到第一名" : "达到 30 笔，保留两个条件"}。`;
  return `# 起涨点赢家与输家的指标对比

按 [第二步预登记](PREREGISTRATION-2.md) 执行。第一步 H1–H3 已在全样本看过 OI4h ≥10% 和 FR ≤0 两个固定阈值。

## 训练段（UTC 2026 年 5–8 月）

第一步主口径 E0 共 ${cell(result.e0)}（笔数 / 扣除 0.2% 后的盈亏比）。连续指标按有效值的 R type 7 五分位切点分档，同值同档。Q1 ≤ p20，Q5 ≥ p80，Q2–Q4 依次用 p40、p60 分档，且 Q4 < p80。F10 在首末列分别列出老币和新币。F2 查找 h−24h 所在的 ${result.oiDays} 个币种日文件，其中 ${result.oiMissingDays} 个无归档。

| 指标 | 缺失 | Q1 / 老币 | Q2 | Q3 | Q4 | Q5 / 新币 | 切点（原值） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
${table.join("\n")}

训练段比较 10 个指标的 20 个端组。只检查较好端与另一端，判定使用未舍入数值。

| 较好端条件 | 较好端 | 另一端 | 盈亏比差 | 盈亏比 ≥1.15 | 笔数 ≥30 | 差值 ≥0.30 | 有区分度 |
| --- | ---: | ---: | ---: | --- | --- | --- | --- |
${checks.join("\n")}

合格指标按较好端盈亏比降序排列，同分按 F 编号升序。排序结果为 ${ranking}。${choice}冻结规则为 **${selected}**。${result.rule ? "" : "按预登记判定「没有找到区分度」，第二步结束。"}
`;
}

function validationReport(result) {
  const { validation, checks, reference, passed, oiDays, oiMissingDays } = result;
  const rows = Object.entries({ 验证段: validation, ...reference }).map(([label, row]) =>
    `| ${label} | ${cell(row.e0)} | ${cell(row.signal)} | ${cell(row.control)} | ${row.comparisonMissing} | ${print(row.delta)} |`);
  return `## 验证段（UTC 2026 年 9–11 月）

沿用训练段提交的规则。E0 其余笔包含所选指标缺失的交易。F2 查找 h−24h 所在的 ${oiDays} 个币种日文件，其中 ${oiMissingDays} 个无归档。

| 验证门槛 | 实际值 | 判定 |
| --- | ---: | --- |
| 规则组 ≥30 笔 | ${validation.signal.n} | ${status(checks.n)} |
| 规则组盈亏比 ≥1.15 | ${print(validation.signal.pf)} | ${status(checks.pf)} |
| 较 E0 其余笔高 ≥0.15 | ${print(validation.delta)} | ${status(checks.edge)} |

最终判定为 **${passed ? "通过" : "不通过，结题"}**。${passed ? "按预登记进入异动页观察区和记分卡模拟交易。实盘满 30 笔且盈亏比 ≥1.15 后再讨论推送。" : ""}

## 全样本及新老币参考

全样本、新老币结果仅作参考。各组数值为笔数 / 扣费后盈亏比。

| 样本 | E0 全部 | 规则组 | E0 其余笔 | 其余笔中指标缺失 | 盈亏比差 |
| --- | ---: | ---: | ---: | ---: | ---: |
${rows.join("\n")}
`;
}

function reproduction(hasRule) {
  return `## 复现

从仓库根目录执行。使用 Node.js 24、Python 3 和 curl。若需重建第一步数据，先参照 [第一步复现说明](README.md#复现)。

\`\`\`bash
set -euo pipefail
D=/home/orca/Claude-Workspace/research-data/runner-early
R=research/runner-early
mkdir -p "$D/study-2"
node "$R/research.mjs" "$D" study-train > "$D/study-2/train-e0.json"
python3 -I "$R/download-2.py" "$D" train
node "$R/research-2.mjs" "$D" train
\`\`\`
${hasRule ? `
先提交训练产物及冻结规则，再执行验证命令。

\`\`\`bash
node "$R/research.mjs" "$D" study-validation > "$D/study-2/validation-e0.json"
python3 -I "$R/download-2.py" "$D" validation
node "$R/research-2.mjs" "$D" validation
\`\`\`
` : ""}
原始数值和判定见 [results-2.txt](results-2.txt)。
`;
}

const rulePath = file("rule-2.json");
if (phase === "train") {
  const result = train();
  const frozen = result.rule ? { rule: result.rule, training: result.tables } : { rule: null };
  writeFileSync(rulePath, `${raw(frozen)}\n`);
  writeFileSync(`${root}/study-2/train-result.json`, `${raw(result)}\n`);
  writeFileSync(`${root}/study-2/train-report.md`, trainingReport(result));
  writeFileSync(file("results-2.txt"), `训练段\n${raw(result)}\n`);
  const pending = result.rule ? "待运行。" : "按预登记跳过。";
  writeFileSync(file("README-2.md"), `${trainingReport(result)}\n## 验证段\n\n${pending}\n\n## 全样本及新老币参考\n\n${result.rule ? "待计算。" : "全样本、老币和新币参考结果均未计算。"}\n\n${reproduction(Boolean(result.rule))}`);
} else {
  const { rule } = read(rulePath);
  if (!rule) throw new Error("Training selected no rule");
  const training = data("train");
  const { rows, oiDays, oiMissingDays } = data("validation");
  const all = [...training.rows, ...rows];
  const validation = compare(rows, rule);
  const checks = { n: validation.signal.n >= 30, pf: validation.signal.pf >= 1.15, edge: validation.delta >= 0.15 };
  const result = {
    rule, oiDays, oiMissingDays, validation, checks, passed: Object.values(checks).every(Boolean),
    reference: {
      全样本: compare(all, rule),
      老币: compare(all.filter(row => row.F10 === "老币"), rule),
      新币: compare(all.filter(row => row.F10 === "新币"), rule),
    },
  };
  const trainingRaw = readFileSync(`${root}/study-2/train-result.json`, "utf8");
  const trainingMd = readFileSync(`${root}/study-2/train-report.md`, "utf8");
  writeFileSync(file("results-2.txt"), `训练段\n${trainingRaw}\n验证段及参考\n${raw(result)}\n`);
  writeFileSync(file("README-2.md"), `${trainingMd}\n${validationReport(result)}\n${reproduction(true)}`);
}
