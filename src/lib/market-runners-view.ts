import { buildAlertFlow } from "./market-alert-flow.ts";
import { MARKET_TICKER_FRESH_MS } from "./market-alerts-core.ts";
import { getMarketAlertsStore } from "./market-alerts-store.ts";
import { readMarketContext } from "./market-context-view.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";
import { runnerEarlyPayload } from "./runner-early.ts";
import { boardScorecard } from "./signal-ledger.ts";

const DAY_MS = 24 * 60 * 60_000;
const FLOW_LIMIT = 40;
const MINUTE_CHART_MS = 3 * 60 * 60_000;

// The crypto board: the hourly run lifecycle plus the last day's minute alerts folded into waves.
export function getMarketRunnerBoardData(nowMs = Date.now()) {
  const signals = openMarketSignalsStore(marketSignalsDbPath());
  const store = getMarketAlertsStore();
  const freshTickers = store.getMarketTickers(nowMs).filter(ticker => {
    const age = nowMs - Date.parse(ticker.updatedAt);
    return age >= 0 && age <= MARKET_TICKER_FRESH_MS;
  });
  const prices = new Map(freshTickers.map(ticker => [ticker.symbol, ticker.price]));
  let snapshot, meta, boardSymbols, scorecard, context, early;
  try {
    snapshot = signals.readRunnerSnapshot();
    meta = signals.readMeta();
    boardSymbols = new Set(signals.readBoardSymbols("crypto"));
    scorecard = boardScorecard(signals.ledger.readScorecard(), ["run", "exitStrong", "exitMedium", "watch", "early"]);
    context = readMarketContext(signals, "crypto", nowMs);
    early = runnerEarlyPayload(signals.ledger.listEarly(), nowMs, meta.runnerEarlyBrakedAt, process.env,
      symbol => prices.get(symbol) ?? signals.readRunnerEarlyMark(symbol, nowMs));
  } finally {
    signals.close();
  }
  const now = new Date(nowMs).toISOString();
  const { events, health, latestUpdatedAt } = store.getBoardAlerts(new Date(nowMs - DAY_MS).toISOString(), now);
  const coins = (snapshot?.coins ?? []).filter(coin => boardSymbols.has(coin.symbol));
  const waves = buildAlertFlow(events.filter(event => boardSymbols.has(event.symbol)));
  const shown = new Set([...coins.map(coin => coin.symbol), ...waves.slice(0, FLOW_LIMIT).map(wave => wave.symbol)]);
  const tickers = freshTickers.filter(ticker => shown.has(ticker.symbol));
  // Minute closes after each chart's last hourly close, so the card line reaches the present.
  const charted = coins.filter(coin => coin.stage !== "watch");
  const minutesFrom = Math.min(...charted.map(coin => coin.asOfMs), nowMs);
  const minutes = store.getCardMinuteCloses(charted.map(coin => coin.symbol), Math.max(minutesFrom, nowMs - MINUTE_CHART_MS), nowMs);
  // Last hour's liquidations for the cards; null while the liquidation stream has gaps.
  const liquidations = store.getRecentLiquidations(coins.map(coin => coin.symbol), nowMs);
  return {
    generatedAt: now,
    early,
    runners: snapshot ? { ...snapshot, coins } : null,
    minutes,
    liquidations,
    flow: { total: waves.length, alerts: events.filter(event => boardSymbols.has(event.symbol)).length, waves: waves.slice(0, FLOW_LIMIT) },
    tickers,
    health,
    latestUpdatedAt,
    positioningAt: meta.lastPositioningAt,
    // Live results since the scorecard started, next to their backtest.
    scorecard,
    // Market temperature and the macro calendar (FOMC, CPI, payrolls).
    context,
  };
}

export type MarketRunnerBoardData = ReturnType<typeof getMarketRunnerBoardData>;
