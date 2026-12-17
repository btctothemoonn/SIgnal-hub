// Regressions for the five blocking findings of the PM #71 review (06f1a14).
// 1a, 1c, 2a, 2b, 3a–3c and 5 fail on that commit; 1b and 1d pin the new
// window hand-off and last-resort behaviour. Item 4 (other navigation takes
// over) is covered in e2e/signal-summary-evidence.spec.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { locateTargetInView, startSignalFeedLocateTask } from "./signal-feed-scroll.ts";
import { resolveSignalFeedLocateTarget } from "./signal-feed-locate.ts";
import { bindAlphaSummaryOpinionSources, mapReferencedEventSourceIds, parseAlphaSummaryContent } from "./alpha-summary.ts";
import { bindSignalSummaryEvidence } from "./signal-summary-events.ts";
import { reconcileSignalSummaryContinuity } from "./signal-summary-continuity.ts";

// ---- 1. Never highlight off screen; scroll the window when the feed box is at its end.
const box = (top, height) => ({ top, bottom: top + height, left: 0, right: 600 });

function drive(options, frames = 400) {
  const queue = [];
  let time = 0;
  const log = { settled: null, failed: false };
  startSignalFeedLocateTask({
    schedule: (callback) => queue.push(callback),
    cancelSchedule: () => queue.splice(0),
    now: () => time,
    resolve: () => "target",
    onSettled: (_target, outcome) => { log.settled ??= outcome; },
    onFailed: () => { log.failed = true; },
    ...options,
  });
  for (let frame = 0; frame < frames && queue.length; frame += 1) {
    time = frame * 16;
    queue.shift()();
  }
  return log;
}

test("1a. a scroller stuck at its end never declares an off-screen card located", () => {
  // Desktop tail row: the feed box is at its bottom, the card sits below the window.
  const region = { top: 456, bottom: 880, left: 0, right: 1440 };
  const log = drive({
    measure: () => ({ target: box(912, 113), region }),
    scrollBy: () => 0,
  });
  assert.equal(log.settled, null, "no highlight while the card is off screen");
  assert.equal(log.failed, true);
});

test("1b. chained scrolling (feed box, then window) brings the tail row on screen before highlighting", () => {
  let windowY = 0;
  let inner = 0;
  const innerMax = 300;
  const region = () => ({ top: Math.max(64, 456 - windowY), bottom: 880, left: 0, right: 1440 });
  let highlightedInView = null;
  const log = drive({
    measure: () => ({ target: box(1212 - inner - windowY, 113), region: region() }),
    scrollBy: (_target, delta) => {
      const before = inner + windowY;
      const nextInner = Math.min(innerMax, Math.max(0, inner + delta));
      const rest = delta - (nextInner - inner);
      inner = nextInner;
      windowY = Math.min(500, Math.max(0, windowY + rest));
      return inner + windowY - before;
    },
    onSettled: () => { highlightedInView = locateTargetInView({ target: box(1212 - inner - windowY, 113), region: region() }); },
  });
  assert.equal(log.failed, false);
  assert.equal(highlightedInView, true);
  assert.ok(windowY > 0, "the window took the remainder");
});

test("1c. a feed box entirely below a short window is brought on screen first", () => {
  // 1100×500: the feed box starts at 605, below the window bottom.
  let windowY = 0;
  let inner = 0;
  const region = () => {
    const top = Math.max(64, 605 - windowY);
    return { top, bottom: Math.max(top, 500), left: 0, right: 1100 };
  };
  let highlightedInView = null;
  drive({
    measure: () => ({ target: box(43173 + 605 - windowY - inner, 160), region: region() }),
    ensureVisible: () => {
      if (605 - windowY > 64 + 1) { windowY = 541; return true; }
      return false;
    },
    scrollBy: (_target, delta) => { inner += delta; return delta; },
    onSettled: () => { highlightedInView = locateTargetInView({ target: box(43173 + 605 - windowY - inner, 160), region: region() }); },
  });
  assert.equal(highlightedInView, true);
});

test("1d. the last resort (native scrollIntoView) is tried before giving up", () => {
  let fixed = false;
  const region = { top: 64, bottom: 768, left: 0, right: 1366 };
  const log = drive({
    measure: () => ({ target: fixed ? box(300, 113) : box(800, 113), region }),
    scrollBy: () => 0,
    fallback: () => { fixed = true; },
  });
  assert.equal(log.settled, "timeout");
  assert.equal(log.failed, false);
});

// ---- 2. A cached container only counts while it still quotes this post.
const kawz = (quoteId) => ({
  id: "original:kawz", aliases: ["x:2133291626474967276"], representativeId: "x:2133291626474967276",
  members: [{ id: "x:2133291626474967276", quotedTweet: quoteId === null ? null : { id: quoteId } }],
});
const wayne = { id: "x:2133235830596714987", containerId: "x:2133291626474967276", layer: "reply" };

test("2a. a container now quoting somebody else, or nothing, is not the target", () => {
  assert.equal(resolveSignalFeedLocateTarget([kawz("999")], wayne), null, "another author's quote is never highlighted");
  assert.equal(resolveSignalFeedLocateTarget([kawz(null)], wayne), null, "no quote block: open the original instead");
  assert.deepEqual(resolveSignalFeedLocateTarget([kawz("2133235830596714987")], wayne), {
    rowId: "original:kawz", kind: "quote", memberId: "x:2133291626474967276", folded: false, targetId: wayne.id,
  });
});

test("2b. another card still quoting the post is found when the bound container changed", () => {
  const other = { id: "x:7", aliases: ["x:7"], representativeId: "x:7", members: [{ id: "x:7", quotedTweet: { id: "2133235830596714987" } }] };
  assert.deepEqual(resolveSignalFeedLocateTarget([kawz("999"), other], wayne), { rowId: "x:7", kind: "quote", memberId: "x:7", folded: false, targetId: wayne.id });
});

// ---- 3. An id that is both a message and a quoted layer still follows the author.
const status = (user, id) => `https://x.com/${user}/status/${id}`;
const items = [
  { id: "x:111111", author: "Alice", authorUsername: "alice", link: status("alice", "111111") },
  {
    id: "x:222222", author: "Bob", authorUsername: "bob", link: status("bob", "222222"), body: "My take: buy the dip",
    context: { relation: "quote", id: "x:111111", author: "Alice", authorUsername: "alice", text: "Dip incoming", link: status("alice", "111111") },
  },
];
const bindOne = (author, sourceIds, input = items) => {
  const parsed = parseAlphaSummaryContent(JSON.stringify({ headline: "h", stocks: [{ target: "T", opinions: [{ author, view: "v", sourceIds }] }], crypto: [] }));
  return bindAlphaSummaryOpinionSources(parsed, input).stocks[0].opinions[0];
};

test("3a. the author wrote the quoting post: bind it even though the cited id also has its own row", () => {
  assert.equal(bindOne("Bob", ["x:111111"]).sources[0].id, "x:222222");
  assert.equal(bindOne("Bob", ["x:111111"], [items[1]]).sources[0].id, "x:222222", "same answer with or without Alice's own row");
  assert.equal(bindOne("Alice", ["x:111111"]).sources[0].id, "x:111111");
});

test("3b. no author match: the evidence is kept but never becomes the author's link", () => {
  const carol = bindOne("Carol", ["x:111111"]);
  assert.equal(carol.sources.length, 1);
  assert.equal(carol.sources[0].authorMismatch, true);
  const mixed = bindOne("Bob", ["x:999", "x:111111", "x:222222"]);
  assert.deepEqual(mixed.sources.map((source) => [source.id, source.authorMismatch ?? false]), [["x:222222", false]]);
});

test("3c. ambiguity (two quoting authors share the name) is not resolved by guessing", () => {
  const twins = [
    ...items,
    {
      id: "x:333333", author: "Bob", authorUsername: "bob_other", link: status("bob_other", "333333"), body: "Same",
      context: { relation: "quote", id: "x:111111", author: "Alice", authorUsername: "alice", text: "Dip incoming", link: status("alice", "111111") },
    },
  ];
  const bob = bindOne("Bob", ["x:111111"], twins);
  assert.equal(bob.sources[0].authorMismatch, true);
  assert.equal(bob.sources[0].id, "x:111111");
});

// ---- 5. An old quoted post cannot re-date itself as a new withdrawal.
const period = { audience: "signals", scope: "12h" };
const anchor = { id: "tg:1", source: "Telegram", author: "Acme team", createdAt: "2026-10-02T03:00:00.000Z", text: "Acme protocol testing opens next week.", translation: null, link: "https://t.me/team/1" };
const card = (overrides = {}) => ({
  title: "Acme protocol testing", change: "The team schedules protocol testing.", whyTrack: "Results affect deployment.", evidenceType: "reported",
  watch: ["Testing completes"], invalidate: ["Acme protocol testing is withdrawn"], sourceIds: ["tg:1"], sources: [], ...overrides,
});
const withdrawn = "Acme protocol testing is withdrawn; the earlier testing schedule was retracted.";

function nextRound(item, proofSourceId) {
  const first = reconcileSignalSummaryContinuity({ events: bindSignalSummaryEvidence([card()], [anchor]), items: [anchor], period, generatedAt: "2026-10-02T04:00:00.000Z" });
  const previous = { period, generatedAt: "2026-10-02T04:00:00.000Z", summary: { events: first.events, eventHistory: first.eventHistory } };
  const raw = [card({ sourceIds: [proofSourceId], previousEventId: first.events[0].tracking.id,
    progressProof: { kind: "invalidation", sourceId: proofSourceId, quote: withdrawn, reason: "Withdrawn." } })];
  const events = bindSignalSummaryEvidence(mapReferencedEventSourceIds(raw, [item]), [item]);
  return reconcileSignalSummaryContinuity({ events, items: [item], period, previous, generatedAt: "2026-10-02T05:00:00.000Z" });
}

test("5. a new message quoting an old withdrawal keeps the event continuing; its own words still count", () => {
  const container = {
    id: "tg:5", source: "Telegram", author: "Relay", createdAt: "2026-10-02T04:30:00.000Z", translation: null, link: "https://t.me/relay/5",
    text: `[Quote Acme team] ${withdrawn}`, body: "",
    context: { relation: "reply", id: "tg:2", author: "Acme team", createdAt: "2026-10-02T02:00:00.000Z", text: withdrawn, link: "https://t.me/team/2" },
  };
  assert.notEqual(nextRound(container, "tg:2").events[0].tracking.state, "invalidated", "proof naming the old inner post");
  assert.notEqual(nextRound(container, "tg:5").events[0].tracking.state, "invalidated", "proof naming the container, words only in the quote");
  const ownWords = { ...container, text: `${withdrawn}\n[Quote Acme team] Earlier note`, body: withdrawn, context: { ...container.context, text: "Earlier note" } };
  assert.equal(nextRound(ownWords, "tg:5").events[0].tracking.state, "invalidated", "the outer author's own new words still invalidate");
});
