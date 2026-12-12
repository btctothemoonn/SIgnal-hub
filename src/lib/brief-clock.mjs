// Keep the resident scheduler free of TypeScript transformation and data providers.
/** @typedef {Record<string, string | undefined>} EnvLike */
/** @typedef {{ now?: Date, env?: EnvLike, shouldRetry?: boolean }} ClockOptions */

const DEFAULT_SCHEDULE_HOURS = [0, 8, 16];

/** @param {string | undefined} raw */
export function csvValues(raw) {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** @param {Date} date */
export function getShanghaiParts(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

/** @param {number} value */
export function pad2(value) {
  return String(value).padStart(2, "0");
}

/** @param {EnvLike} env */
function getDailyBriefScheduleHours(env) {
  const configured = csvValues(env.DAILY_BRIEF_SCHEDULE_HOURS)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 23);
  return configured.length > 0
    ? Array.from(new Set(configured)).sort((left, right) => left - right)
    : [...DEFAULT_SCHEDULE_HOURS];
}

/** @param {ClockOptions} [options] */
export function getDailyBriefScheduleSlot({
  now = new Date(),
  env = process.env,
} = {}) {
  const parts = getShanghaiParts(now);
  const scheduleHours = getDailyBriefScheduleHours(env);
  let hour = scheduleHours.findLast((candidate) => candidate <= parts.hour);
  let dayOffset = 0;
  if (hour === undefined) {
    hour = scheduleHours[scheduleHours.length - 1];
    dayOffset = -1;
  }
  const scheduledAt = new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day + dayOffset,
      hour - 8,
    ),
  );
  const scheduledParts = getShanghaiParts(scheduledAt);
  const dateKey = `${scheduledParts.year}-${pad2(scheduledParts.month)}-${pad2(scheduledParts.day)}`;
  return {
    dateKey,
    hour,
    key: `${dateKey}@${pad2(hour)}`,
    scheduledAt: scheduledAt.toISOString(),
  };
}

/** @param {ClockOptions} [options] */
export function getNextDailyBriefScheduleAt({
  now = new Date(),
  env = process.env,
} = {}) {
  const parts = getShanghaiParts(now);
  const scheduleHours = getDailyBriefScheduleHours(env);
  const localDayStartUtc =
    Date.UTC(parts.year, parts.month - 1, parts.day) - 8 * 60 * 60 * 1000;
  for (const hour of scheduleHours) {
    const candidate = localDayStartUtc + hour * 60 * 60 * 1000;
    if (candidate > now.getTime()) return new Date(candidate).toISOString();
  }
  return new Date(
    localDayStartUtc +
      24 * 60 * 60 * 1000 +
      scheduleHours[0] * 60 * 60 * 1000,
  ).toISOString();
}

const INTERVAL_MS = 45 * 60_000;
/** @param {Date} now @param {EnvLike} env */
export function getIntradayWindow(now, env) {
  const start = Date.parse(getDailyBriefScheduleSlot({ now, env }).scheduledAt);
  const index = Math.floor((now.getTime() - start) / INTERVAL_MS);
  return {
    slot: index > 0 ? start + index * INTERVAL_MS : null,
    nextAt: Math.min(start + (index + 1) * INTERVAL_MS, Date.parse(getNextDailyBriefScheduleAt({ now, env }))),
  };
}

const DEFAULT_WORKER_INTERVAL_MS = 15 * 60 * 1000;
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/** @param {string | undefined} raw @param {number} fallback */
function positiveInt(raw, fallback) {
  const parsed = Number(raw?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** @param {EnvLike} [env] */
export function isDailyBriefPrewarmEnabled(env = process.env) {
  const raw = env.DAILY_BRIEF_ENABLED?.trim().toLowerCase();
  return !raw || !FALSE_VALUES.has(raw);
}

/** @param {EnvLike} [env] */
export function getDailyBriefWorkerIntervalMs(env = process.env) {
  return positiveInt(env.DAILY_BRIEF_WORKER_INTERVAL_MS, DEFAULT_WORKER_INTERVAL_MS);
}

/** @param {ClockOptions} [options] */
export function getDailyBriefNextRunDelayMs({
  now = new Date(),
  env = process.env,
} = {}) {
  return Math.max(
    1_000,
    Date.parse(getNextDailyBriefScheduleAt({ now, env })) - now.getTime(),
  );
}

/** @param {ClockOptions} [options] */
export function getDailyBriefWorkerDelayMs({
  now = new Date(),
  env = process.env,
  shouldRetry = false,
} = {}) {
  const scheduleDelayMs = getDailyBriefNextRunDelayMs({ now, env });
  return shouldRetry
    ? Math.min(getDailyBriefWorkerIntervalMs(env), scheduleDelayMs)
    : scheduleDelayMs;
}
