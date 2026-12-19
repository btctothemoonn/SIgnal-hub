import type {
  NewsCandle,
  NewsItem,
  TradeAccount,
  TradeRequest,
  TradeVenue,
} from "./news-terminal-types.ts";

export function newsAiPairs(item: NewsItem, venue: TradeVenue) {
  return item.aiPairs?.filter(pair => pair.venue === venue) ?? [];
}

// While reading older stories, update existing rows without inserting new headlines.
export function refreshNewsPairs(current: NewsItem[], incoming: NewsItem[]) {
  const byId = new Map(incoming.map(item => [item.id, item]));
  return current.map(item => {
    const fresh = byId.get(item.id);
    if (!fresh || fresh.title !== item.title || fresh.original !== item.original) return item;
    return fresh.aiPairs || item.aiPairs ? fresh : item;
  });
}

export function mergeNewsItems(
  previous: NewsItem[],
  incoming: NewsItem[],
): NewsItem[] {
  const items = new Map(previous.map((item) => [item.id, item]));
  for (const item of incoming) items.set(item.id, item);
  return [...items.values()]
    .sort((a, b) => b.publishedAt - a.publishedAt || b.id.localeCompare(a.id))
    .slice(0, 500);
}

export function chartNewsMarkers(
  items: NewsItem[],
  symbol: string,
  candles: NewsCandle[],
) {
  const groups = new Map<number, number>();
  const lastTime = candles.at(-1)?.time ?? 0;
  const step = candles.length > 1 ? lastTime - candles[candles.length - 2].time : 60;
  for (const item of items) {
    if (
      item.score < 70 ||
      !item.coins.some(
        (coin) => coin.symbol.toUpperCase() === symbol.toUpperCase(),
      )
    )
      continue;
    const seconds = item.publishedAt / 1000;
    if (
      !candles.length ||
      seconds < candles[0].time ||
      seconds >= lastTime + step
    )
      continue;
    let index = candles.findIndex((candle) => candle.time > seconds);
    if (index < 0) index = candles.length;
    const time = candles[index - 1]?.time;
    if (time !== undefined) groups.set(time, (groups.get(time) || 0) + 1);
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([time, count]) => ({
      time,
      position: "aboveBar" as const,
      color: "#d6a85b",
      shape: "circle" as const,
      text: count > 1 ? `新闻 ×${count}` : "新闻",
    }));
}

export function formatNewsPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "--";
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: value < 0.01 ? 10 : value < 1 ? 6 : 2,
  }).format(value);
}

export function newsPriceMinMove(price: number | null | undefined): number {
  const exponent = Math.floor(Math.log10(Math.max(1e-10, Math.abs(price || 1) / 100000)));
  return 10 ** Math.max(-10, Math.min(-2, exponent));
}

/** "xyz:" selects the Hyperliquid HIP-3 xyz dex explicitly (xyz:STX is a stock, STX a coin). */
export const NEWS_SYMBOL_INPUT = /^(?:xyz:)?[A-Z0-9\p{Script=Han}]{1,25}$/u;

/** Chart symbol as typed or clicked: uppercase, except the lowercase dex prefix ("xyz:stx" → "xyz:STX"). */
export function normalizeNewsSymbol(value: string): string {
  const text = value.trim();
  return /^xyz:/i.test(text) ? `xyz:${text.slice(4).trim().toUpperCase()}` : text.toUpperCase();
}

export function parseNewsMarketSymbol(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = normalizeNewsSymbol(value);
  const symbol = normalized.length > 4 && !normalized.startsWith("xyz:") ? normalized.replace(/USDT$/, "") : normalized;
  return NEWS_SYMBOL_INPUT.test(symbol) ? symbol : undefined;
}

export function parseNewsMarketVenue(value: unknown): TradeVenue | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "binance" || normalized === "hyperliquid" ? normalized : undefined;
}

/** Chart symbol for a position's contract. Keeps the xyz: dex so the stock never turns into a same-named coin. */
export function newsPositionSymbol(contract: string, venue: TradeVenue): string {
  if (venue === "hyperliquid" && /^xyz:/i.test(contract)) return normalizeNewsSymbol(contract);
  // Hyperliquid uses kPEPE for the contract and PEPE for the chart lookup.
  return normalizeNewsSymbol(venue === "hyperliquid" ? contract.replace(/^k(?=[A-Z0-9])/, "") : contract);
}

export function newsExecutionSymbol(pair: string, venue: TradeVenue): string {
  return venue === "binance" ? pair.replace(/USDT$/, "") : pair;
}

/** Margin available for a contract: Hyperliquid HIP-3 dexes (xyz:NVDA) have their own balance. */
export function tradeAvailable(account: Pick<TradeAccount, "availableBalance" | "availableByDex"> | null | undefined, venue: TradeVenue, contract: string | null | undefined): number | null {
  if (!account) return null;
  if (venue !== "hyperliquid" || !account.availableByDex) return account.availableBalance;
  const dex = contract?.includes(":") ? contract.split(":")[0] : "";
  return account.availableByDex[dex] ?? null;
}

export function tradeAmountPresets(
  orderLimit: number,
  balance: number | null | undefined,
  leverage: number,
) {
  // Apply the cap before splitting so each shortcut selects a distinct amount.
  const base = Math.min(orderLimit, (balance ?? 0) * leverage);
  const percentages = [25, 50, 75, 100]
    .map(percent => ({ percent, amount: Math.floor(base * (percent / 100)) }))
    .filter(({ amount }, index, all) =>
      amount > 0 && amount !== all[index + 1]?.amount
    );
  const fixed = [50, 100, 200, 500].filter(amount =>
    amount <= base && !percentages.some(preset => preset.amount === amount)
  );
  return { fixed, percentages, capped: base === orderLimit };
}

export function normalizeNewsOrder<T extends Partial<TradeRequest>>(order: T): T {
  const normalized = { ...order };
  if (normalized.type === "market") delete normalized.limitPrice;
  if (normalized.reduceOnly) {
    delete normalized.stopLossPct;
    delete normalized.takeProfitPct;
  }
  return normalized;
}

export function formatNewsMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "--";
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

export function tradeConfirmationKey(order: Partial<TradeRequest>): string {
  return JSON.stringify([
    order.venue,
    order.symbol,
    order.side,
    order.type,
    order.notional,
    order.leverage,
    order.limitPrice,
    order.stopLossPct,
    order.takeProfitPct,
    order.reduceOnly,
    order.closeFraction,
    order.newsId,
  ]);
}

export async function readNewsJson<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const data = await response.json();
  if (!response.ok)
    throw new Error(data.error || `请求失败 (${response.status})`);
  return data as T;
}
