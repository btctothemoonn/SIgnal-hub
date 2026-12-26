import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { create985Intake, next985Reconnect, read985Stream, receive985Page } from './monitor985-live.ts';
import { create985Detector, get985Detection, summarize985 } from './x-985-detect.ts';
import { initX985AuditDb, record985RawPayload } from './x-985-audit.ts';
import { getXPipelineFeedItem, initXPipelineDb, setXPipelineFeedTranslation, upsertXPipelineRealtimeUpdate } from './x-pipeline-store.ts';

const MIN = 60_000;
const BASE = Date.parse('2026-12-25T18:00:00Z');
const idAt = (ms, n = 0) => String((BigInt(ms) - 1288834974657n << 22n) + BigInt(n));
const event = (id, user = 'alice', text = `post ${id}`) => ({ eventType: 'NEW_TWEET', twAccount: user, createdAt: new Date(BASE).toISOString(),
  content: { id, userScreenName: user, text, createdAt: new Date(BASE).toISOString() } });
const settle = async (n = 5) => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setImmediate(resolve)); };

const root = mkdtempSync(join(tmpdir(), 'x985-live-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
let files = 0;
/** A database that can refuse new posts, and an intake process that can be killed and started again. */
function rig(options = {}) {
  const spoolPath = options.spoolPath ?? join(root, `unstored-${files += 1}.jsonl`);
  const db = options.db ?? new DatabaseSync(':memory:');
  initXPipelineDb(db); initX985AuditDb(db);
  const time = { wall: options.wall ?? BASE, mono: 1e6 };
  const clock = { now: () => time.wall, mono: () => time.mono };
  const logs = [], log = (name, data) => logs.push({ name, ...data });
  const following = new Set(['alice', 'bob']);
  const r = { db, time, logs, following, spoolPath, refuse: message => { r.refused = message; } };
  r.boot = (start = true) => {
    r.detector = create985Detector(db, { ...clock, log });
    r.detector.connected();
    r.intake = create985Intake({ db, detector: r.detector, log, ...clock, spoolPath,
      isAllowed: update => following.has(update.account), recordRaw: raw => record985RawPayload(raw, db, time.wall),
      store: update => { if (r.refused) { r.attempts = (r.attempts ?? 0) + 1; throw new Error(r.refused); } upsertXPipelineRealtimeUpdate({ ...update, remark: '985monitor' }, db); },
      enhance: item => (options.enhance ?? (async () => true))(item, r), limit: options.limit, itemTimeoutMs: options.itemTimeoutMs, retryMs: options.retryMs ?? 1 });
    if (start) r.intake.start();
  };
  r.boot();
  r.pass = ms => { time.wall += ms; time.mono += ms; };
  r.live = minutes => { for (let i = 0; i < minutes; i += 1) { r.pass(MIN); r.detector.bytes(); } };
  r.view = () => { r.intake.report(); r.detector.tick(); const { record, verdict } = get985Detection(db, time.wall); return { record, verdict, item: summarize985(record, verdict, time.wall) }; };
  r.count = (table = 'x_feed') => db.prepare(`select count(*) n from ${table}`).get().n;
  r.until = async check => { for (let i = 0; i < 400 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check(), String(check)); };
  return r;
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
  assert.equal(r.count(), 20, 'originals are visible at once');
  r.live(4);
  const { verdict, item } = r.view();
  assert.equal(verdict.state, 'local_backlog'); assert.equal(verdict.reason, 'slow');
  assert.equal(verdict.active, false, 'a local backlog is not a 985 outage and starts no takeover');
  assert.equal(item.meta.pushMuted, true, 'late translations are shown, not pushed');
  assert.match(item.detail, /20 条在等翻译/);
  push.close();
  assert.equal((await reading).error, null);
});

test('one stuck item waits for its next turn and the rest go on', async () => {
  const stuck = idAt(BASE, 9), done = [];
  let hang = true;
  const r = rig({ itemTimeoutMs: 20, enhance: item => item.id === stuck && hang ? new Promise(() => {}) : (done.push(item.id), Promise.resolve(true)) });
  r.intake.receive(event(idAt(BASE, 2)), 'sse'); r.intake.receive(event(stuck), 'sse');
  await r.intake.idle();
  assert.deepEqual(done, [idAt(BASE, 2)]);
  assert.ok(r.logs.some(l => l.name === 'monitor985_enhance_timeout'));
  hang = false; r.pass(2 * MIN); r.intake.start(); await r.intake.idle();
  assert.deepEqual(done, [idAt(BASE, 2), stuck]); assert.equal(r.count('x_985_pending'), 0);
});

test('many waiting posts: all are stored, the backlog is reported, none is dropped, also across a restart', async () => {
  const hang = () => new Promise(() => {});
  let work = hang;
  const done = new Set();
  const r = rig({ limit: 200, enhance: item => work(item) });
  const first = idAt(BASE, 0);
  r.intake.receive(event(first), 'sse');
  for (let i = 1; i <= 501; i += 1) r.intake.receive(event(idAt(BASE, i)), 'sse');
  assert.equal(r.count(), 502);
  const { verdict, item } = r.view();
  assert.equal(verdict.reason, 'queue_full'); assert.equal(item.status, 'error'); assert.ok(!item.meta.pushMuted); assert.match(item.detail, /502 条/);
  // Killed: a new process with nothing in memory.
  work = async post => { done.add(post.id); return true; };
  r.boot(); await r.intake.idle();
  assert.equal(done.size, 502); assert.ok(done.has(first));
  r.live(1); assert.equal(r.view().verdict.state, 'normal');
});

test('an unfinished or failed translation is tried again by ID, and given up after a day', async () => {
  let tries = 0;
  const r = rig({ enhance: async () => { tries += 1; if (tries % 2) throw new Error('refused'); return false; } });
  r.intake.receive(event(idAt(BASE)), 'sse'); await r.intake.idle();
  assert.equal(tries, 1); assert.equal(r.count('x_985_pending'), 1);
  for (let i = 0; i < 60; i += 1) { r.pass(31 * MIN); r.intake.start(); await r.intake.idle(); }
  assert.ok(tries > 40); assert.equal(r.count('x_985_pending'), 0);
  assert.equal(r.logs.filter(l => l.name === 'monitor985_enhance_given_up').length, 1);
});

test('refused posts survive a kill with their text and are written by the next process', async () => {
  const r = rig({ retryMs: 60_000 });
  r.refuse('constraint failed');
  const ids = Array.from({ length: 205 }, (_, n) => idAt(BASE, n));
  for (const id of ids) assert.equal(r.intake.receive(event(id), 'sse').accepted, false);
  let { verdict, item, record } = r.view();
  assert.equal(verdict.reason, 'store_failed'); assert.equal(item.status, 'error'); assert.equal(verdict.active, false);
  assert.equal(record.queue.unstored, 205); assert.match(item.detail, /205 条没写进数据库，原文已存本机文件/);
  assert.equal(statSync(r.spoolPath).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(r.db.prepare('select * from x_985_detect').all()).includes('post '), 'no text in the detection table');
  // Killed, and killed again while the database still refuses. 985 never sends these posts again.
  r.boot(); assert.equal(r.view().record.queue.unstored, 205);
  r.refuse(null); r.boot();
  await r.until(() => r.count() === 205); await r.intake.idle();
  assert.equal(r.count('x_985_raw_observations'), 205); assert.ok(!existsSync(r.spoolPath));
  assert.equal(getXPipelineFeedItem(ids[7], r.db).text, `post ${ids[7]}`);
  r.live(1); ({ verdict } = r.view()); assert.equal(verdict.state, 'normal');
});

test('the same process writes refused posts by itself; one that stays refused holds up nothing', async () => {
  const r = rig();
  const bad = idAt(BASE, 1);
  r.db.exec(`create trigger no before insert on x_feed when new.id='${bad}' begin select raise(fail,'test'); end`);
  r.refuse('disk I/O error');
  for (let i = 1; i <= 4; i += 1) r.intake.receive(event(idAt(BASE, i)), 'sse');
  r.refuse(null);
  await r.until(() => r.count() === 3);
  assert.equal(r.view().record.queue.unstored, 1);
  r.db.exec('drop trigger no');
  r.boot(); assert.equal(r.count(), 4);
});

test('an edited copy that arrives while the first one waits is written after it', async () => {
  const r = rig({ retryMs: 60_000 }), id = idAt(BASE);
  r.refuse('x'); r.intake.receive(event(id, 'alice', 'first text'), 'sse');
  r.refuse(null); r.intake.receive(event(id, 'alice', 'second text'), 'sse');
  r.boot(); assert.equal(getXPipelineFeedItem(id, r.db).text, 'second text');
});

test('an old file never overwrites what the database has meanwhile', async () => {
  const r = rig({ retryMs: 60_000 }), id = idAt(BASE);
  r.refuse('x'); r.intake.receive(event(id, 'alice', 'old text'), 'sse'); r.refuse(null);
  upsertXPipelineRealtimeUpdate({ eventType: 'NEW_TWEET', account: 'alice', displayName: 'a', createdAt: new Date(BASE).toISOString(), profileUrl: '', remark: '',
    feedItem: { id, username: 'alice', displayName: 'a', text: 'newer text', createdAt: new Date(BASE).toISOString(), profileUrl: '', userAvatar: '', tweetUrl: '', hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null, origin: 'watch', queryLabel: 'owned-reader / full', translation: null } }, r.db);
  r.db.prepare('update x_feed set updated_at=?').run(new Date(BASE + MIN).toISOString());
  r.boot();
  assert.equal(getXPipelineFeedItem(id, r.db).text, 'newer text'); assert.ok(!existsSync(r.spoolPath));
});

test('what cannot be kept is counted, not called a retry', async () => {
  // The file cannot be written either (its directory is gone), then the process ends.
  const r = rig({ spoolPath: join(root, 'missing', 'x.jsonl'), retryMs: 60_000 });
  r.refuse('disk full');
  for (let i = 0; i < 3; i += 1) r.intake.receive(event(idAt(BASE, i)), 'sse');
  r.intake.close(); r.boot();
  let { verdict, item } = r.view();
  assert.equal(verdict.reason, 'lost'); assert.match(item.detail, /3 条已收到但没能保存，无法自动补回/); assert.doesNotMatch(item.detail, /重试/);
  assert.equal(item.meta.lost, 3);
  // The page brings one of them after all.
  r.refuse(null); r.intake.receive(event(idAt(BASE, 1)), 'rest');
  assert.equal(r.view().item.meta.lost, 2);
  // A line cut off by a crash is skipped and the rest is kept.
  const cut = rig({ retryMs: 60_000 }); cut.refuse('x');
  cut.intake.receive(event(idAt(BASE, 1)), 'sse'); appendFileSync(cut.spoolPath, '{"id":"12'); cut.intake.receive(event(idAt(BASE, 2)), 'sse');
  assert.equal(readFileSync(cut.spoolPath, 'utf8').split('\n').filter(Boolean).length, 3);
  cut.refuse(null); cut.boot(); assert.equal(cut.count(), 2); assert.ok(cut.logs.some(l => l.name === 'monitor985_spool_damaged'));
  assert.equal(cut.view().item.meta.lost, 1, 'the cut-off line was a post');
});

test('hours of refusals: repeats with other counts take no room, and a stop before the authors are known drops nothing', () => {
  const r = rig({ retryMs: 60_000 }), id = idAt(BASE);
  r.refuse('x');
  for (let likes = 0; likes < 300; likes += 1) { const e = event(id); e.content.favoriteCount = likes; r.intake.receive(e, 'rest'); }
  assert.equal(readFileSync(r.spoolPath, 'utf8').split('\n').filter(Boolean).length, 1);
  r.following.clear(); r.boot(false); r.intake.close();
  r.following.add('alice'); r.refuse(null); r.boot(); assert.equal(r.count(), 1);
});

test('shutdown writes what it can', () => {
  const r = rig({ retryMs: 60_000 });
  r.refuse('x'); r.intake.receive(event(idAt(BASE)), 'sse'); r.refuse(null);
  r.intake.close(); assert.equal(r.count(), 1);
});

test('a locked database costs one wait, not one per post, chunk or record', () => {
  const path = join(root, 'locked.sqlite');
  const db = new DatabaseSync(path); db.exec('pragma journal_mode=wal; pragma busy_timeout=50');
  const r = rig({ db });
  const stored = idAt(BASE, 500); r.intake.receive(event(stored), 'sse');
  const other = new DatabaseSync(path); other.exec('begin immediate');
  const started = performance.now();
  receive985Page({ events: [event(stored), ...Array.from({ length: 30 }, (_, n) => event(idAt(BASE, n)))] }, r.intake, r.detector);
  for (let i = 0; i < 30; i += 1) { r.time.mono += 100; r.detector.bytes(); }
  assert.ok(performance.now() - started < 300, `${performance.now() - started} ms`);
  other.exec('rollback'); r.pass(6_000);
  assert.equal(r.view().record.queue.unstored, 30, 'the post that is stored already is not among them');
  r.boot(); assert.equal(r.count(), 31); assert.equal(r.count('x_985_raw_observations'), 31);
  other.close(); db.close();
});

test('unfollowed while waiting: nothing more is done and nothing is reported missing', async () => {
  let calls = 0;
  const r = rig({ retryMs: 60_000, enhance: async () => { calls += 1; return true; } });
  r.refuse('x'); r.intake.receive(event(idAt(BASE)), 'sse'); r.following.delete('alice'); r.refuse(null);
  r.boot(); await r.intake.idle();
  assert.equal(calls, 0); assert.equal(r.count(), 0); assert.equal(r.view().verdict.state, 'normal');
});

test('stream and REST are counted apart, each post once; what cannot be read is no event', async () => {
  const order = [];
  const r = rig({ enhance: async item => { order.push(item.id); return true; } });
  const [a, b, c] = [1, 2, 3].map(n => idAt(BASE, n));
  r.intake.receive(event(a), 'sse');
  const page = receive985Page({ events: [event(b), event(a), event(idAt(BASE, 9), 'stranger')] }, r.intake, r.detector);
  assert.deepEqual(page, { fetched: 3, accepted: 2, ignored: 1 });
  r.intake.receive(event(a), 'rest'); r.intake.receive(event(c), 'sse');
  await r.intake.idle();
  const { sse, rest } = r.view().record;
  assert.deepEqual([sse.newPosts, rest.newPosts, sse.lastNewId, rest.lastNewId], [2, 1, c, b]);
  assert.deepEqual([sse.lastStoredId, rest.lastStoredId], [c, b]);
  assert.throws(() => receive985Page({ error: 'x' }, r.intake, r.detector), /no events/);
  // Repeats of stored posts are not worked on again.
  const worked = order.length; receive985Page({ events: [event(b), event(a)] }, r.intake, r.detector); await r.intake.idle();
  assert.equal(order.length, worked);
  for (const channel of ['sse', 'rest']) {
    const before = r.view().record[channel].lastEventAt;
    for (const bad of [{ content: { id: 'bad-id' } }, { content: { id: a } }, {}, null, 'x']) { r.pass(MIN); r.intake.receive(bad, channel); }
    r.pass(MIN); assert.equal(r.view().record[channel].lastEventAt, before, channel);
  }
});

test('a cut-off copy keeps the full text and its translation; real changes still arrive', () => {
  const path = join(root, 'cut.sqlite');
  const db = new DatabaseSync(path), other = new DatabaseSync(path);
  const r = rig({ db }), id = idAt(BASE);
  const full = 'A new policy has just been announced in China';
  const note = { provider: 'test', sourceLanguage: 'en', targetLanguage: 'zh-CN', text: '中国刚刚宣布了一项新政策' };
  const get = () => { const { text, translation } = getXPipelineFeedItem(id, other); return [text, translation?.text ?? null]; };
  r.intake.receive(event(id, 'alice', full), 'sse');
  assert.ok(setXPipelineFeedTranslation(id, note, other));
  for (const copy of [full, 'A new policy has just...', 'A new policy has just…', 'A new policy has just... https://t.co/abc']) for (const channel of ['sse', 'rest']) {
    r.intake.receive(event(id, 'alice', copy), channel); assert.deepEqual(get(), [full, note.text], copy);
  }
  const { first_source: source, n } = db.prepare('select first_source,count(*) n from x_feed').get(); assert.deepEqual([source, n], ['monitor985', 1]);
  // Cut off first, full afterwards; a real change; a changed text that is itself cut off.
  const late = idAt(BASE, 5); r.intake.receive(event(late, 'alice', 'Something long that...'), 'sse'); r.intake.receive(event(late, 'alice', 'Something long that ends'), 'sse');
  assert.equal(getXPipelineFeedItem(late, db).text, 'Something long that ends');
  for (const text of ['A corrected policy text', 'Another beginning of the text...']) { r.intake.receive(event(id, 'alice', text), 'sse'); assert.deepEqual(get(), [text, null]); }
  // The same for a quoted post.
  const quoting = idAt(BASE, 6), quote = (n, text) => { const e = event(n, 'alice', 'look'); e.content.quotedStatus = { id: '77', userScreenName: 'zed', text }; return e; };
  r.intake.receive(quote(quoting, 'The whole quoted text'), 'sse'); r.intake.receive(quote(quoting, 'The whole...'), 'rest'); r.intake.receive(quote(idAt(BASE, 7), 'The whole...'), 'sse');
  for (const n of [quoting, idAt(BASE, 7)]) assert.equal(getXPipelineFeedItem(n, db).quotedTweet.text, 'The whole quoted text');
  other.close(); db.close();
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
  const held = (readyMs, silent = false) => ({ readyMs, silent });
  let attempt = 0; const waits = [];
  for (let i = 0; i < 7; i += 1) { const next = next985Reconnect(attempt, held(0), 5000, () => 0); attempt = next.attempt; waits.push(next.delayMs / 1000); }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60, 60]);
  assert.deepEqual(next985Reconnect(6, held(5_000), 5000, () => 0).delayMs, 60_000, 'a brief ready does not reset it');
  assert.deepEqual(next985Reconnect(6, held(60_000), 5000, () => 0).delayMs, 5_000);
  // Ready, then silent until given up, again and again.
  attempt = 0; waits.length = 0;
  for (let i = 0; i < 6; i += 1) { const next = next985Reconnect(attempt, held(180_000, true), 5000, () => 0); attempt = next.attempt; waits.push(next.delayMs / 1000); }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60]);
  assert.equal(next985Reconnect(0, held(0), 90_000, () => 0).delayMs, 90_000);
  assert.equal(next985Reconnect(0, held(0), 5000, () => 1).delayMs, 6_000);
});

test('a long connection does not grow in memory, and a frame without an end is refused', async () => {
  setFlagsFromString('--expose-gc'); const gc = runInNewContext('gc');
  const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  const chunk = new TextEncoder().encode(': ok\n\n'); let n = 0, first = 0, last = 0;
  const reader = { read: async () => { n += 1; if (n === 10_000) first = heap(); if (n === 60_000) { last = heap(); return { done: true }; } return { value: chunk, done: false }; }, cancel: async () => {} };
  const s = { connected() {}, disconnected() {}, bytes() {} };
  await read985Stream({ open: async () => ({ ok: true, body: { getReader: () => reader } }), detector: s, parseBlock, onMessage() {} });
  assert.ok(last - first < 4 * 2 ** 20, `${last - first} bytes for 50000 chunks`);

  let sent = 0;
  const endless = new Response(new ReadableStream({ pull(c) { sent += 1; c.enqueue(new Uint8Array(1000).fill(65)); } }));
  const result = await read985Stream({ open: async () => endless, detector: s, parseBlock, onMessage() {}, maxFrame: 20_000 });
  assert.match(result.error, /frame_too_large/); assert.equal(result.silent, false); assert.ok(sent < 40);
});
