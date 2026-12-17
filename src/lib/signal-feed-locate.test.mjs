import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readSignalFeedLocateRequest,
  requestSignalFeedLocate,
  resolveSignalFeedLocateTarget,
  signalFeedQuoteKey,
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
    assert.equal(requestSignalFeedLocate([{ id: "x:1" }]), false, "nobody listening");
    assert.equal(requestSignalFeedLocate([]), false, "nothing to locate");
    const handler = (event) => {
      const request = readSignalFeedLocateRequest(event);
      if (request?.targets.some((target) => target.id === "x:1")) request.handled = true;
    };
    events.addEventListener(SIGNAL_FEED_LOCATE_EVENT, handler);
    assert.equal(requestSignalFeedLocate([{ id: "x:1" }]), true);
    assert.equal(requestSignalFeedLocate([{ id: "x:2", containerId: "x:3", layer: "reply" }]), false);
    events.removeEventListener(SIGNAL_FEED_LOCATE_EVENT, handler);
  } finally {
    globalThis.window = priorWindow;
  }
  assert.equal(readSignalFeedLocateRequest(new Event(SIGNAL_FEED_LOCATE_EVENT)), null);
  assert.equal(readSignalFeedLocateRequest(new CustomEvent(SIGNAL_FEED_LOCATE_EVENT, { detail: { ids: ["x:1"], handled: false } })), null, "the version 3 shape is not a request");
  assert.equal(readSignalFeedLocateRequest(new CustomEvent(SIGNAL_FEED_LOCATE_EVENT, { detail: { targets: [{ id: 3 }], handled: false } })), null);
});

const single = (id, quoteId = null) => ({ id, aliases: [id], representativeId: id, members: [{ id, quotedTweet: quoteId ? { id: quoteId } : null }] });

// Shapes from PM #71: replies and quotes whose inner post has no row of its own.
const rows = [
  single("x:2133291626474967276", "2133235830596714987"), // KawzInvests replying to Wayne Liang
  single("x:2133142030545228105", "2132921309135007854"), // 丰密 quoting Arcus Eddie
  {
    id: "original:https://x.com/i/status/2133256972657107160",
    aliases: ["x:2133256972657107160", "telegram:1858640084:9268", "x:2133243406457737388"],
    representativeId: "x:2133256972657107160",
    members: [
      { id: "x:2133256972657107160", quotedTweet: null },
      { id: "telegram:1858640084:9268", quotedTweet: { id: "1858640084:9001" } },
      { id: "x:2133243406457737388", quotedTweet: { id: "2132707380207177877" } },
    ],
  },
  single("x:2133234095446761880"), // 川沐 NVDA, its own row
  single("telegram:77:5", "77:4:reply"),
];

test("an original post with its own row resolves to that row", () => {
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2133234095446761880" }), {
    rowId: "x:2133234095446761880", kind: "row", memberId: "x:2133234095446761880", folded: false, targetId: "x:2133234095446761880",
  });
  // The representative of an aggregated row is the card itself.
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2133256972657107160" }), {
    rowId: rows[2].id, kind: "row", memberId: "x:2133256972657107160", folded: false, targetId: "x:2133256972657107160",
  });
  // The own row wins over the container the summary bound.
  assert.equal(resolveSignalFeedLocateTarget(rows, { id: "x:2133234095446761880", containerId: "x:2133291626474967276" }).kind, "row");
});

test("a folded group member resolves to that member, not the group's first card", () => {
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2133243406457737388" }), {
    rowId: rows[2].id, kind: "member", memberId: "x:2133243406457737388", folded: true, targetId: "x:2133243406457737388",
  });
});

test("a quoted or replied-to post without its own row resolves to the quote block of its container", () => {
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2133235830596714987", containerId: "x:2133291626474967276", layer: "reply" }), {
    rowId: "x:2133291626474967276", kind: "quote", memberId: "x:2133291626474967276", folded: false, targetId: "x:2133235830596714987",
  });
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2132921309135007854", containerId: "x:2133142030545228105", layer: "quote" }), {
    rowId: "x:2133142030545228105", kind: "quote", memberId: "x:2133142030545228105", folded: false, targetId: "x:2132921309135007854",
  });
  // The container is a folded member: its own quote block inside the group list.
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2132707380207177877", containerId: "x:2133243406457737388", layer: "quote" }), {
    rowId: rows[2].id, kind: "quote", memberId: "x:2133243406457737388", folded: true, targetId: "x:2132707380207177877",
  });
});

test("without a loaded container, any card quoting the same post is used; otherwise nothing", () => {
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "x:2132707380207177877", containerId: "x:999" }), {
    rowId: rows[2].id, kind: "quote", memberId: "x:2133243406457737388", folded: true, targetId: "x:2132707380207177877",
  });
  assert.deepEqual(resolveSignalFeedLocateTarget(rows, { id: "telegram:1858640084:9001" }), {
    rowId: rows[2].id, kind: "quote", memberId: "telegram:1858640084:9268", folded: true, targetId: "telegram:1858640084:9001",
  });
  assert.equal(resolveSignalFeedLocateTarget(rows, { id: "x:2132727502393299081" }), null);
  assert.equal(resolveSignalFeedLocateTarget(rows, { id: "x:404", containerId: "x:405" }), null);
});

test("quote keys follow the member's network and skip synthetic reply ids", () => {
  assert.equal(signalFeedQuoteKey("x:1", { id: "2" }), "x:2");
  assert.equal(signalFeedQuoteKey("x:1", { id: "x:2" }), "x:2");
  assert.equal(signalFeedQuoteKey("telegram:9:1", { id: "9:0" }), "telegram:9:0");
  assert.equal(signalFeedQuoteKey("telegram:9:1", { id: "telegram:9:1:reply" }), null);
  assert.equal(signalFeedQuoteKey("original:x", { id: "2" }), null);
  assert.equal(signalFeedQuoteKey("x:1", null), null);
});
