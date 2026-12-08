import { readEquityHoldings } from "./equity-holdings-reader.ts";
import { buildAlertFlow, type FlowAlert } from "./market-alert-flow.ts";
import { MARKET_TICKER_FRESH_MS } from "./market-alerts-core.ts";
import { getMarketAlertsStore } from "./market-alerts-store.ts";
import { LEVERAGED, equityBoardLists } from "./market-equities.ts";
import { readMarketContext } from "./market-context-view.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";
import { boardScorecard } from "./signal-ledger.ts";

const DAY_MS = 24 * 60 * 60_000;
const FLOW_LIMIT = 40;

// The US equities board: the hourly session snapshot with live quotes, plus minute alerts folded into waves.
export function getMarketEquityBoardData(nowMs = Date.now()) {
  const signals = openMarketSignalsStore(marketSignalsDbPath());
  let snapshot, boardSymbols, scorecard, context, stockSymbols;
  try {
    snapshot = signals.readEquitySnapshot();
    boardSymbols = new Set(signals.readBoardSymbols("equities"));
    scorecard = boardScorecard(signals.ledger.readScorecard(), ["breakdown"]);
    context = readMarketContext(signals, "equities", nowMs);
    stockSymbols = signals.readStockSymbols();
  } finally {
    signals.close();
  }
  const store = getMarketAlertsStore();
  const now = new Date(nowMs).toISOString();
  const tickers = store.getMarketTickers().filter(ticker => {
    const age = nowMs - Date.parse(ticker.updatedAt);
    return boardSymbols.has(ticker.symbol) && age >= 0 && age <= MARKET_TICKER_FRESH_MS;
  });
  const quotes = new Map(tickers.map(ticker => [ticker.symbol, { price: ticker.price, updatedAt: ticker.updatedAt }]));
  const lists = equityBoardLists(snapshot ? { ...snapshot, symbols: snapshot.symbols.filter(s => boardSymbols.has(s.symbol)) } : null, quotes, nowMs);
  const { events, health, latestUpdatedAt } = store.getBoardAlerts(new Date(nowMs - DAY_MS).toISOString(), now);
  // A leveraged product's alert counts as a move of the name it tracks (an inverse one in the other direction).
  const alerts: FlowAlert[] = events.filter(event => boardSymbols.has(event.symbol) && event.type === "volatility").map(event => {
    const lev = LEVERAGED[event.symbol];
    if (!lev) return event;
    return { ...event, symbol: lev.base, side: lev.multiple < 0 ? (event.side === "SHORT" ? "LONG" : "SHORT") : event.side };
  });
  const waves = buildAlertFlow(alerts);
  const shown = new Set([...lists.offHours, ...lists.gaps, ...lists.breakdowns, ...lists.strong].map(row => row.symbol));
  return {
    generatedAt: now,
    computedAt: snapshot?.computedAt ?? null,
    lastSession: snapshot?.lastSession ?? null,
    ...lists,
    quoteAt: Math.max(0, ...tickers.filter(ticker => shown.has(ticker.symbol)).map(ticker => Date.parse(ticker.updatedAt) || 0)),
    flow: { total: waves.length, alerts: events.filter(event => boardSymbols.has(event.symbol) && event.type === "volatility").length, waves: waves.slice(0, FLOW_LIMIT) },
    health,
    latestUpdatedAt,
    // Live results of the breakdown signal since the scorecard started, next to its backtest.
    scorecard,
    // Macro calendar plus earnings of the board's names.
    context,
    // Stock contracts and Tiger positions, for the calendar and the 「持仓」 marks.
    holdings: readEquityHoldings(stockSymbols),
  };
}

export type MarketEquityBoardData = ReturnType<typeof getMarketEquityBoardData>;
