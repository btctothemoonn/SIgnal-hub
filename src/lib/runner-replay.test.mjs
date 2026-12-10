import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  LIVE_RUNNER_REPLAY_RULES, diffReplayDigests, replayDigest, replayRunners,
} from "./runner-replay.ts";
import { freshLedgerEntries } from "./signal-ledger.ts";

const HOUR = 3_600_000;
const fixture = JSON.parse(gunzipSync(readFileSync(new URL("./runner-replay-fixture.json.gz", import.meta.url))).toString("utf8"));
const golden = JSON.parse(readFileSync(new URL("./runner-replay-golden.json", import.meta.url), "utf8"));

test("golden replay: the live 妖币雷达 rules reproduce the recorded signals and settlements", () => {
  const digest = replayDigest(replayRunners(fixture));
  const diff = diffReplayDigests(golden, digest);
  const summary = [
    `added ${diff.added.length}: ${diff.added.slice(0, 5).map(entry => entry.id).join(", ")}`,
    `removed ${diff.removed.length}: ${diff.removed.slice(0, 5).map(entry => entry.id).join(", ")}`,
    `changed ${diff.changed.length}: ${diff.changed.slice(0, 5).map(change => change.after.id).join(", ")}`,
    "If this rule change is intended, run: node --experimental-strip-types --experimental-transform-types scripts/replay-rules.mjs --update-golden",
    "and put the printed change table in the commit message (docs/rule-replay.md).",
  ].join("\n");
  assert.ok(diff.same, `Rule replay changed against src/lib/runner-replay-golden.json\n${summary}`);
  assert.deepEqual(digest, golden);
});

test("golden fixture covers every runner signal and outcome the scorecard tracks", () => {
  const kinds = new Set(golden.entries.map(entry => `${entry.kind}:${entry.variant ?? ""}`));
  for (const kind of ["runner_run:", "runner_watch:", "runner_exit:strong", "runner_exit:medium"]) assert.ok(kinds.has(kind), kind);
  const reasons = new Set(golden.entries.flatMap(entry => entry.trade ? [entry.trade.reason] : []));
  for (const reason of ["stop", "trail", "bounce", "time"]) assert.ok(reasons.has(reason), reason);
  assert.ok(golden.entries.some(entry => entry.status === "open"));
  // Gold tokens stay out of the board, as in the worker.
  assert.ok(fixture.coinSymbols.includes("PAXGUSDT"));
  assert.equal(golden.entries.some(entry => entry.id.includes("PAXGUSDT")), false);
  assert.equal(golden.symbols, fixture.coinSymbols.length - 1);
});

function syntheticFixture(hours) {
  const start = Date.UTC(2026, 10, 1);
  const rows = Array.from({ length: hours }, (_, i) => [start + i * HOUR, 1 + i / 1000, null, null, null, null, null]);
  return { start, fixture: { format: "runner-replay-v1", columns: [], exportedAt: "", coinSymbols: ["AAAUSDT", "PAXGUSDT", "USDCUSDT"], series: { AAAUSDT: rows, PAXGUSDT: rows } } };
}

test("each snapshot sees the history window and only the 15-minute events already recorded", () => {
  const { start, fixture: data } = syntheticFixture(260);
  const calls = [];
  const rules = {
    ...LIVE_RUNNER_REPLAY_RULES,
    buildRunnerSnapshot(series, nowMs, events) {
      const bars = series.get("AAAUSDT");
      calls.push({ symbols: [...series.keys()], first: bars[0].hourMs, last: bars.at(-1).hourMs, nowMs, events: events.map(event => event.at) });
      return { hourMs: bars.at(-1).hourMs, computedAt: new Date(nowMs).toISOString(), universe: series.size, coins: [], checks: [] };
    },
    historyMs: 100 * HOUR,
  };
  const late = start + 250 * HOUR + 30 * 60_000;
  const result = replayRunners(data, { rules, events: [{ symbol: "AAAUSDT", kind: "trail", at: late, price: 1 }] });
  assert.equal(result.fromMs, start + 240 * HOUR);
  // One warm-up snapshot before the ledger starts, then one per hour to the end of the data.
  assert.equal(calls.length, 21);
  assert.equal(calls[0].last, start + 239 * HOUR);
  for (const call of calls) {
    assert.deepEqual(call.symbols, ["AAAUSDT"]);
    assert.equal(call.first, call.last - 100 * HOUR);
    assert.equal(call.nowMs, call.last + HOUR + 3 * 60_000);
    assert.deepEqual(call.events, call.last >= start + 250 * HOUR ? [late] : []);
  }
});

test("replay refuses unknown fixtures and data shorter than the warm-up", () => {
  assert.throws(() => replayRunners({ ...fixture, format: "other" }), /Unsupported replay fixture/);
  assert.throws(() => replayRunners(syntheticFixture(100).fixture), /shorter than the warm-up/);
});

test("digest diff reports added, removed and changed signals", () => {
  const entry = (id, grossPct) => ({ id, kind: "runner_run", variant: null, entryAt: "", entryPrice: 1, status: "settled", trade: { exitAt: "", reason: "trail", grossPct } });
  const base = { groups: [{ key: "run", total: 2 }], entries: [entry("a", 1), entry("b", 2)] };
  const head = { groups: [{ key: "run", total: 2 }], entries: [entry("b", 3), entry("c", 1)] };
  const diff = diffReplayDigests(base, head);
  assert.deepEqual(diff.added.map(row => row.id), ["c"]);
  assert.deepEqual(diff.removed.map(row => row.id), ["a"]);
  assert.deepEqual(diff.changed.map(change => [change.before.trade.grossPct, change.after.trade.grossPct]), [[2, 3]]);
  assert.equal(diff.same, false);
  assert.equal(diffReplayDigests(base, base).same, true);
});

test("a 启动观察 is not recorded again within 72h; other signals always pass", () => {
  const row = (kind, signalAt) => ({ id: `${kind}:${signalAt}`, kind, symbol: "AAAUSDT", signalAt });
  const last = 1_000 * HOUR;
  const latest = () => last;
  const kept = freshLedgerEntries([
    row("runner_watch", last + 71 * HOUR), row("runner_watch", last + 72 * HOUR), row("runner_watch", last),
    row("runner_run", last + HOUR), row("runner_exit", last + HOUR),
  ], latest).map(entry => entry.id);
  assert.deepEqual(kept, [`runner_watch:${last + 72 * HOUR}`, `runner_watch:${last}`, `runner_run:${last + HOUR}`, `runner_exit:${last + HOUR}`]);
  assert.equal(freshLedgerEntries([row("runner_watch", last)], () => null).length, 1);
});
