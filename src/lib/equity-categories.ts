// The board's 「分类涨跌」 tiles, from the view's movers and Asian 24h rows. Pure and browser-safe.
import { LEVERAGED } from "./market-equities.ts";
import { WATCH_CATEGORIES, watchInfo, type WatchCategory } from "./equity-watchlist.ts";

type Mover = { symbol: string; price: number; changePct: number | null; sessionVolume: number };
type AsiaRow = { symbol: string; pct24h: number | null };

export type CategoryStat = {
  category: WatchCategory; n: number; up: number; down: number; changePct: number | null;
  leader: Mover | null; laggard: Mover | null; asiaPct: number | null;
};

/**
 * Per-category move of the listed US names against their last regular close, weighted by the last session's
 * volume (a plain mean when no volume is known). Asian 24h contracts are averaged apart, on their 24h change.
 */
export function categoryStats(movers: readonly Mover[], asia: readonly AsiaRow[]): CategoryStat[] {
  return WATCH_CATEGORIES.flatMap(category => {
    const rows = movers.filter(m => watchInfo(m.symbol).category === category);
    // A category shows whenever it has a name, even with no quote yet, so every row stays filterable.
    const inAsia = asia.filter(a => watchInfo(a.symbol).category === category);
    const asiaRows = inAsia.filter(a => a.pct24h !== null);
    if (!rows.length && !inAsia.length) return [];
    const live = rows.filter(m => m.changePct !== null).sort((a, b) => b.changePct! - a.changePct!);
    const weight = live.reduce((sum, m) => sum + m.sessionVolume, 0);
    const changePct = !live.length ? null : weight > 0
      ? live.reduce((sum, m) => sum + m.changePct! * m.sessionVolume, 0) / weight
      : live.reduce((sum, m) => sum + m.changePct!, 0) / live.length;
    return [{
      category, n: rows.length + inAsia.length, changePct,
      up: live.filter(m => m.changePct! > 0).length, down: live.filter(m => m.changePct! < 0).length,
      // Only a rising name leads and only a falling one lags.
      leader: live[0] && live[0].changePct! > 0 ? live[0] : null,
      laggard: live.length && live.at(-1)!.changePct! < 0 ? live.at(-1)! : null,
      asiaPct: asiaRows.length ? asiaRows.reduce((sum, a) => sum + a.pct24h!, 0) / asiaRows.length : null,
    }];
  });
}


/**
 * Each listed name against the last regular close: in the night, pre-market and regular phases that is the
 * previous session, after the close (post, pause, weekend) today's. A symbol whose snapshot has not caught up
 * with that session (a missing close, or the hour just after the close) is left out rather than measured
 * against an older close.
 */
export function equityMovers(states: ReadonlyArray<{ symbol: string; lastSession: string; lastClose: number; sessionVolume: number; regularVolume?: number }>,
  quotes: ReadonlyMap<string, { price: number }>, lastClosedKey: string) {
  return states.flatMap(s => {
    if (s.symbol in LEVERAGED || s.lastSession !== lastClosedKey) return [];
    const price = quotes.get(s.symbol)?.price;
    const live = price !== undefined && Number.isFinite(price) && price > 0 ? price : null;
    return [{ symbol: s.symbol, price: live ?? s.lastClose, changePct: live === null ? null : 100 * (live / s.lastClose - 1),
      sessionVolume: s.regularVolume ?? s.sessionVolume }];
  });
}

