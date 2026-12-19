export type NewsCoin = {
  symbol: string;
  assetId: string | null;
  marketCapAtPublish: number | null;
};
export type NewsAiPair = { symbol: string; venue: TradeVenue; pair: string };
export type NewsItem = {
  aiPairs?: NewsAiPair[];
  id: string;
  no: number | null;
  publishedAt: number;
  receivedAt: number;
  channels: string[];
  kind: string;
  source: string;
  sourceName: string;
  title: string;
  original: string;
  url: string;
  images: string[];
  coins: NewsCoin[];
  digest: string[];
  score: number;
  /** Stable store-computed identity hash shared across WS placeholder and canonical MCP merge. */
  identity?: string;
  /** Prior IDs merged into this canonical record (for example `ws:...` promoted to official `no`). */
  aliases?: string[];
};
export type NewsWorkerStatus = {
  enabled: boolean;
  connected: boolean;
  updatedAt: number | null;
  lastMessageAt: number | null;
  error: string | null;
};
export type NewsFeed = {
  items: NewsItem[];
  nextCursor: string | null;
  status: NewsWorkerStatus;
  /** Server wall-clock timestamp (UTC ms) when this feed snapshot was read. */
  serverTime?: number;
};
export type NewsSourceSummary = {
  source: string;
  name: string;
  count: number;
  count24h: number;
  lastAt: number | null;
  blocked: boolean;
};
export type NewsCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
export type NewsMarket = {
  symbol: string;
  pair: string | null;
  venue: "binance" | "hyperliquid";
  tradable: boolean;
  /** Other contracts the same bare name selects explicitly (Hyperliquid native STX vs xyz:STX). */
  alternatives?: string[];
  price: number | null;
  /** Change since today's 00:00 SGT on Binance (src/lib/sgt-day.ts); Hyperliquid still reports its own prevDayPx (UTC day). Name kept for compatibility. */
  change24h: number | null;
  /** The 00:00 SGT that change24h is measured from; the page drops the change once its own SGT day moves on. */
  changeDayStartMs?: number | null;
  marketCap: number | null;
  fdv: number | null;
  volume24h: number | null;
  fundingRate: number | null;
  openInterest: number | null;
  candles: NewsCandle[];
  fetchedAt: number;
  error: string | null;
};
export type NewsReaction = { minutes: number; change: number | null };
export type NewsDetail = {
  item: NewsItem;
  relatedNews: NewsItem[];
  reactions: NewsReaction[];
  signals: { title: string; occurredAt: string; url: string }[];
};

export type TradeVenue = "binance" | "hyperliquid";
export type TradePosition = {
  symbol: string;
  side: "long" | "short";
  size: number;
  notional: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  liquidationPrice: number | null;
  leverage: number;
};
export type TradeOrder = {
  id: string;
  symbol: string;
  side: string;
  type: string;
  price: number | null;
  size: number;
  status: string;
  createdAt: number;
};
export type TradeAccount = {
  venue: TradeVenue;
  configured: boolean;
  connected: boolean;
  availableBalance: number | null;
  /** Hyperliquid Standard mode: withdrawable per perp dex ("" native, "xyz" HIP-3). */
  availableByDex?: Record<string, number> | null;
  /** Why the trader refuses new positions on this account (closing still works). */
  openBlocked?: string | null;
  equity: number | null;
  positions: TradePosition[];
  orders: TradeOrder[];
  error: string | null;
  updatedAt: number | null;
};
export type TradeLimits = {
  maxOrderNotional: number;
  maxSymbolNotional: number;
  maxTotalNotional: number;
  maxLeverage: number;
  maxDailyLoss: number;
  slippagePct: number;
};
export type TradeStatus = {
  enabled: boolean;
  mode: "readonly" | "live";
  unlocked: boolean;
  unlockExpiresAt: number | null; // Unix milliseconds, set by the web server.
  csrfToken: string;
  accounts: TradeAccount[];
  limits: TradeLimits;
  logs: {
    id: string;
    createdAt: number;
    venue: string;
    symbol: string;
    status: string;
    message: string;
  }[];
  error: string | null;
  fills?: TradeFill[];
};
export type TradeFill = {
  id: string;
  venue: TradeVenue;
  symbol: string;
  side: "buy" | "sell";
  price: number;
  size: number;
  createdAt: number;
  fee: number | null;
};
export type TradeRequest = {
  clientOrderId: string;
  venue: TradeVenue;
  symbol: string;
  side: "buy" | "sell";
  type: "market" | "limit";
  notional: number;
  leverage: number;
  limitPrice?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  reduceOnly?: boolean;
  closeFraction?: number;
  newsId?: string;
};
