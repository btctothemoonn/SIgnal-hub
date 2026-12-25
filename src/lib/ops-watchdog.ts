import type { SystemHealthItem } from "./system-health.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Ordinary errors are reported once they have lasted this long. */
const ERROR_MS = 10 * MINUTE;
/** Warnings are milder (late or partial data) and keep the longer wait they had before. */
const WARNING_MS = 30 * MINUTE;
/** A reported problem counts as recovered only after staying ok this long, so flapping is one incident. */
const RECOVERY_MS = 10 * MINUTE;
/** An ordinary problem that comes back is not reported again within this time of its last alert. */
const REPEAT_MS = 6 * HOUR;
/** An urgent problem that comes back within an hour of its last alert must last ERROR_MS first. */
const URGENT_REPEAT_MS = HOUR;
const REMIND_MS = 24 * HOUR;
const URGENT_REMIND_MS = 6 * HOUR;
/** Two samples a minute apart rule out a restart or a half-written state. */
const CONFIRM_ROUNDS = 2;
/** After a longer pause (watchdog stopped) one more sample is needed before an old timer may fire. */
const GAP_MS = 5 * MINUTE;

type Issue = Pick<SystemHealthItem, "id" | "label" | "detail">;
/** 1 warning, 2 error, 3 urgent. */
type Level = 1 | 2 | 3;
type LastAlert = { id: string; at: number; level: Level; key: string | null };
type Observation = Issue & {
  status: "warning" | "error";
  /** Start of the abnormal period, across warning/error changes. */
  since: number;
  errorSince?: number | null;
  rounds: number;
  urgentRounds?: number;
  okSince?: number | null;
  okRounds?: number;
  /** Start of an ordinary state that follows a reported urgent one. */
  calmSince?: number | null;
  lastAlert: number | null;
  /** Kept for the previous release, which reads the same file after a rollback. */
  alertedStatus?: "warning" | "error";
  level?: Level;
  key?: string | null;
};

export type WatchdogState = {
  /** Time of the last evaluated sample. */
  at?: number;
  observations: Observation[];
  /** Last alert of every check whose incident has closed. */
  history?: LastAlert[];
};

/**
 * Which problems are pushed right away. Everything not listed here is ordinary.
 * `key` names one failure (a commit, a deployment): it is reported once and never repeated.
 */
export function watchdogUrgency(item: SystemHealthItem): { urgent: boolean; key: string | null; detail?: string } {
  const failed = item.status === "error";
  const meta = item.meta;
  if (item.id.startsWith("service-")) return { urgent: failed, key: null };
  if (item.id === "ops-release") return { urgent: failed, key: failed ? String(meta?.failedCommit ?? item.detail) : null };
  if (item.id === "ops-deploy-duration") return { urgent: failed, key: failed ? String(item.updatedAt) : null };
  // Errors here mean both readers stopped, LA stopped for good, or their state cannot be read.
  if (item.id === "x-mutual-backup" || item.id === "x-reader-la") return { urgent: failed, key: null };
  if (item.id === "x-owned-reader") {
    if (meta?.stopReason) return { urgent: true, key: null, detail: `X 已停采（${stopReasonText(String(meta.stopReason))}），需人工处理` };
    return { urgent: failed && !meta, key: null };
  }
  // Without this worker no other notification is delivered.
  if (item.id === "web-push") return { urgent: failed || item.stale, key: null };
  return { urgent: false, key: null };
}

function stopReasonText(reason: string) {
  return reason === "login_or_access_challenge" ? "登录挑战或 403" : reason;
}

/** A check that is only refreshed every N minutes cannot confirm a failure before its next refresh. */
function refreshMs(item: SystemHealthItem) {
  const value = item.meta?.refreshIntervalMs;
  return typeof value === "number" && value > 0 ? value + ERROR_MS : 0;
}

export function evaluateWatchdog({ state, items, nowMs, deploying }: {
  state: WatchdogState | null;
  items: ReadonlyArray<SystemHealthItem>;
  nowMs: number;
  deploying: boolean;
}) {
  const observations = new Map((state?.observations ?? []).map(item => [item.id, item]));
  const history = new Map((state?.history ?? [])
    // One-off failures stay remembered until the next one replaces them.
    .filter(item => item.key !== null || nowMs - item.at < REPEAT_MS).map(item => [item.id, item]));
  const alerts: Issue[] = [];
  const recovered: Issue[] = [];
  const gap = state?.at !== undefined && nowMs - state.at > GAP_MS;

  const close = (observation: Observation) => {
    observations.delete(observation.id);
    if (observation.lastAlert !== null) {
      history.set(observation.id, { id: observation.id, at: observation.lastAlert,
        level: alertedLevel(observation), key: observation.key ?? null });
    }
  };

  const seen = new Set(items.map(item => item.id));
  // "market-alerts" stands in for the market-* checks while their database cannot be read.
  const marketUnreadable = seen.has("market-alerts");
  const current = [...items];
  for (const observation of observations.values()) {
    if (seen.has(observation.id)) continue;
    if (observation.id === "market-alerts" && seen.has("market-volatility-ws")) {
      current.push({ ...observation, status: "ok", updatedAt: null, stale: false });
    } else if (!(marketUnreadable && observation.id.startsWith("market-"))) {
      // A disabled check is neither an outage nor a confirmed recovery.
      close(observation);
    }
  }

  for (const item of current) {
    const { id, label, status } = item;
    const previous = observations.get(id);
    if (deploying && (item.meta?.service || id === "web-push") && status !== "ok") {
      if (previous && previous.lastAlert === null) observations.delete(id);
      continue;
    }
    if (status === "unknown") {
      // Neither confirms nor clears anything: timers keep their start, samples are counted afresh.
      if (previous) observations.set(id, { ...previous, rounds: 0, urgentRounds: 0, okSince: null, okRounds: 0 });
      continue;
    }
    if (status === "ok") {
      if (!previous) continue;
      if (previous.lastAlert === null) { observations.delete(id); continue; }
      const okSince = previous.okSince ?? nowMs;
      const okRounds = (gap ? 0 : previous.okRounds ?? 0) + 1;
      if (okRounds >= CONFIRM_ROUNDS && nowMs - okSince >= RECOVERY_MS) {
        recovered.push({ id, label, detail: "已恢复正常" });
        close(previous);
      } else {
        observations.set(id, { ...previous, rounds: 0, urgentRounds: 0, okSince, okRounds });
      }
      continue;
    }

    const urgency = watchdogUrgency(item);
    const detail = urgency.detail ?? item.detail;
    const level: Level = urgency.urgent ? 3 : status === "error" ? 2 : 1;
    // A failure right after a short ok belongs to the reported incident, but its duration starts over.
    const continued = previous && !previous.okSince ? previous : undefined;
    const since = continued?.since ?? nowMs;
    const errorSince = status !== "error" ? null
      : continued?.errorSince ?? (continued?.errorSince === undefined && continued?.status === "error" ? since : nowMs);
    const rounds = (gap ? 0 : continued?.rounds ?? 0) + 1;
    const open = previous && previous.lastAlert !== null ? previous : undefined;
    // State written by the previous release has no key: take over the current failure as already reported.
    const openKey = open ? (open.key === undefined ? urgency.key : open.key) : null;
    const urgentRounds = urgency.urgent ? (continued?.urgentRounds ?? 0) + 1 : 0;
    const errorLasted = rounds >= CONFIRM_ROUNDS && errorSince !== null &&
      nowMs - errorSince >= Math.max(ERROR_MS, refreshMs(item));
    const warningLasted = rounds >= CONFIRM_ROUNDS && nowMs - since >= Math.max(WARNING_MS, refreshMs(item));
    const ready = level === 3 ? urgentRounds >= CONFIRM_ROUNDS : errorLasted || warningLasted;
    // A worse problem than the reported one must itself have lasted, not just the milder one before it.
    const worse = level === 3 ? ready : errorLasted;

    const before = history.get(id);
    const reported: Level | undefined = open &&
      (open.level ?? (open.alertedStatus === "error" ? (urgency.urgent ? 3 : 2) : 1));
    // The urgent part is over but the check is not clean: say so once and carry on as an ordinary problem.
    const calmSince = reported === 3 && level < 3 ? open!.calmSince ?? nowMs : null;
    const calmed = calmSince !== null && rounds >= CONFIRM_ROUNDS && nowMs - calmSince >= RECOVERY_MS;
    let notify: boolean;
    if (calmed) {
      notify = false;
      recovered.push({ id, label, detail: `紧急情况已解除，仍有：${detail}` });
    } else if (open) {
      if (urgency.key !== null && urgency.key === openKey) notify = false;
      else if (urgency.key !== null) notify = ready;
      else if (level > reported!) notify = worse;
      else notify = ready && nowMs - open.lastAlert! >= (level === 3 ? URGENT_REMIND_MS : REMIND_MS);
    } else if (!before) notify = ready;
    else if (urgency.key !== null) notify = ready && urgency.key !== before.key;
    else if (level === 3 && before.level === 3) notify = nowMs - before.at >= URGENT_REPEAT_MS ? ready : urgentRounds * MINUTE >= ERROR_MS;
    else notify = level > before.level ? worse : ready && nowMs - before.at >= REPEAT_MS;

    if (notify) alerts.push({ id, label, detail });
    observations.set(id, {
      id, label, detail, status, since, errorSince, rounds, urgentRounds, okSince: null, okRounds: 0, calmSince: calmed ? null : calmSince,
      lastAlert: notify || calmed ? nowMs : previous?.lastAlert ?? null,
      alertedStatus: notify || calmed ? status : previous?.alertedStatus,
      level: notify || calmed ? level : reported,
      key: notify ? urgency.key : openKey,
    });
  }
  return {
    state: { at: nowMs, observations: [...observations.values()], history: [...history.values()] },
    alerts,
    recovered,
  };
}

function alertedLevel(observation: Observation): Level {
  return observation.level ?? (observation.alertedStatus === "error" ? 2 : 1);
}
