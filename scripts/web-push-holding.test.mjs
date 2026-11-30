import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// Supply only the separately owned store boundary; exercise the real worker entry point.
const code = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('/holding-monitor-store.ts')) return { url: 'holding-test:store', shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === 'holding-test:store') return { format: 'module', shortCircuit: true, source: \`
      export function openHoldingMonitorStore() {
        return {
          readAfter(sequence, limit) {
            if (sequence !== 0 || limit !== 1000) throw new Error('wrong holding read bounds');
            console.log('holding-test:read'); return [];
          },
          getBaseline() { return { lastSequence: 0 }; },
          revalidate() { return false; },
          close() { console.log('holding-test:closed'); }
        };
      }
    \` };
    return next(url, context);
  }
});
await import('./scripts/web-push-worker.mjs');
`;
const dir = mkdtempSync(join(tmpdir(), 'holding-push-worker-'));
const ec = createECDH('prime256v1'); ec.generateKeys();
try {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--experimental-transform-types', '--input-type=module', '--eval', code, '--', '--once'], {
    env: { ...process.env, SIGNAL_HUB_RUNTIME_DIR: dir, SIGNAL_HUB_PUBLIC_ORIGIN: 'https://hub.example.com', WEB_PUSH_ENABLED: 'true',
      WEB_PUSH_VAPID_PUBLIC_KEY: ec.getPublicKey().toString('base64url'),
      WEB_PUSH_VAPID_PRIVATE_KEY: ec.getPrivateKey().toString('base64url'), WEB_PUSH_VAPID_SUBJECT: 'mailto:test@example.com' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holding-test:read/);
  assert.match(result.stdout, /holding-test:closed/);
  assert.equal(result.stdout.includes(ec.getPrivateKey().toString('base64url')), false);
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log('enabled push worker holding source lifecycle passed');
