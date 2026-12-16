import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { getIntradayWindow } from "../src/lib/daily-brief-intraday.ts";
import { getDailyBriefWorkerDelayMs } from "../src/lib/daily-investment-brief-prewarm.ts";

const now = new Date("2026-12-12T15:59:55Z");
const clock = { DAILY_BRIEF_SCHEDULE_HOURS: "0,9,18" };
assert.equal(getDailyBriefWorkerDelayMs({ now, env: clock, shouldRetry: true }), 5000);
assert.equal(getIntradayWindow(now, clock).nextAt, +now + 5000);
assert.equal(getIntradayWindow(new Date(+now + 5000), clock).slot, null);
assert.equal(getIntradayWindow(new Date(+now + 2705000), clock).slot, +now + 2705000);

// Exercise the real scheduler in a clean cwd with a synthetic feed and no network.
const dir = mkdtempSync(join(tmpdir(), "hub-quota-"));
const mock = join(dir, "offline.mjs");
writeFileSync(mock, `
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/chat/completions")) {
    console.log("mock-provider");
    return Response.json({error: {message: "insufficient balance"}}, {status: 402});
  }
  if (url.includes("gdeltproject")) {
    return Response.json({articles: [{
      url: "https://www.reuters.com/technology/nvidia-ai-story",
      title: "Nvidia AI capex test approaches", domain: "reuters.com",
      seendate: new Date(Date.now()-60000).toISOString().replace(/[-:]/g,"").slice(0,15)+"Z"
    }]});
  }
  return new Response("<rss><channel></channel></rss>");
};
`);
const worker = fileURLToPath(new URL("./daily-brief-worker.mjs", import.meta.url));
const child = spawn(process.execPath, [...process.execArgv, "--import", pathToFileURL(mock).href, worker], {
  cwd: dir,
  env: {
    HOME: dir, SIGNAL_HUB_RUNTIME_DIR: dir, DAILY_BRIEF_WORKER_INTERVAL_MS: "100",
    DAILY_BRIEF_INTRADAY_ENABLED: "false", DAILY_BRIEF_GDELT_ENABLED: "true",
    DAILY_BRIEF_REUTERS_AP_RSS_ENABLED: "false", DAILY_BRIEF_BLOCKBEATS_ENABLED: "false",
    MINIMAX_API_KEY: "offline", AI_SUMMARY_MODEL: "MiniMax-M3",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const exit = once(child, "exit");
const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
const errors = [];
let attempts = 0;
try {
  for await (const line of createInterface({ input: child.stdout })) {
    if (line === "mock-provider") attempts++;
    if (!line.includes("daily_brief.prewarm.done")) continue;
    errors.push(JSON.parse(line).result.error);
    if (errors.length === 3) break;
  }
  assert.equal(attempts, 1);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /402/);
  for (const error of errors.slice(1)) assert.match(error, /temporarily blocked/);
} finally {
  child.kill();
  await exit;
  clearTimeout(timer);
  rmSync(dir, { recursive: true, force: true });
}
console.log("ok - midnight, intraday boundaries and provider cooldown across retries");
