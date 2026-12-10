import type { SystemHealthItem } from "./system-health.ts";

const WARNING_MS = 30 * 60_000;
const REMINDER_MS = 6 * 60 * 60_000;
/** A check that failed again soon after a reported recovery must stay down 30 minutes before it is reported. */
const FLAP_MS = 2 * 60 * 60_000;
type Issue = Pick<SystemHealthItem, "id" | "label" | "detail">;
type Observation = Issue & {
  status: "warning" | "error";
  since: number;
  rounds: number;
  lastAlert: number | null;
  /** Status the last alert reported, so a warning that turns into an error is reported again. */
  alertedStatus?: "warning" | "error";
};

type Recovery = { id: string; at: number };
export type WatchdogState = { observations: Observation[]; recoveries?: Recovery[] };

export function evaluateWatchdog({ state, items, nowMs, deploying }: {
  state: WatchdogState | null;
  items: ReadonlyArray<SystemHealthItem>;
  nowMs: number;
  deploying: boolean;
}) {
  const observations = new Map((state?.observations ?? []).map(item => [item.id, item]));
  const recoveries = new Map((state?.recoveries ?? []).filter(item => nowMs - item.at < FLAP_MS).map(item => [item.id, item.at]));
  const alerts: Issue[] = [];
  const recovered: Issue[] = [];
  const seen = new Set(items.map(item => item.id));
  for (const id of observations.keys()) {
    // A disabled check is neither an outage nor a confirmed recovery.
    if (!seen.has(id)) observations.delete(id);
  }
  for (const item of items) {
    const { id, label, detail, status } = item;
    const previous = observations.get(id);
    if (deploying && item.meta?.service && status !== "ok") {
      if (previous && previous.lastAlert === null) observations.delete(id);
      continue;
    }
    if (status === "unknown") {
      if (previous) observations.set(id, { ...previous, since: nowMs, rounds: 0 });
      continue;
    }
    if (status === "ok") {
      if (previous && previous.lastAlert !== null) {
        recovered.push({ id, label, detail: "已恢复正常" });
        recoveries.set(id, nowMs);
      }
      observations.delete(id);
      continue;
    }
    const sameStatus = previous?.status === status;
    const since = sameStatus ? previous.since : nowMs;
    const rounds = sameStatus ? previous.rounds + 1 : 1;
    const lastAlert = previous?.lastAlert ?? null;
    const ready = id === "ops-deploy-duration" ||
      (status === "error" && !recoveries.has(id) ? rounds >= 3 : nowMs - since >= WARNING_MS);
    // A warning that was already reported and has now become a confirmed error is reported again right away.
    const escalated = status === "error" && lastAlert !== null && previous?.alertedStatus === "warning";
    const notify = lastAlert === null ? state === null || ready
      : escalated ? ready : nowMs - lastAlert >= REMINDER_MS;
    if (notify) alerts.push({ id, label, detail });
    observations.set(id, { id, label, detail, status, since, rounds, lastAlert: notify ? nowMs : lastAlert,
      alertedStatus: notify ? status : previous?.alertedStatus });
  }
  return {
    state: { observations: [...observations.values()], recoveries: [...recoveries].map(([id, at]) => ({ id, at })) },
    alerts,
    recovered,
  };
}
