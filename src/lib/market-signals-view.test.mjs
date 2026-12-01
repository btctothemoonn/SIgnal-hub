import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { getMarketSignalsBoardData } from "./market-signals-view.ts";
import { closeMarketAlertsStore } from "./market-alerts-store.ts";
import { openMarketSignalsStore } from "./market-signals.ts";

const dir = mkdtempSync(join(tmpdir(), "volume-board-"));
process.env.SIGNAL_HUB_RUNTIME_DIR = dir;
process.env.MARKET_ALERTS_DB = join(dir, "alerts.sqlite");
process.env.MARKET_SIGNALS_DB = join(dir, "signals.sqlite");
const now = Date.UTC(2026, 10, 19, 3);
const store = openMarketAlertsStore();
try {
  const oldDb = new DatabaseSync(process.env.MARKET_SIGNALS_DB);
  oldDb.exec("CREATE TABLE market_symbol_class (symbol TEXT PRIMARY KEY, underlying_type TEXT NOT NULL, updated_at TEXT NOT NULL)");
  oldDb.prepare("INSERT INTO market_symbol_class VALUES (?, ?, ?)").run("NVDAUSDT", "EQUITY", new Date(now).toISOString());
  oldDb.close();
  const signalStore = openMarketSignalsStore(process.env.MARKET_SIGNALS_DB);
  assert.deepEqual(signalStore.readBoardSymbols("equities"), [], "unverified legacy rows cannot enter search");
  assert.equal(signalStore.symbolClassesUpdatedAt(), null, "refresh legacy classification on the next worker cycle");
  signalStore.replaceSymbolClasses([
    ...["PIEVERSEUSDT", "BURSTUSDT", "STAGEUSDT"].map(symbol => ({ symbol, underlyingType: "COIN", activeUsdtPerpetual: true })),
    ...["NVDAUSDT", "SOXSUSDT"].map(symbol => ({ symbol, underlyingType: "EQUITY", activeUsdtPerpetual: true })),
    { symbol: "OLDUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: false },
    { symbol: "XPTUSDT", underlyingType: "COMMODITY", activeUsdtPerpetual: true },
    { symbol: "0700USDT", underlyingType: "HK_EQUITY", activeUsdtPerpetual: true },
  ], now);
  signalStore.close();
  for (const symbol of ["NVDAUSDT", "OLDUSDT", "XPTUSDT", "0700USDT"]) {
    store.insertMarketAlertEvent({
      id: symbol, symbol, type: "volatility", side: "SHORT", level: 3, stage: "暴跌升级", trigger: "A趋势", source: "ws",
      price: 10, volumeRatio: 5, changePct: -16, score: null, reasons: [], metrics: {},
      occurredAt: new Date(now).toISOString(), createdAt: new Date(now).toISOString(),
    });
  }
  store.upsertMarketTickers(["SOXSUSDT", "NVDAUSDT", "XPTUSDT"].map(symbol => ({
    symbol, price: 10, pct24h: 1, quoteVolume: 100_000,
    updatedAt: new Date(symbol === "NVDAUSDT" ? now - 31 * 60_000 : now).toISOString(),
  })));
  // Crypto alerts belong to the run board; they never reach the equities board.
  store.insertMarketAlertEvent({
    id: "pump", symbol: "PIEVERSEUSDT", type: "volatility", side: "LONG", level: 2, stage: "暴涨升级", trigger: "B加速", source: "ws",
    price: 1.2, volumeRatio: 2, changePct: 9, score: null, reasons: [], metrics: {},
    occurredAt: new Date(now).toISOString(), createdAt: new Date(now).toISOString(),
  });
  const minute = 60_000;
  const firstAt = now - 10 * minute;
  store.recordCardMinutes(Array.from({ length: 21 }, (_, i) => ({
    symbol: "NVDAUSDT", at: firstAt - (21 - i) * minute, open: 10, high: 10.2, low: 9.9, close: 10.1, quoteVolume: 10_000, observeVolume: false,
  })), now);
  const late = new Date(now - 86_399_000).toISOString();
  store.insertMarketAlertEvent({
    id: "late", symbol: "NVDAUSDT", type: "volatility", side: "LONG", level: 1, stage: "暴涨预警", trigger: "B加速", source: "ws",
    price: 9, volumeRatio: 2, changePct: 5, score: null, reasons: [], metrics: {},
    occurredAt: new Date(now - 86_460_000).toISOString(), createdAt: late,
  });
  const equities = getMarketSignalsBoardData(now);
  assert.equal(equities.market, "equities");
  assert.deepEqual(equities.searchSymbols, ["NVDAUSDT", "SOXSUSDT"], "active US equities remain searchable without an alert");
  assert.deepEqual(equities.events.map(event => event.id), ["NVDAUSDT", "late"], "confirmations inside the 24h window reach the card");
  assert.deepEqual(equities.tickers.map(row => row.symbol), ["SOXSUSDT"], "expired quotes and unrelated markets stay out of the board");
  assert.deepEqual(equities.signals.coinSymbols, []);
  assert.deepEqual(equities.assetClasses, { NVDAUSDT: "EQUITY" });
  assert.deepEqual(Object.keys(equities.cardMetrics), ["NVDAUSDT"]);
  assert.equal(equities.cardCandles.NVDAUSDT.length, 4, "only complete five-minute buckets become chart candles");
  assert.deepEqual(equities.cardLatestMinutes.NVDAUSDT, { at: firstAt - minute, close: 10.1 });
  assert.equal(equities.focusWinRates.windowDays, 14);
  assert.deepEqual(equities.focusWinRates.rows.map(row => [row.kind, row.total]), [["pump", 0], ["crash", 1]]);
  assert.equal(store.getMarketAlertsSnapshot({ limit: 300 }).events.length, 6, "the legacy snapshot still lists every market");
} finally {
  store.close();
  closeMarketAlertsStore();
  rmSync(dir, { recursive: true, force: true });
}
