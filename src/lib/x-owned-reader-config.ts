import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const X_OWNED_READER_DEFAULT_USERNAMES = [
  "hzzzz666", "photoncap", "woody168888", "fi56622380", "chaoxiangooo", "1kbxx", "fffffiyes_yu",
] as const;

export type XOwnedReaderConfig = {
  enabled: boolean;
  allowlist: string[];
  pythonPath: string;
  bridgePath: string;
  sessionDbPath: string;
  cooldownFilePath: string;
  intervalMs: number;
  maxRequests: number;
  deadlineMs: number;
  minIntervalMs: number;
  maxPages: number;
  staleAfterMs: number;
  softCooldownEnabled: boolean;
  structuralIsolateAfter: number;
  structuralRetryMs: number;
  unavailableRetryMs: number;
  auditEnabled: boolean;
  activityTiers: boolean;
  failoverEnabled: boolean;
  /** PM #107: takeover may qualify as soon as an outage is recognised (about 3 minutes instead of 10 to 13). */
  detect985?: boolean;
  /** PM #98 香港与洛杉矶互相顶班（X_MUTUAL_BACKUP_ENABLED，默认关）。关闭时与没有这项功能时完全一致。 */
  mutualBackup: boolean;
  /** 洛杉矶节点名（与收件端 X_READER_LA_NODE 一致，默认 la-1）。 */
  laNode: string;
};
export type XOwnedReaderEnv = Record<string, string | undefined>;

export function normalizeXOwnedUsername(value: unknown): string {
  if (typeof value !== "string") return "";
  const username = value.trim().replace(/^@+/, "");
  return /^[A-Za-z0-9_]{1,15}$/.test(username) ? username.toLowerCase() : "";
}

type KnownHistoryGap = {
  username: string;
  historyGapFromAt: string;
  historyGapThroughAt: string;
  acknowledgedOn: string;
  reason: string;
};

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function parseKnownHistoryGaps(value: unknown): KnownHistoryGap[] {
  if (!Array.isArray(value)) return [];
  return value.filter((gap): gap is KnownHistoryGap => {
    if (!gap || typeof gap !== "object" || Array.isArray(gap)) return false;
    const { username, historyGapFromAt, historyGapThroughAt, acknowledgedOn, reason } = gap;
    return username !== "" && normalizeXOwnedUsername(username) === username &&
      isUtcTimestamp(historyGapFromAt) && isUtcTimestamp(historyGapThroughAt) &&
      historyGapFromAt < historyGapThroughAt &&
      typeof acknowledgedOn === "string" && isUtcTimestamp(`${acknowledgedOn}T00:00:00.000Z`) &&
      typeof reason === "string" && reason.trim().length > 0;
  });
}

export function loadKnownHistoryGaps(path: string): KnownHistoryGap[] {
  try {
    return parseKnownHistoryGaps(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // An unreadable acknowledgement list must leave every gap eligible for alerts.
    return [];
  }
}

const knownGaps = loadKnownHistoryGaps(resolve(process.cwd(), "config", "x-owned-reader-known-gaps.json"));

export function findKnownHistoryGap(username: string, fromAt?: string | null, throughAt?: string | null) {
  if (!fromAt || !throughAt) return;
  const key = normalizeXOwnedUsername(username);
  if (!key) return;
  return knownGaps.find(gap => gap.username === key &&
    gap.historyGapFromAt === fromAt && gap.historyGapThroughAt === throughAt);
}

function positive(raw: string | undefined, fallback: number) {
  const value = Number(raw?.trim());
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export const X_OWNED_STALE_FLOOR_MS = 600_000;
export const X_OWNED_STALE_SLACK_MS = 720_000;
export const X_OWNED_SOFT_COOLDOWN_CAP_MS = 12 * 60_000;
export const X_OWNED_SOFT_COOLDOWN_INTERVAL_LIMIT_MS = 15 * 60_000;
export const X_OWNED_SOFT_COOLDOWN_REQUEST_RATIO = 0.7;
export const X_OWNED_STRUCTURAL_ISOLATE_AFTER = 5;
export const X_OWNED_STRUCTURAL_RETRY_MS = 6 * 60 * 60_000;

export function ownedReaderStaleAfterMs(intervalMs: number, override?: number | null) {
  if (typeof override === "number" && Number.isInteger(override) && override > 0) return override;
  return Math.max(X_OWNED_STALE_FLOOR_MS, intervalMs + X_OWNED_STALE_SLACK_MS);
}

export function xOwnedReaderSoftCooldownMs(config: Pick<XOwnedReaderConfig, "softCooldownEnabled" | "intervalMs" | "minIntervalMs">) {
  if (!config.softCooldownEnabled || config.intervalMs >= X_OWNED_SOFT_COOLDOWN_INTERVAL_LIMIT_MS) return null;
  return Math.max(config.minIntervalMs, Math.min(config.intervalMs, X_OWNED_SOFT_COOLDOWN_CAP_MS));
}

function enabledFlag(raw: string | undefined, fallback: boolean) {
  if (raw === undefined || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

export function getXOwnedReaderConfig(env: XOwnedReaderEnv = process.env): XOwnedReaderConfig {
  const rawAllowlist = env.X_OWNED_READER_USERNAMES;
  const allowlist = rawAllowlist === undefined
    ? [...X_OWNED_READER_DEFAULT_USERNAMES]
    : [...new Set(rawAllowlist.split(/[\s,，]+/).map(normalizeXOwnedUsername).filter(Boolean))];
  // Unset interval defaults to 10 minutes. The floor stays 5 minutes so an
  // explicit smaller value cannot go below it, and a 10 minute production env
  // is not shortened.
  const intervalMs = Math.max(300_000, positive(env.X_OWNED_READER_INTERVAL_MS, 600_000));
  return {
    enabled: ["1", "true", "yes", "on"].includes(env.X_OWNED_READER_ENABLED?.trim().toLowerCase() || ""),
    allowlist,
    pythonPath: env.X_OWNED_READER_PYTHON?.trim() || "python3",
    bridgePath: env.X_OWNED_READER_BRIDGE_PATH?.trim() || resolve(process.cwd(), "scripts", "x-owned-reader-bridge.py"),
    sessionDbPath: env.X_OWNED_READER_SESSION_DB?.trim() || "",
    cooldownFilePath: env.X_OWNED_READER_COOLDOWN_FILE?.trim() || "",
    intervalMs,
    maxRequests: Math.min(80, positive(env.X_OWNED_READER_MAX_REQUESTS, 80)),
    deadlineMs: Math.min(180_000, positive(env.X_OWNED_READER_DEADLINE_MS, 180_000)),
    minIntervalMs: Math.max(2_000, positive(env.X_OWNED_READER_MIN_INTERVAL_MS, 2_000)),
    maxPages: Math.min(5, positive(env.X_OWNED_READER_MAX_PAGES, 5)),
    staleAfterMs: ownedReaderStaleAfterMs(intervalMs, positive(env.X_OWNED_READER_STALE_AFTER_MS, 0) || null),
    softCooldownEnabled: enabledFlag(env.X_OWNED_READER_SOFT_COOLDOWN, true),
    structuralIsolateAfter: positive(env.X_OWNED_READER_STRUCTURAL_ISOLATE_AFTER, X_OWNED_STRUCTURAL_ISOLATE_AFTER),
    structuralRetryMs: positive(env.X_OWNED_READER_STRUCTURAL_RETRY_MS, X_OWNED_STRUCTURAL_RETRY_MS),
    unavailableRetryMs: positive(env.X_OWNED_READER_UNAVAILABLE_RETRY_MS, 6 * 60 * 60_000),
    auditEnabled: ["1", "true", "yes", "on"].includes(env.X_985_AUDIT_ENABLED?.trim().toLowerCase() || ""),
    activityTiers: enabledFlag(env.X_OWNED_READER_ACTIVITY_TIERS, false),
    failoverEnabled: enabledFlag(env.X_985_FAILOVER_ENABLED, true) && enabledFlag(env.MONITOR985_ENABLED, false),
    // Same switch as is985DetectEnabled; not imported, because the LA package ships this file on its own.
    detect985: enabledFlag(env.X_985_DETECT_ENABLED, false) && enabledFlag(env.MONITOR985_ENABLED, false),
    mutualBackup: enabledFlag(env.X_MUTUAL_BACKUP_ENABLED, false),
    laNode: env.X_READER_LA_NODE?.trim() || "la-1",
  };
}

export function selectXOwnedReaderAccounts(usernames: readonly string[], config: XOwnedReaderConfig): string[] {
  const allowed = new Set(config.allowlist);
  const seen = new Set<string>();
  return usernames.filter((username) => {
    const key = normalizeXOwnedUsername(username);
    if (!key || !allowed.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
