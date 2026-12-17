// Suggestions from the final PM #71 review (84497a1); every test here fails
// on that commit. The live quote swap in the browser is covered in
// e2e/signal-summary-evidence.spec.ts ("live quote swap").
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as locate from "./signal-feed-locate.ts";
import { bindAlphaSummaryOpinionSources, getOrCreateAlphaSummary, parseAlphaSummaryContent } from "./alpha-summary.ts";
import { collectSignalSummaryInput } from "./signal-summary-input.ts";

const status = (user, id) => `https://x.com/${user}/status/${id}`;

// ---- P2-1. A located place remembers the post it shows.
const WAYNE = "x:2133235830596714987";
const kawz = (quoteId) => ({
  id: "original:kawz", aliases: ["x:2133291626474967276"], representativeId: "x:2133291626474967276",
  members: [{ id: "x:2133291626474967276", quotedTweet: quoteId ? { id: quoteId } : null }],
});
const rehost = { id: "x:7", aliases: ["x:7"], representativeId: "x:7", members: [{ id: "x:7", quotedTweet: { id: "2133235830596714987" } }] };
const target = { id: WAYNE, containerId: "x:2133291626474967276", layer: "reply" };

test("P2-1a. a located quote carries its post and stops holding once the card quotes another post", () => {
  const place = locate.resolveSignalFeedLocateTarget([kawz("2133235830596714987")], target);
  assert.equal(place.targetId, WAYNE, "the place names the post it shows");
  assert.equal(typeof locate.signalFeedPlaceHolds, "function");
  assert.equal(locate.signalFeedPlaceHolds([kawz("2133235830596714987")], place), true);
  assert.equal(locate.signalFeedPlaceHolds([kawz("2133291626999999999")], place), false, "same card, different quotation");
  assert.equal(locate.signalFeedPlaceHolds([kawz(null)], place), false, "quote removed");
  assert.equal(locate.signalFeedPlaceHolds([], place), false, "card gone");
  // Render-time check used by every quote block.
  assert.equal(locate.signalFeedQuoteShowsPlace(place, "x:2133291626474967276", { id: "2133235830596714987" }), true);
  assert.equal(locate.signalFeedQuoteShowsPlace(place, "x:2133291626474967276", { id: "2133291626999999999" }), false);
});

test("P2-1b. after a swap the place moves to another card quoting the post, or disappears", () => {
  const place = locate.resolveSignalFeedLocateTarget([kawz("2133235830596714987")], target);
  assert.equal(locate.reconcileSignalFeedLocatePlace([kawz("2133235830596714987"), rehost], place), place, "unchanged: same place");
  assert.deepEqual(locate.reconcileSignalFeedLocatePlace([kawz("2133291626999999999"), rehost], place), {
    rowId: "x:7", kind: "quote", memberId: "x:7", folded: false, targetId: WAYNE,
  });
  assert.equal(locate.reconcileSignalFeedLocatePlace([kawz("2133291626999999999")], place), null);
  // A post with its own row holds while that row carries it.
  const own = { id: "x:1", aliases: ["x:1"], representativeId: "x:1", members: [{ id: "x:1" }] };
  const row = locate.resolveSignalFeedLocateTarget([own], { id: "x:1" });
  assert.equal(locate.signalFeedPlaceHolds([own], row), true);
});

// ---- P2-2. The cache hash covers the layered text the model reads.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "signal-summary-final-"));
  const env = { TELEGRAM_PIPELINE_DB: join(dir, "telegram.sqlite"), X_PIPELINE_DB: join(dir, "x.sqlite"), SIGNAL_SUMMARY_DB: join(dir, "summary.sqlite") };
  const telegram = new DatabaseSync(env.TELEGRAM_PIPELINE_DB);
  telegram.exec(`
    create table telegram_channels (ref text primary key, title text, username text, channel_id text, enabled integer);
    create table telegram_messages (id text primary key, channel_ref text, channel_title text, channel_username text, channel_id text, message_id integer, message_url text, text text, created_at text, quoted_message_json text, translation_json text);
  `);
  const x = new DatabaseSync(env.X_PIPELINE_DB);
  x.exec(`
    create table x_accounts (username_key text primary key, username text, enabled integer);
    create table x_feed (id text primary key, account_username_key text, username text, display_name text, text text, created_at text, tweet_url text, quoted_tweet_json text, translation_json text);
  `);
  t.after(() => { telegram.close(); x.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    env,
    channel(ref, id) { telegram.prepare("insert into telegram_channels values (?, ?, ?, ?, 1)").run(ref, ref, ref, id); },
    message(ref, channelId, id, at, text, quote) {
      telegram.prepare("insert into telegram_messages values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)").run(
        `${channelId}:${id}`, ref, ref, ref, channelId, id, `https://t.me/${ref}/${id}`, text, at, JSON.stringify(quote));
    },
    account(username) { x.prepare("insert into x_accounts values (?, ?, 1)").run(username.toLowerCase(), username); },
    tweet(username, id, at, text, quote) {
      x.prepare("insert into x_feed values (?, ?, ?, ?, ?, ?, ?, ?, null)").run(
        id, username.toLowerCase(), username, username, text, at, status(username, id), JSON.stringify(quote));
    },
    setQuote(id, quote) { x.prepare("update x_feed set quoted_tweet_json = ? where id = ?").run(JSON.stringify(quote), id); },
  };
}

const period = () => ({
  key: "signals:12h", scope: "12h", audience: "signals", inputBudgetVersion: 4, signalContentVersion: 4,
  label: "最近 12 小时", startAt: "2026-12-16T15:00:00.000Z", endAt: "2026-12-17T03:00:00.000Z", timeZone: "Asia/Shanghai",
});

test("P2-2. a change that survives only in the layered text still regenerates the summary", async (t) => {
  const data = fixture(t);
  data.account("KawzInvests");
  const wayne = (tail) => ({ id: "2133235830596714987", text: `${"W".repeat(494)} ${tail}`, username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: status("wayneliang", "2133235830596714987"), relation: "reply" });
  data.tweet("KawzInvests", "2133291626474967276", "2026-12-17T01:00:00.000Z", "Same here", wayne("buy"));
  const before = collectSignalSummaryInput(period(), data.env).items[0];
  data.setQuote("2133291626474967276", wayne("sell"));
  const after = collectSignalSummaryInput(period(), data.env).items[0];
  // The boundary case: the combined text is cut before the changed word, the
  // layered text the model reads is not.
  assert.equal(before.text, after.text);
  assert.notEqual(before.context.text, after.context.text);
  data.setQuote("2133291626474967276", wayne("buy"));

  const env = { ...data.env, AI_SUMMARY_API_KEY: "fixture", AI_SUMMARY_BASE_URL: "https://summary.fixture/v1", AI_SUMMARY_MODEL: "fixture-model",
    AI_SUMMARY_REFRESH_INTERVAL_MS: "1" };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      headline: "NVDA", stocks: [{ target: "NVDA", opinions: [{ author: "Wayne Liang", view: "v", sourceIds: ["x:2133235830596714987"] }] }], crypto: [], events: [],
    }) } }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = new Date("2026-12-17T03:00:00.000Z");
  assert.equal((await getOrCreateAlphaSummary({ now, env, force: true })).status, "generated");
  // Age the cache past its refresh interval: only the input hash decides now.
  const age = () => {
    const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
    db.prepare("update alpha_summary_cache set generated_at = ?").run("2026-12-17T00:00:00.000Z");
    db.close();
  };
  age();
  const later = new Date(now.getTime() + 60_000);
  assert.equal((await getOrCreateAlphaSummary({ now: later, env })).status, "cached", "same input: the cache is reused");
  assert.equal(calls, 1);
  data.setQuote("2133291626474967276", wayne("sell"));
  age();
  const changed = await getOrCreateAlphaSummary({ now: later, env });
  assert.equal(calls, 2, "the model is asked again");
  assert.equal(changed.status, "generated");
});

// ---- P3. Unusual source data.
test("P3a. a Telegram reference must name the same channel as its link", (t) => {
  const data = fixture(t);
  data.channel("macro", "1858640084");
  const quote = (messageUrl, extra = {}) => ({ id: "1858640084:9001", text: "BTC holds 30k first", channelTitle: "macro", channelUsername: "macro", messageUrl, ...extra });
  data.message("macro", "1858640084", 9201, "2026-12-17T02:00:00.000Z", "a", quote("https://t.me/c/99990000/9001"));
  data.message("macro", "1858640084", 9202, "2026-12-17T02:01:00.000Z", "b", quote("https://t.me/otherchannel/9001"));
  data.message("macro", "1858640084", 9203, "2026-12-17T02:02:00.000Z", "c", quote("https://t.me/macro/9001"));
  data.message("macro", "1858640084", 9204, "2026-12-17T02:03:00.000Z", "d", quote("https://t.me/c/1858640084/9001"));
  data.message("macro", "1858640084", 9205, "2026-12-17T02:04:00.000Z", "e", quote("https://t.me/s/Macro/9001"));
  const byId = new Map(collectSignalSummaryInput(period(), data.env).items.map((item) => [item.id, item]));
  assert.equal(byId.get("telegram:1858640084:9201").context.id, undefined, "another channel's private link");
  assert.equal(byId.get("telegram:1858640084:9202").context.id, undefined, "another channel's public link");
  assert.equal(byId.get("telegram:1858640084:9202").context.text, "BTC holds 30k first", "the words stay");
  assert.equal(byId.get("telegram:1858640084:9203").context.id, "telegram:1858640084:9001");
  assert.equal(byId.get("telegram:1858640084:9204").context.id, "telegram:1858640084:9001");
  assert.equal(byId.get("telegram:1858640084:9205").context.id, "telegram:1858640084:9001", "usernames compare case-insensitively");
});

test("P3b. an X reference with an id that is not a tweet id is a conflict, not a gap", (t) => {
  const data = fixture(t);
  data.account("KawzInvests");
  const quote = (id) => ({ ...(id === undefined ? {} : { id }), text: "收盘买", username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: status("wayneliang", "2133235830596714987"), relation: "reply" });
  data.tweet("KawzInvests", "201", "2026-12-17T01:00:00.000Z", "a", quote("wayne-post"));
  data.tweet("KawzInvests", "202", "2026-12-17T01:01:00.000Z", "b", quote(undefined));
  data.tweet("KawzInvests", "203", "2026-12-17T01:02:00.000Z", "c", quote("x:2133235830596714987"));
  const byId = new Map(collectSignalSummaryInput(period(), data.env).items.map((item) => [item.id, item]));
  assert.equal(byId.get("x:201").context.id, undefined, "explicitly different id");
  assert.equal(byId.get("x:202").context.id, "x:2133235830596714987", "missing id: taken from the status link");
  assert.equal(byId.get("x:203").context.id, "x:2133235830596714987", "prefixed tweet id");
});

test("P3c. layers without author data rank after confirmed matches", () => {
  const items = [
    { // Bob quotes a post whose author is unknown.
      id: "x:300", author: "Bob", authorUsername: "bob", link: status("bob", "300"),
      body: "my take", context: { relation: "quote", id: "x:301", author: "", text: "anonymous words", link: status("i", "301") },
    },
    { id: "x:302", link: status("i", "302") }, // no author data at all
    { id: "x:303", author: "Bob", authorUsername: "bob", link: status("bob", "303") },
  ];
  const bind = (opinions) => bindAlphaSummaryOpinionSources(
    parseAlphaSummaryContent(JSON.stringify({ headline: "h", stocks: [{ target: "T", opinions }], crypto: [] })), items,
  ).stocks[0].opinions[0].sources;
  // Cited the unknown inner post: Bob's own container is the confirmed match.
  assert.deepEqual(bind([{ author: "Bob", view: "v", sourceIds: ["x:301"] }]).map((source) => source.id), ["x:300"]);
  // Unknown and confirmed sources: the confirmed one is the author's link.
  const sources = bind([{ author: "Bob", view: "v", sourceIds: ["x:302", "x:303"] }]);
  assert.deepEqual(sources.map((source) => [source.id, source.authorMismatch ?? false]), [["x:303", false], ["x:302", false]]);
  // Unknown alone still counts as the author's (it cannot contradict).
  assert.deepEqual(bind([{ author: "Bob", view: "v", sourceIds: ["x:302"] }]), [{ id: "x:302", link: status("i", "302") }]);
});
