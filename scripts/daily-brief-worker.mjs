import { fork } from "node:child_process";
import { loadWorkerEnv as loadEnv, logWorker as log } from "./market-alerts-worker-runtime.mjs";
import {
  getIntradayWindow,
  getDailyBriefWorkerDelayMs,
  getDailyBriefWorkerIntervalMs,
  isDailyBriefPrewarmEnabled,
} from "../src/lib/brief-clock.mjs";

// Only the clock stays resident. Each lane awaits its own child exit (including
// SQLite cleanup), so intraday assessment cannot delay a scheduled full edition.
const children = new Set();
async function runJob(kind, now) {
  if (process.argv.includes("--once") || process.argv.includes("--brief-child")) {
    const options = { env: process.env, now };
    if (kind === "intraday") {
      const { runDailyBriefIntraday } = await import("../src/lib/daily-brief-intraday.ts");
      return runDailyBriefIntraday(options);
    }
    const { prewarmDailyInvestmentBrief } = await import("../src/lib/daily-investment-brief-prewarm.ts");
    return prewarmDailyInvestmentBrief(options);
  }
  return new Promise((resolve, reject) => {
    const child = fork(new URL(import.meta.url), ["--brief-child", kind, now.toISOString()]);
    children.add(child);
    let result;
    child.once("message", (value) => { result = value; });
    child.once("error", reject);
    child.once("close", (code) => {
      children.delete(child);
      if (code === 0 && result) resolve(result);
      else reject(new Error("brief child failed"));
    });
  });
}

if (process.argv.includes("--brief-child")) {
  if (!process.send) throw new Error("brief child requires IPC");
  try {
    const result = await runJob(process.argv[3], new Date(process.argv[4]));
    await new Promise((resolve, reject) => process.send(result, (err) => err ? reject(err) : resolve()));
    process.exit(0);
  } catch (error) {
    log("daily_brief.child.error", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
}

let running = false;
let stopRequested = false;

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
    const result = await runJob("full", new Date());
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
      for (const child of children) child.kill(signal);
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
          const result = await runJob("intraday", now);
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
