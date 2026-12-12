import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { getIntradayWindow, getDailyBriefWorkerDelayMs } from "../src/lib/brief-clock.mjs";

const now = new Date("2026-12-12T15:59:55Z");
const env = { DAILY_BRIEF_SCHEDULE_HOURS: "0,9,18" };
assert.equal(getDailyBriefWorkerDelayMs({ now, env, shouldRetry: true }), 5000);
assert.equal(getIntradayWindow(now, env).nextAt, +now + 5000);
assert.equal(getIntradayWindow(new Date(+now + 5000), env).slot, null);
assert.equal(getIntradayWindow(new Date(+now + 5000 + 2700000), env).slot, +now + 5000 + 2700000);

if (process.platform === "linux") {
  const tmp = mkdtempSync(join(tmpdir(), "alpha-timer-"));
  const args = [resolve("scripts/alpha-summary-timer.sh"), join(tmp, "node")];
  const options = { cwd: tmp, env: { PATH: "/usr/bin:/bin", SIGNAL_HUB_RUNTIME_DIR: tmp } };
  writeFileSync(args[1], '#!/bin/bash\necho "${!#}" >> calls\nsleep 0.1\necho 0.1 >&3\n', { mode: 0o700 });
  const worker = spawn("bash", args, { ...options, detached: true });
  try {
    let calls;
    for (let i = 0; i < 100; i++) {
      await sleep(25);
      try { calls = readFileSync(join(tmp, "calls"), "utf8"); } catch { continue; }
      if (calls.includes("interval")) break;
    }
    assert.match(calls, /^startup\ninterval\n/);
    assert.equal(spawnSync("bash", args, { ...options, timeout: 2000 }).status, 75);
  } finally {
    if (worker.exitCode === null) {
      process.kill(-worker.pid, "SIGTERM");
      await once(worker, "exit");
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}
console.log("ok - custom midnight, retry and intraday boundaries, serial timer lock");
