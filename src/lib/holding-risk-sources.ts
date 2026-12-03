// Inputs for holding-risk.ts that live outside the Binance account: the runner and US-stock board snapshots
// and symbol classes (signals.sqlite, read-only), and 30 days of hourly closes for beta and correlation.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { EquitySymbolState } from "./market-equities";
import type { RunnerCoin } from "./market-runners";
import { marketSignalsDbPath } from "./market-signals.ts";
import { BTC_BENCHMARK, EQUITY_BENCHMARK, HOLDING_RISK_RULES, type HourlyClose } from "./holding-risk.ts";

export type HoldingSignalContext = {
  runner: RunnerCoin[];
  equities: EquitySymbolState[];
  /** Contracts whose underlying is not a coin (US stocks, ETFs, commodities): their beta is taken on QQQ. */
  nonCoinSymbols: Set<string>;
};

const parse = <T,>(value: unknown, fallback: T): T => {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

/** The boards as last written by the signals worker. Never throws: an unreadable file gives empty boards. */
export function readHoldingSignalContext(path = marketSignalsDbPath(process.env)): HoldingSignalContext {
  const empty: HoldingSignalContext = { runner: [], equities: [], nonCoinSymbols: new Set() };
  if (path !== ":memory:" && !existsSync(path)) return empty;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const table = (name: string) => Boolean(db!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const runner = table("market_runner_snapshot")
      ? parse<RunnerCoin[]>(db.prepare("SELECT coins_json FROM market_runner_snapshot WHERE id=1").get()?.coins_json, [])
      : [];
    const equities = table("market_equity_snapshot")
      ? parse<EquitySymbolState[]>(db.prepare("SELECT symbols_json FROM market_equity_snapshot WHERE id=1").get()?.symbols_json, [])
      : [];
    const nonCoinSymbols = new Set(table("market_symbol_class")
      ? db.prepare("SELECT symbol FROM market_symbol_class WHERE underlying_type <> 'COIN'").all().map(row => String(row.symbol))
      : []);
    return { runner, equities, nonCoinSymbols };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

export function holdingBenchmarkOf(context: Pick<HoldingSignalContext, "nonCoinSymbols">) {
  return (symbol: string) => (context.nonCoinSymbols.has(symbol) ? EQUITY_BENCHMARK : BTC_BENCHMARK);
}

type KlineClient = {
  getKlinesSince?(symbol: string, interval: "1h", startTime: number, limit: number): Promise<unknown[][]>;
};

/**
 * Closed hourly bars over the beta window for the held symbols and their benchmarks. A symbol that fails
 * is left out (its beta shows as missing) rather than failing the rest.
 */
export async function fetchHoldingRiskSeries(client: KlineClient, symbols: readonly string[], benchmarkOf: (symbol: string) => string, nowMs: number) {
  const wanted = [...new Set([...symbols, ...symbols.map(benchmarkOf)])].sort();
  const startTime = Math.floor(nowMs / 3_600_000) * 3_600_000 - (HOLDING_RISK_RULES.windowHours + 1) * 3_600_000;
  const series = new Map<string, HourlyClose[]>();
  const failed: string[] = [];
  if (!client.getKlinesSince) return { series, failed: wanted };
  for (const symbol of wanted) {
    try {
      const rows = await client.getKlinesSince(symbol, "1h", startTime, 1000);
      series.set(symbol, rows
        .filter(row => Number(row[6]) <= nowMs)
        .map(row => ({ openTime: Number(row[0]), close: Number(row[4]) }))
        .filter(row => Number.isFinite(row.openTime) && Number.isFinite(row.close) && row.close > 0));
    } catch {
      failed.push(symbol);
    }
  }
  return { series, failed };
}
