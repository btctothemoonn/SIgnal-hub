import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";

// The 复盘 page reads the scorecard the signals worker precomputes each hour; it never scans the ledger.
export function getScorecardData(nowMs = Date.now()) {
  const signals = openMarketSignalsStore(marketSignalsDbPath());
  try {
    return { generatedAt: new Date(nowMs).toISOString(), startedAt: signals.ledger.startedAt(), snapshot: signals.ledger.readScorecard() };
  } finally {
    signals.close();
  }
}

export type ScorecardData = ReturnType<typeof getScorecardData>;
