import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openHoldingMonitorStore, readHoldingMonitorHealth } from './holding-monitor-store.ts';
import { holdingRiskObservations, positionRisk } from './holding-risk.ts';
import { holdingRiskAlertsEnabled, liquidationTier } from './holding-risk-alerts.ts';
import { openWebPushStore } from './web-push-store.ts';
import { createHoldingPushSource, runWebPushCycle } from './web-push-worker.ts';

const T0 = Date.parse('2026-12-26T00:00:00Z');
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();

/** A store fed one scan per minute, the way holding-monitor-worker.mjs builds it. `p.peak: null` = missing. */
function rig(path = ':memory:', { riskAlerts = true } = {}) {
  let store = openHoldingMonitorStore(path), seen = 0, t = T0;
  const api = {
    get store() { return store; }, get now() { return t; }, set now(value) { t = value; }, riskAlerts,
    reopen() { store.close(); store = openHoldingMonitorStore(path); },
    pushed() { const rows = store.readAfter(seen, 1000); seen = rows.at(-1)?.sequence ?? seen; return rows.map(row => row.event); },
    /** One scan, then one minute passes. Returns the new outbox events. */
    scan(list, options = {}) {
      const observations = [];
      const positions = list.map(({ symbol = 'AUSDT', side = 'LONG', amount = 1, mark = 100, liq = side === 'LONG' ? 50 : 150, peak = 100, trusted = true, error = false }) => {
        const base = { symbol, side, amount: side === 'LONG' ? amount : -amount, markPrice: mark };
        if (error) return { ...base, risk: { failed: true, liquidationPrice: liq } };
        const input = { ...base, liquidationPrice: liq ?? 0, notional: mark, favorablePrice: peak, peakTrusted: trusted };
        const risk = positionRisk(input, 25, 1000);
        observations.push(...holdingRiskObservations({ positions: [{ ...input, risk }], runner: [], equities: [], observedAt: iso(t) }));
        return { ...base, risk: { liquidationPrice: liq, trailPct: 25, trailPrice: risk.trailPrice, trailRoomPct: risk.trailRoomPct, favorablePrice: peak, peakTrusted: trusted } };
      });
      store.applyScan({ account: 'a', observedAt: iso(t), positions, observations, nowMs: t, riskAlerts: api.riskAlerts, accountMode: 'standard', ...options });
      t += MIN;
      return api.pushed();
    },
    fail() { store.fail('持仓读取失败', t, api.riskAlerts); t += MIN; return api.pushed(); },
    close() { store.close(); },
  };
  return api;
}
const titles = events => events.map(event => event.title.split(' · ').at(-1));
const using = (run, ...args) => { const r = rig(...args); try { return run(r); } finally { r.close(); } };

assert.deepEqual([undefined, '', 'true', '1', 'false', '0', 'OFF', ' no '].map(value => holdingRiskAlertsEnabled({ HOLDING_RISK_ALERTS_ENABLED: value })), [true, true, true, true, false, false, false, false]);
assert.deepEqual([5.01, 5, 2.01, 2, 0.001, 0, -1].map(liquidationTier), [0, 1, 1, 2, 2, 3, 3]);

// ---- 1. liquidation distance, long and short
for (const side of ['LONG', 'SHORT']) using(r => {
  // `room` % of the mark between mark and liquidation price; the peak is missing, so no trail line is involved.
  const at = (room, extra = {}) => r.scan([{ side, mark: 100, liq: side === 'LONG' ? 100 - room : 100 + room, peak: 100, ...extra }]);
  at(20);
  assert.deepEqual(titles(at(5)), ['接近参考强平价']);
  assert.deepEqual(at(5.5), [], 'between 5 and 6: still the same approach');
  assert.deepEqual(at(4), []);
  const close = at(2);
  assert.deepEqual(titles(close), ['逼近参考强平价'], 'an upgrade ignores every cooldown');
  assert.match(close[0].body, /距参考强平价 2\.00%。标记价 100\.00，参考强平价 (98\.00|102\.00)/);
  const touched = at(0);
  assert.deepEqual(titles(touched), ['已触及参考强平价']);
  assert.match(touched[0].body, /已触及参考强平价，成交待核实/);
  assert.equal(touched[0].urgency, 0);
  assert.deepEqual([at(-3), at(1), at(4), at(6)].flat(), [], 'exactly 6% does not start over');
  at(6.1);
  r.now += 31 * MIN;
  assert.deepEqual(titles(at(1)), ['逼近参考强平价'], 'over 6% the tiers start over; a jump over 5% sends only the most urgent tier');
  assert.deepEqual(at(4), []);
}, ':memory:');
using(r => {
  assert.deepEqual(titles(r.scan([{ mark: 92, liq: 92.5, peak: null }])), ['已触及参考强平价'], 'first sighting already past the price, without any peak');
});
using(r => {
  // The reference price moves with margin and other positions while the mark stays put.
  r.scan([{ mark: 100, liq: 80 }]);
  assert.equal(r.scan([{ mark: 100, liq: 95.2 }]).length, 1);
  for (let i = 0; i < 20; i++) assert.deepEqual(r.scan([{ mark: 100, liq: i % 2 ? 95.3 : 93.5 }]), [], 'a reference price that swings does not repeat the tier');
  assert.deepEqual(titles(r.scan([{ mark: 100, liq: 98.5 }])), ['逼近参考强平价'], 'but a worse tier is still reported');
  r.scan([{ mark: 100, liq: 80 }]);
  assert.deepEqual(titles(r.scan([{ mark: 83.5, liq: 80 }])), ['接近参考强平价'], 'after margin was added the new price counts when the market really gets there');
});

// ---- storms: oscillation around 5%, 2% and 6% for a day
const oscillate = (a, b, minutes = 1440) => using(r => {
  r.scan([{ mark: 100, liq: 50 }]);
  let count = 0;
  for (let i = 0; i < minutes; i++) count += r.scan([{ mark: i % 2 ? 90 / (1 - a / 100) : 90 / (1 - b / 100), liq: 90, peak: 100 }]).filter(event => event.holding?.kind === 'liquidation').length;
  return count;
});
assert.equal(oscillate(4.9, 5.1), 1, 'around 5%');
assert.equal(oscillate(1.9, 2.1), 2, 'around 2%: the 5% tier, then the 2% tier');
assert.equal(oscillate(5.9, 6.1), 0, 'around 6%');
assert.ok(oscillate(4.9, 6.1, 240) <= 3 * 8, 'swinging across the whole band: at most three per half hour');

// ---- 2. what cannot be computed is said, per position
using(r => {
  const ok = { symbol: 'BUSDT' };
  r.scan([{}, ok]);
  const failed = r.scan([{ error: true, liq: 50 }, { ...ok, mark: 74 }]);
  assert.deepEqual(titles(failed).sort(), ['离场线暂不可用', '跌破离场线'].sort(), 'same scan; the other position still alerts');
  assert.match(failed.find(event => event.holding.kind === 'issue').body, /最近一次有效计算在 08:00（北京时间）/);
  const page = r.store.snapshot(r.now);
  assert.equal(page.status, 'error', 'the page must not look normal');
  assert.match(page.error, /离场线暂不可用：AUSDT 多/);
  assert.deepEqual(page.positions.map(p => p.risk.issues), [['离场线暂不可用'], []]);
  for (let i = 0; i < 60; i++) assert.deepEqual(r.scan([{ error: true, liq: 50 }, { ...ok, mark: 74 }]), [], 'once per position and reason');
  assert.deepEqual(titles(r.scan([{ error: true, liq: 98, mark: 100 }, { ...ok, mark: 74 }])), ['逼近参考强平价'], 'the liquidation distance does not depend on the failed calculation');
  r.scan([{ liq: 50 }, ok]); r.scan([{ liq: 50 }, ok]);
  assert.equal(r.store.snapshot(r.now).status, 'live');
  assert.ok(r.store.snapshot(r.now).events.some(event => event.kind === 'risk_recovered' && !event.important), 'recovery stays on the site');
  assert.deepEqual(titles(r.scan([{ error: true }, ok])), ['离场线暂不可用'], 'a new failure after recovery is reported again');
});
using(r => {
  r.scan([{}]);
  assert.deepEqual(r.scan([{ peak: null }]), [], 'one scan without a peak is a blip');
  assert.deepEqual(r.scan([{}]), []);
  assert.deepEqual([r.scan([{ peak: null }]), r.scan([{ peak: null }])].map(titles), [[], ['离场线暂不可用']]);
  for (let i = 0; i < 40; i++) assert.deepEqual(r.scan([{ peak: i % 2 ? null : 100 }]), [], 'flapping does not reopen it');
});
using(r => {
  // The peak restarted from the current price: reported, and still used as a conservative line.
  r.scan([{ mark: 74, peak: 74, trusted: false }]);
  assert.deepEqual(titles(r.scan([{ mark: 74, peak: 74, trusted: false }])), ['离场线暂不可用']);
  const near = r.scan([{ mark: 57, peak: 74, trusted: false }]);
  assert.deepEqual(titles(near), ['接近离场线']);
  assert.match(near[0].body, /历史峰值不完整，实际离场线可能更近/);
});
using(r => {
  for (let i = 0; i < 10; i++) assert.deepEqual(r.scan([{ liq: i % 2 ? 0 : null }]), [], 'never had a liquidation price: page only');
  assert.deepEqual({ ...r.store.snapshot(r.now).positions[0].risk }, { liquidationPrice: null, liquidationRoomPct: null, liquidationProvided: false, issues: [] });
  assert.equal(r.store.snapshot(r.now).status, 'live');
  r.scan([{ liq: 60 }]);
  assert.deepEqual([r.scan([{ liq: 0 }]), r.scan([{ liq: 0 }]), r.scan([{ liq: 0 }])].map(titles), [[], ['强平价暂不可用'], []]);
  assert.deepEqual(r.store.snapshot(r.now).positions[0].risk.issues, ['强平价暂不可用']);
});

// ---- read outages: the second one inside two hours notifies, flapping does not
using(r => {
  r.scan([{}]);
  assert.deepEqual([r.fail(), r.fail(), r.fail(), r.fail()].map(events => events.length), [0, 0, 1, 0]);
  for (let i = 0; i < 3; i++) r.scan([{}]);
  assert.deepEqual([r.fail(), r.fail(), r.fail()].map(events => events.length), [0, 0, 1], 'a second, separate outage');
  r.scan([{}]);
  assert.deepEqual([r.fail(), r.fail(), r.fail()].flat(), [], 'one good read does not make it a new outage');
  let count = 0;
  for (let i = 0; i < 20; i++) { for (let j = 0; j < 3; j++) count += r.scan([{}]).length; for (let j = 0; j < 3; j++) count += r.fail().length; }
  assert.ok(count <= 4, `two hours of flapping sent ${count}`);
  for (let i = 0; i < 50; i++) { r.fail(); assert.equal(r.scan([{}]).length, 0, 'single failures never notify'); }
});
using(r => {
  const price = { sourceError: '部分持仓价格扫描暂不可用', sourceCritical: true };
  for (let i = 0; i < 4; i++) r.scan([{}], price);
  assert.deepEqual([r.fail(), r.fail(), r.fail()].map(events => events.length), [0, 0, 1], 'an open price-scan outage must not swallow a read outage');
});

// ---- 3. position changes
using(r => {
  r.scan([{ amount: 1 }]);
  assert.deepEqual(r.scan([{ amount: 0.96 }]), []); assert.deepEqual(r.scan([{ amount: 0.96 }]), []);
  assert.deepEqual(r.scan([{ amount: 0.4 }]), [], 'one read is not a confirmation');
  const reduced = r.scan([{ amount: 0.4 }]);
  assert.deepEqual(titles(reduced), ['仓位已减少 60%']);
  assert.match(reduced[0].body, /数量 1 → 0\.4.*原因待核实/);
  assert.doesNotMatch(reduced[0].body, /止损|强平|手动/);
  assert.deepEqual(r.scan([{ amount: 0.4 }]), []);
  assert.deepEqual(r.scan([]), []);
  const gone = r.scan([]);
  assert.deepEqual(titles(gone), ['仓位已消失'], 'gone does not wait for the reduction budget');
  assert.match(gone[0].body, /连续两次读取确认已没有这个仓位，原因待核实/);
  assert.deepEqual(r.scan([]), []);
});
using(r => {
  // Partial fills: 1 → 0 in steps over two hours.
  r.scan([{ amount: 1 }]);
  let sent = 0;
  for (let i = 0; i < 120; i++) sent += r.scan([{ amount: 1 - i / 130 }]).length;
  assert.ok(sent >= 2 && sent <= 6, `merged into ${sent}`);
});
using(r => {
  // Reversal, then scalping the same symbol for three hours.
  r.scan([{ amount: 2 }]); r.scan([{ side: 'SHORT', amount: 3 }]);
  const gone = r.scan([{ side: 'SHORT', amount: 3 }]);
  assert.equal(gone.length, 1);
  assert.match(gone[0].body, /目前有反向空仓 3/);
  let sent = 0;
  for (let i = 0; i < 45; i++) for (const open of [true, true, false, false]) sent += r.scan(open ? [{}] : []).length;
  assert.ok(sent >= 3 && sent <= 9, `45 round trips sent ${sent}`);
});
using(r => {
  r.scan([{ mark: 100, liq: 90 }]); r.scan([{ mark: 90, liq: 90 }]); r.scan([]);
  assert.match(r.scan([])[0].body, /消失前 08:01 曾触及参考强平价/, 'the crossing is not lost with the position');
});
using(r => {
  // One failed read, or the other account interface answering empty, confirms nothing.
  r.scan([{}]); r.scan([]); r.fail(); assert.deepEqual(r.scan([]), []); assert.equal(r.scan([]).length, 1);
  r.scan([{}]);
  assert.deepEqual(r.scan([], { accountMode: 'portfolioMargin' }), []);
  assert.deepEqual(r.scan([], { accountMode: 'standard' }), []);
  assert.deepEqual(r.scan([{}]), []);
});

// ---- 4. crossing again, cooldown, first sighting
using(r => {
  assert.deepEqual(titles(r.scan([{ mark: 74 }])), ['跌破离场线'], 'in danger when first seen');
  assert.deepEqual(r.scan([{ mark: 74 }]), []);
  assert.deepEqual([r.scan([{ mark: 75.5 }]), r.scan([{ mark: 74 }])].map(titles), [['接近离场线'], []], '0.7% back is not a recovery');
  r.scan([{ mark: 76 }]);
  assert.deepEqual(titles(r.scan([{ mark: 74 }])), ['再次跌破离场线'], '1% back and through again');
  let sent = 0;
  for (let i = 0; i < 60; i++) sent += r.scan([{ mark: i % 2 ? 74 : 76 }]).length;
  assert.ok(sent <= 8, `an hour of swings around the line sent ${sent}`);
});
using(r => {
  r.scan([{}]);
  assert.deepEqual(titles(r.scan([{ mark: 77 }])), ['接近离场线']);
  r.scan([{ mark: 110, peak: 110 }]);
  assert.deepEqual(r.scan([{ mark: 85, peak: 110 }]), [], 'the approach to the new line falls into the cooldown');
  let later = [];
  for (let i = 0; i < 35 && !later.length; i++) later = r.scan([{ mark: 85, peak: 110 }]);
  assert.deepEqual(titles(later), ['接近离场线'], 'and is sent when the cooldown ends');
  assert.equal(r.now - T0, 32 * MIN);
  for (let i = 0; i < 40; i++) assert.deepEqual(r.scan([{ mark: 85, peak: 110 }]), []);
});

// ---- switch off = the behaviour before
{
  const off = rig(':memory:', { riskAlerts: false });
  try {
    assert.deepEqual(off.scan([{ mark: 74, liq: 74 }]), [], 'first scan stays silent');
    const breach = off.scan([{ mark: 74, liq: 74 }]);
    assert.deepEqual(titles(breach), ['跌破离场线']);
    assert.equal(breach[0].urgency, undefined);
    off.scan([{ mark: 90, liq: 74 }]);
    assert.deepEqual([off.scan([{ mark: 74, liq: 74 }]), off.scan([]), off.scan([])].flat(), []);
  } finally { off.close(); }
}

// ---- restart, switch round trip, old database, clock, lock
const dir = mkdtempSync(join(tmpdir(), 'holding-risk-alerts-'));
try {
  using(r => {
    r.scan([{ mark: 100, liq: 90 }]);
    assert.equal(r.scan([{ mark: 94, liq: 90 }]).length, 1);
    r.reopen();
    assert.deepEqual(r.scan([{ mark: 94, liq: 90 }]), [], 'a restart repeats nothing');
    assert.deepEqual(titles(r.scan([{ mark: 91, liq: 90 }])), ['逼近参考强平价']);
    // Off and on again: what is true then is reported once.
    r.riskAlerts = false; r.reopen();
    assert.deepEqual(r.scan([{ mark: 91, liq: 90 }]), []);
    r.riskAlerts = true;
    assert.deepEqual(titles(r.scan([{ mark: 91, liq: 90 }])), ['逼近参考强平价']);
    assert.deepEqual(r.scan([{ mark: 91, liq: 90 }]), []);
  }, join(dir, 'restart.sqlite'));

  {
    // A database from before the rows existed, with a crossing that was already sent.
    const path = join(dir, 'old.sqlite');
    const before = rig(path, { riskAlerts: false });
    before.scan([{}]); assert.equal(before.scan([{ mark: 74 }]).length, 1);
    before.close();
    const db = new DatabaseSync(path); db.exec('DROP TABLE holding_risk_alert_rows'); db.close();
    const after = rig(path); after.pushed(); after.now = before.now;
    assert.deepEqual(after.scan([{ mark: 74 }]), [], 'the upgrade does not repeat a crossing that was sent');
    after.scan([{ mark: 80 }]);
    assert.deepEqual(titles(after.scan([{ mark: 74 }])), ['再次跌破离场线']);
    after.close();
  }

  using(r => {
    r.scan([{}, { symbol: 'BUSDT' }, { symbol: 'CUSDT' }]);
    const db = new DatabaseSync(join(dir, 'damaged.sqlite'));
    db.exec("UPDATE holding_risk_alert_rows SET json='{oops' WHERE position_key='AUSDT:LONG'; UPDATE holding_risk_alert_rows SET json='{}' WHERE position_key='BUSDT:LONG'"); db.close();
    assert.deepEqual(r.scan([{ mark: 74 }, { symbol: 'BUSDT' }, { symbol: 'CUSDT' }]).map(event => event.title), ['AUSDT · 多仓 · 跌破离场线'], 'a damaged row stops nothing');
    assert.deepEqual(r.scan([{ mark: 74 }, { symbol: 'BUSDT' }, { symbol: 'CUSDT' }]), []);
  }, join(dir, 'damaged.sqlite'));

  using(r => {
    r.scan([{ mark: 100, liq: 90 }]); assert.equal(r.scan([{ mark: 94, liq: 90 }]).length, 1);
    r.now -= 60 * MIN;
    assert.equal(r.store.snapshot(r.now).status, 'stale', 'a success in the future is not "live"');
    assert.deepEqual(titles(r.scan([{ mark: 91, liq: 90 }])), ['逼近参考强平价'], 'the clock went back an hour: monitoring goes on');
    assert.deepEqual(r.scan([{ mark: 91, liq: 90 }]), []);
    assert.equal(r.scan([{ mark: 90, liq: 90 }]).length, 1);
    assert.equal(r.store.snapshot(r.now).status, 'live');
  });

  using(r => {
    r.scan([{ mark: 100, liq: 90 }]);
    const blocker = new DatabaseSync(join(dir, 'locked.sqlite'));
    blocker.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    const setup = new DatabaseSync(join(dir, 'locked.sqlite')); setup.close();
    const impatient = openHoldingMonitorStore(join(dir, 'locked.sqlite'), { busyTimeoutMs: 20 });
    assert.throws(() => impatient.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, observations: [], riskAlerts: true, positions: [{ symbol: 'AUSDT', side: 'LONG', amount: 1, markPrice: 90, risk: { liquidationPrice: 90 } }] }), /locked/);
    impatient.close(); blocker.exec('ROLLBACK'); blocker.close();
    r.now += MIN;
    assert.deepEqual(titles(r.scan([{ mark: 90, liq: 90 }])), ['已触及参考强平价'], 'nothing was half-written: the next scan reports it once');
    assert.equal(readHoldingMonitorHealth(join(dir, 'locked.sqlite'), r.now).status, 'live');
  }, join(dir, 'locked.sqlite'));
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log('ok - liquidation tiers, risk data notices, read outages, position changes, repeated crossings; storms, restart, upgrade, clock and lock');

// ---- 5. queue: order, starvation, state right before sending
const ec = createECDH('prime256v1'); ec.generateKeys();
const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
const empty = { readAfter: () => [], getBaseline: () => ({ lastSequence: 0 }), revalidate: () => true };
async function queue(devices, run) {
  const push = openWebPushStore(':memory:'), r = rig(), sent = [];
  for (let d = 0; d < devices; d++) push.enrollDevice({ device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') }, subscription: { endpoint: `https://fcm.googleapis.com/d${d}`, keys },
    baseline: { sources: { market: 0, news: 0, holding: 0 }, marketEpisodes: [], enabledAt: iso(T0 - MIN) }, nowMs: T0 - MIN });
  const sender = { send: async (subscription, event, options) => { sent.push({ at: r.now, device: subscription.endpoint, event, options }); return { kind: 'accepted' }; } };
  const cycle = async (at = r.now) => {
    const back = r.now; r.now = at; const from = sent.length;
    const stats = await runWebPushCycle({ pushStore: push, marketSource: empty, newsSource: empty, holdingSource: createHoldingPushSource(r.store), sender, nowMs: at, now: () => at, owner: 'test' });
    r.now = back; return { stats, sent: sent.slice(from) };
  };
  const news = (id, at) => ({ id, symbol: 'AUSDT', kind: `news-${id}`, title: `新闻 ${id}`, body: 'x', occurredAt: iso(at - 1000), important: true });
  try { await run({ r, push, sent, cycle, news }); } finally { r.close(); push.close(); }
}

await queue(4, async ({ r, cycle, news }) => {
  // Ten positions fall together while ordinary messages are already queued for four devices.
  const all = mark => Array.from({ length: 10 }, (_, i) => ({ symbol: `${'ABCDEFGHIJ'[i]}USDT`, mark: mark - i / 10, liq: 74 }));
  r.scan(all(100));
  r.store.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, riskAlerts: true, accountMode: 'standard', observations: Array.from({ length: 6 }, (_, i) => news(`n${i}`, r.now)),
    positions: all(100).map(p => ({ symbol: p.symbol, side: 'LONG', amount: 1, markPrice: p.mark, risk: { liquidationPrice: 74, trailPct: 25, trailPrice: 75, trailRoomPct: 25, favorablePrice: 100, peakTrusted: true } })) });
  r.now += MIN;
  await cycle(r.now - MIN + 1000);
  r.scan(all(74.4));
  const order = [];
  let at = r.now - MIN + 5000;
  for (let i = 0; i < 100; i++, at += 5000) order.push(...(await cycle(at)).sent.map(row => ({ ...row, at })));
  const liquidation = order.filter(row => /参考强平价/.test(row.event.title));
  assert.equal(liquidation.length, 4, 'ten positions, one summary per device');
  assert.match(liquidation[0].event.title, /^10 个仓位触及或接近参考强平价/);
  assert.match(liquidation[0].event.body, /^JUSDT 多 已触及，成交待核实/, 'worst first');
  assert.equal(Math.max(...liquidation.map(row => row.at)) - (r.now - MIN), 5000, 'all four devices in the first cycle');
  const breaches = order.filter(row => /离场线$/.test(row.event.title));
  assert.equal(breaches.length, 40, 'existing trail-line alerts are not merged away');
  assert.ok(Math.max(...breaches.map(row => row.at)) - (r.now - MIN) <= 60_000, 'delivered within a minute');
  assert.ok(order.every(row => !('holding' in row.event) && !('urgency' in row.event)), 'queue data stays on the server');
  const ordinary = order.filter(row => /新闻/.test(row.event.title));
  assert.ok(ordinary.length > 0 && ordinary[0].at <= breaches.at(-1).at + 5000, 'ordinary messages do not starve');
  assert.ok(order.findIndex(row => /新闻/.test(row.event.title)) > 3);
});

await queue(1, async ({ r, cycle }) => {
  // Crossed, then back before the queue got to it.
  r.scan([{}]); r.scan([{ mark: 74 }]); r.scan([{ mark: 100 }]);
  const { sent } = await cycle();
  assert.equal(sent[0].event.title, 'AUSDT · 多仓 · 曾跌破离场线，现已收回');
  assert.match(sent[0].event.body, /北京时间 08:01 曾跌破离场线 75\.0000，08:02 已收回。现价 100\.00/);
  r.scan([{ mark: 74.5 }]); r.scan([{ mark: 73 }]);
  assert.match((await cycle()).sent[0].event.body, /现价 73\.0000/, 'still through the line: the latest price');
  r.scan([{ mark: 100, liq: 95 }]); r.scan([{ mark: 100, liq: 90 }]);
  assert.match((await cycle()).sent[0].event.body, /曾距参考强平价 5\.00%，08:06 已收回到 10\.00%/);
});
await queue(1, async ({ r, cycle, push }) => {
  // One failed read: wait and send, never drop.
  r.scan([{}]); r.scan([{ mark: 74 }]); r.fail();
  assert.equal((await cycle(r.now - 55_000)).sent.length, 0);
  assert.equal(push.readDeliveryCounts().retry, 1);
  r.scan([{ mark: 74 }]);
  assert.deepEqual((await cycle()).sent.map(row => row.event.title), ['AUSDT · 多仓 · 跌破离场线']);
});
await queue(1, async ({ r, cycle }) => {
  // Reads keep failing: after two minutes it goes out marked with the time of its data.
  r.scan([{}]); r.scan([{ mark: 74 }]); r.fail(); r.fail();
  const { sent } = await cycle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].event.body, /最新状态暂时读不到，以上是北京时间 08:01 的数据/);
});
await queue(1, async ({ r, cycle, push }) => {
  // Crossed and closed before delivery: the disappearance carries the crossing.
  r.scan([{}]); r.scan([{ mark: 74 }]); r.scan([]);
  assert.equal((await cycle(r.now - 55_000)).sent.length, 0, 'missing once: wait');
  r.scan([]);
  const { sent } = await cycle();
  assert.deepEqual(sent.map(row => row.event.title), ['AUSDT · 多仓 · 仓位已消失']);
  assert.match(sent[0].event.body, /消失前 08:01 曾跌破离场线/);
  assert.equal(push.readDeliveryCounts().expired, 1);
});
await queue(1, async ({ r, sent, cycle }) => {
  // The push worker stood still for fifteen minutes while the position stayed close to liquidation.
  r.scan([{ mark: 100, liq: 90 }]);
  for (let i = 0; i < 15; i++) r.scan([{ mark: 94, liq: 90 }]);
  await cycle();
  assert.deepEqual(sent.map(row => row.event.title), ['AUSDT · 多仓 · 接近参考强平价']);
  assert.ok(sent[0].options.ttlSeconds <= 600, 'an offline device does not get a stale price later than ten minutes');
});
await queue(1, async ({ r, cycle }) => {
  // The clock goes back between the monitor and the push worker.
  r.scan([{ mark: 100, liq: 90 }]); r.scan([{ mark: 90, liq: 90 }]);
  assert.equal((await cycle(r.now - 60 * MIN)).stats.failed, 0, 'an event from the future does not break the cycle');
  r.now -= 60 * MIN; r.scan([{ mark: 90, liq: 90 }]);
  await cycle();
  assert.equal((await cycle(r.now + 5000)).stats.failed, 0);
});
await queue(1, async ({ r, cycle, push }) => {
  // Recovered notices are not sent any more; a locked database means "try again".
  r.scan([{}]); r.scan([{ error: true }]); r.scan([{}]); r.scan([{}]);
  assert.equal((await cycle()).sent.length, 0);
  assert.equal(push.readDeliveryCounts().expired, 1);
  r.scan([{ mark: 74 }]);
  const event = r.pushed().at(-1) ?? r.store.readAfter(0, 1000).at(-1).event;
  r.store.close();
  assert.deepEqual(r.store.prepare(event, r.now), { action: 'retry', reason: 'holding_state_unavailable' });
  r.close = () => {};
});
console.log('ok - holding queue: urgent first, no starvation, current state before sending, retry instead of drop');
