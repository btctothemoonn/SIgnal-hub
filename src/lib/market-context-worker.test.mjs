import assert from "node:assert/strict";
import { CALENDAR_RULES } from "./market-calendar.ts";
import { CONTEXT_KEYS, runMarketContext } from "./market-context-worker.ts";
import { readMarketContext } from "./market-context-view.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { runMarketSignalsCycle } from "./market-signals-worker.ts";

const H = 3_600_000, D = 24 * H;
const hourMs = Date.parse("2026-12-03T10:00:00Z");
const now = hourMs + H + 6 * 60_000;

const signals = openMarketSignalsStore(":memory:");
signals.replaceSymbolClasses([
  ...Array.from({ length: 35 }, (_, i) => ({ symbol: `C${i}USDT`, underlyingType: "COIN", activeUsdtPerpetual: true })),
  { symbol: "PAXGUSDT", underlyingType: "COIN", activeUsdtPerpetual: true },
  { symbol: "NVDAUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true },
  { symbol: "QQQUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true },
], now);
const rows = [];
for (let i = 0; i < 35; i++) {
  rows.push({ symbol: `C${i}USDT`, hourMs: hourMs - 168 * H, close: 10, oiValue: null, funding: null });
  rows.push({ symbol: `C${i}USDT`, hourMs: hourMs - 24 * H, close: 10, oiValue: null, funding: null });
  rows.push({ symbol: `C${i}USDT`, hourMs, close: i < 21 ? 12 : 8, oiValue: null, funding: null });
}
rows.push({ symbol: "PAXGUSDT", hourMs: hourMs - 168 * H, close: 1, oiValue: null, funding: null }, { symbol: "PAXGUSDT", hourMs, close: 2, oiValue: null, funding: null });
signals.upsertPositioning(rows);
signals.markPositioning(hourMs, now);

const klineCalls = [];
const client = {
  async getKlinesSince(symbol, interval, start, limit) {
    klineCalls.push([symbol, interval]);
    const step = interval === "1d" ? D : H;
    return Array.from({ length: limit }, (_, i) => {
      const open = start + i * step;
      return [open, "0", "0", "0", String(interval === "1d" ? 90_000 : 100_000 + (open - start) / H), "0", open + step - 1];
    });
  },
};

const FED = `<h4>2026 FOMC Meetings</h4>${["January 27-28", "March 17-18*", "April 28-29", "June 16-17*", "December 8-9*"].map(text => {
  const [month, dates] = text.split(" ");
  return `<div class="fomc-meeting__month col"><strong>${month}</strong></div><div class="fomc-meeting__date col">${dates}</div>`;
}).join("")}`;
const FF = [{ title: "Non-Farm Employment Change", country: "USD", date: "2026-12-04T08:30:00-05:00", impact: "High", forecast: "92K", previous: "165K" }];
const requests = [];
let fail = new Set();
const fetchImpl = async (url, init) => {
  requests.push({ url, headers: init.headers });
  const host = new URL(url).host;
  if (fail.has(host)) return new Response("busy", { status: 503 });
  if (host === "www.federalreserve.gov") return new Response(FED);
  if (host === "nfs.faireconomy.media") return Response.json(FF);
  if (host === "pro-api.coinmarketcap.com") return Response.json({ data: { btc_dominance: 56.6, eth_dominance: 10.2, btc_dominance_24h_percentage_change: -1.8, last_updated: new Date(now).toISOString() } });
  if (host === "finnhub.io") return Response.json({ earningsCalendar: new URL(url).searchParams.get("from") === "2026-12-03" ? [{ symbol: "NVDA", date: "2026-12-08", hour: "amc" }] : [] });
  throw new Error(`unexpected ${url}`);
};
const env = { COINMARKETCAP_API_KEY: "cmc-secret", STOCKS_FINNHUB_API_KEYS: "fh-secret,fh-other" };

const first = await runMarketContext({ signals, client, nowMs: now, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
assert.deepEqual(first.errors, []);
assert.deepEqual(first.temperature, { hourMs, coins: 35 }, "PAXG stays out of the breadth");
assert.deepEqual(first.calendar, { fed: 5, forexfactory: 1, finnhub: 1 });
const temperature = signals.readContext(CONTEXT_KEYS.temperature).value;
assert.equal(temperature.breadth.pct7d, 60, "21 of 35 above their close a week ago");
assert.equal(temperature.btc.price, 100_000 + 169, "BTC at the same closed hour as the breadth");
assert.equal(temperature.btc.sma50, 90_000);
assert.equal(temperature.dominance.btcPct, 56.6);
assert.ok(requests.every(request => request.headers["user-agent"] === "SignalHub-calendar/1.0"), "a generic client name, nothing personal");
assert.equal(requests.find(request => request.url.includes("coinmarketcap")).headers["X-CMC_PRO_API_KEY"], "cmc-secret");
assert.equal(requests.filter(request => request.url.includes("finnhub")).length, 2, "two one-week windows");
assert.ok(requests.filter(request => request.url.includes("finnhub")).every(request => new URL(request.url).searchParams.get("token") === "fh-secret"));

// Nothing is due five minutes later: the temperature waits for the next stored hour, each source for its cadence.
requests.length = 0; klineCalls.length = 0;
const quiet = await runMarketContext({ signals, client, nowMs: now + 5 * 60_000, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
assert.deepEqual([quiet.temperature, quiet.calendar, requests.length, klineCalls.length], [null, {}, 0, 0]);

// A failed refresh keeps the last events, records the error without the key, and retries after 30 minutes.
fail = new Set(["nfs.faireconomy.media", "finnhub.io"]);
const later = now + CALENDAR_RULES.sources.forexfactory.refreshMs;
const failed = await runMarketContext({ signals, client, nowMs: later, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
assert.deepEqual(failed.errors, ["calendar forexfactory: nfs.faireconomy.media HTTP 503"]);
const ffRow = signals.readContext(CONTEXT_KEYS.calendar("forexfactory"));
assert.equal(ffRow.value.events.length, 1, "the last good events stay");
assert.equal(ffRow.okAt, now);
assert.match(ffRow.error, /HTTP 503/);
requests.length = 0;
await runMarketContext({ signals, client, nowMs: later + 10 * 60_000, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
assert.equal(requests.length, 0, "no retry inside 30 minutes");
fail = new Set();
await runMarketContext({ signals, client, nowMs: later + CALENDAR_RULES.retryMs, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
assert.equal(signals.readContext(CONTEXT_KEYS.calendar("forexfactory")).error, null, "recovered");

// Finnhub failing with the key in the URL: the stored error never contains it.
fail = new Set(["finnhub.io"]);
const brokenFetch = async (url, init) => (new URL(url).host === "finnhub.io" ? Promise.reject(new Error(`fetch failed for ${url}`)) : fetchImpl(url, init));
const earningsLater = now + CALENDAR_RULES.sources.finnhub.refreshMs + 1;
const broken = await runMarketContext({ signals, client, nowMs: earningsLater, env, coinSymbols: signals.readCoinSymbols(), fetchImpl: brokenFetch });
assert.ok(broken.errors.some(error => error.startsWith("calendar finnhub:")));
assert.ok(!broken.errors.join(" ").includes("fh-secret"));
assert.ok(!signals.readContext(CONTEXT_KEYS.calendar("finnhub")).error.includes("fh-secret"));

// Without a Finnhub key the earnings source is skipped, not failed.
const bare = openMarketSignalsStore(":memory:");
const noKey = await runMarketContext({ signals: bare, client, nowMs: now, env: {}, coinSymbols: new Set(), fetchImpl });
assert.equal(noKey.calendar.finnhub, undefined);
assert.equal(bare.readContext(CONTEXT_KEYS.calendar("finnhub")), null);
assert.equal(noKey.temperature, null, "no stored positioning hour yet");
bare.close();

// The boards' view: crypto gets the temperature and the macro sources; equities adds earnings.
const crypto = readMarketContext(signals, "crypto", now);
assert.equal(crypto.temperature.value.breadth.coins, 35);
assert.deepEqual(crypto.calendar.sources.map(source => source.source), ["fed", "forexfactory"]);
assert.ok(crypto.calendar.events.every(event => event.kind !== "earnings"));
const equities = readMarketContext(signals, "equities", now);
assert.equal(equities.temperature, null);
assert.deepEqual(equities.calendar.sources.map(source => source.source), ["fed", "forexfactory", "finnhub"]);
assert.ok(equities.calendar.events.some(event => event.id === "earn:NVDA:2026-12-08"));
assert.ok(equities.calendar.events.some(event => event.id === "fomc:2026-12-09"));
assert.ok(!equities.calendar.events.some(event => event.id === "fomc:2026-01-28"), "older than two weeks");

// A changed board (holdings or watchlist) refetches earnings on the next cycle, not after the 6-hour cadence;
// the view drops earnings of names no longer on the board right away (2026-12-08).
{
  const t = earningsLater + 60_000;
  fail = new Set();
  await runMarketContext({ signals, client, nowMs: t, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
  requests.length = 0;
  await runMarketContext({ signals, client, nowMs: t + 5 * 60_000, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
  assert.equal(requests.filter(r => r.url.includes("finnhub")).length, 0, "same board: no refetch");
  const classes = Object.entries(signals.readSymbolClasses()).map(([symbol, underlyingType]) => ({ symbol, underlyingType, activeUsdtPerpetual: true }));
  signals.replaceSymbolClasses([...classes, { symbol: "AMDUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true }], t);
  await runMarketContext({ signals, client, nowMs: t + 10 * 60_000, env, coinSymbols: signals.readCoinSymbols(), fetchImpl });
  assert.equal(requests.filter(r => r.url.includes("finnhub")).length, 2, "board changed: refetched at once");
  assert.ok(signals.readContext(CONTEXT_KEYS.calendar("finnhub")).value.contracts.includes("AMDUSDT"));
  const sold = readMarketContext(signals, "equities", now, new Set(["AMDUSDT"]));
  assert.ok(!sold.calendar.events.some(event => event.kind === "earnings" && event.symbol === "NVDAUSDT"), "earnings of a name off the board are hidden");
  assert.ok(sold.calendar.events.some(event => event.kind !== "earnings"), "macro events stay");
}

// The signals cycle only refreshes context when the worker asks for it.
const cycleStore = openMarketSignalsStore(":memory:");
const emptyClient = { async getKlinesSince() { return []; }, async getHourlyOpenInterest() { return []; }, async getPremiumIndex() { return []; }, async getTickers24h() { return []; }, async getExchangeInfo() { return { symbols: [] }; } };
requests.length = 0;
const off = await runMarketSignalsCycle({ env: {}, nowMs: now, alerts: { listAlertEvents: () => [] }, signals: cycleStore, client: emptyClient });
assert.equal(off.context, undefined);
assert.equal(requests.length, 0);
const on = await runMarketSignalsCycle({ env: {}, nowMs: now, alerts: { listAlertEvents: () => [] }, signals: cycleStore, client: emptyClient, context: { fetchImpl } });
assert.deepEqual(on.context.calendar, { fed: 5, forexfactory: 1 });
cycleStore.close();
signals.close();
console.log("ok - market context worker refreshes temperature hourly and each calendar source on its cadence");
