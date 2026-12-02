import { createBinanceFuturesClient, isActiveUsdtPerpetual, type BinanceMarketClient } from "./market-alerts-binance.ts";
import { isStableOrFiatBase } from "./market-alerts-core.ts";
import { RUNNER_RULES, buildRunnerSnapshot, quarterTriggers, type RunnerEvent } from "./market-runners.ts";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import type { EnvLike } from "./important-push-types.ts";
import { AiProvidersBlockedError, isQuotaExhaustedError } from "./ai-provider-fallback.ts";
import { generateSignalNote } from "./market-signals-ai.ts";
import { ALERT_OUTCOME_BAR_MS, fillAlertOutcome, seedFromEvent, type AlertOutcomeRow } from "./market-alert-outcomes.ts";
import {
  buildPullbackPushEvent,
  classifyPositioning,
  computeTradeOutcome,
  computeWatchOutcome,
  evaluatePullback,
  getMarketSignalRules,
  marketSignalsDbPath,
  normalizeKlines,
  openMarketSignalsStore,
  type MarketSignal,
  type MarketSignalKind,
  type MarketSignalRules,
  type MarketSignalsStore,
  type PositioningPoint,
} from "./market-signals.ts";

const HOUR_MS = 60 * 60_000;
const BAR_15M_MS = 15 * 60_000;
const MAX_PULLBACK_SYMBOLS_PER_CYCLE = 40;
const MAX_OUTCOMES_PER_CYCLE = 20;
// Alert follow-up tracking: one 5m kline request per symbol, bounded per cycle to stay well inside Binance weight.
const MAX_ALERT_OUTCOME_SYMBOLS_PER_CYCLE = 20;
const MAX_ALERT_OUTCOME_ROWS_PER_CYCLE = 600;
const ALERT_OUTCOME_BACKFILL_MS = 7 * 24 * HOUR_MS;
const ALERT_OUTCOME_SEED_OVERLAP_MS = 2 * HOUR_MS;
const ALERT_OUTCOME_SEED_PAGES = 20;
const ALERT_OUTCOME_FINAL_MS = 24 * HOUR_MS;
// Positioning is read a few minutes after each hour so the 1h bar and OI point have settled.
const POSITIONING_SETTLE_MS = 3 * 60_000;
// Run lifecycle: classify from 30 days of stored closes; a coin new to the universe gets 14 days once.
const RUNNER_HISTORY_MS = 30 * 24 * HOUR_MS;
const RUNNER_BACKFILL_HOURS = 336;
const RUNNER_EXCLUDED = new Set(["PAXGUSDT", "XAUTUSDT"]);
// A 15-minute bar is read one minute after it closes; checks stop if the hourly snapshot is over 2h old.
const QUARTER_SETTLE_MS = 60_000;
const QUARTER_STALE_MS = 2 * HOUR_MS;
// Keep the official classification current for newly listed contracts.
const SYMBOL_CLASS_REFRESH_MS = 15 * 60_000;

type AlertsStore = ReturnType<typeof openMarketAlertsStore>;

function safeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export type MarketSignalsCycleResult = {
  anchors: number;
  symbolsChecked: number;
  filled: number;
  pushed: number;
  outcomes: number;
  alertOutcomes: { seeded: number; updated: number; symbols: number };
  positioning: { hourMs: number; symbols: number; volatile: number; coil: number } | null;
  runners: { hourMs: number; universe: number; coins: number } | null;
  runnerChecks: { boundaryMs: number; symbols: number; events: number } | null;
  notes: number;
  errors: string[];
};

async function runPullbackChecks(input: {
  alerts: AlertsStore;
  signals: MarketSignalsStore;
  client: BinanceMarketClient;
  nowMs: number;
  rules: MarketSignalRules;
  result: MarketSignalsCycleResult;
  coinSymbols: Set<string>;
}) {
  const { alerts, signals, client, nowMs, rules, result, coinSymbols } = input;
  if (!client.getKlinesSince || !coinSymbols.size) return;
  const since = new Date(nowMs - rules.pullbackWindowMs - HOUR_MS).toISOString();
  const events = alerts
    .listAlertEvents({ type: "volatility", from: since, limit: 200, to: new Date(nowMs).toISOString() })
    .filter((event) => event.side === "LONG" && coinSymbols.has(event.symbol));
  const statuses = signals.anchorStatuses(events.map((event) => event.id));
  const open = events.filter((event) => !statuses.has(event.id));
  result.anchors = open.length;
  const bySymbol = new Map<string, typeof open>();
  for (const event of open) bySymbol.set(event.symbol, [...(bySymbol.get(event.symbol) ?? []), event]);
  const symbols = [...bySymbol.keys()].slice(0, MAX_PULLBACK_SYMBOLS_PER_CYCLE);
  for (const symbol of symbols) {
    const anchors = (bySymbol.get(symbol) ?? []).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const earliest = Date.parse(anchors[0].occurredAt);
    let bars;
    try {
      const start = earliest - 24 * HOUR_MS - 2 * BAR_15M_MS;
      const limit = Math.min(1500, Math.ceil((nowMs - start) / BAR_15M_MS) + 2);
      bars = normalizeKlines(await client.getKlinesSince(symbol, "15m", start, limit));
    } catch (error) {
      result.errors.push(`${symbol}: ${safeError(error)}`);
      continue;
    }
    result.symbolsChecked += 1;
    for (const anchor of anchors) {
      const triggerAtMs = Date.parse(anchor.occurredAt);
      const last = signals.latestSignalAt("pullback_long", symbol);
      // One open trade per symbol: a trigger during an active 24h hold does not start another.
      if (last !== null && triggerAtMs < last + rules.holdMs) {
        signals.setAnchorStatus(anchor.id, symbol, "skipped_active", nowMs);
        continue;
      }
      const evaluation = evaluatePullback({ triggerAtMs, bars15m: bars, nowMs, rules });
      if (evaluation.status === "waiting") continue;
      if (evaluation.status !== "filled") {
        signals.setAnchorStatus(anchor.id, symbol, evaluation.status === "rejected" ? `rejected_${evaluation.reason}` : "expired", nowMs);
        continue;
      }
      const signalAt = new Date(evaluation.entryAtMs).toISOString();
      const signal: MarketSignal = {
        id: `pullback_long:${symbol}:${signalAt}`,
        kind: "pullback_long",
        symbol,
        signalAt,
        refPrice: evaluation.entryPrice,
        detail: {
          triggerEventId: anchor.id,
          triggerAt: anchor.occurredAt,
          triggerPrice: anchor.price,
          triggerLevel: anchor.level,
          triggerName: anchor.trigger,
          pre24hPct: Math.round(evaluation.pre24hPct * 100) / 100,
          highSinceTrigger: evaluation.highSinceTrigger,
          stopPrice: evaluation.stopPrice,
          pullbackPct: rules.pullbackPct,
        },
        outcome: null,
        pushed: false,
      };
      // Late discoveries (e.g. after a restart) are still recorded for statistics but never pushed.
      const fresh = nowMs - evaluation.entryAtMs <= rules.fillFreshMs;
      const event = fresh ? buildPullbackPushEvent(signal, rules) : null;
      if (signals.recordSignal(signal, nowMs, event)) {
        result.filled += 1;
        if (event) result.pushed += 1;
      }
      signals.setAnchorStatus(anchor.id, symbol, "filled", nowMs);
    }
  }
}

async function runOutcomes(input: {
  signals: MarketSignalsStore;
  client: BinanceMarketClient;
  nowMs: number;
  rules: MarketSignalRules;
  result: MarketSignalsCycleResult;
}) {
  const { signals, client, nowMs, rules, result } = input;
  if (!client.getKlinesSince) return;
  const jobs: Array<{ kind: MarketSignalKind; dueMs: number }> = [
    { kind: "pullback_long", dueMs: nowMs - rules.holdMs - BAR_15M_MS },
    { kind: "volatile_watch", dueMs: nowMs - rules.watchOutcomeMs - BAR_15M_MS },
    { kind: "coil_watch", dueMs: nowMs - rules.watchOutcomeMs - BAR_15M_MS },
  ];
  let budget = MAX_OUTCOMES_PER_CYCLE;
  for (const job of jobs) {
    for (const signal of signals.pendingOutcomes(job.kind, job.dueMs, budget)) {
      if (budget <= 0) return;
      budget -= 1;
      const startMs = Date.parse(signal.signalAt);
      const windowMs = job.kind === "pullback_long" ? rules.holdMs : rules.watchOutcomeMs;
      try {
        const bars = normalizeKlines(await client.getKlinesSince(signal.symbol, "15m", startMs, Math.round(windowMs / BAR_15M_MS) + 4));
        const outcome = job.kind === "pullback_long"
          ? computeTradeOutcome({ entryPrice: signal.refPrice, entryAtMs: startMs, bars15m: bars, nowMs, stopPct: rules.stopPct, holdMs: rules.holdMs })
          : computeWatchOutcome({ refPrice: signal.refPrice, startMs, bars15m: bars, nowMs, windowMs });
        if (outcome) {
          signals.setOutcome(signal.id, outcome);
          result.outcomes += 1;
        }
      } catch (error) {
        result.errors.push(`outcome ${signal.symbol}: ${safeError(error)}`);
      }
    }
  }
}

function excludedSymbol(symbol: string) {
  if (!symbol.endsWith("USDT")) return true;
  const base = symbol.slice(0, -4);
  return isStableOrFiatBase(base) || base === "BTC" || base === "ETH";
}

function exchangeNumber(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function runAlertOutcomes(input: {
  alerts: AlertsStore;
  signals: MarketSignalsStore;
  client: BinanceMarketClient;
  nowMs: number;
  result: MarketSignalsCycleResult;
}) {
  const { alerts, signals, client, nowMs, result } = input;
  const repo = signals.alertOutcomes;
  repo.prune(nowMs);
  // Seed new alerts; the overlap re-reads alerts recorded slightly out of order.
  const latest = repo.latestSeededAt();
  const fromMs = Math.max(nowMs - ALERT_OUTCOME_BACKFILL_MS, latest === null ? 0 : latest - ALERT_OUTCOME_SEED_OVERLAP_MS);
  const from = new Date(fromMs).toISOString();
  const now = new Date(nowMs).toISOString();
  for (let page = 1; page <= ALERT_OUTCOME_SEED_PAGES; page += 1) {
    const events = alerts.listAlertEvents({ from, to: now, limit: 200, page });
    const rows = events.map((event) => seedFromEvent(event)).filter((row): row is AlertOutcomeRow => row !== null);
    result.alertOutcomes.seeded += repo.seed(rows, nowMs);
    if (events.length < 200) break;
  }

  if (!client.getKlinesSince) return;
  const bySymbol = new Map<string, AlertOutcomeRow[]>();
  for (const row of repo.due(nowMs, MAX_ALERT_OUTCOME_ROWS_PER_CYCLE)) {
    const list = bySymbol.get(row.symbol);
    if (list) list.push(row);
    else if (bySymbol.size < MAX_ALERT_OUTCOME_SYMBOLS_PER_CYCLE) bySymbol.set(row.symbol, [row]);
  }
  for (const [symbol, rows] of bySymbol) {
    const startMs = Math.floor(Date.parse(rows[0].occurredAt) / ALERT_OUTCOME_BAR_MS) * ALERT_OUTCOME_BAR_MS;
    const endMs = Math.min(nowMs, Math.max(...rows.map((row) => Date.parse(row.occurredAt))) + ALERT_OUTCOME_FINAL_MS);
    const limit = Math.max(2, Math.min(1500, Math.ceil((endMs - startMs) / ALERT_OUTCOME_BAR_MS) + 2));
    let bars;
    try {
      bars = normalizeKlines(await client.getKlinesSince(symbol, "5m", startMs, limit));
    } catch (error) {
      result.errors.push(`alert outcome ${symbol}: ${safeError(error)}`);
      for (const row of rows) {
        const given = fillAlertOutcome(row, [], nowMs);
        repo.save({ ...(given ?? row), attempts: row.attempts + 1 }, nowMs);
      }
      continue;
    }
    result.alertOutcomes.symbols += 1;
    for (const row of rows) {
      const next = fillAlertOutcome(row, bars, nowMs);
      if (next) result.alertOutcomes.updated += 1;
      repo.save({ ...(next ?? row), attempts: row.attempts + 1 }, nowMs);
    }
  }
}

// Binance labels each contract's underlying (COIN, EQUITY, HK_EQUITY, COMMODITY, ...); the board badges non-crypto ones.
async function refreshSymbolClasses(input: { signals: MarketSignalsStore; client: BinanceMarketClient; nowMs: number }) {
  if (typeof input.client.getExchangeInfo !== "function") return false;
  const last = input.signals.symbolClassesUpdatedAt();
  if (last !== null && input.nowMs - last < SYMBOL_CLASS_REFRESH_MS) return false;
  const info = await input.client.getExchangeInfo();
  const rows = (info.symbols ?? [])
    .map((row) => ({
      symbol: String(row.symbol ?? ""),
      underlyingType: String(row.underlyingType ?? "").toUpperCase(),
      activeUsdtPerpetual: isActiveUsdtPerpetual(row),
    }))
    .filter((row) => row.symbol && row.underlyingType);
  if (!rows.length) return false;
  input.signals.replaceSymbolClasses(rows, input.nowMs);
  return true;
}

async function runPositioning(input: {
  signals: MarketSignalsStore;
  client: BinanceMarketClient;
  nowMs: number;
  cycleStartedAt: number;
  rules: MarketSignalRules;
  result: MarketSignalsCycleResult;
  coinSymbols: Set<string>;
}) {
  const { signals, client, nowMs, rules, result, coinSymbols } = input;
  if (!client.getKlinesSince || !client.getHourlyOpenInterest || !client.getPremiumIndex || !coinSymbols.size) return;
  // The last fully closed hourly bar opened one hour before the current hour.
  const hourMs = Math.floor((nowMs - POSITIONING_SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
  const meta = signals.readMeta();
  if (meta.lastPositioningHourMs !== null && meta.lastPositioningHourMs >= hourMs) return;

  const [tickers, premium] = await Promise.all([client.getTickers24h(), client.getPremiumIndex()]);
  const receivedAtMs = nowMs + Math.max(0, Date.now() - input.cycleStartedAt);
  const funding = new Map<string, number>();
  const fundingSamples: Array<{ symbol: string; rate: number; observedAtMs: number }> = [];
  for (const row of premium) {
    const rate = exchangeNumber(row.lastFundingRate);
    const symbol = String(row.symbol ?? "");
    if (rate === null || !symbol) continue;
    funding.set(symbol, rate);
    const observedAtMs = exchangeNumber(row.time);
    if (observedAtMs !== null && Number.isSafeInteger(observedAtMs) && observedAtMs > 0 && observedAtMs <= receivedAtMs) {
      fundingSamples.push({ symbol, rate, observedAtMs });
    }
  }
  signals.upsertFundingRates(fundingSamples);
  const universe = tickers
    .filter((row) => Number(row.quoteVolume) >= rules.positioningMinQuoteVolume)
    .map((row) => String(row.symbol))
    .filter((symbol) => coinSymbols.has(symbol) && !excludedSymbol(symbol));

  let volatile = 0, coil = 0, stored = 0;
  for (const symbol of universe) {
    try {
      // A coin new to the universe (or back after a gap) gets two weeks of closes once, so the run lifecycle
      // can classify it right away instead of ten hours-of-history later.
      const missing = signals.countPositioningHours(symbol, hourMs - (RUNNER_RULES.minHours - 1) * HOUR_MS, hourMs - HOUR_MS) <
        RUNNER_RULES.minHours - 1;
      const bars = missing ? RUNNER_BACKFILL_HOURS : 26;
      const [klineRows, oiRows] = await Promise.all([
        client.getKlinesSince(symbol, "1h", hourMs - (bars - 1) * HOUR_MS, bars),
        client.getHourlyOpenInterest(symbol, 26),
      ]);
      const oiByHour = new Map<number, number>();
      const quantityByCloseTime = new Map<number, number>();
      for (const row of oiRows) {
        const stamp = exchangeNumber(row.timestamp);
        if (stamp === null) continue;
        const value = exchangeNumber(row.sumOpenInterestValue);
        // OI snapshots are stamped at the hour boundary; align them with the bar that just closed.
        const stampHour = Math.floor(stamp / HOUR_MS) * HOUR_MS - HOUR_MS;
        if (value !== null) oiByHour.set(stampHour, value);
        const quantity = exchangeNumber(row.sumOpenInterest);
        if (quantity !== null && quantity >= 0) quantityByCloseTime.set(stamp, quantity);
      }
      const points: PositioningPoint[] = normalizeKlines(klineRows)
        .filter((bar) => bar.t <= hourMs)
        .map((bar) => ({ hourMs: bar.t, close: bar.c, oiValue: oiByHour.get(bar.t) ?? null }));
      if (!points.length || points.at(-1)!.hourMs !== hourMs) continue;
      const rate = funding.get(symbol) ?? null;
      signals.upsertPositioning(points.map((point) => ({
        symbol, ...point, oiQuantity: quantityByCloseTime.get(point.hourMs + HOUR_MS) ?? null,
        funding: point.hourMs === hourMs ? rate : null,
      })));
      stored += 1;
      const state = classifyPositioning({ symbol, points, funding: rate, rules });
      if (!state) continue;
      const signalAt = new Date(hourMs + HOUR_MS).toISOString();
      const detail = {
        funding: state.funding,
        oi24hPct: state.oi24hPct === null ? null : Math.round(state.oi24hPct * 10) / 10,
        px4hPct: state.px4hPct === null ? null : Math.round(state.px4hPct * 10) / 10,
        px24hPct: state.px24hPct === null ? null : Math.round(state.px24hPct * 10) / 10,
      };
      for (const kind of ["coil_watch", "volatile_watch"] as const) {
        if (kind === "coil_watch" ? !state.coil : !state.volatile) continue;
        const last = signals.latestSignalAt(kind, symbol);
        if (last !== null && nowMs - last < rules.watchCooldownMs) continue;
        const recorded = signals.recordSignal({
          id: `${kind}:${symbol}:${signalAt}`,
          kind, symbol, signalAt, refPrice: state.close, detail, outcome: null, pushed: false,
        }, nowMs, null);
        if (recorded) { if (kind === "coil_watch") coil += 1; else volatile += 1; }
      }
    } catch (error) {
      result.errors.push(`positioning ${symbol}: ${safeError(error)}`);
    }
  }
  signals.prunePositioning(nowMs - rules.positioningRetentionMs);
  signals.markPositioning(hourMs, nowMs);
  result.positioning = { hourMs, symbols: stored, volatile, coil };
}

function classifyRunners(signals: MarketSignalsStore, latest: number, nowMs: number, coinSymbols: Set<string>) {
  const eligible = new Set([...coinSymbols].filter(symbol => !excludedSymbol(symbol) && !RUNNER_EXCLUDED.has(symbol)));
  return buildRunnerSnapshot(signals.readPositioningSeries(latest - RUNNER_HISTORY_MS, eligible), nowMs,
    signals.listRunnerEvents(latest - RUNNER_HISTORY_MS));
}

// Classify the multi-day run lifecycle once per new positioning hour. It reads stored closes only.
function runRunners(input: { signals: MarketSignalsStore; nowMs: number; result: MarketSignalsCycleResult; coinSymbols: Set<string> }) {
  const { signals, nowMs, result, coinSymbols } = input;
  const latest = signals.readMeta().lastPositioningHourMs;
  if (latest === null || (signals.readRunnerSnapshot()?.hourMs ?? -Infinity) >= latest) return;
  const snapshot = classifyRunners(signals, latest, nowMs, coinSymbols);
  if (!snapshot || snapshot.hourMs < latest) return;
  signals.writeRunnerSnapshot(snapshot);
  signals.pruneRunnerEvents(latest - RUNNER_HISTORY_MS);
  result.runners = { hourMs: snapshot.hourMs, universe: snapshot.universe, coins: snapshot.coins.length };
}

// Between hourly recomputes, compare each closed 15-minute bar of the coins on watch (live runs and
// +100% pumps) with the thresholds fixed at the latest hourly close. A confirmation is recorded and
// the board is reclassified right away.
async function runQuarterChecks(input: {
  signals: MarketSignalsStore; client: BinanceMarketClient; nowMs: number; result: MarketSignalsCycleResult; coinSymbols: Set<string>;
}) {
  const { signals, client, nowMs, result, coinSymbols } = input;
  const Q = RUNNER_RULES.quarterMs;
  const boundary = Math.floor((nowMs - QUARTER_SETTLE_MS) / Q) * Q;
  const checked = signals.readRunnerQuarterChecked();
  if (!client.getKlinesSince || (checked !== null && checked >= boundary)) return;
  const snapshot = signals.readRunnerSnapshot();
  // Thresholds come from the latest hourly close; skip a stale snapshot rather than act on old levels.
  // The quarter that ends on the hour is that hour's close: the hourly recompute judges it with fresh
  // thresholds, even if this cycle runs before that hour's snapshot exists.
  const fresh = snapshot && boundary % HOUR_MS !== 0 && boundary > snapshot.hourMs + HOUR_MS &&
    boundary - (snapshot.hourMs + HOUR_MS) <= QUARTER_STALE_MS;
  const checks = fresh ? snapshot.checks.filter(check => coinSymbols.has(check.symbol)) : [];
  const found: RunnerEvent[] = [];
  let symbols = 0;
  for (const check of checks) {
    try {
      const bar = normalizeKlines(await client.getKlinesSince(check.symbol, "15m", boundary - Q, 2))
        .find(row => row.t === boundary - Q);
      if (!bar) continue;
      symbols++;
      found.push(...quarterTriggers(check, bar.c, boundary));
    } catch (error) {
      result.errors.push(`runner 15m ${check.symbol}: ${safeError(error)}`);
    }
  }
  const added = found.length ? signals.insertRunnerEvents(found) : 0;
  if (added && snapshot) {
    const next = classifyRunners(signals, snapshot.hourMs, nowMs, coinSymbols);
    if (next && next.hourMs === snapshot.hourMs) signals.writeRunnerSnapshot(next);
  }
  signals.markRunnerQuarterChecked(boundary);
  result.runnerChecks = { boundaryMs: boundary, symbols, events: added };
}

// One neutral sentence per pullback / coil signal, generated after the signal is recorded so pushes never wait on AI.
async function runNotes(input: {
  alerts: AlertsStore;
  signals: MarketSignalsStore;
  nowMs: number;
  rules: MarketSignalRules;
  result: MarketSignalsCycleResult;
  env: EnvLike;
  generate?: typeof generateSignalNote;
}) {
  const { alerts, signals, nowMs, rules, result } = input;
  const generate = input.generate ?? generateSignalNote;
  const pending = signals.pendingNotes(nowMs, nowMs - rules.aiNoteWindowMs, rules.aiMaxAttempts, rules.aiNotesPerCycle);
  for (const signal of pending) {
    let note: string | null = null;
    try {
      const recentEvents = alerts
        .listAlertEvents({ symbol: signal.symbol, from: new Date(nowMs - 24 * HOUR_MS).toISOString(), limit: 12, to: new Date(nowMs).toISOString() })
        .map((event) => ({ occurredAt: event.occurredAt, stage: event.stage, level: event.level, changePct: event.changePct === null ? null : Math.round(event.changePct * 10) / 10 }));
      note = await generate({ context: { signal, recentEvents }, env: input.env });
      if (note === null) break;
    } catch (error) {
      if (error instanceof AiProvidersBlockedError || isQuotaExhaustedError(error) || /\bHTTP 429\b/.test(safeError(error))) break;
      result.errors.push("note " + signal.symbol + ": " + safeError(error));
    }
    signals.recordNoteAttempt(signal.id, note);
    if (note) result.notes += 1;
  }
}

export async function runMarketSignalsCycle(input: {
  env?: EnvLike;
  nowMs?: number;
  alerts?: AlertsStore;
  signals?: MarketSignalsStore;
  client?: BinanceMarketClient;
  generateNote?: typeof generateSignalNote;
} = {}): Promise<MarketSignalsCycleResult> {
  const env = input.env ?? process.env;
  const cycleStartedAt = Date.now();
  const nowMs = input.nowMs ?? cycleStartedAt;
  const rules = getMarketSignalRules(env);
  const alerts = input.alerts ?? openMarketAlertsStore();
  const signals = input.signals ?? openMarketSignalsStore(marketSignalsDbPath(env));
  const client = input.client ?? createBinanceFuturesClient({}, { rateLimitStore: alerts });
  const result: MarketSignalsCycleResult = {
    anchors: 0, symbolsChecked: 0, filled: 0, pushed: 0, outcomes: 0,
    alertOutcomes: { seeded: 0, updated: 0, symbols: 0 },
    positioning: null, runners: null, runnerChecks: null, notes: 0, errors: [],
  };
  try {
    try {
      await refreshSymbolClasses({ signals, client, nowMs });
    } catch (error) {
      result.errors.push(`symbol classes: ${safeError(error)}`);
    }
    const coinSymbols = signals.readCoinSymbols();
    await runPullbackChecks({ alerts, signals, client, nowMs, rules, result, coinSymbols });
    await runOutcomes({ signals, client, nowMs, rules, result });
    try {
      await runAlertOutcomes({ alerts, signals, client, nowMs, result });
    } catch (error) {
      result.errors.push(`alert outcomes: ${safeError(error)}`);
    }
    try {
      await runPositioning({ signals, client, nowMs, cycleStartedAt, rules, result, coinSymbols });
    } catch (error) {
      result.errors.push(`positioning: ${safeError(error)}`);
    }
    try {
      runRunners({ signals, nowMs, result, coinSymbols });
    } catch (error) {
      result.errors.push(`runners: ${safeError(error)}`);
    }
    try {
      await runQuarterChecks({ signals, client, nowMs, result, coinSymbols });
    } catch (error) {
      result.errors.push(`runner checks: ${safeError(error)}`);
    }
    if (rules.aiEnabled) await runNotes({ alerts, signals, nowMs, rules, result, env, generate: input.generateNote });
    signals.markCycle({ nowMs, error: result.errors.length ? result.errors.slice(0, 3).join("; ") : null });
    return result;
  } catch (error) {
    signals.markCycle({ nowMs, error: safeError(error) });
    throw error;
  } finally {
    if (!input.signals) signals.close();
    if (!input.alerts) alerts.close();
  }
}
