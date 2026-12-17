import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApeWireReader, createApewireIdentityResolver, isApewireEntity } from "./apewire-reader.mjs";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";
import { APEWIRE_STATUS_KEY } from "../src/lib/apewire-news.ts";

const dir = mkdtempSync(join(tmpdir(), "apewire-reader-"));
const dbPath = join(dir, "news.sqlite");
const pushPath = join(dir, "brief.sqlite");
const env = { SIGNAL_HUB_RUNTIME_DIR: dir };
const nowMs = Date.parse("2026-12-17T12:00:00Z");
let clock = nowMs;
const sec = (ms) => Math.floor(ms / 1000);
const CHANNEL = "2123456789";
const message = (id, text, date = clock) => ({ className: "Message", id, message: text, date: sec(date), peerId: { channelId: { toString: () => CHANNEL } } });
const baseEntity = { className: "Channel", id: { toString: () => CHANNEL }, username: "apewirenewsCN", title: "ApeWire 中文", left: false };
const outbox = () => {
  try {
    const db = new DatabaseSync(pushPath);
    try { return db.prepare("SELECT event_id FROM important_push_outbox ORDER BY sequence").all().map(row => String(row.event_id)); }
    finally { db.close(); }
  } catch { return []; }
};
const store = openEqnNewsStore(dbPath);
const status = () => store.getState(APEWIRE_STATUS_KEY);

function scenario(overrides = {}) {
  const calls = [];
  const state = { entity: baseEntity, history: [], difference: [], failEntity: null, hangEntity: false, ...overrides.state };
  const client = {
    getEntity: async () => { calls.push("getEntity"); if (state.hangEntity) return new Promise(() => {}); if (state.failEntity) throw state.failEntity; return state.entity; },
    getMessages: async () => { calls.push("getMessages"); return state.history; },
    invoke: async () => { throw new Error("reader must not call Telegram itself in tests"); },
  };
  const logs = [];
  const reader = createApeWireReader(client, {
    env, pushPath, ref: "apewirenewsCN", now: () => clock, busyTimeoutMs: 100, syncTimeoutMs: 200,
    log: (event, data) => logs.push({ event, ...data }),
    openStore: overrides.openStore ?? (() => ({ ...store, close() {} })),
    getPts: async () => { calls.push("getPts"); return 100; },
    getDifference: async (_entity, pts) => { calls.push(`difference:${pts}`); const newMessages = state.difference; state.difference = []; return { pts: pts + newMessages.length, final: true, timeout: 1, newMessages }; },
    timers: { setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} },
  });
  return { reader, calls, state, logs };
}

try {
  // A fresh snapshot post pushes once even if replayed in the first difference.
  {
    const { reader, calls, state } = scenario({ state: { history: [message(10, "*旧帖 $BTC", nowMs - 3_600_000), message(11, "*刚发的 $ETH", nowMs - 30_000), { className: "MessageService", id: 12, date: sec(nowMs) }] } });
    assert.equal(reader.matches(message(1, "x")), false, "nothing matches before the channel is resolved");
    await reader.sync();
    assert.deepEqual(calls, ["getEntity", "getMessages"], "snapshot needs no checkpoint");
    assert.deepEqual(store.feed({ source: "apewire" }).items.map(item => item.id), [`ape:${CHANNEL}:11`, `ape:${CHANNEL}:10`]);
    assert.deepEqual(outbox(), [`ape:${CHANNEL}:11`]);
    // A duplicate stays silent while a new difference post pushes.
    state.difference = [message(11, "*刚发的 $ETH", nowMs - 30_000), message(13, "*检查点之后的新帖 $SOL", clock)];
    await reader.poll();
    assert.ok(calls.includes("difference:100"));
    assert.deepEqual(outbox(), [`ape:${CHANNEL}:11`, `ape:${CHANNEL}:13`]);
    // Realtime: matched by channel ID, pushed at once and only once (difference replay is idempotent).
    clock += 5_000;
    const live = message(14, "*实时快讯 $SOL", clock);
    assert.equal(reader.matches({ ...live, peerId: { channelId: "999" } }), false, "other channels stay with the signal pipeline");
    reader.onMessage(live);
    reader.ingest(live, "difference");
    assert.deepEqual(outbox(), [`ape:${CHANNEL}:11`, `ape:${CHANNEL}:13`, `ape:${CHANNEL}:14`]);
    // The periodic snapshot can rescue a missed live post.
    clock += 60_000;
    state.history = [message(15, "*补漏才看到的帖", clock)];
    await reader.sync();
    assert.ok(store.get(`ape:${CHANNEL}:15`));
    assert.equal(outbox().at(-1), `ape:${CHANNEL}:15`);
    assert.deepEqual([status().joined, status().read.ok, status().read.error, status().lastMessageId], [true, true, null, 15]);
    assert.deepEqual(reader.identity(), { channelId: CHANNEL, username: "apewirenewscn" });
    reader.close();
  }

  // Not following the channel: visible warning, still read by polling. Unreadable channel: read error.
  {
    const { reader, state } = scenario({ state: { entity: { ...baseEntity, left: true } } });
    await reader.sync();
    assert.deepEqual([status().read.ok, status().joined], [true, false]);
    state.failEntity = Object.assign(new Error("CHANNEL_PRIVATE"), { errorMessage: "CHANNEL_PRIVATE" });
    await reader.sync();
    assert.match(status().read.error, /读取 @apewirenewsCN 失败：CHANNEL_PRIVATE/);
    reader.close();
  }

  // [blocker 2] A hanging Telegram call times out instead of holding anything up.
  {
    const { reader } = scenario({ state: { hangEntity: true } });
    const started = Date.now();
    await reader.sync();
    assert.ok(Date.now() - started < 2000);
    assert.match(status().read.error, /timed out/);
    reader.close();
  }

  // [blocker 2] News store unavailable: the reader never throws, keeps the post and retries once the store is back.
  {
    let available = false;
    const { reader, logs } = scenario({ state: { history: [] }, openStore: () => { if (!available) throw new Error("unable to open database file"); return { ...store, close() {} }; } });
    await reader.sync();
    clock += 1000;
    assert.doesNotThrow(() => reader.onMessage(message(20, "*库不可用时的快讯", clock)));
    assert.ok(logs.some(row => row.event === "apewire_store_unavailable"));
    assert.equal(reader.pendingCount(), 1);
    available = true;
    clock += 5000;
    reader.tick();
    assert.equal(reader.pendingCount(), 0);
    assert.ok(store.get(`ape:${CHANNEL}:20`), "news storage recovers");
    assert.ok(!outbox().includes(`ape:${CHANNEL}:20`), "an unreadable switch stays silent even if it was always enabled");
    assert.match(status().push.error, /推送开关/);
    reader.close();
  }

  // Health parts: a failed write stays visible after a later successful read; cleared only when the retry succeeds.
  {
    let fail = true;
    const flaky = { ...store, close() {}, upsert: (item) => { if (fail) throw new Error("database is locked"); return store.upsert(item); } };
    const { reader } = scenario({ state: { history: [] }, openStore: () => flaky });
    await reader.sync();
    clock += 1000;
    reader.onMessage(message(30, "*写入失败的快讯", clock));
    assert.match(status().ingest.error, /database is locked/);
    await reader.sync();
    assert.match(status().ingest.error, /database is locked/, "sync success does not overwrite the ingest error");
    fail = false;
    clock += 5000;
    reader.tick();
    assert.equal(status().ingest.error, null);
    assert.ok(outbox().includes(`ape:${CHANNEL}:30`), "a readable enabled switch still allows a delayed news write to push");
    reader.close();
  }

  // [blocker 3] Aliases are matched by resolved channel ID or canonical username, never by the configured string.
  {
    const identity = { channelId: CHANNEL, username: "apewirenewscn" };
    assert.equal(isApewireEntity({ id: { toString: () => CHANNEL }, username: "renamed" }, identity), true, "same channel ID");
    assert.equal(isApewireEntity({ id: 1, username: "ApeWireNewsCN" }, identity), true, "username ignores case");
    assert.equal(isApewireEntity({ id: 1, username: "durov" }, identity), false);
    assert.equal(isApewireEntity({ id: { toString: () => CHANNEL } }, { channelId: null, username: "apewirenewscn" }), false);
    const lookups = [];
    const resolve = createApewireIdentityResolver(() => null, () => "apewirenewsCN");
    const client = { getEntity: async (ref) => { lookups.push(ref); return baseEntity; } };
    assert.deepEqual(await resolve(client), identity, "resolved even when the ApeWire reader is off");
    await resolve(client);
    assert.equal(lookups.length, 1, "cached");
    const offline = createApewireIdentityResolver(() => null, () => "apewirenewsCN");
    assert.deepEqual(await offline({ getEntity: async () => { throw new Error("FLOOD_WAIT"); } }), { channelId: null, username: "apewirenewscn" });
    // [blocker 2] A hanging lookup gives up quickly instead of holding up the signal channels.
    const slow = createApewireIdentityResolver(() => null, () => "apewirenewsCN", { timeoutMs: 50 });
    const startedAt = Date.now();
    assert.deepEqual(await slow({ getEntity: () => new Promise(() => {}) }), { channelId: null, username: "apewirenewscn" });
    assert.ok(Date.now() - startedAt < 1000);
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("apewire reader passed");
