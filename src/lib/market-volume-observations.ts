import type { DatabaseSync } from "node:sqlite";
import { CARD_CANDLE_COUNT, CARD_CANDLE_MS, CARD_WINDOW_MS, cardWindowEnd } from "./market-card-window.ts";
import { ALERTS_LIQUIDATION_RETENTION_MS } from "./market-alerts-retention.ts";

const MINUTE = 60_000;
// Keep the whole four-hour chart even when now falls inside the next five-minute bucket.
const CANDLE_RETENTION_MS = CARD_WINDOW_MS + CARD_CANDLE_MS;

export type CardCandle = { at: number; open: number; high: number; low: number; close: number };
export type CardFiveMinuteCandle = CardCandle & { quoteVolume: number };
export type MarketCardMinute = CardCandle & { symbol: string; quoteVolume: number; observeVolume: boolean };

function closedCardBar(symbol: string, row: unknown[], observeVolume: boolean, closedBy: number, interval: number): MarketCardMinute | null {
  const [at, open, high, low, close, , closeAt, quoteVolume] = row.map((v) =>
    typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN);
  if (at % interval !== 0 || closeAt !== at + interval - 1 || at + interval > closedBy) return null;
  const result = { symbol, at, open, high, low, close, quoteVolume, observeVolume };
  return validMinute(result) ? result : null;
}

export function closedCardMinute(symbol: string, row: unknown[], observeVolume: boolean, closedBy: number) {
  return closedCardBar(symbol, row, observeVolume, closedBy, MINUTE);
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
    CREATE TABLE IF NOT EXISTS market_card_five_minutes (
      symbol TEXT NOT NULL, at INTEGER NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL,
      close REAL NOT NULL, quote_volume REAL NOT NULL, PRIMARY KEY (symbol, at)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS market_card_five_minutes_at ON market_card_five_minutes(at);
    CREATE TABLE IF NOT EXISTS market_liquidation_coverage (minute_at INTEGER PRIMARY KEY);
  `);
  const insertBar = db.prepare("INSERT OR IGNORE INTO market_card_minutes VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertCoverage = db.prepare("INSERT OR IGNORE INTO market_liquidation_coverage VALUES (?)");
  const deleteBars = db.prepare("DELETE FROM market_card_minutes WHERE at<?");
  const deleteFiveMinutes = db.prepare("DELETE FROM market_card_five_minutes WHERE at<?");
  const insertFiveMinutes = db.prepare("INSERT OR IGNORE INTO market_card_five_minutes VALUES(?,?,?,?,?,?,?)");
  const deleteCoverage = db.prepare("DELETE FROM market_liquidation_coverage WHERE minute_at<?");

  let lastPrune = -Infinity;
  function prune(nowMs: number) {
    deleteBars.run(nowMs - CANDLE_RETENTION_MS);
    deleteFiveMinutes.run(cardWindowEnd(nowMs) - CARD_WINDOW_MS);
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

  const chartBars = db.prepare(`
    SELECT symbol, at, open, high, low, close FROM market_card_minutes
    WHERE symbol IN (SELECT value FROM json_each(?)) AND at BETWEEN ? AND ? ORDER BY symbol, at
  `);
  function getCardCandles(symbols: string[], nowMs: number): Record<string, CardCandle[]> {
    const result: Record<string, CardCandle[]> = {};
    if (!symbols.length) return result;
    const latest = Math.floor(nowMs / MINUTE) * MINUTE - MINUTE;
    for (const row of chartBars.all(JSON.stringify(symbols), latest - 59 * MINUTE, latest)) {
      const { symbol, ...candle } = row;
      (result[String(symbol)] ??= []).push(candle as CardCandle);
    }
    return result;
  }
  const nativeCoverage = db.prepare("SELECT COUNT(*) AS n FROM market_card_five_minutes WHERE symbol=? AND at>=? AND at<?");
  function recordCardFiveMinuteKlines(symbol: string, klines: unknown[][], nowMs: number) {
    if (!klines.length) return;
    const end = cardWindowEnd(nowMs);
    const from = end - CARD_WINDOW_MS;
    // Most REST scans within this bucket already have every native close. Avoid taking a write lock then.
    if (nativeCoverage.get(symbol, from, end)?.n === CARD_CANDLE_COUNT) return;
    transaction(() => {
      for (const row of klines) {
        const b = closedCardBar(symbol, row, false, nowMs, CARD_CANDLE_MS);
        if (b && b.at >= from) insertFiveMinutes.run(symbol, b.at, b.open, b.high, b.low, b.close, b.quoteVolume);
      }
    });
  }

  const fiveMinuteChart = db.prepare(`
    WITH native AS (
      SELECT symbol, at, open, high, low, close, quote_volume AS quoteVolume FROM market_card_five_minutes
      WHERE symbol IN (SELECT value FROM json_each($symbols)) AND at >= $start AND at < $end
    ), minutes AS (
      SELECT *, at - at % ${CARD_CANDLE_MS} AS bucket FROM market_card_minutes
      WHERE symbol IN (SELECT value FROM json_each($symbols)
        EXCEPT SELECT symbol FROM native GROUP BY symbol HAVING COUNT(*) = ${CARD_CANDLE_COUNT})
        AND at >= $start AND at < $end
    ), aggregated AS (
      SELECT symbol, bucket AS at, MAX(CASE WHEN at=bucket THEN open END) AS open, MAX(high) AS high, MIN(low) AS low,
        MAX(CASE WHEN at=bucket+${CARD_CANDLE_MS - MINUTE} THEN close END) AS close, SUM(quote_volume) AS quoteVolume
      FROM minutes GROUP BY symbol,bucket HAVING COUNT(*)=${CARD_CANDLE_MS / MINUTE}
    )
    SELECT * FROM native UNION ALL
    SELECT a.* FROM aggregated a WHERE NOT EXISTS (SELECT 1 FROM native n WHERE n.symbol=a.symbol AND n.at=a.at)
    ORDER BY symbol,at
  `);
  function getCardFiveMinuteCandles(symbols: string[], nowMs: number): Record<string, CardFiveMinuteCandle[]> {
    const result: Record<string, CardFiveMinuteCandle[]> = {};
    if (!symbols.length) return result;
    const end = cardWindowEnd(nowMs);
    for (const row of fiveMinuteChart.all({ symbols: JSON.stringify(symbols), start: end - CARD_WINDOW_MS, end })) {
      const { symbol, ...bar } = row;
      (result[String(symbol)] ??= []).push(bar as CardFiveMinuteCandle);
    }
    return result;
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

  const latestMinute = db.prepare(`
    SELECT b.symbol, b.at, b.close FROM json_each(?) w JOIN market_card_minutes b ON b.symbol=w.value AND b.at=(
      SELECT at FROM market_card_minutes WHERE symbol=w.value AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 1
    )
  `);
  function getLatestCardMinutes(symbols: string[], nowMs: number): Record<string, { at: number; close: number }> {
    const last = Math.floor(nowMs / MINUTE) * MINUTE - MINUTE;
    return Object.fromEntries(latestMinute.all(JSON.stringify(symbols), last - 59 * MINUTE, last)
      .map(row => [String(row.symbol), { at: Number(row.at), close: Number(row.close) }]));
  }

  function recordLiquidationCoverage(firstMinuteAt: number, endMinuteExclusive: number) {
    if (firstMinuteAt >= endMinuteExclusive) return;
    transaction(() => {
      for (let at = firstMinuteAt; at < endMinuteExclusive; at += MINUTE) insertCoverage.run(at);
    });
  }

  return { recordCardMinutes, recordCardFiveMinuteKlines, getCardCandles, getCardFiveMinuteCandles, getCardMinuteCloses,
    getLatestCardMinutes, recordLiquidationCoverage, prune };
}
