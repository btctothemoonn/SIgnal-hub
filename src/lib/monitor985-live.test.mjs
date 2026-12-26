import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { create985Intake, next985Reconnect, read985Stream, receive985Page } from './monitor985-live.ts';
import { create985Detector, get985Detection, summarize985 } from './x-985-detect.ts';
import { initX985AuditDb, record985RawPayload } from './x-985-audit.ts';
import { getXPipelineFeedItem, initXPipelineDb, upsertXPipelineRealtimeUpdate } from './x-pipeline-store.ts';

const MIN = 60_000;
const BASE = Date.parse('2026-12-25T18:00:00Z');
const idAt = (ms, n = 0) => String((BigInt(ms) - 1288834974657n << 22n) + BigInt(n));
const event = (id, user = 'alice', text = `post ${id}`) => ({ eventType: 'NEW_TWEET', twAccount: user, createdAt: new Date(BASE).toISOString(),
  content: { id, userScreenName: user, text, createdAt: new Date(BASE).toISOString() } });
const settle = async (n = 5) => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function rig(options = {}) {
  const db = options.db ?? new DatabaseSync(':memory:');
  initXPipelineDb(db); initX985AuditDb(db);
  const time = { wall: BASE, mono: 1e6 };
  const clock = { now: () => time.wall, mono: () => time.mono };
  const logs = [], log = (name, data) => logs.push({ name, ...data });
  const detector = create985Detector(db, { ...clock, log });
  detector.connected();
  const following = new Set(['alice', 'bob']);
  const intake = create985Intake({ db, detector, log, ...clock,
    isAllowed: update => following.has(update.account), recordRaw: raw => record985RawPayload(raw, db, time.wall),
    store: update => { options.beforeStore?.(update); upsertXPipelineRealtimeUpdate({ ...update, remark: '985monitor' }, db); },
    enhance: options.enhance ?? (async update => update), limit: options.limit, itemTimeoutMs: options.itemTimeoutMs, retryMs: options.retryMs });
  const pass = ms => { time.wall += ms; time.mono += ms; };
  const live = minutes => { for (let i = 0; i < minutes; i += 1) { pass(MIN); detector.bytes(); } };
  const view = () => { intake.report(); detector.tick(); const { record, verdict } = get985Detection(db, time.wall); return { record, verdict, item: summarize985(record, verdict, time.wall) }; };
  return { db, time, logs, detector, following, intake, pass, live, view };
}

test('a stuck translation blocks neither reading nor storing', async () => {
  const r = rig({ enhance: () => new Promise(() => {}) });
  const encoder = new TextEncoder();
  let push;
  const body = new ReadableStream({ start(c) { push = text => c.enqueue(encoder.encode(text)); push.close = () => c.close(); } });
  const seen = [];
  const reading = read985Stream({ open: async () => new Response(body), detector: r.detector,
    parseBlock: block => ({ event: /event: (\w+)/.exec(block)[1], data: /data: (.*)/.exec(block)[1] }),
    onMessage: (_, data) => seen.push(r.intake.receive(JSON.parse(data), 'sse').accepted) });
  push('event: ready\ndata: {}\n\n');
  for (let i = 0; i < 20; i += 1) { push(`event: twitter\ndata: ${JSON.stringify(event(idAt(BASE, i)))}\n\n`); await settle(2); }
  assert.deepEqual(seen, Array(20).fill(true));
  assert.equal(r.db.prepare('select count(*) n from x_feed').get().n, 20, 'originals are visible at once');
  r.live(4);
  const { verdict, item } = r.view();
  assert.equal(verdict.state, 'local_backlog'); assert.equal(verdict.reason, 'slow');
  assert.equal(verdict.active, false, 'a local backlog is not a 985 outage and starts no takeover');
  assert.equal(item.meta.pushMuted, true, 'late translations are shown, not pushed');
  assert.match(item.detail, /20 条在等翻译/);
  push.close();
  assert.equal((await reading).error, null);
});

test('one stuck item is given up after the limit and the rest go on', async () => {
  const stuck = idAt(BASE, 1);
  const r = rig({ itemTimeoutMs: 20, enhance: update => update.feedItem.id === stuck ? new Promise(() => {}) : Promise.resolve({ ...update, feedItem: { ...update.feedItem, views: 7 } }) });
  r.intake.receive(event(stuck), 'sse'); r.intake.receive(event(idAt(BASE, 2)), 'sse');
  await r.intake.idle();
  assert.equal(r.intake.size(), 0);
  assert.equal(getXPipelineFeedItem(idAt(BASE, 2), r.db).views, 7);
  assert.ok(getXPipelineFeedItem(stuck, r.db));
  assert.ok(r.logs.some(l => l.name === 'monitor985_enhance_timeout'));
});

test('full queue: every post is stored, the overflow is reported and clears', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const r = rig({ limit: 5, enhance: async update => { await gate; return update; } });
  for (let i = 0; i < 40; i += 1) r.intake.receive(event(idAt(BASE, i)), 'sse');
  assert.equal(r.intake.size(), 5);
  assert.equal(r.db.prepare('select count(*) n from x_feed').get().n, 40);
  let { verdict, item, record } = r.view();
  assert.equal(verdict.reason, 'queue_full'); assert.equal(item.status, 'error'); assert.ok(!item.meta.pushMuted);
  assert.equal(record.queue.overflows, 35); assert.equal(record.queue.unstored.length, 0);
  assert.equal(r.logs.filter(l => l.name === 'monitor985_queue_full').length, 1);
  release(); await r.intake.idle();
  r.live(11);
  assert.equal(r.view().verdict.state, 'normal');
});

test('database write failures: reading goes on, posts are retried, IDs survive a restart', async () => {
  let broken = true;
  const r = rig({ retryMs: 1, limit: 3, beforeStore: () => { if (broken) throw new Error('database is locked'); } });
  const ids = [0, 1, 2, 3].map(n => idAt(BASE, n));
  for (const id of ids) assert.equal(r.intake.receive(event(id), 'sse').accepted, false);
  await settle();
  let { verdict, item, record } = r.view();
  assert.equal(verdict.reason, 'store_failed'); assert.equal(item.status, 'error'); assert.equal(verdict.active, false);
  assert.deepEqual(record.queue.unstored.map(u => u.id).sort(), ids, 'also the one that no longer fits in memory');
  // Killed now: the next process still knows which posts are missing.
  const next = create985Detector(r.db, { now: () => r.time.wall, mono: () => r.time.mono });
  next.queue({ size: 0, limit: 3, oldestAt: null, overflows: 0, overflowAt: null, waiting: [] });
  assert.equal(next.record().queue.unstored.length, 4);
  // Database back: retries store three, the REST page brings the fourth.
  broken = false; r.pass(MIN); r.intake.receive(event(ids[3]), 'rest'); await settle(20);
  r.pass(MIN); r.intake.receive(event(ids[0]), 'rest'); await settle(20);
  await new Promise(resolve => setTimeout(resolve, 80)); await r.intake.idle();
  assert.equal(r.db.prepare('select count(*) n from x_feed').get().n, 4);
  r.detector.bytes();
  assert.equal(r.view().record.queue.unstored.length, 0);
});

test('a locked database blocks reading once, not once per post', async () => {
  let locked = true, attempts = 0;
  const r = rig({ beforeStore: () => { if (locked) { attempts += 1; r.pass(5_000); throw new Error('database is locked'); } } });
  const ids = Array.from({ length: 30 }, (_, n) => idAt(BASE, n));
  const started = r.time.mono;
  receive985Page({ events: ids.map(id => event(id)) }, r.intake, r.detector);
  assert.equal(attempts, 1); assert.equal(r.time.mono - started, 5_000);
  assert.equal(r.view().record.queue.unstored.length, 30);
  locked = false; r.pass(6_000);
  r.intake.receive(event(idAt(BASE, 99)), 'sse');
  await new Promise(resolve => setTimeout(resolve, 100)); await r.intake.idle();
  assert.equal(r.db.prepare('select count(*) n from x_feed').get().n, 31);
  assert.equal(r.db.prepare('select count(*) n from x_985_raw_observations').get().n, 31, 'receipts are caught up as well');
});

test('unfollowed while waiting: nothing is written afterwards and nothing is reported missing', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const r = rig({ enhance: async update => { await gate; return { ...update, feedItem: { ...update.feedItem, views: 9 } }; } });
  const id = idAt(BASE);
  r.intake.receive(event(id), 'sse'); r.following.delete('alice'); release(); await r.intake.idle();
  assert.equal(getXPipelineFeedItem(id, r.db).views, 0);
});

test('stream and REST are counted apart, each post once, new posts before repeats', async () => {
  const order = [];
  let release; const gate = new Promise(resolve => { release = resolve; });
  const r = rig({ enhance: async update => { order.push(update.feedItem.id); await gate; return update; } });
  const [a, b, c] = [1, 2, 3].map(n => idAt(BASE, n));
  r.intake.receive(event(a), 'sse');
  const page = receive985Page({ events: [event(b), event(a), event(idAt(BASE, 9), 'stranger')] }, r.intake, r.detector);
  assert.deepEqual(page, { fetched: 3, accepted: 2, ignored: 1 });
  r.intake.receive(event(a), 'rest'); r.intake.receive(event(c), 'sse');
  release(); await r.intake.idle();
  const { sse, rest } = r.view().record;
  assert.deepEqual([sse.newPosts, rest.newPosts, sse.lastNewId, rest.lastNewId], [2, 1, c, b]);
  assert.deepEqual([sse.lastStoredId, rest.lastStoredId], [c, b]);
  assert.throws(() => receive985Page({ error: 'x' }, r.intake, r.detector), /no events/);
  // A repeat of a known post does not go ahead of a new one.
  order.length = 0;
  receive985Page({ events: [event(b), event(a)] }, r.intake, r.detector); r.intake.receive(event(idAt(BASE, 20)), 'sse');
  await r.intake.idle();
  assert.equal(order[1], idAt(BASE, 20));
});

const stream = () => { const calls = []; return { calls, detector: { connected: () => calls.push('connected'), disconnected: () => calls.push('disconnected'), bytes: () => calls.push('bytes') } }; };
const parseBlock = block => ({ event: block.startsWith('event: ready') ? 'ready' : 'message', data: '' });

test('no byte for the limit ends the connection, before and after ready', async () => {
  for (const open of [
    async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: ready\n\n')); } })),
    signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  ]) {
    const s = stream();
    const result = await read985Stream({ open, detector: s.detector, parseBlock, onMessage() {}, silentMs: 40 });
    assert.equal(result.error, 'no_bytes'); assert.equal(result.silent, true);
    assert.equal(s.calls.at(-1), 'disconnected');
  }
});

test('heartbeats keep a quiet connection open, and split chunks are joined', async () => {
  const s = stream(); let n = 0; const messages = [];
  const result = await read985Stream({ detector: s.detector, silentMs: 120, onMessage: name => messages.push(name),
    parseBlock, open: async () => new Response(new ReadableStream({ async pull(c) {
      await new Promise(resolve => setTimeout(resolve, 30));
      n += 1; if (n > 12) return c.close();
      c.enqueue(new TextEncoder().encode(n === 1 ? 'event: re' : n === 2 ? 'ady\r\n\r' : n === 3 ? '\n' : ': beat\n\n'));
    } })) });
  assert.equal(result.error, null); assert.equal(result.silent, false);
  assert.equal(s.calls.filter(c => c === 'connected').length, 1);
  assert.equal(messages.length, 9);
});

test('reconnects back off and never run faster than configured', () => {
  let attempt = 0; const waits = [];
  for (let i = 0; i < 7; i += 1) { const next = next985Reconnect(attempt, 0, 5000, () => 0); attempt = next.attempt; waits.push(next.delayMs / 1000); }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60, 60]);
  assert.deepEqual(next985Reconnect(6, 5_000, 5000, () => 0).delayMs, 60_000, 'a brief ready does not reset it');
  assert.deepEqual(next985Reconnect(6, 60_000, 5000, () => 0).delayMs, 5_000);
  assert.equal(next985Reconnect(0, 0, 90_000, () => 0).delayMs, 90_000);
  assert.equal(next985Reconnect(0, 0, 5000, () => 1).delayMs, 6_000);
});
