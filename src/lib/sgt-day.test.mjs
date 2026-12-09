import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dayOpenFromKlines, sgtDayChangePct, sgtDayKey, sgtDayStartMs } from "./sgt-day.ts";
import { refreshDayOpens } from "./market-alerts-binance.ts";
import { openMarketAlertsStore } from "./market-alerts-store.ts";

const at = (iso) => Date.parse(iso);
const H = 3_600_000;

// 00:00 SGT is 16:00 UTC of the previous UTC day.
assert.equal(sgtDayStartMs(at("2026-12-09T03:00:00Z")), at("2026-12-08T16:00:00Z"));
assert.equal(sgtDayKey(at("2026-12-09T03:00:00Z")), "2026-12-09");
// Crossing the day: 15:59:59 UTC is still yesterday in SGT, 16:00:00 UTC starts the new day.
assert.equal(sgtDayStartMs(at("2026-12-09T15:59:59.999Z")), at("2026-12-08T16:00:00Z"));
assert.equal(sgtDayStartMs(at("2026-12-09T16:00:00Z")), at("2026-12-09T16:00:00Z"));
assert.equal(sgtDayKey(at("2026-12-09T16:00:00Z")), "2026-12-10");
// Month / year end.
assert.equal(sgtDayKey(at("2026-12-31T16:30:00Z")), "2027-01-01");
// US daylight saving has no effect: the boundary is 16:00 UTC in July and in January alike.
assert.equal(new Date(sgtDayStartMs(at("2026-07-15T20:00:00Z"))).toISOString(), "2026-07-15T16:00:00.000Z");
assert.equal(new Date(sgtDayStartMs(at("2026-01-15T20:00:00Z"))).toISOString(), "2026-01-15T16:00:00.000Z");
// Days around the US switch dates (2026-03-08, 2026-11-01) are still 24h long.
for (const iso of ["2026-03-08T12:00:00Z", "2026-11-01T12:00:00Z"]) {
  const start = sgtDayStartMs(at(iso));
  assert.equal(sgtDayStartMs(start + 24 * H) - start, 24 * H, iso);
}

// The open: first 1h candle at or after midnight; yesterday's candle is never used.
const now = at("2026-12-09T03:00:00Z");
const midnight = at("2026-12-08T16:00:00Z");
const k = (openMs, open) => [openMs, String(open), "0", "0", "0", "0", openMs + H - 1];
assert.deepEqual(dayOpenFromKlines([k(midnight, 100)], now), { dayStartMs: midnight, open: 100, openTimeMs: midnight });
assert.equal(dayOpenFromKlines([k(midnight - H, 99)], now), null, "yesterday's last candle is not today's open");
assert.deepEqual(dayOpenFromKlines([k(midnight - H, 99), k(midnight + 5 * H, 7)], now)?.open, 7, "listed after midnight: first candle");
assert.equal(dayOpenFromKlines([], now), null);
assert.equal(dayOpenFromKlines(null, now), null);
assert.equal(dayOpenFromKlines([k(midnight, 0)], now), null);

// The change: price / open - 1.
const open = { dayStartMs: midnight, open: 100, openTimeMs: midnight };
assert.equal(sgtDayChangePct({ price: 105, open, nowMs: now }).toFixed(6), "5.000000");
assert.equal(sgtDayChangePct({ price: 95, open, nowMs: now }).toFixed(6), "-5.000000");
// Just after midnight: yesterday's open is stale → null until today's is fetched.
const justAfter = at("2026-12-09T16:00:30Z");
assert.equal(sgtDayChangePct({ price: 105, open, nowMs: justAfter }), null);
// Today's open fetched a few seconds after midnight: a real (small) change.
const todayOpen = dayOpenFromKlines([k(at("2026-12-09T16:00:00Z"), 104)], justAfter);
assert.equal(sgtDayChangePct({ price: 105, open: todayOpen, nowMs: justAfter }).toFixed(4), (100 * (105 / 104 - 1)).toFixed(4));
// A quote older than midnight is not compared with today's base.
assert.equal(sgtDayChangePct({ price: 105, priceAtMs: at("2026-12-09T15:59:00Z"), open: todayOpen, nowMs: justAfter }), null);
// Missing data.
assert.equal(sgtDayChangePct({ price: null, open, nowMs: now }), null);
assert.equal(sgtDayChangePct({ price: 105, open: null, nowMs: now }), null);
assert.equal(sgtDayChangePct({ price: 0, open, nowMs: now }), null);
assert.equal(sgtDayChangePct({ price: Number.NaN, open, nowMs: now }), null);

// refreshDayOpens + store: fetches only missing symbols, BTC first, within budget; failures are left for the next scan.
{
  const dir = mkdtempSync(join(tmpdir(), "sgt-day-"));
  try {
    const store = openMarketAlertsStore(join(dir, "alerts.sqlite"));
    const calls = [];
    const client = {
      async getKlinesSince(symbol, interval, startTime, limit) {
        calls.push([symbol, interval, startTime, limit]);
        if (symbol === "BADUSDT") throw new Error("429");
        if (symbol === "NEWUSDT") return [];
        return [k(startTime, symbol === "BTCUSDT" ? 90_000 : 10)];
      },
    };
    const found = await refreshDayOpens({ client, store, symbols: ["AUSDT", "BADUSDT", "NEWUSDT", "BTCUSDT", "AUSDT"], nowMs: now, concurrency: 1 });
    assert.equal(found, 2);
    assert.equal(calls[0][0], "BTCUSDT", "BTC first");
    assert.deepEqual(calls[0].slice(1), ["1h", midnight, 1]);
    assert.equal(calls.length, 4, "duplicates fetched once");
    assert.deepEqual([...store.getDayOpens(now).keys()].sort(), ["AUSDT", "BTCUSDT"]);
    calls.length = 0;
    await refreshDayOpens({ client, store, symbols: ["AUSDT", "BADUSDT", "BTCUSDT"], nowMs: now });
    assert.deepEqual(calls.map(c => c[0]), ["BADUSDT"], "only the missing one is retried");
    calls.length = 0;
    await refreshDayOpens({ client, store, symbols: ["A1", "A2", "A3"], nowMs: now, budget: 2 });
    assert.equal(calls.length, 2, "budget");

    // Tickers carry dayPct beside the rolling pct24h; yesterday's opens do not count after midnight.
    store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 99_000, pct24h: -3, quoteVolume: 1, updatedAt: new Date(now).toISOString() }]);
    const btc = store.getMarketTickers(now).find(t => t.symbol === "BTCUSDT");
    assert.equal(btc.pct24h, -3);
    assert.equal(btc.dayPct.toFixed(4), "10.0000");
    assert.equal(btc.dayOpen, 90_000);
    const next = at("2026-12-09T16:01:00Z");
    store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 99_100, pct24h: -3, quoteVolume: 1, updatedAt: new Date(next).toISOString() }]);
    assert.equal(store.getMarketTickers(next).find(t => t.symbol === "BTCUSDT").dayPct, null, "new day, open not fetched yet");
    // An older day's row never overwrites a newer one.
    store.upsertDayOpens([{ symbol: "BTCUSDT", dayStartMs: midnight - 24 * H, open: 1, openTimeMs: midnight - 24 * H }]);
    assert.equal(store.getDayOpens(now).get("BTCUSDT").open, 90_000);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("sgt-day tests passed");
