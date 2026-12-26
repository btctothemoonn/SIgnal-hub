import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { create985Detector, get985Detection, missCandidatesSql, summarize985 } from './x-985-detect.ts';
import { get985FailoverStatus } from './x-985-failover.ts';
import { initX985AuditDb, record985RawPayload, record985StreamState } from './x-985-audit.ts';
import { initXPipelineDb, upsertXPipelineAccount, upsertXPipelineFeedOnly } from './x-pipeline-store.ts';
import { evaluateWatchdog } from './ops-watchdog.ts';
import { summarizeXOverall } from './system-health.ts';

const SEC = 1000, MIN = 60 * SEC;
const BASE = Date.parse('2026-12-25T17:52:00Z');

/** One database, a clock that can be set, and the detector plus the tables of the previous version, like the worker. */
function rig(db = new DatabaseSync(':memory:')) {
  initXPipelineDb(db); initX985AuditDb(db);
  const time = { wall: BASE, mono: 1e6 };
  const logs = [];
  const host = () => ({ boot: 'one', ms: time.mono });
  const start = () => {
    const d = create985Detector(db, { now: () => time.wall, mono: () => time.mono, host, log: (event, data) => logs.push({ event, ...data }) });
    record985StreamState('disconnected', db, time.wall);
    return d;
  };
  const r = {
    db, time, logs, host, d: null, up: false, watch: null, sent: [], failover: [],
    boot() { r.d = start(); r.up = false; },
    ready() { r.d.connected(); record985StreamState('connected', db, time.wall); r.up = true; },
    drop(silent) { r.d.disconnected(silent); record985StreamState('disconnected', db, time.wall); r.up = false; },
    beat() { r.d.bytes(); record985StreamState('heartbeat', db, time.wall); },
    view: () => get985Detection(db, time.wall, host()),
    takeover: () => get985FailoverStatus(db, time.wall, true, host()).active,
    state: () => { const { verdict } = r.view(); return verdict.recovering ? `recovering:${verdict.state}` : verdict.state; },
    item(muted = null) { const { record, verdict, nowMs = time.wall } = r.view(); return summarize985(record, verdict, nowMs, muted); },
    /** A watchdog round on what the health page shows. */
    round({ muted = null, extra = [] } = {}) {
      const { verdict } = r.view();
      const base = { id: 'x', label: 'X 采集', status: 'warning', detail: '', updatedAt: new Date(BASE).toISOString(), stale: true, meta: { accountCount: 50 } };
      const items = [summarizeXOverall(base, verdict, false), r.item(muted), ...extra];
      const out = evaluateWatchdog({ state: r.watch, items, nowMs: time.wall, deploying: false });
      r.watch = JSON.parse(JSON.stringify(out.state));
      const minute = Math.round((time.wall - BASE) / MIN);
      r.sent.push(...out.alerts.map(a => `alert ${a.id}@${minute}`), ...out.recovered.map(a => `ok ${a.id}@${minute}`));
      if (r.takeover()) r.failover.push(minute);
    },
    /** Advances `minutes`; heartbeats every 20 s while up, worker tick every 20 s while alive, one watchdog round a minute. */
    run(minutes, { beats = () => r.up, alive = true, each = () => {}, ...round } = {}) {
      for (let step = 0; step < minutes * 3; step += 1) {
        time.wall += 20 * SEC; time.mono += 20 * SEC;
        each(step);
        if (alive && beats()) r.beat();
        if (alive) r.d.tick();
        if (step % 3 === 2) r.round(round);
      }
    },
  };
  return r;
}
const steady = () => { const r = rig(); r.boot(); r.ready(); r.run(15); assert.equal(r.state(), 'normal'); r.sent.length = 0; r.failover.length = 0; return r; };
/** The worker's service as the health page reports it. */
const service = (status) => ({ id: 'service-signal-hub-monitor985', label: 's', status, detail: '', updatedAt: null, stale: false, meta: { service: true } });
const stopped = { alive: false, muted: { id: 'service-signal-hub-monitor985', text: '采集进程未运行' }, extra: [service('error')] };
const running = { extra: [service('ok')] };
const clockOf = r => Math.round((r.time.wall - BASE) / MIN);
const at = (r, minutes) => r.time.wall - BASE + minutes * MIN;

const raw = (id, user) => ({ eventType: 'NEW_TWEET', twAccount: user, content: { id, userScreenName: user, text: 't' } });
/** An X ID created at this time. */
const idAt = (ms, n = 0) => String((BigInt(ms) - 1288834974657n << 22n) + BigInt(n));

test('12-25 17:52-22:25Z quiet period: heartbeats only, only old posts, only unfollowed authors', () => {
  const cases = {
    nothing: () => {},
    oldPosts: (r, step) => {
      if (step % 3) return;
      const id = idAt(BASE - 60 * MIN);
      const isNew = !r.db.prepare('select 1 from x_985_raw_observations where tweet_id=?').get(id);
      record985RawPayload(raw(id, 'followed'), r.db, r.time.wall);
      r.d.received('rest', { id, isNew, followed: true });
      r.d.restOk(new Set([id]), BASE - 60 * MIN);
    },
    strangers: (r, step) => {
      const id = idAt(r.time.wall, step);
      record985RawPayload(raw(id, 'stranger'), r.db, r.time.wall);
      r.d.received('sse', { id, isNew: true, followed: false });
      if (step % 3 === 0) r.d.restOk(new Set([id]), BASE);
    },
  };
  for (const [name, feed] of Object.entries(cases)) {
    const r = rig(); r.boot(); r.ready();
    r.run(273, { each: step => feed(r, step) });
    assert.deepEqual(r.sent, [], `${name}: no push`);
    assert.deepEqual(r.failover, [], `${name}: no takeover`);
    assert.ok(!r.logs.some(l => l.event === 'monitor985_incident_started'), `${name}: no incident`);
    assert.equal(r.item().status, 'ok');
    const { record } = r.view();
    assert.equal(record.sse.newPosts, 0);
    assert.equal(record.rest.newPosts, name === 'oldPosts' ? 1 : 0, 'an old post counts once');
    assert.equal(record.sse.lastEventAt !== null, name === 'strangers');
  }
});

test('explicit disconnect: recognised after 3 minutes, pushed once at 10, recovery needs 10 steady minutes', () => {
  const r = steady();
  const start = Math.round(at(r, 0) / MIN);
  r.drop();
  r.run(2); assert.equal(r.state(), 'insufficient');
  assert.equal(r.takeover(), false);
  r.run(1); assert.equal(r.state(), 'disconnected');
  assert.equal(r.takeover(), true);
  assert.equal(get985FailoverStatus(r.db, r.time.wall).active, false, 'the previous rule still waits 10 minutes');
  assert.match(r.item().detail, /已断开 3 分钟/);
  r.run(1440 * 2);
  assert.deepEqual(r.sent, [`alert x-985@${start + 10}`], 'no daily reminders');
  r.sent.length = 0;
  r.ready(); r.run(9);
  assert.equal(r.state(), 'recovering:disconnected');
  assert.equal(r.takeover(), true, 'takeover stays until the stream is steady');
  assert.deepEqual(r.sent, []);
  r.run(3);
  assert.equal(r.state(), 'normal');
  assert.equal(r.takeover(), false);
  assert.equal(r.sent.length, 1); assert.match(r.sent[0], /^ok x-985@/);
  r.run(60); assert.equal(r.sent.length, 1);
});

test('an outage of less than 10 minutes is shown but never pushed', () => {
  const r = steady();
  r.drop(); r.run(8); assert.equal(r.item().status, 'error');
  r.ready(); r.run(60);
  assert.deepEqual(r.sent, []);
});

test('no bytes on an open connection', () => {
  const r = steady();
  r.run(2, { beats: () => false }); assert.equal(r.view().verdict.active, false);
  r.run(1, { beats: () => false }); assert.equal(r.state(), 'no_data');
  assert.equal(r.takeover(), true);
  // The reader aborts and reconnects without success.
  r.drop(true); r.run(8);
  assert.equal(r.sent.length, 1);
  assert.equal(r.view().verdict.downMs, 11 * MIN, 'counted from the last byte');
});

test('985 accepts every connection, says ready and then sends nothing', () => {
  const r = steady();
  const labels = new Set(), active = new Set();
  // Ready, three minutes without a byte, given up, connected again 20 s later.
  r.run(120, { beats: () => false, each: step => {
    if (step % 10 === 9) { r.drop(true); r.drop(); } else if (step % 10 === 0 && !r.up) r.ready();
    if (step > 9) { labels.add(r.state()); active.add(r.view().verdict.active); }
  } });
  assert.deepEqual([...active], [true]);
  assert.deepEqual([...labels].sort(), ['no_data', 'recovering:no_data']);
  assert.equal(r.sent.length, 1, `reported once although it mostly looks reconnected: ${r.sent}`);
  // Later attempts fail outright: then it is a disconnect, still the same incident.
  r.drop(); r.run(1); r.drop(); r.drop(); r.run(30);
  assert.equal(r.state(), 'disconnected'); assert.equal(r.sent.length, 1);
});

test('process stopped: the service item tells it, the 985 item does not repeat it after the restart', () => {
  const r = steady();
  r.run(12, stopped);
  assert.equal(r.view().verdict.reason, 'worker_silent');
  const since = r.view().verdict.sinceAt;
  assert.equal(r.sent.length, 1); assert.match(r.sent[0], /^alert service-/);
  r.boot(); r.ready();
  assert.equal(r.view().verdict.sinceAt, since, 'one incident across the restart');
  r.run(60, running);
  assert.equal(r.sent.length, 2, r.sent.join()); assert.match(r.sent[1], /^ok service-/);
  assert.equal(r.logs.filter(l => l.event === 'monitor985_incident_started').length, 1);
});

test('process stopped and 985 still unreachable afterwards: that is told once its own ten minutes are over', () => {
  const r = steady();
  r.run(12, stopped); r.sent.length = 0;
  const back = clockOf(r);
  r.boot(); r.run(60, running);
  assert.deepEqual(r.sent, [`ok service-signal-hub-monitor985@${back + 11}`, `alert x-985@${back + 10}`].sort((a, b) => a.split('@')[1] - b.split('@')[1]));
  for (let i = 0; i < 5; i += 1) { r.boot(); r.run(3, running); }
  assert.equal(r.sent.length, 2, 'restarts change nothing');
  r.ready(); r.run(5, running); r.drop(); r.boot(); r.ready(); r.run(8, running);
  assert.equal(r.view().verdict.active, true, 'a restart starts the ten steady minutes again');
  r.run(5, running); assert.equal(r.sent.length, 3);
});

test('every outage has its own books: a second one right after the first recovery is told', () => {
  for (const okSamples of [0, 1, 2, 5]) {
    const r = steady();
    r.drop(); r.run(12); r.ready();
    r.run(9); assert.equal(r.sent.length, 1);
    // Steady for ten minutes; the watchdog sees `okSamples` normal samples before it breaks again.
    for (let i = 0; i < 3; i += 1) { r.time.wall += 20 * SEC; r.time.mono += 20 * SEC; r.beat(); r.d.tick(); }
    assert.equal(r.state(), 'normal');
    if (okSamples) { r.round(); r.run(okSamples - 1); }
    r.drop(); const second = clockOf(r);
    r.run(25 * 60);
    assert.deepEqual(r.sent.map(s => s.split('@')[0]), ['alert x-985', 'ok x-985', 'alert x-985'], `${okSamples} samples: ${r.sent}`);
    assert.equal(r.sent[2], `alert x-985@${second + 10}`);
    r.ready(); r.run(30);
    assert.equal(r.sent.length, 4);
  }
});

test('switch off and on again, or an older version in between: nothing is told twice, the end still is', () => {
  const r = steady();
  r.drop(); r.run(15); assert.equal(r.sent.length, 1);
  const off = evaluateWatchdog({ state: r.watch, items: [service('ok')], nowMs: r.time.wall, deploying: false });
  r.watch = JSON.parse(JSON.stringify(off.state));
  r.run(24 * 60); assert.equal(r.sent.length, 1, r.sent.join());
  r.ready(); r.run(15); assert.equal(r.sent.length, 2); assert.match(r.sent[1], /^ok x-985/);
});

test('ready for a moment every two minutes is one outage', () => {
  const r = steady();
  r.drop();
  const kinds = new Set();
  r.run(120, { each: step => {
    if (step % 6 === 5) r.ready(); else if (step % 6 === 0 && r.up) r.drop();
    if (step > 15) kinds.add(r.view().verdict.active);
  } });
  assert.deepEqual([...kinds], [true], 'recognised within a few minutes and never toggles');
  assert.equal(r.sent.length, 1);
  assert.equal(r.logs.filter(l => l.event === 'monitor985_incident_started').length, 1);
  assert.equal(get985FailoverStatus(r.db, r.time.wall).active, false, 'the previous rule never took over here');
});

test('an ordinary reconnect every few minutes is not an outage', () => {
  const r = steady();
  r.run(300, { each: step => { if (step % 15 === 0) { r.drop(); r.time.wall += 6 * SEC; r.time.mono += 6 * SEC; r.ready(); } } });
  assert.deepEqual(r.sent, []); assert.deepEqual(r.failover, []);
});

test('short disconnects count for what they lasted, not back to the last byte', () => {
  const r = steady();
  for (let i = 0; i < 15; i += 1) {
    // Heartbeat after 60 s, end of stream after 120 s, back 5 s later.
    for (const [seconds, act] of [[60, () => r.beat()], [60, () => r.drop()], [5, () => r.ready()]]) {
      r.time.wall += seconds * SEC; r.time.mono += seconds * SEC; act(); r.d.tick(); r.round();
    }
  }
  assert.deepEqual(r.sent, []); assert.deepEqual(r.failover, []);
  assert.equal(r.view().verdict.active, false);
  // Down most of the time stays an outage: see the test before this one.
});

test('only REST still works: still an outage, and the text says so', () => {
  const r = steady();
  r.drop();
  r.run(12, { each: step => { if (step % 3 === 0) r.d.restOk(new Set(), null); } });
  assert.equal(r.state(), 'disconnected');
  assert.match(r.item().detail, /定时补查仍可用/);
  assert.equal(r.sent.length, 1);
  assert.equal(r.view().record.sse.lastOkAt, null);
  assert.ok(r.view().record.rest.lastOkAt);
});

test('REST failing alone is missing evidence, not an outage', () => {
  const r = steady();
  r.run(12, { each: step => { if (step % 3 === 0) r.d.restFailed(); } });
  assert.equal(r.state(), 'insufficient'); assert.equal(r.item().status, 'warning');
  assert.deepEqual(r.failover, []);
  r.d.restOk(new Set(), null); assert.equal(r.state(), 'normal');
});

test('clock changes: set back, set forward, and both during an outage', () => {
  const back = steady();
  back.time.wall -= 3 * 60 * MIN;
  assert.equal(back.state(), 'normal', 'the host clock tells how much time really passed');
  assert.equal(get985Detection(back.db, back.time.wall, { boot: 'two', ms: 1 }).verdict.state, 'insufficient', 'without it nothing is claimed');
  back.run(30);
  assert.equal(back.state(), 'normal'); assert.deepEqual(back.sent, []); assert.deepEqual(back.failover, []);

  const forward = steady();
  forward.time.wall += 3 * 60 * MIN;
  forward.run(30);
  assert.equal(forward.state(), 'normal'); assert.deepEqual(forward.sent, []);
  assert.ok(!forward.logs.some(l => l.event === 'monitor985_incident_started'));

  // Before the worker writes again nobody may take the jump for an outage, while a killed worker is still noticed.
  const jump = steady();
  jump.time.wall += 60 * MIN; jump.round();
  assert.equal(jump.state(), 'normal'); assert.deepEqual(jump.failover, []);
  jump.run(4, { alive: false }); assert.equal(jump.view().verdict.active, true);
  assert.equal(Math.round(jump.view().verdict.downMs / MIN), 4);
  jump.boot(); assert.equal(Math.round(jump.view().verdict.downMs / MIN), 4, 'the new process agrees');

  const down = steady();
  down.drop(); down.run(5);
  down.time.wall -= 60 * MIN; down.run(1);
  assert.equal(Math.round(down.view().verdict.downMs / MIN), 6, 'the outage keeps its length');
  down.run(10); assert.equal(down.sent.length, 1);
  down.time.wall += 120 * MIN; down.run(1);
  assert.equal(Math.round(down.view().verdict.downMs / MIN), 17);
  down.ready(); down.run(13); assert.equal(down.sent.length, 2);
});

test('state files: first start, older version in between, damaged entries', () => {
  // First start while the previous version had already recorded an outage.
  const first = rig();
  record985StreamState('disconnected', first.db, BASE - 40 * MIN);
  first.boot();
  assert.equal(first.view().verdict.sinceAt, BASE - 40 * MIN);

  // Rolled back for two days, then forward again: the old record must not become a two-day outage.
  const r = steady();
  for (let i = 0; i < 200; i += 1) {
    r.time.wall += 15 * MIN; r.time.mono += 15 * MIN;
    record985StreamState(i ? 'heartbeat' : 'connected', r.db, r.time.wall);
  }
  assert.equal(r.view().verdict.reason, 'outdated_record');
  assert.equal(r.takeover(), false);
  record985StreamState('disconnected', r.db, r.time.wall);
  r.boot(); r.ready(); r.run(5);
  assert.equal(r.state(), 'normal');

  // Everything the previous version reads is still there and unchanged in shape.
  assert.deepEqual(r.db.prepare('select * from pragma_table_info(?)').all('x_985_stream').map(c => c.name), ['id', 'connected_since_at', 'last_activity_at']);
  assert.equal(get985FailoverStatus(r.db, r.time.wall).active, false);

  for (const value of ['{', 'null', '[]', '{"at":"x"}', '{"at":1,"downs":[1,null,["a",2]],"incident":{"sinceAt":null}}']) {
    r.db.prepare("update x_985_detect set value_json=?").run(value);
    assert.doesNotThrow(() => r.item());
  }
  r.boot(); r.ready(); r.run(1); assert.equal(r.state(), 'normal');
});

function missRig() {
  const r = steady();
  const { db } = r;
  for (const name of ['alice', 'bob', 'carol']) {
    upsertXPipelineAccount({ username: name, name, profileUrl: '', avatar: '', note: '', tags: [] }, db);
    db.prepare('insert into x_985_author_monitoring values(?,?,?)').run(name, new Date(BASE - 1e9).toISOString(), name === 'carol' ? null : new Date(BASE - 1e9).toISOString());
  }
  // x_feed_observations uses the real clock.
  r.saw = (user, id, eventType = 'NEW_TWEET') => {
    upsertXPipelineFeedOnly({ eventType, account: user, displayName: user, createdAt: new Date(r.time.wall).toISOString(), profileUrl: '', remark: '',
      feedItem: { id, username: user, displayName: user, text: 'post', createdAt: new Date(r.time.wall).toISOString(), profileUrl: '', userAvatar: '', tweetUrl: '',
        hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null, origin: 'watch', queryLabel: 'owned-reader / full', translation: null, contentSource: 'owned-reader' } }, db);
    db.prepare('update x_feed_observations set first_seen_at=? where tweet_id=?').run(new Date(r.time.wall).toISOString(), id);
  };
  r.oldest = r.time.wall - 30 * MIN;
  r.rest = (ids = [], from = r.oldest) => { r.d.restOk(new Set(ids), from); r.run(1); };
  return r;
}

test('suspected miss needs a concrete post, a reachable page and two REST checks, and is only shown', () => {
  const r = missRig(), { db, saw, rest } = r;
  const a = idAt(r.time.wall - 5 * MIN), b = idAt(r.time.wall - 6 * MIN), c = idAt(r.time.wall - 7 * MIN), reply = idAt(r.time.wall - 8 * MIN);
  saw('alice', a); saw('carol', c); saw('alice', reply, 'NEW_TWEET_REPLY');
  rest([], r.time.wall); rest([], r.time.wall);
  assert.equal(r.state(), 'normal', 'the REST page does not reach back to the post');
  rest(); assert.equal(r.state(), 'normal', 'one check is not enough');
  r.d.restOk(new Set(), r.oldest); r.d.restOk(new Set(), r.oldest);
  assert.equal(r.state(), 'suspected_miss');
  assert.equal(r.view().record.misses.filter(m => m.checks >= 2).length, 1, 'neither the reply nor an author 985 is not known to watch');
  saw('bob', b);
  for (let i = 0; i < 40; i += 1) rest();
  assert.match(r.item().detail, /疑似漏收 2 条/); assert.equal(r.item().status, 'ok');
  assert.equal(r.view().verdict.active, false); assert.deepEqual(r.sent, []); assert.deepEqual(r.failover, []);
  assert.equal(db.prepare('select count(*) n from x_985_promotions').get().n, 0, 'ownership is untouched');
  assert.ok(!db.prepare("select value_json from x_985_detect where key='misses'").get().value_json.includes('alice'), 'IDs only');
});

test('a suspected miss ends with its evidence', () => {
  const ends = {
    'late delivery, REST failing since': r => { for (const [id, user] of r.ids) record985RawPayload(raw(id, user), r.db, r.time.wall); },
    'REST fails': r => r.d.restFailed(),
    'no REST result for three minutes': r => r.run(3),
    'author switched off': r => r.db.exec("update x_accounts set enabled=0"),
    'author protected or gone': r => r.db.exec("create table x_owned_reader_state(username_key text,reason text); insert into x_owned_reader_state values('alice','account_unavailable'),('bob','account_unavailable')"),
    'post deleted': r => r.db.exec("update x_feed set event_type='DELETE'"),
    'an hour later': r => { for (let i = 0; i < 61; i += 1) r.rest([], r.time.wall); },
    'received': r => { for (const [id] of r.ids) r.d.received('sse', { id, isNew: true, followed: true }); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const r = missRig();
    r.ids = [[idAt(r.time.wall - 5 * MIN), 'alice'], [idAt(r.time.wall - 6 * MIN), 'bob']];
    for (const [id, user] of r.ids) r.saw(user, id);
    r.rest(); r.rest(); assert.equal(r.state(), 'suspected_miss', name);
    end(r);
    assert.notEqual(r.state(), 'suspected_miss', name); assert.equal(r.view().record.misses.length, 0, name);
    assert.deepEqual(r.sent, [], name);
  }
});

test('the check for misses reads the newest rows only', () => {
  const r = missRig();
  const plan = r.db.prepare(`explain query plan ${missCandidatesSql(r.db)}`).all('').map(row => row.detail);
  assert.ok(plan.some(line => /SEARCH x_feed_observations USING INTEGER PRIMARY KEY \(rowid>/.test(line)), plan.join('\n'));
  assert.ok(!plan.some(line => /SCAN .*x_feed_observations/.test(line)), plan.join('\n'));
});

test('a write failure while recording never reaches the caller', () => {
  const r = steady();
  r.db.exec('drop table x_985_detect');
  assert.doesNotThrow(() => { r.d.bytes(); r.d.disconnected(); r.d.connected(); r.d.tick(); r.d.received('sse', { id: '1', isNew: true, followed: true }); r.d.restOk(new Set(), null); });
  assert.equal(r.logs.filter(l => l.event === 'monitor985_detect_write_failed').length, 1, 'logged once a minute');
  assert.equal(r.state(), 'insufficient');
});
