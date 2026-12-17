import { captureArchiveChanges } from "./backtest-archive.ts";
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { createTriggerRecorder } from "./market-trigger-snapshots.ts";
import { SCORECARD_PUSH_KEYS, createSignalLedgerRepo, type LedgerEntry, type LedgerHourBar } from "./signal-ledger.ts";
import type { EnvLike, PushEvent } from "./important-push-types.ts";
import { createAlertOutcomeRepo, summarizeAlertOutcomes, type AlertOutcomeGroupStats } from "./market-alert-outcomes.ts";
import { summarizeFocusAlerts, type FocusAlertCandidate, type FocusWinRateRow } from "./market-focus-win-rates.ts";
import type { EquityBar, EquitySnapshot, EquitySymbolState } from "./market-equities.ts";
import { runnerEarlyPushStatus } from "./runner-early.ts";
import type { RunnerBar, RunnerEarlyBar, RunnerEarlyState, RunnerCheck, RunnerCoin, RunnerEvent, RunnerSnapshot } from "./market-runners.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";

// Rules come from the 2026-08-31..11-11 backtest documented in docs/market-signals.md.
// Every threshold can be overridden by env so tuning does not need a code change.
export const MARKET_SIGNAL_RULE_VERSION = "market-signals-v1";
const HOUR_MS = 60 * 60_000;
const BAR_15M_MS = 15 * 60_000;
export type MarketBoardMarket = "crypto" | "equities";

function envNumber(env: EnvLike, key: string, fallback: number) {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

export function getMarketSignalRules(env: EnvLike = process.env) {
  return {
    pullbackPct: envNumber(env, "MARKET_SIGNAL_PULLBACK_PCT", 12),
    pullbackWindowMs: envNumber(env, "MARKET_SIGNAL_PULLBACK_WINDOW_HOURS", 12) * HOUR_MS,
    maxPre24hPct: envNumber(env, "MARKET_SIGNAL_MAX_PRE24H_PCT", 10),
    stopPct: envNumber(env, "MARKET_SIGNAL_STOP_PCT", 8),
    holdMs: 24 * HOUR_MS,
    fillFreshMs: envNumber(env, "MARKET_SIGNAL_FILL_FRESH_MINUTES", 30) * 60_000,
    pushTtlMs: 30 * 60_000,
    volatileFundingMax: envNumber(env, "MARKET_SIGNAL_VOLATILE_FUNDING_MAX", -0.001),
    volatileOi24hMinPct: envNumber(env, "MARKET_SIGNAL_VOLATILE_OI24H_PCT", 30),
    coilOi24hMinPct: envNumber(env, "MARKET_SIGNAL_COIL_OI24H_PCT", 30),
    coilMaxAbsPx4hPct: envNumber(env, "MARKET_SIGNAL_COIL_MAX_PX4H_PCT", 3),
    coilMaxPx24hPct: envNumber(env, "MARKET_SIGNAL_COIL_MAX_PX24H_PCT", 10),
    watchOutcomeMs: 12 * HOUR_MS,
    watchCooldownMs: 12 * HOUR_MS,
    positioningMinQuoteVolume: envNumber(env, "MARKET_SIGNAL_POSITIONING_MIN_QUOTE_VOLUME", 5_000_000),
    positioningRetentionMs: 180 * 24 * HOUR_MS,
    btcShortWarningPct: envNumber(env, "MARKET_SIGNAL_BTC_SHORT_WARNING_PCT", -1.7),
    statsWindowMs: 30 * 24 * HOUR_MS,
    legacyPushFilter: (env.MARKET_SIGNAL_LEGACY_PUSH_FILTER ?? "true").trim().toLowerCase() !== "false",
    aiEnabled: (env.MARKET_SIGNAL_AI_ENABLED ?? "true").trim().toLowerCase() !== "false",
    aiNotesPerCycle: envNumber(env, "MARKET_SIGNAL_AI_NOTES_PER_CYCLE", 3),
    aiMaxAttempts: 2,
    aiNoteWindowMs: 24 * HOUR_MS,
  };
}
export type MarketSignalRules = ReturnType<typeof getMarketSignalRules>;

export type Bar = { t: number; o: number; h: number; l: number; c: number };

export function normalizeKlines(rows: unknown[]): Bar[] {
  const bars: Bar[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const bar = { t: Number(row[0]), o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]) };
    if ([bar.t, bar.o, bar.h, bar.l, bar.c].every(Number.isFinite) && bar.o > 0) bars.push(bar);
  }
  return bars.sort((a, b) => a.t - b.t);
}

export function closedBars(bars: Bar[], intervalMs: number, nowMs: number) {
  return bars.filter((bar) => bar.t + intervalMs <= nowMs);
}

function firstIndexAtOrAfter(bars: Bar[], t: number) {
  let lo = 0, hi = bars.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t >= t) { found = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return found;
}

export type PullbackEvaluation =
  | { status: "waiting"; pre24hPct: number | null; highSinceTrigger: number | null }
  | { status: "rejected"; reason: "pre24h" | "history_missing"; pre24hPct: number | null }
  | { status: "expired"; pre24hPct: number; highSinceTrigger: number }
  | {
    status: "filled";
    pre24hPct: number;
    highSinceTrigger: number;
    entryPrice: number;
    stopPrice: number;
    entryAtMs: number;
  };

// Entry rule: a pump trigger whose prior 24h move was small, then a pullback of pullbackPct from the
// highest price since the trigger, within pullbackWindowMs. Only closed 15m bars are used.
export function evaluatePullback(input: {
  triggerAtMs: number;
  bars15m: Bar[];
  nowMs: number;
  rules: MarketSignalRules;
}): PullbackEvaluation {
  const bars = closedBars(input.bars15m, BAR_15M_MS, input.nowMs);
  const start = firstIndexAtOrAfter(bars, input.triggerAtMs + 1);
  if (start < 0) return { status: "waiting", pre24hPct: null, highSinceTrigger: null };
  const back = firstIndexAtOrAfter(bars, bars[start].t - 24 * HOUR_MS);
  if (back < 0 || bars[back].t !== bars[start].t - 24 * HOUR_MS) {
    return { status: "rejected", reason: "history_missing", pre24hPct: null };
  }
  const pre24hPct = (bars[start].o / bars[back].o - 1) * 100;
  if (pre24hPct >= input.rules.maxPre24hPct) return { status: "rejected", reason: "pre24h", pre24hPct };
  const windowBars = Math.round(input.rules.pullbackWindowMs / BAR_15M_MS);
  let high = bars[start].o;
  for (let k = start; k < Math.min(bars.length, start + windowBars); k += 1) {
    high = Math.max(high, bars[k].h);
    const level = high * (1 - input.rules.pullbackPct / 100);
    if (bars[k].l <= level) {
      return {
        status: "filled",
        pre24hPct,
        highSinceTrigger: high,
        entryPrice: level,
        stopPrice: level * (1 - input.rules.stopPct / 100),
        entryAtMs: bars[k].t + BAR_15M_MS,
      };
    }
  }
  const windowEnd = bars[start].t + windowBars * BAR_15M_MS;
  if (input.nowMs >= windowEnd) return { status: "expired", pre24hPct, highSinceTrigger: high };
  return { status: "waiting", pre24hPct, highSinceTrigger: high };
}

export type TradeOutcome = { returnPct: number; stopHit: boolean; maxUpPct: number; maxDownPct: number; closedAt: string };

export function computeTradeOutcome(input: {
  entryPrice: number;
  entryAtMs: number;
  bars15m: Bar[];
  nowMs: number;
  stopPct: number;
  holdMs: number;
  feePct?: number;
}): TradeOutcome | null {
  const bars = closedBars(input.bars15m, BAR_15M_MS, input.nowMs).filter((bar) => bar.t >= input.entryAtMs);
  const needed = Math.round(input.holdMs / BAR_15M_MS);
  if (bars.length < needed) return null;
  const window = bars.slice(0, needed);
  const stop = input.entryPrice * (1 - input.stopPct / 100);
  let maxUp = 0, maxDown = 0, stopHit = false;
  for (const bar of window) {
    maxUp = Math.max(maxUp, (bar.h / input.entryPrice - 1) * 100);
    maxDown = Math.min(maxDown, (bar.l / input.entryPrice - 1) * 100);
    if (!stopHit && bar.l <= stop) stopHit = true;
  }
  const last = window[window.length - 1];
  const fee = input.feePct ?? 0.1;
  const returnPct = stopHit ? -input.stopPct - fee : (last.c / input.entryPrice - 1) * 100 - fee;
  return { returnPct, stopHit, maxUpPct: maxUp, maxDownPct: maxDown, closedAt: new Date(last.t + BAR_15M_MS).toISOString() };
}

export type WatchOutcome = { upPct: number; downPct: number; launched: boolean; crashed: boolean; upFirst: boolean; closedAt: string };

// Direction-neutral follow-up for volatility watches: did price move 15% either way within the window?
export function computeWatchOutcome(input: { refPrice: number; startMs: number; bars15m: Bar[]; nowMs: number; windowMs: number }): WatchOutcome | null {
  const bars = closedBars(input.bars15m, BAR_15M_MS, input.nowMs).filter((bar) => bar.t >= input.startMs);
  const needed = Math.round(input.windowMs / BAR_15M_MS);
  if (bars.length < needed) return null;
  let up = 0, down = 0, firstHit: "up" | "down" | null = null;
  for (const bar of bars.slice(0, needed)) {
    up = Math.max(up, (bar.h / input.refPrice - 1) * 100);
    down = Math.min(down, (bar.l / input.refPrice - 1) * 100);
    if (!firstHit) {
      const hitUp = bar.h >= input.refPrice * 1.15;
      const hitDown = bar.l <= input.refPrice * 0.92;
      if (hitUp && !hitDown) firstHit = "up";
      else if (hitDown) firstHit = "down";
    }
  }
  return {
    upPct: up,
    downPct: down,
    launched: up >= 15,
    crashed: down <= -15,
    upFirst: firstHit === "up",
    closedAt: new Date(bars[needed - 1].t + BAR_15M_MS).toISOString(),
  };
}

export type PositioningPoint = { hourMs: number; close: number; high?: number; low?: number; oiValue: number | null };

export type PositioningState = {
  symbol: string;
  hourMs: number;
  close: number;
  funding: number | null;
  oi24hPct: number | null;
  px4hPct: number | null;
  px24hPct: number | null;
  volatile: boolean;
  coil: boolean;
};

// points: hourly closes keyed by the hour the bar opened, ascending. Evaluated at the latest point.
export function classifyPositioning(input: {
  symbol: string;
  points: PositioningPoint[];
  funding: number | null;
  rules: MarketSignalRules;
}): PositioningState | null {
  const points = [...input.points].sort((a, b) => a.hourMs - b.hourMs);
  const latest = points.at(-1);
  if (!latest) return null;
  const at = (hoursBack: number) => points.find((point) => point.hourMs === latest.hourMs - hoursBack * HOUR_MS) ?? null;
  const p4 = at(4), p24 = at(24);
  const pct = (now: number | null | undefined, then: number | null | undefined) =>
    now && then && then > 0 ? (now / then - 1) * 100 : null;
  const oi24hPct = pct(latest.oiValue, p24?.oiValue);
  const px4hPct = pct(latest.close, p4?.close);
  const px24hPct = pct(latest.close, p24?.close);
  const r = input.rules;
  const volatile =
    (input.funding !== null && input.funding <= r.volatileFundingMax) ||
    (oi24hPct !== null && oi24hPct >= r.volatileOi24hMinPct);
  const coil =
    oi24hPct !== null && px4hPct !== null && px24hPct !== null &&
    oi24hPct >= r.coilOi24hMinPct &&
    Math.abs(px4hPct) < r.coilMaxAbsPx4hPct &&
    px24hPct < r.coilMaxPx24hPct;
  return { symbol: input.symbol, hourMs: latest.hourMs, close: latest.close, funding: input.funding, oi24hPct, px4hPct, px24hPct, volatile, coil };
}

export type MarketSignalKind = "pullback_long" | "volatile_watch" | "coil_watch";

export type MarketSignal = {
  id: string;
  kind: MarketSignalKind;
  symbol: string;
  signalAt: string;
  refPrice: number;
  detail: Record<string, number | string | boolean | null>;
  outcome: (TradeOutcome | WatchOutcome) | null;
  pushed: boolean;
  aiNote?: string | null;
};

export type MarketSignalStats = {
  kind: MarketSignalKind;
  n: number;
  winRate: number | null;
  meanReturnPct: number | null;
  medianReturnPct: number | null;
  launchRate: number | null;
  crashRate: number | null;
  upFirstRate: number | null;
};

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

export function summarizeSignals(signals: MarketSignal[], kind: MarketSignalKind): MarketSignalStats {
  const done = signals.filter((signal) => signal.kind === kind && signal.outcome);
  const rate = (predicate: (signal: MarketSignal) => boolean) => (done.length ? done.filter(predicate).length / done.length : null);
  if (kind === "pullback_long") {
    const returns = done.map((signal) => (signal.outcome as TradeOutcome).returnPct);
    return {
      kind, n: done.length,
      winRate: rate((signal) => (signal.outcome as TradeOutcome).returnPct > 0),
      meanReturnPct: returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : null,
      medianReturnPct: median(returns),
      launchRate: null, crashRate: null, upFirstRate: null,
    };
  }
  return {
    kind, n: done.length, winRate: null, meanReturnPct: null, medianReturnPct: null,
    launchRate: rate((signal) => (signal.outcome as WatchOutcome).launched),
    crashRate: rate((signal) => (signal.outcome as WatchOutcome).crashed),
    upFirstRate: rate((signal) => (signal.outcome as WatchOutcome).upFirst),
  };
}

function trimPrice(value: number) {
  if (!Number.isFinite(value)) return "n/a";
  if (value >= 100) return value.toFixed(2);
  if (value >= 1) return value.toFixed(4);
  return Number(value.toPrecision(4)).toString();
}

export function buildPullbackPushEvent(signal: MarketSignal, rules: MarketSignalRules): PushEvent {
  const base = signal.symbol.replace(/USDT$/, "");
  const stop = Number(signal.detail.stopPrice);
  return {
    id: `signals:${signal.id}`,
    source: "signals",
    episodeId: `signals:${signal.id}`,
    stage: "pullback_entry",
    priority: 0,
    title: `${base} 回调买点`,
    body: `暴涨后回调 ${rules.pullbackPct}%，参考价 ${trimPrice(signal.refPrice)}，止损 ${trimPrice(stop)}（-${rules.stopPct}%）。历史胜率约三成半，靠少数大涨盈利，需严格止损。`,
    target: "/alerts",
    occurredAt: signal.signalAt,
    expiresAt: new Date(Date.parse(signal.signalAt) + rules.pushTtlMs).toISOString(),
    sourcePublishedAt: signal.signalAt,
    ruleVersion: MARKET_SIGNAL_RULE_VERSION,
    evidence: [
      `symbol=${signal.symbol}`,
      `entry=${signal.refPrice}`,
      `stop=${stop}`,
      `pre24hPct=${signal.detail.pre24hPct}`,
      `triggerAt=${signal.detail.triggerAt}`,
    ],
  };
}

// Legacy opportunity/squeeze pushes pass only if they agree with the backtested rules: long pushes
// (pump chasing and squeeze longs) lost money, and shorts are skipped once BTC already fell sharply.
export function legacyMarketPushAllowed(input: { direction: "LONG" | "SHORT"; btc24hPct: number | null; rules: MarketSignalRules }) {
  if (input.direction === "LONG") return false;
  if (input.btc24hPct !== null && input.btc24hPct <= input.rules.btcShortWarningPct) return false;
  return true;
}

export function marketSignalsDbPath(env: EnvLike = process.env) {
  return env.MARKET_SIGNALS_DB?.trim() || getRuntimeDataPath(env, "market-alerts", "signals.sqlite");
}

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown, fallback: T): T {
  try { return typeof value === "string" ? (JSON.parse(value) as T) : fallback; } catch { return fallback; }
}

function rowToSignal(row: Row): MarketSignal {
  return {
    id: String(row.id),
    kind: String(row.kind) as MarketSignalKind,
    symbol: String(row.symbol),
    signalAt: String(row.signal_at),
    refPrice: Number(row.ref_price),
    detail: parseJson(row.detail_json, {}),
    outcome: parseJson(row.outcome_json, null),
    pushed: Number(row.pushed) === 1,
    aiNote: typeof row.ai_note === "string" && row.ai_note ? row.ai_note : null,
  };
}

export function openMarketSignalsStore(path = marketSignalsDbPath()) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // busy_timeout must be set first: several processes open this file at startup and the WAL switch needs a lock.
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
  const recordTrigger = createTriggerRecorder(db);
  const outbox = createImportantPushOutbox(db, recordTrigger);
  const alertOutcomes = createAlertOutcomeRepo(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_signals (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      symbol TEXT NOT NULL,
      signal_at TEXT NOT NULL,
      ref_price REAL NOT NULL,
      detail_json TEXT NOT NULL,
      outcome_json TEXT,
      pushed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      ai_note TEXT,
      ai_attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_market_signals_kind_time ON market_signals(kind, signal_at);
    CREATE INDEX IF NOT EXISTS idx_market_signals_symbol_time ON market_signals(symbol, kind, signal_at);
    CREATE TABLE IF NOT EXISTS market_signal_anchors (
      event_id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS market_positioning_hourly (
      symbol TEXT NOT NULL,
      hour_ms INTEGER NOT NULL,
      close REAL NOT NULL,
      high REAL,
      low REAL,
      oi_value REAL,
      oi_quantity REAL,
      funding REAL,
      quote_volume REAL,
      taker_buy_quote REAL,
      PRIMARY KEY(symbol, hour_ms)
    );
    CREATE INDEX IF NOT EXISTS idx_market_positioning_hour ON market_positioning_hourly(hour_ms);
    CREATE TABLE IF NOT EXISTS market_symbol_class (
      symbol TEXT PRIMARY KEY,
      underlying_type TEXT NOT NULL,
      active_usdt_perpetual INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS market_signal_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_cycle_at TEXT,
      last_success_at TEXT,
      last_positioning_hour_ms INTEGER,
      last_positioning_at TEXT,
      runner_early_hour_ms INTEGER,
      runner_early_braked_at INTEGER,
      last_error TEXT,
      last_error_at TEXT
    );
    INSERT OR IGNORE INTO market_signal_meta(id) VALUES (1);
    CREATE TABLE IF NOT EXISTS market_runner_early_state (
      symbol TEXT PRIMARY KEY,
      state_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS market_runner_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hour_ms INTEGER NOT NULL,
      computed_at TEXT NOT NULL,
      universe INTEGER NOT NULL,
      coins_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS market_runner_events (
      symbol TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY(symbol, kind, at)
    );
    CREATE TABLE IF NOT EXISTS market_runner_quarter (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      checked_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS market_equity_hourly (
      symbol TEXT NOT NULL,
      hour_ms INTEGER NOT NULL,
      close REAL NOT NULL,
      quote_volume REAL NOT NULL,
      PRIMARY KEY(symbol, hour_ms)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_market_equity_hourly_hour ON market_equity_hourly(hour_ms);
    CREATE TABLE IF NOT EXISTS market_equity_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hour_ms INTEGER NOT NULL,
      computed_at TEXT NOT NULL,
      last_session TEXT,
      symbols_json TEXT NOT NULL
    );
    -- Market temperature and the calendar sources: one row each, last good value kept on a failed refresh.
    CREATE TABLE IF NOT EXISTS market_context (
      key TEXT PRIMARY KEY,
      json TEXT,
      ok_at INTEGER,
      tried_at INTEGER NOT NULL,
      error TEXT
    );
  `);

  function transaction<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try { const value = fn(); db.exec("COMMIT;"); return value; } catch (error) { db.exec("ROLLBACK;"); throw error; }
  }

  const hasOiQuantity = () => db.prepare("PRAGMA table_info(market_positioning_hourly)").all().some(row => row.name === "oi_quantity");
  if (!hasOiQuantity()) transaction(() => {
    // Another process opening the same database can complete the migration before we get the lock.
    if (!hasOiQuantity()) db.exec("ALTER TABLE market_positioning_hourly ADD COLUMN oi_quantity REAL");
  });
  // Hourly high/low (2026-12-03) let the scorecard apply the backtest's hard stop on the bar low.
  const hasHighLow = () => db.prepare("PRAGMA table_info(market_positioning_hourly)").all().some(row => row.name === "high");
  if (!hasHighLow()) transaction(() => {
    if (!hasHighLow()) db.exec("ALTER TABLE market_positioning_hourly ADD COLUMN high REAL; ALTER TABLE market_positioning_hourly ADD COLUMN low REAL;");
  });
  for (const [table, columns] of [
    ["market_positioning_hourly", [["quote_volume", "REAL"], ["taker_buy_quote", "REAL"]]],
    ["market_signal_meta", [["runner_early_hour_ms", "INTEGER"], ["runner_early_braked_at", "INTEGER"]]],
  ] as const) {
    const hasColumn = (column: string) => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
    for (const [column, type] of columns) {
      if (!hasColumn(column)) transaction(() => {
        if (!hasColumn(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      });
    }
  }
  captureArchiveChanges(db, ["market_positioning_hourly", "market_equity_hourly", "market_alert_outcomes"]);
  const ledger = createSignalLedgerRepo(db, recordTrigger);
  const hasRunnerChecks = () => db.prepare("PRAGMA table_info(market_runner_snapshot)").all().some(row => row.name === "checks_json");
  if (!hasRunnerChecks()) transaction(() => {
    if (!hasRunnerChecks()) db.exec("ALTER TABLE market_runner_snapshot ADD COLUMN checks_json TEXT");
  });
  const hasBoardEligibility = () => db.prepare("PRAGMA table_info(market_symbol_class)").all().some(row => row.name === "active_usdt_perpetual");
  if (!hasBoardEligibility()) transaction(() => {
    if (!hasBoardEligibility()) db.exec("ALTER TABLE market_symbol_class ADD COLUMN active_usdt_perpetual INTEGER");
  });

  return {
    alertOutcomes,
    ledger,
    anchorStatuses(eventIds: string[]) {
      const out = new Map<string, string>();
      const stmt = db.prepare("SELECT status FROM market_signal_anchors WHERE event_id=?");
      for (const id of eventIds) {
        const row = stmt.get(id) as Row | undefined;
        if (row) out.set(id, String(row.status));
      }
      return out;
    },
    setAnchorStatus(eventId: string, symbol: string, status: string, nowMs: number) {
      db.prepare(`INSERT INTO market_signal_anchors(event_id,symbol,status,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(event_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`)
        .run(eventId, symbol, status, new Date(nowMs).toISOString());
    },
    latestSignalAt(kind: MarketSignalKind, symbol: string) {
      const row = db.prepare("SELECT MAX(signal_at) AS value FROM market_signals WHERE kind=? AND symbol=?").get(kind, symbol) as Row;
      const ms = Date.parse(String(row?.value ?? ""));
      return Number.isFinite(ms) ? ms : null;
    },
    // Records the signal and, when requested, its push event in one transaction. Returns false on duplicates.
    recordSignal(signal: MarketSignal, nowMs: number, pushEvent?: PushEvent | null, triggerInputs?: object) {
      return transaction(() => {
        const result = db.prepare(`INSERT OR IGNORE INTO market_signals
          (id,kind,symbol,signal_at,ref_price,detail_json,outcome_json,pushed,created_at) VALUES (?,?,?,?,?,?,NULL,?,?)`)
          .run(signal.id, signal.kind, signal.symbol, signal.signalAt, signal.refPrice, JSON.stringify(signal.detail), pushEvent ? 1 : 0, new Date(nowMs).toISOString());
        if (Number(result.changes) === 0) return false;
        recordTrigger(pushEvent?.id ?? signal.id, signal.kind, signal.symbol, MARKET_SIGNAL_RULE_VERSION, signal.signalAt,
          { signalId: signal.id, refPrice: signal.refPrice, detail: signal.detail, triggerInputs, queuedForPush: Boolean(pushEvent) });
        if (pushEvent) outbox.appendEvent(pushEvent);
        return true;
      });
    },
    pendingOutcomes(kind: MarketSignalKind, dueBeforeMs: number, limit: number) {
      return db.prepare("SELECT * FROM market_signals WHERE kind=? AND outcome_json IS NULL AND signal_at<=? ORDER BY signal_at LIMIT ?")
        .all(kind, new Date(dueBeforeMs).toISOString(), limit)
        .map((row) => rowToSignal(row as Row));
    },
    setOutcome(id: string, outcome: TradeOutcome | WatchOutcome) {
      db.prepare("UPDATE market_signals SET outcome_json=? WHERE id=?").run(JSON.stringify(outcome), id);
    },
    pendingNotes(nowMs: number, sinceMs: number, maxAttempts: number, limit: number) {
      return db.prepare(`SELECT s.* FROM market_signals s JOIN market_symbol_class c ON c.symbol = s.symbol
          WHERE c.underlying_type = 'COIN' AND s.ai_note IS NULL AND s.ai_attempts < ? AND (
            (s.kind = 'pullback_long' AND s.signal_at >= ?) OR (s.kind = 'coil_watch' AND s.signal_at >= ?)
          ) ORDER BY s.signal_at DESC LIMIT ?`)
        .all(maxAttempts, new Date(sinceMs).toISOString(), new Date(Math.max(sinceMs, nowMs - 12 * HOUR_MS)).toISOString(), limit)
        .map((row) => rowToSignal(row as Row));
    },
    recordNoteAttempt(id: string, note: string | null) {
      db.prepare("UPDATE market_signals SET ai_attempts=ai_attempts+1, ai_note=COALESCE(?, ai_note) WHERE id=?").run(note, id);
    },
    listSignals(sinceMs: number) {
      return db.prepare("SELECT * FROM market_signals WHERE signal_at>=? ORDER BY signal_at DESC")
        .all(new Date(sinceMs).toISOString())
        .map((row) => rowToSignal(row as Row));
    },
    upsertPositioning(rows: Array<{
      symbol: string; hourMs: number; close: number; high?: number | null; low?: number | null;
      oiValue: number | null; oiQuantity?: number | null; funding: number | null;
      quoteVolume?: number | null; takerBuyQuote?: number | null;
    }>) {
      transaction(() => {
        const stmt = db.prepare(`INSERT INTO market_positioning_hourly(symbol,hour_ms,close,high,low,oi_value,oi_quantity,funding,quote_volume,taker_buy_quote) VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(symbol,hour_ms) DO UPDATE SET close=excluded.close,
            high=COALESCE(excluded.high, market_positioning_hourly.high),
            low=COALESCE(excluded.low, market_positioning_hourly.low),
            oi_value=COALESCE(excluded.oi_value, market_positioning_hourly.oi_value),
            oi_quantity=COALESCE(excluded.oi_quantity, market_positioning_hourly.oi_quantity),
            funding=COALESCE(excluded.funding, market_positioning_hourly.funding),
            quote_volume=COALESCE(excluded.quote_volume, market_positioning_hourly.quote_volume),
            taker_buy_quote=COALESCE(excluded.taker_buy_quote, market_positioning_hourly.taker_buy_quote)`);
        for (const row of rows) stmt.run(row.symbol, row.hourMs, row.close, row.high ?? null, row.low ?? null, row.oiValue, row.oiQuantity ?? null, row.funding, row.quoteVolume ?? null, row.takerBuyQuote ?? null);
      });
    },
    missingRunnerVolume(fromMs: number, toMs: number) {
      return db.prepare(`SELECT DISTINCT p.symbol FROM market_positioning_hourly p
        JOIN market_symbol_class c ON c.symbol = p.symbol
        WHERE c.underlying_type = 'COIN' AND c.active_usdt_perpetual = 1
        AND p.hour_ms BETWEEN ? AND ? AND (p.quote_volume IS NULL OR p.taker_buy_quote IS NULL)
        ORDER BY p.symbol`).all(fromMs, toMs).map(row => String(row.symbol));
    },
    backfillRunnerVolume(symbol: string, rows: readonly { hourMs: number; quoteVolume: number; takerBuyQuote: number }[]) {
      transaction(() => {
        const stmt = db.prepare(`UPDATE market_positioning_hourly
          SET quote_volume = COALESCE(quote_volume, ?), taker_buy_quote = COALESCE(taker_buy_quote, ?)
          WHERE symbol = ? AND hour_ms = ? AND (quote_volume IS NULL OR taker_buy_quote IS NULL)`);
        for (const row of rows) stmt.run(row.quoteVolume, row.takerBuyQuote, symbol, row.hourMs);
      });
    },
    readRunnerEarlySeries(fromMs: number, toMs: number, symbols: ReadonlySet<string>) {
      const out = new Map<string, RunnerEarlyBar[]>();
      const nullable = (value: unknown) => value === null ? null : Number(value);
      for (const row of db.prepare(`SELECT p.* FROM market_positioning_hourly p
        JOIN market_positioning_hourly latest ON latest.symbol = p.symbol AND latest.hour_ms = ?
        WHERE p.hour_ms BETWEEN ? AND ? ORDER BY p.symbol, p.hour_ms`).all(toMs, fromMs, toMs)) {
        const symbol = String(row.symbol);
        if (!symbols.has(symbol)) continue;
        let bars = out.get(symbol);
        if (!bars) out.set(symbol, bars = []);
        bars.push({ hourMs: Number(row.hour_ms), close: Number(row.close), high: nullable(row.high), low: nullable(row.low),
          quoteVolume: nullable(row.quote_volume), takerBuyQuote: nullable(row.taker_buy_quote) });
      }
      return out;
    },
    readRunnerEarlyMark(symbol: string, nowMs: number) {
      const row = db.prepare("SELECT close FROM market_positioning_hourly WHERE symbol=? AND hour_ms<=? ORDER BY hour_ms DESC LIMIT 1")
        .get(symbol, nowMs - HOUR_MS);
      return row ? Number(row.close) : null;
    },
    /** Hourly close/high/low of one coin from `fromMs`, oldest first, for settling scorecard entries. */
    readLedgerBars(symbol: string, fromMs: number): LedgerHourBar[] {
      return (db.prepare("SELECT hour_ms, close, high, low FROM market_positioning_hourly WHERE symbol=? AND hour_ms>=? ORDER BY hour_ms").all(symbol, fromMs) as Row[])
        .map(row => ({
          hourMs: Number(row.hour_ms), close: Number(row.close),
          high: row.high === null ? null : Number(row.high), low: row.low === null ? null : Number(row.low),
        }));
    },
    /** Hourly closes of one equity perpetual from `fromMs`, oldest first. */
    readEquityBars(symbol: string, fromMs: number): EquityBar[] {
      return (db.prepare("SELECT hour_ms, close, quote_volume FROM market_equity_hourly WHERE symbol=? AND hour_ms>=? ORDER BY hour_ms").all(symbol, fromMs) as Row[])
        .map(row => ({ hourMs: Number(row.hour_ms), close: Number(row.close), quoteVolume: Number(row.quote_volume) }));
    },
    // Hourly closes with OI and funding per symbol, oldest first, for the multi-day run lifecycle.
    readPositioningSeries(fromMs: number, symbols: ReadonlySet<string>) {
      const out = new Map<string, RunnerBar[]>();
      for (const row of db.prepare("SELECT symbol, hour_ms, close, oi_value, oi_quantity, funding FROM market_positioning_hourly WHERE hour_ms>=? ORDER BY symbol, hour_ms").all(fromMs) as Row[]) {
        const symbol = String(row.symbol);
        if (!symbols.has(symbol)) continue;
        let bars = out.get(symbol);
        if (!bars) out.set(symbol, bars = []);
        bars.push({
          hourMs: Number(row.hour_ms), close: Number(row.close),
          oiValue: row.oi_value === null ? null : Number(row.oi_value),
          oiQty: row.oi_quantity === null ? null : Number(row.oi_quantity),
          funding: row.funding === null ? null : Number(row.funding),
        });
      }
      return out;
    },
    countPositioningHours(symbol: string, fromMs: number, toMs: number) {
      const row = db.prepare("SELECT COUNT(*) AS n FROM market_positioning_hourly WHERE symbol=? AND hour_ms BETWEEN ? AND ?")
        .get(symbol, fromMs, toMs) as Row;
      return Number(row?.n ?? 0);
    },
    writeRunnerSnapshot(snapshot: RunnerSnapshot) {
      db.prepare(`INSERT INTO market_runner_snapshot(id,hour_ms,computed_at,universe,coins_json,checks_json) VALUES (1,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET hour_ms=excluded.hour_ms, computed_at=excluded.computed_at,
          universe=excluded.universe, coins_json=excluded.coins_json, checks_json=excluded.checks_json`)
        .run(snapshot.hourMs, snapshot.computedAt, snapshot.universe, JSON.stringify(snapshot.coins), JSON.stringify(snapshot.checks));
    },
    readRunnerSnapshot(): RunnerSnapshot | null {
      const row = db.prepare("SELECT * FROM market_runner_snapshot WHERE id=1").get() as Row | undefined;
      if (!row) return null;
      return {
        hourMs: Number(row.hour_ms), computedAt: String(row.computed_at), universe: Number(row.universe),
        coins: parseJson<RunnerCoin[]>(row.coins_json, []),
        checks: parseJson<RunnerCheck[]>(row.checks_json, []),
      };
    },
    listRunnerEvents(fromMs: number): RunnerEvent[] {
      return db.prepare("SELECT event_json FROM market_runner_events WHERE at>=? ORDER BY at, symbol, kind").all(fromMs)
        .map(row => parseJson<RunnerEvent | null>((row as Row).event_json, null)).filter((event): event is RunnerEvent => event !== null);
    },
    /** Records new 15-minute confirmations; returns how many were not already stored. */
    insertRunnerEvents(events: readonly RunnerEvent[], checks?: ReadonlyMap<string, RunnerCheck>) {
      return transaction(() => {
        const stmt = db.prepare("INSERT OR IGNORE INTO market_runner_events(symbol,kind,at,event_json) VALUES (?,?,?,?)");
        let added = 0;
        for (const event of events) {
          if (!stmt.run(event.symbol, event.kind, event.at, JSON.stringify(event)).changes) continue;
          added++;
          recordTrigger(`runner:${event.kind}:${event.symbol}:${event.at}`, `runner_${event.kind}`, event.symbol,
            "runner-quarter-v1", new Date(event.at).toISOString(), { ...event, check: checks?.get(event.symbol) });
        }
        return added;
      });
    },
    pruneRunnerEvents(beforeMs: number) {
      return Number(db.prepare("DELETE FROM market_runner_events WHERE at<?").run(beforeMs).changes);
    },
    upsertEquityBars(rows: Array<{ symbol: string } & EquityBar>) {
      transaction(() => {
        const stmt = db.prepare(`INSERT INTO market_equity_hourly(symbol,hour_ms,close,quote_volume) VALUES (?,?,?,?)
          ON CONFLICT(symbol,hour_ms) DO UPDATE SET close=excluded.close, quote_volume=excluded.quote_volume`);
        for (const row of rows) stmt.run(row.symbol, row.hourMs, row.close, row.quoteVolume);
      });
    },
    latestEquityBar(symbol: string) {
      const row = db.prepare("SELECT MAX(hour_ms) AS at FROM market_equity_hourly WHERE symbol=?").get(symbol) as Row;
      return row?.at === null || row?.at === undefined ? null : Number(row.at);
    },
    readEquitySeries(fromMs: number, symbols: ReadonlySet<string>) {
      const out = new Map<string, EquityBar[]>();
      for (const row of db.prepare("SELECT symbol, hour_ms, close, quote_volume FROM market_equity_hourly WHERE hour_ms>=? ORDER BY symbol, hour_ms").all(fromMs) as Row[]) {
        const symbol = String(row.symbol);
        if (!symbols.has(symbol)) continue;
        let bars = out.get(symbol);
        if (!bars) out.set(symbol, bars = []);
        bars.push({ hourMs: Number(row.hour_ms), close: Number(row.close), quoteVolume: Number(row.quote_volume) });
      }
      return out;
    },
    pruneEquityBars(beforeMs: number) {
      return Number(db.prepare("DELETE FROM market_equity_hourly WHERE hour_ms<?").run(beforeMs).changes);
    },
    writeEquitySnapshot(snapshot: EquitySnapshot) {
      db.prepare(`INSERT INTO market_equity_snapshot(id,hour_ms,computed_at,last_session,symbols_json) VALUES (1,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET hour_ms=excluded.hour_ms, computed_at=excluded.computed_at,
          last_session=excluded.last_session, symbols_json=excluded.symbols_json`)
        .run(snapshot.hourMs, snapshot.computedAt, snapshot.lastSession, JSON.stringify(snapshot.symbols));
    },
    readEquitySnapshot(): EquitySnapshot | null {
      const row = db.prepare("SELECT * FROM market_equity_snapshot WHERE id=1").get() as Row | undefined;
      if (!row) return null;
      return {
        hourMs: Number(row.hour_ms), computedAt: String(row.computed_at),
        lastSession: row.last_session === null ? null : String(row.last_session),
        symbols: parseJson<EquitySymbolState[]>(row.symbols_json, []),
      };
    },
    readContext<T>(key: string): { value: T | null; okAt: number | null; triedAt: number; error: string | null } | null {
      const row = db.prepare("SELECT * FROM market_context WHERE key=?").get(key) as Row | undefined;
      if (!row) return null;
      return {
        value: row.json === null ? null : parseJson<T | null>(row.json, null),
        okAt: row.ok_at === null ? null : Number(row.ok_at),
        triedAt: Number(row.tried_at),
        error: row.error === null ? null : String(row.error),
      };
    },
    writeContext(key: string, value: unknown, nowMs: number) {
      db.prepare(`INSERT INTO market_context(key,json,ok_at,tried_at,error) VALUES (?,?,?,?,NULL)
        ON CONFLICT(key) DO UPDATE SET json=excluded.json, ok_at=excluded.ok_at, tried_at=excluded.tried_at, error=NULL`)
        .run(key, JSON.stringify(value), nowMs, nowMs);
    },
    /** Records a failed refresh and keeps the last good value. */
    markContextError(key: string, error: string, nowMs: number) {
      db.prepare(`INSERT INTO market_context(key,json,ok_at,tried_at,error) VALUES (?,NULL,NULL,?,?)
        ON CONFLICT(key) DO UPDATE SET tried_at=excluded.tried_at, error=excluded.error`).run(key, nowMs, error.slice(0, 300));
    },
    readRunnerQuarterChecked() {
      const row = db.prepare("SELECT checked_ms FROM market_runner_quarter WHERE id=1").get() as Row | undefined;
      return row ? Number(row.checked_ms) : null;
    },
    markRunnerQuarterChecked(boundaryMs: number) {
      db.prepare(`INSERT INTO market_runner_quarter(id,checked_ms) VALUES (1,?)
        ON CONFLICT(id) DO UPDATE SET checked_ms=excluded.checked_ms`).run(boundaryMs);
    },
    prunePositioning(beforeMs: number) {
      return Number(db.prepare("DELETE FROM market_positioning_hourly WHERE hour_ms<?").run(beforeMs).changes);
    },
    readMeta() {
      const row = db.prepare("SELECT * FROM market_signal_meta WHERE id=1").get() as Row;
      return {
        lastCycleAt: (row?.last_cycle_at as string | null) ?? null,
        lastSuccessAt: (row?.last_success_at as string | null) ?? null,
        lastPositioningHourMs: row?.last_positioning_hour_ms === null || row?.last_positioning_hour_ms === undefined ? null : Number(row.last_positioning_hour_ms),
        runnerEarlyHourMs: typeof row.runner_early_hour_ms === "number" ? row.runner_early_hour_ms : null,
        runnerEarlyBrakedAt: typeof row.runner_early_braked_at === "number" ? row.runner_early_braked_at : null,
        lastPositioningAt: (row?.last_positioning_at as string | null) ?? null,
        lastError: (row?.last_error as string | null) ?? null,
        lastErrorAt: (row?.last_error_at as string | null) ?? null,
      };
    },
    markCycle(input: { nowMs: number; error?: string | null }) {
      const at = new Date(input.nowMs).toISOString();
      if (input.error) {
        db.prepare("UPDATE market_signal_meta SET last_cycle_at=?, last_error=?, last_error_at=? WHERE id=1").run(at, input.error.slice(0, 500), at);
      } else {
        db.prepare("UPDATE market_signal_meta SET last_cycle_at=?, last_success_at=? WHERE id=1").run(at, at);
      }
    },
    markPositioning(hourMs: number, nowMs: number) {
      db.prepare("UPDATE market_signal_meta SET last_positioning_hour_ms=?, last_positioning_at=? WHERE id=1").run(hourMs, new Date(nowMs).toISOString());
    },
    symbolClassesUpdatedAt() {
      // Legacy rows have no trading status; refresh them on the first cycle after upgrading.
      const row = db.prepare("SELECT MAX(updated_at) AS value FROM market_symbol_class WHERE active_usdt_perpetual IS NOT NULL").get() as Row;
      const ms = Date.parse(String(row?.value ?? ""));
      return Number.isFinite(ms) ? ms : null;
    },
    replaceSymbolClasses(rows: Array<{ symbol: string; underlyingType: string; activeUsdtPerpetual?: boolean }>, nowMs: number) {
      transaction(() => {
        db.exec("DELETE FROM market_symbol_class");
        const stmt = db.prepare("INSERT INTO market_symbol_class(symbol,underlying_type,active_usdt_perpetual,updated_at) VALUES (?,?,?,?)");
        const at = new Date(nowMs).toISOString();
        for (const row of rows) stmt.run(row.symbol, row.underlyingType, Number(row.activeUsdtPerpetual === true), at);
      });
    },
    readBoardSymbols(market: MarketBoardMarket): string[] {
      return db.prepare("SELECT symbol FROM market_symbol_class WHERE underlying_type=? AND active_usdt_perpetual=1 ORDER BY symbol")
        .all(market === "equities" ? "EQUITY" : "COIN").map(row => String(row.symbol));
    },
    /** Active non-US stock contracts (KR/TW/HK/CN_EQUITY, PREMARKET): 24h markets. `%_EQUITY` needs a prefix, so plain EQUITY is out. */
    readAsiaStockSymbols(): string[] {
      return db.prepare("SELECT symbol FROM market_symbol_class WHERE (underlying_type LIKE '%_EQUITY' OR underlying_type='PREMARKET') AND active_usdt_perpetual=1 ORDER BY symbol")
        .all().map(row => String(row.symbol));
    },
    /** Contracts on a stock, ETF or other non-crypto underlying (US, Korean, Hong Kong equities…). */
    readStockSymbols() {
      return new Set(db.prepare("SELECT symbol FROM market_symbol_class WHERE underlying_type <> 'COIN'").all().map(row => String(row.symbol)));
    },
    readCoinSymbols() {
      return new Set(db.prepare("SELECT symbol FROM market_symbol_class WHERE underlying_type = 'COIN'").all().map(row => String(row.symbol)));
    },
    isCoinSymbol(symbol: string) {
      return Boolean(db.prepare("SELECT 1 FROM market_symbol_class WHERE symbol = ? AND underlying_type = 'COIN'").get(symbol));
    },
    // Keep the non-crypto badge labels for the board.
    readSymbolClasses(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const row of db.prepare("SELECT symbol, underlying_type FROM market_symbol_class WHERE underlying_type<>'COIN'").all() as Row[]) {
        out[String(row.symbol)] = String(row.underlying_type);
      }
      return out;
    },
    recordRunnerEarlyHour(hourMs: number, nowMs: number,
      advance: (previous: ReadonlyMap<string, RunnerEarlyState>) => {
        states: ReadonlyMap<string, RunnerEarlyState>; candidates: readonly LedgerEntry[];
      }) {
      return ledger.record(() => {
        const cursor = db.prepare("SELECT runner_early_hour_ms FROM market_signal_meta WHERE id=1").get()?.runner_early_hour_ms;
        if (typeof cursor === "number" && cursor >= hourMs) return [];
        const previous = new Map(db.prepare("SELECT symbol, state_json FROM market_runner_early_state").all()
          .map(row => [String(row.symbol), JSON.parse(String(row.state_json)) as RunnerEarlyState]));
        const { states, candidates } = advance(previous);
        const save = db.prepare(`INSERT INTO market_runner_early_state(symbol, state_json) VALUES (?, ?)
          ON CONFLICT(symbol) DO UPDATE SET state_json=excluded.state_json`);
        for (const [symbol, state] of states) save.run(symbol, JSON.stringify(state));
        db.prepare("UPDATE market_signal_meta SET runner_early_hour_ms=? WHERE id=1").run(hourMs);
        return candidates;
      }, nowMs);
    },
    brakeRunnerEarly(nowMs: number, notice: PushEvent | null) {
      return transaction(() => {
        const changed = db.prepare("UPDATE market_signal_meta SET runner_early_braked_at=? WHERE id=1 AND runner_early_braked_at IS NULL").run(nowMs);
        if (!changed.changes) return false;
        if (notice) outbox.appendEvent(notice);
        return Boolean(notice);
      });
    },
    queueRunnerEarlyPush(event: PushEvent) {
      return transaction(() => {
        const meta = db.prepare("SELECT runner_early_braked_at FROM market_signal_meta WHERE id=1").get();
        if (meta?.runner_early_braked_at !== null) return false;
        if (db.prepare("SELECT 1 FROM important_push_outbox WHERE event_id=?").get(event.id)) return false;
        return outbox.appendEvent(event) > 0;
      });
    },
    /** Queues a scorecard status push and remembers when that signal last pushed, in one transaction. */
    queueScorecardPush(key: string, event: PushEvent, nowMs: number) {
      transaction(() => {
        outbox.appendEvent(event);
        ledger.markStatusPush(key, nowMs);
      });
    },
    /** 重点币 pushes ride the signals outbox; each event id is unique, so a retry never queues twice. */
    queueWatchCoinPush(event: PushEvent) {
      outbox.appendEvent(event);
    },
    readAfter: outbox.readAfter,
    getBaseline: () => ({ lastSequence: outbox.getBaseline().lastSequence }),
    revalidate(event: PushEvent, nowMs: number) {
      if (event.source === "signals" && event.stage === "watch_coin") return Date.parse(event.expiresAt) > nowMs;
      if (event.source === "signals" && event.stage === "altcoin_probe") return event.ruleVersion === PROBE_ATTRIBUTION_VERSION && Date.parse(event.expiresAt) > nowMs;
      if (event.source === "signals" && event.stage === "runner_early_brake") return Date.parse(event.expiresAt) > nowMs;
      if (event.source === "signals" && event.stage === "runner_early") {
        const meta = db.prepare("SELECT runner_early_braked_at FROM market_signal_meta WHERE id=1").get();
        const brakedAt = typeof meta?.runner_early_braked_at === "number" ? meta.runner_early_braked_at : null;
        return runnerEarlyPushStatus(process.env, brakedAt) === "on" && Date.parse(event.expiresAt) > nowMs;
      }
      // A scorecard push still goes out only while that signal's light is red.
      if (event.source === "signals" && event.stage === "scorecard_status" && event.episodeId.startsWith("scorecard:")) {
        const key = event.episodeId.split(":")[1];
        // A US equity push queued before 2026-12-08 is dropped: those groups are no longer scored.
        if (!SCORECARD_PUSH_KEYS.has(key)) return false;
        return Date.parse(event.expiresAt) > nowMs && ledger.readScorecard()?.groups.all.find(group => group.key === key)?.status === "failing";
      }
      if (event.source !== "signals" || event.stage !== "pullback_entry" || !event.episodeId.startsWith("signals:")) return false;
      return Date.parse(event.expiresAt) > nowMs && Boolean(db.prepare(`
        SELECT 1 FROM market_signals s JOIN market_symbol_class c ON c.symbol = s.symbol
        WHERE s.id = ? AND c.underlying_type = 'COIN'
      `).get(event.episodeId.slice("signals:".length)));
    },
    close() { db.close(); },
  };
}

export type MarketSignalsStore = ReturnType<typeof openMarketSignalsStore>;

/** Symbols on the run board, read-only for other workers. A read failure only drops the extra chart streams. */
export function readRunnerBoardSymbols(env: EnvLike = process.env): string[] {
  const path = marketSignalsDbPath(env);
  if (path === ":memory:" || !existsSync(path)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare("SELECT coins_json FROM market_runner_snapshot WHERE id=1").get() as Row | undefined;
    return parseJson<{ symbol?: unknown }[]>(row?.coins_json, []).map(coin => String(coin.symbol ?? "")).filter(Boolean);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export type MarketSignalsSnapshot = {
  generatedAt: string;
  searchSymbols: string[];
  specialWinRates: FocusWinRateRow[];
  signals: MarketSignal[];
  stats: Record<MarketSignalKind, MarketSignalStats>;
  meta: ReturnType<MarketSignalsStore["readMeta"]>;
  symbolClasses: Record<string, string>;
  coinSymbols: string[];
  cryptoStats: Record<MarketSignalKind, MarketSignalStats>;
  cryptoAlertOutcomeGroups: AlertOutcomeGroupStats[];
  equityAlertOutcomeGroups: AlertOutcomeGroupStats[];
  alertOutcomeStats: { windowDays: number; groups: AlertOutcomeGroupStats[] };
  // Raw (not direction-adjusted) follow-up % per alert id for alerts in the last 24h.
  recentAlertOutcomes: Record<string, { "1h": number | null; "4h": number | null; "24h": number | null }>;
  rules: Pick<MarketSignalRules, "pullbackPct" | "maxPre24hPct" | "stopPct" | "btcShortWarningPct">;
};

export const ALERT_OUTCOME_STATS_DAYS = 14;

export function readMarketSignalsSnapshot(input: {
  store?: MarketSignalsStore; nowMs?: number; env?: EnvLike; market?: MarketBoardMarket;
  focusAlerts?: readonly FocusAlertCandidate[];
} = {}): MarketSignalsSnapshot {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const rules = getMarketSignalRules(env);
  const store = input.store ?? openMarketSignalsStore(marketSignalsDbPath(env));
  try {
    const searchSymbols = input.market ? store.readBoardSymbols(input.market) : [];
    const eligible = input.market ? new Set(searchSymbols) : null;
    const window = store.listSignals(nowMs - rules.statsWindowMs).filter(row => !eligible || eligible.has(row.symbol));
    const outcomeRows = store.alertOutcomes.list(nowMs - ALERT_OUTCOME_STATS_DAYS * 24 * HOUR_MS).filter(row => !eligible || eligible.has(row.symbol));
    const coinSymbols = store.readCoinSymbols();
    const symbolClasses = store.readSymbolClasses();
    const cryptoWindow = window.filter(signal => coinSymbols.has(signal.symbol));
    const recentAlertOutcomes: MarketSignalsSnapshot["recentAlertOutcomes"] = {};
    for (const row of outcomeRows) {
      if (Date.parse(row.occurredAt) < nowMs - 25 * HOUR_MS) break;
      if (row.ret1hPct === null) continue;
      recentAlertOutcomes[row.eventId] = { "1h": row.ret1hPct, "4h": row.ret4hPct, "24h": row.ret24hPct };
    }
    return {
      generatedAt: new Date(nowMs).toISOString(),
      searchSymbols,
      specialWinRates: input.market && eligible && input.focusAlerts
        ? summarizeFocusAlerts(input.focusAlerts, outcomeRows, eligible, input.market, nowMs) : [],
      signals: window.filter((signal) => Date.parse(signal.signalAt) >= nowMs - 24 * HOUR_MS),
      stats: {
        pullback_long: summarizeSignals(window, "pullback_long"),
        volatile_watch: summarizeSignals(window, "volatile_watch"),
        coil_watch: summarizeSignals(window, "coil_watch"),
      },
      meta: store.readMeta(),
      symbolClasses,
      coinSymbols: [...coinSymbols],
      cryptoStats: {
        pullback_long: summarizeSignals(cryptoWindow, "pullback_long"),
        volatile_watch: summarizeSignals(cryptoWindow, "volatile_watch"),
        coil_watch: summarizeSignals(cryptoWindow, "coil_watch"),
      },
      cryptoAlertOutcomeGroups: summarizeAlertOutcomes(outcomeRows.filter(row => coinSymbols.has(row.symbol))),
      equityAlertOutcomeGroups: summarizeAlertOutcomes(outcomeRows.filter(row => symbolClasses[row.symbol] === "EQUITY")),
      alertOutcomeStats: {
        windowDays: ALERT_OUTCOME_STATS_DAYS,
        groups: summarizeAlertOutcomes(outcomeRows),
      },
      recentAlertOutcomes,
      rules: { pullbackPct: rules.pullbackPct, maxPre24hPct: rules.maxPre24hPct, stopPct: rules.stopPct, btcShortWarningPct: rules.btcShortWarningPct },
    };
  } finally {
    if (!input.store) store.close();
  }
}
