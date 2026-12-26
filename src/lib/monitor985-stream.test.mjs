import assert from 'node:assert/strict';
import test from 'node:test';
import { next985Reconnect, read985Stream } from './monitor985-stream.ts';

const bytes = text => new TextEncoder().encode(text);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const parseBlock = block => ({ event: /^event: (\w+)/m.exec(block)?.[1] ?? 'message', data: block });
async function read(pull, options = {}) {
  const seen = { ready: 0, bytes: 0, messages: [] };
  const body = new ReadableStream({ pull }, { highWaterMark: 0 });
  const result = await read985Stream({ open: async () => new Response(body), parseBlock, onReady: () => { seen.ready += 1; }, onBytes: () => { seen.bytes += 1; },
    onMessage: async (event, data) => { seen.messages.push(data.length); }, silentMs: 200, ...options });
  return { ...result, ...seen };
}
const from = chunks => { const list = [...chunks]; return c => { if (list.length) c.enqueue(bytes(list.shift())); else c.close(); }; };

test('reads messages split anywhere and reports a normal end', async () => {
  const r = await read(from(['event: rea', 'dy\r\n\r', '\nevent: twitter\ndata: 1\n\n: ok\n', '\n']));
  assert.deepEqual([r.error, r.silent, r.ready, r.messages.length], [null, false, 1, 2]);
});

test('gives up without a byte, also while connecting, and says so', async () => {
  let n = 0;
  const quiet = await read(c => { n += 1; if (n === 1) { c.enqueue(bytes('event: ready\n\n')); return; } return new Promise(() => {}); });
  assert.deepEqual([quiet.error, quiet.silent, quiet.ready], ['no_bytes', true, 1]);
  const hanging = await read(null, { open: signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) });
  assert.deepEqual([hanging.error, hanging.silent, hanging.readyMs], ['no_bytes', true, 0]);
  const refused = await read(null, { open: async () => new Response('', { status: 503 }) });
  assert.deepEqual([refused.silent, /HTTP 503/.test(refused.error)], [false, true]);
  const broken = await read(null, { open: async () => { throw new Error('ECONNREFUSED'); } });
  assert.match(broken.error, /ECONNREFUSED/);
});

test('time spent on a post, or with the process held up, is not silence', async () => {
  const chunks = ['event: ready\n\n', 'data: slow\n\n', ': ok\n\n', ': ok\n\n'];
  const slow = await read(from(chunks), { onMessage: async () => { await pause(450); } });
  assert.deepEqual([slow.error, slow.bytes], [null, 4]);
  // The process stands still for longer than the limit while the next bytes are already on their way.
  let n = 0;
  const held = await read(async c => {
    n += 1; if (n > 2) return c.close();
    if (n === 2) { const end = performance.now() + 500; setTimeout(() => c.enqueue(bytes(': ok\n\n')), 100); while (performance.now() < end); return pause(150); }
    c.enqueue(bytes('event: ready\n\n'));
  });
  assert.deepEqual([held.error, held.bytes], [null, 2]);
});

test('a message is measured before it is parsed, whether or not its end came with the last chunk', async () => {
  const part = 'x'.repeat(65_536);
  for (const [last, parsed] of [['x'.repeat(20_000), 0], [`${'x'.repeat(20_000)}\n\n`, 0], [`${'x'.repeat(16_000)}\n\n`, 1]]) {
    const r = await read(from([...Array(15).fill(part), last]));
    assert.equal(r.messages.length, parsed); assert.equal(r.error?.includes('frame_too_large') ?? false, parsed === 0);
  }
  const many = await read(from(Array(40).fill(`${part}\n\n`))); assert.deepEqual([many.error, many.messages.length], [null, 40], 'the limit is per message');
});

test('a long connection keeps nothing per chunk', async () => {
  globalThis.gc ??= (await import('node:v8')).setFlagsFromString('--expose-gc') ?? (await import('node:vm')).runInNewContext('gc');
  const heap = []; const chunk = bytes(': ok\n\n'); let n = 0;
  await read(c => { n += 1; if (n % 40_000 === 0) { globalThis.gc(); heap.push(process.memoryUsage().heapUsed / 2 ** 20); } if (n > 160_000) c.close(); else c.enqueue(chunk); }, { onMessage: async () => {} });
  assert.ok(heap.at(-1) - heap[0] < 3, `${heap.map(v => v.toFixed(1))} MiB`);
});

test('only time with bytes after ready counts as a working connection', async () => {
  let n = 0;
  const quiet = await read(async c => { n += 1; if (n === 1) c.enqueue(bytes('event: ready\n\n')); else { await pause(150); c.close(); } });
  assert.deepEqual([quiet.error, quiet.readyMs], [null, 0]);
  n = 0;
  const good = await read(async c => { n += 1; if (n === 1) c.enqueue(bytes('event: ready\n\n')); else if (n < 4) { await pause(60); c.enqueue(bytes(': ok\n\n')); } else c.close(); });
  assert.ok(good.readyMs >= 110, `${good.readyMs}`);
});

test('waits longer after each failure; a connection that went silent is no success', () => {
  const waits = (result, count = 6) => { let attempt = 0; return Array.from({ length: count }, () => { const next = next985Reconnect(attempt, result, 5000); attempt = next.attempt; return next.delayMs / 1000; }); };
  assert.deepEqual(waits({ readyMs: 0, silent: false }), [5, 10, 20, 40, 60, 60]);
  assert.deepEqual(waits({ readyMs: 181_000, silent: true }), [5, 10, 20, 40, 60, 60]);
  assert.deepEqual(waits({ readyMs: 61_000, silent: false }), [5, 5, 5, 5, 5, 5]);
  assert.equal(next985Reconnect(5000, { readyMs: 0, silent: false }, 90_000).delayMs, 90_000);
});
