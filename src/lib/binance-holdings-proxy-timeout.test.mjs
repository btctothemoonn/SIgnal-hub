import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('./binance-holdings.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));

async function exercise(stage, outcome = 'timeout') {
  const sockets = [], timers = new Map();
  let response, request;
  class Socket extends EventEmitter {
    destroyed = false;
    write() {
      if (stage !== 'connect-head') queueMicrotask(() => this.emit('data', Buffer.from('HTTP/1.1 200 OK\r\n\r\n')));
    }
    destroy() {
      if (!this.destroyed) { this.destroyed = true; queueMicrotask(() => this.emit('close')); }
      return this;
    }
  }
  class Agent { destroy() {} }
  const mocks = {
    'node:net': { Socket, connect: () => {
      const socket = new Socket(); sockets.push(socket);
      if (stage !== 'connecting') queueMicrotask(() => socket.emit('connect'));
      return socket;
    } },
    'node:tls': { connect: () => {
      const socket = new Socket(); sockets.push(socket);
      if (stage !== 'tls') queueMicrotask(() => socket.emit('secureConnect'));
      return socket;
    } },
    'node:https': { Agent, request: (url, options, callback) => {
      request = new Socket();
      request.end = () => options.agent.createConnection({ host: url.hostname }, (error) => {
        if (error) { request.emit('error', error); return; }
        response = new Socket(); response.statusCode = 200; response.statusMessage = 'OK';
        callback(response);
        response.emit('data', Buffer.from('{}'));
        if (outcome === 'success') response.emit('end');
        if (outcome === 'aborted') response.emit('aborted');
      });
      return request;
    } },
  };
  const exports = {};
  vm.runInNewContext(compiled + '\nexports.proxyRequest = requestViaHttpProxy;', {
    exports, require: name => mocks[name] ?? require(name), process, Buffer, URL, Response,
    setTimeout: (callback, delay) => { const timer = {}; timers.set(timer, { callback, delay }); return timer; },
    clearTimeout: timer => timers.delete(timer),
  });
  const pending = exports.proxyRequest({ url: 'https://offline.invalid/public', headers: {}, proxyUrl: 'http://proxy.invalid:8080' });
  // Attach rejection handling before advancing the synthetic network lifecycle.
  const result = pending.then(value => ({ value }), error => ({ error }));
  await tick(); await tick();
  if (outcome === 'timeout') {
    assert.equal(timers.size, 1, `${stage}: an absolute deadline must exist before socket assignment`);
    const deadline = [...timers.values()][0];
    assert.equal(deadline.delay, 15000);
    // Incoming activity must not reset or replace the original deadline.
    response?.emit('data', Buffer.from(' '));
    assert.equal([...timers.values()][0], deadline);
    deadline.callback();
  }
  const settled = await Promise.race([result, new Promise(resolve => setTimeout(() => resolve({ hung: true }), 100))]);
  assert.equal(settled.hung, undefined, `${stage}: promise must settle`);
  if (outcome === 'success') assert.equal(await settled.value.text(), '{}');
  else assert.match(settled.error?.message ?? '', outcome === 'aborted' ? /aborted/i : /timed out/i);
  await tick();
  assert.equal(timers.size, 0, `${stage}: deadline cleared`);
  assert.ok(sockets.every(socket => socket.destroyed), `${stage}: TCP and TLS sockets closed`);
  assert.ok(request.destroyed, `${stage}: request released`);
}

for (const stage of ['connecting', 'connect-head', 'tls', 'response']) await exercise(stage);
await exercise('response', 'success');
await exercise('response', 'aborted');
console.log('Binance proxy absolute deadline and socket cleanup passed (offline)');
