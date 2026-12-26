import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  LEDGER_RULES,
  LEDGER_RULE_VERSION,
  SCORECARD_DEFINITIONS,
  SCORECARD_GROUPS,
  SCORECARD_PUSH_KEYS,
  cryptoScorecard,
  boardScorecard,
  buildScorecardSnapshot,
  createSignalLedgerRepo,
  equityLedgerCandidates,
  fundingCostPct,
  needsFunding,
  runnerLedgerCandidates,
  scorecardStatusPushes,
  settleCryptoEntry,
  settleEquityEntry,
  summarizeLedger,
  withFunding,
} from "./signal-ledger.ts";
import { observeSummary, progressCell, tradeOpenText } from "./scorecard-format.ts";
import { createTriggerRecorder } from "./market-trigger-snapshots.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { runMarketSignalsCycle } from "./market-signals-worker.ts";
import { usSessionOn } from "./us-market-calendar.ts";

const H = 3_600_000;
const D = 24 * H;
const T = Date.parse("2026-12-10T00:00:00.000Z"); // an hour boundary
const START = T - 10 * D; // ledger start

const base = { asOfMs: T, price: 2, oi24Pct: 5, funding: 0.0001, spark: [], sparkStartMs: T };
const run = (over = {}) => ({ ...base, symbol: "RUNUSDT", stage: "running", startedAt: T, base: 1, baseAt: T - 100 * H, peak: 2, peakAt: T,
  trail: 1.5, gainPct: 100, peakGainPct: 100, drawdownPct: 0, ...over });
const exit = (over = {}) => ({ ...base, symbol: "EXUSDT", stage: "exit", strength: "strong", triggeredAt: T, triggerPrice: 2, base: 0.5, baseAt: T - 100 * H,
  peak: 3, peakAt: T - 20 * H, pumpPct: 500, drawdownPct: 33, ...over });
const watch = (over = {}) => ({ ...base, symbol: "WAUSDT", stage: "watch", low: 1.5, lowAt: T - 60 * H, gain3dPct: 33, ...over });
const snap = (coins) => ({ hourMs: T - H, computedAt: new Date(T).toISOString(), universe: 100, coins, checks: [] });

// ---- recording: 妖币雷达
{
  const seenAt = T + 5 * 60_000;
  const marks = new Map([["RUNUSDT", 2.02]]);
  const out = runnerLedgerCandidates(snap([run(), exit(), watch()]), { seenAt, startedAt: START, previous: snap([]), marks });
  assert.deepEqual(out.map(e => [e.id, e.kind, e.direction, e.variant, e.entryAt, e.entryPrice, e.late]), [
    [`runner:run:RUNUSDT:${T}`, "runner_run", "long", null, T, 2, false],
    [`runner:exit:EXUSDT:${T}`, "runner_exit", "short", "strong", T, 2, false],
    [`runner:watch:WAUSDT:${T}`, "runner_watch", "long", null, T, 2, false],
  ]);
  assert.equal(out[0].seenPrice, 2.02);
  assert.equal(out[0].detail.peak, 2);
  assert.equal(out[0].market, "crypto");

  // A run that began before the ledger started is never recorded; a watch needs a previous snapshot without it.
  assert.deepEqual(runnerLedgerCandidates(snap([run({ startedAt: START - H })]), { seenAt, startedAt: START, previous: null }), []);
  assert.deepEqual(runnerLedgerCandidates(snap([watch()]), { seenAt, startedAt: START, previous: null }), []);
  assert.deepEqual(runnerLedgerCandidates(snap([watch()]), { seenAt, startedAt: START, previous: snap([watch()]) }), []);

  // Seen three hours after the run began (a coin new to the universe): late, entry at the latest close.
  const late = runnerLedgerCandidates(snap([run({ startedAt: T - 3 * H, price: 2.4 })]), { seenAt, startedAt: START, previous: snap([]) })[0];
  assert.equal(late.late, true);
  assert.equal(late.entryAt, T);
  assert.equal(late.entryPrice, 2.4);
  assert.equal(late.signalAt, T - 3 * H);

  // An exit confirmed on a 15-minute close enters at that close.
  const quarter = runnerLedgerCandidates(snap([exit({ triggeredAt: T + 15 * 60_000, triggerPrice: 1.9 })]), { seenAt: T + 16 * 60_000, startedAt: START, previous: null })[0];
  assert.equal(quarter.entryAt, T + 15 * 60_000);
  assert.equal(quarter.entryPrice, 1.9);
  assert.equal(quarter.late, false);
}

const hourBars = (from, closes, extra = () => ({})) => closes.map((close, i) => ({ hourMs: from + i * H, close, high: close, low: close, ...extra(i, close) }));
const ledgerRow = (over) => ({ id: "x", market: "crypto", variant: null, seenPrice: null, late: false, status: "open", outcome: null,
  signalAt: T, seenAt: T + 5 * 60_000, entryAt: T, entryPrice: 100, detail: {}, ...over });

// ---- settlement: long trades (hard stop on the bar low, 25% trail on closes, 14 days)
{
  const row = ledgerRow({ kind: "runner_run", symbol: "RUNUSDT", direction: "long", detail: { peak: 100 } });
  // Up to 200, then a close at 149 (< 200 x 0.75 = 150) exits on the trail.
  const closes = [120, 150, 200, 180, 160, 149, 140];
  const { outcome, done } = settleCryptoEntry(row, hourBars(T, closes), T + 7 * H);
  assert.equal(outcome.trade.reason, "trail");
  assert.equal(outcome.trade.exitPrice, 149);
  assert.equal(outcome.trade.grossPct, 49);
  assert.equal(outcome.trade.holdHours, 6);
  assert.equal(outcome.trade.fundingPct, null);
  assert.equal(outcome.horizons["4h"].pct, 80, "the close 4 hours after entry (180)");
  assert.equal(outcome.horizons["4h"].highPct, 100);
  assert.equal(outcome.horizons["24h"].pct, null);
  assert.equal(done, false, "the 7-day horizon is still open");

  // The hourly low touching -15% stops the trade at exactly -15%, even if the close recovers.
  const stopped = settleCryptoEntry(row, hourBars(T, [98, 99, 101], i => (i === 1 ? { low: 84 } : {})), T + 3 * H).outcome.trade;
  assert.deepEqual([stopped.reason, stopped.exitPrice, stopped.grossPct], ["stop", 85, -15]);

  // Still open: the mark and the line that would close it.
  const open = settleCryptoEntry(row, hourBars(T, [110, 130]), T + 2 * H).outcome;
  assert.equal(open.trade, null);
  assert.deepEqual(open.open, { markPct: 30, exitLine: 97.5 });

  // After 14 days the trade closes on time; with every horizon in, the entry is done.
  const flat = settleCryptoEntry(row, hourBars(T, Array(14 * 24 + 5).fill(101)), T + 15 * D);
  assert.equal(flat.outcome.trade.reason, "time");
  assert.equal(flat.outcome.trade.holdHours, 14 * 24);
  assert.equal(flat.done, true);

  // A late entry keeps the board's trail: peak 200 means a close below 150 exits at once.
  const lateRow = ledgerRow({ kind: "runner_run", symbol: "RUNUSDT", direction: "long", late: true, detail: { peak: 200 } });
  assert.equal(settleCryptoEntry(lateRow, hourBars(T, [140]), T + H).outcome.trade.reason, "trail");

  // Bars before the entry are ignored; the bar holding a mid-hour entry counts with its close only.
  const mid = ledgerRow({ kind: "runner_run", symbol: "RUNUSDT", direction: "long", entryAt: T + 15 * 60_000 });
  const midBars = [{ hourMs: T - H, close: 50, high: 50, low: 50 }, { hourMs: T, close: 101, high: 101, low: 80 }];
  assert.equal(settleCryptoEntry(mid, midBars, T + H).outcome.trade, null);
}

// ---- settlement: short trades (stop above the pump peak, 20% bounce off the lowest close)
{
  const row = ledgerRow({ kind: "runner_exit", symbol: "EXUSDT", direction: "short", variant: "strong", detail: { peak: 150 } });
  const bounce = settleCryptoEntry(row, hourBars(T, [90, 70, 85]), T + 3 * H).outcome.trade;
  assert.deepEqual([bounce.reason, bounce.exitPrice, bounce.grossPct], ["bounce", 85, 15]);
  const stopped = settleCryptoEntry(row, hourBars(T, [120, 151]), T + 2 * H).outcome.trade;
  assert.deepEqual([stopped.reason, stopped.grossPct], ["peak", -51]);
  const open = settleCryptoEntry(row, hourBars(T, [80]), T + H).outcome.open;
  assert.deepEqual(open, { markPct: 20, exitLine: 96 });
}

// ---- funding and net returns
{
  const rates = [{ fundingTime: T, fundingRate: 0.01 }, { fundingTime: T + 8 * H, fundingRate: 0.0005 }, { fundingTime: T + 16 * H, fundingRate: -0.0002 }];
  // The entry-time payment is excluded; longs pay positive rates, shorts receive them.
  assert.equal(fundingCostPct("long", rates, T, T + 16 * H), 0.03);
  assert.equal(fundingCostPct("short", rates, T, T + 16 * H), -0.03);
  const trade = { exitAt: T + 16 * H, exitPrice: 1, reason: "time", grossPct: 5, feePct: 0.1, fundingPct: null, netPct: null, holdHours: 16 };
  assert.equal(withFunding(trade, 0.03).netPct, 4.87);
  assert.equal(withFunding(trade, null).netPct, null);
  const row = ledgerRow({ kind: "runner_run", direction: "long", outcome: { horizons: {}, trade, lastBarAt: null } });
  assert.equal(needsFunding(row), true);
  assert.equal(needsFunding({ ...row, outcome: { ...row.outcome, fundingAttempts: LEDGER_RULES.fundingAttempts } }), false);
  assert.equal(needsFunding({ ...row, outcome: { ...row.outcome, trade: withFunding(trade, 0) } }), false);
}

// ---- recording and settlement: US equities
{
  // Thursday 2026-12-10 is a regular session (EST: 14:30-21:00 UTC); Friday 12-11 follows.
  const thu = usSessionOn(Date.parse("2026-12-10T00:00:00Z"));
  const fri = usSessionOn(Date.parse("2026-12-11T00:00:00Z"));
  const wed = usSessionOn(Date.parse("2026-12-09T00:00:00Z"));
  assert.equal(thu.open, Date.parse("2026-12-10T14:30:00Z"));
  const state = (over) => ({ symbol: "AAAUSDT", lastSession: wed.key, lastClose: 100, prevClose: 98, open30: 99, liveOpen30: null,
    sessionVolume: 5_000_000, offVolume: 2_000_000, spark: [], ...over });
  const equitySnap = (symbols) => ({ hourMs: 0, computedAt: "", lastSession: wed.key, symbols });

  // Pre-open: the latest bar closes at 14:00 UTC (open - 30m) at 94, 6% under Wednesday's close.
  const preHour = thu.open - 30 * 60_000 - H;
  const series = new Map([["AAAUSDT", [{ hourMs: preHour, close: 94, quoteVolume: 1 }]], ["TQQQUSDT", [{ hourMs: preHour, close: 50, quoteVolume: 1 }]]]);
  const pre = equityLedgerCandidates({ snapshot: equitySnap([state(), state({ symbol: "TQQQUSDT" })]), series, hourMs: preHour,
    seenAt: thu.open - 27 * 60_000, startedAt: START });
  assert.deepEqual(pre.map(e => [e.id, e.kind, e.variant, e.direction, e.entryPrice, e.signalAt, e.late]), [
    [`equity:offhours:AAAUSDT:${thu.key}`, "equity_offhours", "down", "short", 94, thu.open - 30 * 60_000, false],
  ], "leveraged ETFs are left out");
  assert.equal(pre[0].detail.movePct, -6);
  // Below the move threshold or the session volume floor: nothing.
  assert.deepEqual(equityLedgerCandidates({ snapshot: equitySnap([state({ sessionVolume: 1_000 })]), series, hourMs: preHour, seenAt: thu.open - 27 * 60_000, startedAt: START }), []);

  // In session after 10:00 New York: today's gap from the open+30m close.
  const gap = equityLedgerCandidates({ snapshot: equitySnap([state({ liveOpen30: 92 })]), series: new Map(), hourMs: thu.open - 30 * 60_000,
    seenAt: thu.open + 33 * 60_000, startedAt: START });
  assert.deepEqual(gap.map(e => [e.id, e.variant, e.entryPrice, e.signalAt, e.detail.gapPct]), [[`equity:gap:AAAUSDT:${thu.key}`, "down", 92, thu.open + 30 * 60_000, -8]]);

  // A breakdown keyed by its trigger session.
  const bd = equityLedgerCandidates({ snapshot: equitySnap([state({ breakdown: { pumpPct: 40, peak: 140, peakSession: "2026-12-01", base: 100,
    triggerSession: wed.key, triggerPrice: 100, strong: true, lowSince: 100 } })]), series: new Map(), hourMs: wed.close - H, seenAt: wed.close + 3 * 60_000, startedAt: START });
  assert.deepEqual(bd.map(e => [e.id, e.variant, e.entryAt, e.entryPrice, e.late]), [[`equity:breakdown:AAAUSDT:${wed.key}`, "strong", wed.close, 100, false]]);

  // Settlement of the gap: rest of the day from open+30m, then Friday close to close.
  const at = (session, offsetMs, close) => ({ hourMs: session + offsetMs - H, close, quoteVolume: 1 });
  const bars = [at(thu.open, 30 * 60_000, 92), at(thu.close, 0, 90), at(fri.close, 0, 85.5)];
  const gapRow = { ...gap[0] };
  const half = settleEquityEntry(gapRow, bars.slice(0, 2), thu.close + H);
  assert.deepEqual(half.outcome.horizons, { day: { pct: -2.1739 }, next: { pct: null } });
  assert.equal(half.done, false);
  const full = settleEquityEntry(gapRow, bars, fri.close + H);
  assert.deepEqual(full.outcome.horizons, { day: { pct: -2.1739 }, next: { pct: -5 } });
  assert.equal(full.done, true);

  // Breakdown short: out on a 12% bounce off the lowest session close.
  const mon = usSessionOn(Date.parse("2026-12-14T00:00:00Z"));
  const bdBars = [at(thu.close, 0, 95), at(fri.close, 0, 90), at(mon.close, 0, 101)];
  const settled = settleEquityEntry({ ...bd[0] }, bdBars, mon.close + H);
  assert.deepEqual([settled.outcome.trade.reason, settled.outcome.trade.grossPct], ["bounce", -1]);
  assert.deepEqual(settled.outcome.horizons.s1, { pct: -5 });
  assert.equal(settled.outcome.horizons.s5.pct, null);
  assert.equal(settled.done, false, "waits for the 5-session horizon");
}

// ---- scorecard
{
  const trade = (grossPct) => ({ exitAt: T, exitPrice: 1, reason: "trail", grossPct, feePct: 0.1, fundingPct: 0, netPct: grossPct - 0.1, holdHours: 10 });
  // PM #106: all 5 crypto signals (including 庄撤退 · 强) are observe-only; trades still settle and summarize,
  // while status stays "observe" and SCORECARD_PUSH_KEYS is empty.
  const rows = (n, gross, over = {}) => Array.from({ length: n }, (_, i) => ledgerRow({ id: `r${over.kind ?? "exit"}${i}${gross}`, kind: "runner_exit",
    variant: "strong", direction: "short", status: "settled", outcome: { horizons: { "24h": { pct: gross } }, trade: trade(gross), lastBarAt: T }, ...over }));
  const runRows = (n, gross) => rows(n, gross, { kind: "runner_run", variant: null, direction: "long" });
  const find = (groups, key) => groups.find(group => group.key === key);

  assert.equal(find(summarizeLedger(rows(5, 3)), "exitStrong").status, "observe");
  const okExit = find(summarizeLedger([...rows(7, 10), ...rows(13, -3)]), "exitStrong");
  assert.equal(okExit.mode, "observe");
  assert.equal(okExit.status, "observe");
  assert.equal(okExit.trade.n, 20);
  assert.equal(okExit.trade.winRatePct, 35);
  assert.equal(okExit.trade.profitFactor, 1.79);
  assert.equal(find(summarizeLedger([...rows(7, 3), ...rows(13, -3)]), "exitStrong").status, "observe");
  assert.equal(find(summarizeLedger([...rows(2, 100), ...rows(38, -1)]), "exitStrong").status, "observe");
  // Late entries are counted but left out of the statistics.
  const withLate = find(summarizeLedger([...rows(3, 5), ...rows(4, -50, { late: true })]), "exitStrong");
  assert.deepEqual([withLate.counts.total, withLate.counts.late, withLate.trade.n], [7, 4, 3]);
  // 主升 broke even in the 517-coin replay: its trades are simulated and summarized, but it never gets a light.
  const watchedRun = find(summarizeLedger([...runRows(7, 3), ...runRows(13, -3)]), "run");
  assert.deepEqual([watchedRun.mode, watchedRun.status, watchedRun.trade.n, watchedRun.trade.profitFactor], ["observe", "observe", 20, 0.54]);
  assert.equal(find(summarizeLedger([...runRows(7, 10), ...runRows(13, -3)]), "run").horizons.find(h => h.key === "24h").hitPct, 35);
  assert.equal(find(summarizeLedger(runRows(3, 2)), "watch").status, "observe");
  assert.equal(find(summarizeLedger(rows(3, 2, { variant: "medium" })), "exitMedium").trade.n, 3, "medium exits are simulated too");
  // Review page: a watched simulated group with no closed trade shows no win rate (no fallback to the horizon hit rate),
  // and a late signal is not counted as running.
  const openRun = (id, over = {}) => ledgerRow({ id, kind: "runner_run", symbol: `${id}USDT`, direction: "long",
    outcome: { horizons: { "4h": { pct: 5 } }, trade: null, open: { markPct: 5, exitLine: 80 }, lastBarAt: T }, ...over });
  const noClose = find(summarizeLedger([openRun("A"), openRun("B", { late: true })]), "run");
  assert.equal(noClose.trade, null);
  assert.equal(observeSummary(noClose).win, "—");
  assert.equal(observeSummary(noClose).mean, "—");
  assert.deepEqual([progressCell(noClose).done, progressCell(noClose).open], ["0", "1"]);
  // A signal ended for missing data (settled + incomplete, no trade) is neither closed nor running.
  const ended = ledgerRow({ id: "E", kind: "runner_run", symbol: "EUSDT", direction: "long", status: "settled",
    outcome: { horizons: {}, trade: null, open: null, incomplete: true, lastBarAt: T } });
  const closedAndEnded = find(summarizeLedger([...runRows(1, 4), ended]), "run");
  assert.deepEqual([progressCell(closedAndEnded).label, progressCell(closedAndEnded).done, progressCell(closedAndEnded).open], ["模拟交易 已平仓 / 进行中", "1", "0"]);
  assert.equal(observeSummary(closedAndEnded).win, "100%");
  // A closed trade whose horizons are still open stays out of the running count.
  assert.equal(find(summarizeLedger(runRows(1, 4).map(row => ({ ...row, status: "open" }))), "run").counts.tradeOpen, 0);
  // Trade card: two closed 庄撤退·强 trades whose windows are still tracked are not running; an old snapshot
  // without counts.tradeOpen shows —, never counts.open.
  const closedTracking = find(summarizeLedger(rows(2, 4).map(row => ({ ...row, status: "open" }))), "exitStrong");
  assert.deepEqual([closedTracking.counts.open, tradeOpenText(closedTracking)], [2, "0"]);
  const oldCounts = { ...closedTracking.counts };
  delete oldCounts.tradeOpen;
  assert.equal(tradeOpenText({ ...closedTracking, counts: oldCounts }), "—");
  // Groups without simulated trades keep horizon settled / open and the horizon hit rate.
  const gap = { trade: null, backtest: null, counts: { total: 2, open: 1, settled: 1, late: 0 },
    horizons: [{ key: "day", label: "d", subset: "all", n: 1, meanPct: 2, medianPct: 2, hitPct: 100 }] };
  assert.deepEqual([progressCell(gap).label, progressCell(gap).done, progressCell(gap).open, observeSummary(gap).win], ["已结算 / 进行中", "1", "1", "100%"]);
  // US equities left the review (2026-12-08): no equity groups; old equity rows stay in the ledger but leave the snapshot.
  assert.ok(SCORECARD_GROUPS.every(group => group.kind.startsWith("runner_")));
  const oldGap = ledgerRow({ id: "g1", market: "equities", kind: "equity_gap", variant: "down", direction: "short", detail: { gapPct: -9 }, outcome: { horizons: { day: { pct: 1 } }, trade: null, lastBarAt: T } });
  const mixed = buildScorecardSnapshot([oldGap, ...runRows(1, 4)], T, START);
  assert.deepEqual([mixed.total, mixed.entries.map(e => e.kind), mixed.groups.all.some(g => g.market === "equities")], [1, ["runner_run"], false]);

  // A snapshot written before 2026-12-08 still holds equity groups and rows: every read drops them and recounts.
  const eqGroup = { ...find(summarizeLedger([]), "exitStrong"), key: "breakdown", market: "equities", label: "美股 · 大涨后破位", status: "failing", counts: { total: 21, open: 0, settled: 21, late: 0 } };
  const legacy = buildScorecardSnapshot([...runRows(1, 4)], T, START);
  const eqEntry = { ...legacy.entries[0], id: "eq", kind: "equity_breakdown", market: "equities" };
  const old = { ...legacy, total: 22, groups: { all: [...legacy.groups.all, eqGroup], recent: [...legacy.groups.recent, eqGroup] }, entries: [eqEntry, ...legacy.entries] };
  const cleaned = cryptoScorecard(old);
  assert.deepEqual([cleaned.total, cleaned.groups.all.some(g => g.market !== "crypto"), cleaned.groups.recent.some(g => g.market !== "crypto"), cleaned.entries.map(e => e.market)],
    [1, false, false, ["crypto"]]);
  assert.equal(cryptoScorecard(legacy), legacy, "a crypto-only snapshot passes through");
  assert.deepEqual([...SCORECARD_PUSH_KEYS], []);
  // A red equity light in either snapshot never makes a push.
  assert.deepEqual(scorecardStatusPushes({ ...old, groups: { all: [...legacy.groups.all, { ...eqGroup, status: "ok" }], recent: [] } }, old, T, () => null), []);

  const snapshot = buildScorecardSnapshot([...runRows(2, 4)], T, START);
  assert.equal(snapshot.entries.length, 2);
  assert.equal(snapshot.entries[0].horizons["24h"], 4);
  assert.deepEqual(boardScorecard(snapshot, ["run"]), { run: { n: 2, winRatePct: 100, profitFactor: null, status: "observe" } });
}

// ---- transition: an old snapshot cut at 150 entries with US rows refills its crypto entries from the ledger
{
  const db = new DatabaseSync(":memory:");
  const repo = createSignalLedgerRepo(db);
  const rows = [
    ...Array.from({ length: 81 }, (_, i) => ledgerRow({ id: `c${i}`, symbol: "RUNUSDT", kind: "runner_run", direction: "long", signalAt: T - i * H, entryAt: T - i * H })),
    ...Array.from({ length: 88 }, (_, i) => ledgerRow({ id: `e${i}`, symbol: "NVDAUSDT", market: "equities", kind: "equity_gap", variant: "up", direction: "long", signalAt: T + i, entryAt: T + i })),
  ];
  repo.setStartedAt(0);
  assert.equal(repo.record(rows, T), 169);
  const fresh = buildScorecardSnapshot(rows, T, START);
  assert.equal(fresh.entries.length, 81);
  // The pre-2026-12-08 snapshot: 150 newest entries, 88 of them US, so only 62 crypto.
  const eqView = fresh.entries[0];
  const legacyEntries = [...rows.filter(r => r.market === "equities").map(r => ({ ...eqView, id: r.id, kind: r.kind, market: "equities" })), ...fresh.entries.slice(0, 62)];
  const eqGroup = { ...fresh.groups.all[0], key: "gapUp", market: "equities" };
  repo.writeScorecard({ ...fresh, total: 169, entries: legacyEntries, groups: { all: [...fresh.groups.all, eqGroup], recent: fresh.groups.recent } });
  const read = repo.readScorecard();
  assert.deepEqual([read.entries.length, read.entries.every(e => e.market === "crypto"), read.entries[0].id, read.entries.at(-1).id], [81, true, "c0", "c80"]);
}

// ---- storage
{
  const db = new DatabaseSync(":memory:");
  const recordTrigger = createTriggerRecorder(db);
  const repo = createSignalLedgerRepo(db, recordTrigger);
  repo.setStartedAt(START);
  assert.equal(repo.startedAt(), START);
  const entries = runnerLedgerCandidates(snap([run(), exit()]), { seenAt: T + 5 * 60_000, startedAt: START, previous: null });
  assert.equal(repo.record(entries, T), 2);
  assert.equal(repo.record(entries, T + 60_000), 0, "the same signal is recorded once");
  assert.equal(repo.latestSignalAt("runner_run", "RUNUSDT"), T);
  assert.deepEqual(db.prepare("SELECT event_id, kind, rule_version FROM market_trigger_snapshots ORDER BY event_id").all().map(r => ({ ...r })), [
    { event_id: `ledger:runner:exit:EXUSDT:${T}`, kind: "ledger_runner_exit", rule_version: LEDGER_RULE_VERSION },
    { event_id: `ledger:runner:run:RUNUSDT:${T}`, kind: "ledger_runner_run", rule_version: LEDGER_RULE_VERSION },
  ]);
  const open = repo.listOpen("crypto");
  assert.equal(open.length, 2);
  // The short closes on a 20% bounce: low 1.4, then 1.75 (> 1.68), a +12.5% winner.
  const short = open.find(row => row.kind === "runner_exit");
  const settled = { ...short, status: "settled", outcome: settleCryptoEntry(short, hourBars(T, [1.8, 1.4, 1.75]), T + 3 * H).outcome };
  assert.equal(settled.outcome.trade.grossPct, 12.5);
  repo.save(settled, T + 3 * H);
  assert.equal(repo.listOpen("crypto").length, 1);
  assert.deepEqual(repo.listNeedingFunding().map(row => row.id), [settled.id]);
  // Infinity (no losing trade) survives as null in the stored snapshot.
  repo.writeScorecard(buildScorecardSnapshot(repo.list(), T + 3 * H, START));
  const stored = repo.readScorecard();
  assert.equal(stored.total, 2);
  assert.equal(stored.groups.all.find(group => group.key === "exitStrong").trade.profitFactor, null);
  db.close();
}

// ---- worker: a run on the board is recorded, settled each new hour and summarized for the page
{
  const signals = openMarketSignalsStore(":memory:");
  const start = T - 300 * H;
  signals.ledger.setStartedAt(start);
  signals.replaceSymbolClasses([{ symbol: "RUNUSDT", underlyingType: "COIN", activeUsdtPerpetual: true }], T);
  const closes = [...Array(200).fill(1), ...Array.from({ length: 48 }, (_, i) => 1 + (i + 1) / 48), ...Array(10).fill(1.95)];
  signals.upsertPositioning(closes.map((close, i) => ({ symbol: "RUNUSDT", hourMs: start + i * H, close, high: close, low: close, oiValue: null, funding: null })));
  const last = start + 257 * H;
  signals.markPositioning(last, last + H);
  const funding = [];
  const client = {
    async getKlinesSince() { return []; }, async getHourlyOpenInterest() { return []; }, async getPremiumIndex() { return []; }, async getTickers24h() { return []; },
    async getFundingRateHistory(symbol, from, to) { funding.push([symbol, from, to]); return [{ fundingTime: from + 30 * 60_000, fundingRate: "0.0001" }]; },
  };
  const alerts = { listAlertEvents: () => [] };
  const cycle = await runMarketSignalsCycle({ env: {}, nowMs: last + H + 10 * 60_000, alerts, signals, client });
  assert.equal(cycle.ledger.recorded, 1);
  const [row] = signals.ledger.list();
  assert.equal(row.kind, "runner_run");
  assert.equal(row.late, true, "the run began hours before this first snapshot");
  assert.equal(row.entryPrice, 1.95);
  assert.ok(signals.ledger.readScorecard(), "the page snapshot is written");

  // The next hour drops 30% under the trail: the trade closes, funding is read once, the snapshot follows.
  signals.upsertPositioning([{ symbol: "RUNUSDT", hourMs: last + H, close: 1.3, high: 1.4, low: 1.3, oiValue: null, funding: null }]);
  signals.markPositioning(last + H, last + 2 * H);
  const next = await runMarketSignalsCycle({ env: {}, nowMs: last + 2 * H + 10 * 60_000, alerts, signals, client });
  assert.deepEqual(next.errors, []);
  // The same drop (+100% pump, 35% off the peak, under the 12h low) is a fresh 庄撤退 · 中 signal, on time.
  assert.equal(next.ledger.recorded, 1);
  const exitRow = signals.ledger.list().find(entry => entry.kind === "runner_exit");
  assert.deepEqual([exitRow.variant, exitRow.entryPrice, exitRow.late, exitRow.status], ["medium", 1.3, false, "open"]);
  const after = signals.ledger.list().find(entry => entry.kind === "runner_run");
  assert.equal(after.outcome.trade.reason, "stop", "the bar low under -15% stops first");
  assert.equal(after.outcome.trade.fundingPct, 0.01);
  assert.equal(after.outcome.trade.netPct, -15.11);
  assert.deepEqual(funding, [["RUNUSDT", row.entryAt, last + 2 * H]]);
  assert.equal(after.status, "open", "horizons up to 7 days are still pending");
  assert.equal(signals.ledger.readScorecard().groups.all.find(group => group.key === "run").counts.late, 1);

  // A release that changes the groups rebuilds the stored snapshot on the next cycle, without waiting for a new hour.
  signals.ledger.writeScorecard({ ...signals.ledger.readScorecard(), definitions: undefined, computedAt: "2026-01-01T00:00:00.000Z" });
  const quiet = await runMarketSignalsCycle({ env: {}, nowMs: last + 2 * H + 15 * 60_000, alerts, signals, client });
  assert.deepEqual([quiet.errors, quiet.positioning, quiet.equities, quiet.ledger.recorded], [[], null, null, 0], "no new hour of bars");
  const rebuilt = signals.ledger.readScorecard();
  assert.deepEqual([rebuilt.definitions, rebuilt.computedAt], [SCORECARD_DEFINITIONS, new Date(last + 2 * H + 15 * 60_000).toISOString()]);
  await runMarketSignalsCycle({ env: {}, nowMs: last + 2 * H + 20 * 60_000, alerts, signals, client });
  assert.equal(signals.ledger.readScorecard().computedAt, rebuilt.computedAt, "same definitions: not rebuilt every cycle");
  signals.close();
}

// ---- red-light push: once per change, at most weekly, never from the first snapshot
{
  const trade = (grossPct) => ({ exitAt: T, exitPrice: 1, reason: "trail", grossPct, feePct: 0.1, fundingPct: 0, netPct: grossPct - 0.1, holdHours: 10 });
  const rows = (n, gross, kind = "runner_exit") => Array.from({ length: n }, (_, i) => ledgerRow({ id: `p${kind}${i}${gross}`, kind, variant: kind === "runner_exit" ? "strong" : null,
    direction: kind === "runner_exit" ? "short" : "long", status: "settled", outcome: { horizons: {}, trade: trade(gross), lastBarAt: T } }));
  const withStatus = (snap, status) => ({
    ...snap,
    groups: { ...snap.groups, all: snap.groups.all.map(g => (g.key === "exitStrong" ? { ...g, status } : g)) },
  });
  const healthyRaw = buildScorecardSnapshot([...rows(7, 10), ...rows(13, -3)], T, START);
  const failingRaw = buildScorecardSnapshot([...rows(7, 3), ...rows(13, -3)], T + H, START);
  // Observe-only exitStrong never emits a red-light push by default.
  assert.deepEqual(scorecardStatusPushes(healthyRaw, failingRaw, T + H, () => null), []);
  // With an explicit trade pushKey, the red-light push mechanism remains verified.
  const healthy = withStatus(healthyRaw, "ok");
  const failing = withStatus(failingRaw, "failing");
  const testKeys = new Set(["exitStrong"]);
  assert.deepEqual(scorecardStatusPushes(null, failing, T + H, () => null, testKeys), []);
  // A watched signal losing money never pushes.
  const runLosing = buildScorecardSnapshot([...rows(7, 3, "runner_run"), ...rows(13, -3, "runner_run")], T + H, START);
  assert.deepEqual(scorecardStatusPushes(buildScorecardSnapshot(rows(20, 5, "runner_run"), T, START), runLosing, T + H, () => null, testKeys), []);
  const [push] = scorecardStatusPushes(healthy, failing, T + H, () => null, testKeys);
  assert.equal(push.key, "exitStrong");
  assert.deepEqual([push.event.source, push.event.stage, push.event.episodeId, push.event.target], ["signals", "scorecard_status", `scorecard:exitStrong:${T + H}`, "/review"]);
  assert.ok(push.event.sourcePublishedAt, "signals pushes need sourcePublishedAt to be delivered");
  const [later] = scorecardStatusPushes(healthy, failing, T + 9 * 24 * H, () => T + H, testKeys);
  assert.notEqual(later.event.episodeId, push.event.episodeId, "a later red light is a new episode, not a repeat the device skips");
  assert.match(push.event.title, /庄撤退 · 强 可能失效/);
  assert.deepEqual(scorecardStatusPushes(failing, failing, T + 2 * H, () => null, testKeys), [], "still red: no repeat");
  assert.deepEqual(scorecardStatusPushes(healthy, failing, T + H, () => T, testKeys), [], "pushed within the week");

  const signals = openMarketSignalsStore(":memory:");
  signals.ledger.writeScorecard(failing);
  signals.queueScorecardPush(push.key, push.event, T + H);
  assert.equal(signals.ledger.lastStatusPushAt("exitStrong"), T + H);
  assert.deepEqual(signals.readAfter(0, 10).map(row => row.event.id), [push.event.id]);
  // Live SCORECARD_PUSH_KEYS is empty (PM #106), so queued legacy scorecard pushes are dropped at delivery.
  assert.equal(signals.revalidate(push.event, T + 2 * H), false);
  const equityPush = { ...push.event, id: "scorecard:breakdown:failing:1", episodeId: `scorecard:breakdown:${T + H}`, title: "记分卡：美股 · 大涨后破位 可能失效" };
  const redEquity = { ...failing, groups: { all: [...failing.groups.all, { ...failing.groups.all[0], key: "breakdown", market: "equities", status: "failing" }], recent: [] } };
  signals.ledger.writeScorecard(redEquity);
  assert.equal(signals.revalidate(equityPush, T + 2 * H), false);
  assert.ok(signals.ledger.readScorecard().groups.all.every(g => g.market === "crypto"));
  signals.ledger.writeScorecard(healthy);
  assert.equal(signals.revalidate(push.event, T + 2 * H), false, "recovered before delivery: dropped");
  signals.close();
}

console.log("signal-ledger tests passed");
