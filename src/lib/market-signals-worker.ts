import { createBinanceFuturesClient, isActiveUsdtPerpetual, type BinanceMarketClient } from "./market-alerts-binance.ts";
import { EQUITY_RULES, buildEquitySnapshot } from "./market-equities.ts";
import { readHeldEquitySymbols } from "./equity-holdings-reader.ts";
import { usWatchSymbols } from "./equity-watchlist.ts";
import { RUNNER_HISTORY_MS, RUNNER_RULES, buildRunnerSnapshot, classifyRunnerEarly, isPositioningSymbol, isRunnerSymbol, quarterTriggers, type RunnerEarlyState, type RunnerEvent, type RunnerSnapshot } from "./market-runners.ts";
import {
  LEDGER_RULES,
  freshLedgerEntries,
  fundingCostPct,
  needsFunding,
  buildScorecardSnapshot,
  scorecardStatusPushes,
  SCORECARD_DEFINITIONS,
  runnerLedgerCandidates,
  runnerEarlyLedgerEntry,
  settleCryptoEntry,
  withFunding,
  type LedgerEntry,
  type LedgerHourBar,
} from "./signal-ledger.ts";
import { runnerEarlyBrakePush, runnerEarlyPush, runnerEarlyPushStatus, runnerEarlyStats, shouldBrakeRunnerEarly } from "./runner-early.ts";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { runMarketContext, type MarketContextResult } from "./market-context-worker.ts";
import type { EnvLike } from "./important-push-types.ts";
import { ALERT_OUTCOME_BAR_MS, fillAlertOutcome, seedFromEvent, type AlertOutcomeRow } from "./market-alert-outcomes.ts";
import {
  classifyPositioning,
  computeTradeOutcome,
  computeWatchOutcome,
  getMarketSignalRules,
  marketSignalsDbPath,
  normalizeKlines,
  openMarketSignalsStore,
  type MarketSignalKind,
  type MarketSignalRules,
  type MarketSignalsStore,
  type PositioningPoint,
} from "./market-signals.ts";

const HOUR_MS = 60 * 60_000;
const BAR_15M_MS = 15 * 60_000;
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
const RUNNER_BACKFILL_HOURS = 336;
// At most 12 sequential requests per cycle. A 721-bar request weighs 5 before client retries.
const EARLY_VOLUME_REQUESTS_PER_CYCLE = 12;
let earlyVolumeCursor = "";
// A 15-minute bar is read one minute after it closes; checks stop if the hourly snapshot is over 2h old.
const QUARTER_SETTLE_MS = 60_000;
const QUARTER_STALE_MS = 2 * HOUR_MS;
// US equities: about five weeks of 1h bars once per symbol, then the latest 26; kept for 90 days.
const EQUITY_BACKFILL_HOURS = 900;
const EQUITY_RETENTION_MS = 90 * 24 * HOUR_MS;
// Keep the official classification current for newly listed contracts.
const SYMBOL_CLASS_REFRESH_MS = 15 * 60_000;
// Scorecard settlement reads stored hourly bars; a coin that left the stored universe gets its 1h klines
// fetched directly, at most this many per cycle. Funding history is read once per closed trade.
const LEDGER_FETCH_SYMBOLS_PER_CYCLE = 20;
const LEDGER_FUNDING_PER_CYCLE = 20;

type AlertsStore = ReturnType<typeof openMarketAlertsStore>;

function safeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export type MarketSignalsCycleResult = {
  outcomes: number;
  alertOutcomes: { seeded: number; updated: number; symbols: number };
  positioning: { hourMs: number; symbols: number; volatile: number } | null;
  runners: { hourMs: number; universe: number; coins: number } | null;
  runnerChecks: { boundaryMs: number; symbols: number; events: number } | null;
  equities: { hourMs: number; symbols: number; breakdowns: number; strong: number } | null;
  ledger: { recorded: number; settled: number; open: number; funding: number; pushed: number };
  context?: { temperature: MarketContextResult["temperature"]; calendar: MarketContextResult["calendar"] } | null;
  errors: string[];
};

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

function exchangeNumber(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positioningVolume(row: readonly unknown[]) {
  const quoteVolume = exchangeNumber(row[7]), takerBuyQuote = exchangeNumber(row[10]);
  return { quoteVolume: quoteVolume !== null && quoteVolume >= 0 ? quoteVolume : null,
    takerBuyQuote: takerBuyQuote !== null && takerBuyQuote >= 0 ? takerBuyQuote : null };
}

async function backfillRunnerVolume(signals: MarketSignalsStore, client: BinanceMarketClient, nowMs: number,
  result: MarketSignalsCycleResult) {
  if (!client.getKlinesSince) return;
  const last = Math.floor(nowMs / HOUR_MS) * HOUR_MS - HOUR_MS;
  const hours = RUNNER_RULES.early.highHours + 1;
  const first = last - (hours - 1) * HOUR_MS;
  const missing = signals.missingRunnerVolume(first, last).filter(isRunnerSymbol);
  const start = missing.findIndex(symbol => symbol > earlyVolumeCursor);
  const ordered = start > 0 ? [...missing.slice(start), ...missing.slice(0, start)] : missing;
  for (const symbol of ordered.slice(0, EARLY_VOLUME_REQUESTS_PER_CYCLE)) {
    earlyVolumeCursor = symbol;
    try {
      const rows = await client.getKlinesSince(symbol, "1h", first, hours);
      signals.backfillRunnerVolume(symbol, rows.flatMap(row => {
        const hourMs = exchangeNumber(row[0]);
        const { quoteVolume, takerBuyQuote } = positioningVolume(row);
        return hourMs !== null && hourMs >= first && hourMs <= last && quoteVolume !== null && takerBuyQuote !== null
          ? [{ hourMs, quoteVolume, takerBuyQuote }] : [];
      }));
    } catch (error) {
      result.errors.push(`runner volume ${symbol}: ${safeError(error)}`);
    }
  }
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
  rules: MarketSignalRules;
  result: MarketSignalsCycleResult;
  coinSymbols: Set<string>;
}) {
  const { signals, client, nowMs, rules, result, coinSymbols } = input;
  const marks = new Map<string, number>();
  if (!client.getKlinesSince || !client.getHourlyOpenInterest || !client.getPremiumIndex || !coinSymbols.size) return marks;
  // The last fully closed hourly bar opened one hour before the current hour.
  const hourMs = Math.floor((nowMs - POSITIONING_SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
  const meta = signals.readMeta();
  if (meta.lastPositioningHourMs !== null && meta.lastPositioningHourMs >= hourMs) return marks;

  const [tickers, premium] = await Promise.all([client.getTickers24h(), client.getPremiumIndex()]);
  const funding = new Map<string, number>();
  for (const row of premium) {
    const rate = exchangeNumber(row.lastFundingRate);
    const symbol = String(row.symbol ?? "");
    const mark = exchangeNumber(row.markPrice);
    if (symbol && mark !== null && mark > 0) marks.set(symbol, mark);
    if (rate === null || !symbol) continue;
    funding.set(symbol, rate);
  }
  const universe = tickers
    .filter((row) => Number(row.quoteVolume) >= rules.positioningMinQuoteVolume)
    .map((row) => String(row.symbol))
    .filter((symbol) => coinSymbols.has(symbol) && isPositioningSymbol(symbol));

  let volatile = 0, stored = 0;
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
        .map((bar) => ({ hourMs: bar.t, close: bar.c, high: bar.h, low: bar.l, oiValue: oiByHour.get(bar.t) ?? null }));
      if (!points.length || points.at(-1)!.hourMs !== hourMs) continue;
      const rate = funding.get(symbol) ?? null;
      const volumeByHour = new Map(klineRows.map(row => [Number(row[0]), positioningVolume(row)]));
      signals.upsertPositioning(points.map((point) => ({
        symbol, ...point, ...volumeByHour.get(point.hourMs), oiQuantity: quantityByCloseTime.get(point.hourMs + HOUR_MS) ?? null,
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
      // 蓄力 (coil) watches were retired with the old board on 2026-12-01; only volatility watches remain.
      const kind = "volatile_watch";
      if (!state.volatile) continue;
      const last = signals.latestSignalAt(kind, symbol);
      if (last !== null && nowMs - last < rules.watchCooldownMs) continue;
      if (signals.recordSignal({
        id: `${kind}:${symbol}:${signalAt}`,
        kind, symbol, signalAt, refPrice: state.close, detail, outcome: null, pushed: false,
      }, nowMs, null, { funding: state.funding, oi24hPct: state.oi24hPct, px4hPct: state.px4hPct,
        px24hPct: state.px24hPct, fundingMax: rules.volatileFundingMax, oiMin: rules.volatileOi24hMinPct })) volatile += 1;
    } catch (error) {
      result.errors.push(`positioning ${symbol}: ${safeError(error)}`);
    }
  }
  signals.prunePositioning(nowMs - rules.positioningRetentionMs);
  signals.markPositioning(hourMs, nowMs);
  result.positioning = { hourMs, symbols: stored, volatile };
  return marks;
}

// Watches and strong names repeat for days; record a coin again only after the repeat window.
function recordLedger(signals: MarketSignalsStore, entries: LedgerEntry[], nowMs: number, result: MarketSignalsCycleResult) {
  const fresh = freshLedgerEntries(entries, (kind, symbol) => signals.ledger.latestSignalAt(kind, symbol));
  result.ledger.recorded += signals.ledger.record(fresh, nowMs);
}

function recordRunnerLedger(input: {
  signals: MarketSignalsStore; snapshot: RunnerSnapshot; previous: RunnerSnapshot | null; nowMs: number;
  result: MarketSignalsCycleResult; marks?: ReadonlyMap<string, number>;
}) {
  const { signals, snapshot, previous, nowMs, result, marks } = input;
  try {
    const entries = runnerLedgerCandidates(snapshot, { seenAt: nowMs, startedAt: signals.ledger.startedAt(), previous, marks });
    recordLedger(signals, entries, nowMs, result);
  } catch (error) {
    result.errors.push(`ledger runners: ${safeError(error)}`);
  }
}

function classifyRunners(signals: MarketSignalsStore, latest: number, nowMs: number, coinSymbols: Set<string>) {
  const eligible = new Set([...coinSymbols].filter(isRunnerSymbol));
  return buildRunnerSnapshot(signals.readPositioningSeries(latest - RUNNER_HISTORY_MS, eligible), nowMs,
    signals.listRunnerEvents(latest - RUNNER_HISTORY_MS));
}

// Classify the multi-day run lifecycle once per new positioning hour. It reads stored closes only.
function runRunners(input: {
  signals: MarketSignalsStore; nowMs: number; result: MarketSignalsCycleResult; coinSymbols: Set<string>; marks?: ReadonlyMap<string, number>;
}) {
  const { signals, nowMs, result, coinSymbols, marks } = input;
  const latest = signals.readMeta().lastPositioningHourMs;
  const previous = signals.readRunnerSnapshot();
  if (latest === null || (previous?.hourMs ?? -Infinity) >= latest) return;
  const snapshot = classifyRunners(signals, latest, nowMs, coinSymbols);
  if (!snapshot || snapshot.hourMs < latest) return;
  signals.writeRunnerSnapshot(snapshot);
  recordRunnerLedger({ signals, snapshot, previous, nowMs, result, marks });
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
  const added = found.length ? signals.insertRunnerEvents(found, new Map(checks.map(check => [check.symbol, check]))) : 0;
  if (added && snapshot) {
    const next = classifyRunners(signals, snapshot.hourMs, nowMs, coinSymbols);
    if (next && next.hourMs === snapshot.hourMs) {
      signals.writeRunnerSnapshot(next);
      recordRunnerLedger({ signals, snapshot: next, previous: snapshot, nowMs, result });
    }
  }
  signals.markRunnerQuarterChecked(boundary);
  result.runnerChecks = { boundaryMs: boundary, symbols, events: added };
}

// US stock and ETF perpetuals on the watchlist (or held): store each closed 1h bar and rebuild the equities
// board once per hour. A symbol with no recent history (new listing or a gap over a day) gets about five weeks
// once. US equities are not recorded in the scorecard ledger since 2026-12-08 (docs/signal-scorecard.md).
async function runEquities(input: { signals: MarketSignalsStore; client: BinanceMarketClient; nowMs: number; env: EnvLike; result: MarketSignalsCycleResult }) {
  const { signals, client, nowMs, env, result } = input;
  if (!client.getKlinesSince) return;
  const hourMs = Math.floor((nowMs - POSITIONING_SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
  if ((signals.readEquitySnapshot()?.hourMs ?? -Infinity) >= hourMs) return;
  const symbols = usWatchSymbols(signals.readBoardSymbols("equities"), readHeldEquitySymbols(signals.readStockSymbols(), env as NodeJS.ProcessEnv));
  let stored = 0;
  for (const symbol of symbols) {
    try {
      const latest = signals.latestEquityBar(symbol);
      const bars = latest === null || latest < hourMs - 24 * HOUR_MS ? EQUITY_BACKFILL_HOURS : 26;
      const rows = await client.getKlinesSince(symbol, "1h", hourMs - (bars - 1) * HOUR_MS, bars);
      const closed = rows.flatMap(row => {
        const hour = exchangeNumber(row[0]), close = exchangeNumber(row[4]), quoteVolume = exchangeNumber(row[7]);
        return hour !== null && close !== null && close > 0 && quoteVolume !== null && hour <= hourMs ? [{ symbol, hourMs: hour, close, quoteVolume }] : [];
      });
      if (!closed.length) continue;
      signals.upsertEquityBars(closed);
      stored += 1;
    } catch (error) {
      result.errors.push(`equity ${symbol}: ${safeError(error)}`);
    }
  }
  const series = signals.readEquitySeries(nowMs - EQUITY_RULES.historyMs - 2 * 24 * HOUR_MS, new Set(symbols));
  const built = buildEquitySnapshot(series, nowMs);
  // The snapshot records the hour it was built for, so a symbol missing that bar cannot cause a retry loop.
  signals.writeEquitySnapshot(built ? { ...built, hourMs } : { hourMs, computedAt: new Date(nowMs).toISOString(), lastSession: null, symbols: [] });
  signals.pruneEquityBars(nowMs - EQUITY_RETENTION_MS);
  result.equities = {
    hourMs, symbols: stored,
    breakdowns: built?.symbols.filter(s => s.breakdown).length ?? 0,
    strong: built?.symbols.filter(s => s.strong).length ?? 0,
  };
}

function exchangeKlinesToLedgerBars(rows: unknown[], nowMs: number): LedgerHourBar[] {
  return normalizeKlines(rows).filter(bar => bar.t + HOUR_MS <= nowMs).map(bar => ({ hourMs: bar.t, close: bar.c, high: bar.h, low: bar.l }));
}

async function fillFunding(row: LedgerEntry, client: BinanceMarketClient, result: MarketSignalsCycleResult): Promise<LedgerEntry> {
  const trade = row.outcome?.trade;
  if (!trade || !row.outcome || !client.getFundingRateHistory || !needsFunding(row)) return row;
  const attempts = (row.outcome.fundingAttempts ?? 0) + 1;
  try {
    const rates = (await client.getFundingRateHistory(row.symbol, row.entryAt, trade.exitAt)).flatMap(item => {
      const fundingTime = exchangeNumber(item.fundingTime), fundingRate = exchangeNumber(item.fundingRate);
      return fundingTime !== null && fundingRate !== null ? [{ fundingTime, fundingRate }] : [];
    });
    result.ledger.funding += 1;
    return { ...row, outcome: { ...row.outcome, trade: withFunding(trade, fundingCostPct(row.direction, rates, row.entryAt, trade.exitAt)), fundingAttempts: attempts } };
  } catch (error) {
    result.errors.push(`ledger funding ${row.symbol}: ${safeError(error)}`);
    return { ...row, outcome: { ...row.outcome, fundingAttempts: attempts } };
  }
}

// Settle open scorecard entries from stored hourly bars, then read funding for trades that closed.
async function runLedger(input: { signals: MarketSignalsStore; client: BinanceMarketClient; nowMs: number; result: MarketSignalsCycleResult }) {
  const { signals, client, nowMs, result } = input;
  const ledger = signals.ledger;
  let fetches = 0, funding = 0;
  const finish = async (row: LedgerEntry, settled: { outcome: LedgerEntry["outcome"]; done: boolean }) => {
    let next: LedgerEntry = { ...row, outcome: settled.outcome, status: settled.done ? "settled" : "open" };
    if (needsFunding(next) && client.getFundingRateHistory && funding < LEDGER_FUNDING_PER_CYCLE) {
      funding += 1;
      next = await fillFunding(next, client, result);
    }
    // Hold a closed trade open until funding is known or the attempts run out, so net returns are complete.
    if (next.status === "settled" && needsFunding(next) && nowMs - next.entryAt < LEDGER_RULES.giveUpMs) next = { ...next, status: "open" };
    ledger.save(next, nowMs);
    if (next.status === "settled") result.ledger.settled += 1;
  };

  for (const row of ledger.listOpen("crypto")) {
    try {
      let bars = signals.readLedgerBars(row.symbol, row.entryAt - HOUR_MS);
      const lastClose = bars.length ? bars.at(-1)!.hourMs + HOUR_MS : row.entryAt;
      // A coin below the stored universe's volume floor has no new rows: read its klines directly.
      if (nowMs - lastClose > 2 * HOUR_MS && client.getKlinesSince && fetches < LEDGER_FETCH_SYMBOLS_PER_CYCLE) {
        fetches += 1;
        const limit = Math.min(500, Math.ceil((nowMs - lastClose) / HOUR_MS) + 2);
        try {
          bars = [...bars, ...exchangeKlinesToLedgerBars(await client.getKlinesSince(row.symbol, "1h", lastClose - HOUR_MS, limit), nowMs)];
        } catch (error) {
          result.errors.push(`ledger klines ${row.symbol}: ${safeError(error)}`);
        }
      }
      await finish(row, settleCryptoEntry(row, bars, nowMs));
    } catch (error) {
      result.errors.push(`ledger ${row.id}: ${safeError(error)}`);
    }
  }
  // US equity rows stay as they are: no longer settled or shown (2026-12-08).
  result.ledger.open = ledger.listOpen("crypto").length;
}

function runRunnerEarly(input: {
  signals: MarketSignalsStore; nowMs: number; result: MarketSignalsCycleResult; coinSymbols: Set<string>;
  env: EnvLike; marks?: ReadonlyMap<string, number>;
}) {
  const { signals, nowMs, result, coinSymbols, env, marks } = input;
  const meta = signals.readMeta();
  const latest = meta.lastPositioningHourMs;
  const rule = RUNNER_RULES.early;
  let rows = signals.ledger.listEarly();
  if (latest !== null && latest > (meta.runnerEarlyHourMs ?? -Infinity) &&
      latest + HOUR_MS >= signals.ledger.startedAt() && signals.readRunnerSnapshot()?.hourMs === latest) {
    const eligible = new Set([...coinSymbols].filter(isRunnerSymbol));
    const series = signals.readRunnerEarlySeries(latest - rule.highHours * HOUR_MS, latest, eligible);
    const recorded = signals.recordRunnerEarlyHour(latest, nowMs, previous => {
      const states = new Map<string, RunnerEarlyState>();
      const candidates: LedgerEntry[] = [];
      for (const [symbol, bars] of series) {
        const prior = previous.get(symbol);
        // Bootstrap only once the available contiguous E0 volume history has been backfilled.
        if (!prior) {
          let incomplete = false;
          for (let i = bars.length - 1; i >= 0 && bars[i].hourMs === latest - (bars.length - 1 - i) * HOUR_MS; i--) {
            if (bars[i].quoteVolume === null) {
              incomplete = true;
              break;
            }
          }
          if (incomplete) continue;
        }
        const { signal, state } = classifyRunnerEarly(symbol, bars, bars.length - 1, prior);
        if (state) states.set(symbol, state);
        if (signal) candidates.push(runnerEarlyLedgerEntry(signal, nowMs, marks?.get(symbol)));
      }
      return { states, candidates };
    });
    result.ledger.recorded += recorded;
    if (recorded) rows = signals.ledger.listEarly();
  }
  const status = runnerEarlyPushStatus(env, meta.runnerEarlyBrakedAt);
  if (status === "braked") return;
  const stats = runnerEarlyStats(rows);
  if (shouldBrakeRunnerEarly(stats)) {
    const notice = status === "on" ? runnerEarlyBrakePush(stats, nowMs) : null;
    if (signals.brakeRunnerEarly(nowMs, notice)) result.ledger.pushed++;
    return;
  }
  if (status !== "on") return;
  for (const row of rows) {
    if (row.signalAt <= nowMs - rule.pushFreshMs) break;
    const event = runnerEarlyPush(row, nowMs);
    if (event && signals.queueRunnerEarlyPush(event)) result.ledger.pushed++;
  }
}

export async function runMarketSignalsCycle(input: {
  env?: EnvLike;
  nowMs?: number;
  alerts?: AlertsStore;
  signals?: MarketSignalsStore;
  client?: BinanceMarketClient;
  /** Market temperature and calendar refresh; the worker turns it on, unit tests of other steps leave it off. */
  context?: { fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> };
} = {}): Promise<MarketSignalsCycleResult> {
  const env = input.env ?? process.env;
  const cycleStartedAt = Date.now();
  const nowMs = input.nowMs ?? cycleStartedAt;
  const rules = getMarketSignalRules(env);
  const alerts = input.alerts ?? openMarketAlertsStore();
  const signals = input.signals ?? openMarketSignalsStore(marketSignalsDbPath(env));
  const client = input.client ?? createBinanceFuturesClient({}, { rateLimitStore: alerts });
  const result: MarketSignalsCycleResult = {
    outcomes: 0,
    alertOutcomes: { seeded: 0, updated: 0, symbols: 0 },
    positioning: null, runners: null, runnerChecks: null, equities: null,
    ledger: { recorded: 0, settled: 0, open: 0, funding: 0, pushed: 0 }, errors: [],
  };
  try {
    try {
      await refreshSymbolClasses({ signals, client, nowMs });
    } catch (error) {
      result.errors.push(`symbol classes: ${safeError(error)}`);
    }
    const coinSymbols = signals.readCoinSymbols();
    // Pullback entries belonged to the retired minute board; 2026-12-01 Fang dropped their pushes.
    // Outcomes of signals already recorded still settle below.
    await runOutcomes({ signals, client, nowMs, rules, result });
    try {
      await runAlertOutcomes({ alerts, signals, client, nowMs, result });
    } catch (error) {
      result.errors.push(`alert outcomes: ${safeError(error)}`);
    }
    let marks: Map<string, number> | undefined;
    try {
      marks = await runPositioning({ signals, client, nowMs, rules, result, coinSymbols });
    } catch (error) {
      result.errors.push(`positioning: ${safeError(error)}`);
    }
    try {
      runRunners({ signals, nowMs, result, coinSymbols, marks });
    } catch (error) {
      result.errors.push(`runners: ${safeError(error)}`);
    }
    try {
      await runQuarterChecks({ signals, client, nowMs, result, coinSymbols });
    } catch (error) {
      result.errors.push(`runner checks: ${safeError(error)}`);
    }
    try {
      await runEquities({ signals, client, nowMs, env, result });
    } catch (error) {
      result.errors.push(`equities: ${safeError(error)}`);
    }
    // Market temperature (hourly) and the event calendar (each source on its own cadence).
    if (input.context) {
      try {
        const context = await runMarketContext({ signals, client, nowMs, env, coinSymbols, fetchImpl: input.context.fetchImpl });
        result.context = { temperature: context.temperature, calendar: context.calendar };
        result.errors.push(...context.errors.map(error => `context ${error}`));
      } catch (error) {
        result.errors.push(`context: ${safeError(error)}`);
      }
    }
    // Settle once per new hour of stored bars (crypto or equities), not on every five-minute cycle.
    const settle = Boolean(result.positioning || result.equities);
    if (settle) {
      try {
        await runLedger({ signals, client, nowMs, result });
      } catch (error) {
        result.errors.push(`ledger: ${safeError(error)}`);
      }
    }
    try {
      await backfillRunnerVolume(signals, client, input.nowMs ?? Date.now(), result);
    } catch (error) {
      result.errors.push(`runner volume: ${safeError(error)}`);
    }
    try {
      runRunnerEarly({ signals, nowMs: input.nowMs ?? Date.now(), result, coinSymbols, env, marks });
    } catch (error) {
      result.errors.push(`runner early: ${safeError(error)}`);
    }
    const previous = signals.ledger.readScorecard();
    // Also rebuild when a release changed the groups' definitions, so the page never shows stale backtest numbers.
    if (settle || result.ledger.recorded > 0 || previous?.definitions !== SCORECARD_DEFINITIONS) {
      try {
        const next = buildScorecardSnapshot(signals.ledger.list(), nowMs, signals.ledger.startedAt());
        signals.ledger.writeScorecard(next);
        for (const { key, event } of scorecardStatusPushes(previous, next, nowMs, groupKey => signals.ledger.lastStatusPushAt(groupKey))) {
          signals.queueScorecardPush(key, event, nowMs);
          result.ledger.pushed += 1;
        }
      } catch (error) {
        result.errors.push(`scorecard: ${safeError(error)}`);
      }
    }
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
