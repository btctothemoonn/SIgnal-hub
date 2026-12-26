// Live scorecard for the board signals. Each 妖币雷达 and US equities signal is recorded once, when it first
// appears, and then settled from the stored hourly closes in two ways: fixed horizons, and a simulated trade
// that follows the exit rules of the backtest the board was built on. Counting starts at release; nothing is
// backfilled from old bars. See docs/signal-scorecard.md.
import type { DatabaseSync } from "node:sqlite";
import type { PushEvent } from "./important-push-types.ts";
import { EQUITY_RULES, LEVERAGED, classifyEquity, type EquityBar, type EquitySnapshot } from "./market-equities.ts";
import { RUNNER_BACKTEST, RUNNER_RULES, type RunnerEarlySignal, type RunnerSnapshot } from "./market-runners.ts";
import { usSessionOn, usSessionsBetween } from "./us-market-calendar.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const M30 = 30 * 60_000;

export const LEDGER_RULE_VERSION = "ledger-v3";

export const LEDGER_RULES = {
  // Two taker fills on a Binance USDT perpetual (0.05% each).
  feePct: 0.1,
  // A signal first seen this long after it triggered is "late": it is kept, but left out of the comparison.
  lateMs: { crypto: 2 * HOUR_MS, equities: 3 * HOUR_MS },
  // Long trades (主升, 启动观察): -15% hard stop on the hourly low, out on an hourly close 25% below the
  // highest close since entry, at most 14 days. Same as the 2026-05..11 replay.
  long: { stopPct: 15, trailPct: RUNNER_RULES.trailPct, maxHours: 14 * 24 },
  // Short trades (庄撤退): out on a close above the pump peak or a 20% bounce off the lowest close, 14 days.
  short: { bouncePct: 20, maxHours: 14 * 24 },
  // US breakdowns: out on a session close above the peak, a 12% bounce off the lowest close, or 10 sessions.
  breakdown: { bouncePct: EQUITY_RULES.breakdownBouncePct, maxSessions: 10 },
  watchRepeatMs: 72 * HOUR_MS,
  strongRepeatMs: 14 * DAY_MS,
  // Gaps and off-hours moves at least this large are compared with the backtest buckets.
  gapComparePct: 8,
  offHoursComparePct: 5,
  // Stop waiting for missing bars after this long and settle with what is there.
  giveUpMs: 21 * DAY_MS,
  fundingAttempts: 3,
  // A live result needs this many settled trades before its status light means anything.
  minTrades: 20,
} as const;

export type LedgerKind =
  | "runner_run" | "runner_watch" | "runner_exit" | "runner_early"
  | "equity_breakdown" | "equity_gap" | "equity_offhours" | "equity_strong";
export type LedgerMarket = "crypto" | "equities";
export type LedgerDirection = "long" | "short";
export type LedgerDetail = Record<string, number | string | boolean | null>;

/** Raw price change from the entry (not direction-signed), with the hourly high/low inside the window. */
export type LedgerMove = { pct: number | null; highPct?: number | null; lowPct?: number | null };

export type LedgerTrade = {
  exitAt: number;
  exitPrice: number;
  reason: "stop" | "trail" | "peak" | "bounce" | "time";
  /** Direction-signed trade return before costs. */
  grossPct: number;
  feePct: number;
  /** Funding paid over the hold (negative when received); null until known. */
  fundingPct: number | null;
  netPct: number | null;
  holdHours: number;
};

export type LedgerOutcome = {
  horizons: Record<string, LedgerMove>;
  trade: LedgerTrade | null;
  /** While a simulated trade is open: its direction-signed mark and the level that would close it. */
  open?: { markPct: number; exitLine: number | null } | null;
  lastBarAt: number | null;
  incomplete?: boolean;
  fundingAttempts?: number;
};

export type LedgerEntry = {
  id: string;
  kind: LedgerKind;
  market: LedgerMarket;
  symbol: string;
  direction: LedgerDirection;
  variant: string | null;
  /** When the rule triggered (bar close time). */
  signalAt: number;
  /** When the system first recorded it, the earliest moment a trader could act. */
  seenAt: number;
  /** Time and price the settlement starts from: the trigger close, or the first-seen close when late. */
  entryAt: number;
  entryPrice: number;
  /** Mark price when first recorded, if the cycle had one. */
  seenPrice: number | null;
  late: boolean;
  detail: LedgerDetail;
  status: "open" | "settled";
  outcome: LedgerOutcome | null;
};

const round = (value: number, digits = 4) => Number(value.toFixed(digits));
const pctChange = (to: number, from: number) => round(100 * (to / from - 1));

function entry(fields: Omit<LedgerEntry, "status" | "outcome" | "market"> & { market?: LedgerMarket }): LedgerEntry {
  const market = fields.market ?? (fields.kind.startsWith("runner_") ? "crypto" : "equities");
  return { ...fields, market, status: "open", outcome: null };
}

// ---------------------------------------------------------------------------------------------------------
// Recording

/**
 * Signals a new 妖币雷达 snapshot adds to the ledger. Runs and exits carry their own start time, so a repeat
 * snapshot maps to the same id. A watch counts only when the coin was not on watch in the previous snapshot,
 * and the caller skips it if the coin was already recorded on watch within 72h.
 */
export function runnerEarlyLedgerEntry(signal: RunnerEarlySignal, seenAt: number, seenPrice: number | null = null) {
  const { symbol, signalAt, entryPrice, ...detail } = signal;
  return entry({
    id: `runner:early:${symbol}:${signalAt}`, kind: "runner_early", symbol, direction: "long", variant: null,
    signalAt, entryAt: signalAt, entryPrice, seenAt, seenPrice, detail,
    late: seenAt - signalAt >= LEDGER_RULES.lateMs.crypto,
  });
}

export function runnerLedgerCandidates(snapshot: RunnerSnapshot, input: {
  seenAt: number; startedAt: number; previous: RunnerSnapshot | null; marks?: ReadonlyMap<string, number>;
}): LedgerEntry[] {
  const { seenAt, startedAt, previous, marks } = input;
  const late = (at: number) => seenAt - at > LEDGER_RULES.lateMs.crypto;
  const prevWatch = new Set((previous?.coins ?? []).filter(coin => coin.stage === "watch").map(coin => coin.symbol));
  const out: LedgerEntry[] = [];
  for (const coin of snapshot.coins) {
    const seenPrice = marks?.get(coin.symbol) ?? null;
    if (coin.stage === "running" || coin.stage === "topping") {
      if (coin.startedAt < startedAt) continue;
      const isLate = late(coin.startedAt);
      // The start close is only in the snapshot when the run began on its latest hour.
      const atStart = coin.startedAt === coin.asOfMs && !isLate;
      out.push(entry({
        id: `runner:run:${coin.symbol}:${coin.startedAt}`, kind: "runner_run", symbol: coin.symbol, direction: "long", variant: null,
        signalAt: coin.startedAt, seenAt, entryAt: atStart ? coin.startedAt : coin.asOfMs, entryPrice: coin.price, seenPrice, late: isLate,
        detail: { base: coin.base, baseAt: coin.baseAt, peak: coin.peak, peakAt: coin.peakAt, trail: coin.trail, gainPct: coin.gainPct,
          oi24Pct: coin.oi24Pct, funding: coin.funding },
      }));
    } else if (coin.stage === "exit") {
      if (coin.triggeredAt < startedAt) continue;
      const isLate = late(coin.triggeredAt);
      out.push(entry({
        id: `runner:exit:${coin.symbol}:${coin.triggeredAt}`, kind: "runner_exit", symbol: coin.symbol, direction: "short", variant: coin.strength,
        signalAt: coin.triggeredAt, seenAt, entryAt: isLate ? coin.asOfMs : coin.triggeredAt, entryPrice: isLate ? coin.price : coin.triggerPrice,
        seenPrice, late: isLate,
        detail: { peak: coin.peak, peakAt: coin.peakAt, base: coin.base, baseAt: coin.baseAt, pumpPct: coin.pumpPct,
          drawdownPct: coin.drawdownPct, oi24Pct: coin.oi24Pct, funding: coin.funding },
      }));
    } else if (coin.stage === "watch") {
      // Without a previous snapshot every coin would look new, so wait for the next hour.
      if (!previous || prevWatch.has(coin.symbol) || coin.asOfMs < startedAt) continue;
      out.push(entry({
        id: `runner:watch:${coin.symbol}:${coin.asOfMs}`, kind: "runner_watch", symbol: coin.symbol, direction: "long", variant: null,
        signalAt: coin.asOfMs, seenAt, entryAt: coin.asOfMs, entryPrice: coin.price, seenPrice, late: late(coin.asOfMs),
        detail: { low: coin.low, lowAt: coin.lowAt, gain3dPct: coin.gain3dPct, oi24Pct: coin.oi24Pct, funding: coin.funding },
      }));
    }
  }
  return out;
}

/**
 * Drop candidates the ledger should not record again: a 启动观察 within 72h of the coin's last recorded watch.
 * `latestSignalAt` returns the newest recorded signal time for that kind and coin, or null.
 */
export function freshLedgerEntries(entries: readonly LedgerEntry[],
  latestSignalAt: (kind: LedgerKind, symbol: string) => number | null): LedgerEntry[] {
  return entries.filter(entry => {
    const repeatMs = entry.kind === "runner_watch" ? LEDGER_RULES.watchRepeatMs : 0;
    if (!repeatMs) return true;
    const last = latestSignalAt(entry.kind, entry.symbol);
    return last === null || last === entry.signalAt || entry.signalAt - last >= repeatMs;
  });
}

type SessionPoint = { key: string; openMs: number; closeMs: number; close: number | null; pre: number | null; open30: number | null };

/** Regular sessions closed in [fromMs, toMs] with the hourly closes around them, oldest first. */
export function equitySessionPoints(bars: readonly EquityBar[], fromMs: number, toMs: number): SessionPoint[] {
  const byOpen = new Map(bars.map(bar => [bar.hourMs, bar.close]));
  const at = (t: number) => byOpen.get(t - HOUR_MS) ?? null;
  return usSessionsBetween(fromMs, toMs).map(session => ({
    key: session.key, openMs: session.open, closeMs: session.close,
    close: at(session.close), pre: at(session.open - M30), open30: at(session.open + M30),
  }));
}

function sessionByKey(key: string) {
  const session = usSessionOn(Date.parse(`${key}T00:00:00Z`));
  return session?.key === key ? session : null;
}

/**
 * Signals a new equities snapshot adds. `hourMs` is the open time of the latest hourly bar in the snapshot.
 * Off-hours moves are fixed at the close 30 minutes before the open, gaps at the close 30 minutes after it,
 * matching the backtest. Breakdowns are keyed by their trigger session, strong names by a fresh qualification.
 */
export function equityLedgerCandidates(input: {
  snapshot: EquitySnapshot; series: ReadonlyMap<string, readonly EquityBar[]>; hourMs: number; seenAt: number; startedAt: number;
}): LedgerEntry[] {
  const { snapshot, series, hourMs, seenAt, startedAt } = input;
  const R = EQUITY_RULES;
  const late = (at: number) => seenAt - at > LEDGER_RULES.lateMs.equities;
  const latestClose = hourMs + HOUR_MS;
  // The session whose pre-open close (open - 30m) is the latest hourly close, if any.
  const preSession = (() => {
    const session = usSessionOn(latestClose + M30);
    return session && session.open - M30 === latestClose ? session : null;
  })();
  const out: LedgerEntry[] = [];
  for (const s of snapshot.symbols) {
    if (s.symbol in LEVERAGED) continue;
    const bars = series.get(s.symbol) ?? [];
    const liquid = s.sessionVolume >= R.minSessionVolume;

    if (s.breakdown) {
      const session = sessionByKey(s.breakdown.triggerSession);
      if (session && session.close >= startedAt) {
        const isLate = late(session.close);
        const lastSession = sessionByKey(s.lastSession);
        out.push(entry({
          id: `equity:breakdown:${s.symbol}:${session.key}`, kind: "equity_breakdown", symbol: s.symbol, direction: "short",
          variant: s.breakdown.strong ? "strong" : "normal", signalAt: session.close, seenAt,
          entryAt: isLate && lastSession ? lastSession.close : session.close,
          entryPrice: isLate ? s.lastClose : s.breakdown.triggerPrice, seenPrice: null, late: isLate,
          detail: { peak: s.breakdown.peak, peakSession: s.breakdown.peakSession, base: s.breakdown.base, pumpPct: s.breakdown.pumpPct,
            triggerSession: session.key },
        }));
      }
    }

    if (s.strong) {
      const session = sessionByKey(s.lastSession);
      if (session && session.close >= startedAt && !late(session.close)) {
        // Only a fresh qualification counts: the name must not have been strong one session earlier.
        const before = classifyEquity(s.symbol, bars.filter(bar => bar.hourMs + HOUR_MS < session.close), session.close - 1);
        if (!before?.strong) {
          out.push(entry({
            id: `equity:strong:${s.symbol}:${session.key}`, kind: "equity_strong", symbol: s.symbol, direction: "long", variant: null,
            signalAt: session.close, seenAt, entryAt: session.close, entryPrice: s.lastClose, seenPrice: null, late: false,
            detail: { gainPct: s.strong.gainPct, high: s.strong.high, session: session.key },
          }));
        }
      }
    }

    // Opening gap: today's once the open+30m bar is in, or the last session's if that hour was missed.
    const gapFrom = (session: { key: string; open: number }, open30: number, prevClose: number) => {
      const signalAt = session.open + M30;
      const gapPct = pctChange(open30, prevClose);
      if (signalAt < startedAt || !liquid || Math.abs(gapPct) < R.gapPct) return;
      out.push(entry({
        id: `equity:gap:${s.symbol}:${session.key}`, kind: "equity_gap", symbol: s.symbol, direction: gapPct > 0 ? "long" : "short",
        variant: gapPct > 0 ? "up" : "down", signalAt, seenAt, entryAt: signalAt, entryPrice: open30, seenPrice: null, late: late(signalAt),
        detail: { gapPct, prevClose, session: session.key },
      }));
    };
    const today = usSessionOn(seenAt);
    if (s.liveOpen30 !== null && today && today.open <= seenAt && seenAt < today.close) gapFrom(today, s.liveOpen30, s.lastClose);
    else if (s.open30 !== null && s.prevClose !== null) {
      const session = sessionByKey(s.lastSession);
      if (session) gapFrom(session, s.open30, s.prevClose);
    }

    // Off-hours move, fixed at the pre-open close.
    if (preSession && liquid) {
      const pre = bars.find(bar => bar.hourMs === hourMs)?.close ?? null;
      const lastSession = sessionByKey(s.lastSession);
      if (pre !== null && lastSession && lastSession.close < preSession.open) {
        const movePct = pctChange(pre, s.lastClose);
        const signalAt = preSession.open - M30;
        if (signalAt >= startedAt && Math.abs(movePct) >= R.offHoursMovePct) {
          out.push(entry({
            id: `equity:offhours:${s.symbol}:${preSession.key}`, kind: "equity_offhours", symbol: s.symbol,
            direction: movePct > 0 ? "long" : "short", variant: movePct > 0 ? "up" : "down", signalAt, seenAt, entryAt: signalAt,
            entryPrice: pre, seenPrice: null, late: seenAt > preSession.open,
            detail: { movePct, lastClose: s.lastClose, lastSession: s.lastSession, session: preSession.key, thin: s.offVolume < R.thinOffHoursVolume },
          }));
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Settlement

export type LedgerHourBar = { hourMs: number; close: number; high: number | null; low: number | null };

export const CRYPTO_HORIZONS = [
  { key: "4h", label: "4 小时", hours: 4 },
  { key: "24h", label: "24 小时", hours: 24 },
  { key: "72h", label: "72 小时", hours: 72 },
  { key: "7d", label: "7 天", hours: 168 },
] as const;

export const EQUITY_HORIZONS: Record<"equity_breakdown" | "equity_strong" | "equity_gap" | "equity_offhours", readonly { key: string; label: string }[]> = {
  equity_breakdown: [{ key: "s1", label: "1 个交易日" }, { key: "s3", label: "3 个交易日" }, { key: "s5", label: "5 个交易日" }],
  equity_strong: [{ key: "s5", label: "5 个交易日" }, { key: "s10", label: "10 个交易日" }],
  equity_gap: [{ key: "day", label: "开盘 30 分钟到收盘" }, { key: "next", label: "次日（收盘到收盘）" }],
  equity_offhours: [{ key: "session", label: "当天交易时段" }, { key: "next", label: "次日（收盘到收盘）" }],
};

function closedTrade(entryRow: LedgerEntry, exitAt: number, exitPrice: number, reason: LedgerTrade["reason"]): LedgerTrade {
  const sign = entryRow.direction === "long" ? 1 : -1;
  const grossPct = round(sign * 100 * (exitPrice / entryRow.entryPrice - 1));
  return {
    exitAt, exitPrice, reason, grossPct, feePct: entryRow.kind === "runner_early" ? RUNNER_RULES.early.feePct : LEDGER_RULES.feePct, fundingPct: null, netPct: null,
    holdHours: round((exitAt - entryRow.entryAt) / HOUR_MS, 2),
  };
}

type SimResult = { trade: LedgerTrade | null; open: { markPct: number; exitLine: number | null } | null };

/** Long: hard stop on the hourly low, trail on hourly closes from the highest close since entry. */
export function simulateLong(row: LedgerEntry, bars: readonly LedgerHourBar[]): SimResult {
  const { stopPct, trailPct, maxHours } = LEDGER_RULES.long;
  const E = row.entryPrice;
  const stop = E * (1 - stopPct / 100);
  // A late run entry keeps the board's trail line, which may sit above the entry.
  let peak = Math.max(E, typeof row.detail.peak === "number" ? row.detail.peak : E);
  let last: LedgerHourBar | null = null;
  for (const bar of bars) {
    const closeAt = bar.hourMs + HOUR_MS;
    // The bar that contains a mid-hour entry only counts with its close.
    const low = bar.hourMs >= row.entryAt ? bar.low ?? bar.close : bar.close;
    if (low <= stop) return { trade: closedTrade(row, closeAt, stop, "stop"), open: null };
    peak = Math.max(peak, bar.close);
    if (bar.close < peak * (1 - trailPct / 100)) return { trade: closedTrade(row, closeAt, bar.close, "trail"), open: null };
    if (closeAt - row.entryAt >= maxHours * HOUR_MS) return { trade: closedTrade(row, closeAt, bar.close, "time"), open: null };
    last = bar;
  }
  const mark = last?.close ?? E;
  return { trade: null, open: { markPct: pctChange(mark, E), exitLine: round(Math.max(stop, peak * (1 - trailPct / 100)), 8) } };
}

/** Short: stop on a close above the pump peak, out on a bounce off the lowest close since entry. */
function simulateShort(row: LedgerEntry, bars: readonly LedgerHourBar[]): SimResult {
  const { bouncePct, maxHours } = LEDGER_RULES.short;
  const E = row.entryPrice;
  const peak = typeof row.detail.peak === "number" ? row.detail.peak : Infinity;
  let low = E;
  let last: LedgerHourBar | null = null;
  for (const bar of bars) {
    const closeAt = bar.hourMs + HOUR_MS;
    if (bar.close > peak) return { trade: closedTrade(row, closeAt, bar.close, "peak"), open: null };
    low = Math.min(low, bar.close);
    if (bar.close > low * (1 + bouncePct / 100)) return { trade: closedTrade(row, closeAt, bar.close, "bounce"), open: null };
    if (closeAt - row.entryAt >= maxHours * HOUR_MS) return { trade: closedTrade(row, closeAt, bar.close, "time"), open: null };
    last = bar;
  }
  const mark = last?.close ?? E;
  return { trade: null, open: { markPct: -pctChange(mark, E), exitLine: round(Math.min(peak, low * (1 + bouncePct / 100)), 8) } };
}

/** Bars after the entry: every hourly bar that closes after `entryAt`, deduplicated, oldest first. */
function barsAfter(row: LedgerEntry, input: readonly LedgerHourBar[], nowMs: number) {
  const seen = new Set<number>();
  return [...input]
    .filter(bar => bar.hourMs + HOUR_MS > row.entryAt && bar.hourMs + HOUR_MS <= nowMs && bar.close > 0)
    .sort((a, b) => a.hourMs - b.hourMs)
    .filter(bar => (seen.has(bar.hourMs) ? false : (seen.add(bar.hourMs), true)));
}

/** Settle a 妖币雷达 entry from hourly bars. `done` once every horizon and the simulated trade are final. */
export function settleCryptoEntry(row: LedgerEntry, input: readonly LedgerHourBar[], nowMs: number) {
  const bars = barsAfter(row, input, nowMs);
  const E = row.entryPrice;
  const horizons: Record<string, LedgerMove> = {};
  let pending = false;
  const lastBarAt = bars.length ? bars.at(-1)!.hourMs + HOUR_MS : null;
  for (const h of CRYPTO_HORIZONS) {
    const due = row.entryAt + h.hours * HOUR_MS;
    const inside = bars.filter(bar => bar.hourMs + HOUR_MS <= due);
    // The close at the horizon, or the nearest earlier one within 3 hours when a bar is missing.
    const at = [...inside].reverse().find(bar => due - (bar.hourMs + HOUR_MS) <= 3 * HOUR_MS);
    if (!at || (lastBarAt ?? 0) < due) {
      if (nowMs - row.entryAt < LEDGER_RULES.giveUpMs) pending = true;
      horizons[h.key] = { pct: null, highPct: null, lowPct: null };
      continue;
    }
    let high = -Infinity, low = Infinity;
    for (const bar of inside) {
      const fullBar = bar.hourMs >= row.entryAt;
      high = Math.max(high, fullBar ? bar.high ?? bar.close : bar.close);
      low = Math.min(low, fullBar ? bar.low ?? bar.close : bar.close);
    }
    horizons[h.key] = { pct: pctChange(at.close, E), highPct: pctChange(high, E), lowPct: pctChange(low, E) };
  }
  const sim = row.kind === "runner_exit" ? simulateShort(row, bars) : simulateLong(row, bars);
  const previous = row.outcome?.trade;
  // Funding is fetched separately once the trade closes; keep what an earlier pass already filled in.
  const trade = sim.trade && previous && previous.exitAt === sim.trade.exitAt ? { ...sim.trade, fundingPct: previous.fundingPct, netPct: previous.netPct } : sim.trade;
  const gaveUp = nowMs - row.entryAt >= LEDGER_RULES.giveUpMs;
  const outcome: LedgerOutcome = {
    horizons, trade, open: trade ? null : sim.open, lastBarAt,
    incomplete: gaveUp && (!trade || Object.values(horizons).some(move => move.pct === null)) ? true : undefined,
    fundingAttempts: row.outcome?.fundingAttempts,
  };
  return { outcome, done: gaveUp || (!pending && trade !== null) };
}

/** Settle a US equities entry from hourly bars (session closes come from the NYSE calendar). */
export function settleEquityEntry(row: LedgerEntry, bars: readonly EquityBar[], nowMs: number) {
  const signalSession = row.kind === "equity_gap" || row.kind === "equity_offhours" ? usSessionOn(row.signalAt) : null;
  // Sessions from the signal's own session (gaps, off-hours) or the first one after the entry close.
  const fromMs = signalSession ? signalSession.close : row.entryAt + 1;
  const sessions = equitySessionPoints(bars, fromMs, nowMs).filter(s => s.close !== null && s.closeMs <= nowMs);
  const closeAt = (i: number) => sessions[i]?.close ?? null;
  const E = row.entryPrice;
  const horizons: Record<string, LedgerMove> = {};
  let trade: LedgerTrade | null = null;
  let open: SimResult["open"] = null;
  const nth = (key: string, n: number) => {
    const close = closeAt(n - 1);
    horizons[key] = { pct: close === null ? null : pctChange(close, E) };
  };
  if (row.kind === "equity_breakdown") {
    nth("s1", 1); nth("s3", 3); nth("s5", 5);
    const peak = typeof row.detail.peak === "number" ? row.detail.peak : Infinity;
    const { bouncePct, maxSessions } = LEDGER_RULES.breakdown;
    let low = E;
    for (let i = 0; i < sessions.length && !trade; i++) {
      const c = sessions[i].close!;
      low = Math.min(low, c);
      if (c > peak) trade = closedTrade(row, sessions[i].closeMs, c, "peak");
      else if (c > low * (1 + bouncePct / 100)) trade = closedTrade(row, sessions[i].closeMs, c, "bounce");
      else if (i + 1 >= maxSessions) trade = closedTrade(row, sessions[i].closeMs, c, "time");
    }
    if (!trade) {
      const mark = sessions.at(-1)?.close ?? E;
      open = { markPct: -pctChange(mark, E), exitLine: round(Math.min(peak, low * (1 + bouncePct / 100)), 8) };
    }
    const previous = row.outcome?.trade;
    if (trade && previous && previous.exitAt === trade.exitAt) trade = { ...trade, fundingPct: previous.fundingPct, netPct: previous.netPct };
  } else if (row.kind === "equity_strong") {
    nth("s5", 5); nth("s10", 10);
  } else {
    // The signal's own session first: rest of the day from the entry, then the next session close to close.
    const own = sessions[0]?.key === signalSession?.key ? sessions[0] : null;
    const ownClose = own?.close ?? null;
    const dayKey = row.kind === "equity_gap" ? "day" : "session";
    horizons[dayKey] = { pct: ownClose === null ? null : pctChange(ownClose, E) };
    const next = own ? sessions[1]?.close ?? null : null;
    horizons.next = { pct: next === null || ownClose === null ? null : pctChange(next, ownClose) };
  }
  const gaveUp = nowMs - row.entryAt >= LEDGER_RULES.giveUpMs;
  const horizonsDone = Object.values(horizons).every(move => move.pct !== null);
  const tradeDone = row.kind !== "equity_breakdown" || trade !== null;
  const outcome: LedgerOutcome = {
    horizons, trade, open, lastBarAt: sessions.at(-1)?.closeMs ?? null,
    incomplete: gaveUp && !(horizonsDone && tradeDone) ? true : undefined,
    fundingAttempts: row.outcome?.fundingAttempts,
  };
  return { outcome, done: gaveUp || (horizonsDone && tradeDone) };
}

/** Funding paid by the position over (entryAt, exitAt], in percent of notional; negative when received. */
export function fundingCostPct(direction: LedgerDirection, rows: readonly { fundingTime: number; fundingRate: number }[], entryAt: number, exitAt: number) {
  let sum = 0;
  for (const row of rows) if (row.fundingTime > entryAt && row.fundingTime <= exitAt && Number.isFinite(row.fundingRate)) sum += row.fundingRate;
  return round((direction === "long" ? 1 : -1) * 100 * sum);
}

export function withFunding(trade: LedgerTrade, fundingPct: number | null): LedgerTrade {
  return { ...trade, fundingPct, netPct: fundingPct === null ? null : round(trade.grossPct - trade.feePct - fundingPct) };
}

/** A settled trade needs funding unless it was already filled in or the attempts ran out. */
export function needsFunding(row: LedgerEntry) {
  const trade = row.outcome?.trade;
  return Boolean(trade && trade.fundingPct === null && (row.outcome?.fundingAttempts ?? 0) < LEDGER_RULES.fundingAttempts);
}

// ---------------------------------------------------------------------------------------------------------
// Scorecard

export type ScorecardStatus = "ok" | "weak" | "failing" | "insufficient" | "observe";

export type ScorecardBacktest = {
  period: string;
  trades?: number; winRatePct?: number; meanPct?: number; profitFactor?: number;
  /** Average raw price change per horizon in the backtest bucket. */
  horizons?: Record<string, number>;
  note: string;
};

export type ScorecardHorizon = {
  key: string; label: string;
  /** "all" or "compare" (only moves at least as large as the backtest bucket). */
  subset: "all" | "compare";
  n: number; meanPct: number | null; medianPct: number | null;
  /** Share that moved in the signal's direction. */
  hitPct: number | null;
};

export type ScorecardTradeStats = {
  n: number; winRatePct: number; meanGrossPct: number; meanNetPct: number | null; netN: number;
  profitFactor: number | null; profitFactorNet: number | null; medianHoldHours: number;
};

export type ScorecardGroup = {
  key: string; market: LedgerMarket; label: string; direction: LedgerDirection; mode: "trade" | "observe"; rule: string;
  counts: {
    total: number; open: number; settled: number; late: number;
    /** Simulated-trade kinds only: on-time signals whose trade is still running (not closed, not ended for missing data). */
    tradeOpen?: number;
  };
  trade: ScorecardTradeStats | null;
  horizons: ScorecardHorizon[];
  backtest: ScorecardBacktest | null;
  status: ScorecardStatus;
  compareLabel?: string;
};

type GroupDef = {
  key: string; label: string; kind: LedgerKind; variant?: string; direction: LedgerDirection; mode: "trade" | "observe"; rule: string;
  backtest: ScorecardBacktest | null; compare?: { label: string; test: (row: LedgerEntry) => boolean };
};

const RB = RUNNER_BACKTEST;
const longRule = `收盘进场，-${LEDGER_RULES.long.stopPct}% 硬止损（小时最低价），小时收盘跌破进场后最高收盘 ×${1 - LEDGER_RULES.long.trailPct / 100} 离场，最多 14 天`;
const shortRule = `收盘做空，收盘站上前高止损，从最低收盘反弹 ${LEDGER_RULES.short.bouncePct}% 离场，最多 14 天`;

// Kinds settled as a simulated trade (the rest only record moves over fixed horizons).
const SIMULATED_KINDS = new Set<LedgerKind>(["runner_run", "runner_watch", "runner_exit", "runner_early", "equity_breakdown"]);

export const SCORECARD_GROUPS: readonly GroupDef[] = [
  // Display copy across the UI marks all 5 crypto signals as observe-only, separate from scorecard alerting.
  // 庄撤退 · 强 keeps mode: "trade" so its status light, sample progress bar, and failing Web Push stay active.
  { key: "run", label: "主升", kind: "runner_run", direction: "long", mode: "observe", rule: longRule,
    backtest: { period: RB.period, trades: RB.run.trades, winRatePct: RB.run.winRatePct, meanPct: RB.run.meanPct, profitFactor: RB.run.profitFactor, note: "7 天 ≥+50% 且贴近高点；517 币全期接近打平（盈亏比 1.03），只作阶段观察" } },
  { key: "exitStrong", label: "庄撤退 · 强", kind: "runner_exit", variant: "strong", direction: "short", mode: "trade", rule: shortRule,
    backtest: { period: RB.period, trades: RB.exitStrong.trades, winRatePct: RB.exitStrong.winRatePct, meanPct: RB.exitStrong.meanPct, profitFactor: RB.exitStrong.profitFactor, note: `前期涨幅 ≥${RUNNER_RULES.exitStrongPumpPct}%；2026-09–11 验证 91 笔胜率 49%、盈亏比 1.56` } },
  { key: "exitMedium", label: "庄撤退 · 中", kind: "runner_exit", variant: "medium", direction: "short", mode: "observe", rule: shortRule,
    backtest: { period: RB.period, trades: RB.exitMedium.trades, winRatePct: RB.exitMedium.winRatePct, meanPct: RB.exitMedium.meanPct, profitFactor: RB.exitMedium.profitFactor, note: "回测未显示正期望" } },
  { key: "watch", label: "启动观察", kind: "runner_watch", direction: "long", mode: "observe", rule: longRule,
    backtest: { period: RB.period, trades: RB.staircase.trades, winRatePct: RB.staircase.winRatePct, meanPct: RB.staircase.meanPct, profitFactor: RB.staircase.profitFactor, note: "回测「三日阶梯」同口径" } },
  { key: "early", label: "起涨点（试运行）", kind: "runner_early", direction: "long", mode: "observe", rule: longRule,
    backtest: { period: RB.period, trades: RB.early.full.trades, profitFactor: RB.early.full.profitFactor, note: "已扣 0.2% 往返费用；仅保留 34% 样本，未验证实盘，不亮灯" } },
  // US equities left the review on 2026-12-08: the board watches an AI list and is not scored. Old equity_* rows
  // stay in the ledger but are neither settled nor shown (docs/signal-scorecard.md).
];

// Fingerprint of everything a release can change in the groups (labels, modes, rules, backtest numbers) plus the
// fee. The worker rebuilds a stored snapshot whose fingerprint differs, so a release shows its numbers on the next
// five-minute cycle instead of after the next hour of bars.
export const SCORECARD_DEFINITIONS = (() => {
  const text = JSON.stringify([LEDGER_RULE_VERSION, LEDGER_RULES.feePct, LEDGER_RULES.minTrades,
    SCORECARD_GROUPS.map(({ key, label, mode, rule, direction, backtest }) => [key, label, mode, rule, direction, backtest])]);
  let hash = 0x811c9dc5; // FNV-1a, 32-bit
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
})();

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, 2);
}
const mean = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, 2) : null);

function profitFactor(values: number[]) {
  const wins = values.filter(v => v > 0).reduce((a, b) => a + b, 0);
  const losses = -values.filter(v => v <= 0).reduce((a, b) => a + b, 0);
  if (!values.length) return null;
  if (losses === 0) return wins > 0 ? Infinity : null;
  return round(wins / losses, 2);
}

function tradeStats(rows: LedgerEntry[]): ScorecardTradeStats | null {
  const trades = rows.map(row => row.outcome?.trade).filter((trade): trade is LedgerTrade => Boolean(trade));
  if (!trades.length) return null;
  const gross = trades.map(trade => trade.grossPct);
  const net = trades.map(trade => trade.netPct).filter((value): value is number => value !== null);
  return {
    n: trades.length,
    winRatePct: round(100 * gross.filter(v => v > 0).length / gross.length, 1),
    meanGrossPct: mean(gross)!,
    meanNetPct: mean(net), netN: net.length,
    profitFactor: profitFactor(gross), profitFactorNet: net.length ? profitFactor(net) : null,
    medianHoldHours: median(trades.map(trade => trade.holdHours))!,
  };
}

function horizonRows(def: GroupDef, rows: LedgerEntry[]): ScorecardHorizon[] {
  const keys: readonly { key: string; label: string }[] = def.kind.startsWith("runner_")
    ? CRYPTO_HORIZONS : EQUITY_HORIZONS[def.kind as keyof typeof EQUITY_HORIZONS];
  const sign = def.direction === "long" ? 1 : -1;
  const build = (subset: "all" | "compare", members: LedgerEntry[]) => keys.map(({ key, label }) => {
    // Gaps and off-hours "next" are close to close on the following session, not from the entry.
    const values = members.map(row => row.outcome?.horizons[key]?.pct).filter((v): v is number => typeof v === "number");
    return {
      key, label, subset, n: values.length, meanPct: mean(values), medianPct: median(values),
      hitPct: values.length ? round(100 * values.filter(v => sign * v > 0).length / values.length, 1) : null,
    };
  });
  const out = build("all", rows);
  if (def.compare) out.push(...build("compare", rows.filter(def.compare.test)));
  return out;
}

function statusFor(def: GroupDef, trade: ScorecardTradeStats | null): ScorecardStatus {
  const bt = def.backtest;
  if (def.mode !== "trade" || !bt?.profitFactor || bt.winRatePct === undefined) return "observe";
  if (!trade || trade.n < LEDGER_RULES.minTrades) return "insufficient";
  if (trade.profitFactor !== null && trade.profitFactor < 1) return "failing";
  // One-sided test against the backtest win rate at about 95% confidence.
  const p = bt.winRatePct / 100;
  const z = (trade.winRatePct / 100 - p) / Math.sqrt((p * (1 - p)) / trade.n);
  return z < -1.645 ? "weak" : "ok";
}

/** Scorecard groups from ledger rows. Late entries are counted but kept out of the statistics. */
export function summarizeLedger(rows: readonly LedgerEntry[], sinceMs = -Infinity): ScorecardGroup[] {
  return SCORECARD_GROUPS.map(def => {
    const members = rows.filter(row => row.kind === def.kind && (def.variant === undefined || row.variant === def.variant) && row.signalAt >= sinceMs);
    const onTime = members.filter(row => !row.late);
    const settled = onTime.filter(row => row.status === "settled" || row.outcome?.trade);
    const trade = SIMULATED_KINDS.has(def.kind) ? tradeStats(settled) : null;
    return {
      key: def.key, market: def.kind.startsWith("runner_") ? "crypto" : "equities", label: def.label, direction: def.direction,
      mode: def.mode, rule: def.rule,
      counts: {
        total: members.length, open: members.filter(row => row.status === "open").length,
        settled: members.filter(row => row.status === "settled").length, late: members.filter(row => row.late).length,
        ...(SIMULATED_KINDS.has(def.kind) ? { tradeOpen: onTime.filter(row => row.status === "open" && !row.outcome?.trade).length } : {}),
      },
      trade, horizons: horizonRows(def, onTime), backtest: def.backtest, status: statusFor(def, trade),
      compareLabel: def.compare?.label,
    } satisfies ScorecardGroup;
  });
}

export const SCORECARD_RECENT_LIMIT = 150;
export const SCORECARD_WINDOW_MS = 30 * DAY_MS;

export type ScorecardEntryView = Pick<LedgerEntry,
  "id" | "kind" | "market" | "symbol" | "direction" | "variant" | "signalAt" | "seenAt" | "entryAt" | "entryPrice" | "seenPrice" | "late" | "status"> & {
  trade: LedgerTrade | null;
  open: LedgerOutcome["open"] | null;
  horizons: Record<string, number | null>;
  incomplete: boolean;
};

export type ScorecardSnapshot = {
  computedAt: string;
  /** SCORECARD_DEFINITIONS when built; missing in snapshots written before it existed. */
  definitions?: string;
  startedAt: number;
  feePct: number;
  minTrades: number;
  total: number;
  groups: { all: ScorecardGroup[]; recent: ScorecardGroup[] };
  entries: ScorecardEntryView[];
};

/** The page payload, built by the worker once per hour so the web process never scans the whole ledger. */
export function buildScorecardSnapshot(input: readonly LedgerEntry[], nowMs: number, startedAt: number): ScorecardSnapshot {
  const rows = input.filter(row => row.market === "crypto");
  const sorted = [...rows].sort((a, b) => b.signalAt - a.signalAt || a.id.localeCompare(b.id));
  return {
    computedAt: new Date(nowMs).toISOString(), definitions: SCORECARD_DEFINITIONS, startedAt, feePct: LEDGER_RULES.feePct, minTrades: LEDGER_RULES.minTrades, total: rows.length,
    groups: { all: summarizeLedger(sorted), recent: summarizeLedger(sorted, nowMs - SCORECARD_WINDOW_MS) },
    entries: recentEntries(sorted),
  };
}

/** The newest ledger rows as the page lists them (rows sorted newest first). */
function recentEntries(sorted: readonly LedgerEntry[]): ScorecardEntryView[] {
  return sorted.slice(0, SCORECARD_RECENT_LIMIT).map(row => ({
    id: row.id, kind: row.kind, market: row.market, symbol: row.symbol, direction: row.direction, variant: row.variant,
    signalAt: row.signalAt, seenAt: row.seenAt, entryAt: row.entryAt, entryPrice: row.entryPrice, seenPrice: row.seenPrice,
    late: row.late, status: row.status, trade: row.outcome?.trade ?? null, open: row.outcome?.open ?? null,
    horizons: Object.fromEntries(Object.entries(row.outcome?.horizons ?? {}).map(([key, move]) => [key, move.pct])),
    incomplete: Boolean(row.outcome?.incomplete),
  }));
}

/** Live scorecard summaries the boards show next to their backtest numbers. */
export function boardScorecard(snapshot: ScorecardSnapshot | null, keys: readonly string[]) {
  const out: Record<
    string,
    | {
        n: number;
        winRatePct: number | null;
        profitFactor: number | null;
        meanNetPct: number | null;
        netN: number;
        profitFactorNet: number | null;
        status: ScorecardStatus;
      }
    | undefined
  > = {};
  for (const group of snapshot?.groups.all ?? []) {
    if (!keys.includes(group.key)) continue;
    out[group.key] = {
      n: group.trade?.n ?? 0,
      winRatePct: group.trade?.winRatePct ?? null,
      profitFactor: group.trade?.profitFactor === Infinity ? null : group.trade?.profitFactor ?? null,
      meanNetPct: group.trade?.meanNetPct ?? null,
      netN: group.trade?.netN ?? 0,
      profitFactorNet: group.trade?.profitFactorNet === Infinity ? null : group.trade?.profitFactorNet ?? null,
      status: group.status,
    };
  }
  return out;
}

/**
 * A stored snapshot without US equities. Snapshots written before 2026-12-08 still carry equity groups and
 * entries until the worker rebuilds them; every reader (page, API, header, push revalidation) goes through this.
 */
export function cryptoScorecard(snapshot: ScorecardSnapshot | null, cryptoRows?: () => readonly LedgerEntry[]): ScorecardSnapshot | null {
  if (!snapshot) return null;
  const crypto = (groups: ScorecardGroup[]) => groups.filter(group => group.market === "crypto");
  const all = crypto(snapshot.groups.all);
  if (all.length === snapshot.groups.all.length && snapshot.entries.every(entry => entry.market === "crypto")) return snapshot;
  return {
    ...snapshot,
    // Each row belongs to exactly one group, so the crypto groups' totals are the crypto row count.
    total: all.reduce((sum, group) => sum + group.counts.total, 0),
    groups: { all, recent: crypto(snapshot.groups.recent) },
    // The old list was cut at 150 before US rows were dropped; refill it from the ledger so no crypto row goes missing.
    entries: cryptoRows
      ? recentEntries([...cryptoRows()].sort((a, b) => b.signalAt - a.signalAt || a.id.localeCompare(b.id)))
      : snapshot.entries.filter(entry => entry.market === "crypto"),
  };
}

/** Group keys that may still raise a failing push (US equities left on 2026-12-08). */
export const SCORECARD_PUSH_KEYS: ReadonlySet<string> = new Set(SCORECARD_GROUPS.filter(group => group.mode === "trade").map(group => group.key));

export const SCORECARD_PUSH_REPEAT_MS = 7 * DAY_MS;
const SCORECARD_PUSH_TTL_MS = 24 * HOUR_MS;

/**
 * A push when a trade signal's light turns red (盈亏比 < 1 after enough trades): once per change, at most
 * once a week per signal. Nothing is sent from the first snapshot, so a release never pushes old states.
 */
export function scorecardStatusPushes(previous: ScorecardSnapshot | null, next: ScorecardSnapshot, nowMs: number,
  lastPushedAt: (key: string) => number | null): Array<{ key: string; event: PushEvent }> {
  if (!previous) return [];
  const before = new Map(previous.groups.all.map(group => [group.key, group.status]));
  const out: Array<{ key: string; event: PushEvent }> = [];
  for (const group of next.groups.all) {
    if (group.status !== "failing" || before.get(group.key) === "failing" || !group.trade || !SCORECARD_PUSH_KEYS.has(group.key)) continue;
    const last = lastPushedAt(group.key);
    if (last !== null && nowMs - last < SCORECARD_PUSH_REPEAT_MS) continue;
    const t = group.trade, bt = group.backtest;
    const at = new Date(nowMs).toISOString();
    out.push({ key: group.key, event: {
      id: `scorecard:${group.key}:failing:${nowMs}`,
      source: "signals",
      // One episode per push: Web Push skips a stage it already delivered for the same episode on a device,
      // so a shared id would silence the next red light for this group.
      episodeId: `scorecard:${group.key}:${nowMs}`,
      stage: "scorecard_status",
      priority: 0,
      title: `记分卡：${group.label} 可能失效`,
      body: `实盘 ${t.n} 笔，胜率 ${Math.round(t.winRatePct)}%，盈亏比 ${t.profitFactor ?? "—"}；回测胜率 ${bt?.winRatePct ?? "—"}%，盈亏比 ${bt?.profitFactor ?? "—"}。规则可能已不适合当前行情。`,
      target: "/review",
      occurredAt: at,
      expiresAt: new Date(nowMs + SCORECARD_PUSH_TTL_MS).toISOString(),
      sourcePublishedAt: at,
      ruleVersion: LEDGER_RULE_VERSION,
      evidence: [`group=${group.key}`, `trades=${t.n}`, `winRatePct=${t.winRatePct}`, `profitFactor=${t.profitFactor}`],
    } });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Storage (signals.sqlite)

type Row = Record<string, unknown>;
type TriggerRecorder = (id: string, kind: string, symbol: string, ruleVersion: string, occurredAt: string, payload: object) => unknown;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function rowToEntry(row: Row): LedgerEntry {
  return {
    id: String(row.id), kind: String(row.kind) as LedgerKind, market: String(row.market) as LedgerMarket, symbol: String(row.symbol),
    direction: String(row.direction) as LedgerDirection, variant: row.variant === null ? null : String(row.variant),
    signalAt: Number(row.signal_at), seenAt: Number(row.seen_at), entryAt: Number(row.entry_at), entryPrice: Number(row.entry_price),
    seenPrice: row.seen_price === null ? null : Number(row.seen_price), late: Number(row.late) === 1,
    detail: parseJson<LedgerDetail>(row.detail_json, {}), status: String(row.status) === "settled" ? "settled" : "open",
    outcome: parseJson<LedgerOutcome | null>(row.outcome_json, null),
  };
}

export function createSignalLedgerRepo(db: DatabaseSync, recordTrigger?: TriggerRecorder) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_ledger (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      variant TEXT,
      rule_version TEXT NOT NULL,
      signal_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      entry_at INTEGER NOT NULL,
      entry_price REAL NOT NULL,
      seen_price REAL,
      late INTEGER NOT NULL DEFAULT 0,
      detail_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      outcome_json TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_signal_ledger_open ON signal_ledger(status, market, entry_at);
    CREATE INDEX IF NOT EXISTS idx_signal_ledger_symbol ON signal_ledger(kind, symbol, signal_at);
    CREATE INDEX IF NOT EXISTS idx_signal_ledger_time ON signal_ledger(signal_at);
    CREATE TABLE IF NOT EXISTS signal_ledger_meta (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS signal_scorecard_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), computed_at TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS signal_scorecard_push (group_key TEXT PRIMARY KEY, pushed_at INTEGER NOT NULL);
  `);
  // The first open after release fixes the start; signals that triggered earlier are never recorded.
  db.prepare("INSERT OR IGNORE INTO signal_ledger_meta(id, started_at) VALUES (1, ?)").run(Date.now());

  return {
    startedAt() {
      const row = db.prepare("SELECT started_at FROM signal_ledger_meta WHERE id=1").get() as Row | undefined;
      return Number(row?.started_at ?? Date.now());
    },
    setStartedAt(ms: number) {
      db.prepare("UPDATE signal_ledger_meta SET started_at=? WHERE id=1").run(ms);
    },
    latestSignalAt(kind: LedgerKind, symbol: string) {
      const row = db.prepare("SELECT MAX(signal_at) AS at FROM signal_ledger WHERE kind=? AND symbol=?").get(kind, symbol) as Row;
      return row?.at === null || row?.at === undefined ? null : Number(row.at);
    },
    /** Inserts new entries (with their trigger snapshot) in one transaction; returns how many were new. */
    record(entries: readonly LedgerEntry[] | (() => readonly LedgerEntry[]), nowMs: number) {
      if (typeof entries !== "function" && !entries.length) return 0;
      const insert = db.prepare(`INSERT OR IGNORE INTO signal_ledger
        (id,kind,market,symbol,direction,variant,rule_version,signal_at,seen_at,entry_at,entry_price,seen_price,late,detail_json,status,outcome_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',NULL,?)`);
      db.exec("BEGIN IMMEDIATE;");
      try {
        let added = 0;
        for (const e of typeof entries === "function" ? entries() : entries) {
          const result = insert.run(e.id, e.kind, e.market, e.symbol, e.direction, e.variant, LEDGER_RULE_VERSION, e.signalAt, e.seenAt,
            e.entryAt, e.entryPrice, e.seenPrice, e.late ? 1 : 0, JSON.stringify(e.detail), nowMs);
          if (!Number(result.changes)) continue;
          added++;
          recordTrigger?.(`ledger:${e.id}`, `ledger_${e.kind}`, e.symbol, LEDGER_RULE_VERSION, new Date(e.signalAt).toISOString(), {
            direction: e.direction, variant: e.variant, entryAt: e.entryAt, entryPrice: e.entryPrice, seenPrice: e.seenPrice, late: e.late, detail: e.detail,
          });
        }
        db.exec("COMMIT;");
        return added;
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }
    },
    listEarly() {
      return (db.prepare(`SELECT * FROM signal_ledger WHERE kind = 'runner_early' ORDER BY signal_at DESC`).all() as Row[]).map(rowToEntry);
    },
    listOpen(market: LedgerMarket, limit = 500) {
      return (db.prepare("SELECT * FROM signal_ledger WHERE status='open' AND market=? ORDER BY entry_at LIMIT ?").all(market, limit) as Row[]).map(rowToEntry);
    },
    /** Settled rows whose trade still needs funding. */
    listNeedingFunding(limit = 20) {
      return (db.prepare("SELECT * FROM signal_ledger WHERE status='settled' AND outcome_json LIKE '%\"fundingPct\":null%' ORDER BY entry_at LIMIT ?").all(limit) as Row[])
        .map(rowToEntry).filter(needsFunding);
    },
    save(row: LedgerEntry, nowMs: number) {
      db.prepare("UPDATE signal_ledger SET status=?, outcome_json=?, updated_at=? WHERE id=?")
        .run(row.status, row.outcome ? JSON.stringify(row.outcome) : null, nowMs, row.id);
    },
    list(sinceMs = 0) {
      return (db.prepare("SELECT * FROM signal_ledger WHERE signal_at>=? ORDER BY signal_at DESC").all(sinceMs) as Row[]).map(rowToEntry);
    },
    writeScorecard(snapshot: ScorecardSnapshot) {
      // JSON cannot hold Infinity (a group without a losing trade); store it as null.
      const json = JSON.stringify(snapshot, (_key, value) => (value === Infinity ? null : value));
      db.prepare(`INSERT INTO signal_scorecard_snapshot(id, computed_at, json) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET computed_at=excluded.computed_at, json=excluded.json`).run(snapshot.computedAt, json);
    },
    lastStatusPushAt(key: string) {
      const row = db.prepare("SELECT pushed_at FROM signal_scorecard_push WHERE group_key=?").get(key) as Row | undefined;
      return row ? Number(row.pushed_at) : null;
    },
    markStatusPush(key: string, ms: number) {
      db.prepare(`INSERT INTO signal_scorecard_push(group_key, pushed_at) VALUES (?, ?)
        ON CONFLICT(group_key) DO UPDATE SET pushed_at=excluded.pushed_at`).run(key, ms);
    },
    readScorecard(): ScorecardSnapshot | null {
      const row = db.prepare("SELECT json FROM signal_scorecard_snapshot WHERE id=1").get() as Row | undefined;
      return cryptoScorecard(row ? parseJson<ScorecardSnapshot | null>(row.json, null) : null,
        () => (db.prepare("SELECT * FROM signal_ledger WHERE market='crypto' ORDER BY signal_at DESC LIMIT ?").all(SCORECARD_RECENT_LIMIT) as Row[]).map(rowToEntry));
    },
  };
}

export type SignalLedgerRepo = ReturnType<typeof createSignalLedgerRepo>;
