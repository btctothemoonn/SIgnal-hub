import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeWorker } from "./check-translation-health.mjs";

const failure = (reason) => ({ event: "minimax_translation_failure", model: "MiniMax-M3", failure: reason });
assert.deepEqual(
  summarizeWorker("monitor985", [
    { event: "x_translation_backfill", checked: 4, translated: 1, failed: 1, deferred: 2 },
    failure("unusable_output"), failure("timeout"),
    { event: "x_translation_backfill", checked: 3, translated: 2, failed: 0, deferred: 2 },
  ]),
  { translated: 3, failed: 2, failures: { unusable_output: 1, timeout: 1 }, backlog: 3 },
);
assert.deepEqual(
  summarizeWorker("x6551", [{ event: "x_6551_translation", translated: 1 }, { event: "x_6551_translation", translated: 0, superseded: 1 }]),
  { translated: 1, failed: 0, failures: {} },
);
assert.deepEqual(
  summarizeWorker("telegram", [{ event: "telegram_translation_backfilled", translated: 2, failed: 1 }, failure("unusable_output"), { event: "unrelated" }]),
  { translated: 2, failed: 1, failures: { unusable_output: 1 } },
);
console.log("ok - translation health check summarizes every translating worker");

const tempDir = mkdtempSync(join(tmpdir(), "translation-watch-"));
try {
  const current = join(tempDir, "signal-hub-current");
  symlinkSync(import.meta.dirname, current, "junction");
  // An empty command search path makes systemctl fail on every platform.
  const result = spawnSync(process.execPath, [join(current, "check-translation-health.mjs")], {
    env: { ...process.env, PATH: tempDir },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, "the linked entry point must report a failed check");
  assert.equal(JSON.parse(result.stdout).status, "check_failed");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

assert.deepEqual(
  summarizeWorker("telegram", [{ event: "openai_translation_failure", model: "gpt-5.4-mini", failure: "quota" }]),
  { translated: 0, failed: 1, failures: { quota: 1 } },
);

assert.deepEqual(
  summarizeWorker("telegram", [{ event: "gemini_translation_failure", model: "gemini-3.1-flash-lite", failure: "rate_limit" }]),
  { translated: 0, failed: 1, failures: { rate_limit: 1 } },
);
