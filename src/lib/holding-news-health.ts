import type { NewsWorkerStatus } from "./news-terminal-types.ts";

/** Longest gap between successful upstream polls before holding news counts as delayed. */
export const HOLDING_NEWS_STALE_MS = 10 * 60_000;
export const HOLDING_NEWS_OFFLINE_ERROR = "新闻采集延迟或离线";

/**
 * Holding only needs the news feed to be flowing. A single EquationNews channel
 * failing upstream (for example `cz MCP unavailable`) still leaves the worker
 * connected and other channels polling, so it must not mark holding degraded.
 * Offline means the worker heartbeat is stale or disconnected, or no channel has
 * polled successfully for HOLDING_NEWS_STALE_MS.
 */
export function holdingNewsSourceError(
  status: Pick<NewsWorkerStatus, "connected" | "lastMessageAt">,
  now: number,
): string | null {
  if (!status.connected) return HOLDING_NEWS_OFFLINE_ERROR;
  if (status.lastMessageAt === null || now - status.lastMessageAt > HOLDING_NEWS_STALE_MS) {
    return HOLDING_NEWS_OFFLINE_ERROR;
  }
  return null;
}
