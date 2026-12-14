import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "slot-probe-"));
const target = fileURLToPath(new URL("./probe-web.mjs", import.meta.url));
try {
  writeFileSync(join(root, ".release-commit"), "a".repeat(40));
  writeFileSync(join(root, ".env.local"), "ADMIN_PASSWORD=PRIVATE\nADMIN_SESSION_SECRET=PRIVATE\n");
  const fixture = join(root, "fixture.mjs");
  writeFileSync(fixture, `
    globalThis.fetch = async (url, options) => {
      const mode = process.env.MODE;
      if (options.redirect !== 'manual') throw new Error('redirect');
      if (mode === 'timeout') {
        await new Promise(resolve => setTimeout(resolve, 4050));
        throw new Error('PRIVATE');
      }
      if (mode === 'network') throw new Error('PRIVATE');
      if (url.endsWith('/login')) return new Response('PRIVATE', { status: 503 });
      if (mode === 'json') return new Response('PRIVATE');
      if (mode === 'version') return new Response('PRIVATE', { status: 401 });
      if (mode === 'redirect') return new Response('PRIVATE', { status: 302, headers: { location: '/PRIVATE' } });
      return Response.json({ version: mode === 'wrong' ? 'PRIVATE' : 'a'.repeat(40) });
    };
  `);
  for (const [mode, expected] of Object.entries({
    wrong: "version mismatch", login: "login HTTP 503", version: "version HTTP 401",
    network: "version request failed", json: "version JSON failed", redirect: "version HTTP 302",
    timeout: "version request timeout",
  })) {
    const env = { ...process.env, MODE: mode };
    delete env.ADMIN_PASSWORD;
    delete env.ADMIN_SESSION_SECRET;
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--import", fixture, target, "3000", root],
      { env, encoding: "utf8", timeout: 20000 });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.stderr.includes(expected), run.stderr);
    assert.doesNotMatch(run.stdout + run.stderr, /PRIVATE|signal_hub_admin|Error:/);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
