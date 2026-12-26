import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { openMarketSignalsStore } from './market-signals.ts';
import { buildScorecardSnapshot, scorecardStatusPushes } from './signal-ledger.ts';
import { openWebPushStore } from './web-push-store.ts';
import * as worker from './web-push-worker.ts';

// A scorecard red light reaches an enrolled device every time it turns red again, not only the first time.
const H = 3_600_000, D = 24 * H;
const at = Date.parse('2026-12-03T10:00:00Z');
const trade = grossPct => ({ exitAt: at, exitPrice: 1, reason: 'trail', grossPct, feePct: 0.1, fundingPct: 0, netPct: grossPct - 0.1, holdHours: 10 });
const rows = (n, gross) => Array.from({ length: n }, (_, i) => ({ id: `r${i}:${gross}`, kind: 'runner_exit', market: 'crypto', symbol: 'AUSDT',
  direction: 'short', variant: 'strong', signalAt: at - 10 * D, seenAt: at - 10 * D, entryAt: at - 10 * D, entryPrice: 1, seenPrice: null, late: false,
  detail: {}, status: 'settled', outcome: { horizons: {}, trade: trade(gross), lastBarAt: at } }));
const healthy = nowMs => buildScorecardSnapshot([...rows(7, 10), ...rows(13, -3)], nowMs, at - 30 * D);
const failing = nowMs => buildScorecardSnapshot([...rows(7, 3), ...rows(13, -3)], nowMs, at - 30 * D);

const signals = openMarketSignalsStore(':memory:');
const store = openWebPushStore(':memory:');
const empty = { readAfter: () => [], getBaseline: () => ({ lastSequence: 0 }), revalidate: () => true };
const market = { getMarketPushBaseline: () => ({ lastSequence: 0, episodes: [] }) };
try {
  const signalsSource = worker.createSignalsPushSource(signals);
  const ec = createECDH('prime256v1'); ec.generateKeys();
  const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const device = { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') };
  store.enrollDevice({ device, subscription: { endpoint: 'https://fcm.googleapis.com/scorecard', keys },
    baseline: worker.capturePushBaseline(market, empty, at, undefined, signalsSource), nowMs: at });
  const sent = [];
  const sender = { send: async (_, payload) => { sent.push(payload); return { kind: 'accepted' }; } };
  const cycle = nowMs => worker.runWebPushCycle({ pushStore: store, marketSource: empty, newsSource: empty, signalsSource, sender, nowMs, now: () => nowMs, owner: 'test' });

  // Healthy → failing, then recovered and failing again more than a week later.
  for (const turnsRed of [at + H, at + 9 * D]) {
    const previous = healthy(turnsRed - H), next = failing(turnsRed);
    signals.ledger.writeScorecard(next);
    const pushes = scorecardStatusPushes(previous, next, turnsRed, key => signals.ledger.lastStatusPushAt(key));
    assert.equal(pushes.length, 1);
    for (const { key, event } of pushes) signals.queueScorecardPush(key, event, turnsRed);
    assert.equal((await cycle(turnsRed + 1000)).signalsSent, 1, 'the device receives this red light');
  }
  assert.equal(sent.length, 2);
  assert.ok(sent.every(payload => payload.target === '/review'));
  assert.notEqual(sent[0].id, sent[1].id);
} finally {
  signals.close();
  store.close();
}

console.log('ok - scorecard red-light pushes reach the device each time a signal turns red');
