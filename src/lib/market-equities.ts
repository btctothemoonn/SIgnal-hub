// US stock and ETF perpetuals on Binance: what moved while the US market was closed, opening gaps,
// strong names (watch only) and breakdowns after a large pump. Session closes come from 1h bars and the
// NYSE calendar; live quotes fill in the current price. Basis: 2026-03..10 replay, see docs/market-equities.md.
import { usMarketState, usSessionOn, usSessionsBetween, type UsMarketPhase } from "./us-market-calendar.ts";

const HOUR_MS = 3_600_000;
const M30 = 30 * 60_000;

export const EQUITY_RULES = {
  offHoursMovePct: 3,
  gapPct: 4,
  minSessionVolume: 2_000_000,
  thinOffHoursVolume: 1_000_000,
  // Breakdown: a >=30% pump over 15 sessions peaking within 10 sessions, a close 15% off that peak and
  // below the prior 3 closes. 25% off at the trigger is strong. It ends on a close above the peak or a
  // 12% bounce off the lowest close since, and is shown for 5 sessions.
  pumpPct: 30,
  pumpSessions: 15,
  peakSessions: 10,
  breakdownPct: 15,
  strongBreakdownPct: 25,
  breakdownBouncePct: 12,
  breakdownShowSessions: 5,
  // Strong (watch only): +15% over 5 sessions, within 3% of the 20-session high.
  strongGainPct: 15,
  strongNearHighPct: 3,
  sparkSessions: 20,
  historyMs: 60 * 24 * HOUR_MS,
} as const;

export const EQUITY_BACKTEST = {
  period: "2026-03 ~ 2026-10",
  breakdown: { trades: 89, winRatePct: 58, meanPct: 2.4, profitFactor: 1.41, strongProfitFactor: 1.94 },
  offHours: { downSessionPct: -0.7, downNextPct: -1.8, upSessionPct: 0.7, upNextPct: -1.0 },
  gap: { upRestPct: 0.8, downNextPct: -2.0 },
} as const;

/** Leveraged and inverse products folded into the name they track (hourly correlation >= 0.98, 2026-03..10). */
export const LEVERAGED: Record<string, { base: string; multiple: number }> = {
  NVDLUSDT: { base: "NVDAUSDT", multiple: 2 }, TSLLUSDT: { base: "TSLAUSDT", multiple: 2 },
  MSTUUSDT: { base: "MSTRUSDT", multiple: 2 }, MVLLUSDT: { base: "MRVLUSDT", multiple: 2 },
  SNXXUSDT: { base: "SNDKUSDT", multiple: 2 }, MUUUSDT: { base: "MUUSDT", multiple: 2 },
  AMDLUSDT: { base: "AMDUSDT", multiple: 2 }, SKUUUSDT: { base: "SKHYUSDT", multiple: 2 },
  SKDDUSDT: { base: "SKHYUSDT", multiple: -2 }, TQQQUSDT: { base: "QQQUSDT", multiple: 3 },
  SQQQUSDT: { base: "QQQUSDT", multiple: -3 }, SOXLUSDT: { base: "SOXXUSDT", multiple: 3 },
  SOXSUSDT: { base: "SOXXUSDT", multiple: -3 }, TZAUSDT: { base: "IWMUSDT", multiple: -3 },
  // INTC leveraged ETF, folded by the owner's call (2026-12-08); not in the correlation study.
  INTWUSDT: { base: "INTCUSDT", multiple: 2 },
};
/**
 * Leveraged and inverse products on the watchlist that are not folded into a name (no correlation study, or an
 * index/basket underlying). They stay off the day-change ranking, category tiles, and breakdown/strong signals.
 */
export const UNFOLDED_LEVERAGED: ReadonlySet<string> = new Set(["NVDUSDT", "DAMDUSDT", "RAMUSDT", "KORUUSDT"]);
/**
 * Leveraged and inverse products kept as their own row on the board and day-change ranking instead of folding
 * into an underlying stock (owner call, 2026-12-24). They do not enter category averages/counts and never
 * produce breakdown or strong signals.
 */
export const STANDALONE_LEVERAGED: ReadonlySet<string> = new Set(["ANUUUSDT", "ANDDUSDT"]);
/** Decaying volatility and rate products: listed for moves, never as breakdowns or strong names. */
const NO_SIGNAL = new Set(["UVXYUSDT", "TMFUSDT", "TBTUSDT"]);

export type EquityBar = { hourMs: number; close: number; quoteVolume: number };

export type EquitySymbolState = {
  symbol: string;
  lastSession: string;
  lastClose: number;
  prevClose: number | null;
  /** Price 30 minutes after the last session opened. */
  open30: number | null;
  /** Price 30 minutes after today's open, while today's session is running. */
  liveOpen30: number | null;
  sessionVolume: number;
  /**
   * Regular-hours volume for the category weights: the bars from 10:00 NY to the close, plus half of the 09:00
   * bar. That 1h bar holds 09:00–09:30 pre-market and 09:30–10:00 regular trading and cannot be split, so it is
   * prorated by time. `sessionVolume` (the whole 09:00 bar on) still drives the volume floors. Missing in
   * snapshots written before 2026-12-08.
   */
  regularVolume?: number;
  /** Quote volume since the last close, through the latest hourly bar. */
  offVolume: number;
  spark: number[];
  breakdown?: {
    pumpPct: number; peak: number; peakSession: string; base: number;
    triggerSession: string; triggerPrice: number; strong: boolean; lowSince: number;
  };
  strong?: { gainPct: number; high: number };
};

export type EquitySnapshot = { hourMs: number; computedAt: string; lastSession: string | null; symbols: EquitySymbolState[] };

const round = (value: number) => Number(value.toPrecision(6));

/** Session closes, pre-open and open+30m prices from hourly bars for one symbol. */
function sessionsFor(bars: readonly EquityBar[], fromMs: number, toMs: number) {
  const byOpen = new Map(bars.map(bar => [bar.hourMs, bar]));
  const at = (t: number) => byOpen.get(t - HOUR_MS)?.close;
  const out: { key: string; close: number; open30: number | undefined; volume: number; regular: number; closeMs: number }[] = [];
  for (const session of usSessionsBetween(fromMs, toMs)) {
    const close = at(session.close);
    if (close === undefined) continue;
    let volume = 0;
    let regular = 0;
    for (let t = session.open - M30; t < session.close; t += HOUR_MS) {
      const v = byOpen.get(t)?.quoteVolume ?? 0;
      volume += v;
      if (t >= session.open) regular += v;
      else if (t + HOUR_MS > session.open) regular += v * (t + HOUR_MS - session.open) / HOUR_MS;
    }
    out.push({ key: session.key, close, open30: at(session.open + M30), volume, regular, closeMs: session.close });
  }
  return out;
}

export function classifyEquity(symbol: string, bars: readonly EquityBar[], nowMs: number): EquitySymbolState | null {
  const R = EQUITY_RULES;
  const sessions = sessionsFor(bars, nowMs - R.historyMs, nowMs);
  const n = sessions.length - 1;
  if (n < 1) return null;
  const last = sessions[n];
  const closes = sessions.map(s => s.close);
  let offVolume = 0;
  for (const bar of bars) if (bar.hourMs >= last.closeMs) offVolume += bar.quoteVolume;
  const running = usSessionOn(nowMs);
  const liveOpen30 = running && running.open <= nowMs && nowMs < running.close
    ? bars.find(bar => bar.hourMs === running.open + M30 - HOUR_MS)?.close ?? null : null;
  const state: EquitySymbolState = {
    symbol, lastSession: last.key, lastClose: last.close, prevClose: closes[n - 1] ?? null,
    open30: last.open30 ?? null, liveOpen30, sessionVolume: Math.round(last.volume), regularVolume: Math.round(last.regular), offVolume: Math.round(offVolume),
    spark: closes.slice(-R.sparkSessions).map(round),
  };
  if (NO_SIGNAL.has(symbol) || symbol in LEVERAGED || UNFOLDED_LEVERAGED.has(symbol) || STANDALONE_LEVERAGED.has(symbol)) return state;

  for (let i = Math.max(R.pumpSessions, n - (R.breakdownShowSessions - 1)); i <= n; i++) {
    let peakIdx = i - R.peakSessions;
    for (let k = Math.max(0, i - R.peakSessions); k <= i; k++) if (closes[k] > closes[peakIdx]) peakIdx = k;
    if (peakIdx >= i) continue;
    const peak = closes[peakIdx];
    const base = Math.min(...closes.slice(Math.max(0, peakIdx - R.pumpSessions), peakIdx + 1));
    const prior = Math.min(...closes.slice(i - 3, i));
    if (peak < base * (1 + R.pumpPct / 100) || closes[i] > peak * (1 - R.breakdownPct / 100) || closes[i] >= prior) continue;
    const after = closes.slice(i);
    const lowSince = Math.min(...after);
    if (after.some(close => close > peak) || closes[n] >= lowSince * (1 + R.breakdownBouncePct / 100)) continue;
    state.breakdown = {
      pumpPct: round(100 * (peak / base - 1)), peak, peakSession: sessions[peakIdx].key, base,
      triggerSession: sessions[i].key, triggerPrice: closes[i], strong: closes[i] <= peak * (1 - R.strongBreakdownPct / 100), lowSince,
    };
    break;
  }
  if (n >= 20 && last.volume >= R.minSessionVolume) {
    const gain = closes[n] / closes[n - 5] - 1, high = Math.max(...closes.slice(n - 19));
    if (gain >= R.strongGainPct / 100 && closes[n] >= high * (1 - R.strongNearHighPct / 100)) state.strong = { gainPct: round(100 * gain), high };
  }
  return state;
}

export function buildEquitySnapshot(series: ReadonlyMap<string, readonly EquityBar[]>, nowMs: number): EquitySnapshot | null {
  let hourMs = -Infinity;
  for (const bars of series.values()) for (const bar of bars) hourMs = Math.max(hourMs, bar.hourMs);
  if (!Number.isFinite(hourMs)) return null;
  const symbols: EquitySymbolState[] = [];
  for (const [symbol, bars] of series) {
    const state = classifyEquity(symbol, bars, nowMs);
    if (state) symbols.push(state);
  }
  const lastSession = symbols.reduce<string | null>((latest, s) => (latest === null || s.lastSession > latest ? s.lastSession : latest), null);
  return { hourMs, computedAt: new Date(nowMs).toISOString(), lastSession, symbols: symbols.sort((a, b) => a.symbol.localeCompare(b.symbol)) };
}

type Quote = { price: number; updatedAt: string };
type Folded = { symbol: string; leveraged: { symbol: string; multiple: number }[] };

/** The board's lists from the hourly snapshot and live quotes, for the market phase at `nowMs`. */
export function equityBoardLists(snapshot: EquitySnapshot | null, quotes: ReadonlyMap<string, Quote>, nowMs: number) {
  const R = EQUITY_RULES;
  const market = usMarketState(nowMs);
  const states = snapshot?.symbols ?? [];
  const present = new Set(states.map(s => s.symbol));
  const leveragedOf = new Map<string, { symbol: string; multiple: number }[]>();
  for (const [symbol, { base, multiple }] of Object.entries(LEVERAGED)) {
    if (!present.has(symbol) || !present.has(base)) continue;
    leveragedOf.set(base, [...(leveragedOf.get(base) ?? []), { symbol, multiple }]);
  }
  const shown = states.filter(s => !(s.symbol in LEVERAGED && present.has(LEVERAGED[s.symbol].base)));
  const fold = (s: EquitySymbolState): Folded & EquitySymbolState => ({ ...s, leveraged: leveragedOf.get(s.symbol) ?? [] });
  const live = (s: EquitySymbolState) => {
    const quote = quotes.get(s.symbol);
    return quote && Number.isFinite(quote.price) && quote.price > 0 ? quote.price : null;
  };

  // Off-hours: the live price against the last regular close, while the market is not in session.
  // The reference is the most recent regular close: a snapshot that has not caught up with it yet (the hour
  // right after the close, or a missing close) is skipped rather than compared with an older session.
  const offHours = market.phase === "open" ? [] : shown.flatMap(s => {
    if (s.lastSession !== market.lastClosed.key) return [];
    const price = live(s);
    if (price === null || s.sessionVolume < R.minSessionVolume) return [];
    const movePct = 100 * (price / s.lastClose - 1);
    return Math.abs(movePct) >= R.offHoursMovePct ? [{ ...fold(s), price, movePct, thin: s.offVolume < R.thinOffHoursVolume }] : [];
  }).sort((a, b) => Math.abs(b.movePct) - Math.abs(a.movePct));

  // Gaps: today's while in session (the live price until the open+30m bar is in), else the last session's.
  const today = market.phase === "open" ? market.session : null;
  const gaps = shown.flatMap(s => {
    const price = live(s);
    if (today) {
      // Sessions count once closed, so the last close is the previous session's.
      const open = s.liveOpen30;
      if (price === null || s.sessionVolume < R.minSessionVolume) return [];
      const gapPct = 100 * ((open ?? price) / s.lastClose - 1);
      return Math.abs(gapPct) >= R.gapPct ? [{ ...fold(s), price, refPrevClose: s.lastClose, openPrice: open, priceIsLive: true, gapPct, sinceOpenPct: open ? 100 * (price / open - 1) : null, session: today.key, live: true }] : [];
    }
    if (s.prevClose === null || s.open30 === null || s.lastSession !== market.lastClosed.key || s.sessionVolume < R.minSessionVolume) return [];
    const gapPct = 100 * (s.open30 / s.prevClose - 1);
    return Math.abs(gapPct) >= R.gapPct ? [{ ...fold(s), price: price ?? s.lastClose, refPrevClose: s.prevClose, openPrice: s.open30, priceIsLive: price !== null, gapPct, sinceOpenPct: 100 * (s.lastClose / s.open30 - 1), session: s.lastSession, live: false }] : [];
  }).sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct));

  const breakdowns = shown.flatMap(s => {
    const b = s.breakdown;
    if (!b) return [];
    const price = live(s) ?? s.lastClose;
    // The live price can end it before the next close confirms: back above the peak or a 12% bounce.
    if (price > b.peak || price >= b.lowSince * (1 + R.breakdownBouncePct / 100)) return [];
    return [{ ...fold(s), price, drawdownPct: 100 * (1 - price / b.peak), sincePct: 100 * (price / b.triggerPrice - 1) }];
  }).sort((a, b) => b.drawdownPct - a.drawdownPct);

  const strong = shown.flatMap(s => s.strong ? [{ ...fold(s), price: live(s) ?? s.lastClose }] : [])
    .sort((a, b) => (b.strong?.gainPct ?? 0) - (a.strong?.gainPct ?? 0));

  return { market, offHours, gaps, breakdowns, strong, states: shown };
}

export type EquityBoardLists = ReturnType<typeof equityBoardLists>;
export type EquityPhase = UsMarketPhase;
