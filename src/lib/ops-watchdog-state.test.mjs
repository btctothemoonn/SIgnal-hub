import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadWatchdogState, saveWatchdogState } from "./ops-watchdog-state.ts";

test("a damaged state file is set aside and the watchdog carries on", async () => {
  const root = mkdtempSync(join(tmpdir(), "signal-watchdog-state-"));
  const path = join(root, "ops-watchdog.json");
  const damaged = [];
  const load = () => loadWatchdogState(path, code => damaged.push(code));
  const good = { at: 1, observations: [], history: [], pending: [] };
  try {
    assert.equal(await load(), null, "first run");
    assert.deepEqual(damaged, []);
    for (const text of ["", "{", "null", "[]", "{}", '{"observations":{},"pending":[]}']) {
      writeFileSync(path, text);
      assert.equal(await load(), null, text);
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(`${path}.bad`, "utf8"), text);
      await saveWatchdogState(path, good);
      assert.deepEqual(await load(), good);
    }
    assert.equal(damaged.length, 6, "each damaged file is logged once");
    // Unreadable for another reason: here a directory in its place.
    rmSync(path);
    rmSync(`${path}.bad`);
    mkdirSync(path);
    assert.equal(await load(), null);
    assert.equal(damaged.at(-1), "EISDIR");
    await saveWatchdogState(path, good);
    // Bad queued events are dropped; the timers survive.
    const event = { id: "ops:1", source: "ops", title: "t", expiresAt: "2026-12-26T00:00:00Z" };
    writeFileSync(path, JSON.stringify({ ...good, pending: [null, {}, event] }));
    assert.deepEqual((await load()).pending, [event]);
    writeFileSync(path, JSON.stringify({ at: 1, observations: [], pending: "x" }));
    assert.deepEqual((await load()).pending, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
