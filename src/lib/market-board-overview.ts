// Pure summaries behind the alerts board overview (KPI strip, movers ranking,
// level badges). Inputs are structural so this module stays free of React and
// can be unit-tested directly.

export type SignalGrade = "S" | "A" | "B";

/** Alert levels run 1–3 (3 strongest); the board shows them as S / A / B. */
export function signalGrade(level: number | null | undefined): SignalGrade | null {
  if (level == null || !Number.isFinite(level) || level < 1) return null;
  if (level >= 3) return "S";
  if (level >= 2) return "A";
  return "B";
}

type SummaryEvent = { type: string; side?: string | null; level?: number | null };
type SummaryRow = { focus: { kind: string; event?: SummaryEvent } };

export type BoardSummary = {
  total: number;
  special: number;
  up: number;
  down: number;
  squeeze: number;
  startup: number;
  weakening: number;
  grades: Record<SignalGrade, number>;
};

export function summarizeBoardRows(rows: readonly SummaryRow[]): BoardSummary {
  const summary: BoardSummary = {
    total: rows.length, special: 0, up: 0, down: 0, squeeze: 0, startup: 0, weakening: 0,
    grades: { S: 0, A: 0, B: 0 },
  };
  for (const row of rows) {
    const focus = row.focus;
    if (focus.kind === "startup") summary.startup++;
    else if (focus.kind === "weakening") summary.weakening++;
    else if (focus.kind === "special" && focus.event) {
      summary.special++;
      const event = focus.event;
      if (event.type === "short_squeeze") summary.squeeze++;
      else if (event.side === "SHORT") summary.down++;
      else summary.up++;
      const grade = signalGrade(event.level);
      if (grade) summary.grades[grade]++;
    }
  }
  return summary;
}

type HorizonStats = { wins: number; settled: number };
type WinRateRow = { horizons: Record<string, HorizonStats> };

/** Pools every focus signal's settled outcomes at one horizon into a single hit rate. */
export function aggregateWinRate(rows: readonly WinRateRow[], horizon: string) {
  let wins = 0;
  let settled = 0;
  for (const row of rows) {
    const stats = row.horizons[horizon];
    if (!stats) continue;
    wins += stats.wins;
    settled += stats.settled;
  }
  return { wins, settled, rate: settled > 0 ? wins / settled : null };
}

type MoverTicker = { symbol: string; price: number; pct24h: number | null };

/** Largest absolute 24h moves among the board's eligible symbols, strongest first. */
export function rankMovers<T extends MoverTicker>(tickers: readonly T[], eligible: readonly string[], limit = 8): T[] {
  const allowed = new Set(eligible);
  return tickers
    .filter(ticker => allowed.has(ticker.symbol) && ticker.pct24h != null && Number.isFinite(ticker.pct24h))
    .sort((a, b) => Math.abs(b.pct24h as number) - Math.abs(a.pct24h as number) || a.symbol.localeCompare(b.symbol))
    .slice(0, limit);
}
