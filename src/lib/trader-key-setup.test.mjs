import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdminSessionToken } from './admin-auth.ts';
import { handleKeySetup } from './trader-key-setup.ts';

const env = { ADMIN_PASSWORD: 'x', ADMIN_SESSION_SECRET: 'a'.repeat(32), TRADER_KEY_SETUP_ENABLED: 'true' };
const admin = createAdminSessionToken(env, Date.now());
const key = 'K'.repeat(64), secret = 'S'.repeat(64);
const req = (body, { origin = 'https://hub.example', cookie = `signal_hub_admin=${admin}` } = {}) =>
  new Request('http://127.0.0.1:3000/api/trade/key-setup', { method: 'POST',
    headers: { host: 'hub.example', origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const good = { apiKey: key, apiSecret: secret, pin: '123456' };
const fake = restrictions => async url => {
  assert.ok(url.includes('signature='));
  if (url.includes('/fapi/v2/balance')) return Response.json([{ asset: 'USDT', balance: '100', availableBalance: '90' }]);
  if (url.includes('apiRestrictions')) return Response.json({ ipRestrict: true, enableFutures: true, enableWithdrawals: false, ...restrictions });
  if (url.includes('positionSide/dual')) return Response.json({ dualSidePosition: false });
  throw new Error(url);
};
const dir = () => join(mkdtempSync(join(tmpdir(), 'tks-')), 'setup.json');

await assert.rejects(handleKeySetup(req(good), { env: { ...env, TRADER_KEY_SETUP_ENABLED: '' }, fetch: fake(), file: dir() }), { status: 404 });
await assert.rejects(handleKeySetup(req(good, { cookie: '' }), { env, fetch: fake(), file: dir() }), { status: 401 });
await assert.rejects(handleKeySetup(req(good, { origin: 'https://evil.example' }), { env, fetch: fake(), file: dir() }), { status: 403 });
await assert.rejects(handleKeySetup(req({ ...good, pin: '12' }), { env, fetch: fake(), file: dir() }), /PIN/);
await assert.rejects(handleKeySetup(req(good), { env, fetch: fake({ enableWithdrawals: true }), file: dir() }), /提现/);
await assert.rejects(handleKeySetup(req(good), { env, fetch: fake({ ipRestrict: false }), file: dir() }), /白名单/);
await assert.rejects(handleKeySetup(req(good), { env, fetch: async () => Response.json({ code: -2015, msg: 'Invalid API-key' }, { status: 401 }), file: dir() }), /-2015/);

const file = dir();
const ok = await handleKeySetup(req(good), { env, fetch: fake(), file });
assert.deepEqual(ok, { ok: true, keyTail: 'KKKK', accountMode: 'standard', usdtBalance: 100, usdtAvailable: 90, warnings: [] });
const saved = JSON.parse(readFileSync(file, 'utf8'));
assert.equal(saved.apiKey, key); assert.equal(saved.apiSecret, secret);
assert.match(saved.pinHash, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
assert.equal(statSync(file).mode & 0o777, 0o600);
await assert.rejects(handleKeySetup(req(good), { env, fetch: fake(), file }), { status: 409 });
console.log('trader-key-setup ok');
const diag = async url => {
  if (url.includes('/fapi/')) return Response.json({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action' }, { status: 401 });
  if (url.includes('/api/v3/account')) return Response.json({ accountType: 'SPOT' });
  if (url.includes('apiRestrictions')) return Response.json({ ipRestrict: true, enableFutures: false, enableReading: true });
  return Response.json({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action' }, { status: 401 });
};
await assert.rejects(handleKeySetup(req(good), { env, fetch: diag, file: dir() }), e => /现货账户：通过/.test(e.message) && /合约 关/.test(e.message) && /统一账户（papi）：币安拒绝/.test(e.message) && !e.message.includes(secret));
console.log('diagnose ok');

const pm = async url => {
  if (url.includes('/fapi/')) return Response.json({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action' }, { status: 401 });
  if (url.includes('/papi/v1/account')) return Response.json({ accountEquity: '1500.5', totalAvailableBalance: '1200' });
  if (url.includes('/papi/v1/um/positionSide/dual')) return Response.json({ dualSidePosition: false });
  if (url.includes('apiRestrictions')) return Response.json({ ipRestrict: true, enableFutures: false, enablePortfolioMarginTrading: true });
  throw new Error(url);
};
const pmFile = dir();
const pmOk = await handleKeySetup(req(good), { env, fetch: pm, file: pmFile });
assert.deepEqual(pmOk, { ok: true, keyTail: 'KKKK', accountMode: 'portfolio', usdtBalance: 1500.5, usdtAvailable: 1200, warnings: [] });
assert.equal(JSON.parse(readFileSync(pmFile, 'utf8')).accountMode, 'portfolio');
console.log('portfolio ok');
