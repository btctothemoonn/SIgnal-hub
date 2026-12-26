// Holding risk (trader-loop item 3, docs/holding-risk.md). Read-only: these numbers describe the open
// Binance futures positions and never place, change or close an order.
//
// Per position: a trailing exit line from the best price since the position opened, whether liquidation
// comes before it, and what hitting the first of the two would cost. Across positions: effective leverage,
// beta-weighted exposure to BTC (QQQ for US-stock contracts), concentration, correlated groups and the loss
// if every position hit its stop. Push observations for the holding monitor are built here too.

import type { EquitySymbolState } from "./market-equities";
import type { RunnerCoin } from "./market-runners";

export const HOLDING_RISK_RULES = {
  /** Default trailing exit: 25% off the best price since the position opened (the runner board's rule). */
  trailPct: 25,
  minTrailPct: 1,
  maxTrailPct: 90,
  /** Push once when the price is within this many percent of the trail line. */
  approachPct: 5,
  /** Hourly returns used for beta and correlation: 30 days. */
  windowHours: 720,
  /** Fewer overlapping hourly returns than this (10 days) and beta/correlation are not shown. */
  minReturns: 240,
  /** Positions whose 30-day hourly returns correlate at least this much are grouped together. */
  clusterCorrelation: 0.7,
  /** Benchmark move for the scenario line. */
  scenarioPct: -10,
  /** A US-stock contract gapping down this much at the open is pushed to its holder (EQUITY_RULES.gapPct is 4). */
  equityGapDownPct: 4,
} as const;

export const BTC_BENCHMARK = "BTCUSDT";
export const EQUITY_BENCHMARK = "QQQUSDT";

type Side = "LONG" | "SHORT";

export type RiskPositionInput = {
  symbol: string;
  side: Side;
  amount: number;
  markPrice: number;
  liquidationPrice: number;
  notional: number;
  /** Best price since the position opened (highest for a long, lowest for a short), or null while unknown. */
  favorablePrice: number | null;
  /** False when the price history could not be read, so `favorablePrice` may be worse than the real peak. */
  peakTrusted?: boolean;
};

export type PositionRisk = {
  symbol: string;
  side: Side;
  trailPct: number;
  trailPrice: number | null;
  /** How far the price can move against the position before the trail line, in % of the mark. Negative once through it. */
  trailRoomPct: number | null;
  breached: boolean;
  liquidationPrice: number | null;
  liquidationRoomPct: number | null;
  /** Liquidation sits between the mark and the trail line, so the position is liquidated before the trail exit. */
  liquidationFirst: boolean;
  stopKind: "trail" | "liquidation" | null;
  stopPrice: number | null;
  /** Loss from the mark to the stop, in USDT (0 once the trail line is already crossed). */
  lossToStopUsdt: number | null;
  lossToStopPctEquity: number | null;
};

const round = (value: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};
const finitePositive = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

export function clampTrailPct(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(HOLDING_RISK_RULES.maxTrailPct, Math.max(HOLDING_RISK_RULES.minTrailPct, round(n, 1)));
}

export function trailLine(side: Side, favorablePrice: number, trailPct: number) {
  return side === "LONG" ? favorablePrice * (1 - trailPct / 100) : favorablePrice * (1 + trailPct / 100);
}

/** Room before `price`, in % of the mark: positive while the price can still move against the position. */
function roomPct(side: Side, mark: number, price: number) {
  return side === "LONG" ? (100 * (mark - price)) / mark : (100 * (price - mark)) / mark;
}

export function positionRisk(position: RiskPositionInput, trailPct: number, equity: number | null): PositionRisk {
  const mark = position.markPrice;
  const trail = finitePositive(position.favorablePrice) ? trailLine(position.side, position.favorablePrice, trailPct) : null;
  const liquidation = finitePositive(position.liquidationPrice) ? position.liquidationPrice : null;
  const trailRoom = trail === null ? null : roomPct(position.side, mark, trail);
  const liquidationRoom = liquidation === null ? null : roomPct(position.side, mark, liquidation);
  const liquidationFirst = trailRoom !== null && liquidationRoom !== null && liquidationRoom < trailRoom;
  const stopKind = trail === null ? null : liquidationFirst ? "liquidation" : "trail";
  const stopRoom = stopKind === "liquidation" ? liquidationRoom : trailRoom;
  const loss = stopRoom === null ? null : Math.abs(position.amount) * mark * Math.max(0, stopRoom) / 100;
  return {
    symbol: position.symbol, side: position.side, trailPct,
    trailPrice: trail, trailRoomPct: trailRoom === null ? null : round(trailRoom),
    breached: trailRoom !== null && trailRoom <= 0,
    liquidationPrice: liquidation, liquidationRoomPct: liquidationRoom === null ? null : round(liquidationRoom),
    liquidationFirst, stopKind, stopPrice: stopKind === "liquidation" ? liquidation : trail,
    lossToStopUsdt: loss === null ? null : round(loss),
    lossToStopPctEquity: loss !== null && finitePositive(equity) ? round((100 * loss) / equity) : null,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Beta and correlation from hourly closes

export type HourlyClose = { openTime: number; close: number };

const HOUR_MS = 3_600_000;

/** Log returns keyed by the later bar's open time; only consecutive hours count. */
export function hourlyReturns(closes: readonly HourlyClose[]) {
  const sorted = [...closes].filter(row => finitePositive(row.close)).sort((a, b) => a.openTime - b.openTime);
  const out = new Map<number, number>();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].openTime - sorted[i - 1].openTime !== HOUR_MS) continue;
    out.set(sorted[i].openTime, Math.log(sorted[i].close / sorted[i - 1].close));
  }
  return out;
}

/** Beta of `asset` on `benchmark` and their correlation over the hours both have, or null below minReturns. */
export function regress(asset: ReadonlyMap<number, number>, benchmark: ReadonlyMap<number, number>) {
  const xs: number[] = [], ys: number[] = [];
  for (const [hour, y] of asset) {
    const x = benchmark.get(hour);
    if (x === undefined) continue;
    xs.push(x);
    ys.push(y);
  }
  const n = xs.length;
  if (n < HOLDING_RISK_RULES.minReturns) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return { beta: round(sxy / sxx), correlation: round(sxy / Math.sqrt(sxx * syy)), n };
}

export type HoldingRiskStats = {
  computedAt: string;
  windowHours: number;
  symbols: Record<string, { benchmark: string; beta: number | null; correlation: number | null; returns: number }>;
  /** Correlation of every pair of held symbols with enough overlapping hours. */
  pairs: Array<{ a: string; b: string; correlation: number }>;
};

/**
 * Betas and pairwise correlations for the held symbols. `series` holds the hourly closes of the symbols and
 * their benchmarks; a symbol whose closes are missing is listed with a null beta.
 */
export function buildHoldingRiskStats(input: {
  symbols: readonly string[];
  series: ReadonlyMap<string, readonly HourlyClose[]>;
  benchmarkOf: (symbol: string) => string;
  nowMs: number;
}): HoldingRiskStats {
  const returns = new Map<string, Map<number, number>>();
  const returnsOf = (symbol: string) => {
    if (!returns.has(symbol)) returns.set(symbol, hourlyReturns(input.series.get(symbol) ?? []));
    return returns.get(symbol)!;
  };
  const symbols = [...new Set(input.symbols)].sort();
  const out: HoldingRiskStats["symbols"] = {};
  for (const symbol of symbols) {
    const benchmark = input.benchmarkOf(symbol);
    const own = returnsOf(symbol);
    const fit = symbol === benchmark ? { beta: 1, correlation: 1, n: own.size } : regress(own, returnsOf(benchmark));
    out[symbol] = { benchmark, beta: fit?.beta ?? null, correlation: fit?.correlation ?? null, returns: fit?.n ?? own.size };
  }
  const pairs: HoldingRiskStats["pairs"] = [];
  for (let i = 0; i < symbols.length; i++) {
    for (let j = i + 1; j < symbols.length; j++) {
      const fit = regress(returnsOf(symbols[i]), returnsOf(symbols[j]));
      if (fit) pairs.push({ a: symbols[i], b: symbols[j], correlation: fit.correlation });
    }
  }
  return { computedAt: new Date(input.nowMs).toISOString(), windowHours: HOLDING_RISK_RULES.windowHours, symbols: out, pairs };
}

// ---------------------------------------------------------------------------------------------------------
// Portfolio

export type PortfolioRisk = {
  equity: number | null;
  grossNotional: number;
  netNotional: number;
  effectiveLeverage: number | null;
  top1Pct: number | null;
  top3Pct: number | null;
  /** Beta-weighted exposure per benchmark: what the book moves like, in benchmark USDT. */
  benchmarks: Array<{ benchmark: string; equivalentUsdt: number; scenarioPnlUsdt: number; symbols: number }>;
  /** Held symbols without a beta (new listing, missing closes). */
  missingBeta: string[];
  worstCase: { lossUsdt: number; pctEquity: number | null; missing: string[] };
  clusters: Array<{ symbols: Array<{ symbol: string; side: Side; notional: number }>; grossNotional: number; netNotional: number; pctGross: number | null }>;
};

const signed = (position: { side: Side; notional: number }) => (position.side === "LONG" ? 1 : -1) * Math.abs(position.notional);

export function portfolioRisk(
  positions: ReadonlyArray<RiskPositionInput & { risk: PositionRisk }>,
  equity: number | null,
  stats: HoldingRiskStats | null,
): PortfolioRisk {
  const gross = positions.reduce((sum, p) => sum + Math.abs(p.notional), 0);
  const net = positions.reduce((sum, p) => sum + signed(p), 0);
  const sizes = positions.map(p => Math.abs(p.notional)).sort((a, b) => b - a);
  const share = (n: number) => (gross > 0 && sizes.length ? round((100 * sizes.slice(0, n).reduce((a, b) => a + b, 0)) / gross, 1) : null);

  const byBenchmark = new Map<string, { equivalentUsdt: number; symbols: Set<string> }>();
  const missingBeta = new Set<string>();
  for (const p of positions) {
    const stat = stats?.symbols[p.symbol];
    if (!stat || stat.beta === null) {
      missingBeta.add(p.symbol);
      continue;
    }
    const entry = byBenchmark.get(stat.benchmark) ?? { equivalentUsdt: 0, symbols: new Set<string>() };
    entry.equivalentUsdt += signed(p) * stat.beta;
    entry.symbols.add(p.symbol);
    byBenchmark.set(stat.benchmark, entry);
  }

  const missingStop = positions.filter(p => p.risk.lossToStopUsdt === null).map(p => p.symbol);
  const worstLoss = positions.reduce((sum, p) => sum + (p.risk.lossToStopUsdt ?? 0), 0);

  // Union-find over held symbols joined by correlation >= clusterCorrelation.
  const held = [...new Set(positions.map(p => p.symbol))];
  const parent = new Map(held.map(s => [s, s]));
  const find = (s: string): string => {
    while (parent.get(s) !== s) s = parent.get(s)!;
    return s;
  };
  for (const pair of stats?.pairs ?? []) {
    if (pair.correlation < HOLDING_RISK_RULES.clusterCorrelation || !parent.has(pair.a) || !parent.has(pair.b)) continue;
    parent.set(find(pair.a), find(pair.b));
  }
  const groups = new Map<string, Array<RiskPositionInput & { risk: PositionRisk }>>();
  for (const p of positions) groups.set(find(p.symbol), [...(groups.get(find(p.symbol)) ?? []), p]);
  const clusters = [...groups.values()]
    .filter(members => new Set(members.map(m => m.symbol)).size > 1)
    .map(members => {
      const groupGross = members.reduce((sum, m) => sum + Math.abs(m.notional), 0);
      return {
        symbols: members.map(m => ({ symbol: m.symbol, side: m.side, notional: Math.abs(m.notional) })).sort((a, b) => b.notional - a.notional),
        grossNotional: round(groupGross), netNotional: round(members.reduce((sum, m) => sum + signed(m), 0)),
        pctGross: gross > 0 ? round((100 * groupGross) / gross, 1) : null,
      };
    })
    .sort((a, b) => b.grossNotional - a.grossNotional);

  return {
    equity: finitePositive(equity) ? equity : null,
    grossNotional: round(gross), netNotional: round(net),
    effectiveLeverage: finitePositive(equity) ? round(gross / equity) : null,
    top1Pct: share(1), top3Pct: share(3),
    benchmarks: [...byBenchmark.entries()].map(([benchmark, entry]) => ({
      benchmark, equivalentUsdt: round(entry.equivalentUsdt),
      scenarioPnlUsdt: round((entry.equivalentUsdt * HOLDING_RISK_RULES.scenarioPct) / 100), symbols: entry.symbols.size,
    })).sort((a, b) => Math.abs(b.equivalentUsdt) - Math.abs(a.equivalentUsdt)),
    missingBeta: [...missingBeta].sort(),
    worstCase: { lossUsdt: round(worstLoss), pctEquity: finitePositive(equity) ? round((100 * worstLoss) / equity) : null, missing: missingStop },
    clusters,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Push observations for the holding monitor (holding-monitor-store.ts applyScan)

export type HoldingRiskObservation = {
  id: string;
  symbol: string;
  /** Only the position on this side receives the observation. */
  side: Side;
  kind: string;
  direction?: Side;
  priority?: 0 | 1;
  title: string;
  body: string;
  occurredAt: string;
  important: boolean;
  /** Numbers behind a trail-line alert, compared with the latest scan right before it is sent. */
  trail?: { mark: number; line: number };
};

export const formatRiskPrice = (value: number) => (value >= 100 ? value.toFixed(2) : value >= 1 ? value.toFixed(4) : value.toPrecision(4));
const price = formatRiskPrice;

export type TrailTextInput = {
  side: Side; breached: boolean; markPrice: number; trailPrice: number; trailPct: number; favorablePrice: number;
  /** Liquidation price when it comes before the trail line. */
  liquidationFirstPrice: number | null;
  peakTrusted?: boolean;
};

export function trailText(p: TrailTextInput) {
  const line = `离场线 ${price(p.trailPrice)}（${p.side === "LONG" ? "最高" : "最低"} ${price(p.favorablePrice)} 回撤 ${p.trailPct}%）`;
  // The real peak can only be better than the known one, so the real line is at least this close.
  const caveat = p.peakTrusted === false ? "历史峰值不完整，实际离场线可能更近。" : "";
  if (p.breached) return `${line}，现价 ${price(p.markPrice)}。${caveat}`;
  const liquidation = p.liquidationFirstPrice !== null ? `；强平价 ${price(p.liquidationFirstPrice)} 在离场线之前，会先爆仓` : "";
  return `${line}，现价 ${price(p.markPrice)}，还差 ${((100 * Math.abs(p.markPrice - p.trailPrice)) / p.markPrice).toFixed(1)}%${liquidation}。${caveat}`;
}
const RUNNER_LABEL = { topping: "见顶迹象", exit: "庄撤退" } as const;

/**
 * Observations for the trail line (within approachPct, crossed), the runner board (a held coin showing
 * 见顶迹象 or 庄撤退) and the US-stock board (a held contract breaking down or gapping down). Ids are stable
 * per episode, so the monitor records and pushes each once per position.
 */
export function holdingRiskObservations(input: {
  positions: ReadonlyArray<RiskPositionInput & { risk: PositionRisk }>;
  runner: readonly RunnerCoin[];
  equities: readonly EquitySymbolState[];
  observedAt: string;
}): HoldingRiskObservation[] {
  const out: HoldingRiskObservation[] = [];
  const runnerBySymbol = new Map(input.runner.map(coin => [coin.symbol, coin]));
  const equityBySymbol = new Map(input.equities.map(state => [state.symbol, state]));
  for (const p of input.positions) {
    const r = p.risk;
    const base = { symbol: p.symbol, side: p.side, occurredAt: input.observedAt };
    if (r.trailPrice !== null && r.trailRoomPct !== null && finitePositive(p.favorablePrice)) {
      const episode = `${p.symbol}:${p.side}:${p.favorablePrice}:${r.trailPct}`;
      const trail = { mark: p.markPrice, line: r.trailPrice };
      const body = trailText({ side: p.side, breached: r.breached, markPrice: p.markPrice, trailPrice: r.trailPrice, trailPct: r.trailPct,
        favorablePrice: p.favorablePrice, liquidationFirstPrice: r.liquidationFirst ? r.liquidationPrice : null, peakTrusted: p.peakTrusted });
      if (r.breached) {
        out.push({ ...base, id: `risk:trail-breach:${episode}`, kind: "trail_breach", priority: 0, important: true,
          title: p.side === "LONG" ? "跌破离场线" : "升破离场线", body, trail });
      } else if (r.trailRoomPct <= HOLDING_RISK_RULES.approachPct) {
        out.push({ ...base, id: `risk:trail-near:${episode}`, kind: "trail_near", priority: 0, important: true,
          title: "接近离场线", body, trail });
      }
    }
    const coin = runnerBySymbol.get(p.symbol);
    if (coin && (coin.stage === "topping" || coin.stage === "exit")) {
      const label = coin.stage === "exit" ? `${RUNNER_LABEL.exit} · ${coin.strength === "strong" ? "强" : "中"}` : RUNNER_LABEL.topping;
      const episode = coin.stage === "exit" ? `exit:${coin.triggeredAt}` : `topping:${coin.startedAt}`;
      const detail = coin.stage === "exit"
        ? `前期涨 ${Math.round(coin.pumpPct)}%，已从高点回撤 ${Math.round(coin.drawdownPct)}%`
        : `从高点回撤 ${Math.round(coin.drawdownPct)}%，离场线 ${price(coin.trail)}`;
      out.push({ ...base, id: `risk:runner:${p.symbol}:${episode}`, kind: "runner_stage", direction: "SHORT",
        important: p.side === "LONG", title: `妖币雷达：${label}`, body: `${detail}。` });
    }
    const state = equityBySymbol.get(p.symbol);
    if (state?.breakdown) {
      const b = state.breakdown;
      out.push({ ...base, id: `risk:equity-breakdown:${p.symbol}:${b.triggerSession}`, kind: "equity_signal", direction: "SHORT",
        important: p.side === "LONG", title: `美股：大涨后破位${b.strong ? " · 强" : ""}`,
        body: `前期涨 ${Math.round(b.pumpPct)}%，${b.triggerSession} 收盘 ${price(b.triggerPrice)} 跌破。` });
    }
    if (state && finitePositive(state.liveOpen30) && finitePositive(state.lastClose)) {
      const gapPct = 100 * (state.liveOpen30 / state.lastClose - 1);
      if (gapPct <= -HOLDING_RISK_RULES.equityGapDownPct) {
        out.push({ ...base, id: `risk:equity-gap:${p.symbol}:after:${state.lastSession}`, kind: "equity_signal", direction: "SHORT",
          important: p.side === "LONG", title: "美股：大幅跳空低开", body: `开盘 30 分钟价格比前收低 ${Math.abs(gapPct).toFixed(1)}%。` });
      }
    }
  }
  return out;
}
