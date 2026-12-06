import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { getWatchCoin } from './watch-coin-config.ts';
import { buildWatchPushes } from './watch-coin-push.ts';
import { openMarketSignalsStore } from './market-signals.ts';
import { openWebPushStore } from './web-push-store.ts';
import * as worker from './web-push-worker.ts';

// A 重点币 push queued in the signals outbox reaches an enrolled device once, and not after it expires.
const at = Date.parse('2026-12-06T10:00:00Z');
const coin = getWatchCoin({});
const signals = openMarketSignalsStore(':memory:');
const store = openWebPushStore(':memory:');
const empty = { readAfter: () => [], getBaseline: () => ({ lastSequence: 0 }), revalidate: () => true };
const market = { getMarketPushBaseline: () => ({ lastSequence: 0, episodes: [] }) };
try {
  const signalsSource = worker.createSignalsPushSource(signals);
  const ec = createECDH('prime256v1'); ec.generateKeys();
  const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const device = { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') };
  store.enrollDevice({ device, subscription: { endpoint: 'https://fcm.googleapis.com/watch', keys },
    baseline: worker.capturePushBaseline(market, empty, at - 3_600_000, undefined, signalsSource), nowMs: at - 3_600_000 });
  const sent = [];
  const sender = { send: async (_, payload) => { sent.push(payload); return { kind: 'accepted' }; } };
  const cycle = nowMs => worker.runWebPushCycle({ pushStore: store, marketSource: empty, newsSource: empty, signalsSource, sender, nowMs, now: () => nowMs, owner: 'test' });

  const event = { atMs: at - 5 * 60_000, kind: 'project_deposit', key: '0xabc:1', detail: { fromLabel: '项目方', toLabel: 'Gate', amount: 1_000_000, usd: 3_000_000 } };
  for (const push of buildWatchPushes(coin, [event], at)) signals.queueWatchCoinPush(push);
  for (const push of buildWatchPushes(coin, [event], at)) signals.queueWatchCoinPush(push); // retry: same id
  assert.equal((await cycle(at + 1000)).signalsSent, 1);
  assert.equal((await cycle(at + 2000)).signalsSent, 0, 'delivered once');
  assert.equal(sent[0].target, '/watch');
  assert.match(sent[0].title, /BTW：项目方往交易所转币/);

  // Expired before delivery: dropped.
  const late = { ...event, key: '0xdef:2', atMs: at };
  for (const push of buildWatchPushes(coin, [late], at)) signals.queueWatchCoinPush(push);
  assert.equal((await cycle(at + 7 * 3_600_000)).signalsSent, 0);
  assert.equal(sent.length, 1);
} finally {
  signals.close();
  store.close();
}

console.log('ok - watch-coin pushes reach the device once and expire');
