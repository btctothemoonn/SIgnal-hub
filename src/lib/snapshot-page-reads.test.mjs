import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { getXPipelineSnapshot, initXPipelineDb, upsertXPipelineAccount, upsertXPipelineFeedOnly } from "./x-pipeline-store.ts";
import { getTelegramPipelineSnapshot, initTelegramPipelineDb, upsertTelegramPipelineChannel, upsertTelegramPipelineMessage } from "./telegram-pipeline-store.ts";
import { getXAccountCoverageSnapshot } from "./x-owned-reader-state.ts";

// The short first page must never change what the full overfetch would have returned.
const start = Date.parse("2026-12-20T00:00:00.000Z");
const limitsAsked = (db, run) => {
  const limits = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!/limit \?\s*$/.test(sql)) return statement;
    return { all: (...values) => { limits.push(values.at(-1)); return statement.all(...values); } };
  };
  try { return { result: run(), limits }; } finally { db.prepare = prepare; }
};

{
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  for (const username of ["alice", "bob"]) {
    upsertXPipelineAccount({ username, name: username, profileUrl: "", avatar: null, note: "" }, db);
  }
  const add = (id, username, createdAt, text) => upsertXPipelineFeedOnly({ eventType: "NEW_TWEET", remark: "", raw: {}, feedItem: {
    id: String(id), text, createdAt, username, displayName: username, profileUrl: `https://x.com/${username}`,
    userAvatar: "", tweetUrl: `https://x.com/${username}/status/${id}`, hashtags: [], likes: 0, retweets: 0, replies: 0,
    quotes: 0, views: 0, media: [], quotedTweet: null, origin: "watch", queryLabel: "985monitor / new", eventType: "NEW_TWEET", translation: null,
  } }, db);
  const at = (minute) => new Date(start + minute * 60_000).toISOString();
  for (let i = 0; i < 400; i += 1) add(1000 + i, i % 2 ? "alice" : "bob", at(i * 40), `independent post number ${i} ${"abcdefghij"[i % 10].repeat(20 + i % 7)} ${i * 7919}`);
  const plain = limitsAsked(db, () => getXPipelineSnapshot(20, db).feed);
  assert.deepEqual(plain.limits, [70], "a short page is enough when nothing is collapsed");
  assert.deepEqual(plain.result.map((item) => item.id), Array.from({ length: 20 }, (_, i) => String(1399 - i)));

  // 60 revisions of one post fill the first page: the full read must still find the older posts.
  for (let i = 0; i < 60; i += 1) add(5000 + i, "alice", new Date(start + 400 * 40 * 60_000 + i * 1000).toISOString(), `one long breaking announcement text that keeps being edited ${"x".repeat(i)}`);
  const collapsed = limitsAsked(db, () => getXPipelineSnapshot(20, db).feed);
  assert.deepEqual(collapsed.limits, [70, 100]);
  assert.deepEqual(collapsed.result.map((item) => item.id), ["5059", ...Array.from({ length: 19 }, (_, i) => String(1399 - i))]);

  // Old rows in another time format sort first as text but are old; they must not push newer posts out.
  for (let i = 0; i < 60; i += 1) db.prepare("update x_feed set created_at = 'Sat May 09 06:43:04 +0000 2026' where id = ?").run(String(5000 + i));
  assert.deepEqual(getXPipelineSnapshot(20, db).feed.map((item) => item.id), Array.from({ length: 20 }, (_, i) => String(1399 - i)));

  // Coverage: one scan for all authors, newest ingest from the author's last inserted row.
  db.prepare("update x_feed set inserted_at = '2026-12-01T00:00:00.000Z' where account_username_key = 'alice' and id != '5059'").run();
  db.prepare("update x_feed set inserted_at = '2026-12-02T00:00:00.000Z' where id = '5059'").run();
  db.prepare("delete from x_feed_observations").run();
  db.prepare("insert into x_feed_observations values('1','monitor985','Alice','2026-12-03T00:00:00.000Z','2026-12-03T00:00:00.000Z',1),('2','monitor985','alice','2026-12-04T00:00:00.000Z','2026-12-04T00:00:00.000Z',1),('3','owned-reader','alice','2026-12-09T00:00:00.000Z','2026-12-09T00:00:00.000Z',1)").run();
  const [alice, bob, nobody] = getXAccountCoverageSnapshot(["alice", "bob", "nobody"], db, {}, start).accounts;
  assert.equal(alice.lastIngestedAt, "2026-12-02T00:00:00.000Z");
  assert.equal(alice.evidenceAt, "2026-12-04T00:00:00.000Z");
  assert.equal(bob.evidence, "covered", "an author without observations still falls back to stored 985 posts");
  assert.equal(nobody.lastIngestedAt, null);
  assert.equal(nobody.evidence, "unverified");
}

{
  const db = new DatabaseSync(":memory:");
  initTelegramPipelineDb(db);
  const channel = (ref, channelId) => ({ ref, title: ref, username: ref, channelId, link: `https://t.me/${ref}`, avatar: null, avatarUpdatedAt: null });
  upsertTelegramPipelineChannel(channel("research", "100"), db);
  const add = (ref, channelId, messageId, minute) => upsertTelegramPipelineMessage({
    channelRef: ref, channelTitle: ref, channelUsername: ref, channelId, channelLink: `https://t.me/${ref}`, channelAvatar: null,
    messageId, messageUrl: `https://t.me/${ref}/${messageId}`, text: `message ${messageId}`, createdAt: new Date(start + minute * 60_000).toISOString(),
    views: 0, forwards: 0, origin: "realtime", media: null, raw: { big: "x".repeat(100) },
  }, db);
  for (let i = 0; i < 100; i += 1) add("research", "100", i, i);
  const plain = limitsAsked(db, () => getTelegramPipelineSnapshot(20, db).feed);
  assert.deepEqual(plain.limits, [50]);
  assert.deepEqual(plain.result.map((item) => item.id), Array.from({ length: 20 }, (_, i) => `100:${99 - i}`));
  // Relay messages without an enabled channel row are only dropped after the read; they must not shorten the list.
  const [relay] = (process.env.TELEGRAM_X_SOURCE_CHANNELS = "relayfixture").split(",");
  for (let i = 0; i < 40; i += 1) add(relay, "200", i, 1000 + i);
  const relayed = limitsAsked(db, () => getTelegramPipelineSnapshot(20, db).feed);
  assert.deepEqual(relayed.limits, [50, 60]);
  assert.deepEqual(relayed.result.map((item) => item.id), Array.from({ length: 20 }, (_, i) => `100:${99 - i}`));
}
console.log("ok - snapshot page reads");
