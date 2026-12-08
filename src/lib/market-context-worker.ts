// Refreshes the market temperature (once per stored positioning hour) and the calendar sources (each on its
// own cadence) inside the five-minute signals cycle. Failures keep the last good value and retry later.
import { readHeldEquitySymbols } from "./equity-holdings-reader.ts";
import { usWatchSymbols } from "./equity-watchlist.ts";
import type { BinanceMarketClient } from "./market-alerts-binance.ts";
import {
  CALENDAR_RULES, earningsContracts, mergeSourceEvents, newYorkDate, parseFinnhubEarnings, parseFomcCalendar,
  parseForexFactoryWeek, type CalendarEvent, type CalendarSource,
} from "./market-calendar.ts";
import { LEVERAGED } from "./market-equities.ts";
import type { MarketSignalsStore } from "./market-signals.ts";
import {
  TEMPERATURE_RULES, btcTrend, closedCloses, marketBreadth, parseCmcDominance, type MarketTemperature,
} from "./market-temperature.ts";
import type { EnvLike } from "./important-push-types.ts";
import { getProviderApiKeys } from "./provider-api-keys.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const USER_AGENT = "SignalHub-calendar/1.0";
const FETCH_TIMEOUT_MS = 20_000;
const DOMINANCE_REFRESH_MS = 55 * 60_000;
// Coins that never enter the breadth universe; the positioning store already leaves out BTC, ETH and stablecoins.
const BREADTH_EXCLUDED = new Set(["PAXGUSDT", "XAUTUSDT"]);

export const CONTEXT_KEYS = {
  temperature: "temperature",
  dominance: "dominance",
  calendar: (source: CalendarSource) => `calendar:${source}`,
} as const;
export const CALENDAR_SOURCES: CalendarSource[] = ["fed", "forexfactory", "finnhub"];

export type MarketContextResult = {
  temperature: { hourMs: number; coins: number } | null;
  calendar: Partial<Record<CalendarSource, number>>;
  errors: string[];
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function message(error: unknown) {
  // Never let a query-string key reach a log line.
  return (error instanceof Error ? error.message : String(error)).replace(/(token|apikey|api_key)=[^&\s]+/gi, "$1=…").slice(0, 200);
}

async function get(fetchImpl: FetchLike, url: string, headers: Record<string, string> = {}) {
  const response = await fetchImpl(url, { headers: { "user-agent": USER_AGENT, ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} HTTP ${response.status}`);
  return response;
}

async function refreshDominance(signals: MarketSignalsStore, env: EnvLike, fetchImpl: FetchLike, nowMs: number, errors: string[]) {
  const row = signals.readContext<MarketTemperature["dominance"]>(CONTEXT_KEYS.dominance);
  const key = getProviderApiKeys(env, ["COINMARKETCAP_API_KEY"])[0];
  if (key && (!row || nowMs - row.triedAt >= DOMINANCE_REFRESH_MS)) {
    try {
      const response = await get(fetchImpl, "https://pro-api.coinmarketcap.com/v1/global-metrics/quotes/latest", { "X-CMC_PRO_API_KEY": key });
      const value = parseCmcDominance(await response.json(), nowMs);
      signals.writeContext(CONTEXT_KEYS.dominance, value, nowMs);
      return value;
    } catch (error) {
      errors.push(`dominance: ${message(error)}`);
      signals.markContextError(CONTEXT_KEYS.dominance, message(error), nowMs);
    }
  }
  const last = row?.value ?? null;
  return last && nowMs - Date.parse(last.updatedAt) <= TEMPERATURE_RULES.dominanceMaxAgeMs ? last : null;
}

async function refreshTemperature(input: {
  signals: MarketSignalsStore; client: BinanceMarketClient; env: EnvLike; fetchImpl: FetchLike; nowMs: number;
  coinSymbols: ReadonlySet<string>; errors: string[];
}) {
  const { signals, client, env, fetchImpl, nowMs, coinSymbols, errors } = input;
  const hourMs = signals.readMeta().lastPositioningHourMs;
  const previous = signals.readContext<MarketTemperature>(CONTEXT_KEYS.temperature);
  if (hourMs === null || !client.getKlinesSince) return null;
  // Once per stored hour; a failed attempt is retried on the next cycle.
  if ((previous?.value?.hourMs ?? -Infinity) >= hourMs) return null;
  try {
    const dayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const [dailyRows, hourlyRows] = await Promise.all([
      client.getKlinesSince("BTCUSDT", "1d", dayStart - 60 * DAY_MS, 61),
      client.getKlinesSince("BTCUSDT", "1h", hourMs - (TEMPERATURE_RULES.breadthHours + 1) * HOUR_MS, TEMPERATURE_RULES.breadthHours + 2),
    ]);
    // BTC at the same closed hour as the breadth, so the two read the same moment.
    const hourly = closedCloses(hourlyRows, HOUR_MS, nowMs).filter(([open]) => open <= hourMs);
    const btc = hourly.at(-1)?.[0] === hourMs ? btcTrend(closedCloses(dailyRows, DAY_MS, nowMs), hourly) : null;
    const symbols = new Set([...coinSymbols].filter(symbol => !BREADTH_EXCLUDED.has(symbol)));
    const breadth = marketBreadth(signals.readPositioningSeries(hourMs - TEMPERATURE_RULES.breadthHours * HOUR_MS, symbols), hourMs);
    const dominance = await refreshDominance(signals, env, fetchImpl, nowMs, errors);
    const value: MarketTemperature = { hourMs, computedAt: new Date(nowMs).toISOString(), btc, breadth, dominance };
    signals.writeContext(CONTEXT_KEYS.temperature, value, nowMs);
    return { hourMs, coins: breadth?.coins ?? 0 };
  } catch (error) {
    errors.push(`temperature: ${message(error)}`);
    signals.markContextError(CONTEXT_KEYS.temperature, message(error), nowMs);
    return null;
  }
}

function due(row: { okAt: number | null; triedAt: number; error: string | null } | null, refreshMs: number, nowMs: number) {
  if (!row) return true;
  if (row.error) return nowMs - row.triedAt >= CALENDAR_RULES.retryMs;
  return row.okAt === null || nowMs - row.okAt >= refreshMs;
}

async function fetchSource(source: CalendarSource, input: {
  signals: MarketSignalsStore; env: EnvLike; fetchImpl: FetchLike; nowMs: number;
}): Promise<CalendarEvent[] | null> {
  const { signals, env, fetchImpl, nowMs } = input;
  if (source === "fed") {
    const response = await get(fetchImpl, "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm");
    return parseFomcCalendar(await response.text(), nowMs);
  }
  if (source === "forexfactory") {
    const response = await get(fetchImpl, "https://nfs.faireconomy.media/ff_calendar_thisweek.json");
    return parseForexFactoryWeek(await response.json());
  }
  const key = getProviderApiKeys(env, ["STOCKS_FINNHUB_API_KEYS", "STOCKS_FINNHUB_API_KEY", "FINNHUB_API_KEYS", "FINNHUB_API_KEY"])[0];
  const contracts = finnhubContracts(signals, env);
  if (!key || !contracts.size) return null;
  // Two one-week windows keep each response small in a busy earnings season.
  const events: CalendarEvent[] = [];
  const today = Date.parse(`${newYorkDate(nowMs)}T00:00:00Z`);
  for (let week = 0; week < CALENDAR_RULES.earningsAheadDays / 7; week++) {
    const url = new URL("https://finnhub.io/api/v1/calendar/earnings");
    url.searchParams.set("from", new Date(today + week * 7 * DAY_MS).toISOString().slice(0, 10));
    url.searchParams.set("to", new Date(today + (week * 7 + 6) * DAY_MS).toISOString().slice(0, 10));
    url.searchParams.set("token", key);
    const response = await get(fetchImpl, url.toString());
    events.push(...parseFinnhubEarnings(await response.json(), contracts));
  }
  return events;
}

/** The earnings universe: the US board (watchlist ∪ holdings), leveraged products folded into their stock. */
function finnhubContracts(signals: MarketSignalsStore, env: EnvLike) {
  return earningsContracts(usWatchSymbols(signals.readBoardSymbols("equities"), readHeldEquitySymbols(signals.readStockSymbols(), env as NodeJS.ProcessEnv)), LEVERAGED);
}
const contractsKey = (contracts: ReadonlyMap<string, string>) => [...contracts.values()].sort().join(",");

async function refreshCalendar(input: {
  signals: MarketSignalsStore; env: EnvLike; fetchImpl: FetchLike; nowMs: number; result: MarketContextResult;
}) {
  const { signals, nowMs, result } = input;
  for (const source of CALENDAR_SOURCES) {
    const key = CONTEXT_KEYS.calendar(source);
    const row = signals.readContext<{ events: CalendarEvent[]; contracts?: string }>(key);
    // A holdings change (or a watchlist edit) refetches earnings on the next cycle instead of after 6 hours.
    const contracts = source === "finnhub" ? contractsKey(finnhubContracts(signals, input.env)) : undefined;
    const changed = contracts !== undefined && row?.value?.contracts !== contracts;
    if (!changed && !due(row, CALENDAR_RULES.sources[source].refreshMs, nowMs)) continue;
    try {
      const fresh = await fetchSource(source, input);
      if (fresh === null) continue;
      const events = mergeSourceEvents(row?.value?.events ?? [], fresh, nowMs);
      signals.writeContext(key, contracts === undefined ? { events } : { events, contracts }, nowMs);
      result.calendar[source] = fresh.length;
    } catch (error) {
      result.errors.push(`calendar ${source}: ${message(error)}`);
      signals.markContextError(key, message(error), nowMs);
    }
  }
}

export async function runMarketContext(input: {
  signals: MarketSignalsStore; client: BinanceMarketClient; nowMs: number; env: EnvLike;
  coinSymbols: ReadonlySet<string>; fetchImpl?: FetchLike;
}): Promise<MarketContextResult> {
  const fetchImpl = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const result: MarketContextResult = { temperature: null, calendar: {}, errors: [] };
  result.temperature = await refreshTemperature({ ...input, fetchImpl, errors: result.errors });
  await refreshCalendar({ signals: input.signals, env: input.env, fetchImpl, nowMs: input.nowMs, result });
  return result;
}
