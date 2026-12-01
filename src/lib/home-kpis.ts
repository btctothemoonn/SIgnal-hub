// Pure helpers for the home page KPI strip. Everything here reads data the web
// process already has locally (tickers, feed snapshots, holding monitor), so the
// strip adds no upstream requests.

export const HOME_SIGNAL_WINDOW_MS = 60 * 60_000;

type Timestamped = { createdAt: string };

/** Feed items created within the window. Short window so a capped snapshot is not undercounted. */
export function countRecent(items: readonly Timestamped[], nowMs: number, windowMs = HOME_SIGNAL_WINDOW_MS) {
  let count = 0;
  for (const item of items) {
    const at = Date.parse(item.createdAt);
    if (Number.isFinite(at) && at <= nowMs + 60_000 && nowMs - at <= windowMs) count++;
  }
  return count;
}

type Ticker = { symbol: string; price: number; pct24h: number | null; updatedAt: string };

export function freshTicker<T extends Ticker>(tickers: readonly T[], symbol: string, nowMs: number, freshMs: number): T | null {
  const ticker = tickers.find(item => item.symbol === symbol);
  if (!ticker) return null;
  const age = nowMs - Date.parse(ticker.updatedAt);
  return Number.isFinite(age) && age >= 0 && age <= freshMs ? ticker : null;
}

export type HoldingMonitorStatus = "live" | "error" | "stale" | "waiting";

export function holdingStatusLabel(status: string | null | undefined): { label: string; tone: "success" | "warning" | "muted" } {
  if (status === "live") return { label: "监控正常", tone: "success" };
  if (status === "error") return { label: "部分数据不完整", tone: "warning" };
  if (status === "stale") return { label: "监控延迟", tone: "warning" };
  if (status === "waiting") return { label: "等待首次扫描", tone: "muted" };
  return { label: "监控不可用", tone: "muted" };
}
