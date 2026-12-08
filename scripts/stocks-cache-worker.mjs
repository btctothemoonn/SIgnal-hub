// Hynix premium push worker. The filename and the `signal-hub-stocks-cache` systemd unit are kept
// so the VPS unit needs no change; the STOCKS cache prewarm it used to run was retired on 2026-12-08.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runHynixPremiumPushCycle } from "../src/lib/hynix-premium-push.ts";

const HYNIX_PUSH_INTERVAL_MS = 60_000;
let hynixPushRunning = false;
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
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {}
}

async function loadEnv() {
  await loadEnvFile(resolve(process.cwd(), ".env.local"));
  await loadEnvFile(resolve(process.cwd(), ".env"));
}

function installShutdownHandlers() {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      stopRequested = true;
      log("hynix_push.worker.stop", { signal });
      setTimeout(() => process.exit(0), 200).unref();
    });
  }
}

async function runHynixPush(reason) {
  if (hynixPushRunning) {
    log("hynix_premium_push.skip", { reason, cause: "already_running" });
    return;
  }
  hynixPushRunning = true;
  try {
    const result = await runHynixPremiumPushCycle({ env: process.env });
    log("hynix_premium_push.done", {
      reason,
      status: result.reason,
      eventId: result.eventId,
      enabled: result.enabled,
      thresholdPct: result.thresholdPct,
      fetchError: result.fetchError,
    });
  } catch (error) {
    log("hynix_premium_push.error", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    hynixPushRunning = false;
  }
}

await loadEnv();
installShutdownHandlers();

await runHynixPush("startup");
if (process.argv.includes("--once")) process.exit(0);

log("hynix_push.worker.ready", { hynixPushIntervalMs: HYNIX_PUSH_INTERVAL_MS });
while (!stopRequested) {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, HYNIX_PUSH_INTERVAL_MS));
  if (stopRequested) break;
  await runHynixPush("interval");
}
