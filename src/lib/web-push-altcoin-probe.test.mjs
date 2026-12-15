// Upgrade an enrolled device with a real signals outbox, a private push database, and a fake sender.
import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildProbePush } from "./altcoin-probe-worker.ts";
import { openMarketSignalsStore } from "./market-signals.ts";
import { openWebPushStore } from "./web-push-store.ts";
import { createSignalsPushSource, runPushSources } from "./web-push-worker.ts";

const at = Date.UTC(2026, 11, 12, 1);
const card = { id: "DEMO-1", symbol: "DEMO", headline: "到账", verdict: "核对来源", path: [] };
const whale = buildProbePush({ ...card, tag: "大户充值" }, at);
const project = buildProbePush({ ...card, tag: "项目方充值" }, at + 60_000);
const caseOnly = "probe:" + card.id;
const old = { ...whale, episodeId: caseOnly, ruleVersion: "altcoin-probe-v2" };

function device(t) {
  const dir = mkdtempSync(join(tmpdir(), "probe-push-"));
  const path = join(dir, "push.sqlite");
  const pushStore = openWebPushStore(path);
  const signals = openMarketSignalsStore(":memory:");
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    signals.close();
    pushStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const key = createECDH("prime256v1");
  key.generateKeys();
  const deviceId = randomUUID();
  const subscription = {
    endpoint: "https://fcm.googleapis.com/local-test",
    keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  pushStore.enrollDevice({
    subscription, device: { deviceId, deviceKey: randomBytes(32).toString("base64url") },
    baseline: { sources: { market: 0, news: 0, signals: 0 }, marketEpisodes: [], enabledAt: new Date(at - 1000).toISOString() },
    nowMs: at - 1000,
  });
  const sent = [];
  const sender = { async send(_, event) { sent.push(event); return { kind: "accepted" }; } };
  const tick = (nowMs) => runPushSources({ pushStore, sender, nowMs, now: () => nowMs, owner: "test" },
    { signals: createSignalsPushSource(signals) });

  // State written BEFORE upgrade. The old device had reserved rank 1 for the whole case, even on failure.
  function legacy(state) {
    signals.queueWatchCoinPush(old);
    db.prepare("INSERT INTO push_cursors VALUES ('signals',1)").run();
    db.prepare("INSERT INTO push_episode_stages VALUES (?,1,?,1)").run(deviceId, caseOnly);
    db.prepare(`INSERT INTO push_deliveries
      (device_id,epoch,event_id,episode_id,kind,rank,event_json,state,created_at,expires_at,next_attempt_at,attempts)
      VALUES (?,1,?,?,'signals',1,?,?,?,?,?,?)`).run(deviceId, old.id, caseOnly, JSON.stringify(old), state,
        at, Date.parse(old.expiresAt), at + 5000, state === "pending" ? 0 : 1);
  }
  return { db, signals, sent, tick, legacy, pushStore };
}

for (const mode of ["separate batches", "same batch"]) {
  test("v2 is skipped before staging, v3 of the same case reaches the device once: " + mode, async t => {
    const { db, signals, tick, sent, pushStore } = device(t);
    signals.queueWatchCoinPush(old);
    if (mode === "separate batches") {
      await tick(at + 1000);
      assert.equal(pushStore.readSourceCursor("signals"), 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM push_episode_stages").get().n, 0);
    }
    // A v3 event already in the outbox may still carry the original case-only episode.
    signals.queueWatchCoinPush({ ...project, episodeId: caseOnly });
    await tick(at + 61_000);
    await tick(at + 62_000);
    assert.equal(pushStore.readSourceCursor("signals"), 2);
    assert.deepEqual(sent.map(e => e.id), [project.id]);
    assert.equal(sent[0].episodeId, project.id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM push_deliveries").get().n, 1);
  });
}

for (const state of ["pending", "retry", "expired", "sent"]) {
  test("a previously staged v2 " + state + " row cannot hide another tag or erase dedupe history", async t => {
    const { db, signals, tick, sent, legacy, pushStore } = device(t);
    legacy(state);
    signals.queueWatchCoinPush({ ...project, episodeId: caseOnly });
    for (const dt of [61_000, 62_000, 63_000]) await tick(at + dt);
    assert.deepEqual(sent.map(e => e.id), [project.id]);
    assert.equal(pushStore.readSourceCursor("signals"), 2);
    assert.equal(db.prepare("SELECT rank FROM push_episode_stages WHERE episode_id=?").get(caseOnly).rank, 1);
    assert.equal(db.prepare("SELECT state FROM push_deliveries WHERE event_id=?").get(old.id).state,
      state === "sent" ? "sent" : "expired");
    if (state === "sent") {
      // Replay from a rebuilt outbox with fresh sequence numbers but the same per-case, per-tag IDs.
      const rows = [whale, project].map((event, i) => ({ event, sequence: 3 + i }));
      assert.deepEqual(pushStore.ingestSourceEventsAndAdvanceCursor("signals", rows, 2, at + 64_000),
        { cursor: 4, enqueued: 0 });
      await tick(at + 65_000);
      assert.equal(sent.length, 1);
    }
  });
}

test("missing, obsolete, and expired probe versions advance the cursor without reserving any new stage", t => {
  const { db, pushStore } = device(t);
  const events = [
    { ...whale, ruleVersion: undefined }, { ...whale, ruleVersion: "altcoin-probe-v1" },
    old, { ...whale, expiresAt: new Date(at + 1000).toISOString() },
  ];
  const rows = events.map((event, i) => ({ event, sequence: i + 1 }));
  assert.deepEqual(pushStore.ingestSourceEventsAndAdvanceCursor("signals", rows, 0, at + 1000),
    { cursor: 4, enqueued: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM push_episode_stages").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM push_deliveries").get().n, 0);
});

test("two current tags have independent notification IDs; a changed amount under the same tag is deduped", async t => {
  const { signals, tick, sent } = device(t);
  assert.notEqual(whale.episodeId, project.episodeId);
  for (const e of [whale, project, { ...whale, body: "金额更新" }]) signals.queueWatchCoinPush(e);
  for (const dt of [61_000, 62_000, 63_000]) await tick(at + dt);
  assert.deepEqual(sent.map(e => e.id), [whale.id, project.id]);
  assert.equal(new Set(sent.map(e => e.episodeId)).size, 2);
});
