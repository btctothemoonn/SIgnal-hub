import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApeWireReader } from "./apewire-reader.mjs";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";
import { APEWIRE_PUSH_SETTING_KEY, ensureApeWirePushTables } from "../src/lib/apewire-news-push.ts";
import { createImportantPushOutbox } from "../src/lib/important-push-outbox.ts";
import { openWebPushStore } from "../src/lib/web-push-store.ts";
import { createNewsPushSource, runWebPushCycle } from "../src/lib/web-push-worker.ts";

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ape-retry-"));
  const newsPath = join(dir, "news.sqlite");
  const pushPath = join(dir, "brief.sqlite");
  const store = openEqnNewsStore(newsPath, { busyTimeoutMs: 0 });
  const news = new DatabaseSync(newsPath);
  const push = new DatabaseSync(pushPath);
  push.exec("PRAGMA journal_mode=WAL");
  ensureApeWirePushTables(push);
  const outbox = createImportantPushOutbox(push);
  const ids = () => outbox.readAfter(0, 100).map(row => row.event.id);
  const state = { now: Date.parse("2026-12-17T12:00:00Z"), snapshot: [], difference: [], writes: 0, failures: [] };
  const message = (id, age = 0) => ({ className: "Message", id, message: "快讯 " + id, date: (state.now - age) / 1000, peerId: { channelId: "99" } });
  const reader = createApeWireReader({
    getEntity: async () => ({ id: "99", username: "apewirenewsCN" }),
    getMessages: async () => state.snapshot,
  }, {
    now: () => state.now, env: { SIGNAL_HUB_RUNTIME_DIR: dir }, pushPath, busyTimeoutMs: 0,
    openStore: () => ({ ...store, upsert(item) { state.writes++; return store.upsert(item); } }),
    log: (event, data) => { if (event === "apewire_ingest_failed") state.failures.push(data); },
    getPts: async () => 100,
    getDifference: async () => ({ pts: 102, newMessages: state.difference }),
    ...options,
  });
  t.after(() => { reader.close(); news.close(); push.close(); rmSync(dir, { recursive: true, force: true }); });
  return { state, store, news, push, reader, message, ids, newsPath, pushPath };
}

await test("snapshot, difference and realtime overlap at the five-minute publication cutoff", async t => {
  const { state, store, reader, message, ids } = fixture(t);
  const old = message(20, 301000), first = message(21, 299000), second = message(22);
  state.snapshot = [old, first];
  state.difference = [old, first, second];
  await reader.sync();
  await reader.poll();
  reader.onMessage(first);
  reader.onMessage(second);
  state.snapshot.push(second);
  await reader.sync();
  assert.equal(store.feed({ source: "apewire" }).items.length, 3);
  assert.deepEqual(ids(), ["ape:99:21", "ape:99:22"]);
});

await test("snapshot delivery is independent of a failed update checkpoint", async t => {
  const { state, reader, message, ids } = fixture(t, { getPts: async () => { throw new Error("offline"); } });
  state.snapshot = [message(23)];
  await reader.sync();
  await reader.poll();
  assert.deepEqual(ids(), ["ape:99:23"]);
});

for (const stage of ["news", "push"]) {
  await test(stage + " BUSY stops a batch, backs off and preserves the first disabled decision", async t => {
    const { state, store, news, push, reader, message, ids } = fixture(t);
    store.setState(APEWIRE_PUSH_SETTING_KEY, false);
    const lock = stage === "news" ? news : push;
    lock.exec("BEGIN IMMEDIATE");
    state.snapshot = Array.from({ length: 20 }, (_, i) => message(i + 1));
    await reader.sync();
    const attempts = state.writes;
    assert.equal(state.failures.length, 1, "one failed attempt in the blocked stage for all twenty posts");
    assert.equal(attempts, stage === "news" ? 1 : 20, "a locked outbox does not delay news storage");
    reader.tick();
    assert.equal(state.failures.length, 1, "no immediate retry");
    lock.exec("ROLLBACK");
    store.setState(APEWIRE_PUSH_SETTING_KEY, true);
    reader.onMessage(state.snapshot[0]);
    state.now += 5000;
    reader.tick();
    assert.equal(reader.pendingCount(), 0);
    assert.equal(store.getState("apewireStatus").read.ok, true);
    assert.equal(store.feed({ source: "apewire" }).items.length, 20);
    assert.equal(state.writes, stage === "news" ? 21 : 20, "retry only the unfinished stage");
    assert.deepEqual(ids(), []);
    assert.equal(push.prepare("SELECT count(*) AS n FROM apewire_push_ledger WHERE decision='disabled'").get().n, 20);
    reader.onMessage(message(21));
    assert.deepEqual(ids(), ["ape:99:21"]);
  });
}

await test("locked ledger cannot turn a disabled live post into a push on retry", async t => {
  const { state, store, push, reader, message, ids } = fixture(t);
  await reader.sync();
  store.setState(APEWIRE_PUSH_SETTING_KEY, false);
  push.exec("BEGIN IMMEDIATE");
  reader.onMessage(message(30));
  push.exec("ROLLBACK");
  store.setState(APEWIRE_PUSH_SETTING_KEY, true);
  state.now += 5000;
  reader.tick();
  assert.deepEqual(ids(), []);
  assert.equal(state.writes, 1);
  store.setBlockedSources(["apewire"]);
  reader.onMessage(message(31));
  store.setBlockedSources([]);
  state.difference = [message(31)];
  await reader.poll();
  assert.deepEqual(ids(), []);
  assert.ok(store.get("ape:99:31"));
});

await test("cold open under a news writer still reads the disabled switch", async t => {
  const { state, store, news, reader, message, ids } = fixture(t);
  store.setState(APEWIRE_PUSH_SETTING_KEY, false);
  news.exec("BEGIN IMMEDIATE");
  const other = openEqnNewsStore(news.location(), { busyTimeoutMs: 0 });
  try { assert.equal(other.getState(APEWIRE_PUSH_SETTING_KEY), false); }
  finally { other.close(); }
  state.snapshot = [message(40)];
  await reader.sync();
  news.exec("ROLLBACK");
  store.setState(APEWIRE_PUSH_SETTING_KEY, true);
  state.now += 5000;
  reader.tick();
  assert.deepEqual(ids(), []);
});

await test("a retry keeps first observation time and cannot extend the deadline", async t => {
  const { state, reader, push, message, ids } = fixture(t);
  await reader.sync();
  const first = state.now;
  push.exec("BEGIN IMMEDIATE");
  reader.onMessage(message(41, 299000));
  reader.onMessage(message(42));
  push.exec("ROLLBACK");
  state.now += 5000;
  reader.tick();
  assert.deepEqual(ids(), ["ape:99:42"]);
  const rows = push.prepare("SELECT decided_at,decision FROM apewire_push_ledger ORDER BY item_id").all();
  assert.deepEqual(rows.map(row => [row.decided_at, row.decision]), [[first, "expired"], [first, "sent"]]);
});

await test("a successful digest retry clears its own health error", async t => {
  const { state, reader, push, store, message, ids } = fixture(t);
  state.snapshot = [51,52,53,54,55].map(id => message(id));
  await reader.sync();
  state.now += 60000;
  push.exec("BEGIN IMMEDIATE");
  reader.tick();
  assert.match(store.getState("apewireStatus").push.error, /locked/);
  push.exec("ROLLBACK");
  state.now += 5000;
  reader.tick();
  assert.equal(ids().at(-1), "ape-digest:ape:99:54");
  assert.equal(store.getState("apewireStatus").push.error, null);
});

await test("a post at the exact cutoff cannot invalidate a newer digest member", async t => {
  const { state, reader, message, ids } = fixture(t);
  state.snapshot = [61,62,63].map(id => message(id));
  await reader.sync();
  reader.onMessage(message(64, 240000));
  state.now += 60000;
  reader.onMessage(message(65));
  reader.tick();
  // The 64th post has no TTL left. Including it would give the digest expiresAt === occurredAt
  // and cause invalid_event_time in the shared web push store.
  assert.deepEqual(ids(), ["ape:99:61", "ape:99:62", "ape:99:63", "ape:99:65"]);
});

await test("exclusive cold-start lock silences both paths even when the switch is turned on before retry", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ape-cold-"));
  const path = join(dir, "news.sqlite");
  const push = new DatabaseSync(join(dir, "brief.sqlite"));
  const outbox = createImportantPushOutbox(push);
  const initial = openEqnNewsStore(path);
  initial.setState(APEWIRE_PUSH_SETTING_KEY, false);
  initial.close();
  const lock = new DatabaseSync(path);
  lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE");
  let now = Date.parse("2026-12-17T12:00:00Z");
  const post = id => ({ className: "Message", id, message: "快讯 " + id, date: now / 1000, peerId: { channelId: "99" } });
  const reader = createApeWireReader({
    getEntity: async () => ({ id: "99", username: "apewirenewsCN" }), getMessages: async () => [post(1)],
  }, {
    now: () => now, env: { SIGNAL_HUB_RUNTIME_DIR: dir }, pushPath: join(dir, "brief.sqlite"),
    openStore: () => openEqnNewsStore(path, { busyTimeoutMs: 0 }),
  });
  t.after(() => { reader.close(); push.close(); rmSync(dir, { recursive: true, force: true }); });
  try {
    await reader.sync();
    reader.onMessage(post(2));
    assert.equal(reader.pendingCount(), 2);
  } finally { lock.exec("ROLLBACK"); lock.close(); }
  const store = openEqnNewsStore(path);
  try {
    assert.equal(store.getState(APEWIRE_PUSH_SETTING_KEY), false);
    store.setState(APEWIRE_PUSH_SETTING_KEY, true);
    now += 5000;
    reader.tick();
    assert.equal(store.feed({ source: "apewire" }).items.length, 2);
    assert.deepEqual(outbox.readAfter(0, 10), []);
    assert.equal(push.prepare("SELECT count(*) AS n FROM apewire_push_ledger WHERE decision='disabled'").get().n, 2);
    assert.match(store.getState("apewireStatus").push.error, /推送开关/);
    await reader.sync();
    reader.onMessage(post(2));
    reader.onMessage(post(3));
    assert.deepEqual(outbox.readAfter(0, 10).map(row => row.event.id), ["ape:99:3"]);
    assert.equal(store.getState("apewireStatus").push.error, null);
  } finally { store.close(); }
});

await test("a failed settings read in an open store records a push health error without suppressing news", async t => {
  let unavailable = true;
  const { store, reader, message, ids } = fixture(t, {
    openStore: () => ({ ...store, getState(key) {
      if (unavailable && key === APEWIRE_PUSH_SETTING_KEY) throw new Error("settings unavailable");
      return store.getState(key);
    } }),
  });
  await reader.sync();
  reader.onMessage(message(1));
  assert.ok(store.get("ape:99:1"));
  assert.match(store.getState("apewireStatus").push.error, /settings unavailable/);
  unavailable = false;
  reader.onMessage(message(1));
  reader.onMessage(message(2));
  assert.deepEqual(ids(), ["ape:99:2"]);
  assert.equal(store.getState("apewireStatus").push.error, null);
});

for (const remaining of [0, 700, 999, 1000]) {
  await test("a queued post with " + remaining + " ms left cannot suppress a newer post", async t => {
    const { state, reader, message, newsPath, pushPath, push } = fixture(t);
    const devices = openWebPushStore(":memory:");
    t.after(() => devices.close());
    const key = createECDH("prime256v1");
    key.generateKeys();
    const enabled = state.now - 300000;
    devices.enrollDevice({
      subscription: { endpoint: "https://fcm.googleapis.com/test", keys: {
        p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url"),
      } },
      device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString("base64url") },
      baseline: { sources: { market: 0, news: 0 }, marketEpisodes: [], enabledAt: new Date(enabled).toISOString() }, nowMs: enabled,
    });
    const newsSource = createNewsPushSource({ EQN_NEWS_DB: newsPath, DAILY_BRIEF_DB: pushPath });
    const sent = [];
    const cycle = () => runWebPushCycle({
      pushStore: devices, marketSource: { readAfter: () => [] }, newsSource, owner: "test", nowMs: state.now, now: () => state.now,
      sender: { send: async (_, event, { ttlSeconds }) => { sent.push([event.evidence, ttlSeconds]); return { kind: "accepted", statusCode: 201 }; } },
    });
    state.snapshot = [1, 2, 3, 4].map(id => message(id, 243000 - id * 1000));
    await reader.sync();
    for (let i = 0; i < 3; i++) await cycle();
    state.now += 55000;
    const fifth = message(5);
    reader.onMessage(fifth);
    state.now += 6000 - remaining;
    reader.tick();
    await cycle();
    reader.onMessage(fifth);
    await cycle();
    assert.equal(sent.length, 4);
    assert.deepEqual(sent[3], remaining === 1000 ? [["ape:99:4", "ape:99:5"], 1] : [["ape:99:5"], 294]);
    const result = push.prepare("SELECT decision FROM apewire_push_ledger WHERE item_id='ape:99:4'").get();
    assert.equal(result.decision, remaining === 1000 ? "merged" : "expired");
  });
}
