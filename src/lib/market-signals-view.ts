import { readMarketCardMetrics } from "./market-card-metrics.ts";
import { MARKET_TICKER_FRESH_MS } from "./market-alerts-core.ts";
import { getMarketAlertsStore } from "./market-alerts-store.ts";
import { ALERT_OUTCOME_STATS_DAYS, readMarketSignalsSnapshot } from "./market-signals.ts";

const DAY_MS = 24 * 60 * 60_000;

// The US equities board: price alerts on Binance stock and ETF perpetuals. Crypto uses market-runners-view.
// Read both the initial page and its refreshes from the same local observations.
export function getMarketSignalsBoardData(nowMs = Date.now()) {
  const market = "equities" as const;
  const store = getMarketAlertsStore();
  const now = new Date(nowMs).toISOString();
  const fromMs = nowMs - DAY_MS;
  const alerts = store.getBoardAlerts(new Date(fromMs).toISOString(), now);
  const statsFromMs = nowMs - ALERT_OUTCOME_STATS_DAYS * DAY_MS;
  const focusAlerts = store.listFocusAlertCandidates(new Date(statsFromMs).toISOString(), now);
  const { searchSymbols, specialWinRates, ...signals } = readMarketSignalsSnapshot({ nowMs, market, focusAlerts });
  const eligible = new Set(searchSymbols);
  const events = alerts.events.filter(event => eligible.has(event.symbol) && event.type === "volatility");
  const cardSymbols = [...new Set(events.map(event => event.symbol))];
  const tickers = store.getMarketTickers().filter(ticker => {
    const age = nowMs - Date.parse(ticker.updatedAt);
    return eligible.has(ticker.symbol) && age >= 0 && age <= MARKET_TICKER_FRESH_MS;
  });
  return {
    generatedAt: now,
    market,
    searchSymbols,
    ...alerts,
    events,
    tickers,
    assetClasses: Object.fromEntries(cardSymbols.map(symbol => [symbol, "EQUITY"])),
    focusWinRates: { windowDays: ALERT_OUTCOME_STATS_DAYS, rows: specialWinRates },
    cardCandles: store.getCardFiveMinuteCandles(cardSymbols, nowMs),
    cardLatestMinutes: store.getLatestCardMinutes(cardSymbols, nowMs),
    cardMetrics: readMarketCardMetrics(cardSymbols, nowMs),
    signals: { ...signals, symbolClasses: {}, coinSymbols: [] as string[] },
  };
}

export type MarketSignalsBoardData = ReturnType<typeof getMarketSignalsBoardData>;
