import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { openWebPushStore } from './web-push-store.ts';
import * as worker from './web-push-worker.ts';

const at = Date.parse('2026-11-30T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
const empty = { readAfter: () => [], getBaseline: () => ({ lastSequence: 0 }), revalidate: () => true };
const event = (id, extra = {}) => ({ id, episodeId: id, source: 'holding', stage: 'holding_alert', priority: 0,
  title: 'Holding alert', body: 'Review your holding monitor', target: '/holding', occurredAt: iso(at + 1),
  sourcePublishedAt: iso(at + 1), expiresAt: iso(at + 60000), ruleVersion: 'holding-v1', evidence: [], ...extra });
const ec = createECDH('prime256v1'); ec.generateKeys();
const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
const store = openWebPushStore(':memory:');
const market = { getMarketPushBaseline: () => ({ lastSequence: 3, episodes: [] }) };
const rows = [event('baseline'), event('old-published', { stage: 'holding_health', sourcePublishedAt: iso(at) }),
  event('missing-published', { sourcePublishedAt: null }), event('invalid-published', { sourcePublishedAt: 'bad' }),
  event('alert'), event('health', { stage: 'holding_health' }), event('invalidated')]
  .map((event, i) => ({ sequence: i + 1, event }));
const sourceStore = { ...empty, readAfter(sequence, limit) { return rows.filter(row => row.sequence > sequence).slice(0, limit); },
  getBaseline: () => ({ lastSequence: 1 }), revalidate: candidate => candidate.id !== 'invalidated' };
try {
  const legacy = worker.capturePushBaseline(market, empty, at);
  assert.equal(Object.hasOwn(legacy.sources, 'holding'), false);
  const baseline = worker.capturePushBaseline(market, empty, at, undefined, undefined, sourceStore);
  assert.equal(baseline.sources.holding, 1, 'holding enrollment captures its durable cursor');
  const holdingSource = worker.createHoldingPushSource(sourceStore);
  assert.deepEqual(holdingSource.readAfter(4, 1), [rows[4]]);
  assert.deepEqual(holdingSource.getBaseline(), { lastSequence: 1 });
  const device = { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') };
  store.enrollDevice({ device, subscription: { endpoint: 'https://fcm.googleapis.com/holding', keys }, baseline, nowMs: at });
  const sent = [];
  const sender = { send: async (_, payload, options) => { sent.push({ payload, options }); return { kind: 'accepted' }; } };
  const input = { pushStore: store, marketSource: empty, newsSource: empty, sender, nowMs: at + 1000, now: () => at + 1000, owner: 'test' };
  assert.deepEqual(await worker.runWebPushCycle(input), { marketSent: 0, newsSent: 0, hynixSent: 0, signalsSent: 0, expired: 0, failed: 0 });
  for (let i = 0; i < 2; i++) assert.equal((await worker.runWebPushCycle({ ...input, holdingSource })).holdingSent, 1);
  assert.deepEqual(sent.map(row => row.payload.id), ['alert', 'health'], 'only post-enrollment events reach the device');
  assert.ok(sent.every(row => row.payload.target === '/holding' && row.options.urgency === 'high'));
  assert.equal(store.readSourceCursor('holding'), 7);
  assert.equal((await worker.runWebPushCycle({ ...input, holdingSource })).expired, 1, 'invalidated holdings expire at send time');
  assert.equal(sent.length, 2);
  assert.equal((await worker.runWebPushCycle({ ...input, holdingSource })).holdingSent, 0, 'no duplicate sends');
  rows.push({ sequence: 8, event: event('revoked') });
  store.ingestSourceEventsAndAdvanceCursor('holding', [rows.at(-1)], 7, at + 1000);
  assert.equal((await worker.runWebPushCycle(input)).newsSent, 0, 'absent holding adapter never falls back to the news sender');
  assert.equal(sent.length, 2);
  store.revokeDevice(device.deviceId, device.deviceKey, at + 1000);
  assert.equal((await worker.runWebPushCycle({ ...input, holdingSource })).holdingSent, 0, 'revocation stops queued holding deliveries');
} finally { store.close(); }
console.log('holding push baseline, enrollment, bounded delivery and revalidation passed');
const backlogStore = openWebPushStore(':memory:');
try {
  const backlog = Array.from({ length: 2001 }, (_, i) => ({ sequence: i + 1, event: event(`backlog-${i}`) }));
  const holdingSource = worker.createHoldingPushSource({ ...empty, readAfter: (sequence, limit) => backlog.filter(row => row.sequence > sequence).slice(0, limit) });
  const input = { pushStore: backlogStore, marketSource: empty, newsSource: empty, holdingSource,
    sender: { send: async () => { throw new Error('no enrolled devices'); } }, nowMs: at + 1000, now: () => at + 1000, owner: 'backlog' };
  for (const expected of [1000, 2000, 2001]) {
    await worker.runWebPushCycle(input);
    assert.equal(backlogStore.readSourceCursor('holding'), expected, 'holding backlog ingestion is bounded to one page per cycle');
  }
} finally { backlogStore.close(); }
