// The user's stock exposure for the US equities board: Binance stock perpetuals (from the holding monitor,
// refreshed every few minutes) and Tiger stocks and options (from the Tiger worker's snapshot). Pure and
// browser-safe; equity-holdings-reader.ts does the file and database reads.
import { ASIA_LEVERAGED } from "./equity-watchlist.ts";
import { LEVERAGED } from "./market-equities.ts";

export type HoldingSide = "LONG" | "SHORT";
export type EquityHolding = {
  /** Underlying ticker the calendar and board match on: NVDA, SOXX, SKHYNIX. */
  ticker: string;
  /** Display name: the ticker, or 「SK海力士」 for a Korean contract. */
  name: string;
  side: HoldingSide;
  source: "contract" | "stock" | "option";
  /** The instrument actually held when it is not the ticker itself: NVDLUSDT, SOXLUSDT, an option code. */
  instrument: string;
  /** Leverage of a folded product (2, 3, -3). */
  multiple?: number;
};
export type EquityHoldings = {
  positions: EquityHolding[];
  contractsAt: string | null;
  stocksAt: string | null;
};
export type HoldingRelation = { held: string; heldName: string; reason: string };

/** Contracts of non-US listings, with the name shown. */
const FOREIGN_NAMES: Record<string, string> = {
  SKHYNIX: "SK海力士", SKHY: "SK海力士", SAMSUNG: "三星电子", SAMSUNGEM: "三星电子",
};
/** Contracts that are the same company as another ticker (calendar and board match either). */
const SAME_COMPANY: Record<string, string> = { SKHY: "SKHYNIX", SAMSUNGEM: "SAMSUNG", GOOGL: "GOOG" };

const SEMIS = ["NVDA", "AVGO", "AMD", "TSM", "MU", "QCOM", "TXN", "AMAT", "LRCX", "KLAC", "MRVL", "INTC", "ADI", "ASML", "MCHP", "NXPI", "ON", "MPWR", "ARM", "CDNS", "SNPS"];
const NASDAQ_TOP = ["NVDA", "MSFT", "AAPL", "AMZN", "GOOG", "META", "AVGO", "TSLA", "COST", "NFLX", "PLTR", "AMD", "ADBE", "CSCO"];
const MEMORY = ["MU", "SNDK", "WDC", "STX"];
const AI_CAPEX = ["MSFT", "AMZN", "GOOG", "META", "ORCL"];

/**
 * Hand-maintained map from a held ticker to names whose news moves it: index products to their largest
 * constituents, and companies to direct peers, suppliers or customers. Reasons are shown on the board.
 * Keep it short and high-confidence; review when the holdings change (docs/market-equities.md).
 */
export const EQUITY_RELATED: Record<string, Array<{ tickers: readonly string[]; reason: string }>> = {
  SOXX: [{ tickers: SEMIS, reason: "成分股" }],
  SMH: [{ tickers: SEMIS, reason: "成分股" }],
  QQQ: [{ tickers: NASDAQ_TOP, reason: "重仓股" }],
  SKHYNIX: [{ tickers: MEMORY, reason: "存储同业" }, { tickers: ["NVDA"], reason: "HBM 大客户" }],
  SAMSUNG: [{ tickers: MEMORY, reason: "存储同业" }],
  MU: [{ tickers: ["SNDK", "WDC", "STX"], reason: "存储同业" }],
  SNDK: [{ tickers: ["MU", "WDC", "STX"], reason: "存储同业" }],
  NVDA: [{ tickers: ["AMD", "AVGO", "TSM"], reason: "AI 芯片同业" }, { tickers: ["MU"], reason: "HBM 供应" },
    { tickers: AI_CAPEX, reason: "算力大客户" }],
  AMD: [{ tickers: ["NVDA", "INTC"], reason: "芯片同业" }],
  AVGO: [{ tickers: ["MRVL", "NVDA"], reason: "AI 芯片同业" }],
  TSM: [{ tickers: ["NVDA", "AMD", "AVGO", "AAPL"], reason: "代工大客户" }],
  COIN: [{ tickers: ["HOOD", "MSTR"], reason: "加密概念股" }],
  MSTR: [{ tickers: ["COIN"], reason: "加密概念股" }],
};

const tickerOf = (symbol: string) => {
  const base = symbol.replace(/USDT$/, "");
  return SAME_COMPANY[base] ?? base;
};

/** Stock contracts held, with leveraged products folded into what they track. */
export function contractHoldings(positions: ReadonlyArray<{ symbol: string; side: HoldingSide }>, stockSymbols: ReadonlySet<string>): EquityHolding[] {
  return positions.filter(p => stockSymbols.has(p.symbol)).map(p => {
    // US and Asian leveraged products (CSOPSKHYNIX2L → SKHYNIX) count as the stock they track.
    const lev = LEVERAGED[p.symbol] ?? ASIA_LEVERAGED[p.symbol];
    const ticker = tickerOf(lev ? lev.base : p.symbol);
    return {
      ticker, name: FOREIGN_NAMES[ticker] ?? ticker, side: p.side, source: "contract" as const,
      instrument: p.symbol, ...(lev ? { multiple: lev.multiple } : {}),
    };
  });
}

/** Tiger stocks and options; an option counts toward its underlying (a long put is short exposure). */
export function stockHoldings(positions: ReadonlyArray<{ kind: string; symbol: string; quantity: number; option?: { underlying: string; type: string } }>): EquityHolding[] {
  return positions.filter(p => p.quantity !== 0).map(p => {
    if (p.kind === "option" && p.option) {
      const long = p.quantity > 0;
      const bullish = p.option.type === "CALL" ? long : !long;
      return { ticker: tickerOf(p.option.underlying), name: tickerOf(p.option.underlying), side: bullish ? "LONG" : "SHORT", source: "option", instrument: p.symbol } as EquityHolding;
    }
    return { ticker: tickerOf(p.symbol), name: tickerOf(p.symbol), side: p.quantity > 0 ? "LONG" : "SHORT", source: "stock", instrument: p.symbol } as EquityHolding;
  });
}

/** Held tickers that a ticker's news relates to: 「SOXL 成分股」, 「SK海力士 存储同业」. Direct holdings excluded. */
export function holdingRelations(ticker: string, holdings: readonly EquityHolding[]): HoldingRelation[] {
  const key = tickerOf(ticker);
  if (holdings.some(h => h.ticker === key)) return [];
  const out: HoldingRelation[] = [];
  const seen = new Set<string>();
  for (const holding of holdings) {
    for (const group of EQUITY_RELATED[holding.ticker] ?? []) {
      if (!group.tickers.includes(key)) continue;
      // A leveraged product is named as held (SOXL), anything else by its display name (SK海力士).
      const heldName = holding.multiple ? holding.instrument.replace(/USDT$/, "") : holding.name;
      if (seen.has(heldName + group.reason)) continue;
      seen.add(heldName + group.reason);
      out.push({ held: holding.ticker, heldName, reason: group.reason });
    }
  }
  return out;
}

/** Holdings of a board symbol (NVDAUSDT matches NVDA, and NVDL folded into it). */
export function holdingsFor(symbol: string, holdings: readonly EquityHolding[]) {
  const key = tickerOf(symbol);
  return holdings.filter(h => h.ticker === key);
}

/** Short label of one holding: 「合约 多」, 「NVDL 2x 多」, 「现货 多」, 「期权 空」. */
export function holdingLabel(holding: EquityHolding) {
  const side = holding.side === "LONG" ? "多" : "空";
  if (holding.source === "stock") return `现货 ${side}`;
  if (holding.source === "option") return `期权 ${side}`;
  if (holding.multiple) {
    const lev = holding.multiple > 0 ? `${holding.multiple}x` : `反向 ${-holding.multiple}x`;
    return `${holding.instrument.replace(/USDT$/, "")} ${lev} ${side}`;
  }
  return `合约 ${side}`;
}
