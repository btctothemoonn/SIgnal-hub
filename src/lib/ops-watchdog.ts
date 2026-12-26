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
  urgentSince?: number | null;
  /** Key of the failure seen in the last sample, reported or not. */
  seenKey?: string | null;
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
  // PM #107: 985 is down and neither reader is working, so nothing collects X any more.
  if (item.id === "x" && meta?.allSourcesDown) return { urgent: failed, key: null };
  // Every 985 outage has its own ID (system-health.ts): told once, and a new one is never held back by an earlier one.
  if (item.id === "x-985") return { urgent: false, key: typeof meta?.incidentId === "string" ? meta.incidentId : null };
  // Without this worker no other notification is delivered.
  if (item.id === "web-push") return { urgent: failed || item.stale, key: null };
  return { urgent: false, key: null };
}

function stopReasonText(reason: string) {
  return reason === "login_or_access_challenge" ? "登录挑战或 403" : reason;
}

const ALWAYS_URGENT = new Set(["ops-release", "ops-deploy-duration", "x-mutual-backup", "x-reader-la", "web-push"]);

/** What the last alert said. The previous release stored no level, and its ordinary errors must not pass for urgent ones. */
function reportedLevel(observation: Observation): Level {
  if (observation.level) return observation.level;
  if (observation.alertedStatus !== "error") return 1;
  return observation.id.startsWith("service-") || ALWAYS_URGENT.has(observation.id) ? 3 : 2;
}

/** Which failure the last alert was about. State without a key is only taken over when it is provably the same one. */
function reportedKey(observation: Observation, current: string | null) {
  if (observation.key !== undefined) return observation.key;
  if (current === null) return null;
  const same = observation.id === "ops-deploy-duration"
    ? observation.since >= Date.parse(current)
    : observation.detail.includes(current.slice(0, 12));
  return same ? current : null;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * Makes stored state safe to compute with: broken entries are dropped, and times
 * ahead of the clock (it was set back) become now, so no timer waits for the
 * clock to catch up.
 */
function readState(state: WatchdogState | null, nowMs: number) {
  const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.min(value, nowMs) : null;
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
  const level = (value: unknown) => value === 1 || value === 2 || value === 3 ? value : undefined;
  const list = (value: unknown) => Array.isArray(value) ? value.filter(record) : [];
  const key = (value: unknown) => value === undefined || typeof value === "string" ? value : null;
  const observations = new Map<string, Observation>();
  for (const item of list(state?.observations)) {
    if (typeof item.id !== "string" || (item.status !== "warning" && item.status !== "error")) continue;
    const since = time(item.since) ?? nowMs;
    observations.set(item.id, {
      id: item.id, label: typeof item.label === "string" ? item.label : item.id,
      detail: typeof item.detail === "string" ? item.detail : "", status: item.status, since,
      errorSince: item.status === "error" ? time(item.errorSince) ?? since : null,
      rounds: count(item.rounds), urgentRounds: count(item.urgentRounds), urgentSince: time(item.urgentSince),
      seenKey: key(item.seenKey), okSince: time(item.okSince), okRounds: count(item.okRounds), calmSince: time(item.calmSince),
      lastAlert: time(item.lastAlert),
      alertedStatus: item.alertedStatus === "warning" || item.alertedStatus === "error" ? item.alertedStatus : undefined,
      level: level(item.level), key: key(item.key),
    });
  }
  const history = new Map<string, LastAlert>();
  for (const item of list(state?.history)) {
    const reported = level(item.level);
    if (typeof item.id !== "string" || typeof item.at !== "number" || !Number.isFinite(item.at) || !reported) continue;
    // One-off failures stay remembered until the next one replaces them.
    if (typeof item.key === "string") history.set(item.id, { id: item.id, at: Math.min(item.at, nowMs), level: reported, key: item.key });
    else if (item.at <= nowMs && nowMs - item.at < REPEAT_MS) history.set(item.id, { id: item.id, at: item.at, level: reported, key: null });
  }
  const at = state?.at;
  // Samples before a long pause or a clock change do not count towards a confirmation.
  const gap = typeof at === "number" && !(nowMs >= at && nowMs - at <= GAP_MS);
  return { observations, history, gap };
}

/** A check that is only refreshed every N minutes cannot confirm a failure before its next refresh. */
function refreshMs(item: SystemHealthItem) {
  const value = item.meta?.refreshIntervalMs;
  return typeof value === "number" && value > 0 ? value + ERROR_MS : 0;
}

function impactMs(item: SystemHealthItem) {
  const value = item.meta?.impactMs;
  return typeof value === "number" && value >= 0 ? value : null;
}

/**
 * A 985 outage another alert already told about is remembered as "<incident>+<impact so far>": only what comes on top of
 * that, once the other problem is over, counts towards an alert of its own.
 */
function coveredImpact(before: LastAlert | undefined, key: string | null) {
  return key !== null && before?.key?.startsWith(`${key}+`) ? Number(before.key.slice(key.length + 1)) || 0 : null;
}

export function evaluateWatchdog({ state, items, nowMs, deploying }: {
  state: WatchdogState | null;
  items: ReadonlyArray<SystemHealthItem>;
  nowMs: number;
  deploying: boolean;
}) {
  const { observations, history, gap } = readState(state, nowMs);
  const alerts: Issue[] = [];
  const recovered: Issue[] = [];

  const close = (observation: Observation) => {
    observations.delete(observation.id);
    if (observation.lastAlert !== null) {
      history.set(observation.id, { id: observation.id, at: observation.lastAlert,
        level: reportedLevel(observation), key: observation.key ?? null });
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
    let previous = observations.get(id);
    // The check knows for itself which incidents are still open; its own steady period is over when one is not.
    const openIncidents = typeof item.meta?.openIncidents === "string" ? item.meta.openIncidents.split(",") : null;
    if (openIncidents && previous && previous.lastAlert !== null && typeof previous.key === "string" && !openIncidents.includes(previous.key)) {
      recovered.push({ id, label, detail: "已恢复正常" });
      close(previous);
      previous = undefined;
    }
    if (deploying && (item.meta?.service || id === "web-push") && status !== "ok") {
      if (previous && previous.lastAlert === null) observations.delete(id);
      continue;
    }
    // pushMuted: another check reports the same cause (or the page alone is enough), so this one neither starts nor ends anything.
    const muted = item.meta?.pushMuted === true && status !== "ok";
    if (status === "unknown" || muted) {
      // Neither confirms nor clears anything: timers keep their start, samples are counted afresh.
      // A muted sample is known to be abnormal, so it does not undo the ones before it.
      if (previous) observations.set(id, { ...previous, rounds: muted ? previous.rounds : 0, urgentRounds: 0, okSince: null, okRounds: 0 });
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
    const before = history.get(id);
    // impactMs: the check measured how long the outage has really lasted, also before the first sample and while it looks
    // better for a moment. Only that decides then.
    const measured = impactMs(item);
    const covered = coveredImpact(before, urgency.key);
    const impact = measured === null ? null : measured - (covered ?? 0);
    const level: Level = urgency.urgent ? 3 : status === "error" || impact !== null ? 2 : 1;
    // A failure right after a short ok belongs to the reported incident, but its duration starts over.
    const continued = previous && !previous.okSince ? previous : undefined;
    const since = continued?.since ?? nowMs;
    const errorSince = status !== "error" ? null : continued?.errorSince ?? nowMs;
    const rounds = (gap ? 0 : continued?.rounds ?? 0) + 1;
    const open = previous && previous.lastAlert !== null ? previous : undefined;
    const openKey = open ? reportedKey(open, urgency.key) : null;
    // A different commit or deployment is a new failure and is confirmed afresh.
    const sameFailure = continued && continued.seenKey === urgency.key ? continued : undefined;
    const urgentRounds = urgency.urgent ? (gap ? 0 : sameFailure?.urgentRounds ?? 0) + 1 : 0;
    const urgentSince = urgency.urgent ? sameFailure?.urgentSince ?? nowMs : null;
    const errorLasted = rounds >= CONFIRM_ROUNDS && (impact !== null ? impact >= ERROR_MS
      : errorSince !== null && nowMs - errorSince >= Math.max(ERROR_MS, refreshMs(item)));
    const warningLasted = impact === null && rounds >= CONFIRM_ROUNDS && nowMs - since >= Math.max(WARNING_MS, refreshMs(item));
    const ready = level === 3 ? urgentRounds >= CONFIRM_ROUNDS : errorLasted || warningLasted;
    // A worse problem than the reported one must itself have lasted, not just the milder one before it.
    const worse = level === 3 ? ready : errorLasted;

    const reported = open && reportedLevel(open);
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
    else if (level === 3 && before.level === 3) notify = nowMs - before.at >= URGENT_REPEAT_MS ? ready : ready && nowMs - urgentSince! >= ERROR_MS;
    else notify = level > before.level ? worse : ready && nowMs - before.at >= REPEAT_MS;

    if (notify) alerts.push({ id, label, detail });
    // Told before this check was missing for a while (the switch was off, an older version ran): its end is still due.
    const told = openIncidents && !open && before && urgency.key !== null && before.key === urgency.key ? before : undefined;
    observations.set(id, {
      id, label, detail, status, since, errorSince, rounds, urgentRounds, urgentSince,
      seenKey: urgency.key, okSince: null, okRounds: 0, calmSince: calmed ? null : calmSince,
      lastAlert: notify || calmed ? nowMs : previous?.lastAlert ?? told?.at ?? null,
      alertedStatus: notify || calmed ? status : previous?.alertedStatus,
      level: notify || calmed ? level : reported ?? told?.level,
      key: notify ? urgency.key : told ? told.key : openKey,
    });
  }
  for (const item of current) {
    const { coveredBy, incidentId } = item.meta ?? {};
    if (item.status === "ok" || typeof coveredBy !== "string" || typeof incidentId !== "string") continue;
    if ((observations.get(coveredBy)?.lastAlert ?? null) === null || observations.get(item.id)?.lastAlert) continue;
    history.set(item.id, { id: item.id, at: nowMs, level: 2, key: `${incidentId}+${impactMs(item) ?? 0}` });
  }
  return {
    state: { at: nowMs, observations: [...observations.values()], history: [...history.values()] },
    alerts,
    recovered,
  };
}
