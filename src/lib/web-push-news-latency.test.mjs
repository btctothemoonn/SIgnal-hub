import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWebPushStore } from './web-push-store.ts';
import { openEqnNewsStore } from './eqn-news-store.ts';
import { ingestApeWireMessage } from './apewire-news-push.ts';
import { normalizeEqnNews } from './eqn-news-core.ts';
import { reconcileEqnNewsPush } from './eqn-news-push.ts';
import { createNewsPushSource, runWebPushCycle } from './web-push-worker.ts';
import { createPushWaker, touchPushWake } from './web-push-wake.ts';

// Exercise the main branch's single news claim with a slow device and a mid-cycle ops alert.
const runtime = mkdtempSync(join(tmpdir(), 'push-rotation-'));
const paths = { SIGNAL_HUB_RUNTIME_DIR: runtime, EQN_NEWS_DB: join(runtime, 'news.sqlite'), DAILY_BRIEF_DB: join(runtime, 'brief.sqlite') };
const newsStore = openEqnNewsStore(paths.EQN_NEWS_DB);
const nowMs = Date.parse('2026-12-17T12:00:00Z');
const store = openWebPushStore(':memory:');
const enroll = (endpoint) => {
  const ec = createECDH('prime256v1'); ec.generateKeys();
  const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  return store.enrollDevice({ subscription: { endpoint, keys }, device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') },
    baseline: { sources: { market: 0, news: 0 }, marketEpisodes: [], enabledAt: new Date(nowMs - 1000).toISOString() }, nowMs: nowMs - 1000 });
};
enroll('https://fcm.googleapis.com/phone');
enroll('https://fcm.googleapis.com/laptop');
const ops = [];
const sent = [];
let clock = nowMs;
let slow;
const sender = { send: async (subscription, payload) => {
  sent.push({ endpoint: subscription.endpoint, id: payload.id, time: clock });
  slow ??= subscription.endpoint;
  if (payload.source === 'news' && subscription.endpoint === slow) {
    if (!ops.length) {
      const at = new Date(clock + 1000).toISOString();
      ops.push({ sequence: 1, event: { id: 'urgent', episodeId: 'urgent', source: 'ops', stage: 'ops_health', priority: 0, title: 'Ops', body: 'Offline', target: '/settings', ruleVersion: 'v1', evidence: [],
        occurredAt: at, sourcePublishedAt: at, expiresAt: new Date(clock + 120000).toISOString() } });
    }
    clock += 10000;
    return { kind: 'retry', errorCode: 'timeout' };
  }
  return { kind: 'accepted', statusCode: 201 };
} };
try {
  for (const messageId of [1, 2, 3]) {
    ingestApeWireMessage(newsStore, { channelId: '1', username: 'apewirenewsCN', messageId, text: 'Listing $BTC', date: nowMs },
      { now: nowMs, env: paths });
  }
  newsStore.upsert(normalizeEqnNews({ no: 4, time: nowMs, title: 'Listing BTC', source: 'binance', coins: ['BTC'], body: 'Listing BTC' }, 'mcp', nowMs));
  reconcileEqnNewsPush(newsStore, nowMs, paths.DAILY_BRIEF_DB);
  const newsSource = createNewsPushSource(paths);
  assert.deepEqual(newsSource.readAfter(0, 10).map(row => row.event.id), ['ape:1:1', 'ape:1:2', 'ape:1:3', 'eqn:4']);
  const cycle = () => runWebPushCycle({ pushStore: store, marketSource: { readAfter: () => [] }, newsSource,
    opsSource: { readAfter: seq => ops.filter(row => row.sequence > seq), revalidate: () => true },
    sender, nowMs: clock, now: () => clock, random: () => 0.5, owner: 'w' });
  await cycle();
  assert.equal(clock - nowMs, 10000, 'one timeout ends the cycle, no extra news claims');
  assert.equal(sent.length, 1);
  assert.equal(Date.parse(store.readWorkerHealth().updatedAt), clock);
  const second = await cycle();
  assert.equal(second.opsSent, 2, 'new alert reaches both devices on the very next cycle');
  assert.equal(second.newsSent, 1);
  assert.equal(sent.find(row => row.id === 'urgent').time, nowMs + 10000);
  for (let i = 0; i < 20 && !sent.some(row => row.id === 'eqn:4' && row.endpoint !== slow); i++) await cycle();
  assert.deepEqual(sent.filter(row => row.endpoint !== slow && row.id !== 'urgent').map(row => row.id),
    ['ape:1:1', 'ape:1:2', 'ape:1:3', 'eqn:4']);
} finally { newsStore.close(); store.close(); rmSync(runtime, { recursive: true, force: true }); }

// The wake file ends the worker's pause at once instead of after the 5 s fallback.
const dir = mkdtempSync(join(tmpdir(), 'push-wake-'));
const env = { WEB_PUSH_WAKE_DIR: dir };
const controller = new AbortController();
const waker = createPushWaker(controller.signal, env);
try {
  const started = Date.now();
  setTimeout(() => assert.equal(touchPushWake('news', env), true), 50);
  assert.equal(await waker.wait(5000), true);
  assert.ok(Date.now() - started < 2000, `woken early (${Date.now() - started} ms)`);
  // A wake during a cycle makes the next pause return immediately.
  touchPushWake('news', env);
  await new Promise(resolve => setTimeout(resolve, 100));
  const again = Date.now();
  assert.equal(await waker.wait(5000), true);
  assert.ok(Date.now() - again < 50, 'wake that arrived while busy is not lost');
  assert.equal(await waker.wait(10), false, "a regular tick keeps the news cadence");
  // Shutdown also ends the pause.
  const stopping = Date.now();
  setTimeout(() => controller.abort(), 20);
  await waker.wait(5000);
  assert.ok(Date.now() - stopping < 1000);
} finally { waker.close(); rmSync(dir, { recursive: true, force: true }); }
console.log('news push latency: single news claim, ops rotation and wake passed');
