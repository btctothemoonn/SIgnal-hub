import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createAdminSessionToken } from './admin-auth.ts';
import { TradeAuth, PIN_COOKIE, CSRF_COOKIE } from './trade-auth.ts';

const salt = '1234567890abcdef';
const hash = pin => `scrypt$${salt}$${scryptSync(pin, salt, 32).toString('hex')}`;
const root = mkdtempSync(join(tmpdir(), 'trade-auth-'));
after(() => rmSync(root, { recursive: true, force: true }));
const base = { ADMIN_PASSWORD: 'login', ADMIN_SESSION_SECRET: 'a'.repeat(32),
  TRADER_SESSION_SECRET: 'b'.repeat(32), TRADER_PIN_HASH: hash('123456'),
  TRADER_PUBLIC_ORIGIN: 'https://hub.example', NODE_ENV: 'production' };

function fixture(name) {
  const env = { ...base, SIGNAL_HUB_RUNTIME_DIR: join(root, name) };
  let now = 1800000000000;
  const restart = (overrides = {}) => new TradeAuth({ ...env, ...overrides }, () => now);
  const auth = restart();
  const login = () => createAdminSessionToken(env, now);
  const admin = login();
  const request = (cookies = '', origin = env.TRADER_PUBLIC_ORIGIN, csrf = '', token = admin) =>
    new Request('https://hub.example/api/trade/order', {
      method: 'POST', headers: { cookie: `signal_hub_admin=${token}; ${cookies}`, origin, 'x-csrf-token': csrf },
    });
  const session = auth.session(request());
  const csrf = auth.csrf(session);
  const cookies = `${CSRF_COOKIE}=${csrf}`;
  const unlockRequest = request(cookies, undefined, csrf);
  return { env, auth, restart, login, request, session, csrf, cookies, unlockRequest, advance: ms => { now += ms; } };
}

test('login, session isolation, same-origin and CSRF checks still protect every write', async () => {
  const { auth, login, request, session, csrf, cookies, unlockRequest } = fixture('login');
  assert.throws(() => auth.session(new Request('https://hub.example/api/trade/status')), /login/i);
  assert.throws(() => auth.write(request(cookies, 'https://evil.example', csrf)), /origin/i);
  assert.throws(() => auth.write(request(cookies, 'null', csrf)), /origin/i);
  assert.throws(() => auth.write(request(cookies, undefined, 'bad')), /CSRF/);
  assert.throws(() => auth.write(unlockRequest), /unlock/i);
  const token = await auth.unlock(unlockRequest, '123456');
  assert.ok(auth.write(request(`${cookies}; ${PIN_COOKIE}=${token}`, undefined, csrf)));
  assert.equal(auth.unlocked(session, token + 'x'), false);
  const relogin = auth.session(request('', undefined, '', login()));
  assert.equal(auth.unlocked(relogin, token), false, 'even another login in the same second is a new session');
});

test('fixed 48-hour unlock survives restart, with matching persistent HttpOnly cookies', async () => {
  const { auth, env, session, unlockRequest, restart, advance } = fixture('ttl');
  const token = await auth.unlock(unlockRequest, '123456');
  const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
  assert.equal(payload.exp - payload.iat, 172800);
  for (const name of [PIN_COOKIE, CSRF_COOKIE]) {
    assert.equal(auth.cookie(name, 'value'), `${name}=value; Path=/api/trade; Max-Age=172800; HttpOnly; SameSite=Strict; Secure`);
  }
  const db = join(env.SIGNAL_HUB_RUNTIME_DIR, 'trade-auth.sqlite');
  assert.equal(statSync(db).mode & 0o777, 0o600);
  advance(48 * 3600000 - 1);
  assert.equal(restart().unlockExpiresAt(session, token), payload.exp * 1000);
  advance(1);
  assert.equal(restart().unlocked(session, token), false);
});

test('rotation, lock, and loss of persistent grants cannot restore an old unlock', async () => {
  const { auth, env, restart, session, unlockRequest } = fixture('lock');
  const token = await auth.unlock(unlockRequest, '123456');
  assert.equal(restart({ TRADER_PIN_HASH: hash('987654') }).unlocked(session, token), false);
  assert.equal(restart({ TRADER_SESSION_SECRET: 'z'.repeat(32) }).unlocked(session, token), false);
  restart().lock(token);
  assert.equal(restart().unlocked(session, token), false);
  const next = await restart().unlock(unlockRequest, '123456');
  assert.equal(restart().unlocked(session, token), false);
  assert.equal(restart().unlocked(session, next), true);
  rmSync(join(env.SIGNAL_HUB_RUNTIME_DIR, 'trade-auth.sqlite'));
  assert.equal(restart().unlocked(session, next), false);
});

test('global PIN throttle survives restarts, reserves before scrypt and recovers after 15 minutes', async () => {
  const { restart, unlockRequest, advance } = fixture('throttle');
  const failures = Array.from({ length: 5 }, () => assert.rejects(restart().unlock(unlockRequest, '111111'), /Invalid trade PIN/));
  await assert.rejects(restart().unlock(unlockRequest, '123456'), { status: 429 });
  await Promise.all(failures);
  advance(15 * 60000 - 1);
  await assert.rejects(restart().unlock(unlockRequest, '123456'), { status: 429 });
  advance(1);
  assert.ok(await restart().unlock(unlockRequest, '123456'));
});

test('logout with only the website cookie revokes grants and cancels a pending unlock', async () => {
  const { auth, request, restart, session, unlockRequest } = fixture('logout');
  const token = await auth.unlock(unlockRequest, '123456');
  const pending = auth.unlock(unlockRequest, '123456');
  restart().logout(request());
  await assert.rejects(pending, /cancelled/);
  assert.equal(restart().unlocked(session, token), false);
});
