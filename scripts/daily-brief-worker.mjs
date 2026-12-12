import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getIntradayWindow, runDailyBriefIntraday } from "../src/lib/daily-brief-intraday.ts";
import {
  getDailyBriefWorkerDelayMs,
  getDailyBriefWorkerIntervalMs,
  isDailyBriefPrewarmEnabled,
  prewarmDailyInvestmentBrief,
} from "../src/lib/daily-investment-brief-prewarm.ts";

let running = false;
let stopRequested = false;

function log(event, data = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
}

async function loadEnvFile(filePath) {
  try {
    const content = await readFile(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex === -1) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch {}
}

async function loadEnv() {
  await loadEnvFile(resolve(process.cwd(), ".env.local"));
  await loadEnvFile(resolve(process.cwd(), ".env"));
}

async function runPrewarm(reason) {
  if (running) {
    log("daily_brief.prewarm.skip", { reason, cause: "already_running" });
    return { shouldRetry: true };
  }

  if (!isDailyBriefPrewarmEnabled(process.env)) {
    log("daily_brief.prewarm.disabled", { reason });
    return { shouldRetry: false };
  }

  running = true;
  const startedAt = Date.now();
  try {
    log("daily_brief.prewarm.start", { reason });
    const result = await prewarmDailyInvestmentBrief({
      env: process.env,
      now: new Date(),
    });
    log("daily_brief.prewarm.done", {
      reason,
      durationMs: Date.now() - startedAt,
      result,
    });
    return result;
  } catch (error) {
    log("daily_brief.prewarm.error", {
      reason,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    return { shouldRetry: true };
  } finally {
    running = false;
  }
}

function installShutdownHandlers() {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      stopRequested = true;
      log("daily_brief.worker.stop", { signal });
      setTimeout(() => process.exit(0), 200).unref();
    });
  }
}

async function runIntradayLoop() {
  const retryMs = getDailyBriefWorkerIntervalMs(process.env);
  while (!stopRequested) {
    const now = new Date();
    const { slot, nextAt } = getIntradayWindow(now, process.env);
    let wakeAt = nextAt;
    if (slot !== null && isDailyBriefPrewarmEnabled(process.env)) {
      if (running) {
        wakeAt = Math.min(nextAt, now.getTime() + retryMs);
      } else {
        try {
          const result = await runDailyBriefIntraday({ now, env: process.env });
          log("daily_brief.intraday.done", { slot, ...result });
        } catch (error) {
          log("daily_brief.intraday.error", { error: error instanceof Error ? error.message : String(error) });
          wakeAt = Math.min(nextAt, Date.now() + retryMs);
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(1_000, wakeAt - Date.now())));
  }
}

await loadEnv();
installShutdownHandlers();

const once = process.argv.includes("--once");
let previousResult = await runPrewarm("startup");

if (once) {
  process.exit(0);
}

const intervalMs = getDailyBriefWorkerIntervalMs(process.env);
log("daily_brief.worker.ready", { retryIntervalMs: intervalMs });
// A slow feed or assessment never moves the full edition's scheduled wake-up.
const intradayLoop = runIntradayLoop();

while (!stopRequested) {
  const now = new Date();
  const retry = previousResult?.shouldRetry === true;
  const delayMs = getDailyBriefWorkerDelayMs({
    now,
    env: process.env,
    shouldRetry: retry,
  });
  const mode = retry && delayMs === intervalMs ? "retry" : "schedule";
  log("daily_brief.worker.wait", {
    mode,
    delayMs,
    wakeAt: new Date(now.getTime() + delayMs).toISOString(),
  });
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (!stopRequested) {
    previousResult = await runPrewarm(mode);
  }
}
await intradayLoop;
