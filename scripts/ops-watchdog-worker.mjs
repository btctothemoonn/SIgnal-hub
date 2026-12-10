import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { evaluateWatchdog } from "../src/lib/ops-watchdog.ts";
import { openOpsPushOutbox, runOpsPushFallback } from "../src/lib/ops-watchdog-push.ts";
import { getRuntimeDataPath } from "../src/lib/runtime-storage.ts";
import { getSystemHealthSnapshot } from "../src/lib/system-health.ts";
import { readSystemdServiceStates } from "../src/lib/system-health-systemd.ts";
import { getWebPushConfig } from "../src/lib/web-push-config.ts";
import { createWebPushSender } from "../src/lib/web-push-sender.ts";
import { openWebPushStore } from "../src/lib/web-push-store.ts";
import { loadWorkerEnv, installWorkerShutdown, logWorker, nextWorkerDelay, waitFor } from "./market-alerts-worker-runtime.mjs";

const interval = 60_000;
const statePath = () => getRuntimeDataPath(process.env, "ops-watchdog.json");

async function loadState(path) {
  try {
    const stored = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(stored.observations) || !Array.isArray(stored.pending)) throw new Error("Invalid watchdog state");
    return stored;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function makeEvent(items, nowMs, recovered) {
  const id = `ops:${randomUUID()}`;
  const at = new Date(nowMs).toISOString();
  const labelBytes = items.reduce((sum, item) => sum + Buffer.byteLength(item.label) + 4, 0);
  const reasonLength = Math.max(8, Math.min(36, Math.floor((2700 - labelBytes) / (4 * items.length))));
  const body = items.map(item => {
    const detail = item.detail.split(/\r?\n/, 1)[0].replace(/https?:\/\/\S+/gi, "[链接已省略]")
      .replace(/\b(?:Bearer\s+\S+|(?:token|api[_-]?key|secret|password|session)\s*[:=]\s*\S+)/gi, "[凭据已省略]");
    return `${item.label}：${Array.from(detail).slice(0, reasonLength).join("")}`;
  }).join("\n");
  return { id, episodeId: id, source: "ops", stage: "ops_health", priority: 0,
    title: recovered ? "Signal Hub 已恢复" : "Signal Hub 异常", body, target: "/settings",
    occurredAt: at, sourcePublishedAt: at, expiresAt: new Date(nowMs + 60 * 60_000).toISOString(),
    ruleVersion: "ops-v1", evidence: [] };
}

async function cycle(owner, signal) {
  const path = statePath();
  const previous = await loadState(path);
  const serviceStates = await readSystemdServiceStates();
  const now = new Date();
  const snapshot = await getSystemHealthSnapshot({ now, serviceStates });
  const deploying = snapshot.items.find(item => item.id === "ops-release")?.meta?.deploying === true;
  const { state, alerts, recovered } = evaluateWatchdog({ state: previous, items: snapshot.items,
    nowMs: now.getTime(), deploying });
  const pending = [...(previous?.pending ?? [])];
  if (alerts.length) pending.push(makeEvent(alerts, now.getTime(), false));
  if (recovered.length) pending.push(makeEvent(recovered, now.getTime(), true));
  await saveState(path, { ...state, pending });

  const config = getWebPushConfig();
  const pushUnavailable = snapshot.items.some(item =>
    (item.id === "web-push" && item.stale) ||
    (item.id === "service-signal-hub-web-push" && item.status === "error"));
  if (!config.enabled || !config.configured) {
    if (pending.length) {
      logWorker("ops.watchdog.push_unavailable", { alerts: pending.length });
      await saveState(path, { ...state, pending: [] });
    }
    return;
  }
  if (pending.length || pushUnavailable) {
    const opsSource = openOpsPushOutbox();
    try {
      for (const event of pending) opsSource.appendEvent(event);
      if (pending.length) await saveState(path, { ...state, pending: [] });
      if (pushUnavailable && !signal.aborted) {
        const pushStore = openWebPushStore();
        try {
          await runOpsPushFallback({ pushStore, opsSource, sender: createWebPushSender(config),
            owner, nowMs: Date.now(), signal });
        } finally { pushStore.close(); }
      }
    } finally { opsSource.close(); }
  }
  if (alerts.length || recovered.length) logWorker("ops.watchdog.queued", { alerts: alerts.length, recovered: recovered.length });
}

await loadWorkerEnv();
const controller = new AbortController();
installWorkerShutdown(controller, "ops.watchdog");
const owner = randomUUID();
const once = process.argv.includes("--once");
const disabled = process.env.OPS_WATCHDOG_ENABLED === "false";
if (disabled) logWorker("ops.watchdog.disabled");
do {
  const started = Date.now();
  if (!disabled) {
    try { await cycle(owner, controller.signal); }
    catch (error) {
      logWorker("ops.watchdog.cycle_failed", { code: typeof error?.code === "string" ? error.code : "watchdog_error" });
      if (once) process.exitCode = 1;
    }
  }
  if (!once) await waitFor(nextWorkerDelay(interval, started), controller.signal);
} while (!once && !controller.signal.aborted);
