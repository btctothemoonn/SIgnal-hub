// Second review round of PM #108: an alert may come twice, it must not get lost, and a title must not sound safe.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { T0, MIN, iso, titles, using, queue } from './holding-risk-alerts.fixture.mjs';

const sides = ['LONG', 'SHORT'];
/** Prices of a long, mirrored around 100 for a short. */
const at = (side, mark, liq, extra = {}) => ({ side, mark: side === 'LONG' ? mark : 200 - mark, liq: liq && (side === 'LONG' ? liq : 200 - liq), peak: 100, ...extra });
const kinds = (events, kind) => events.filter(event => event.holding?.kind === kind);
const last = events => events.map(row => row.event.title.split(' · ').at(-1));

for (const side of sides) {
  test(`1A ${side}: the liquidation price moves away and back, then the price really gets there`, () => using(r => {
    r.scan([at(side, 100, 50)]);
    assert.deepEqual(titles(r.scan([at(side, 100, 100)])), ['已触及参考强平价']);
    r.scan([at(side, 100, 90)]);
    assert.deepEqual(titles(r.scan([at(side, 100, 95)])), ['接近参考强平价']);
    assert.deepEqual(titles(r.scan([at(side, 96.45, 95)])), ['逼近参考强平价']);
    assert.deepEqual(titles(r.scan([at(side, 95, 95)])), ['已触及参考强平价']);
  }));
  test(`1B ${side}: touched, cleared, touched again`, () => using(r => {
    r.scan([at(side, 100, 50)]); r.scan([at(side, 100, 100)]); r.scan([at(side, 100, 80)]);
    assert.deepEqual(titles(r.scan([at(side, 88, 88)])), ['已触及参考强平价']);
  }));
  test(`1C ${side}: the 2% tier first, then a real fall to 2%`, () => using(r => {
    r.scan([at(side, 100, 50)]);
    assert.deepEqual(titles(r.scan([at(side, 100, 98.5)])), ['逼近参考强平价']);
    r.scan([at(side, 100, 90)]); r.scan([at(side, 100, 95)]);
    assert.deepEqual(titles(r.scan([at(side, 96.5, 95)])), ['逼近参考强平价']);
  }));

  test(`3 ${side}: "recovered" only above 6%, otherwise the tier and distance of now`, async () => {
    for (const [then, now, title, distance] of [[90, 90.05, '逼近参考强平价', '0.06%'], [91.7, 92, '接近参考强平价', '2.17%'], [90, 95.5, '接近参考强平价', '5.76%'], [94, 95.6, '接近参考强平价', '5.86%'], [90, 96, '曾触及参考强平价，现已收回', '6.25%'], [94, 100, '曾接近参考强平价，现已收回', '10.00%']]) {
      if (side === 'SHORT' && now !== 90.05 && now !== 100) continue;
      await queue(1, async ({ r, cycle }) => {
        r.scan([at(side, 110, 90)]); r.scan([at(side, then, 90)]); r.scan([at(side, now, 90)]);
        const [{ event }] = (await cycle()).sent;
        assert.equal(event.title.split(' · ').at(-1), title, `${then} → ${now}`);
        if (side === 'LONG') assert.ok(event.body.includes(distance), event.body);
        assert.equal(event.body.includes('收回'), title.includes('收回'));
        if (then === 90) assert.match(event.body, /08:01.*曾触及.*成交待核实/);
      });
    }
  });

  test(`5 ${side}: the liquidation price disappears and comes back in danger`, () => using(r => {
    r.scan([at(side, 110, 90)]); r.scan([at(side, 100, 100)]);
    assert.deepEqual([r.scan([at(side, 100, 0)]), r.scan([at(side, 100, 0)])].map(titles), [[], ['强平价暂不可用']]);
    r.now += 180 * MIN;
    assert.deepEqual(titles(r.scan([at(side, 100, 98.5)])), ['逼近参考强平价']);
    assert.deepEqual(r.scan([at(side, 100, 98.5)]), []);
    assert.deepEqual(titles(r.scan([at(side, 98.5, 98.5)])), ['已触及参考强平价']);
    r.scan([at(side, 98.5, 0)]);
    assert.deepEqual(titles(r.scan([at(side, 100, 98.5)])), ['逼近参考强平价'], 'one missing reading is enough');
  }));
  test(`5 ${side}: flickering does not flood, and a worse tier is never held back`, () => using(r => {
    r.scan([at(side, 110, 90)]);
    let sent = 0;
    for (let i = 0; i < 120; i++) sent += kinds(r.scan([at(side, 100, i % 2 ? 98.5 : 0)]), 'liquidation').length;
    assert.ok(sent >= 4 && sent <= 13, `two hours of flicker sent ${sent}`);
    for (let i = 0; i < 6; i++) r.scan([at(side, 100, i % 2 ? 98.5 : 0)]);
    r.scan([at(side, 100, 0)]);
    assert.equal(kinds(r.scan([at(side, 98.5, 98.5)]), 'liquidation').length, 1, 'touched right after a gap');
  }));

  test(`6 ${side}: one position of a merged alert misses a scan`, () => queue(1, async ({ r, cycle }) => {
    const p = (symbol, mark) => at(side, mark, 80, { symbol });
    const others = ['BUSDT', 'CUSDT', 'DUSDT'].map(symbol => p(symbol, 83));
    r.scan([p('AUSDT', 100), ...others.map(o => ({ ...o, mark: 100 }))]);
    assert.equal(kinds(r.scan([p('AUSDT', 80), ...others]), 'liquidation').length, 1);
    r.scan(others);
    const [{ event }] = (await cycle()).sent.filter(row => /强平价/.test(row.event.title));
    assert.match(event.title, /^4 个仓位触及或接近参考强平价/);
    assert.match(event.body, /^AUSDT [多空] 已触及，成交待核实（.*），08:01 的数据；/);
    assert.deepEqual(kinds(r.scan([p('AUSDT', 80), ...others]), 'liquidation'), []);
  }));

  test(`7 ${side}: switching the account interface confirms nothing, a later close is still reported`, () => using(r => {
    const pm = { accountMode: 'portfolioMargin' };
    r.scan([{ side }]);
    assert.deepEqual([r.scan([]), r.scan([], pm), r.scan([], pm)].flat(), [], 'counting starts again after the switch');
    assert.deepEqual(titles(r.scan([], pm)), ['仓位已消失']);
  }));
}

for (const side of sides) test(`4A ${side}: the crossing is held back by the storm limit: the queued "near" says it is crossed`, () => queue(1, async ({ r, cycle, sent }) => {
  const p = (mark, peak) => ({ side, mark, peak });
  const [safe, over, best, near, crossed] = side === 'LONG' ? [82, 74, 120, 93, 88] : [118, 126, 80, 97, 102];
  r.scan([p(100, 100)]);
  for (let i = 0; i < 3; i++) { assert.equal(kinds(r.scan([p(over, 100)]), 'trail_breach').length, 1); r.scan([p(safe, 100)]); }
  await cycle(); await cycle(r.now + 5000); sent.length = 0;
  r.scan([p(best, best)]);
  assert.equal(kinds(r.scan([p(near, best)]), 'trail_near').length, 1);
  assert.deepEqual(r.scan([p(crossed, best)]), [], 'the fourth crossing in half an hour is held back');
  await cycle();
  assert.deepEqual(last(sent), [side === 'LONG' ? '跌破离场线' : '升破离场线']);
  assert.match(sent[0].event.body, new RegExp(`现价 ${side === 'LONG' ? '88\\.00' : '102\\.00'}`));
}));
test('4: the crossing is queued: the older "near" is dropped', () => queue(1, async ({ r, cycle, push }) => {
  r.scan([{}]); r.scan([{ mark: 77 }]); r.scan([{ mark: 74 }]);
  assert.deepEqual(last((await cycle()).sent), ['跌破离场线']);
  assert.equal(push.readDeliveryCounts().expired, 1);
}));
for (const [side, near, edge] of [['LONG', 77, 75.003], ['SHORT', 122, 124.997]]) test(`4B ${side}: rounding does not turn "near" into "crossed"`, () => queue(1, async ({ r, cycle }) => {
  r.scan([{ side }]); r.scan([{ side, mark: near }]); r.scan([{ side, mark: edge }]);
  assert.deepEqual(last((await cycle()).sent), ['接近离场线']);
}));

const touched = side => side === 'LONG' ? [{ mark: 90, liq: 90 }] : [{ side, mark: 110, liq: 110 }];
for (const side of sides) {
  test(`2A ${side}: queued before the clock went back, device enrolled a minute earlier`, () => queue(1, async ({ r, cycle }) => {
    r.scan([{ side }]); r.scan(touched(side));
    assert.deepEqual(last((await cycle(T0 - 58 * MIN)).sent), ['已触及参考强平价']);
  }));
  test(`2B ${side}: produced after the clock went back, before the device's enrolment time`, () => queue(0, async ({ r, cycle, enroll }) => {
    r.scan([{ side, mark: 74 }, { side: 'SHORT', symbol: 'BUSDT', mark: 126 }]);
    enroll('new', r.now);
    r.now = T0 - 55 * MIN;
    assert.equal(kinds(r.scan(touched(side)), 'liquidation').length, 1);
    const events = (await cycle()).sent;
    assert.ok(last(events).includes('已触及参考强平价'), last(events).join());
  }));
}
test('2: the clock is corrected again before the push worker looks', () => queue(0, async ({ r, cycle, enroll }) => {
  r.scan([{ mark: 74 }]); r.scan([{ mark: 74 }]);
  enroll('new', r.now);
  r.now = T0 - 18 * MIN; r.scan(touched('LONG'));
  assert.ok(last((await cycle(T0 + 3 * MIN)).sent).includes('已触及参考强平价'));
}));
test('2: an already claimed alert whose data lies in the future goes out while reads fail', () => queue(1, async ({ r, cycle }) => {
  r.scan([{}]); r.scan(touched('LONG'));
  r.now = T0 - 58 * MIN;
  r.fail();
  assert.deepEqual(last((await cycle()).sent), ['已触及参考强平价']);
}));
test('2: ordinary holding alerts go on in the first scan after the clock went back', () => queue(1, async ({ r, cycle }) => {
  r.scan([{}]); r.scan([{}]);
  r.now = T0 - 55 * MIN;
  const move = { id: 'm', symbol: 'AUSDT', kind: 'price', direction: 'SHORT', title: '快速下跌', body: 'x', occurredAt: iso(r.now - 30_000), important: true };
  r.store.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, riskAlerts: true, accountMode: 'standard', observations: [move], positions: [{ symbol: 'AUSDT', side: 'LONG', amount: 1, markPrice: 100, risk: { liquidationPrice: 50 } }] });
  assert.deepEqual(last((await cycle()).sent), ['快速下跌']);
}));
test('2: a new device gets nothing from before it enrolled, a revoked one gets nothing', () => queue(1, async ({ r, push, cycle, enroll }) => {
  r.scan([{}]); r.scan(touched('LONG'));
  enroll('late');
  const gone = enroll('gone'); push.revokeDevice(gone.deviceId, gone.deviceKey, r.now);
  assert.deepEqual((await cycle()).sent.map(row => row.device), ['https://fcm.googleapis.com/d0']);
  r.scan([{ mark: 100, liq: 80 }]);
  // An observation older than the enrolment, written after it: still not for the new device.
  const news = { id: 'n', symbol: 'AUSDT', kind: 'news', title: '相关新闻', body: 'x', occurredAt: iso(r.now - 3 * MIN), important: true };
  r.store.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, riskAlerts: true, accountMode: 'standard', observations: [news], positions: [{ symbol: 'AUSDT', side: 'LONG', amount: 1, markPrice: 100, risk: { liquidationPrice: 50 } }] });
  assert.ok(!(await cycle()).sent.some(row => row.device.endsWith('late')));
}));

test('6: a merged alert keeps a position whose liquidation price vanished, and says when all recovered', () => queue(1, async ({ r, cycle }) => {
  const all = (mark, liq = 80) => ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'].map(symbol => ({ symbol, mark, liq }));
  r.scan(all(100)); r.scan(all(83));
  r.scan([{ symbol: 'AUSDT', mark: 83, liq: 0 }, ...all(100).slice(1)]);
  let [{ event }] = (await cycle()).sent;
  assert.match(event.title, /^1 个仓位接近参考强平价/);
  assert.match(event.body, /^AUSDT 多 3\.61%（83\.0000 \/ 80\.0000），08:01 的数据。.*BUSDT 多 已收回到 20\.00%/);
  r.scan(all(100)); r.scan(all(80)); r.scan(all(100));
  [{ event }] = (await cycle()).sent;
  assert.equal(event.title, '4 个仓位曾触及或接近参考强平价，现已收回');
  r.scan(all(80)); r.scan([]); r.scan([]);
  assert.deepEqual((await cycle()).sent.map(row => row.event.title), ['4 个仓位有变化'], 'confirmed gone: only the disappearance');
}));

test('8: risk alerts that existed before go out with the urgent ones', () => queue(4, async ({ r, cycle }) => {
  const scan = (amount, observations = [], extra = {}) => { r.store.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, riskAlerts: true, accountMode: 'standard', observations, positions: [{ symbol: 'AUSDT', side: 'LONG', amount, markPrice: 100, risk: { liquidationPrice: 50, trailPrice: 75, trailPct: 25, favorablePrice: 100 } }], ...extra }); r.now += MIN; };
  const seen = (id, kind, title, extra = {}) => ({ id, kind, title, symbol: 'AUSDT', direction: 'SHORT', body: 'x', occurredAt: iso(r.now - 1000), important: true, ...extra });
  scan(1); scan(0.4);
  scan(0.4, [seen('n', 'news', '相关新闻', { direction: undefined }), seen('p', 'price', '快速下跌'), seen('q', 'squeeze', '轧空异动'), seen('r', 'runner_stage', '妖币雷达：庄撤退'), seen('e', 'equity_signal', '美股：大涨后破位')]);
  const start = r.now, order = [];
  for (let i = 0; i < 8; i++) order.push(last((await cycle(start + i * 5000)).sent));
  assert.deepEqual(order.slice(0, 5).map(list => [...new Set(list)]), [['快速下跌'], ['轧空异动'], ['妖币雷达：庄撤退'], ['美股：大涨后破位'], ['仓位已减少 60%']], 'one cycle each for all four devices');
  assert.deepEqual(order[5], ['相关新闻']);
}));
test('8: the price-scan outage does not wait behind news', () => queue(1, async ({ r, cycle, news }) => {
  const scan = observations => { r.store.applyScan({ account: 'a', observedAt: iso(r.now), nowMs: r.now, riskAlerts: true, sourceError: '部分持仓价格扫描暂不可用', sourceCritical: true, observations, positions: [{ symbol: 'AUSDT', side: 'LONG', amount: 1, markPrice: 100, risk: { liquidationPrice: 50, trailPrice: 75, trailPct: 25, favorablePrice: 100 } }] }); r.now += MIN; };
  scan([]); scan([news('a', r.now)]); scan([]);
  assert.deepEqual(last((await cycle()).sent), ['持仓监控数据不完整']);
}));
test('the first read outage is marked important on the page', () => using(r => {
  r.scan([{}]); r.fail(); r.fail(); r.fail();
  assert.deepEqual(r.store.snapshot(r.now).events.filter(event => event.kind === 'health').map(event => event.important), [true]);
}));
