import { readEquityHoldings, readHeldEquitySymbols } from "./equity-holdings-reader.ts";
import { ASIA_LEVERAGED, asiaWatchSymbols, usWatchSymbols } from "./equity-watchlist.ts";
import { buildAlertFlow, type FlowAlert } from "./market-alert-flow.ts";
import { MARKET_TICKER_FRESH_MS } from "./market-alerts-core.ts";
import { getMarketAlertsStore } from "./market-alerts-store.ts";
import { LEVERAGED, equityBoardLists } from "./market-equities.ts";
import { readMarketContext } from "./market-context-view.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";

const DAY_MS = 24 * 60 * 60_000;
const FLOW_LIMIT = 40;

// The US equities board: the hourly session snapshot with live quotes, plus minute alerts folded into waves.
export function getMarketEquityBoardData(nowMs = Date.now()) {
  const signals = openMarketSignalsStore(marketSignalsDbPath());
  let snapshot, boardSymbols, asiaSymbols, context, stockSymbols;
  try {
    snapshot = signals.readEquitySnapshot();
    stockSymbols = signals.readStockSymbols();
    // Only the AI watchlist plus whatever is held (src/lib/equity-watchlist.ts).
    const held = readHeldEquitySymbols(stockSymbols);
    boardSymbols = new Set(usWatchSymbols(signals.readBoardSymbols("equities"), held));
    asiaSymbols = new Set(asiaWatchSymbols(signals.readAsiaStockSymbols(), held));
    context = readMarketContext(signals, "equities", nowMs);
  } finally {
    signals.close();
  }
  const store = getMarketAlertsStore();
  const now = new Date(nowMs).toISOString();
  const fresh = store.getMarketTickers().filter(ticker => {
    const age = nowMs - Date.parse(ticker.updatedAt);
    return age >= 0 && age <= MARKET_TICKER_FRESH_MS;
  });
  const tickers = fresh.filter(ticker => boardSymbols.has(ticker.symbol));
  const quotes = new Map(tickers.map(ticker => [ticker.symbol, { price: ticker.price, updatedAt: ticker.updatedAt }]));
  const lists = equityBoardLists(snapshot ? { ...snapshot, symbols: snapshot.symbols.filter(s => boardSymbols.has(s.symbol)) } : null, quotes, nowMs);
  const { events, health, latestUpdatedAt } = store.getBoardAlerts(new Date(nowMs - DAY_MS).toISOString(), now);
  // A leveraged product's alert counts as a move of the name it tracks (an inverse one in the other direction).
  const inFlow = (symbol: string) => boardSymbols.has(symbol) || asiaSymbols.has(symbol);
  const flowEvents = events.filter(event => inFlow(event.symbol) && event.type === "volatility");
  const alerts: FlowAlert[] = flowEvents.map(event => {
    const lev = LEVERAGED[event.symbol] ?? ASIA_LEVERAGED[event.symbol];
    if (!lev) return event;
    return { ...event, symbol: lev.base, side: lev.multiple < 0 ? (event.side === "SHORT" ? "LONG" : "SHORT") : event.side };
  });
  const waves = buildAlertFlow(alerts);
  const { states, ...board } = lists;
  const shown = new Set([...lists.offHours, ...lists.gaps, ...lists.breakdowns, ...lists.strong].map(row => row.symbol));
  return {
    generatedAt: now,
    computedAt: snapshot?.computedAt ?? null,
    lastSession: snapshot?.lastSession ?? null,
    ...board,
    quoteAt: Math.max(0, ...tickers.filter(ticker => shown.has(ticker.symbol)).map(ticker => Date.parse(ticker.updatedAt) || 0)),
    flow: { total: waves.length, alerts: flowEvents.length, waves: waves.slice(0, FLOW_LIMIT) },
    health,
    latestUpdatedAt,
    // Every listed US name against its last regular close, for the category overview.
    movers: equityMovers(states, quotes),
    // Asian AI contracts: 24h markets, quotes only (no NYSE session rules). Leveraged ones fold into their stock.
    asia: asiaRows(asiaSymbols, fresh),
    // Macro calendar plus earnings of the board's names.
    context,
    // Stock contracts and Tiger positions, for the calendar and the 「持仓」 marks.
    holdings: readEquityHoldings(stockSymbols),
  };
}

type Ticker = { symbol: string; price: number; pct24h: number; quoteVolume: number; updatedAt: string };

function equityMovers(states: ReadonlyArray<{ symbol: string; lastClose: number; sessionVolume: number }>, quotes: ReadonlyMap<string, { price: number }>) {
  return states.flatMap(s => {
    if (s.symbol in LEVERAGED) return [];
    const price = quotes.get(s.symbol)?.price;
    const live = price !== undefined && Number.isFinite(price) && price > 0 ? price : null;
    return [{ symbol: s.symbol, price: live ?? s.lastClose, changePct: live === null ? null : 100 * (live / s.lastClose - 1), sessionVolume: s.sessionVolume }];
  });
}

function asiaRows(symbols: ReadonlySet<string>, tickers: readonly Ticker[]) {
  const bySymbol = new Map(tickers.filter(t => symbols.has(t.symbol)).map(t => [t.symbol, t]));
  const leveragedOf = new Map<string, { symbol: string; multiple: number }[]>();
  for (const [symbol, { base, multiple }] of Object.entries(ASIA_LEVERAGED)) {
    if (symbols.has(symbol) && symbols.has(base)) leveragedOf.set(base, [...(leveragedOf.get(base) ?? []), { symbol, multiple }]);
  }
  return [...symbols].filter(symbol => !(symbol in ASIA_LEVERAGED && symbols.has(ASIA_LEVERAGED[symbol].base))).map(symbol => {
    const t = bySymbol.get(symbol);
    return {
      symbol, price: t?.price ?? null, pct24h: t ? t.pct24h : null, quoteVolume: t?.quoteVolume ?? null,
      updatedAt: t?.updatedAt ?? null, leveraged: leveragedOf.get(symbol) ?? [],
    };
  }).sort((a, b) => (b.quoteVolume ?? -1) - (a.quoteVolume ?? -1));
}

export type MarketEquityBoardData = ReturnType<typeof getMarketEquityBoardData>;
