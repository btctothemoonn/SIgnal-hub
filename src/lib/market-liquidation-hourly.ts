import type { DatabaseSync } from "node:sqlite";

// Liquidations from Binance's !forceOrder@arr stream are stored per minute and kept 30 days
// (market_liquidation_minutes, market-alerts-retention.ts). Before the minutes are pruned, each
// finished hour is rolled up here and kept for long-term research: the runner board's
// liquidation hypothesis (research/runner-derivatives) needs months of history that the
// public archive no longer provides. The stream sends at most one order per symbol per
// second, so the sums are a lower bound, not the full liquidated volume.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
// Minutes are written as orders arrive; wait this long after an hour ends before rolling it up.
export const LIQUIDATION_ROLLUP_GRACE_MS = 2 * MINUTE_MS;
// Enough to roll up the whole 30-day minute window on the first run.
export const LIQUIDATION_ROLLUP_MAX_HOURS = 31 * 24;
// An hour counts as covered when the stream was connected for at least this many of its minutes.
export const LIQUIDATION_COVERED_MINUTES = 55;

export function initializeLiquidationHourly(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_liquidation_coverage (minute_at INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS market_liquidation_hourly (
      hour_ms INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      long_usdt INTEGER NOT NULL,
      short_usdt INTEGER NOT NULL,
      long_orders INTEGER NOT NULL,
      short_orders INTEGER NOT NULL,
      PRIMARY KEY (hour_ms, symbol)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS market_liquidation_hour_coverage (
      hour_ms INTEGER PRIMARY KEY,
      minutes INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
}

/**
 * Roll up every finished hour after the last one rolled up (or from the oldest stored minute),
 * at most `maxHours` per call. Each hour writes its coverage row, so it is never revisited.
 */
export function rollupLiquidationHours(db: DatabaseSync, nowMs: number, maxHours = LIQUIDATION_ROLLUP_MAX_HOURS) {
  initializeLiquidationHourly(db);
  const endExclusive = Math.floor((nowMs - LIQUIDATION_ROLLUP_GRACE_MS) / HOUR_MS) * HOUR_MS;
  const last = db.prepare("SELECT MAX(hour_ms) AS h FROM market_liquidation_hour_coverage").get()?.h;
  let start: number;
  if (last !== null && last !== undefined) start = Number(last) + HOUR_MS;
  else {
    const oldest = db.prepare("SELECT MIN(minute_at) AS m FROM market_liquidation_minutes").get()?.m;
    if (oldest === null || oldest === undefined) return 0;
    start = Math.floor(Number(oldest) / HOUR_MS) * HOUR_MS;
  }
  const aggregate = db.prepare(`
    INSERT OR REPLACE INTO market_liquidation_hourly (hour_ms, symbol, long_usdt, short_usdt, long_orders, short_orders)
    SELECT ?, symbol, CAST(ROUND(SUM(long_notional_usdt)) AS INTEGER), CAST(ROUND(SUM(short_notional_usdt)) AS INTEGER),
      SUM(long_snapshots), SUM(short_snapshots)
    FROM market_liquidation_minutes WHERE minute_at >= ? AND minute_at < ? GROUP BY symbol
  `);
  const coverage = db.prepare(`
    INSERT OR REPLACE INTO market_liquidation_hour_coverage (hour_ms, minutes)
    SELECT ?, COUNT(*) FROM market_liquidation_coverage WHERE minute_at >= ? AND minute_at < ?
  `);
  let rolled = 0;
  for (let hour = start; hour + HOUR_MS <= endExclusive && rolled < maxHours; hour += HOUR_MS) {
    db.exec("BEGIN IMMEDIATE");
    try {
      aggregate.run(hour, hour, hour + HOUR_MS);
      coverage.run(hour, hour, hour + HOUR_MS);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    rolled++;
  }
  return rolled;
}

export type RecentLiquidations = { longUsdt: number; shortUsdt: number };

/**
 * Long and short liquidations over the last 60 whole minutes for each symbol. Returns null when the
 * stream was connected for fewer than LIQUIDATION_COVERED_MINUTES of them, so a gap is not read as calm.
 */
export function readRecentLiquidations(db: DatabaseSync, symbols: readonly string[], nowMs: number): Record<string, RecentLiquidations> | null {
  const end = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const from = end - HOUR_MS;
  const covered = Number(db.prepare("SELECT COUNT(*) AS n FROM market_liquidation_coverage WHERE minute_at >= ? AND minute_at < ?").get(from, end)?.n ?? 0);
  if (covered < LIQUIDATION_COVERED_MINUTES) return null;
  const out: Record<string, RecentLiquidations> = Object.fromEntries(symbols.map(symbol => [symbol, { longUsdt: 0, shortUsdt: 0 }]));
  if (!symbols.length) return out;
  const rows = db.prepare(`
    SELECT symbol, SUM(long_notional_usdt) AS long_usdt, SUM(short_notional_usdt) AS short_usdt
    FROM market_liquidation_minutes
    WHERE minute_at >= ? AND minute_at < ? AND symbol IN (SELECT value FROM json_each(?))
    GROUP BY symbol
  `).all(from, end, JSON.stringify(symbols));
  for (const row of rows) out[String(row.symbol)] = { longUsdt: Number(row.long_usdt), shortUsdt: Number(row.short_usdt) };
  return out;
}
