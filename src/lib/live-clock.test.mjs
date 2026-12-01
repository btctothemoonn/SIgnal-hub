import assert from "node:assert/strict";
import { LIVE_CLOCK_INTERVAL_MS, subscribeLiveClock } from "./live-clock.ts";
import { STOCKS_LIVE_QUOTE_MAX_AGE_MS, summarizeStocksPool } from "./stocks-pool-kpis.ts";

function fakeHost(start) {
  const host = { t: start, hidden: false, timers: new Map(), listeners: new Set(), nextId: 1 };
  return Object.assign(host, {
    setInterval: (fn, ms) => { const id = host.nextId++; host.timers.set(id, { fn, ms, due: host.t + ms }); return id; },
    clearInterval: id => host.timers.delete(id),
    addVisibilityListener: fn => host.listeners.add(fn),
    removeVisibilityListener: fn => host.listeners.delete(fn),
    isHidden: () => host.hidden,
    now: () => host.t,
    advance(ms) {
      const end = host.t + ms;
      for (;;) {
        const next = [...host.timers.values()].filter(x => x.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        host.t = next.due; next.due += next.ms; next.fn();
      }
      host.t = end;
    },
    setHidden(hidden) { host.hidden = hidden; for (const fn of host.listeners) fn(); },
  });
}

// Codex 2026-12-01: page left open, 33 quotes fetched fresh, then every refresh fails.
const opened = Date.parse("2026-12-01T06:00:00.000Z");
const quotes = Array.from({ length: 33 }, (_, i) => ({ ticker: `T${i}`, market: {
  dayChangePct: i < 28 ? 1 : -1, sevenDayChangePct: 0, earningsStatus: "watch",
  source: "live", freshness: "realtime", candlesSource: "mock", updatedAt: new Date(opened).toISOString(),
} }));

const host = fakeHost(opened);
let nowMs = opened;
const stop = subscribeLiveClock(t => { nowMs = t; }, host);
assert.equal(summarizeStocksPool(quotes, nowMs).live, 33, "fresh at page load");

host.advance(STOCKS_LIVE_QUOTE_MAX_AGE_MS + LIVE_CLOCK_INTERVAL_MS);
const later = summarizeStocksPool(quotes, nowMs);
assert.equal(later.live, 0, "after 2h with failed refreshes the open page no longer claims live quotes");
assert.equal(later.staleLive, 33, "and reports the cache as expired");

// Background tab: timers throttled, but becoming visible re-reads the clock at once.
const bg = fakeHost(opened);
let bgNow = opened;
const stopBg = subscribeLiveClock(t => { bgNow = t; }, bg);
bg.timers.clear();               // simulate a frozen background timer
bg.t = opened + 3 * 3_600_000;
bg.setHidden(true);
assert.equal(bgNow, opened, "hidden tab does not tick");
bg.setHidden(false);
assert.equal(bgNow, opened + 3 * 3_600_000, "visible again -> clock catches up");

stop(); stopBg();
assert.equal(host.timers.size, 0, "unsubscribe clears the interval");
assert.equal(host.listeners.size, 0, "unsubscribe removes the visibility listener");
console.log("live-clock tests passed");
