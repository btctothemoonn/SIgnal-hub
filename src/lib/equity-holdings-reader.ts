// Server-side reads behind the board's holdings: the holding monitor's latest positions and the Tiger snapshot.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ASIA_LEVERAGED } from "./equity-watchlist.ts";
import { LEVERAGED } from "./market-equities.ts";
import { contractHoldings, stockHoldings, type EquityHoldings, type HoldingSide } from "./equity-holdings.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";

type MonitorState = { updatedAt?: string | null; positions?: Array<{ symbol?: unknown; side?: unknown; missing?: unknown }> };

function readMonitorPositions(env: NodeJS.ProcessEnv) {
  const file = getRuntimeDataPath(env, "holding-monitor.sqlite");
  if (!existsSync(file)) return { positions: [], at: null };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare("SELECT json FROM holding_monitor_state WHERE id=1").get();
    const state = (row ? JSON.parse(String(row.json)) : {}) as MonitorState;
    const positions = (state.positions ?? []).flatMap(p =>
      typeof p.symbol === "string" && (p.side === "LONG" || p.side === "SHORT") && !p.missing ? [{ symbol: p.symbol, side: p.side as HoldingSide }] : []);
    return { positions, at: state.updatedAt ?? null };
  } catch {
    return { positions: [], at: null };
  } finally {
    db?.close();
  }
}

function readTigerPositions() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(process.cwd(), ".signal-hub", "tiger-holdings-snapshot.json"), "utf8"));
    const snapshot = parsed?.data?.snapshot;
    if (snapshot?.source !== "tiger" || !Array.isArray(snapshot.positions)) return { positions: [], at: null };
    return { positions: snapshot.positions, at: typeof snapshot.updatedAt === "string" ? snapshot.updatedAt : null };
  } catch {
    return { positions: [], at: null };
  }
}

/**
 * Current holdings. `stockSymbols` are the non-crypto Binance contracts (US, Korean, Hong Kong equities),
 * so coin positions held next to them are left out.
 */
export function readEquityHoldings(stockSymbols: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): EquityHoldings {
  const monitor = readMonitorPositions(env);
  const tiger = readTigerPositions();
  return {
    positions: [...contractHoldings(monitor.positions, stockSymbols), ...stockHoldings(tiger.positions)],
    contractsAt: monitor.at,
    stocksAt: tiger.at,
  };
}

/**
 * Contract symbols the board keeps whatever the watchlist says: stock contracts held (and the stock a held
 * leveraged product tracks) and `<ticker>USDT` for each Tiger stock or option underlying.
 */
export function readHeldEquitySymbols(stockSymbols: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env) {
  const held = new Set<string>();
  for (const p of readMonitorPositions(env).positions) {
    if (!stockSymbols.has(p.symbol)) continue;
    held.add(p.symbol);
    const lev = LEVERAGED[p.symbol] ?? ASIA_LEVERAGED[p.symbol];
    if (lev) held.add(lev.base);
  }
  for (const h of stockHoldings(readTigerPositions().positions)) {
    held.add(`${h.ticker}USDT`);
    if (h.source === "stock") held.add(`${h.instrument}USDT`);
    if (h.ticker === "GOOG") held.add("GOOGLUSDT");
  }
  return held;
}
