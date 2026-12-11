// Replay the 妖币雷达 and its scorecard ledger over stored hourly bars, using the live rule functions.
// It answers "what would this rule change have signalled, and how would those trades have settled" before a
// release, from the same code the worker runs (no separate backtest implementation). See docs/rule-replay.md.
//
// 15-minute confirmations: the live board also confirms trail breaks and exits on 15-minute closes between
// hourly recomputes. Hourly bars cannot reproduce those. Pass the recorded events (`events`) to check the replay
// against the live ledger; leave them out to compare two rule versions, since they were fixed by the live rules.
import {
  RUNNER_HISTORY_MS, RUNNER_RULES, buildRunnerSnapshot, classifyRunnerEarly, isRunnerSymbol, type RunnerEarlyBar, type RunnerBar, type RunnerEvent, type RunnerSnapshot,
} from "./market-runners.ts";
import {
  freshLedgerEntries, runnerEarlyLedgerEntry, runnerLedgerCandidates, settleCryptoEntry, summarizeLedger,
  type LedgerEntry, type LedgerHourBar, type LedgerKind, type ScorecardGroup,
} from "./signal-ledger.ts";

const HOUR_MS = 3_600_000;
/** The worker reads an hourly bar a few minutes after it closes (POSITIONING_SETTLE_MS). */
const SEEN_DELAY_MS = 3 * 60_000;

/** One stored hour with optional quote-volume fields after funding. */
export type RunnerReplayRow = [number, number, number | null, number | null, number | null, number | null, number | null, (number | null)?, (number | null)?];

/** Exported by scripts/replay-export.mjs from market_positioning_hourly. */
export type RunnerReplayFixture = {
  format: "runner-replay-v1";
  columns: readonly string[];
  exportedAt: string;
  /** Symbols classed as COIN in market_symbol_class when exported. */
  coinSymbols: readonly string[];
  series: Readonly<Record<string, readonly RunnerReplayRow[]>>;
  /** Recorded 15-minute confirmations (market_runner_events), if exported. */
  events?: readonly RunnerEvent[];
};

/** The rule functions a replay runs. A rule diff loads them from another revision. */
export type RunnerReplayRules = {
  buildRunnerSnapshot: typeof buildRunnerSnapshot;
  runnerLedgerCandidates: typeof runnerLedgerCandidates;
  freshLedgerEntries: typeof freshLedgerEntries;
  settleCryptoEntry: typeof settleCryptoEntry;
  summarizeLedger: typeof summarizeLedger;
  isRunnerSymbol: typeof isRunnerSymbol;
  historyMs: number;
  minHours: number;
  early?: { classify: typeof classifyRunnerEarly; entry: typeof runnerEarlyLedgerEntry };
};

export const LIVE_RUNNER_REPLAY_RULES: RunnerReplayRules = {
  buildRunnerSnapshot, runnerLedgerCandidates, freshLedgerEntries, settleCryptoEntry, summarizeLedger, isRunnerSymbol,
  early: { classify: classifyRunnerEarly, entry: runnerEarlyLedgerEntry },
  historyMs: RUNNER_HISTORY_MS, minHours: RUNNER_RULES.minHours,
};

export type RunnerReplayResult = {
  /** Ledger start: signals before it are not recorded (the live ledger's started_at). */
  fromMs: number;
  /** Last hourly bar replayed (open time). */
  toMs: number;
  /** Settlement time: the close of the last bar in the data. */
  settledAtMs: number;
  symbols: number;
  snapshots: number;
  entries: LedgerEntry[];
  groups: ScorecardGroup[];
};

function sortedRows(rows: readonly RunnerReplayRow[]) {
  return [...rows].filter(row => Number.isFinite(row[0]) && row[1] > 0).sort((a, b) => a[0] - b[0]);
}

/**
 * Step through every hour of the fixture as the worker would: classify the board from the last `historyMs` of
 * bars, record new ledger candidates (with the 72h watch rule), then settle all recorded entries at the end
 * of the data. The first `minHours` are warm-up, so the ledger starts once a coin can be classified.
 */
export function replayRunners(fixture: RunnerReplayFixture, options: {
  rules?: RunnerReplayRules; fromMs?: number; toMs?: number; events?: readonly RunnerEvent[];
} = {}): RunnerReplayResult {
  if (fixture.format !== "runner-replay-v1") throw new Error(`Unsupported replay fixture: ${String(fixture.format)}`);
  const rules = options.rules ?? LIVE_RUNNER_REPLAY_RULES;
  const symbols = [...new Set(fixture.coinSymbols)].filter(symbol => rules.isRunnerSymbol(symbol) && fixture.series[symbol]?.length).sort();
  const runnerBars = new Map<string, RunnerBar[]>();
  const ledgerBars = new Map<string, LedgerHourBar[]>();
  const earlyBars = new Map<string, RunnerEarlyBar[]>();
  let first = Infinity, last = -Infinity;
  for (const symbol of symbols) {
    const rows = sortedRows(fixture.series[symbol]);
    if (!rows.length) continue;
    runnerBars.set(symbol, rows.map(([hourMs, close, , , oiValue, oiQty, funding]) => ({ hourMs, close, oiValue, oiQty, funding })));
    ledgerBars.set(symbol, rows.map(([hourMs, close, high, low]) => ({ hourMs, close, high, low })));
    if (rules.early && rows.some(row => row[7] != null && row[8] != null)) {
      earlyBars.set(symbol, rows.map(([hourMs, close, high, low, , , , quoteVolume, takerBuyQuote]) => ({
        hourMs, close, high, low, quoteVolume: quoteVolume ?? null, takerBuyQuote: takerBuyQuote ?? null,
      })));
    }
    first = Math.min(first, rows[0][0]);
    last = Math.max(last, rows.at(-1)![0]);
  }
  if (!runnerBars.size) throw new Error("Replay fixture has no runner symbols");
  const fromMs = options.fromMs ?? first + rules.minHours * HOUR_MS;
  const toMs = Math.min(options.toMs ?? last, last);
  if (fromMs > toMs) throw new Error("Replay range is empty (the data is shorter than the warm-up)");

  const lo = new Map<string, number>(), hi = new Map<string, number>();
  for (const symbol of runnerBars.keys()) { lo.set(symbol, 0); hi.set(symbol, 0); }
  const recorded = new Map<string, LedgerEntry>();
  const latestSignal = new Map<string, number>();
  const latestSignalAt = (kind: LedgerKind, symbol: string) => latestSignal.get(`${kind}|${symbol}`) ?? null;
  const previousEarly = new Map<string, LedgerEntry>();
  let previous: RunnerSnapshot | null = null;
  let snapshots = 0;
  const events = [...(options.events ?? [])].sort((a, b) => a.at - b.at);

  // Start one hour early so the first recorded hour has a previous snapshot, as the live worker does.
  for (let hourMs = Math.floor(fromMs / HOUR_MS) * HOUR_MS - HOUR_MS; hourMs <= toMs; hourMs += HOUR_MS) {
    const window = new Map<string, readonly RunnerBar[]>();
    for (const [symbol, bars] of runnerBars) {
      let start = lo.get(symbol)!, end = hi.get(symbol)!;
      while (start < bars.length && bars[start].hourMs < hourMs - rules.historyMs) start++;
      while (end < bars.length && bars[end].hourMs <= hourMs) end++;
      lo.set(symbol, start); hi.set(symbol, end);
      if (end > start && bars[end - 1].hourMs === hourMs) window.set(symbol, bars.slice(start, end));
    }
    if (!window.size) continue;
    const seenAt = hourMs + HOUR_MS + SEEN_DELAY_MS;
    // The worker passes every stored confirmation inside the history window; only those already seen exist then.
    const known = events.filter(event => event.at >= hourMs - rules.historyMs && event.at <= seenAt);
    const snapshot = rules.buildRunnerSnapshot(window, seenAt, known);
    if (!snapshot) continue;
    snapshots++;
    const candidates = rules.runnerLedgerCandidates(snapshot, { seenAt, startedAt: fromMs, previous });
    for (const entry of rules.freshLedgerEntries(candidates, latestSignalAt)) {
      if (recorded.has(entry.id)) continue;
      recorded.set(entry.id, entry);
      const key = `${entry.kind}|${entry.symbol}`;
      latestSignal.set(key, Math.max(latestSignal.get(key) ?? -Infinity, entry.signalAt));
    }
    if (rules.early && hourMs + HOUR_MS >= fromMs) {
      for (const [symbol, bars] of earlyBars) {
        if (!window.has(symbol)) continue;
        const index = hi.get(symbol)! - 1;
        const candidate = rules.early.classify(symbol, bars, false, index);
        if (!candidate) continue;
        const prior = previousEarly.get(symbol);
        if (prior) {
          const { outcome, done } = rules.settleCryptoEntry(prior, bars, candidate.signalAt);
          if (outcome.trade ? outcome.trade.exitAt >= candidate.signalAt : !done) continue;
        }
        const entry = rules.early.entry(candidate, seenAt);
        recorded.set(entry.id, entry);
        previousEarly.set(symbol, entry);
      }
    }
    previous = snapshot;
  }

  const settledAtMs = last + HOUR_MS;
  const entries = [...recorded.values()].map(entry => {
    const { outcome, done } = rules.settleCryptoEntry(entry, ledgerBars.get(entry.symbol) ?? [], settledAtMs);
    return { ...entry, outcome, status: done ? "settled" as const : "open" as const };
  }).sort((a, b) => a.signalAt - b.signalAt || a.id.localeCompare(b.id));
  const groups = rules.summarizeLedger(entries).filter(group => group.market === "crypto" && (group.key !== "early" || group.counts.total > 0));
  return { fromMs, toMs, settledAtMs, symbols: runnerBars.size, snapshots, entries, groups };
}

/** A compact, stable view of a replay for golden files and diffs (no display-only fields). */
export function replayDigest(result: RunnerReplayResult) {
  return {
    range: { from: new Date(result.fromMs).toISOString(), to: new Date(result.toMs).toISOString() },
    symbols: result.symbols,
    snapshots: result.snapshots,
    groups: result.groups.map(group => ({
      key: group.key, total: group.counts.total, settled: group.counts.settled, open: group.counts.open,
      trades: group.trade?.n ?? 0, winRatePct: group.trade?.winRatePct ?? null,
      meanGrossPct: group.trade?.meanGrossPct ?? null, profitFactor: group.trade?.profitFactor ?? null,
    })),
    entries: result.entries.map(entry => ({
      id: entry.id, kind: entry.kind, variant: entry.variant, entryAt: new Date(entry.entryAt).toISOString(),
      entryPrice: entry.entryPrice, status: entry.status,
      trade: entry.outcome?.trade ? {
        exitAt: new Date(entry.outcome.trade.exitAt).toISOString(), reason: entry.outcome.trade.reason,
        grossPct: entry.outcome.trade.grossPct,
      } : null,
    })),
  };
}

export type RunnerReplayDigest = ReturnType<typeof replayDigest>;

/** What changed between two digests: signals added or removed, trades that settled differently, group stats. */
export function diffReplayDigests(base: RunnerReplayDigest, head: RunnerReplayDigest) {
  const baseById = new Map(base.entries.map(entry => [entry.id, entry]));
  const headById = new Map(head.entries.map(entry => [entry.id, entry]));
  const added = head.entries.filter(entry => !baseById.has(entry.id));
  const removed = base.entries.filter(entry => !headById.has(entry.id));
  const changed = head.entries.flatMap(entry => {
    const before = baseById.get(entry.id);
    return before && JSON.stringify(before) !== JSON.stringify(entry) ? [{ before, after: entry }] : [];
  });
  const baseGroups = new Map(base.groups.map(group => [group.key, group]));
  const groups = head.groups.map(group => ({ key: group.key, base: baseGroups.get(group.key) ?? null, head: group }));
  return { added, removed, changed, groups, same: !added.length && !removed.length && !changed.length };
}
