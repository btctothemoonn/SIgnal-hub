// Brings a feed card into the part of the screen the reader can actually see.
//
// Far-away feed cards use `content-visibility: auto` with an estimated height,
// rows may still be mounting, media loads late, and on phones the feed panel
// slides in sideways. A single smooth `scrollIntoView` therefore stopped on
// the wrong card (PM #71). Instead: jump instantly, wait for the card to
// mount, measure it against the real visible region, correct a bounded number
// of times, and report "settled" only once the card stays put inside that
// region. Reader input or a newer request cancels the task.

export type LocateBox = { top: number; bottom: number; left: number; right: number };

export type LocateMeasure = {
  /** The target's box in viewport coordinates. */
  target: LocateBox;
  /** The part of the viewport where the feed is actually visible. */
  region: LocateBox;
};

/** Pixels the scroller must move so the target sits in the region. */
export function locateScrollDelta({ target, region }: LocateMeasure): number {
  const height = target.bottom - target.top;
  const regionHeight = region.bottom - region.top;
  if (regionHeight <= 0) return 0;
  // A card taller than the region shows its beginning, just below the edge.
  if (height >= regionHeight - 24) return target.top - (region.top + 12);
  return (target.top + target.bottom) / 2 - (region.top + region.bottom) / 2;
}

/** The target is on screen: vertically inside (or, when tall, starting near the top) and not off to the side. */
export function locateTargetInView({ target, region }: LocateMeasure, tolerance = 2): boolean {
  const regionHeight = region.bottom - region.top;
  if (regionHeight <= 0) return false;
  const horizontal = target.left >= region.left - tolerance && target.right <= region.right + tolerance;
  if (!horizontal) return false;
  const tall = target.bottom - target.top >= regionHeight - 24;
  if (tall) return target.top >= region.top - tolerance && target.top <= region.top + regionHeight / 3;
  return target.top >= region.top - tolerance && target.bottom <= region.bottom + tolerance;
}

export type LocateTaskOptions<T> = {
  /** False once a newer navigation took over; the task then stops quietly. */
  alive?: () => boolean;
  /** The mounted target, or null while it is still rendering. */
  resolve: () => T | null;
  measure: (target: T) => LocateMeasure;
  /**
   * Instant scroll by the given number of pixels; returns the pixels actually
   * moved (a scroller at its end moves less, or not at all).
   */
  scrollBy: (target: T, delta: number) => number | void;
  /**
   * Brings the scrolling container itself on screen when too little of it is
   * visible to show the target; returns true when it scrolled.
   */
  ensureVisible?: (target: T, measured: LocateMeasure) => boolean;
  /** Last resort once corrections are exhausted or stuck off screen. */
  fallback?: (target: T) => void;
  /** First moment the target is stably inside the visible region. */
  onSettled: (target: T, outcome: "settled" | "timeout") => void;
  /** The target never mounted (filters changed, data replaced). */
  onMissing?: () => void;
  /** The target mounted but could not be brought on screen: no highlight. */
  onFailed?: () => void;
  /** Watching ended (after settling, cancellation or failure). */
  onDone?: () => void;
  schedule?: (callback: () => void) => number;
  cancelSchedule?: (handle: number) => void;
  now?: () => number;
  /** Corrections allowed before and after settling, combined. */
  maxCorrections?: number;
  /** Frames the target must stay put inside the region. */
  stableFrames?: number;
  /** Give up waiting for the target to mount. */
  mountTimeoutMs?: number;
  /** Stop correcting after this long; highlight only if the target is on screen. */
  settleTimeoutMs?: number;
  /** Keep the settled target in place (late media, rows above) this long. */
  holdMs?: number;
};

export type LocateTask = { cancel: () => void; readonly done: boolean };

export function startSignalFeedLocateTask<T>(options: LocateTaskOptions<T>): LocateTask {
  const schedule = options.schedule ?? ((callback) => window.requestAnimationFrame(callback));
  const cancelSchedule = options.cancelSchedule ?? ((handle) => window.cancelAnimationFrame(handle));
  const now = options.now ?? (() => performance.now());
  const maxCorrections = options.maxCorrections ?? 12;
  const stableFrames = options.stableFrames ?? 3;
  const mountTimeoutMs = options.mountTimeoutMs ?? 6000;
  const settleTimeoutMs = options.settleTimeoutMs ?? 2500;
  const holdMs = options.holdMs ?? 2600;
  const fallbackWaitMs = 400;
  const startedAt = now();
  let mountedAt: number | null = null;
  let settledAt: number | null = null;
  let fallbackAt: number | null = null;
  let corrections = 0;
  let stable = 0;
  let stuck = false;
  let lastTop: number | null = null;
  let handle: number | null = null;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    if (handle !== null) cancelSchedule(handle);
    handle = null;
    options.onDone?.();
  };

  // Returns true when the page actually moved.
  const correct = (target: T, delta: number) => {
    if (Math.abs(delta) < 1 || corrections >= maxCorrections) return false;
    corrections += 1;
    const result = options.scrollBy(target, delta);
    const moved = typeof result === "number" ? result : delta;
    if (Math.abs(moved) < 1) {
      // Every scroller is at its end: further corrections would only spin.
      stuck = true;
      return false;
    }
    stable = 0;
    lastTop = null;
    return true;
  };

  const settle = (target: T, at: number, outcome: "settled" | "timeout") => {
    settledAt = at;
    options.onSettled(target, outcome);
  };

  const step = () => {
    handle = null;
    if (done) return;
    if (options.alive && !options.alive()) {
      finish();
      return;
    }
    const at = now();
    const target = options.resolve();
    if (!target) {
      if (settledAt !== null || at - startedAt > mountTimeoutMs) {
        if (settledAt === null) options.onMissing?.();
        finish();
        return;
      }
      handle = schedule(step);
      return;
    }
    if (mountedAt === null) mountedAt = at;
    const measured = options.measure(target);

    if (settledAt !== null) {
      // Holding: late media or rows above may push the card away; follow it
      // with the remaining corrections until the highlight window ends.
      if (at - settledAt > holdMs) {
        finish();
        return;
      }
      if (!locateTargetInView(measured)) correct(target, locateScrollDelta(measured));
      handle = schedule(step);
      return;
    }

    if (corrections < maxCorrections && options.ensureVisible?.(target, measured)) {
      corrections += 1;
      stable = 0;
      lastTop = null;
      stuck = false;
      handle = schedule(step);
      return;
    }
    const delta = locateScrollDelta(measured);
    if (Math.abs(delta) > 2 && !stuck && correct(target, delta)) {
      handle = schedule(step);
      return;
    }
    const inView = locateTargetInView(measured);
    const top = measured.target.top;
    // Layout moved on its own (media, rows rendering): scrolling may help again.
    if (lastTop !== null && Math.abs(top - lastTop) > 1) stuck = false;
    stable = inView && lastTop !== null && Math.abs(top - lastTop) <= 1 ? stable + 1 : 0;
    lastTop = top;
    if (inView && stable >= stableFrames) {
      settle(target, at, "settled");
    } else if (at - mountedAt > settleTimeoutMs || (stuck && !inView) || fallbackAt !== null) {
      if (inView) {
        // The page never fully stopped moving, but the card is on screen.
        settle(target, at, "timeout");
      } else if (fallbackAt === null && options.fallback) {
        fallbackAt = at;
        stuck = false;
        options.fallback(target);
      } else if (fallbackAt === null || at - fallbackAt > fallbackWaitMs) {
        // Never declare success for a card the reader cannot see.
        options.onFailed?.();
        finish();
        return;
      }
    }
    handle = schedule(step);
  };

  handle = schedule(step);
  return {
    cancel: finish,
    get done() {
      return done;
    },
  };
}

// Keys that scroll the page; pressing one means the reader took over.
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Calls `cancel` on the reader's first own scroll gesture. Returns the unsubscribe. */
export function onReaderScrollIntent(
  cancel: () => void,
  { extraTargets = [], ignore }: { extraTargets?: readonly EventTarget[]; ignore?: (target: Element) => boolean } = {},
): () => void {
  const ignored = (event: Event) => {
    const target = event.target;
    return Boolean(ignore && target && typeof (target as Element).closest === "function" && ignore(target as Element));
  };
  const keydown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    if (SCROLL_KEYS.has(key) && !ignored(event)) cancel();
  };
  const gesture = (event: Event) => {
    if (!ignored(event)) cancel();
  };
  const options = { capture: true, passive: true } as const;
  window.addEventListener("wheel", gesture, options);
  window.addEventListener("touchstart", gesture, options);
  window.addEventListener("keydown", keydown, options);
  for (const target of extraTargets) target.addEventListener("pointerdown", gesture, options);
  return () => {
    window.removeEventListener("wheel", gesture, options);
    window.removeEventListener("touchstart", gesture, options);
    window.removeEventListener("keydown", keydown, options);
    for (const target of extraTargets) target.removeEventListener("pointerdown", gesture, options);
  };
}
