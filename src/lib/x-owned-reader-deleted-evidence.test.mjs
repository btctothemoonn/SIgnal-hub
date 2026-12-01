import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { recordedDeletedTweetIds, X_OWNED_DELETED_EVIDENCE_LIMIT } from "./x-owned-reader-state.ts";

const db = new DatabaseSync(":memory:");
db.exec("create table x_feed (id text primary key, account_username_key text, event_type text, created_at text)");
const insert = db.prepare("insert into x_feed values (?,?,?,?)");
// @kovainvest 2026-11-28: article deleted right after its self-reply.
insert.run("2126565253693735410", "kovainvest", "DELETE", "2026-11-28T06:34:00.000Z");
insert.run("2126565336472555695", "kovainvest", "NEW_TWEET_REPLY", "2026-11-28T06:34:00.000Z");
insert.run("2126559167985205392", "kovainvest", "DELETE", "2026-11-28T06:09:00.000Z");
insert.run("1999999999999999999", "someoneelse", "DELETE", "2026-11-28T06:34:00.000Z");
insert.run("2000000000000000000", "kovainvest", "DELETE", "2026-11-20T00:00:00.000Z");
insert.run("not-a-snowflake", "kovainvest", "DELETE", "2026-11-28T07:00:00.000Z");

const window = ["2026-11-28T06:32:49.059Z", "2026-11-30T06:32:49.059Z"];
assert.deepEqual(
  recordedDeletedTweetIds("kovainvest", ...window, db).sort(),
  ["2126559167985205392", "2126565253693735410"],
  "only this author's DELETE events within a day of the window, valid snowflakes only",
);
assert.deepEqual(recordedDeletedTweetIds("nobody", ...window, db), []);
assert.deepEqual(recordedDeletedTweetIds("kovainvest", ...window, new DatabaseSync(":memory:")), [], "no x_feed table -> no evidence");

for (let i = 0; i < X_OWNED_DELETED_EVIDENCE_LIMIT + 20; i++) insert.run(String(3000000000000000000n + BigInt(i)), "bulk", "DELETE", "2026-11-29T00:00:00.000Z");
assert.equal(recordedDeletedTweetIds("bulk", ...window, db).length, X_OWNED_DELETED_EVIDENCE_LIMIT, "bounded to the bridge limit");

console.log("ok - owned reader passes only this author's recorded DELETE ids as deletion evidence");
