import { existsSync } from "node:fs";
import { dayOpenFromKlines, sgtDayChangePct, sgtDayStartMs, type DayOpen } from "./sgt-day.ts";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { eqnArray, eqnNumber, eqnObject, eqnText, isEqnSymbol } from "./eqn-news-core.ts";
import { eqnFetchText, eqnRetryDelay, eqnWait, EqnUpstreamError } from "./eqn-news-client.ts";
import type { NewsCandle, NewsMarket, NewsReaction } from "./news-terminal-types.ts";
import { normalizeNewsSymbol } from "./news-terminal-client.ts";

export const EQN_MARKET_INTERVALS = { "1m": 60000, "5m": 300000, "15m": 900000, "1h": 3600000, "4h": 14400000, "1d": 86400000 } as const;
export type EqnMarketRequest = { symbol: string; venue: "binance" | "hyperliquid"; interval: keyof typeof EQN_MARKET_INTERVALS; assetId?: string | null };
export type EqnMarketView = "full" | "chart" | "stats";
export type EqnAsset = { symbol: string; pair: string; multiplier: number; tradable: boolean; alternatives?: string[] };
// What the trader service accepts as an order symbol (trader/core.py SYMBOLS): Binance base asset
// (ASCII or Han), Hyperliquid native or xyz:NAME. Anything else stays chart-only.
const HAN_RANGES = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const TRADER_SYMBOL = { binance: new RegExp(`^[A-Za-z0-9${HAN_RANGES}]{1,24}$`, "u"), hyperliquid: /^(?:xyz:)?[A-Za-z0-9]{1,24}$/ };
// Only cross-name/asset-id equivalences live here. New exact venue tickers do not need a registry entry.
const ASSET_IDS: Record<string, string[]> = {
  BTC: ["bitcoin"], ETH: ["ethereum"], SOL: ["solana"], BNB: ["binancecoin"], XRP: ["ripple"], DOGE: ["dogecoin"],
  ADA: ["cardano"], AVAX: ["avalanche-2"], LINK: ["chainlink"], DOT: ["polkadot"], LTC: ["litecoin"], BCH: ["bitcoin-cash"],
  SUI: ["sui"], APT: ["aptos"], ARB: ["arbitrum"], OP: ["optimism"], HYPE: ["hyperliquid"], TON: ["the-open-network"],
  PEPE: ["pepe"], SHIB: ["shiba-inu"], BONK: ["bonk"], FLOKI: ["floki"], LUNC: ["terra-luna"], XEC: ["ecash"],
  WIF: ["dogwifcoin"], TRUMP: ["official-trump"], UNI: ["uniswap"], AAVE: ["aave"], CRV: ["curve-dao-token"],
  ENA: ["ethena"], ONDO: ["ondo-finance"], INJ: ["injective-protocol"], NEAR: ["near"], SEI: ["sei-network"],
  TIA: ["celestia"], FIL: ["filecoin"], ATOM: ["cosmos"], ETC: ["ethereum-classic"], TRX: ["tron"], XLM: ["stellar"],
  WLD: ["worldcoin-wld"], RENDER: ["render-token"], TAO: ["bittensor"], FET: ["fetch-ai"], PENDLE: ["pendle"],
  JUP: ["jupiter-exchange-solana"], PYTH: ["pyth-network"], JTO: ["jito-governance-token"], EIGEN: ["eigenlayer"],
};
const SCALED: Record<string, { binance: string; hyperliquid: string }> = {
  PEPE: { binance: "1000PEPE", hyperliquid: "kPEPE" }, SHIB: { binance: "1000SHIB", hyperliquid: "kSHIB" },
  BONK: { binance: "1000BONK", hyperliquid: "kBONK" }, FLOKI: { binance: "1000FLOKI", hyperliquid: "kFLOKI" },
  LUNC: { binance: "1000LUNC", hyperliquid: "kLUNC" }, XEC: { binance: "1000XEC", hyperliquid: "kXEC" },
  SATS: { binance: "1000SATS", hyperliquid: "kSATS" }, RATS: { binance: "1000RATS", hyperliquid: "kRATS" },
  CAT: { binance: "1000CAT", hyperliquid: "kCAT" }, CHEEMS: { binance: "1000CHEEMS", hyperliquid: "kCHEEMS" },
  NEIRO: { binance: "1000NEIRO", hyperliquid: "kNEIRO" }, WHY: { binance: "1000WHY", hyperliquid: "kWHY" },
};
// Explicit cross-exchange names for the same contract (Bybit LONGXIAUSDT is Binance 龙虾USDT).
const NAMED: Record<string, Partial<Record<EqnMarketRequest["venue"], string>>> = { LONGXIA: { binance: "龙虾" } };
// Common names for commodity contracts each venue actually lists (Binance TRADIFI_PERPETUAL base asset,
// Hyperliquid xyz dex coin). Checked against both live listings 2026-12-18; nothing here is guessed.
export const COMMODITIES: { names: string[]; binance: string; hyperliquid: string }[] = [
  { names: ["XAU", "GOLD", "黄金"], binance: "XAU", hyperliquid: "GOLD" },
  { names: ["XAG", "SILVER", "白银"], binance: "XAG", hyperliquid: "SILVER" },
  { names: ["XPT", "PLATINUM", "铂金"], binance: "XPT", hyperliquid: "PLATINUM" },
  { names: ["XPD", "PALLADIUM", "钯金"], binance: "XPD", hyperliquid: "PALLADIUM" },
  { names: ["COPPER", "铜", "期铜"], binance: "COPPER", hyperliquid: "COPPER" },
  { names: ["CL", "WTI", "OIL", "原油", "美油", "美原油"], binance: "CL", hyperliquid: "CL" },
  { names: ["BZ", "BRENT", "BRENTOIL", "布油", "布伦特"], binance: "BZ", hyperliquid: "BRENTOIL" },
  { names: ["NATGAS", "NG", "天然气"], binance: "NATGAS", hyperliquid: "NATGAS" },
];
const COMMODITY_NAMES = new Map(COMMODITIES.flatMap((entry) => entry.names.map((name) => [name, entry] as const)));
export function resolveEqnAsset(symbol: string, venue: EqnMarketRequest["venue"], metadata: unknown[], assetId?: string | null): EqnAsset | null {
  const requested = normalizeNewsSymbol(symbol);
  // "xyz:NAME" asks for the TradFi contract only (Hyperliquid xyz dex, Binance TRADIFI_PERPETUAL); it never
  // falls back to a same-named crypto perpetual.
  const explicit = requested.startsWith("xyz:");
  const name = explicit ? requested.slice(4) : requested;
  if (!isEqnSymbol(name)) return null;
  // For known major tickers in ASSET_IDS, reject mismatched assetIds to prevent lookalike token spoofing.
  // For newly listed / long-tail tokens not in ASSET_IDS, allow unique exact venue perpetual matches.
  const knownIds = ASSET_IDS[name];
  if (!explicit && assetId && knownIds && !knownIds.includes(assetId.replace(/^coingecko:/, ""))) return null;
  const rows = metadata.map(eqnObject);
  const scaledFallback = venue === "binance" ? `1000${name}` : `k${name}`;
  const scaledCandidate = SCALED[name]?.[venue] ?? scaledFallback;
  const unique = (values: (string | undefined)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))];
  // Commodity names (黄金, GOLD...) only ever pick TradFi contracts, so a same-named coin cannot take them.
  const crypto = { market: venue === "binance" ? "PERPETUAL" : "", candidates: unique([name, scaledCandidate, NAMED[name]?.[venue]]) };
  const tradfi = { market: venue === "binance" ? "TRADIFI_PERPETUAL" : "xyz", candidates: unique([name, COMMODITY_NAMES.get(name)?.[venue]]) };
  const find = (kind: typeof crypto) => {
    for (const candidate of kind.candidates) {
      const matches = rows.filter((row) => venue === "binance"
        ? row.baseAsset === candidate && row.quoteAsset === "USDT" && row.status === "TRADING" && row.contractType === kind.market && row.symbol === `${candidate}USDT`
        : row.name === (kind.market ? `${kind.market}:${candidate}` : candidate) && row.isDelisted !== true);
      if (matches.length === 1) return { row: matches[0], candidate, kind };
    }
    return null;
  };
  // Crypto perpetuals win over TradFi of the same bare name; "xyz:" selects TradFi explicitly.
  const found = explicit ? find(tradfi) : find(crypto) ?? find(tradfi);
  if (!found) return null;
  const pair = String(venue === "binance" ? found.row.symbol : found.row.name);
  const execution = venue === "binance" ? pair.replace(/USDT$/, "") : pair;
  // Tradable exactly when the trader would accept it: USDT-margined on Binance, a symbol it can sign.
  const tradable = TRADER_SYMBOL[venue].test(execution) && (venue !== "binance" || found.row.marginAsset === "USDT");
  const asset: EqnAsset = { symbol: requested, pair, multiplier: found.kind === crypto && found.candidate === scaledCandidate && found.candidate !== name ? 1000 : 1, tradable };
  // Hyperliquid can list one bare name twice (native STX coin, xyz:STX stock): offer the other explicitly.
  if (venue === "hyperliquid") {
    const other = found.kind === crypto ? find(tradfi) : find(crypto);
    if (other) asset.alternatives = [found.kind === crypto ? `xyz:${name}` : name];
  }
  return asset;
}

export function parseEqnMarketQuery(params: URLSearchParams): EqnMarketRequest {
  const symbol = normalizeNewsSymbol(params.get("symbol") || "BTC");
  const venue = params.get("venue") || "binance";
  const interval = params.get("interval") || "1m";
  const assetId = params.get("assetId");
  if (!isEqnSymbol(symbol.replace(/^xyz:/, ""))) throw new Error("Invalid symbol");
  if (venue !== "binance" && venue !== "hyperliquid") throw new Error("Invalid venue");
  if (!Object.hasOwn(EQN_MARKET_INTERVALS, interval)) throw new Error("Invalid interval");
  if ((assetId?.length ?? 0) > 160) throw new Error("Invalid assetId");
  return { symbol, venue, interval: interval as EqnMarketRequest["interval"], assetId };
}

export function calculateEqnReactions(publishedAt: number, candles: NewsCandle[], now = Date.now(), windows = [1, 5, 15, 60]): NewsReaction[] {
  const sorted = candles.filter((c) => Number.isFinite(c.time) && c.open > 0).sort((a, b) => a.time - b.time);
  const atOrAfter = (time: number) => sorted.find((c) => c.time >= time && c.time < time + 60000 && c.time <= now);
  const baseline = atOrAfter(publishedAt);
  return windows.map((minutes) => {
    const target = publishedAt + minutes * 60000;
    const candle = target <= now ? atOrAfter(target) : undefined;
    return { minutes, change: baseline && candle ? (candle.open / baseline.open - 1) * 100 : null };
  });
}

export function readEqnMarketContext(pair: string, since?: number, path = process.env.MARKET_ALERTS_DB?.trim() || getRuntimeDataPath(process.env, "market-alerts", "alerts.sqlite")) {
  const empty = { marketCap: null as number | null, fdv: null as number | null, ticker: null as EqnTickerSnapshot | null, signals: [] as { title: string; occurredAt: string; url: string }[] };
  const signalsPath = process.env.MARKET_SIGNALS_DB?.trim() || getRuntimeDataPath(process.env, "market-alerts", "signals.sqlite");
  let db: DatabaseSync | undefined;
  try {
    if (existsSync(path)) {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout=1000");
    const hasTable = (name: string) => Boolean(db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
    // SELECT * tolerates older market-alert schemas that predate the price snapshot columns.
    const ticker = hasTable("market_alert_tickers") ? db.prepare("SELECT * FROM market_alert_tickers WHERE symbol=?").get(pair) : undefined;
    // Old valuations are not current market data. Never derive FDV from a guessed supply.
    if (ticker && Date.now() - Date.parse(String(ticker.valuation_updated_at)) < 86400000) {
      empty.marketCap = eqnNumber(ticker.market_cap_usd); empty.fdv = eqnNumber(ticker.fdv_usd);
    }
    const price = eqnNumber(ticker?.price); const updatedAt = Date.parse(String(ticker?.updated_at));
    if (price !== null && price > 0 && Number.isFinite(updatedAt)) empty.ticker = { price, change24h: eqnNumber(ticker!.pct_24h), volume24h: eqnNumber(ticker!.quote_volume), updatedAt };
    if (since !== undefined && hasTable("market_alert_events")) {
      empty.signals = db.prepare("SELECT id,type,stage,occurred_at FROM market_alert_events WHERE symbol=? AND occurred_at>=? ORDER BY occurred_at DESC LIMIT 20").all(pair, new Date(since).toISOString()).map((row) => ({
        title: `${eqnText(row.type, 40)} ${eqnText(row.stage, 160)} `.trim(), occurredAt: String(row.occurred_at), url: `/alerts?symbol=${encodeURIComponent(pair)}&event=${encodeURIComponent(String(row.id))}`,
      }));
    }
    }
  } catch { /* Existing market database is optional and may be migrating. */ }
  finally { db?.close(); }
  if (since !== undefined && existsSync(signalsPath)) {
    let signals: DatabaseSync | undefined;
    try {
      signals = new DatabaseSync(signalsPath, { readOnly: true });
      signals.exec("PRAGMA busy_timeout=1000");
      const rows = signals.prepare("SELECT id,kind,signal_at FROM market_signals WHERE symbol=? AND signal_at>=? ORDER BY signal_at DESC LIMIT 20").all(pair, new Date(since).toISOString());
      empty.signals.push(...rows.map((row) => ({ title: eqnText(row.kind, 160), occurredAt: String(row.signal_at), url: `/alerts?symbol=${encodeURIComponent(pair)}&signal=${encodeURIComponent(String(row.id))}` })));
    } catch { /* Signal strategy storage is independent from market alert/ticker storage. */ }
    finally { signals?.close(); }
  }
  empty.signals = empty.signals.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, 20);
  return empty;
}

/**
 * Today's 00:00 SGT open from one fetch. Throws when the 00:00 candle is not there yet, so `cached` keeps no
 * empty result and the next poll asks again.
 */
export async function sgtDayOpen(dayStart: number, fetch: () => Promise<unknown>, rows: (value: unknown) => unknown[][]) {
  const value = await fetch();
  const open = dayOpenFromKlines(Array.isArray(value) ? rows(value) : null, dayStart);
  if (!open) throw new Error("00:00 SGT candle not available yet");
  return open;
}

/** Hyperliquid candleSnapshot rows ({ t, o, ... }) as Binance-style [openTime, open] rows for dayOpenFromKlines. */
export function hlCandleRows(value: unknown): unknown[][] {
  return Array.isArray(value) ? value.map((row) => { const r = eqnObject(row); return [Number(r.t), r.o]; }) : [];
}

export type EqnTickerSnapshot = { price: number; change24h: number | null; volume24h: number | null; updatedAt: number };
// Shared with the market-alert worker. Interactive chart requests may jump at most 1s of background backlog,
// but they still advance the shared slot and always honor a Binance 429/418 block.
export interface EqnBinanceRateLimit { reserve(now: number, priority?: boolean): number; defer(until: number): void }
function existingBinanceRateLimit(): EqnBinanceRateLimit {
  const path = () => process.env.MARKET_ALERTS_DB?.trim() || getRuntimeDataPath(process.env, "market-alerts", "alerts.sqlite");
  const withDb = <T>(fallback: T, fn: (db: DatabaseSync) => T): T => {
    if (!existsSync(path())) return fallback;
    let db: DatabaseSync | undefined;
    try { db = new DatabaseSync(path()); db.exec("PRAGMA busy_timeout=1000"); return fn(db); }
    catch { return fallback; }
    finally { db?.close(); }
  };
  return {
    reserve(now, priority = false) {
      return withDb(0, (db) => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const state = db.prepare("SELECT next_request_at,blocked_until FROM market_alert_binance_rate_limit WHERE id=1").get();
          const next = Number(state?.next_request_at ?? 0); const blocked = Number(state?.blocked_until ?? 0);
          const ready = Math.max(now, blocked, priority ? Math.min(next, now + 1000) : next);
          if (ready - now < 10000) db.prepare("UPDATE market_alert_binance_rate_limit SET next_request_at=?,updated_at=? WHERE id=1").run(Math.max(next, ready) + 200, new Date(now).toISOString());
          db.exec("COMMIT"); return ready - now;
        } catch (e) { db.exec("ROLLBACK"); throw e; }
      });
    },
    defer(until) { withDb(undefined, (db) => { db.prepare("UPDATE market_alert_binance_rate_limit SET blocked_until=MAX(blocked_until,?),updated_at=? WHERE id=1").run(until, new Date().toISOString()); }); },
  };
}

type MarketRuntime = {
  fetch?: typeof fetch; now?: () => number; signal?: AbortSignal; sleep?: (ms: number) => Promise<void>;
  valuations?: (pair: string) => { marketCap: number | null; fdv: number | null; ticker?: EqnTickerSnapshot | null };
  rateLimit?: EqnBinanceRateLimit | null;
  optionalWaitMs?: number;
};
function normalizeCandle(value: unknown, venue: EqnMarketRequest["venue"]): NewsCandle | null {
  const row = eqnObject(value); const arr = eqnArray(value);
  const values = venue === "binance" ? arr.slice(0, 6).map(eqnNumber) : [row.t, row.o, row.h, row.l, row.c, row.v].map(eqnNumber);
  if (values.length !== 6 || values.some((x) => x === null)) return null;
  const [time, open, high, low, close, volume] = values as number[];
  if (time <= 0 || Math.min(open, high, low, close) <= 0 || high < Math.max(open, close, low) || low > Math.min(open, close) || volume < 0) return null;
  return { time, open, high, low, close, volume };
}

export function createEqnMarketClient(runtime: MarketRuntime = {}) {
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? ((ms) => eqnWait(ms, runtime.signal));
  const rateLimit = runtime.rateLimit === undefined ? existingBinanceRateLimit() : runtime.rateLimit;
  const cache = new Map<string, { expires: number; value: unknown }>();
  const flights = new Map<string, Promise<unknown>>();
  const stale = new Map<string, unknown>();
  const metadataLoadedAt = new Map<string, number>();
  const metadataRefreshRetryAt = new Map<string, number>();
  const recentCandles = new Map<string, NewsCandle[]>();
  const cooldown = { binance: 0, hyperliquid: 0 };
  let queue = Promise.resolve();
  let nextAt = 0;
  async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const entry = cache.get(key);
    if (entry && entry.expires > now()) { cache.delete(key); cache.set(key, entry); return entry.value as T; }
    if (flights.has(key)) return flights.get(key) as Promise<T>;
    if (flights.size >= 24) throw new EqnUpstreamError("Market request capacity reached", 503);
    const flight = fn().then((value) => {
      cache.delete(key); cache.set(key, { expires: now() + ttl, value });
      if (key.startsWith("metadata:")) {
        stale.set(key, value);
        metadataLoadedAt.set(key, now());
      }
      while (cache.size > 128) cache.delete(cache.keys().next().value!);
      return value;
    }).finally(() => flights.delete(key));
    flights.set(key, flight); return flight;
  }
  // Exchange metadata changes rarely: serve the previous copy instantly and refresh it in the background.
  async function revalidated<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const entry = cache.get(key);
    const previous = stale.get(key) as T | undefined;
    if ((!entry || entry.expires <= now()) && previous !== undefined) {
      cached(key, ttl, fn).catch(() => {});
      return previous;
    }
    return cached(key, ttl, fn);
  }
  async function json(venue: EqnMarketRequest["venue"], url: string, body?: unknown, priority = false): Promise<unknown> {
    const blocked = cooldown[venue] - now();
    if (blocked > 0) throw new EqnUpstreamError("Market upstream cooling down", 429, cooldown[venue]);
    // Background reservations wait outside the dispatch queue so they cannot hold an interactive chart behind them.
    const reservedWait = venue === "binance" ? rateLimit?.reserve(now(), priority) ?? 0 : 0;
    if (reservedWait >= 10000) throw new EqnUpstreamError("Market upstream busy; retry later", 429);
    if (reservedWait > 0) await sleep(reservedWait);
    const reservation = queue.then(async () => {
      const wait = Math.max(0, nextAt - now());
      if (wait) await sleep(wait);
      if (cooldown[venue] > now()) throw new EqnUpstreamError("Market upstream cooling down", 429, cooldown[venue]);
      nextAt = now() + 200;
    });
    queue = reservation.catch(() => {});
    await reservation;
    const { response, text } = await eqnFetchText(url, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}, { ...runtime, timeoutMs: 8000 });
    if (response.status === 429 || response.status === 418) {
      cooldown[venue] = now() + eqnRetryDelay(response.headers.get("retry-after"), now());
      if (venue === "binance") rateLimit?.defer(cooldown[venue]);
      throw new EqnUpstreamError("Market upstream rate limited", 429, cooldown[venue]);
    }
    if (!response.ok) throw new EqnUpstreamError(`Market upstream HTTP ${response.status}`, response.status);
    return JSON.parse(text);
  }
  const binance = (path: string, priority = false) => json("binance", `https://fapi.binance.com/fapi/v1/${path}`, undefined, priority);
  const hl = (body: unknown) => json("hyperliquid", "https://api.hyperliquid.xyz/info", body);
  const binanceMetadataLoader = async () => {
    const value = eqnObject(await binance("exchangeInfo", true));
    if (!Array.isArray(value.symbols)) throw new EqnUpstreamError("Binance metadata unavailable");
    return { rows: value.symbols, contexts: [] as unknown[], quotedAt: [] as number[] };
  };
  const hyperliquidMetadataLoader = async () => {
    // Hyperliquid contexts carry no exchange timestamp: each group (main, xyz) records when its own request was
    // sent, so a quote asked for before 00:00 SGT is never paired with today's open.
    const read = async (dex?: string) => {
      const askedAt = now();
      const value = eqnArray(await hl(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" }));
      const rows = eqnObject(value[0]).universe;
      if (!Array.isArray(rows) || !Array.isArray(value[1]) || rows.length !== value[1].length) throw new EqnUpstreamError("Hyperliquid metadata unavailable");
      return { rows: rows as unknown[], contexts: value[1] as unknown[], quotedAt: rows.map(() => askedAt) };
    };
    const main = await read();
    // The HIP-3 xyz dex carries equity charts such as xyz:NVDA; main-market crypto must keep working if it is unavailable.
    const xyz = await read("xyz").catch(() => ({ rows: [] as unknown[], contexts: [] as unknown[], quotedAt: [] as number[] }));
    return { rows: [...main.rows, ...xyz.rows], contexts: [...main.contexts, ...xyz.contexts], quotedAt: [...main.quotedAt, ...xyz.quotedAt] };
  };
  async function metadata(venue: EqnMarketRequest["venue"]) {
    if (venue === "binance") return revalidated("metadata:binance", 300000, binanceMetadataLoader);
    return revalidated("metadata:hyperliquid", 15000, hyperliquidMetadataLoader);
  }
  function refreshMetadata(venue: EqnMarketRequest["venue"]) {
    if (venue === "binance") return cached("metadata:binance", 300000, binanceMetadataLoader);
    return cached("metadata:hyperliquid", 15000, hyperliquidMetadataLoader);
  }
  async function asset(request: EqnMarketRequest) {
    const meta = await metadata(request.venue);
    return { mapping: resolveEqnAsset(request.symbol, request.venue, meta.rows, request.assetId), meta };
  }
  async function getCandles(request: EqnMarketRequest, start?: number, end?: number): Promise<NewsCandle[]> {
    const { mapping } = await asset(request);
    if (!mapping) return [];
    const endTime = end ?? now();
    const step = EQN_MARKET_INTERVALS[request.interval];
    const windowStart = Math.floor(endTime / step) * step - step * 499;
    const historyKey = `${request.venue}:${mapping.pair}:${request.interval}`;
    const previous = start === undefined && end === undefined ? recentCandles.get(historyKey) : undefined;
    // Re-fetch the last open candle too. A long absence naturally falls back to the full window.
    const startTime = start ?? Math.max(windowStart, previous?.at(-1)?.time ?? windowStart);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime || endTime - startTime > step * 1440) throw new Error("Invalid candle window");
    const key = `candles:${request.venue}:${mapping.pair}:${request.interval}:${start === undefined ? "recent" : startTime}:${end === undefined ? "now" : endTime}`;
    return cached(key, 15000, async () => {
      const limit = String(Math.min(1500, Math.max(1, Math.floor(endTime / step) - Math.ceil(startTime / step) + 1)));
      const response = request.venue === "binance"
        ? await binance(`klines?${new URLSearchParams({ symbol: mapping.pair, interval: request.interval, limit, startTime: String(Math.floor(startTime)), endTime: String(Math.floor(endTime)) })}`, true)
        : await hl({ type: "candleSnapshot", req: { coin: mapping.pair, interval: request.interval, startTime: Math.floor(startTime), endTime: Math.floor(endTime) } });
      if (!Array.isArray(response)) throw new EqnUpstreamError("Candle data unavailable");
      const candles = response.slice(0, 1440).map((row) => normalizeCandle(row, request.venue)).filter((x): x is NewsCandle => x !== null);
      if (!candles.length) return [];
      const merged = [...new Map([...(previous ?? []), ...candles].map((candle) => [candle.time, candle])).values()]
        .filter((candle) => candle.time >= (start ?? windowStart) && candle.time <= endTime)
        .sort((a, b) => a.time - b.time);
      if (start === undefined && end === undefined) {
        recentCandles.delete(historyKey);
        recentCandles.set(historyKey, merged.slice(-500));
        while (recentCandles.size > 64) recentCandles.delete(recentCandles.keys().next().value!);
      }
      return merged;
    });
  }
  async function loadMarket(request: EqnMarketRequest, view: EqnMarketView): Promise<NewsMarket> {
    const result: NewsMarket = { symbol: request.symbol, pair: null, venue: request.venue, tradable: false, price: null, change24h: null, marketCap: null, fdv: null, volume24h: null, fundingRate: null, openInterest: null, candles: [], fetchedAt: now(), error: null };
    const errors: string[] = [];
    try {
      const { mapping, meta } = await asset(request);
      if (!mapping) { result.error = `${request.venue === "binance" ? "币安" : "Hyperliquid"}暂无 ${request.symbol} 合约行情`; return result; }
      result.pair = mapping.pair; result.tradable = mapping.tradable;
      if (mapping.alternatives) result.alternatives = mapping.alternatives;
      if (view === "chart") {
        result.candles = (await getCandles(request)).map((candle) => ({ ...candle, time: Math.floor(candle.time / 1000) }));
        result.price = result.candles.at(-1)?.close ?? null;
        result.error = result.candles.length ? null : "Candles empty";
        result.fetchedAt = now();
        return result;
      }
      const valuationPair = request.venue === "binance" ? mapping.pair : `${SCALED[request.symbol]?.binance ?? request.symbol}USDT`;
      const valuation = (runtime.valuations ?? readEqnMarketContext)(valuationPair);
      result.marketCap = valuation.marketCap; result.fdv = valuation.fdv;
      let settled = false;
      const capture = async <T>(label: string, fn: () => Promise<T>, apply: (value: T) => void) => {
        try { apply(await fn()); } catch { errors.push(`${label} unavailable`); }
      };
      // Display-only fields must not hold the chart hostage. Late results still warm the cache for the next poll.
      const optional = <T>(fn: () => Promise<T>, apply: (value: T) => void) => {
        const task = fn().then((value) => { if (!settled) apply(value); }, () => {});
        if (view === "stats") return task;
        return Promise.race([task, new Promise<void>((resolve) => setTimeout(resolve, runtime.optionalWaitMs ?? 1200))]);
      };
      const candles = view === "stats" ? Promise.resolve() : capture("Candles", () => getCandles(request), (value) => { result.candles = value; if (!value.length) errors.push("Candles empty"); });
      if (request.venue === "binance") {
        // Today's change: price / today's 00:00 SGT open (src/lib/sgt-day.ts). Every cache key carries the SGT day,
        // so nothing from before midnight is served after it, and a price older than midnight is never compared.
        const dayStart = sgtDayStartMs(now());
        let dayOpen: DayOpen | null = null;
        let priceAtMs: number | null = null;
        await Promise.all([
          candles,
          optional(() => cached(`ticker:${mapping.pair}:${dayStart}`, 15000, () => binance(`ticker/24hr?symbol=${encodeURIComponent(mapping.pair)}`, view === "stats")), (value) => {
            const ticker = eqnObject(value);
            // The exchange's own quote time (closeTime), not when our response finished; missing → no change.
            result.price = eqnNumber(ticker.lastPrice); priceAtMs = eqnNumber(ticker.closeTime) ?? 0;
            result.volume24h = eqnNumber(ticker.quoteVolume);
          }),
          optional(() => cached(`dayopen:${mapping.pair}:${dayStart}`, 3600000, () => sgtDayOpen(dayStart, () => binance(`klines?symbol=${encodeURIComponent(mapping.pair)}&interval=1h&startTime=${dayStart}&limit=1`, view === "stats"), (value) => value as unknown[][])), (value) => {
            dayOpen = value;
          }),
          optional(() => cached(`funding:${mapping.pair}`, 30000, () => binance(`premiumIndex?symbol=${encodeURIComponent(mapping.pair)}`, view === "stats")), (value) => { result.fundingRate = eqnNumber(eqnObject(value).lastFundingRate); }),
          optional(() => cached(`oi:${mapping.pair}`, 30000, () => binance(`openInterest?symbol=${encodeURIComponent(mapping.pair)}`, view === "stats")), (value) => { result.openInterest = eqnNumber(eqnObject(value).openInterest); }),
        ]);
        settled = true;
        // The current candle close is live; the market-alert snapshot fills 24h volume while the ticker cache warms.
        if (result.price === null) {
          const last = result.candles.at(-1);
          const snap = valuation.ticker && now() - valuation.ticker.updatedAt < 180000 ? valuation.ticker : null;
          if (last) { result.price = last.close; priceAtMs = last.time + 1; }
          else if (snap) { result.price = snap.price; priceAtMs = snap.updatedAt; }
        }
        result.change24h = sgtDayChangePct({ price: result.price, priceAtMs, open: dayOpen, nowMs: now() });
        result.changeDayStartMs = result.change24h === null ? null : dayStart;
        if (result.volume24h === null && valuation.ticker && now() - valuation.ticker.updatedAt < 180000) result.volume24h = valuation.ticker.volume24h;
        if (result.price === null) errors.push("Ticker price missing");
      } else {
        const index = meta.rows.findIndex((row) => eqnObject(row).name === mapping.pair);
        const ticker = eqnObject(meta.contexts[index]); const price = eqnNumber(ticker.markPx);
        result.price = price;
        // Today's change from 00:00 SGT like the rest of the site, not the venue's prevDayPx (UTC day). The base is
        // this market's own Hyperliquid 1h candle at 16:00 UTC, so price and base come from one venue; none → "—".
        const dayStart = sgtDayStartMs(now());
        let dayOpen: DayOpen | null = null;
        await optional(() => cached(`hl-dayopen:${mapping.pair}:${dayStart}`, 3600000, () => sgtDayOpen(dayStart,
          () => hl({ type: "candleSnapshot", req: { coin: mapping.pair, interval: "1h", startTime: dayStart, endTime: dayStart + 3600000 } }), hlCandleRows)),
        (value) => { dayOpen = value; });
        result.change24h = sgtDayChangePct({ price, priceAtMs: meta.quotedAt[index] ?? 0, open: dayOpen, nowMs: now() });
        result.changeDayStartMs = result.change24h === null ? null : dayStart;
        result.volume24h = eqnNumber(ticker.dayNtlVlm); result.fundingRate = eqnNumber(ticker.funding); result.openInterest = eqnNumber(ticker.openInterest);
        if (result.price === null) errors.push("Ticker unavailable");
        await candles;
      }
      // OI is quote notional USD; contract quantities differ between scaled markets.
      if (result.openInterest !== null) result.openInterest = result.price === null ? null : result.openInterest * result.price;
    } catch { errors.push("Venue metadata unavailable"); }
    result.error = errors.length ? errors.join("; ") : null;
    // Internal exchange/reaction candle times are ms; chart-facing NewsMarket uses Unix seconds.
    result.candles = result.candles.map((candle) => ({ ...candle, time: Math.floor(candle.time / 1000) }));
    result.fetchedAt = now();
    return result;
  }
  async function metadataRows(
    venue: EqnMarketRequest["venue"],
    {
      maxAgeMs = 300000,
      retryBackoffMs = 60000,
      skipColdFetch = false,
      triggerRefresh = true,
    }: {
      maxAgeMs?: number;
      retryBackoffMs?: number;
      skipColdFetch?: boolean;
      triggerRefresh?: boolean;
    } = {},
  ): Promise<unknown[] | null> {
    const key = `metadata:${venue}`;
    const previous = stale.get(key) as { rows: unknown[] } | undefined;
    if (previous) {
      const current = now();
      const isStale = current - (metadataLoadedAt.get(key) ?? 0) >= maxAgeMs;
      const canRetry = current >= (metadataRefreshRetryAt.get(key) ?? 0);
      if (triggerRefresh && isStale && canRetry) {
        refreshMetadata(venue).then(
          () => { metadataRefreshRetryAt.delete(key); },
          () => { metadataRefreshRetryAt.set(key, now() + retryBackoffMs); },
        );
      }
      return previous.rows;
    }
    if (skipColdFetch) return null;
    return (await metadata(venue)).rows;
  }
  return {
    resolve: async (request: EqnMarketRequest) => (await asset(request)).mapping,
    metadataRows,
    getCandles,
    async getMarket(input: EqnMarketRequest, view: EqnMarketView = "full"): Promise<NewsMarket> {
      // One spelling per contract ("xyz:stx" → "xyz:STX") for the cache key and the answer.
      const request = { ...input, symbol: normalizeNewsSymbol(input.symbol) };
      const key = `market:${view}:${request.venue}:${request.symbol}:${request.interval}:${request.assetId ?? ""}:${sgtDayStartMs(now())}`;
      const entry = cache.get(key)?.value as NewsMarket | undefined;
      try {
        return await cached(key, 15000, async () => {
          const fresh = await loadMarket(request, view);
          if (fresh.error && entry?.pair && now() - entry.fetchedAt < 120000 && fresh.pair === entry.pair) {
            // A stale fallback keeps only a change from the SGT day it is answered in (never yesterday's across 00:00).
            const today = sgtDayStartMs(now());
            const kept = fresh.change24h !== null ? fresh : entry.changeDayStartMs === today ? entry : null;
            return { ...fresh, price: fresh.price ?? entry.price, change24h: kept?.change24h ?? null, changeDayStartMs: kept ? kept.changeDayStartMs : null, volume24h: fresh.volume24h ?? entry.volume24h, candles: fresh.candles.length ? fresh.candles : entry.candles, fetchedAt: entry.fetchedAt, error: `Partial/stale market data: ${fresh.error}` };
          }
          // A request that started before 00:00 SGT and answered after it carries no change.
          if (fresh.changeDayStartMs != null && fresh.changeDayStartMs !== sgtDayStartMs(now())) return { ...fresh, change24h: null, changeDayStartMs: null };
          return fresh;
        });
      } catch { return { symbol: request.symbol, pair: null, venue: request.venue, tradable: false, price: null, change24h: null, marketCap: null, fdv: null, volume24h: null, fundingRate: null, openInterest: null, candles: [], fetchedAt: now(), error: "Market capacity reached; retry later" }; }
    },
  };
}
let singleton: ReturnType<typeof createEqnMarketClient> | undefined;
export function getEqnMarketClient() { return singleton ??= createEqnMarketClient(); }
