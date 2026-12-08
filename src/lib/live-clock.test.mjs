import assert from "node:assert/strict";
import { LIVE_CLOCK_INTERVAL_MS, subscribeLiveClock } from "./live-clock.ts";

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

// Foreground tab: the clock ticks once per interval.
const opened = Date.parse("2026-12-01T06:00:00.000Z");
const host = fakeHost(opened);
let nowMs = opened;
const stop = subscribeLiveClock(t => { nowMs = t; }, host);
host.advance(LIVE_CLOCK_INTERVAL_MS);
assert.equal(nowMs, opened + LIVE_CLOCK_INTERVAL_MS, "visible tab ticks every interval");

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
