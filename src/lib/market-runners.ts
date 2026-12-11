// Multi-day run lifecycle on closed 1h closes. The board has two jobs: follow a coin that keeps rising
// (a "妖币" run) until its structure breaks, and flag the exit once a very large pump starts to unwind.
// Thresholds come from a 2026-05..2026-11 replay over 517 Binance USDT perpetuals; see docs/market-runners.md.

import { isStableOrFiatBase } from "./market-alerts-core.ts";

const HOUR_MS = 3_600_000;

/** Hourly history the board reads for each classification (the worker prunes 15-minute events to the same window). */
export const RUNNER_HISTORY_MS = 30 * 24 * HOUR_MS;

/** Gold tokens move like a commodity, not a run. */
export const RUNNER_EXCLUDED: ReadonlySet<string> = new Set(["PAXGUSDT", "XAUTUSDT"]);

/** USDT perpetuals other than BTC, ETH, stablecoins and fiat: the coins whose hourly positioning is stored. */
export function isPositioningSymbol(symbol: string) {
  if (!symbol.endsWith("USDT")) return false;
  const base = symbol.slice(0, -4);
  return !isStableOrFiatBase(base) && base !== "BTC" && base !== "ETH";
}

/** Coins the board classifies: the positioning universe without the excluded gold tokens. */
export function isRunnerSymbol(symbol: string) {
  return isPositioningSymbol(symbol) && !RUNNER_EXCLUDED.has(symbol);
}

export const RUNNER_RULES = {
  // Run: at least +50% above the 7-day lowest close and within 5% of the 72h highest close.
  runGainPct: 50,
  runLookbackHours: 168,
  runNearHighPct: 5,
  runNearHighHours: 72,
  // A run ends when the close falls 25% below its highest close since the run began.
  trailPct: 25,
  // A run that has reached +150% over its base is tagged 强主升. Display only: a preregistered
  // hypothesis (docs/market-runners.md, H5) awaiting live scorecard data, not a stage.
  strongRunGainPct: 150,
  // A live run 15% below its peak is shown as topping.
  toppingDrawdownPct: 15,
  // Exit: the 72h peak sits at least +100% above its prior 7-day low, the close is 30% off that peak,
  // and it closes below the previous 12 hourly closes. A +200% pump marks the exit as strong.
  exitPumpPct: 100,
  exitStrongPumpPct: 200,
  exitDrawdownPct: 30,
  exitBreakHours: 12,
  exitPeakHours: 72,
  exitShowHours: 72,
  // Watch: three rising daily closes, +25% above the 72h low, within 8% of the 72h high.
  watchGainPct: 25,
  watchNearHighPct: 8,
  // History needed before a coin can be classified (10 days of contiguous hours).
  minHours: 240,
  sparkHours: 240,
  // Trail breaks and exit breakdowns are confirmed on 15-minute closes between the hourly recomputes.
  quarterMs: 15 * 60_000,
  // Open interest this far below its peak since the move began is highlighted on the card. In the replay,
  // 100-200% exits with OI already 20% off its peak broke even; the rest lost (research/runner-derivatives).
  oiOffPeakWarnPct: 20,
  early: {
    minHours: 336, breakoutHours: 24, minCloseRatio: 1.03, volumeHours: 168,
    minVolumeMultiple: 3, maxLowRatio: 1.25, minQuoteVolume24h: 5_000_000,
    highHours: 720, minF7: -0.08642113203761953, minF5: 0.5549657989921465,
    showHours: 72, pushFreshMs: 15 * 60_000, brakeMinTrades: 15, brakeProfitFactor: 0.8,
    feePct: 0.2, stopPct: 15, maxHoldHours: 336,
  },
} as const;

// Replay results shown next to the live signals (fees excluded). Update together with docs/market-runners.md.
// All 517 USDT perpetuals trading in 2026-12 (the first replay used a partial download of 367 older listings).
export const RUNNER_BACKTEST = {
  period: "2026-05 ~ 2026-11",
  coins: 517,
  run: { trades: 1170, winRatePct: 25, meanPct: 0.3, profitFactor: 1.03 },
  exitStrong: { trades: 234, winRatePct: 49, meanPct: 2.0, profitFactor: 1.22 },
  // The 100-200% bucket alone.
  exitMedium: { trades: 327, winRatePct: 43, meanPct: -0.9, profitFactor: 0.9 },
  // Three rising daily closes (the 启动观察 conditions) traded with the same 25% trail; the live scorecard compares 启动观察 with it.
  early: { validation: { trades: 43, profitFactor: 1.73 }, full: { trades: 87, profitFactor: 2.00 } },
  staircase: { trades: 1646, winRatePct: 30, meanPct: 0.4, profitFactor: 1.05 },
} as const;

/** `oiQty` is open interest in contracts (unaffected by price); `oiValue` is the same in USD. */
export type RunnerBar = { hourMs: number; close: number; oiValue: number | null; oiQty?: number | null; funding: number | null };

export type RunnerEarlyBar = {
  hourMs: number; close: number; high: number | null; low: number | null;
  quoteVolume: number | null; takerBuyQuote: number | null;
};

export type RunnerEarlySignal = {
  symbol: string; signalAt: number; entryPrice: number;
  change1hPct: number; volumeMultiple: number | null; f5: number; f7: number;
};

export type RunnerEarlyState = {
  hourMs: number;
  shadow: { entryAt: number; price: number; peak: number } | null;
};

/** Advance the research E0 chain through the requested close, emitting only for that close. */
export function classifyRunnerEarly(symbol: string, bars: readonly RunnerEarlyBar[], i = bars.length - 1,
  previous?: RunnerEarlyState, warmupFrom = -Infinity): {
  signal: RunnerEarlySignal | null; state: RunnerEarlyState | undefined;
} {
  const rule = RUNNER_RULES.early;
  const current = bars[i];
  if (!isRunnerSymbol(symbol) || !current || current.hourMs <= (previous?.hourMs ?? -Infinity)) {
    return { signal: null, state: previous };
  }

  let shadow = previous?.shadow ?? null;
  const minHour = current.hourMs - rule.highHours * HOUR_MS;
  let first = i;
  while (first > 0 && bars[first - 1].hourMs >= minHour && bars[first - 1].hourMs > (previous?.hourMs ?? -Infinity)) first--;
  let lastHour = previous?.hourMs ?? -Infinity;
  let signal: RunnerEarlySignal | null = null;
  for (let j = first; j <= i; j++) {
    const bar = bars[j];
    if (bar.hourMs !== lastHour + HOUR_MS) shadow = null;
    lastHour = bar.hourMs;
    if (shadow) {
      const peak = Math.max(shadow.peak, bar.close);
      const closed = (bar.low ?? bar.close) <= shadow.price * (1 - rule.stopPct / 100) ||
        bar.close < peak * (1 - RUNNER_RULES.trailPct / 100) ||
        bar.hourMs + HOUR_MS - shadow.entryAt >= rule.maxHoldHours * HOUR_MS;
      shadow = closed ? null : { ...shadow, peak };
      // The research skips the exit bar as a new entry.
      continue;
    }

    const warmup = j - rule.minHours + 1;
    if (warmup < 0 || bars[warmup].hourMs < Math.max(minHour, warmupFrom) ||
        bars[warmup].hourMs !== bar.hourMs - (rule.minHours - 1) * HOUR_MS) continue;
    const setup = runnerEarlySetup(bars, j);
    if (!setup) continue;
    shadow = { entryAt: bar.hourMs + HOUR_MS, price: bar.close, peak: bar.close };
    if (j !== i) continue;

    const buy = bar.takerBuyQuote;
    if (buy === null || !Number.isFinite(buy) || buy < 0 || setup.quote <= 0) continue;
    const f5 = buy / setup.quote;
    if (f5 < rule.minF5) continue;
    let high = -Infinity;
    for (let k = i - 1; k >= 0 && bars[k].hourMs >= minHour; k--) {
      const past = bars[k];
      if (past.hourMs !== bars[k + 1].hourMs - HOUR_MS) break;
      if (past.high === null || !(past.high > 0)) {
        high = Infinity;
        break;
      }
      high = Math.max(high, past.high);
    }
    const f7 = bar.close / high - 1;
    if (f7 >= rule.minF7) signal = { symbol, signalAt: shadow.entryAt, entryPrice: bar.close,
      change1hPct: setup.change1hPct, volumeMultiple: setup.volumeMultiple, f5, f7 };
  }
  return { signal, state: { hourMs: current.hourMs, shadow } };
}

/** E0 conditions 2–6. The caller supplies the 336-hour contiguous warm-up (condition 1). */
function runnerEarlySetup(bars: readonly RunnerEarlyBar[], i: number) {
  const rule = RUNNER_RULES.early;
  const current = bars[i];
  const ratio = current.close / bars[i - 1].close;
  if (!(ratio >= rule.minCloseRatio)) return null;
  let low = Infinity, quote24h = 0;
  const baseline: number[] = [];
  for (let offset = 0; offset <= rule.volumeHours; offset++) {
    const bar = bars[i - offset];
    if (bar.hourMs !== current.hourMs - offset * HOUR_MS) return null;
    if (offset > 0 && offset <= rule.breakoutHours &&
        (bar.high === null || !(bar.high > 0) || current.close <= bar.high)) return null;
    if (offset < rule.volumeHours) {
      if (bar.low === null || !(bar.low > 0)) return null;
      low = Math.min(low, bar.low);
    }
    if (bar.quoteVolume === null || !Number.isFinite(bar.quoteVolume) || bar.quoteVolume < 0) return null;
    if (offset < rule.breakoutHours) quote24h += bar.quoteVolume;
    if (offset > 0) baseline.push(bar.quoteVolume);
  }
  if (current.close >= low * rule.maxLowRatio || quote24h < rule.minQuoteVolume24h) return null;
  baseline.sort((a, b) => a - b);
  const mid = baseline.length / 2;
  const median = (baseline[mid - 1] + baseline[mid]) / 2;
  const quote = current.quoteVolume!;
  if (quote < median * rule.minVolumeMultiple) return null;
  return { quote, change1hPct: 100 * (ratio - 1), volumeMultiple: median > 0 ? quote / median : null };
}

type RunnerBase = {
  symbol: string;
  /** Close time of the latest hourly bar used. */
  asOfMs: number;
  price: number;
  oi24Pct: number | null;
  /** How far open interest sits below its peak since the move began: now for a run, at the trigger for an exit. */
  oiOffPeakPct: number | null;
  funding: number | null;
  spark: number[];
  /** Close time of spark[0]; points are one hour apart. */
  sparkStartMs: number;
};

export type RunnerRunning = RunnerBase & {
  stage: "running" | "topping";
  startedAt: number;
  base: number; baseAt: number;
  peak: number; peakAt: number;
  trail: number;
  gainPct: number; peakGainPct: number; drawdownPct: number;
};

export type RunnerExit = RunnerBase & {
  stage: "exit";
  strength: "strong" | "medium";
  triggeredAt: number; triggerPrice: number;
  base: number; baseAt: number;
  peak: number; peakAt: number;
  pumpPct: number; drawdownPct: number;
};

export type RunnerWatch = RunnerBase & {
  stage: "watch";
  low: number; lowAt: number;
  gain3dPct: number;
};

export type RunnerCoin = RunnerRunning | RunnerExit | RunnerWatch;

/** A 15-minute close confirmation recorded between hourly closes. `at` is the 15-minute close time. */
export type RunnerEvent =
  | { symbol: string; kind: "trail"; at: number; price: number }
  | { symbol: string; kind: "exit"; at: number; price: number; peak: number; peakAt: number; base: number; baseAt: number };

/** Thresholds the next 15-minute closes are compared against, fixed at the latest hourly close. */
export type RunnerCheck = {
  symbol: string;
  trail: number | null;
  exit?: { peak: number; peakAt: number; base: number; baseAt: number; priorLow: number };
};

export type RunnerSnapshot = {
  /** Open time of the latest hourly bar included. */
  hourMs: number;
  computedAt: string;
  universe: number;
  coins: RunnerCoin[];
  checks: RunnerCheck[];
};

function argMin(closes: number[], from: number, to: number) {
  let j = Math.max(0, from);
  for (let k = j + 1; k <= to; k++) if (closes[k] < closes[j]) j = k;
  return j;
}

function argMax(closes: number[], from: number, to: number) {
  let j = Math.max(0, from);
  for (let k = j + 1; k <= to; k++) if (closes[k] > closes[j]) j = k;
  return j;
}

const round = (value: number) => Number(value.toPrecision(6));

/** The trailing run of consecutive hours, oldest first. */
function contiguousTail(bars: readonly RunnerBar[]) {
  const sorted = [...bars].filter(bar => Number.isFinite(bar.close) && bar.close > 0).sort((a, b) => a.hourMs - b.hourMs);
  let start = sorted.length - 1;
  while (start > 0 && sorted[start - 1].hourMs === sorted[start].hourMs - HOUR_MS) start--;
  return sorted.slice(Math.max(0, start));
}

type ExitState = { idx: number; triggeredAt: number; triggerPrice: number; peak: number; peakAt: number; base: number; baseAt: number };

/**
 * Classify one coin from its hourly bars, or return null when it is in none of the board stages.
 * `events` are the 15-minute confirmations recorded between hourly closes (see `quarterTriggers`);
 * a trail break ends the run and an exit trigger opens the exit as of the 15-minute close.
 */
export function classifyRunner(symbol: string, input: readonly RunnerBar[], events: readonly RunnerEvent[] = []): RunnerCoin | null {
  return evaluateRunner(symbol, input, events).coin;
}

function evaluateRunner(symbol: string, input: readonly RunnerBar[], events: readonly RunnerEvent[]): { coin: RunnerCoin | null; check: RunnerCheck | null } {
  const R = RUNNER_RULES;
  const bars = contiguousTail(input);
  const n = bars.length - 1;
  if (bars.length < R.minHours) return { coin: null, check: null };
  const closes = bars.map(bar => bar.close);
  const closeAt = (i: number) => bars[i].hourMs + HOUR_MS;
  const quarter = [...events].filter(event => event.symbol === symbol).sort((a, b) => a.at - b.at);

  let run: { startIdx: number; baseIdx: number; peakIdx: number } | null = null;
  let exit: ExitState | null = null;
  let runEndedAt = -Infinity;
  // 15-minute confirmations inside (from, to] apply before the hourly close at `to`.
  let nextEvent = 0;
  const applyEvents = (from: number, to: number, hour: number) => {
    while (nextEvent < quarter.length && quarter[nextEvent].at <= to) {
      const event = quarter[nextEvent++];
      if (event.at <= from) continue;
      if (event.kind === "trail" && run && event.at > closeAt(run.startIdx)) {
        run = null;
        runEndedAt = event.at;
      }
      if (event.kind === "exit" && !exit) {
        exit = { idx: hour, triggeredAt: event.at, triggerPrice: event.price, peak: event.peak, peakAt: event.peakAt, base: event.base, baseAt: event.baseAt };
      }
    }
  };
  // Replay every hour that has a full lookback so a run keeps the peak it set days ago.
  for (let i = R.minHours - 1; i <= n; i++) {
    const close = closes[i];
    applyEvents(closeAt(i - 1), closeAt(i), i);
    if (!run) {
      const high = closes[argMax(closes, i - (R.runNearHighHours - 1), i)];
      if (close >= high * (1 - R.runNearHighPct / 100)) {
        const baseIdx = argMin(closes, i - (R.runLookbackHours - 1), i);
        if (close >= closes[baseIdx] * (1 + R.runGainPct / 100)) run = { startIdx: i, baseIdx, peakIdx: i };
      }
    } else {
      if (close > closes[run.peakIdx]) run.peakIdx = i;
      if (close < closes[run.peakIdx] * (1 - R.trailPct / 100)) {
        run = null;
        runEndedAt = closeAt(i);
      }
    }

    const open = exit as ExitState | null;
    if (open && (close > open.peak || i - open.idx > R.exitShowHours)) exit = null;
    if (!exit) {
      const peakIdx = argMax(closes, i - (R.exitPeakHours - 1), i);
      if (peakIdx < i && close <= closes[peakIdx] * (1 - R.exitDrawdownPct / 100)) {
        const baseIdx = argMin(closes, peakIdx - R.runLookbackHours, peakIdx);
        let priorLow = Infinity;
        for (let k = i - R.exitBreakHours; k < i; k++) priorLow = Math.min(priorLow, closes[k]);
        if (closes[peakIdx] >= closes[baseIdx] * (1 + R.exitPumpPct / 100) && close < priorLow) {
          exit = { idx: i, triggeredAt: closeAt(i), triggerPrice: close, peak: closes[peakIdx], peakAt: closeAt(peakIdx),
            base: closes[baseIdx], baseAt: closeAt(baseIdx) };
        }
      }
    }
  }
  // Confirmations after the latest hourly close.
  applyEvents(closeAt(n), Infinity, n);

  const price = closes[n];
  const sparkFrom = Math.max(0, n - (R.sparkHours - 1));
  let funding: number | null = null;
  for (let k = n; k >= Math.max(0, n - 8) && funding === null; k--) funding = bars[k].funding;
  // Contracts when both ends have them, so a price move alone does not read as new positions.
  const oiAt = (i: number, qty: boolean) => (i < 0 ? null : (qty ? bars[i].oiQty : bars[i].oiValue) ?? null);
  const hasQty = (i: number) => oiAt(i, true) !== null;
  const oiChange = (from: number, to: number) => {
    const qty = hasQty(to) && hasQty(from);
    const a = oiAt(from, qty), b = oiAt(to, qty);
    return a && b ? round(100 * (b / a - 1)) : null;
  };
  const oiOffPeak = (fromMs: number, to: number) => {
    const qty = hasQty(to), now = oiAt(to, qty);
    if (!now) return null;
    let peak = now;
    for (let k = to; k >= 0 && closeAt(k) >= fromMs; k--) peak = Math.max(peak, oiAt(k, qty) ?? 0);
    return round(100 * (1 - now / peak));
  };
  const base: RunnerBase = {
    symbol, asOfMs: closeAt(n), price,
    oi24Pct: oiChange(n - 24, n),
    oiOffPeakPct: null,
    funding,
    spark: closes.slice(sparkFrom).map(round),
    sparkStartMs: closeAt(sparkFrom),
  };

  // What the next 15-minute closes are compared against: the run's trail line, and for a coin
  // that pumped at least +100% within 72h, the exit thresholds from the completed hours.
  let check: RunnerCheck | null = null;
  const activeRun = run as { startIdx: number; baseIdx: number; peakIdx: number } | null;
  const trail = activeRun ? round(closes[activeRun.peakIdx] * (1 - R.trailPct / 100)) : null;
  if (!exit) {
    const peakIdx = argMax(closes, n - (R.exitPeakHours - 1), n);
    const baseIdx = argMin(closes, peakIdx - R.runLookbackHours, peakIdx);
    const watchExit = closes[peakIdx] >= closes[baseIdx] * (1 + R.exitPumpPct / 100);
    if (trail !== null || watchExit) {
      check = { symbol, trail };
      if (watchExit) {
        check.exit = { peak: closes[peakIdx], peakAt: closeAt(peakIdx), base: closes[baseIdx], baseAt: closeAt(baseIdx),
          priorLow: closes[argMin(closes, n - (R.exitBreakHours - 1), n)] };
      }
    }
  }

  const done = exit as ExitState | null;
  if (done) {
    const pumpPct = 100 * (done.peak / done.base - 1);
    return { check, coin: {
      ...base, oiOffPeakPct: oiOffPeak(done.baseAt, Math.min(done.idx, n)), stage: "exit", strength: pumpPct >= R.exitStrongPumpPct ? "strong" : "medium",
      triggeredAt: done.triggeredAt, triggerPrice: done.triggerPrice,
      base: done.base, baseAt: done.baseAt, peak: done.peak, peakAt: done.peakAt,
      pumpPct: round(pumpPct), drawdownPct: round(100 * (1 - price / done.peak)),
    } };
  }
  if (activeRun) {
    const peak = closes[activeRun.peakIdx], low = closes[activeRun.baseIdx];
    const drawdownPct = 100 * (1 - price / peak);
    return { check, coin: {
      ...base, oiOffPeakPct: oiOffPeak(closeAt(activeRun.baseIdx), n), stage: drawdownPct >= R.toppingDrawdownPct ? "topping" : "running",
      startedAt: closeAt(activeRun.startIdx), base: low, baseAt: closeAt(activeRun.baseIdx), peak, peakAt: closeAt(activeRun.peakIdx),
      trail: round(peak * (1 - R.trailPct / 100)),
      gainPct: round(100 * (price / low - 1)), peakGainPct: round(100 * (peak / low - 1)), drawdownPct: round(drawdownPct),
    } };
  }
  // A run that ended within 72h is not a fresh start.
  if (closeAt(n) - runEndedAt <= R.runNearHighHours * HOUR_MS) return { check, coin: null };
  const lowIdx = argMin(closes, n - 71, n);
  const high = closes[argMax(closes, n - 71, n)];
  if (price > closes[n - 24] && closes[n - 24] > closes[n - 48] && closes[n - 48] > closes[n - 72] &&
      price >= closes[lowIdx] * (1 + R.watchGainPct / 100) && price >= high * (1 - R.watchNearHighPct / 100)) {
    return { check, coin: { ...base, stage: "watch", low: closes[lowIdx], lowAt: closeAt(lowIdx), gain3dPct: round(100 * (price / closes[lowIdx] - 1)) } };
  }
  return { check, coin: null };
}

/** The 15-minute confirmations a closed 15-minute bar produces against the latest hourly check. */
export function quarterTriggers(check: RunnerCheck, close: number, at: number): RunnerEvent[] {
  const R = RUNNER_RULES;
  const out: RunnerEvent[] = [];
  if (check.trail !== null && close < check.trail) out.push({ symbol: check.symbol, kind: "trail", at, price: close });
  const exit = check.exit;
  if (exit && close <= exit.peak * (1 - R.exitDrawdownPct / 100) && close < exit.priorLow) {
    out.push({ symbol: check.symbol, kind: "exit", at, price: close, peak: exit.peak, peakAt: exit.peakAt, base: exit.base, baseAt: exit.baseAt });
  }
  return out;
}

const STAGE_ORDER = { exit: 0, running: 1, topping: 1, watch: 2 } as const;

/** Classify every coin whose series reaches the latest hour present in the input. */
export function buildRunnerSnapshot(series: ReadonlyMap<string, readonly RunnerBar[]>, nowMs: number,
  events: readonly RunnerEvent[] = []): RunnerSnapshot | null {
  let hourMs = -Infinity;
  for (const bars of series.values()) for (const bar of bars) if (bar.hourMs > hourMs) hourMs = bar.hourMs;
  if (!Number.isFinite(hourMs)) return null;
  const bySymbol = new Map<string, RunnerEvent[]>();
  for (const event of events) {
    const list = bySymbol.get(event.symbol);
    if (list) list.push(event);
    else bySymbol.set(event.symbol, [event]);
  }
  const coins: RunnerCoin[] = [];
  const checks: RunnerCheck[] = [];
  let universe = 0;
  for (const [symbol, bars] of series) {
    if (!bars.some(bar => bar.hourMs === hourMs)) continue;
    universe++;
    const { coin, check } = evaluateRunner(symbol, bars.filter(bar => bar.hourMs <= hourMs), bySymbol.get(symbol) ?? []);
    if (coin) coins.push(coin);
    if (check) checks.push(check);
  }
  coins.sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || runnerRank(b) - runnerRank(a) || a.symbol.localeCompare(b.symbol));
  checks.sort((a, b) => a.symbol.localeCompare(b.symbol));
  return { hourMs, computedAt: new Date(nowMs).toISOString(), universe, coins, checks };
}

function runnerRank(coin: RunnerCoin) {
  if (coin.stage === "exit") return coin.triggeredAt;
  if (coin.stage === "watch") return coin.gain3dPct;
  return coin.gainPct;
}
