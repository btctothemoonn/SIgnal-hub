import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeForSgtDay, dayOpenFromKlines, msUntilNextSgtDay, sgtDayChangePct, sgtDayKey, sgtDayStartMs } from "./sgt-day.ts";
import { dayPctAt, refreshDayOpens, runDayOpenLoop } from "./market-alerts-binance.ts";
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
// Only the candle opening exactly at 00:00 SGT counts: a later one (listing after midnight, a gap) is no base.
assert.equal(dayOpenFromKlines([k(midnight - H, 99), k(midnight + 5 * H, 7)], now), null, "no substitute candle");
assert.equal(dayOpenFromKlines([k(midnight + H, 7), k(midnight, 100)], now)?.open, 100, "the 00:00 one, wherever it is");
// A base whose candle is not the 00:00 one is rejected by the change too.
assert.equal(sgtDayChangePct({ price: 105, open: { dayStartMs: midnight, open: 100, openTimeMs: midnight + H }, nowMs: now }), null);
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

// refreshDayOpens + store: one HTTP request per symbol counted against the budget (failures and 429s too),
// BTC/ETH first, the rest rotating, 429 stops the round and backs off.
{
  const dir = mkdtempSync(join(tmpdir(), "sgt-day-"));
  try {
    const store = openMarketAlertsStore(join(dir, "alerts.sqlite"));
    const calls = [];
    let mode = "ok";
    const rateLimited = () => Object.assign(new Error("HTTP 429"), { rateLimited: true });
    const client = {
      async getDayOpenKline(symbol, startTime) {
        calls.push([symbol, startTime]);
        if (mode === "429") throw rateLimited();
        if (mode === "fail" || symbol === "BADUSDT") throw new Error("HTTP 500");
        if (symbol === "NEWUSDT") return [];
        if (symbol === "LATEUSDT") return [k(startTime + H, 3)];
        return [k(startTime, symbol === "BTCUSDT" ? 90_000 : 10)];
      },
    };
    const state = { cursor: 0, backoffUntil: 0, rateLimitStreak: 0 };
    const r1 = await refreshDayOpens({ client, store, state, symbols: ["AUSDT", "BADUSDT", "NEWUSDT", "LATEUSDT", "BTCUSDT", "AUSDT"], nowMs: now, concurrency: 1 });
    assert.deepEqual([r1.found, r1.requests], [2, 5], "every attempt is one request; duplicates once");
    assert.equal(calls[0][0], "BTCUSDT", "BTC first");
    assert.equal(calls[0][1], midnight);
    assert.deepEqual([...store.getDayOpens(now).keys()].sort(), ["AUSDT", "BTCUSDT"], "no base from a later candle");
    // Budget = requests, and the rest rotate: with budget 2 over [BAD, NEW, LATE] (all failing) every one gets its turn.
    const turns = [];
    for (let i = 0; i < 3; i++) {
      calls.length = 0;
      const r = await refreshDayOpens({ client, store, state, symbols: ["BADUSDT", "NEWUSDT", "LATEUSDT"], nowMs: now, budget: 2, concurrency: 1 });
      assert.equal(r.requests, 2, "budget counts requests, failed ones included");
      turns.push(...calls.map(c => c[0]));
    }
    assert.deepEqual(new Set(turns), new Set(["BADUSDT", "NEWUSDT", "LATEUSDT"]), "rotation reaches the tail");
    assert.notEqual(turns[0], turns[2], "the next round does not restart from the front");
    // All failing (500): budget still bounds the round and the cursor moves on.
    mode = "fail"; calls.length = 0;
    const many = Array.from({ length: 10 }, (_, i) => `X${i}USDT`);
    const rf = await refreshDayOpens({ client, store, state, symbols: many, nowMs: now, budget: 4, concurrency: 2 });
    assert.deepEqual([rf.requests, rf.found, calls.length], [4, 0, 4]);
    calls.length = 0;
    await refreshDayOpens({ client, store, state, symbols: many, nowMs: now, budget: 4, concurrency: 1 });
    assert.equal(calls.some(c => ["X0USDT", "X1USDT", "X2USDT", "X3USDT"].includes(c[0])), false, "rotated past the first four");
    // 429: the round stops at once and counts the request. Backoff starts when the 429 actually arrived (the
    // response took 5s), doubles, and never ends before Binance's Retry-After.
    let t = now;
    let retryAfterAt = 0;
    const clock = () => t;
    const limitedClient = { async getDayOpenKline(symbol) {
      calls.push([symbol]); t += 5_000;
      throw Object.assign(new Error("HTTP 429"), { rateLimited: true, ...(retryAfterAt ? { retryAt: retryAfterAt } : {}) });
    } };
    calls.length = 0;
    const r429 = await refreshDayOpens({ client: limitedClient, store, state, symbols: many, nowMs: now, budget: 10, concurrency: 1, now: clock });
    assert.deepEqual([r429.rateLimited, r429.requests, calls.length], [true, 1, 1]);
    assert.equal(state.backoffUntil, now + 5_000 + 60_000, "from the 429's arrival, at least 60s");
    t = now + 30_000;
    const skipped = await refreshDayOpens({ client: limitedClient, store, state, symbols: many, nowMs: t, now: clock });
    assert.deepEqual([skipped.skipped, skipped.requests, calls.length], [true, 0, 1], "no request during backoff");
    t = now + 66_000;
    await refreshDayOpens({ client: limitedClient, store, state, symbols: many, nowMs: t, concurrency: 1, now: clock });
    assert.equal(state.backoffUntil, now + 71_000 + 120_000, "second 429 doubles the backoff");
    // Retry-After longer than our backoff wins.
    t = now + 200_000; retryAfterAt = now + 200_000 + 900_000;
    await refreshDayOpens({ client: limitedClient, store, state, symbols: many, nowMs: t, concurrency: 1, now: clock });
    assert.equal(state.backoffUntil, now + 200_000 + 900_000, "max(Retry-After, backoff)");
    // A short Retry-After does not shorten the backoff (4th: 480s from arrival).
    t = state.backoffUntil; retryAfterAt = t + 1_000;
    const fourth = t;
    await refreshDayOpens({ client: limitedClient, store, state, symbols: many, nowMs: t, concurrency: 1, now: clock });
    assert.equal(state.backoffUntil, fourth + 5_000 + 480_000);
    mode = "ok";
    t = state.backoffUntil;
    await refreshDayOpens({ client, store, state, symbols: ["ETHUSDT"], nowMs: now + 200_000, now: clock });
    assert.equal(state.rateLimitStreak, 0, "a clean round resets the streak");

    // A slow K-line endpoint never runs past the deadline (the next regular scan): no request starts after it.
    {
      let s = 0;
      const slow = { async getDayOpenKline(symbol, startTime) { calls.push([symbol]); s += 20_000; return [k(startTime, 1)]; } };
      const fresh = { cursor: 0, backoffUntil: 0, rateLimitStreak: 0 };
      calls.length = 0;
      const syms = Array.from({ length: 10 }, (_, i) => `SLOW${i}USDT`);
      const r = await refreshDayOpens({ client: slow, store, state: fresh, symbols: syms, nowMs: now, concurrency: 1, now: () => s, deadlineMs: 43_000 });
      assert.deepEqual([r.requests, r.deadline], [3, true], "starts at 0s, 20s, 40s; none at 60s");
      calls.length = 0;
      const late = await refreshDayOpens({ client: slow, store, state: fresh, symbols: syms, nowMs: now, now: () => 50_000, deadlineMs: 43_000 });
      assert.deepEqual([late.skipped, late.requests, calls.length], [true, 0, 0], "no time left this interval: skipped");
    }
    assert.equal(state.rateLimitStreak, 0, "a clean round resets the streak");

    // A wrong stored base (not the 00:00 candle) does not count and is overwritten once the right one arrives.
    store.upsertDayOpens([{ symbol: "WRONGUSDT", dayStartMs: midnight, open: 1, openTimeMs: midnight + 2 * H }]);
    assert.equal(store.getDayOpens(now).has("WRONGUSDT"), false);
    calls.length = 0;
    await refreshDayOpens({ client, store, state, symbols: ["WRONGUSDT"], nowMs: now + 200_000, now: clock });
    assert.deepEqual(calls.map(c => c[0]), ["WRONGUSDT"]);
    assert.deepEqual(store.getDayOpens(now).get("WRONGUSDT"), { dayStartMs: midnight, open: 10, openTimeMs: midnight });

    // Tickers carry dayPct beside the rolling pct24h; yesterday's opens do not count after midnight.
    store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 99_000, pct24h: -3, quoteVolume: 1, updatedAt: new Date(now).toISOString(), quotedAt: new Date(now).toISOString() }]);
    const btc = store.getMarketTickers(now).find(t => t.symbol === "BTCUSDT");
    assert.equal(btc.dayStartMs, midnight, "the change carries its SGT day");
    assert.equal(btc.pct24h, -3);
    assert.equal(btc.dayPct.toFixed(4), "10.0000");
    assert.equal(btc.dayOpen, 90_000);
    const next = at("2026-12-09T16:01:00Z");
    assert.equal(store.getMarketTickers(next).find(t => t.symbol === "BTCUSDT").dayPct, null, "new day: yesterday's quote and open both dropped");
    store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 99_100, pct24h: -3, quoteVolume: 1, updatedAt: new Date(next).toISOString() }]);
    assert.equal(store.getMarketTickers(next).find(t => t.symbol === "BTCUSDT").dayPct, null, "new day, open not fetched yet");
    // The day is judged on the exchange quote time: scanned at 00:00:01 but quoted 23:59:59 → no change.
    {
      const today = at("2026-12-09T16:00:00Z");
      store.upsertDayOpens([{ symbol: "BTCUSDT", dayStartMs: today, open: 100, openTimeMs: today }]);
      store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 107, pct24h: 1, quoteVolume: 1, updatedAt: new Date(today + 120_000).toISOString(), quotedAt: new Date(today - 1000).toISOString() }]);
      assert.equal(store.getMarketTickers(today + 120_000).find(t => t.symbol === "BTCUSDT").dayPct, null, "23:59:59 quote → —");
      store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 107, pct24h: 1, quoteVolume: 1, updatedAt: new Date(today + 121_000).toISOString(), quotedAt: new Date(today + 1000).toISOString() }]);
      assert.equal(store.getMarketTickers(today + 121_000).find(t => t.symbol === "BTCUSDT").dayPct.toFixed(4), "7.0000");
      store.upsertMarketTickers([{ symbol: "BTCUSDT", price: 107, pct24h: 1, quoteVolume: 1, updatedAt: new Date(today + 122_000).toISOString() }]);
      assert.equal(store.getMarketTickers(today + 122_000).find(t => t.symbol === "BTCUSDT").dayPct, null, "no quote time → —");
    }
    // An older day's row never overwrites a newer one.
    store.upsertDayOpens([{ symbol: "BTCUSDT", dayStartMs: midnight - 24 * H, open: 1, openTimeMs: midnight - 24 * H }]);
    assert.equal(store.getDayOpens(at("2026-12-09T16:00:30Z")).get("BTCUSDT").open, 100, "an older day never overwrites");

    // Background loop: its own rounds regardless of any scan; after a 429 every later request checks the
    // backoff before it is sent, so nothing queued slips out.
    {
      const loopState = { cursor: 0, backoffUntil: 0, rateLimitStreak: 0 };
      let lt = at("2026-12-09T16:00:30Z");
      const sent = [];
      store.upsertMarketTickers(["L1USDT", "L2USDT", "L3USDT", "L4USDT"].map(symbol => ({ symbol, price: 1, pct24h: 0, quoteVolume: 1, updatedAt: new Date(lt).toISOString(), quotedAt: new Date(lt).toISOString() })));
      const limited = { async getDayOpenKline(symbol) { sent.push([symbol, lt]); lt += 3_400; throw Object.assign(new Error("HTTP 429"), { rateLimited: true, retryAt: lt + 2_000 }); } };
      const waits = [];
      const rounds = await runDayOpenLoop({ client: limited, store, state: loopState, once: true, now: () => lt, wait: async ms => { waits.push(ms); } });
      assert.equal(sent.length, 1, "after the 429 no other request goes out in that round");
      assert.equal(loopState.backoffUntil, sent[0][1] + 3_400 + 60_000, "≥60s from the 429's arrival, Retry-After 2s does not shorten it");
      assert.equal(rounds[0].rateLimited, true);
      // Two rounds of the loop with a slow-but-fine endpoint each fill symbols; nothing else gates them.
      lt = loopState.backoffUntil + 1;
      const ok = { async getDayOpenKline(symbol, startTime) { sent.push([symbol, lt]); lt += 11_000; return [k(startTime, 2)]; } };
      const controller = new AbortController();
      let n = 0;
      await runDayOpenLoop({ client: ok, store, state: loopState, now: () => lt, intervalMs: 60_000, signal: controller.signal,
        wait: async ms => { waits.push(ms); if (++n >= 2) controller.abort(); lt += ms; } });
      assert.ok(["L1USDT", "L2USDT", "L3USDT", "L4USDT"].every(symbol => store.getDayOpens(lt).has(symbol)), "slow responses still fill every base");
    }
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Open pages: a change is shown only in the SGT day it was measured for; the hook re-renders at the next midnight.
{
  const day = at("2026-12-08T16:00:00Z");
  assert.equal(changeForSgtDay(3.2, day, at("2026-12-09T15:59:59.999Z")), 3.2);
  assert.equal(changeForSgtDay(3.2, day, at("2026-12-09T16:00:00Z")), null, "— at 00:00 SGT exactly");
  assert.equal(changeForSgtDay(3.2, null, at("2026-12-09T03:00:00Z")), null, "unknown day → —");
  assert.equal(changeForSgtDay(null, day, at("2026-12-09T03:00:00Z")), null);
  assert.equal(msUntilNextSgtDay(at("2026-12-09T15:59:59Z")), 1000);
  assert.equal(msUntilNextSgtDay(at("2026-12-09T16:00:00Z")), 24 * H);
}

// Alert text (Telegram): judged on the market's exchange quote time, not the scan time.
{
  const today = at("2026-12-09T16:00:00Z");
  const store = { getDayOpens: () => new Map([["XUSDT", { dayStartMs: today, open: 100, openTimeMs: today }]]) };
  assert.equal(dayPctAt(store, "XUSDT", 107, today + 1000, today - 1000), null, "23:59:59 quote at a 00:00:01 scan → 今日 —");
  assert.equal(dayPctAt(store, "XUSDT", 107, today + 1000, null), null);
  assert.equal(dayPctAt(store, "XUSDT", 107, today + 2000, today + 1000).toFixed(4), "7.0000");
}

console.log("sgt-day tests passed");
