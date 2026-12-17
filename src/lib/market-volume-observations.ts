import type { DatabaseSync } from "node:sqlite";
import { CARD_CANDLE_MS, CARD_WINDOW_MS } from "./market-card-window.ts";
import { ALERTS_LIQUIDATION_RETENTION_MS } from "./market-alerts-retention.ts";

const MINUTE = 60_000;
// Keep the whole four-hour chart even when now falls inside the next five-minute bucket.
const CANDLE_RETENTION_MS = CARD_WINDOW_MS + CARD_CANDLE_MS;

export type CardCandle = { at: number; open: number; high: number; low: number; close: number };
export type MarketCardMinute = CardCandle & { symbol: string; quoteVolume: number; observeVolume: boolean };

export function closedCardMinute(symbol: string, row: unknown[], observeVolume: boolean, closedBy: number): MarketCardMinute | null {
  const [at, open, high, low, close, , closeAt, quoteVolume] = row.map((v) =>
    typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN);
  if (at % MINUTE !== 0 || closeAt !== at + MINUTE - 1 || at + MINUTE > closedBy) return null;
  const result = { symbol, at, open, high, low, close, quoteVolume, observeVolume };
  return validMinute(result) ? result : null;
}

function validMinute(b: MarketCardMinute) {
  return b.symbol.length > 4 && b.symbol.endsWith("USDT") &&
    Number.isSafeInteger(b.at) && b.at >= 0 && b.at % MINUTE === 0 &&
    [b.open, b.high, b.low, b.close, b.quoteVolume].every(Number.isFinite) &&
    b.low > 0 && b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close) && b.quoteVolume >= 0;
}

export function createVolumeObservationStore(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_card_minutes (
      symbol TEXT NOT NULL, at INTEGER NOT NULL,
      open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
      quote_volume REAL NOT NULL, observe_volume INTEGER NOT NULL, PRIMARY KEY (symbol, at)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS market_card_minutes_at ON market_card_minutes(at);
    CREATE TABLE IF NOT EXISTS market_liquidation_coverage (minute_at INTEGER PRIMARY KEY);
  `);
  const insertBar = db.prepare("INSERT OR IGNORE INTO market_card_minutes VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertCoverage = db.prepare("INSERT OR IGNORE INTO market_liquidation_coverage VALUES (?)");
  const deleteBars = db.prepare("DELETE FROM market_card_minutes WHERE at<?");
  const deleteCoverage = db.prepare("DELETE FROM market_liquidation_coverage WHERE minute_at<?");

  let lastPrune = -Infinity;
  function prune(nowMs: number) {
    // A late backfill at the admission boundary still spans two hourly pulls.
    deleteBars.run(nowMs - CANDLE_RETENTION_MS - 120 * MINUTE);
    deleteCoverage.run(nowMs - ALERTS_LIQUIDATION_RETENTION_MS);
  }

  function recordCardMinutes(minutes: MarketCardMinute[], nowMs: number) {
    if (!minutes.length) return;
    const shouldPrune = nowMs - lastPrune >= 5 * MINUTE;
    transaction(() => {
      for (const b of minutes) {
        if (!validMinute(b) || b.at < nowMs - CANDLE_RETENTION_MS || b.at + MINUTE > nowMs) continue;
        insertBar.run(b.symbol, b.at, b.open, b.high, b.low, b.close, b.quoteVolume, Number(b.observeVolume));
      }
      if (shouldPrune) prune(nowMs);
    });
    if (shouldPrune) lastPrune = nowMs;
  }

  const minuteCloses = db.prepare(`
    SELECT symbol, at, close FROM market_card_minutes
    WHERE symbol IN (SELECT value FROM json_each(?)) AND at >= ? AND at <= ? ORDER BY symbol, at
  `);
  /** Closes of the minutes that closed in (fromMs, nowMs], keyed by symbol; `at` is the minute's close time. */
  function getCardMinuteCloses(symbols: string[], fromMs: number, nowMs: number): Record<string, { at: number; close: number }[]> {
    const result: Record<string, { at: number; close: number }[]> = {};
    if (!symbols.length) return result;
    for (const row of minuteCloses.all(JSON.stringify(symbols), fromMs, nowMs - MINUTE)) {
      (result[String(row.symbol)] ??= []).push({ at: Number(row.at) + MINUTE, close: Number(row.close) });
    }
    return result;
  }

  function recordLiquidationCoverage(firstMinuteAt: number, endMinuteExclusive: number) {
    if (firstMinuteAt >= endMinuteExclusive) return;
    transaction(() => {
      for (let at = firstMinuteAt; at < endMinuteExclusive; at += MINUTE) insertCoverage.run(at);
    });
  }

  return { recordCardMinutes, getCardMinuteCloses, recordLiquidationCoverage, prune };
}
