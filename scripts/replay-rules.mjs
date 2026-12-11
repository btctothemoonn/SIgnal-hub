// 妖币雷达 rule replay: run the live rule functions over recorded hourly bars, optionally against another revision.
//
//   node --experimental-strip-types --experimental-transform-types scripts/replay-rules.mjs [options]
//
//   --data <file.json.gz>   replay dataset (default: the committed golden fixture; full data: scripts/replay-export.mjs)
//   --base <git-ref>        also replay the rules of <git-ref> and print what changed (e.g. --base origin/main)
//   --with-15m-events       pass the dataset's recorded 15-minute confirmations (checks against the live ledger;
//                           leave off for rule diffs, the events were fixed by the live rules)
//   --out <file.json>       write the head digest (and diff) as JSON
//   --update-golden         rewrite src/lib/runner-replay-golden.json from the golden fixture (after a deliberate change)
//
// See docs/rule-replay.md.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN_FIXTURE = join(root, "src/lib/runner-replay-fixture.json.gz");
const GOLDEN_DIGEST = join(root, "src/lib/runner-replay-golden.json");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

const replay = await import(pathToFileURL(join(root, "src/lib/runner-replay.ts")).href);
const loadFixture = (path) => JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));

if (flag("update-golden")) {
  const digest = replay.replayDigest(replay.replayRunners(loadFixture(GOLDEN_FIXTURE)));
  const before = existsSync(GOLDEN_DIGEST) ? JSON.parse(readFileSync(GOLDEN_DIGEST, "utf8")) : null;
  writeFileSync(GOLDEN_DIGEST, JSON.stringify(digest, null, 1) + "\n");
  if (!before) console.log(`Wrote ${GOLDEN_DIGEST} (${digest.entries.length} entries).`);
  else {
    const diff = replay.diffReplayDigests(before, digest);
    console.log(diff.same ? "Golden unchanged." : report(diff, "previous golden", "working tree"));
  }
  process.exit(0);
}

const fixture = loadFixture(resolve(option("data") ?? GOLDEN_FIXTURE));
const events = flag("with-15m-events") ? fixture.events ?? [] : [];
const started = Date.now();
const head = replay.replayDigest(replay.replayRunners(fixture, { events }));
console.log(`Replayed ${head.symbols} coins, ${head.snapshots} hourly snapshots (${head.range.from} → ${head.range.to}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(groupTable(head.groups));

let diff = null;
const baseRef = option("base");
if (baseRef) {
  const rules = await loadRulesAt(baseRef);
  const base = replay.replayDigest(replay.replayRunners(fixture, { events, rules }));
  diff = replay.diffReplayDigests(base, head);
  console.log("\n" + (diff.same ? `No change against ${baseRef}.` : report(diff, baseRef, "working tree")));
}
if (option("out")) writeFileSync(resolve(option("out")), JSON.stringify({ head, diff }, null, 1) + "\n");

// Rule functions of another revision: extract its src/lib and import the rule modules from there.
async function loadRulesAt(ref) {
  const commit = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: root, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "rule-replay-"));
  try {
    execFileSync("sh", ["-c", 'git archive "$1" src/lib | tar -x -C "$2"', "sh", commit, dir], { cwd: root });
    const runners = await import(pathToFileURL(join(dir, "src/lib/market-runners.ts")).href);
    const ledger = await import(pathToFileURL(join(dir, "src/lib/signal-ledger.ts")).href);
    const live = replay.LIVE_RUNNER_REPLAY_RULES;
    const missing = [];
    const pick = (module, name) => module[name] ?? (missing.push(name), live[name]);
    const rules = {
      buildRunnerSnapshot: pick(runners, "buildRunnerSnapshot"),
      isRunnerSymbol: pick(runners, "isRunnerSymbol"),
      runnerLedgerCandidates: pick(ledger, "runnerLedgerCandidates"),
      freshLedgerEntries: pick(ledger, "freshLedgerEntries"),
      settleCryptoEntry: pick(ledger, "settleCryptoEntry"),
      summarizeLedger: pick(ledger, "summarizeLedger"),
      historyMs: runners.RUNNER_HISTORY_MS ?? live.historyMs,
      minHours: runners.RUNNER_RULES?.minHours ?? live.minHours,
      early: runners.classifyRunnerEarly && ledger.runnerEarlyLedgerEntry
        ? { classify: runners.classifyRunnerEarly, entry: ledger.runnerEarlyLedgerEntry }
        : undefined,
    };
    if (missing.length) console.log(`Note: ${ref} has no ${missing.join(", ")}; using the working tree's.`);
    return rules;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fmt(value, digits = 1) {
  return value === null || value === undefined ? "—" : typeof value === "number" ? value.toFixed(digits) : String(value);
}

function groupTable(groups) {
  const rows = [["组", "信号", "已结算", "进行中", "交易", "胜率%", "均益%", "盈亏比"]];
  for (const g of groups) rows.push([g.key, g.total, g.settled, g.open, g.trades, fmt(g.winRatePct), fmt(g.meanGrossPct, 2), fmt(g.profitFactor, 2)]);
  return rows.map(row => "| " + row.join(" | ") + " |").join("\n");
}

function report(diff, baseLabel, headLabel) {
  const lines = [`Changes: ${headLabel} vs ${baseLabel}`, ""];
  lines.push(`| 组 | 信号 ${baseLabel} → ${headLabel} | 交易 | 胜率% | 均益% | 盈亏比 |`, "| --- | --- | --- | --- | --- | --- |");
  for (const { key, base, head } of diff.groups) {
    const pair = (field, digits) => `${fmt(base?.[field], digits)} → ${fmt(head[field], digits)}`;
    lines.push(`| ${key} | ${pair("total", 0)} | ${pair("trades", 0)} | ${pair("winRatePct")} | ${pair("meanGrossPct", 2)} | ${pair("profitFactor", 2)} |`);
  }
  const list = (title, rows, show) => {
    if (!rows.length) return;
    lines.push("", `${title} (${rows.length})`);
    for (const row of rows.slice(0, 40)) lines.push(`- ${show(row)}`);
    if (rows.length > 40) lines.push(`- … ${rows.length - 40} more`);
  };
  const trade = (entry) => entry.trade ? `${entry.trade.reason} ${fmt(entry.trade.grossPct, 2)}%` : entry.status;
  list("Added", diff.added, entry => `${entry.id} @${entry.entryPrice} → ${trade(entry)}`);
  list("Removed", diff.removed, entry => `${entry.id} @${entry.entryPrice} → ${trade(entry)}`);
  list("Changed", diff.changed, ({ before, after }) => `${after.id}: @${before.entryPrice} ${trade(before)} → @${after.entryPrice} ${trade(after)}`);
  return lines.join("\n");
}
