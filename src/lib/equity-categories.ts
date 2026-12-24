// The board's 「分类涨跌」 tiles, from the view's movers and Asian rows (all changes from 00:00 SGT). Pure and browser-safe.
import { LEVERAGED, STANDALONE_LEVERAGED, UNFOLDED_LEVERAGED } from "./market-equities.ts";
import { WATCH_CATEGORIES, watchInfo, type WatchCategory } from "./equity-watchlist.ts";

type Mover = { symbol: string; price: number; changePct: number | null; sessionVolume: number };
type AsiaRow = { symbol: string; dayPct: number | null };

export type CategoryStat = {
  category: WatchCategory; n: number; up: number; down: number; changePct: number | null;
  leader: Mover | null; laggard: Mover | null; asiaPct: number | null;
};

/**
 * Per-category move today (from 00:00 SGT) of the listed US names, weighted by the last regular session's
 * volume (a plain mean when no volume is known). Asian contracts are averaged apart, on the same daily change.
 */
export function categoryStats(movers: readonly Mover[], asia: readonly AsiaRow[]): CategoryStat[] {
  return WATCH_CATEGORIES.flatMap(category => {
    const rows = movers.filter(m => watchInfo(m.symbol).category === category);
    // Standalone leveraged products stay on the ranking list, but never enter category averages,
    // up/down counts, or leader/laggard.
    const statsRows = rows.filter(m => !STANDALONE_LEVERAGED.has(m.symbol));
    // A category shows whenever it has a name, even with no quote yet, so every row stays filterable.
    const inAsia = asia.filter(a => watchInfo(a.symbol).category === category);
    const asiaRows = inAsia.filter(a => a.dayPct !== null);
    if (!rows.length && !inAsia.length) return [];
    const live = statsRows.filter(m => m.changePct !== null).sort((a, b) => b.changePct! - a.changePct!);
    const weight = live.reduce((sum, m) => sum + m.sessionVolume, 0);
    const changePct = !live.length ? null : weight > 0
      ? live.reduce((sum, m) => sum + m.changePct! * m.sessionVolume, 0) / weight
      : live.reduce((sum, m) => sum + m.changePct!, 0) / live.length;
    return [{
      category, n: statsRows.length + inAsia.length, changePct,
      up: live.filter(m => m.changePct! > 0).length, down: live.filter(m => m.changePct! < 0).length,
      // Only a rising name leads and only a falling one lags.
      leader: live[0] && live[0].changePct! > 0 ? live[0] : null,
      laggard: live.length && live.at(-1)!.changePct! < 0 ? live.at(-1)! : null,
      asiaPct: asiaRows.length ? asiaRows.reduce((sum, a) => sum + a.dayPct!, 0) / asiaRows.length : null,
    }];
  });
}


/**
 * Each listed US name's change today, from 00:00 SGT (src/lib/sgt-day.ts) like every displayed change on the
 * site — not from the last regular close. The quote carries `dayPct`, null until today's open is known (the
 * name then shows its last close and no change). Weighted by the last regular session's volume.
 */
export function equityMovers(states: ReadonlyArray<{ symbol: string; lastClose: number; sessionVolume: number; regularVolume?: number }>,
  quotes: ReadonlyMap<string, { price: number; dayPct: number | null }>) {
  return states.flatMap(s => {
    if (s.symbol in LEVERAGED || UNFOLDED_LEVERAGED.has(s.symbol)) return [];
    const quote = quotes.get(s.symbol);
    const live = quote && Number.isFinite(quote.price) && quote.price > 0 ? quote : null;
    return [{ symbol: s.symbol, price: live?.price ?? s.lastClose, changePct: live?.dayPct ?? null,
      sessionVolume: s.regularVolume ?? s.sessionVolume }];
  });
}
