// PM #112: a liquidation price that was far away anyway may come and go without paging anyone.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MIN, titles, using } from './holding-risk-alerts.fixture.mjs';

const dir = mkdtempSync(join(tmpdir(), 'holding-liq-quiet-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const LOST = '强平价暂不可用';
const lost = events => events.filter(event => event.holding?.reason === 'liq');
/** What the page lists about the vanished price, pushed or not. */
const site = r => r.store.snapshot(r.now).events.filter(event => event.title.includes(LOST));
const issues = r => r.store.snapshot(r.now).positions[0].risk.issues;

for (const side of ['LONG', 'SHORT']) {
  /** `room`: distance in % of the mark to a liquidation price of 100; null = the exchange gives none. The peak follows, so the trail line stays quiet. */
  const markAt = room => side === 'LONG' ? 100 / (1 - room / 100) : 100 / (1 + room / 100);
  const at = (room, given = true) => ({ side, mark: markAt(room), liq: given ? 100 : 0, peak: markAt(room) });
  const gone = room => at(room, false);
  const edit = (path, change) => {
    const db = new DatabaseSync(path);
    const row = JSON.parse(db.prepare('SELECT json FROM holding_risk_alert_rows').get().json);
    change(row);
    db.prepare('UPDATE holding_risk_alert_rows SET json=?').run(JSON.stringify(row)); db.close();
  };
  /** The row as 46326ac leaves it: it keeps fields it does not know, but never updates them. */
  const oldRow = (path, change = () => {}) => edit(path, row => { delete row.liqLast; delete row.liqNotedAt; change(row); });

  test(`${side}: 99.9% away, coming and going for 24 hours`, () => using(r => {
    r.scan([at(99.9)]);
    let pushed = 0, shown = 0;
    for (let i = 0; i < 24 * 60 - 1; i++) {
      pushed += r.scan([i % 20 < 12 ? gone(99.9) : at(99.9)]).length;
      if (i % 20 === 5) { assert.deepEqual(issues(r), [LOST], 'the page still says so'); shown++; }
    }
    assert.equal(pushed, 0);
    assert.equal(shown, 72);
    const events = r.store.snapshot(r.now).events.filter(event => event.kind !== 'opened');
    assert.deepEqual(events.map(event => [event.title.split(' · ').at(-1), event.important]), [[LOST, false]], 'one line in a day, no recoveries');
    assert.match(events[0].body, /99\.90%/);
    for (let i = 0; i < 40; i++) assert.deepEqual(r.scan([i % 20 < 12 ? gone(99.9) : at(99.9)]), []);
    assert.equal(site(r).length, 2, 'the next day it may be said again');
  }));

  test(`${side}: the 30% border, two rounds, once`, () => {
    for (const room of [10, 29.9, 30]) using(r => {
      r.scan([at(room)]);
      assert.deepEqual([r.scan([gone(room)]), r.scan([gone(room)]), r.scan([gone(room)])].map(titles), [[], [LOST], []], `${room}%`);
      r.scan([at(room)]); r.scan([at(room)]);
      assert.ok(r.store.snapshot(r.now).events.some(event => event.kind === 'risk_recovered'));
    });
    using(r => {
      r.scan([at(30.1)]);
      for (let i = 0; i < 90; i++) assert.deepEqual(r.scan([gone(30.1)]), []);
      assert.equal(site(r).length, 1);
    });
  });

  test(`${side}: inside 30% the storm limit is what it was`, () => using(r => {
    r.scan([at(20)]);
    let pushed = 0;
    for (let i = 0; i < 28; i++) pushed += r.scan([i % 4 < 2 ? gone(20) : at(20)]).length;
    assert.equal(pushed, 3);
  }));

  test(`${side}: gone at 60%, the price then moves to 25%`, () => using(r => {
    r.scan([at(60)]);
    for (const room of [60, 60, 50, 40, 31]) assert.deepEqual(r.scan([gone(room)]), []);
    assert.deepEqual(titles(r.scan([gone(25)])), [LOST]);
    for (const room of [25, 20, 35, 25, 10]) assert.deepEqual(r.scan([gone(room)]), [], 'once');
  }));

  test(`${side}: flickering every other scan at 60%, then to 25% while it is missing`, () => using(r => {
    r.scan([at(60)]);
    for (let i = 0; i < 10; i++) assert.deepEqual(r.scan([i % 2 ? at(60) : gone(60)]), []);
    r.scan([gone(60)]);
    assert.deepEqual(titles(r.scan([gone(25)])), [LOST]);
  }));

  test(`${side}: gone from the 5% or 2% tier, then back`, () => {
    for (const [room, title] of [[4, '接近参考强平价'], [1.5, '逼近参考强平价']]) using(r => {
      r.scan([at(50)]);
      assert.deepEqual(titles(r.scan([at(room)])), [title]);
      assert.deepEqual([r.scan([gone(room)]), r.scan([gone(room)])].map(titles), [[], [LOST]]);
      assert.deepEqual(titles(r.scan([at(room)])), [title], 'judged again');
      assert.deepEqual(r.scan([at(room)]), []);
    });
  });

  test(`${side}: closed and opened again`, () => using(r => {
    r.scan([at(20)]); r.scan([]); r.scan([]); r.pushed();
    for (let i = 0; i < 5; i++) assert.deepEqual(lost(r.scan([gone(20)])), [], 'the new position never had one');
    assert.deepEqual(issues(r), []);
    r.scan([at(60)]); r.scan([gone(60)]); r.scan([gone(60)]);
    assert.equal(site(r).length, 1);
    assert.deepEqual(titles(lost(r.scan([gone(25)]))), [LOST]);
  }));

  test(`${side}: a restart inside the gap`, () => using(r => {
    r.scan([at(60)]); r.scan([gone(60)]); r.reopen(); r.scan([gone(60)]); r.reopen();
    for (let i = 0; i < 5; i++) assert.deepEqual(r.scan([gone(60)]), []);
    assert.equal(site(r).length, 1);
    r.reopen();
    assert.deepEqual(titles(r.scan([gone(25)])), [LOST]);
    r.reopen();
    assert.deepEqual(r.scan([gone(25)]), []);
  }, join(dir, `restart-${side}.sqlite`)));

  test(`${side}: upgrade while the price is there`, () => {
    for (const [room, expected] of [[99.9, []], [20, [LOST]]]) {
      const path = join(dir, `present-${side}-${room}.sqlite`);
      using(r => {
        r.scan([at(room)]); oldRow(path);
        assert.deepEqual([...r.scan([gone(room)]), ...r.scan([gone(room)]), ...r.scan([gone(room)])].map(event => event.title.split(' · ').at(-1)), expected);
      }, path);
    }
  });

  test(`${side}: upgrade inside a gap the old release already reported`, () => {
    const path = join(dir, `reported-${side}.sqlite`);
    using(r => {
      r.scan([at(60)]); r.scan([gone(60)]);
      oldRow(path, row => { row.issues.liq = { rounds: 9, good: 0, notified: true }; row.issuePushes.liq = [r.now - 5 * MIN]; });
      for (let i = 0; i < 40; i++) assert.deepEqual(r.scan([gone(60)]), [], 'not again');
      r.scan([at(60)]);
      for (let i = 0; i < 3; i++) assert.deepEqual(r.scan([gone(60)]), []);
      assert.deepEqual(titles(r.scan([gone(25)])), [LOST], 'the old notice does not hide that it became close');
    }, path);
  });

  test(`${side}: upgrade between the two rounds: the distance is unknown, so it is said once`, () => {
    const path = join(dir, `between-${side}.sqlite`);
    using(r => {
      r.scan([at(20)]); r.scan([gone(20)]); oldRow(path);
      assert.deepEqual(titles(r.scan([gone(20)])), [LOST]);
      for (let i = 0; i < 40; i++) assert.deepEqual(r.scan([gone(20)]), []);
    }, path);
  });

  test(`${side}: back from 46326ac, a last price from before the rollback is not trusted`, () => {
    const path = join(dir, `rollback-${side}.sqlite`);
    using(r => {
      r.scan([at(99.9)]); r.scan([gone(99.9)]);
      // Meanwhile the old release saw the price at 20% and lost it again one scan ago.
      r.now += 60 * MIN;
      edit(path, row => { assert.ok(row.liqLast); row.at = r.now - MIN; row.issues.liq = { rounds: 1, good: 0, notified: false }; });
      assert.deepEqual(titles(r.scan([gone(20)])), [LOST]);
    }, path);
  });

  test(`${side}: the clock goes back inside a gap`, () => using(r => {
    r.scan([at(60)]); r.scan([gone(60)]); r.scan([gone(60)]);
    r.now -= 60 * MIN;
    for (let i = 0; i < 5; i++) assert.deepEqual(r.scan([gone(60)]), []);
    assert.equal(site(r).length, 1);
    assert.deepEqual(titles(r.scan([gone(25)])), [LOST]);
  }));
}
