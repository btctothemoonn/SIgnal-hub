import type { XPipelineHealthStatus } from "./x-pipeline-store.ts";
import type { SystemHealthItem } from "./system-health.ts";

export const X_6551_SCOPE = "6551-wss";
const WARNING_MS = 3 * 60_000;
const ERROR_MS = 15 * 60_000;

function timestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
}

function code(value: unknown, min: number, max: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value : null;
}

// Only carry known fields across restarts. Older collectors wrote free text here.
export function readX6551State(row: XPipelineHealthStatus | null) {
  let detail: Record<string, unknown> = {};
  try {
    if (row) detail = JSON.parse(row.detail) ?? {};
  } catch {
    // Legacy rows have only status and updated_at as reliable evidence.
  }
  const updatedAt = timestamp(row?.updatedAt);
  const lastReceivedAt = timestamp(detail.lastReceivedAt) ?? (row?.status === "live" ? updatedAt : null);
  return {
    disconnectedSince: timestamp(detail.disconnectedSince) ?? (row?.status === "live" ? null : updatedAt),
    lastSubscribedAt: timestamp(detail.lastSubscribedAt) ?? (row?.status === "subscribed" ? updatedAt : null),
    lastReceivedAt,
    lastFailureAt: timestamp(detail.lastFailureAt),
    httpStatus: code(detail.httpStatus, 100, 599),
    closeCode: code(detail.closeCode, 1000, 4999),
  };
}

export function summarizeX6551(row: XPipelineHealthStatus | null, now: Date): SystemHealthItem {
  const base = { id: "x-6551-wss", label: "X 6551 实时通道" };
  const { disconnectedSince, lastSubscribedAt, lastReceivedAt, lastFailureAt, httpStatus, closeCode } = readX6551State(row);
  const updatedAt = timestamp(row?.updatedAt);
  const since = disconnectedSince ?? lastReceivedAt;
  if (!since) {
    return { ...base, status: "warning", detail: "等待 6551 采集器上报状态", updatedAt, stale: true };
  }

  // A dead worker cannot record a close. Age the last pong/event in that case.
  const elapsed = Math.max(0, now.getTime() - Date.parse(since));
  const meta = { disconnectedSince, lastSubscribedAt, lastReceivedAt };
  if (!disconnectedSince && elapsed <= WARNING_MS) {
    return { ...base, status: "ok", detail: "已订阅，心跳或数据正常", updatedAt, stale: false, meta };
  }
  const failed = disconnectedSince && lastFailureAt && lastFailureAt >= disconnectedSince;
  const auth = failed && (httpStatus === 401 || httpStatus === 403);
  const detail = [
    disconnectedSince ? "6551 断线" : "6551 心跳或数据中断",
    `${Math.floor(elapsed / 60_000)} 分 ${Math.floor(elapsed / 1000) % 60} 秒`,
    failed && httpStatus && `握手 HTTP ${httpStatus}`,
    failed && closeCode && `WebSocket 关闭码 ${closeCode}`,
    auth && "令牌或套餐可能失效",
    row?.status === "subscribed" && "已重新订阅，等待心跳或数据",
  ].filter(Boolean).join(" · ");
  return {
    ...base, detail, updatedAt, meta,
    status: auth || elapsed > ERROR_MS ? "error" : elapsed > WARNING_MS ? "warning" : "unknown",
    stale: elapsed > WARNING_MS,
  };
}
