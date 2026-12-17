import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApeWireReader } from "./apewire-reader.mjs";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";
import { APEWIRE_STATUS_KEY } from "../src/lib/apewire-news.ts";

const dir = mkdtempSync(join(tmpdir(), "apewire-reader-"));
const store = openEqnNewsStore(join(dir, "news.sqlite"));
const pushPath = join(dir, "brief.sqlite");
const nowMs = Date.parse("2026-12-17T12:00:00Z");
let clock = nowMs;
const sec = (ms) => Math.floor(ms / 1000);
const message = (id, text, date = clock) => ({ className: "Message", id, message: text, date: sec(date), peerId: { channelId: { toString: () => "2123456789" } } });
let entity = { className: "Channel", id: { toString: () => "2123456789" }, username: "apewirenewsCN", title: "ApeWire 中文", left: false };
let history = [message(10, "*旧帖 $BTC", nowMs - 3_600_000), message(11, "*刚发的 $ETH", nowMs - 30_000), { className: "MessageService", id: 12, date: sec(nowMs) }];
let failEntity = null;
const joinCalls = [];
const client = {
  getEntity: async () => { if (failEntity) throw failEntity; return entity; },
  getMessages: async () => history,
  invoke: async (request) => { joinCalls.push(request); throw new Error("reader must not call Telegram methods itself"); },
};
const logs = [];
const outbox = () => {
  const db = new DatabaseSync(pushPath);
  try { return db.prepare("SELECT event_id FROM important_push_outbox ORDER BY sequence").all().map(row => String(row.event_id)); }
  finally { db.close(); }
};
try {
  const reader = createApeWireReader(client, { store, pushPath, env: {}, now: () => clock, log: (event, data) => logs.push({ event, ...data }), ref: "apewirenewsCN" });
  assert.equal(reader.matches(message(1, "x")), false, "nothing matches before the channel is resolved");
  await reader.sync();
  assert.deepEqual(store.feed({ source: "apewire" }).items.map(item => item.id), ["ape:2123456789:11", "ape:2123456789:10"]);
  assert.deepEqual(outbox(), ["ape:2123456789:11"], "catch-up pushes only the post from the last few minutes");
  let status = store.getState(APEWIRE_STATUS_KEY);
  assert.deepEqual([status.readable, status.joined, status.error, status.lastMessageId], [true, true, null, 11]);

  // Realtime: matched by channel ID, stored and queued for push at once.
  clock += 5_000;
  const live = message(13, "*实时快讯 $SOL", clock);
  assert.equal(reader.matches(live), true);
  assert.equal(reader.matches({ ...live, peerId: { channelId: "999" } }), false, "other channels stay with the signal pipeline");
  reader.ingest(live, "realtime");
  assert.deepEqual(outbox(), ["ape:2123456789:11", "ape:2123456789:13"]);
  reader.ingest(live, "difference");
  assert.equal(outbox().length, 2, "realtime and difference polling deliver the same post once");

  // Not following the channel: visible warning, still read by polling.
  entity = { ...entity, left: true };
  await reader.sync();
  status = store.getState(APEWIRE_STATUS_KEY);
  assert.deepEqual([status.readable, status.joined], [true, false]);
  assert.match(status.error, /未关注 @apewirenewsCN/);

  // Unreadable channel (private, banned, session problem): error status.
  failEntity = Object.assign(new Error("CHANNEL_PRIVATE"), { errorMessage: "CHANNEL_PRIVATE" });
  await reader.sync();
  status = store.getState(APEWIRE_STATUS_KEY);
  assert.equal(status.readable, false);
  assert.match(status.error, /读取 @apewirenewsCN 失败.*CHANNEL_PRIVATE/);
  assert.deepEqual(joinCalls, [], "the reader never joins channels or messages bots");
  reader.fail("频道更新读取失败：FLOOD_WAIT");
  assert.match(store.getState(APEWIRE_STATUS_KEY).error, /FLOOD_WAIT/);
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("apewire reader passed");
