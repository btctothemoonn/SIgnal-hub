import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scryptSync } from 'node:crypto';
import { createAdminSessionToken } from './admin-auth.ts';
import { TradeAuth } from './trade-auth.ts';
import { handleTrade, offlineStatus } from './trade-proxy.ts';

const salt = '1234567890abcdef';
const dir = mkdtempSync(join(tmpdir(), 'trade-proxy-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const env = { SIGNAL_HUB_RUNTIME_DIR: dir, ADMIN_PASSWORD: 'login', ADMIN_SESSION_SECRET: 'a'.repeat(32), TRADER_SESSION_SECRET: 'b'.repeat(32),
  TRADER_PIN_HASH: `scrypt$${salt}$${scryptSync('123456', salt, 32).toString('hex')}`, TRADER_INTERNAL_TOKEN: 'c'.repeat(32),
  TRADER_PUBLIC_ORIGIN: 'https://hub.example' };
const auth = new TradeAuth(env);
const admin = createAdminSessionToken(env);
let cookies = `signal_hub_admin=${admin}`;
let csrf = '';
const req = (action, data, origin = 'https://hub.example') => new Request(`https://hub.example/api/trade/${action}`, {
  method: action === 'status' ? 'GET' : 'POST', headers: { cookie: cookies, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' },
  body: action === 'status' ? undefined : JSON.stringify(data ?? {})
});
const calls = [];
const fetcher = async (url, options) => {
  calls.push({ url, options });
  return Response.json(url.endsWith('/status') ? { ...offlineStatus(), fills: [{ id: '1', venue: 'binance', symbol: 'BTC', side: 'buy', price: 100, size: 1, createdAt: 1, fee: null }] }
    : { status: 'filled', warning: 'PROTECTION FAILURE', protectionError: 'PROTECTION FAILURE' });
};
const run = (request, action, extra = {}) => handleTrade(request, action, { auth, env, fetch: fetcher, ...extra });
assert.equal((await run(new Request('https://hub.example/api/trade/status'), 'status')).status, 401);
assert.equal(calls.length, 0);
let response = await run(req('status'), 'status');
assert.equal(response.status, 200);
const status = await response.json();
assert.deepEqual(Object.keys(status).sort(), ['enabled','mode','unlocked','unlockExpiresAt','csrfToken','accounts','limits','logs','error','fills'].sort());
assert.equal(status.fills[0].side, 'buy');
assert.equal(status.unlocked, false);
assert.equal(status.unlockExpiresAt, null);
assert.match(response.headers.get('set-cookie'), /signal_hub_trade_csrf=.*Max-Age=172800/);
assert.equal(response.headers.get('cache-control'), 'private, no-store');
const beforeHoldings = calls.length;
const readonlyOptions = {
  env: { ...env, TRADER_INTERNAL_TOKEN: undefined },
};
const readonly = await (await run(req('status'), 'status', readonlyOptions)).json();
assert.equal(readonly.enabled, false);
assert.equal(readonly.mode, 'readonly');
assert.ok(readonly.error);
assert.equal(readonly.accounts[0].configured, false);
assert.equal(readonly.accounts[0].connected, false);
assert.equal(readonly.accounts[0].availableBalance, null);
assert.equal(readonly.accounts[0].equity, null);
assert.deepEqual(readonly.accounts[0].positions, []);
assert.equal(calls.length, beforeHoldings, 'an unconfigured trader makes no upstream request');
const routeSource = (await import('node:fs')).readFileSync(new URL('../app/api/trade/status/route.ts', import.meta.url), 'utf8');
assert.doesNotMatch(routeSource, /binance-holdings|loadBinanceHoldings/, 'trade status must not wire in Holding credentials or cache');
assert.equal((await run(new Request('https://hub.example/api/trade/status'), 'status', readonlyOptions)).status, 401);
csrf = status.csrfToken;
cookies += `; signal_hub_trade_csrf=${csrf}`;
assert.equal((await run(req('order', {}), 'order')).status, 403);
response = await run(req('unlock', { pin: '123456' }), 'unlock');
assert.equal(response.status, 200);
const setCookies = response.headers.getSetCookie();
assert.equal(setCookies.length, 2);
for (const cookie of setCookies) assert.match(cookie, /Max-Age=172800; HttpOnly; SameSite=Strict; Secure/);
assert.ok(setCookies.some(cookie => cookie.startsWith('signal_hub_trade_csrf=' + csrf + ';')));
const tradeCookie = setCookies.find(cookie => cookie.startsWith('signal_hub_trade=')).split(';')[0];
cookies += '; ' + tradeCookie;
response = await run(req('status'), 'status', { auth: new TradeAuth(env) });
const restored = await response.json();
assert.equal(restored.unlocked, true);
assert.equal(restored.unlockExpiresAt, JSON.parse(Buffer.from(tradeCookie.split('=')[1].split('.')[0], 'base64url')).exp * 1000);
assert.equal(response.headers.has('set-cookie'), false, 'polls do not extend unlock or CSRF cookies');
assert.equal((await run(req('order', {}, 'https://evil.example'), 'order')).status, 403);
const payload = { clientOrderId: 'frontend-request-1', venue: 'binance', symbol: 'BTC', side: 'buy', type: 'market', notional: 100, leverage: 3 };
response = await run(req('order', payload), 'order');
assert.equal(response.status, 200);
assert.equal((await response.json()).protectionError, 'PROTECTION FAILURE');
assert.deepEqual(JSON.parse(calls.at(-1).options.body), payload);
assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer ' + env.TRADER_INTERNAL_TOKEN);
response = await run(req('close-all', { venue: 'hyperliquid' }), 'close-all');
assert.deepEqual(JSON.parse(calls.at(-1).options.body), { venue: 'hyperliquid' });
response = await run(req('order', payload), 'order', { fetch: async () => { throw Error('SECRET key in url'); } });
assert.equal(response.status, 503);
assert.ok(!(await response.text()).includes('SECRET'));
response = await run(req('order', payload), 'order', { fetch: async () => Response.json({ error: 'SECRET' }, { status: 500 }) });
assert.equal(response.status, 502);
assert.ok(!(await response.text()).includes('SECRET'));
response = await run(req('order', payload), 'order', { fetch: async () => Response.json({ error: 'Daily loss limit reached', safe: true }, { status: 409 }) });
assert.deepEqual(await response.json(), { error: 'Daily loss limit reached' });
response = await run(req('status'), 'status', { fetch: async () => { throw Error('SECRET'); } });
assert.equal((await response.json()).enabled, false);
response = await run(req('order', payload), 'order', { env: { ...env, TRADER_URL: 'https://evil.example' } });
assert.equal(response.status, 503);
response = await run(req('order', { value: 'x'.repeat(20000) }), 'order');
assert.equal(response.status, 413);
response = await run(req('lock'), 'lock');
assert.equal(response.status, 200);
assert.match(response.headers.get('set-cookie'), /signal_hub_trade=; Path=\/api\/trade; Max-Age=0/);
assert.equal((await run(req('order', payload), 'order', { auth: new TradeAuth(env) })).status, 403);
for (const action of ['status', 'unlock', 'lock', 'order', 'cancel', 'close-all']) {
  const route = await import(`../app/api/trade/${action}/route.ts`);
  assert.equal(typeof route[action === 'status' ? 'GET' : 'POST'], 'function');
}
console.log('ok - trade proxy contracts, routes, warning passthrough, access control, body bounds, sanitized failures');
