import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readSignalFeedLocateRequest,
  requestSignalFeedLocate,
  signalFeedRowsForSources,
  SIGNAL_FEED_LOCATE_EVENT,
} from "./signal-feed-locate.ts";

test("summary source ids resolve to feed rows through row aliases, in feed order", () => {
  const rows = [
    { id: "x:3", aliases: ["x:3"] },
    { id: "telegram:9:1", aliases: ["telegram:9:1", "x:2"] },
    { id: "x:1", aliases: ["x:1"] },
  ];
  assert.deepEqual(signalFeedRowsForSources(rows, ["x:1", "x:2"]), ["telegram:9:1", "x:1"]);
  assert.deepEqual(signalFeedRowsForSources(rows, ["x:404"]), []);
});

test("a locate request reports whether a feed on the page took it", () => {
  const priorWindow = globalThis.window;
  const events = new EventTarget();
  globalThis.window = events;
  try {
    assert.equal(requestSignalFeedLocate(["x:1"]), false, "nobody listening");
    assert.equal(requestSignalFeedLocate([]), false, "nothing to locate");
    const handler = (event) => {
      const request = readSignalFeedLocateRequest(event);
      if (request?.ids.includes("x:1")) request.handled = true;
    };
    events.addEventListener(SIGNAL_FEED_LOCATE_EVENT, handler);
    assert.equal(requestSignalFeedLocate(["x:1"]), true);
    assert.equal(requestSignalFeedLocate(["x:2"]), false);
    events.removeEventListener(SIGNAL_FEED_LOCATE_EVENT, handler);
  } finally {
    globalThis.window = priorWindow;
  }
  assert.equal(readSignalFeedLocateRequest(new Event(SIGNAL_FEED_LOCATE_EVENT)), null);
});
