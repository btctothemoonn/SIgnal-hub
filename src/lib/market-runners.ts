// Multi-day run lifecycle on closed 1h closes. The board has two jobs: follow a coin that keeps rising
// (a "妖币" run) until its structure breaks, and flag the exit once a very large pump starts to unwind.
// Thresholds come from a 2026-05..2026-11 replay over 367 Binance USDT perpetuals; see docs/market-runners.md.

const HOUR_MS = 3_600_000;

export const RUNNER_RULES = {
  // Run: at least +50% above the 7-day lowest close and within 5% of the 72h highest close.
  runGainPct: 50,
  runLookbackHours: 168,
  runNearHighPct: 5,
  runNearHighHours: 72,
  // A run ends when the close falls 25% below its highest close since the run began.
  trailPct: 25,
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
} as const;

// Replay results shown next to the live signals (fees excluded). Update together with docs/market-runners.md.
export const RUNNER_BACKTEST = {
  period: "2026-05 ~ 2026-11",
  coins: 367,
  run: { trades: 515, winRatePct: 33, meanPct: 2.8, profitFactor: 1.23 },
  exitStrong: { trades: 104, winRatePct: 56, meanPct: 5.0, profitFactor: 1.71 },
  // The 100-200% bucket alone: 257 trades at >=100% minus the 104 strong ones.
  exitMedium: { trades: 153, winRatePct: 41 },
} as const;

export type RunnerBar = { hourMs: number; close: number; oiValue: number | null; funding: number | null };

type RunnerBase = {
  symbol: string;
  /** Close time of the latest hourly bar used. */
  asOfMs: number;
  price: number;
  oi24Pct: number | null;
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

export type RunnerSnapshot = {
  /** Open time of the latest hourly bar included. */
  hourMs: number;
  computedAt: string;
  universe: number;
  coins: RunnerCoin[];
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

/** Classify one coin from its hourly bars, or return null when it is in none of the board stages. */
export function classifyRunner(symbol: string, input: readonly RunnerBar[]): RunnerCoin | null {
  const R = RUNNER_RULES;
  const bars = contiguousTail(input);
  const n = bars.length - 1;
  if (bars.length < R.minHours) return null;
  const closes = bars.map(bar => bar.close);
  const closeAt = (i: number) => bars[i].hourMs + HOUR_MS;

  let run: { startIdx: number; baseIdx: number; peakIdx: number } | null = null;
  let exit: { idx: number; peakIdx: number; baseIdx: number } | null = null;
  // Replay every hour that has a full lookback so a run keeps the peak it set days ago.
  for (let i = R.minHours - 1; i <= n; i++) {
    const close = closes[i];
    if (!run) {
      const high = closes[argMax(closes, i - (R.runNearHighHours - 1), i)];
      if (close >= high * (1 - R.runNearHighPct / 100)) {
        const baseIdx = argMin(closes, i - (R.runLookbackHours - 1), i);
        if (close >= closes[baseIdx] * (1 + R.runGainPct / 100)) run = { startIdx: i, baseIdx, peakIdx: i };
      }
    } else {
      if (close > closes[run.peakIdx]) run.peakIdx = i;
      if (close < closes[run.peakIdx] * (1 - R.trailPct / 100)) run = null;
    }

    if (exit && (close > closes[exit.peakIdx] || i - exit.idx > R.exitShowHours)) exit = null;
    if (!exit) {
      const peakIdx = argMax(closes, i - (R.exitPeakHours - 1), i);
      if (peakIdx < i && close <= closes[peakIdx] * (1 - R.exitDrawdownPct / 100)) {
        const baseIdx = argMin(closes, peakIdx - R.runLookbackHours, peakIdx);
        let priorLow = Infinity;
        for (let k = i - R.exitBreakHours; k < i; k++) priorLow = Math.min(priorLow, closes[k]);
        if (closes[peakIdx] >= closes[baseIdx] * (1 + R.exitPumpPct / 100) && close < priorLow) {
          exit = { idx: i, peakIdx, baseIdx };
        }
      }
    }
  }

  const price = closes[n];
  const sparkFrom = Math.max(0, n - (R.sparkHours - 1));
  let funding: number | null = null;
  for (let k = n; k >= Math.max(0, n - 8) && funding === null; k--) funding = bars[k].funding;
  const oiNow = bars[n].oiValue, oiThen = bars[n - 24]?.oiValue ?? null;
  const base: RunnerBase = {
    symbol, asOfMs: closeAt(n), price,
    oi24Pct: oiNow && oiThen ? round(100 * (oiNow / oiThen - 1)) : null,
    funding,
    spark: closes.slice(sparkFrom).map(round),
    sparkStartMs: closeAt(sparkFrom),
  };

  if (exit) {
    const peak = closes[exit.peakIdx], low = closes[exit.baseIdx];
    const pumpPct = 100 * (peak / low - 1);
    return {
      ...base, stage: "exit", strength: pumpPct >= R.exitStrongPumpPct ? "strong" : "medium",
      triggeredAt: closeAt(exit.idx), triggerPrice: closes[exit.idx],
      base: low, baseAt: closeAt(exit.baseIdx), peak, peakAt: closeAt(exit.peakIdx),
      pumpPct: round(pumpPct), drawdownPct: round(100 * (1 - price / peak)),
    };
  }
  if (run) {
    const peak = closes[run.peakIdx], low = closes[run.baseIdx];
    const drawdownPct = 100 * (1 - price / peak);
    return {
      ...base, stage: drawdownPct >= R.toppingDrawdownPct ? "topping" : "running",
      startedAt: closeAt(run.startIdx), base: low, baseAt: closeAt(run.baseIdx), peak, peakAt: closeAt(run.peakIdx),
      trail: round(peak * (1 - R.trailPct / 100)),
      gainPct: round(100 * (price / low - 1)), peakGainPct: round(100 * (peak / low - 1)), drawdownPct: round(drawdownPct),
    };
  }
  const lowIdx = argMin(closes, n - 71, n);
  const high = closes[argMax(closes, n - 71, n)];
  if (price > closes[n - 24] && closes[n - 24] > closes[n - 48] && closes[n - 48] > closes[n - 72] &&
      price >= closes[lowIdx] * (1 + R.watchGainPct / 100) && price >= high * (1 - R.watchNearHighPct / 100)) {
    return { ...base, stage: "watch", low: closes[lowIdx], lowAt: closeAt(lowIdx), gain3dPct: round(100 * (price / closes[lowIdx] - 1)) };
  }
  return null;
}

const STAGE_ORDER = { exit: 0, running: 1, topping: 1, watch: 2 } as const;

/** Classify every coin whose series reaches the latest hour present in the input. */
export function buildRunnerSnapshot(series: ReadonlyMap<string, readonly RunnerBar[]>, nowMs: number): RunnerSnapshot | null {
  let hourMs = -Infinity;
  for (const bars of series.values()) for (const bar of bars) if (bar.hourMs > hourMs) hourMs = bar.hourMs;
  if (!Number.isFinite(hourMs)) return null;
  const coins: RunnerCoin[] = [];
  let universe = 0;
  for (const [symbol, bars] of series) {
    if (!bars.some(bar => bar.hourMs === hourMs)) continue;
    universe++;
    const coin = classifyRunner(symbol, bars.filter(bar => bar.hourMs <= hourMs));
    if (coin) coins.push(coin);
  }
  coins.sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || runnerRank(b) - runnerRank(a) || a.symbol.localeCompare(b.symbol));
  return { hourMs, computedAt: new Date(nowMs).toISOString(), universe, coins };
}

function runnerRank(coin: RunnerCoin) {
  if (coin.stage === "exit") return coin.triggeredAt;
  if (coin.stage === "watch") return coin.gain3dPct;
  return coin.gainPct;
}
