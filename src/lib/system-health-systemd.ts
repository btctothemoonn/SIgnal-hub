import { physicalUnit } from "./web-unit.ts";
import { execFile } from "node:child_process";
import type { SystemdServiceState } from "./system-health.ts";
import { SIGNAL_HUB_SYSTEMD_SERVICES } from "./signal-hub-services.ts";

export const AUTO_UPDATE_UNIT = "signal-hub-auto-update";
export const EQN_NEWS_UNIT = "signal-hub-eqn-news";

function systemctl(args: string[]) {
  return new Promise<string>(resolve => {
    execFile("systemctl", args, { timeout: 1200, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
      (_error, stdout) => resolve(stdout.trim()));
  });
}

export async function readSystemdServiceStates(): Promise<SystemdServiceState[]> {
  if (process.platform !== "linux") return [];
  const regular = SIGNAL_HUB_SYSTEMD_SERVICES.map(async ({ name, label }) => ({
    name, label, activeState: await systemctl(["is-active", physicalUnit(name)]) || "unknown",
  }));
  return Promise.all([
    ...regular,
    (async () => {
      const [activeState, enabled] = await Promise.all([
        systemctl(["is-active", EQN_NEWS_UNIT]), systemctl(["is-enabled", EQN_NEWS_UNIT]),
      ]);
      return { name: EQN_NEWS_UNIT, label: "EquationNews 采集", activeState: activeState || "unknown",
        enabled: ["enabled", "enabled-runtime"].includes(enabled) };
    })(),
    (async () => {
      const [activeState, changedAt] = await Promise.all([
        systemctl(["is-active", AUTO_UPDATE_UNIT]),
        systemctl(["show", AUTO_UPDATE_UNIT, "--property=StateChangeTimestamp", "--value"]),
      ]);
      const time = Date.parse(changedAt);
      return { name: AUTO_UPDATE_UNIT, activeState: activeState || "unknown",
        changedAt: Number.isFinite(time) ? new Date(time).toISOString() : null };
    })(),
  ]);
}
