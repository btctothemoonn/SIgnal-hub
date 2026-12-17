import assert from "node:assert/strict";
import { test } from "node:test";
import { locateScrollDelta, locateTargetInView, onReaderScrollIntent, startSignalFeedLocateTask } from "./signal-feed-scroll.ts";

const region = { top: 64, bottom: 820, left: 0, right: 1000 };
const box = (top, height, left = 0, width = 600) => ({ top, bottom: top + height, left, right: left + width });

test("delta centers normal cards and shows the start of tall ones", () => {
  assert.equal(locateScrollDelta({ target: box(1442, 200), region }), 1442 + 100 - (64 + 820) / 2);
  assert.equal(locateScrollDelta({ target: box(-2000, 1200), region }), -2000 - (64 + 12));
  assert.equal(locateScrollDelta({ target: box(100, 50), region: { ...region, bottom: 64 } }), 0);
});

test("in view means inside the visible region, including horizontally", () => {
  assert.equal(locateTargetInView({ target: box(300, 200), region }), true);
  assert.equal(locateTargetInView({ target: box(30, 200), region }), false, "under the sticky top bar");
  assert.equal(locateTargetInView({ target: box(700, 200), region }), false, "below the fold");
  assert.equal(locateTargetInView({ target: box(300, 200, 1000), region }), false, "phone feed panel still off to the side");
  assert.equal(locateTargetInView({ target: box(76, 2000), region }), true, "tall card starting at the top");
  assert.equal(locateTargetInView({ target: box(600, 2000), region }), false, "tall card starting low");
});

// A feed whose far rows are estimated at 420px until they are first rendered
// (content-visibility: auto), as in the PM #71 replay.
function simulatedFeed({ rows = 140, target = 96, realHeight = (index) => [130, 640, 260, 980, 180][index % 5], viewport = { top: 64, bottom: 820 } } = {}) {
  const heights = Array.from({ length: rows }, () => 420);
  const rendered = new Set();
  const feed = {
    scrollTop: 0,
    frame: 0,
    mountedAtFrame: 0,
    lateMedia: null,
    tops() {
      const tops = [];
      let y = 0;
      for (const height of heights) {
        tops.push(y);
        y += height;
      }
      return tops;
    },
    // Rows on screen (plus a margin) render and get their real height.
    render() {
      const tops = this.tops();
      for (let index = 0; index < rows; index += 1) {
        const top = tops[index] - this.scrollTop;
        if (top + heights[index] > viewport.top - 400 && top < viewport.bottom + 400 && !rendered.has(index)) {
          rendered.add(index);
          heights[index] = realHeight(index);
        }
      }
      if (this.lateMedia && this.frame === this.lateMedia.frame) heights[this.lateMedia.row] += this.lateMedia.grow;
    },
    targetBox() {
      return box(this.tops()[target] - this.scrollTop + viewport.top, heights[target]);
    },
  };
  return feed;
}

function runTask(feed, overrides = {}) {
  const queue = [];
  let time = 0;
  const log = { settled: null, missing: false, done: false, corrections: 0 };
  const task = startSignalFeedLocateTask({
    schedule: (callback) => queue.push(callback),
    cancelSchedule: () => queue.splice(0),
    now: () => time,
    resolve: () => (feed.frame >= feed.mountedAtFrame ? "target" : null),
    measure: () => ({ target: feed.targetBox(), region }),
    scrollBy: (_target, delta) => {
      log.corrections += 1;
      feed.scrollTop += delta;
    },
    onSettled: (_target, outcome) => {
      log.settled = { outcome, frame: feed.frame, inView: locateTargetInView({ target: feed.targetBox(), region }) };
    },
    onMissing: () => { log.missing = true; },
    onDone: () => { log.done = true; },
    ...overrides,
  });
  for (let frame = 0; frame < 600 && queue.length; frame += 1) {
    feed.frame = frame;
    feed.render();
    time = frame * 16;
    queue.shift()();
  }
  return { log, task, inView: () => locateTargetInView({ target: feed.targetBox(), region }) };
}

test("a long jump through estimated heights settles on the real target before highlighting", () => {
  const feed = simulatedFeed();
  const { log, inView } = runTask(feed);
  assert.equal(log.settled?.outcome, "settled");
  assert.equal(log.settled.inView, true, "highlight starts only when the target is on screen");
  assert.ok(log.corrections >= 2, "estimated heights forced at least one re-measure");
  assert.ok(log.corrections <= 12);
  assert.equal(inView(), true);
  assert.equal(log.done, true);
});

test("late media above the target after settling is followed during the highlight", () => {
  const feed = simulatedFeed();
  feed.lateMedia = { frame: 30, row: 94, grow: 700 };
  const { log, inView } = runTask(feed);
  assert.equal(log.settled?.outcome, "settled");
  assert.ok(log.settled.frame < 30, "settled before the image arrived");
  assert.equal(inView(), true, "corrected after the image pushed the card away");
});

test("it waits for the target row to mount (render window, phone panel switch)", () => {
  const feed = simulatedFeed();
  feed.mountedAtFrame = 20;
  const { log, inView } = runTask(feed);
  assert.ok(log.settled.frame > 20);
  assert.equal(inView(), true);
});

test("a target that never mounts reports missing; a superseded task stops quietly", () => {
  const feed = simulatedFeed();
  feed.mountedAtFrame = 10_000;
  const missing = runTask(feed, { mountTimeoutMs: 500 });
  assert.equal(missing.log.missing, true);
  assert.equal(missing.log.settled, null);
  const superseded = runTask(simulatedFeed(), { alive: () => false });
  assert.equal(superseded.log.settled, null);
  assert.equal(superseded.log.corrections, 0);
  assert.equal(superseded.log.done, true);
});

test("a page that never stops moving still highlights after a final correction", () => {
  const feed = simulatedFeed();
  let flip = 0;
  const { log } = runTask(feed, {
    measure: () => {
      flip += 1;
      const target = feed.targetBox();
      return { target: { ...target, top: target.top + (flip % 2 ? 0 : 8), bottom: target.bottom + (flip % 2 ? 0 : 8) }, region };
    },
    maxCorrections: 3,
    settleTimeoutMs: 400,
  });
  assert.equal(log.settled?.outcome, "timeout");
  assert.ok(log.corrections <= 4);
});

test("cancel stops corrections immediately", () => {
  const queue = [];
  let scrolled = 0;
  const task = startSignalFeedLocateTask({
    schedule: (callback) => queue.push(callback),
    cancelSchedule: () => queue.splice(0),
    now: () => 0,
    resolve: () => "target",
    measure: () => ({ target: box(4000, 200), region }),
    scrollBy: () => { scrolled += 1; },
    onSettled: () => assert.fail("cancelled tasks never highlight"),
  });
  task.cancel();
  while (queue.length) queue.shift()();
  assert.equal(scrolled, 0);
  assert.equal(task.done, true);
});

test("reader wheel, touch or scroll keys cancel; summary-pane gestures and typing do not", () => {
  const priorWindow = globalThis.window;
  const target = new EventTarget();
  globalThis.window = target;
  const element = (insideSummary, editable = false) => ({ closest: (selector) => (selector.includes("summary") ? insideSummary : editable) || null });
  const fire = (type, init = {}, from = element(false)) => {
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: from });
    for (const [key, value] of Object.entries(init)) Object.defineProperty(event, key, { value });
    target.dispatchEvent(event);
  };
  try {
    let cancels = 0;
    const timeline = new EventTarget();
    const stop = onReaderScrollIntent(() => { cancels += 1; }, {
      extraTargets: [timeline],
      ignore: (node) => Boolean(node.closest("[data-signal-summary-pane]")),
    });
    fire("wheel");
    fire("touchstart");
    fire("keydown", { key: "PageDown" });
    fire("keydown", { key: "a" });
    fire("keydown", { key: "ArrowDown" }, element(false, true));
    fire("wheel", {}, element(true));
    timeline.dispatchEvent(new Event("pointerdown"));
    assert.equal(cancels, 4);
    stop();
    fire("wheel");
    assert.equal(cancels, 4);
  } finally {
    globalThis.window = priorWindow;
  }
});
