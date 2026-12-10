import assert from "node:assert/strict";
import test from "node:test";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { openWebPushStore } from "./web-push-store.ts";
import { openOpsPushOutbox, runOpsPushFallback } from "./ops-watchdog-push.ts";
import { runWebPushCycle } from "./web-push-worker.ts";

for (const fallback of [false, true]) {
  test(fallback ? "ops fallback sends via shared leases without refreshing worker health" : "regular worker ingests and sends ops outbox events", async () => {
    const store = openWebPushStore(":memory:");
    const ops = openOpsPushOutbox(":memory:");
    const now = Date.now();
    const key = createECDH("prime256v1");
    key.generateKeys();
    try {
      store.enrollDevice({ subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/ops-test", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
      }, device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString("base64url") }, baseline: { sources: { market: 0, news: 0 }, marketEpisodes: [], enabledAt: new Date(now - 1).toISOString() }, nowMs: now - 1 });
      const event = { id: "ops:test", episodeId: "ops:test", source: "ops", stage: "ops_health",
        priority: 0, title: "Signal Hub 异常", body: "磁盘", target: "/settings",
        occurredAt: new Date(now).toISOString(), sourcePublishedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60000).toISOString(), ruleVersion: "ops-v1", evidence: [] };
      ops.appendEvent(event);
      const sent = [];
      const sender = { send: async (_subscription, message) => { sent.push(message); return { kind: "accepted" }; } };
      const options = { pushStore: store, opsSource: ops, sender, nowMs: now, now: () => now, owner: "ops-test" };
      const empty = { readAfter: () => [], revalidate: () => false };
      if (fallback) {
        await runOpsPushFallback(options);
        assert.equal(store.readWorkerHealth(), null);
      } else {
        await runWebPushCycle({ ...options, marketSource: empty, newsSource: empty });
        assert.equal(store.readWorkerHealth().status, "live");
      }
      await runOpsPushFallback(options);
      assert.deepEqual(sent, [event]);
    } finally { ops.close(); store.close(); }
  });
}
