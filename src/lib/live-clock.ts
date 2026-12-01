// Ticking "now" for pages that judge data freshness while they stay open.
// Re-reads the time on an interval and whenever the tab becomes visible again
// (background tabs throttle timers, so a waking tab must not show stale "now").

export const LIVE_CLOCK_INTERVAL_MS = 60_000;

type ClockHost = {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
  addVisibilityListener: (fn: () => void) => void;
  removeVisibilityListener: (fn: () => void) => void;
  isHidden: () => boolean;
  now: () => number;
};

export function subscribeLiveClock(onTick: (nowMs: number) => void, host: ClockHost, intervalMs = LIVE_CLOCK_INTERVAL_MS) {
  const tick = () => onTick(host.now());
  const onVisible = () => { if (!host.isHidden()) tick(); };
  const timer = host.setInterval(tick, intervalMs);
  host.addVisibilityListener(onVisible);
  return () => {
    host.clearInterval(timer);
    host.removeVisibilityListener(onVisible);
  };
}

export function browserClockHost(): ClockHost {
  return {
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: id => window.clearInterval(id as number),
    addVisibilityListener: fn => document.addEventListener("visibilitychange", fn),
    removeVisibilityListener: fn => document.removeEventListener("visibilitychange", fn),
    isHidden: () => document.hidden,
    now: () => Date.now(),
  };
}
