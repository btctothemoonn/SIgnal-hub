import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWebPushStore } from './web-push-store.ts';
import { runWebPushCycle } from './web-push-worker.ts';
import { createPushWaker, touchPushWake } from './web-push-wake.ts';

// [blocker 5] An ApeWire burst must reach every device in the cycle that picks it up, in parallel across
// devices, and must not push an EquationNews item behind it into a later 5 s cycle.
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
const event = (id, stage) => ({ id, source: 'news', episodeId: id, stage, priority: 1, title: id, body: 'valid', target: '/news', occurredAt: new Date(nowMs).toISOString(),
  expiresAt: new Date(nowMs + 120000).toISOString(), sourcePublishedAt: new Date(nowMs).toISOString(), ruleVersion: 'v1', evidence: [] });
const news = [
  ...['ape:1:1', 'ape:1:2', 'ape:1:3'].map((id, i) => ({ sequence: i + 1, event: event(id, 'apewire_news') })),
  { sequence: 4, event: event('eqn-1', 'exceptional_news') },
];
const source = (events, baseline = 0) => ({ readAfter: seq => events.filter(row => row.sequence > seq), getBaseline: () => ({ lastSequence: baseline }), revalidate: () => true });
const sent = [];
let inFlight = 0, peak = 0;
const sender = { send: async (subscription, payload) => {
  inFlight++; peak = Math.max(peak, inFlight);
  await new Promise(resolve => setTimeout(resolve, 20));
  inFlight--; sent.push({ endpoint: subscription.endpoint, id: payload.id });
  return { kind: 'accepted', statusCode: 201, retryAfterMs: null, errorCode: null };
} };
try {
  await runWebPushCycle({ pushStore: store, marketSource: source([]), newsSource: source([]), sender, nowMs, now: () => nowMs, owner: 'w' });
  const started = Date.now();
  const result = await runWebPushCycle({ pushStore: store, marketSource: source([]), newsSource: source(news), sender, nowMs: nowMs + 1000, now: () => nowMs + 1000, owner: 'w' });
  assert.equal(result.newsSent, 8, 'four news events reach both devices in one cycle');
  assert.ok(peak >= 2, `devices are served in parallel (peak ${peak})`);
  assert.ok(Date.now() - started < 8 * 20, 'not one device after the other');
  for (const endpoint of ['https://fcm.googleapis.com/phone', 'https://fcm.googleapis.com/laptop']) {
    assert.deepEqual(sent.filter(row => row.endpoint === endpoint).map(row => row.id), ['ape:1:1', 'ape:1:2', 'ape:1:3', 'eqn-1'], 'each device keeps event order and gets the EQN item too');
  }
} finally { store.close(); }

// The wake file ends the worker's pause at once instead of after the 5 s fallback.
const dir = mkdtempSync(join(tmpdir(), 'push-wake-'));
const env = { WEB_PUSH_WAKE_DIR: dir };
const controller = new AbortController();
const waker = createPushWaker(controller.signal, env);
try {
  const started = Date.now();
  setTimeout(() => assert.equal(touchPushWake('news', env), true), 50);
  await waker.wait(5000);
  assert.ok(Date.now() - started < 2000, `woken early (${Date.now() - started} ms)`);
  // A wake during a cycle makes the next pause return immediately.
  touchPushWake('news', env);
  await new Promise(resolve => setTimeout(resolve, 100));
  const again = Date.now();
  await waker.wait(5000);
  assert.ok(Date.now() - again < 50, 'wake that arrived while busy is not lost');
  // Shutdown also ends the pause.
  const stopping = Date.now();
  setTimeout(() => controller.abort(), 20);
  await waker.wait(5000);
  assert.ok(Date.now() - stopping < 1000);
} finally { waker.close(); rmSync(dir, { recursive: true, force: true }); }
console.log('news push latency: parallel devices, same-cycle drain and wake passed');
