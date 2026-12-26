import { existsSync, readFileSync } from "node:fs";
import { APEWIRE_STATUS_KEY, apewireNewsEnabled, apewireStatusStaleMs, type ApeWireStatus } from "./apewire-news.ts";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getMarketAlertsStore } from "./market-alerts-store.ts";
import {
  getMarketAlertWorkerView,
  type MarketAlertHeartbeat,
} from "./market-alerts-health.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import {
  getTelegramPipelineLatestUpdatedAt,
  getTelegramPipelineSnapshot,
} from "./telegram-pipeline-store.ts";
import {
  getXPipelineDb,
  getXPipelineHealth,
  getXPipelineLatestUpdatedAt,
  getXPipelineSnapshot,
  hasRecentXFallback,
} from "./x-pipeline-store.ts";
import { is985DetectEnabled, isX6551WsEnabled } from "./x-pipeline-config.ts";
import { available985, get985Detection, summarize985, X_985_STATE_LABELS, type X985Verdict } from "./x-985-detect.ts";
import { summarizeX6551, X_6551_SCOPE } from "./x-6551-health.ts";
import { getSignalHubSystemdServiceLabel, isSignalHubServiceEnabled } from "./signal-hub-services.ts";
import { isPushHeartbeatStale, readWebPushDiagnostics } from "./web-push-diagnostics.ts";
import { getWebPushConfig } from "./web-push-config.ts";
import type { WorkerHealth } from "./web-push-store.ts";
import { getAlphaSummaryPeriod, getAlphaSummaryRefreshIntervalMs } from "./alpha-summary.ts";
import { getAlphaSummaryPrewarmIntervalMs, getAlphaSummaryPrewarmScopes } from "./alpha-summary-prewarm.ts";
import { readHoldingMonitorHealth } from "./holding-monitor-store.ts";
import { HOLDING_NEWS_STALE_MS, holdingNewsSourceError } from "./holding-news-health.ts";
import { AUTO_UPDATE_UNIT, EQN_NEWS_UNIT } from "./system-health-systemd.ts";
import { summarizeOpsHealth } from "./system-health-ops.ts";
import { findKnownHistoryGap, getXOwnedReaderConfig, ownedReaderStaleAfterMs } from "./x-owned-reader-config.ts";
import { laIngestConfig, readLaHealth, type LaHealthView } from "./x-reader-la-ingest.ts";
import { currentHkNeed, evaluateLaDown, mutualBackupConfig, mutualBackupReasonText, readMutualBackupView } from "./x-mutual-backup.ts";

type EnvLike = Record<string, string | undefined>;
type AlphaSummaryAudience = "signals";

export type SystemHealthStatus = "ok" | "unknown" | "warning" | "error";

export type SystemHealthItem = {
  id: string;
  label: string;
  status: SystemHealthStatus;
  detail: string;
  updatedAt: string | null;
  stale: boolean;
  meta?: Record<string, string | number | boolean | null>;
};

export type SystemHealthSnapshot = {
  generatedAt: string;
  status: SystemHealthStatus;
  items: SystemHealthItem[];
};

export type SystemdServiceState = {
  name: string;
  label?: string;
  activeState: string;
  enabled?: boolean;
  changedAt?: string | null;
  detail?: string;
};

const DEFAULT_STALE_MS = {
  telegram: 15 * 60 * 1000,
  x: 15 * 60 * 1000,
  summary: 2 * 60 * 60 * 1000,
  tiger: 5 * 60 * 1000,
  marketAlerts: 3 * 60 * 1000,
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function parseTime(value: string | null | undefined) {
  if (!value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function isStale(updatedAt: string | null, now: Date, staleMs: number) {
  const updatedAtMs = parseTime(updatedAt);
  return !Number.isFinite(updatedAtMs) || now.getTime() - updatedAtMs > staleMs;
}

function ageLabel(updatedAt: string | null, now: Date) {
  const updatedAtMs = parseTime(updatedAt);
  if (!Number.isFinite(updatedAtMs)) return "no timestamp";
  const minutes = Math.max(0, Math.round((now.getTime() - updatedAtMs) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

export function systemHealthStatusRank(status: SystemHealthStatus) {
  const rank: Record<SystemHealthStatus, number> = {
    ok: 0,
    unknown: 1,
    warning: 2,
    error: 3,
  };
  return rank[status];
}

export function buildSystemHealthSnapshot({
  generatedAt = new Date().toISOString(),
  items,
}: {
  generatedAt?: string;
  items: SystemHealthItem[];
}): SystemHealthSnapshot {
  const status = items.reduce<SystemHealthStatus>(
    (current, item) =>
      systemHealthStatusRank(item.status) > systemHealthStatusRank(current)
        ? item.status
        : current,
    "ok",
  );
  return { generatedAt, status, items };
}

export function summarizeServiceState(state: SystemdServiceState): SystemHealthItem {
  const activeState = state.activeState.trim() || "unknown";
  const status: SystemHealthStatus =
    activeState === "active"
      ? "ok"
      : activeState === "unknown"
        ? "unknown"
        : "error";

  return {
    id: `service-${state.name}`,
    label: state.label ?? getSignalHubSystemdServiceLabel(state.name),
    status,
    detail: [activeState, state.detail ?? ""].filter(Boolean).join(" · "),
    updatedAt: null,
    stale: false,
    meta: { service: state.name, activeState },
  };
}

export function summarizeMarketAlertsHeartbeat({
  id,
  label,
  heartbeat,
  now = new Date(),
  staleMs = DEFAULT_STALE_MS.marketAlerts,
}: {
  id: string;
  label: string;
  heartbeat: MarketAlertHeartbeat | null;
  now?: Date;
  staleMs?: number;
}): SystemHealthItem {
  if (!heartbeat) {
    return {
      id,
      label,
      status: "warning",
      detail: "worker heartbeat missing",
      updatedAt: null,
      stale: true,
    };
  }

  const view = getMarketAlertWorkerView(
    heartbeat,
    now.getTime(),
  );
  const fallbackStale = isStale(heartbeat.updatedAt, now, staleMs);
  const stale = view.stale || fallbackStale;
  const status: SystemHealthStatus =
    view.tone === "danger" ? "error" : view.online && !stale ? "ok" : "warning";
  return {
    id,
    label,
    status,
    detail: [
      view.detail || heartbeat.status,
      ageLabel(heartbeat.updatedAt, now),
      stale ? "stale" : "",
      view.lastError ? `last error: ${view.lastError}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    updatedAt: heartbeat.updatedAt,
    stale,
    meta: {
      worker: heartbeat.worker,
      workerStatus: heartbeat.status,
    },
  };
}

function healthErrorItem(id: string, label: string, error: unknown): SystemHealthItem {
  return {
    id,
    label,
    status: "error",
    detail: errorMessage(error),
    updatedAt: null,
    stale: true,
  };
}

function telegramHealthItem(now: Date): SystemHealthItem {
  try {
    const snapshot = getTelegramPipelineSnapshot(0);
    const updatedAt =
      getTelegramPipelineLatestUpdatedAt() ||
      snapshot.refresh?.finishedAt ||
      snapshot.refresh?.cacheFetchedAt ||
      null;
    const stale = isStale(updatedAt, now, DEFAULT_STALE_MS.telegram);
    const hasError = snapshot.status === "error" || snapshot.errors.length > 0;
    const status: SystemHealthStatus = hasError
      ? "error"
      : stale || !snapshot.isConnected
        ? "warning"
        : "ok";
    return {
      id: "telegram",
      label: "Telegram 采集",
      status,
      detail:
        snapshot.errors[0] ||
        `${snapshot.channels.length} channels · ${snapshot.status} · ${ageLabel(updatedAt, now)}`,
      updatedAt,
      stale,
      meta: {
        provider: snapshot.provider,
        mode: snapshot.mode,
        channelCount: snapshot.channels.length,
        connected: snapshot.isConnected,
      },
    };
  } catch (error) {
    return healthErrorItem("telegram", "Telegram 采集", error);
  }
}

function x6551HealthItem(now: Date): SystemHealthItem {
  try {
    return summarizeX6551(getXPipelineHealth(X_6551_SCOPE), now);
  } catch {
    return healthErrorItem("x-6551-wss", "X 6551 实时通道", "无法读取 6551 通道状态");
  }
}

function xHealthItem(now: Date, realtime: SystemHealthItem | null): SystemHealthItem {
  try {
    const snapshot = getXPipelineSnapshot(0);
    const updatedAt = getXPipelineLatestUpdatedAt();
    const stale = isStale(updatedAt, now, DEFAULT_STALE_MS.x);
    const hasError = snapshot.status === "error" || snapshot.errors.length > 0;
    const status: SystemHealthStatus = hasError
      ? "error"
      : stale || !snapshot.isConnected
        ? "warning"
        : "ok";
    const summary = snapshot.errors[0] ||
      `${snapshot.watchAccounts.length} accounts · ${snapshot.status} · ${ageLabel(updatedAt, now)}`;
    let detail = summary;
    if (realtime?.updatedAt && realtime.status !== "ok") {
      const fallback = hasRecentXFallback(new Date(now.getTime() - DEFAULT_STALE_MS.x).toISOString());
      detail = `${summary} · 6551 断线，${fallback ? "正由自有读者/985 补采" : "暂无近期补采记录"}`;
    }
    return {
      id: "x",
      label: "X 采集",
      status,
      detail,
      updatedAt,
      stale,
      meta: {
        provider: snapshot.provider,
        accountCount: snapshot.watchAccounts.length,
        connected: snapshot.isConnected,
        pointsUsed: snapshot.usage?.pointsUsed ?? null,
      },
    };
  } catch (error) {
    return healthErrorItem("x", "X 采集", error);
  }
}

const MONITOR985_UNIT = "signal-hub-monitor985";
const OWNED_READER_UNIT = "signal-hub-x-owned-reader";
const unitDown = (states: SystemdServiceState[], name: string) => {
  const unit = states.find(entry => entry.name === name);
  return Boolean(unit && !["active", "unknown"].includes(unit.activeState.trim() || "unknown"));
};

/** Hong Kong's reader is off, stopped, has no author left whose check is current, or counts as stopped for the mutual backup. */
function hkReaderDown(item: SystemHealthItem | null, now: Date, states: SystemdServiceState[]) {
  if (!item || unitDown(states, OWNED_READER_UNIT)) return true;
  const meta = item.meta;
  if (!meta || meta.accountCount === undefined) return item.status === "error";
  const assigned = Number(meta.accountCount) - Number(meta.unavailableCount);
  return Boolean(meta.stopReason) || assigned <= 0 || Number(meta.failedCount) >= assigned || Number(meta.staleCount) >= assigned
    || currentHkNeed(getXPipelineDb(), now.getTime()).needed;
}

/** Los Angeles by the mutual backup's own rule (95 minutes without a word or a successful round, or stopped for good). Never heard of: not there. */
function laReaderDown(env: EnvLike, now: Date) {
  const la = evaluateLaDown(getXPipelineDb(), getXOwnedReaderConfig(env).laNode, now.getTime());
  return !la.seen || la.down;
}

/**
 * PM #107 (X_985_DETECT_ENABLED only). The overall X item no longer repeats a 985 fault or turns a quiet feed into one:
 * the 985 item, the reader items and the service items each report their own cause. What is left here is the case none
 * of them covers, no working source at all.
 */
export function summarizeXOverall(base: SystemHealthItem, verdict: X985Verdict, allSourcesDown: boolean): SystemHealthItem {
  if (base.updatedAt === null && base.status === "error" && !base.meta) return base; // the database could not be read
  const { state, active } = verdict;
  return { ...base, stale: false, status: allSourcesDown ? "error" : "ok",
    detail: allSourcesDown ? "全部来源失效：985 实时流和定时补查都不可用，香港和洛杉矶读取器也没有在工作"
      : `${base.meta?.accountCount ?? 0} 位作者 · 985 ${active && verdict.recovering ? "恢复观察中" : X_985_STATE_LABELS[state]}`,
    meta: { ...base.meta, ...(allSourcesDown ? { allSourcesDown: true } : {}) } };
}

function x985HealthItems(env: EnvLike, now: Date, base: SystemHealthItem, ownedReader: SystemHealthItem | null, serviceStates: SystemdServiceState[]): SystemHealthItem[] {
  try {
    const { record, verdict, nowMs } = get985Detection(getXPipelineDb(), now.getTime());
    const processDown = unitDown(serviceStates, MONITOR985_UNIT);
    const { sse, rest } = available985(record, verdict, nowMs);
    const allDown = (processDown || (!sse && !rest)) && hkReaderDown(ownedReader, now, serviceStates) && laReaderDown(env, now);
    const cause = processDown ? { id: `service-${MONITOR985_UNIT}`, text: "采集进程未运行" } : allDown ? { id: "x", text: "全部来源失效" } : null;
    return [summarizeXOverall(base, verdict, allDown), summarize985(record, verdict, nowMs, cause)];
  } catch {
    return [base, healthErrorItem("x-985", "X 985 实时源", "无法读取 985 状态")];
  }
}

type XOwnedCoverageHealthInput = {
  enabled: boolean;
  accounts: {
    username: string;
    route: string;
    lastSuccessfulCheckAt: string | null;
    status: string;
    stale?: boolean;
    reason?: string | null;
    structuralIsolated?: boolean;
    unavailableSinceAt?: string | null;
    unavailableReason?: string | null;
    historyGapFromAt?: string | null;
    historyGapThroughAt?: string | null;
    replyCoverageComplete?: boolean | null;
    subscriberContentExcluded?: number;
    cooling?: boolean;
    nextRetryAt?: string | null;
  }[];
};

function shanghaiClock(value: string | null | undefined) {
  const ms = Date.parse(value ?? "");
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" }).format(new Date(ms));
}

function ownedCoverageAccountStale(account: { stale?: boolean; lastSuccessfulCheckAt: string | null }, now: Date, staleAfterMs: number) {
  if (typeof account.stale === "boolean") return account.stale;
  return isStale(account.lastSuccessfulCheckAt, now, staleAfterMs);
}

function ownedCoverageStructural(account: { structuralIsolated?: boolean; reason?: string | null }) {
  return account.structuralIsolated === true || account.reason === "structural_isolated";
}

export function summarizeXOwnedReaderCoverage({
  snapshot, now = new Date(), staleAfterMs = ownedReaderStaleAfterMs(300_000),
}: {
  snapshot: XOwnedCoverageHealthInput;
  now?: Date;
  staleAfterMs?: number;
}): SystemHealthItem | null {
  if (!snapshot.enabled) return null;
  const owned = snapshot.accounts.filter(account => account.route === "owned-reader");
  const unavailable = owned.filter(account => account.reason === "account_unavailable");
  const assigned = owned.filter(account => account.reason !== "account_unavailable");
  const labels: Record<string, string> = { protected: "受保护", suspended: "已停用", not_found: "未找到", deactivated: "已注销" };
  const unavailableNote = unavailable.length ? " · 账号不可用 " + unavailable.map(account => {
    const ms = Date.parse(account.unavailableSinceAt || "");
    const since = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC 起" : "";
    const reason = labels[account.unavailableReason || ""] || "原因未提供";
    return `@${account.username}（${reason}${since ? "，" + since : ""}）`;
  }).join("、") : "";
  const staleCount = assigned.filter(account => ownedCoverageAccountStale(account, now, staleAfterMs)).length;
  // A rate-limit cooldown whose last checks are still within the freshness window is waiting, not failing.
  const cooling = assigned.filter(account => account.cooling === true && account.status === "paused" && !ownedCoverageAccountStale(account, now, staleAfterMs));
  const coolingSet = new Set(cooling);
  const failedCount = assigned.filter(account => !coolingSet.has(account) && ["error", "paused", "failed"].includes(account.status)).length;
  const structuralCount = assigned.filter(ownedCoverageStructural).length;
  const historyGapCount = assigned.filter(account => account.historyGapThroughAt &&
    !findKnownHistoryGap(account.username, account.historyGapFromAt, account.historyGapThroughAt)).length;
  const incompleteCount = assigned.filter(account => account.status === "incomplete" && !ownedCoverageStructural(account)).length;
  const replyIncomplete = assigned.filter(account => account.replyCoverageComplete !== true).length;
  const subscriberContentExcluded = assigned.reduce((sum, account) => sum + Math.max(0, account.subscriberContentExcluded || 0), 0);
  const successfulTimes = assigned.map(account => account.lastSuccessfulCheckAt).filter((value): value is string => Boolean(value));
  // A pause without a retry time (login challenge, 403) lasts until someone steps in; same rule as x-mutual-backup.ts.
  const stopReason = owned.find(account => account.status === "paused" && !account.nextRetryAt && account.reason && account.reason !== "disabled")?.reason ?? null;
  const oldest = successfulTimes.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  const detail = failedCount ? `自有补采异常或暂停：${failedCount}/${assigned.length} 位`
    : !owned.length ? "自有补采已启用，尚未分配博主"
    : !assigned.length ? "自有补采等待账号恢复"
    : staleCount ? `自有补采检查逾期或尚未完成：${staleCount}/${assigned.length} 位`
    : incompleteCount ? `自有补采检查不完整：${incompleteCount}/${assigned.length} 位`
    : structuralCount ? `自有补采结构隔离 ${structuralCount} 位`
    : `自有补采试运行：${assigned.length} 位公开主帖与引用检查正常`;
  const structuralNote = structuralCount && (failedCount || staleCount || incompleteCount) ? ` · 结构隔离 ${structuralCount} 位` : "";
  const resumeAt = shanghaiClock(cooling.map(account => account.nextRetryAt).find(Boolean));
  const coolingNote = cooling.length ? ` · X 限流冷却中，主帖检查仍在时效内${resumeAt ? `，约 ${resumeAt} 恢复` : ""}` : "";
  return {
    id: "x-owned-reader", label: "X VPS 采集",
    status: failedCount ? "error" : staleCount || incompleteCount || structuralCount || historyGapCount || subscriberContentExcluded || !owned.length ? "warning" : "ok",
    detail: detail + structuralNote + coolingNote + unavailableNote + (failedCount && staleCount ? ` · ${staleCount} 位检查逾期` : "") + (historyGapCount ? ` · ${historyGapCount} 位有未核实历史缺口` : "") + (replyIncomplete ? ` · ${replyIncomplete} 位回复覆盖待确认` : "") + (subscriberContentExcluded ? ` · ${subscriberContentExcluded} 条付费订阅正文未覆盖` : ""),
    updatedAt: successfulTimes.length === assigned.length ? oldest : null,
    stale: staleCount > 0,
    meta: { trial: true, accountCount: owned.length, unavailableCount: unavailable.length, staleCount, failedCount, coolingCount: cooling.length, incompleteCount, structuralIncomplete: structuralCount, historyGapCount, replyIncomplete, subscriberContentExcluded, ...(stopReason ? { stopReason } : {}) },
  };
}

/**
 * 洛杉矶 X 读取器（签名推送）。仅在 Web 槽位同时有开关和凭据时出现；关闭时健康页与现在完全一样。
 * 显示香港最后一次收到推送的时间、洛杉矶自报的冷却/暂停、待推积压和 24 小时入库量；作者与香港自有读者重叠时提示。
 */
export function summarizeLaReader(view: LaHealthView, now: Date, ownedAllowlist: readonly string[] = [], envSecretPresent = false, laCoveringHk = false): SystemHealthItem {
  const id = "x-reader-la";
  const label = "X 洛杉矶采集";
  if (!view.receivedAt || !view.status) {
    return { id, label, status: "warning", detail: "已开启接收，尚未收到洛杉矶推送", updatedAt: null, stale: true };
  }
  const st = view.status;
  const staleMs = Math.max(3 * st.intervalMs, 90 * 60_000);
  const stale = isStale(view.receivedAt, now, staleMs);
  const pause = st.pause;
  const manual = !!pause && pause.nextRetryAt === null;
  const cooling = !!pause && !!pause.nextRetryAt && Date.parse(pause.nextRetryAt) > now.getTime();
  const owned = new Set(ownedAllowlist);
  // 洛杉矶替香港读时，它自报的名单里本来就有香港作者（PM #98），不算重叠。
  const overlap = laCoveringHk ? 0 : st.authors.filter(name => owned.has(name)).length;
  const noAuthors = st.authors.length === 0;
  const parts = [
    noAuthors ? "洛杉矶未配置作者" : null,
    `最后推送 ${ageLabel(view.receivedAt, now)}`,
    manual ? `已停：${pause!.reason}，需运维处理` : cooling ? `冷却中（${pause!.reason}）至 ${shanghaiClock(pause!.nextRetryAt)}` : null,
    `24h ${view.batches24h} 批 ${view.tweets24h} 条${view.skipped24h ? `（未关注跳过 ${view.skipped24h}）` : ""}`,
    view.conflicts24h ? `作者冲突隔离 ${view.conflicts24h} 条` : null,
    st.lastReason && ["outbox_full", "disk_watermark", "outbox_write_failed"].includes(st.lastReason) ? `洛杉矶本地存储告警：${st.lastReason}` : null,
    envSecretPresent ? "共享环境里有 X_READER_LA_PUSH_SECRET，应移除（只用 Web 凭据）" : null,
    st.outboxDepth ? `待推 ${st.outboxDepth}` : null,
    overlap ? `与香港自有读者重叠 ${overlap} 位` : null,
    stale ? "stale" : null,
  ].filter(Boolean);
  return {
    id, label,
    status: manual ? "error" : stale || cooling || noAuthors || overlap > 0 || st.outboxDepth > 0 || view.conflicts24h > 0 || envSecretPresent ||
      ["outbox_full", "disk_watermark", "outbox_write_failed"].includes(st.lastReason ?? "") ? "warning" : "ok",
    detail: parts.join(" · "), updatedAt: view.receivedAt, stale,
    meta: { lastReadAt: st.lastReadAt, pauseReason: pause?.reason ?? null, nextRetryAt: pause?.nextRetryAt ?? null, outboxDepth: st.outboxDepth, authors: st.authors.length, overlap, conflicts24h: view.conflicts24h },
  };
}

function laReaderHealthItem(env: EnvLike, now: Date): SystemHealthItem | null {
  const config = laIngestConfig(env);
  if (!config.enabled) return null;
  try {
    const mb = mutualBackupConfig(env);
    const covering = mb.enabled ? !!readMutualBackupView(getXPipelineDb(), mb, now.getTime()).query?.report.covering : false;
    return summarizeLaReader(readLaHealth(getXPipelineDb(), config.node, now.getTime()), now, getXOwnedReaderConfig(env).allowlist, config.envSecretPresent, covering);
  } catch {
    return healthErrorItem("x-reader-la", "X 洛杉矶采集", "无法读取洛杉矶推送状态");
  }
}

/**
 * PM #98「X 互相顶班」：只在 X_MUTUAL_BACKUP_ENABLED 时出现（关闭时健康页与现在一样）。显示谁在替谁、两边都停、演练状态。
 */
export function summarizeMutualBackup(view: ReturnType<typeof readMutualBackupView>, now: Date, allSourcesDown = false): SystemHealthItem {
  const id = "x-mutual-backup";
  const label = "X 互相顶班";
  const q = view.query;
  const queryFresh = !!q && now.getTime() - Date.parse(q.at) < 95 * 60_000;
  const parts: string[] = [];
  let status: SystemHealthItem["status"] = "ok";
  if (view.both) {
    status = "error";
    parts.push(`两边都停：香港${mutualBackupReasonText(view.both.hkReason)}，${mutualBackupReasonText(view.both.laReason) || "洛杉矶停采"}；${allSourcesDown ? "985 也不可用" : "只剩 985"}，需运维处理`);
  }
  if (view.answer.needed && !view.both) {
    // 洛杉矶自报已无限期停采（403、登录挑战）时不再说它在替香港。
    if (queryFresh && q!.report.stopped) parts.push(`香港需要顶班（${mutualBackupReasonText(view.answer.reason)}），但洛杉矶自己也停采了（${q!.report.pauseReason ?? "停采"}）`);
    // 洛杉矶是旧版、从没查询过或查询已过期：它不知道要顶班，如实说没有接手（查询时间在下面单独列出）。
    else if (!queryFresh) parts.push(view.answer.reason === "drill" ? "演练：香港回答需要顶班，但洛杉矶没有接手" : `香港停采（${mutualBackupReasonText(view.answer.reason)}），洛杉矶没有接手`);
    else {
      const level = q?.report.covering ? `第 ${q.report.level} 档（${q.report.level === 2 ? "≤40 位、80 次" : "重点作者、≤40 次"}）` : "等洛杉矶下一轮接手";
      parts.push(`${view.answer.reason === "drill" ? "演练：" : ""}洛杉矶正在替香港（${mutualBackupReasonText(view.answer.reason)}）· ${level}`);
    }
    if (status === "ok") status = "warning";
  }
  if (view.covers) {
    parts.push(`香港正在替洛杉矶（${mutualBackupReasonText(view.covers.reason)}，${view.covers.authors.length} 位，自 ${shanghaiClock(view.covers.since)}）`);
    if (status === "ok") status = "warning";
  }
  if (view.drill === "too_far") { parts.push("演练到期时间超过 6 小时，未生效"); if (status === "ok") status = "warning"; }
  if (view.drill === "invalid") { parts.push("演练到期时间格式不对，未生效"); if (status === "ok") status = "warning"; }
  if (!view.hk) parts.push("等香港自有读者第一轮记录");
  if (!q) parts.push("洛杉矶尚未查询（洛杉矶未升级或未开顶班）");
  else if (!queryFresh) { parts.push(`洛杉矶上次查询 ${ageLabel(q.at, now)}`); if (status === "ok") status = "warning"; }
  if (!parts.length || (!view.answer.needed && !view.covers && !view.both)) parts.unshift("两边正常，各读各的");
  return {
    id, label, status, detail: parts.join(" · "), updatedAt: q?.at ?? view.hk?.lastRoundAt ?? null, stale: false,
    meta: { hkNeeds: view.answer.needed, reason: view.answer.reason, laCovering: !!q?.report.covering && !q.report.stopped, laLevel: q?.report.level ?? 0,
      hkCoversLa: !!view.covers, hkCoversLaAuthors: view.covers?.authors.length ?? 0, bothStopped: !!view.both, drill: view.drill, drillUntil: view.drillUntil },
  };
}

function mutualBackupHealthItem(env: EnvLike, now: Date, allSourcesDown = false): SystemHealthItem | null {
  const config = mutualBackupConfig(env);
  if (!config.enabled) return null;
  try {
    return summarizeMutualBackup(readMutualBackupView(getXPipelineDb(), config, now.getTime()), now, allSourcesDown);
  } catch {
    return healthErrorItem("x-mutual-backup", "X 互相顶班", "无法读取顶班状态");
  }
}

async function ownedReaderHealthItem(env: EnvLike, now: Date) {
  if (!isSignalHubServiceEnabled("signal-hub-x-owned-reader", env)) return null;
  try {
    const [{ loadRuntimeConfig }, { getXPipelineConfiguredAccounts }, { getXAccountCoverageSnapshot }] = await Promise.all([
      import("./runtime-config.ts"), import("./x-pipeline-accounts.ts"), import("./x-owned-reader-state.ts"),
    ]);
    const accounts = getXPipelineConfiguredAccounts(await loadRuntimeConfig(), env as NodeJS.ProcessEnv);
    const snapshot = getXAccountCoverageSnapshot(accounts.map(account => account.username), undefined, env, now.getTime());
    const item = summarizeXOwnedReaderCoverage({ snapshot, now });
    // The reader updates its state once per round, so the watchdog waits for the next round to confirm a failure.
    return item && { ...item, meta: { ...item.meta, refreshIntervalMs: getXOwnedReaderConfig(env).intervalMs } };
  } catch {
    return { id: "x-owned-reader", label: "X VPS 采集", status: "error" as const, detail: "无法读取 VPS 采集状态", updatedAt: null, stale: true };
  }
}

function currentSummaryRows(dbPath: string, keys: string[]) {
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const select = "select period_key, model, item_count, status, error, generated_at, updated_at from alpha_summary_cache";
    const current = db.prepare(`${select} where period_key = ?`);
    // Walks alpha_summary_cache_updated_at_idx and stops at the scope's newest row instead of reading every summary.
    const newest = db.prepare(`${select} where substr(period_key, 1, ?) = ? order by updated_at desc limit 1`);
    return keys.flatMap((key) => {
      const prefix = key.slice(0, key.lastIndexOf(":") + 1);
      const row = current.get(key) ?? newest.get(prefix.length, prefix);
      return row ? [row as Record<string, unknown>] : [];
    });
  } finally {
    db?.close();
  }
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function alphaSummaryDbPath(env: EnvLike) {
  return (
    env.SIGNAL_SUMMARY_DB?.trim() ||
    env.ALPHA_SUMMARY_DB?.trim() ||
    getRuntimeDataPath(env, "signal-summary.sqlite")
  );
}

export function summaryHealthItem({
  audience,
  label,
  env,
  now,
}: {
  audience: AlphaSummaryAudience;
  label: string;
  env: EnvLike;
  now: Date;
}): SystemHealthItem {
  const scopes = getAlphaSummaryPrewarmScopes(env);
  const periods = scopes.map((scope) => getAlphaSummaryPeriod({ scope, audience, now, env }));
  let rows: Record<string, unknown>[];
  try {
    rows = currentSummaryRows(alphaSummaryDbPath(env), periods.map((period) => period.key));
  } catch (error) {
    return healthErrorItem(`summary-${audience}`, label, error);
  }
  const checks = periods.map((period) => {
    const prefix = period.key.slice(0, period.key.lastIndexOf(":") + 1);
    const row = rows.find((entry) => entry.period_key === period.key)
      ?? rows.find((entry) => stringValue(entry.period_key).startsWith(prefix));
    const updatedAt = stringValue(row?.updated_at) || stringValue(row?.generated_at) || null;
    const staleMs = Math.max(DEFAULT_STALE_MS.summary,
      getAlphaSummaryRefreshIntervalMs(env, period.scope) + getAlphaSummaryPrewarmIntervalMs(env));
    const stale = isStale(updatedAt, now, staleMs);
    const rowStatus = stringValue(row?.status) || "missing";
    const status: SystemHealthStatus = rowStatus === "error" ? "error"
      : !row || stale || !["generated", "empty"].includes(rowStatus) ? "warning" : "ok";
    return { row, updatedAt, stale, status, detail: [period.scope, rowStatus,
      ageLabel(updatedAt, now), stale ? "stale" : "", stringValue(row?.error)].filter(Boolean).join(": ") };
  });
  const worst = checks.reduce((current, check) =>
    systemHealthStatusRank(check.status) > systemHealthStatusRank(current.status) ? check : current);
  return {
    id: `summary-${audience}`,
    label,
    status: worst.status,
    detail: checks.map((check) => check.detail).join(" · "),
    updatedAt: worst.updatedAt,
    stale: checks.some((check) => check.stale),
    meta: {
      audience,
      model: stringValue(worst.row?.model),
      itemCount: checks.reduce((sum, check) => sum + numberValue(check.row?.item_count), 0),
      healthyScopes: checks.filter((check) => check.status === "ok").length,
      requiredScopes: scopes.length,
      refreshIntervalMs: getAlphaSummaryPrewarmIntervalMs(env),
    },
  };
}

function readJsonFile(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function recordValue(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function tigerHealthItem(env: EnvLike, now: Date): SystemHealthItem {
  const snapshotPath = getRuntimeDataPath(env, "tiger-holdings-snapshot.json");
  const fallbackPath = join(process.cwd(), ".signal-hub", "tiger-holdings-snapshot.json");
  const parsed = readJsonFile(snapshotPath) ?? readJsonFile(fallbackPath);
  const root = recordValue(parsed);
  const data = recordValue(root.data);
  const snapshot = recordValue(data.snapshot);
  const updatedAt =
    stringValue(snapshot.updatedAt) || stringValue(root.savedAt) || null;
  if (!parsed || !updatedAt) {
    return {
      id: "tiger-holdings",
      label: "老虎持仓",
      status: "warning",
      detail: "holding cache missing",
      updatedAt: null,
      stale: true,
    };
  }

  const positions = Array.isArray(snapshot.positions) ? snapshot.positions.length : 0;
  const stale = isStale(updatedAt, now, DEFAULT_STALE_MS.tiger);
  return {
    id: "tiger-holdings",
    label: "老虎持仓",
    status: stale ? "warning" : "ok",
    detail: `${positions} positions · ${ageLabel(updatedAt, now)}${stale ? " · stale" : ""}`,
    updatedAt,
    stale,
    meta: { positions },
  };
}

export function webPushHealthItem(env: EnvLike = process.env, now = new Date()): SystemHealthItem {
  const config = getWebPushConfig(env);
  const base = { id: "web-push", label: "重要通知", updatedAt: null, stale: false };
  if (!config.enabled) return { ...base, status: "ok", detail: "未启用", meta: { enabled: false } };
  if (!config.configured) return { ...base, status: "error", detail: "通知服务配置不完整", meta: { enabled: true, errorCode: config.errorCode } };
  const path = getRuntimeDataPath(env, "web-push.sqlite");
  if (!existsSync(path)) return { ...base, status: "warning", stale: true, detail: "等待通知进程心跳" };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare("SELECT health_json FROM push_worker_health WHERE id=1").get() as { health_json: string } | undefined;
    const health = row ? JSON.parse(row.health_json) as WorkerHealth : null;
    if (!health) return { ...base, status: "warning", stale: true, detail: "等待通知进程心跳" };
    const stale = isPushHeartbeatStale(Date.parse(health.updatedAt), now);
    const meta: Record<string, string | number | boolean | null> = { enabled: true };
    for (const key of ['pending', 'sending', 'retry', 'sent', 'expired']) if (Number.isFinite(health.counts[key])) meta[key] = health.counts[key];
    const errorCode = health.errorCode && /^push_[a-z_]+$/.test(health.errorCode) ? health.errorCode : null;
    if (errorCode) meta.errorCode = errorCode;
    const diagnostics = readWebPushDiagnostics(env, now);
    meta.devices = diagnostics.devices.filter((device) => device.enabled).length;
    const lastDelivery = diagnostics.deliveries[0];
    if (lastDelivery) meta.lastDelivery = `${lastDelivery.kind}:${lastDelivery.state}`;
    const lastOutbox = diagnostics.outbox[0];
    if (lastOutbox) meta.lastOutbox = lastOutbox.source;
    return { ...base, updatedAt: health.updatedAt, stale, status: health.status === 'error' ? 'error' : stale || health.status !== 'live' ? 'warning' : 'ok', detail: health.status === 'error' ? '通知发送异常，请检查服务器配置' : stale ? '通知进程心跳已过期' : health.status === 'live' ? '通知进程运行中' : '等待通知进程就绪', meta };
  } catch { return { ...base, status: "error", detail: "无法读取通知进程状态" }; }
  finally { db?.close(); }
}

export function holdingMonitorHealthItem(env: EnvLike, now: Date): SystemHealthItem {
  const id = "holding-monitor";
  const label = "合约持仓监控心跳";
  try {
    const health = readHoldingMonitorHealth(getRuntimeDataPath(env, "holding-monitor.sqlite"), now.getTime());
    // A non-critical gap (funding/OI, news) shows as a warning, so the watchdog only reports it after 30 minutes.
    return { id, label, status: health.critical || (health.stale && health.status !== "waiting") ? "error" :
      health.status === "error" || health.status === "waiting" ? "warning" : "ok", detail: health.error ||
      (health.stale ? "持仓扫描成功时间已过期" : "持仓扫描正常"), updatedAt: health.updatedAt, stale: health.stale };
  } catch (error) {
    return healthErrorItem(id, label, error);
  }
}

function eqnNewsHealthItem(env: EnvLike, now: Date): SystemHealthItem {
  const id = "eqn-news";
  const label = "EquationNews 心跳";
  const path = env.EQN_NEWS_DB?.trim() || getRuntimeDataPath(env, "eqn-news", "news.sqlite");
  let db: DatabaseSync | undefined;
  try {
    const entry = existsSync(path)
      ? (db = new DatabaseSync(path, { readOnly: true })).prepare("SELECT json FROM eqn_news_state WHERE key='status'").get()
      : undefined;
    const status = entry ? JSON.parse(String(entry.json)) : null;
    const timestamp = Number.isFinite(status?.updatedAt) ? new Date(status.updatedAt).toISOString() : null;
    const stale = isStale(timestamp, now, HOLDING_NEWS_STALE_MS);
    const offline = status && holdingNewsSourceError(status, now.getTime());
    return { id, label, status: !status ? "warning" : stale || offline ? "error" : status.error ? "warning" : "ok",
      detail: !status ? "等待新闻采集心跳" : stale ? "新闻采集心跳已过期" :
        offline || (status.error ? "部分新闻来源出现错误" : "新闻采集正常"), updatedAt: timestamp, stale };
  } catch (error) {
    return healthErrorItem(id, label, error);
  } finally {
    db?.close();
  }
}

// ApeWire is read by the Telegram collector (no unit of its own), so it is checked whenever enabled.
export function apewireHealthItem(env: EnvLike, now: Date): SystemHealthItem {
  const id = "apewire-news";
  const label = "ApeWire 快讯";
  const path = env.EQN_NEWS_DB?.trim() || getRuntimeDataPath(env, "eqn-news", "news.sqlite");
  let db: DatabaseSync | undefined;
  try {
    const entry = existsSync(path)
      ? (db = new DatabaseSync(path, { readOnly: true })).prepare("SELECT json FROM eqn_news_state WHERE key=?").get(APEWIRE_STATUS_KEY)
      : undefined;
    const status = entry ? JSON.parse(String(entry.json)) as ApeWireStatus : null;
    const updatedAt = Number.isFinite(status?.updatedAt) ? new Date(status!.updatedAt).toISOString() : null;
    const stale = isStale(updatedAt, now, apewireStatusStaleMs(status?.syncIntervalMs));
    const meta = { channel: status?.channel ?? null, joined: status?.joined ?? null, lastMessageAt: status?.lastMessageAt ? new Date(status.lastMessageAt).toISOString() : null,
      readError: status?.read?.error ?? null, ingestError: status?.ingest?.error ?? null, pushError: status?.push?.error ?? null };
    if (!status) return { id, label, status: "warning", detail: "等待 Telegram 采集器首次读取 ApeWire 频道", updatedAt: null, stale: false, meta };
    if (stale) return { id, label, status: "error", detail: "ApeWire 读取心跳已过期：Telegram 采集器停止或会话失效", updatedAt, stale, meta };
    // Read, store and push are reported separately; a later success in one part never hides an error in another.
    const errors = [["读取", status.read?.error], ["入库", status.ingest?.error], ["推送", status.push?.error]]
      .filter((entry): entry is [string, string] => Boolean(entry[1])).map(([part, error]) => `${part}：${error}`);
    if (errors.length) return { id, label, status: "error", detail: errors.join("；"), updatedAt, stale, meta };
    if (status.joined === false) return { id, label, status: "warning", detail: `未关注 @${status.channel}：收不到实时更新，只能靠轮询补漏`, updatedAt, stale, meta };
    if (!status.read?.ok) return { id, label, status: "warning", detail: "等待 Telegram 采集器首次读取 ApeWire 频道", updatedAt, stale, meta };
    return { id, label, status: "ok", detail: `已读取 @${status.channel}`, updatedAt, stale, meta };
  } catch (error) {
    return healthErrorItem(id, label, error);
  } finally {
    db?.close();
  }
}

export async function getSystemHealthSnapshot({
  env = process.env,
  now = new Date(),
  serviceStates = [],
}: {
  env?: EnvLike;
  now?: Date;
  serviceStates?: SystemdServiceState[];
} = {}): Promise<SystemHealthSnapshot> {
  const ownedReader = await ownedReaderHealthItem(env, now);
  const laReader = laReaderHealthItem(env, now);
  let marketAlertItems: SystemHealthItem[];
  try {
    const marketHealth = getMarketAlertsStore().readMarketHealth();
    marketAlertItems = [
      summarizeMarketAlertsHeartbeat({
        id: "market-volatility-ws",
        label: "暴涨暴跌实时流",
        heartbeat: marketHealth.volatilityWs,
        now,
      }),
      summarizeMarketAlertsHeartbeat({
        id: "market-volatility-rest",
        label: "暴涨暴跌 REST",
        heartbeat: marketHealth.volatilityRest,
        now,
      }),
      summarizeMarketAlertsHeartbeat({ id: "market-opportunity", label: "做单决策心跳",
        heartbeat: marketHealth.opportunity, now }),
      summarizeMarketAlertsHeartbeat({
        id: "market-squeeze",
        label: "轧空监控",
        heartbeat: marketHealth.squeeze,
        now,
      }),
    ];
  } catch (error) {
    marketAlertItems = [healthErrorItem("market-alerts", "异动监控", error)];
  }
  const eqn = serviceStates.find(service => service.name === EQN_NEWS_UNIT);
  const autoUpdate = serviceStates.find(service => service.name === AUTO_UPDATE_UNIT);
  const realtime = isX6551WsEnabled(env) ? x6551HealthItem(now) : null;
  const xItems = is985DetectEnabled(env) ? x985HealthItems(env, now, xHealthItem(now, realtime), ownedReader, serviceStates) : [xHealthItem(now, realtime)];
  const mutualBackup = mutualBackupHealthItem(env, now, xItems[0].meta?.allSourcesDown === true);
  const items: SystemHealthItem[] = [
    telegramHealthItem(now),
    ...xItems,
    ...(realtime ? [realtime] : []),
    ...(ownedReader ? [ownedReader] : []),
    ...(laReader ? [laReader] : []),
    ...(mutualBackup ? [mutualBackup] : []),
    summaryHealthItem({ audience: "signals", label: "AI 总结(信号)", env, now }),
    tigerHealthItem(env, now),
    ...marketAlertItems,
    webPushHealthItem(env, now),
    holdingMonitorHealthItem(env, now),
    ...(eqn && (eqn.activeState === "active" || eqn.enabled) ? [eqnNewsHealthItem(env, now), summarizeServiceState(eqn)] : []),
    ...(apewireNewsEnabled(env) ? [apewireHealthItem(env, now)] : []),
    ...(autoUpdate ? summarizeOpsHealth(env, now, autoUpdate) : []),
    ...serviceStates.filter(service => service.name !== EQN_NEWS_UNIT && service.name !== AUTO_UPDATE_UNIT &&
      isSignalHubServiceEnabled(service.name, env)).map(summarizeServiceState),
  ];

  return buildSystemHealthSnapshot({
    generatedAt: now.toISOString(),
    items,
  });
}
