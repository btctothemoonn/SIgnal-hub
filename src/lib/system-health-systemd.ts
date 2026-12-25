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

/** One process for all units; systemctl prints one state per line in the order asked. */
export async function readActiveStates(units: string[], run = systemctl): Promise<string[]> {
  if (units.length === 0) return [];
  const lines = (await run(["is-active", ...units])).split("\n").map(line => line.trim());
  // A timeout or an unexpected answer must not be read as another unit's state: ask one by one, as before.
  const states = lines.length === units.length && lines.every(Boolean) ? lines
    : await Promise.all(units.map(unit => run(["is-active", unit])));
  return states.map(state => state || "unknown");
}

export async function readSystemdServiceStates(): Promise<SystemdServiceState[]> {
  if (process.platform !== "linux") return [];
  const regular = readActiveStates(SIGNAL_HUB_SYSTEMD_SERVICES.map(({ name }) => physicalUnit(name)))
    .then(states => SIGNAL_HUB_SYSTEMD_SERVICES.map(({ name, label }, index) => ({ name, label, activeState: states[index] })));
  const [services, ...others] = await Promise.all([
    regular,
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
  return [...services, ...others];
}
