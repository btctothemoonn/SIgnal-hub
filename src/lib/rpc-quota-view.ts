import type { RpcUsage } from "./rpc-usage-reader.ts";

export type QuotaTone = "healthy" | "warning" | "critical" | "expired" | "neutral";
export type QuotaKind = "metered" | "depleted" | "unbounded" | "zero-cap" | "missing";

export type QuotaCardModel = {
  kind: QuotaKind;
  tone: QuotaTone;
  /** Underlying health tone before expiry override, useful for subtle secondary cues. */
  capacityTone: Exclude<QuotaTone, "expired">;
  statusLabel: string;
  remaining: number | null;
  total: number | null;
  used: number | null;
  remainingPct: number | null;
  usedPct: number | null;
  remainingPctText: string;
  usedPctText: string;
  /** Bar / ring fill percentage clamped to [0, 100]. */
  fillPct: number;
  expired: boolean;
};

export const QUOTA_WARNING_PCT = 30;
export const QUOTA_CRITICAL_PCT = 10;

export function formatCount(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "未统计";
  return Math.round(value).toLocaleString("en-US");
}

export function formatRu(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "未统计";
  return `${formatCount(value)} RU`;
}

/** Compact shorthand (e.g. 36.42M / 850K) for large numbers so big RU balances scan immediately. */
export function formatCompactNumber(value?: number | null): string | null {
  if (value == null || !Number.isFinite(value) || value < 10_000) return null;
  if (value >= 1_000_000_000) {
    return `${trimTrailingZeros((value / 1_000_000_000).toFixed(2))}B`;
  }
  if (value >= 1_000_000) {
    return `${trimTrailingZeros((value / 1_000_000).toFixed(2))}M`;
  }
  return `${trimTrailingZeros((value / 1_000).toFixed(1))}K`;
}

function trimTrailingZeros(text: string): string {
  return text.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

function formatTenthsPct(tenths: number): string {
  if (tenths % 10 === 0) return `${tenths / 10}%`;
  return `${(tenths / 10).toFixed(1)}%`;
}

export function formatQuotaPercentages(
  remaining: number,
  total: number,
): { remainingPct: number; usedPct: number; remainingPctText: string; usedPctText: string } {
  if (!Number.isFinite(remaining) || !Number.isFinite(total) || total <= 0) {
    return { remainingPct: 0, usedPct: 0, remainingPctText: "0%", usedPctText: "0%" };
  }
  const rawRem = Math.max(0, Math.min(100, (remaining / total) * 100));
  const rawUsed = Math.max(0, Math.min(100, 100 - rawRem));

  if (rawRem === 0) {
    return { remainingPct: 0, usedPct: 100, remainingPctText: "0%", usedPctText: "100%" };
  }
  if (rawRem === 100) {
    return { remainingPct: 100, usedPct: 0, remainingPctText: "100%", usedPctText: "0%" };
  }
  if (rawRem < 0.1) {
    return { remainingPct: rawRem, usedPct: rawUsed, remainingPctText: "<0.1%", usedPctText: ">99.9%" };
  }
  if (rawRem > 99.9) {
    return { remainingPct: rawRem, usedPct: rawUsed, remainingPctText: ">99.9%", usedPctText: "<0.1%" };
  }

  const remTenths = Math.round(rawRem * 10);
  const usedTenths = 1000 - remTenths;
  return {
    remainingPct: remTenths / 10,
    usedPct: usedTenths / 10,
    remainingPctText: formatTenthsPct(remTenths),
    usedPctText: formatTenthsPct(usedTenths),
  };
}

export function buildQuotaCardModel(input: {
  remaining: number | null | undefined;
  total: number | null | undefined;
  expired: boolean;
  healthyLabel?: string;
  expiredLabel?: string;
  unboundedLabel?: string;
}): QuotaCardModel {
  const {
    remaining,
    total,
    expired,
    healthyLabel = "余量充足",
    expiredLabel = "已过期",
    unboundedLabel = "未配置总额",
  } = input;

  if (remaining == null || !Number.isFinite(remaining)) {
    return {
      kind: "missing",
      tone: "neutral",
      capacityTone: "neutral",
      statusLabel: "未统计",
      remaining: null,
      total: total != null && Number.isFinite(total) ? total : null,
      used: null,
      remainingPct: null,
      usedPct: null,
      remainingPctText: "—",
      usedPctText: "—",
      fillPct: 0,
      expired,
    };
  }

  const safeRemaining = Math.max(0, remaining);

  if (total == null || !Number.isFinite(total)) {
    const capacityTone: Exclude<QuotaTone, "expired"> = safeRemaining === 0 ? "critical" : "neutral";
    return {
      kind: "unbounded",
      tone: expired ? "expired" : capacityTone,
      capacityTone,
      statusLabel: expired ? expiredLabel : safeRemaining === 0 ? "余量为 0" : unboundedLabel,
      remaining: safeRemaining,
      total: null,
      used: null,
      remainingPct: null,
      usedPct: null,
      remainingPctText: "—",
      usedPctText: "—",
      fillPct: 0,
      expired,
    };
  }

  if (total <= 0) {
    return {
      kind: "zero-cap",
      tone: expired ? "expired" : "neutral",
      capacityTone: "neutral",
      statusLabel: expired ? expiredLabel : "上限为 0",
      remaining: safeRemaining,
      total: 0,
      used: 0,
      remainingPct: 0,
      usedPct: 0,
      remainingPctText: "0%",
      usedPctText: "0%",
      fillPct: 0,
      expired,
    };
  }

  const used = Math.max(0, total - safeRemaining);
  const pct = formatQuotaPercentages(safeRemaining, total);

  let capacityTone: Exclude<QuotaTone, "expired"> = "healthy";
  let capacityLabel = healthyLabel;

  if (safeRemaining === 0) {
    capacityTone = "critical";
    capacityLabel = "已耗尽";
  } else if (pct.remainingPct <= QUOTA_CRITICAL_PCT) {
    capacityTone = "critical";
    capacityLabel = "余量告急";
  } else if (pct.remainingPct <= QUOTA_WARNING_PCT) {
    capacityTone = "warning";
    capacityLabel = "余量偏低";
  }

  const tone: QuotaTone = expired ? "expired" : capacityTone;
  const statusLabel = expired ? expiredLabel : capacityLabel;

  return {
    kind: safeRemaining === 0 ? "depleted" : "metered",
    tone,
    capacityTone,
    statusLabel,
    remaining: safeRemaining,
    total,
    used,
    remainingPct: pct.remainingPct,
    usedPct: pct.usedPct,
    remainingPctText: pct.remainingPctText,
    usedPctText: pct.usedPctText,
    fillPct: Math.max(0, Math.min(100, (safeRemaining / total) * 100)),
    expired,
  };
}

export function formatUtcStamp(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "未统计";
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

export function formatRelativeAge(ms: number | null | undefined, now: number): string | null {
  if (!ms || !Number.isFinite(ms) || !Number.isFinite(now)) return null;
  const diff = now - ms;
  if (diff < 0) return "刚刚";
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function formatCountdown(
  targetMs: number | null | undefined,
  now: number,
): { label: string; tone: "neutral" | "warning" | "critical" } | null {
  if (!targetMs || !Number.isFinite(targetMs) || !Number.isFinite(now)) return null;
  const diff = targetMs - now;
  if (diff <= 0) return { label: "已到期", tone: "critical" };
  if (diff < 3_600_000) {
    return { label: `剩 ${Math.max(1, Math.ceil(diff / 60_000))} 分钟`, tone: "critical" };
  }
  if (diff < 86_400_000) {
    return { label: `剩 ${Math.max(1, Math.floor(diff / 3_600_000))} 小时`, tone: "warning" };
  }
  const days = Math.ceil(diff / 86_400_000);
  return { label: `剩 ${days} 天`, tone: days <= 3 ? "warning" : "neutral" };
}

export function summarizeRpcNodes(data: RpcUsage, period: "today" | "month") {
  let activeCount = 0;
  let staleCount = 0;
  let inactiveCount = 0;
  let uncollectedCount = 0;

  let orcaCalls = 0;
  let hasOrcaCalls = false;
  let orcaActiveChains = 0;

  let failures = 0;
  let limited = 0;
  let opens = 0;
  let hasErrorTelemetry = false;

  const blockpiRow = data.rows.find((row) => row.name === "BlockPI") ?? null;

  for (const row of data.rows) {
    if (row.state === "已采集") activeCount += 1;
    else if (row.state === "已过期") staleCount += 1;
    else if (row.state === "未接入" || row.state === "未启用") inactiveCount += 1;
    else uncollectedCount += 1;

    const stats = row[period];
    if (row.source === "Orca 公共节点") {
      if (row.state === "已采集") orcaActiveChains += 1;
      if (stats) {
        orcaCalls += stats.calls;
        hasOrcaCalls = true;
      }
    }

    if (stats && stats.failures != null) {
      hasErrorTelemetry = true;
      failures += stats.failures;
      if (stats.limited != null) limited += stats.limited;
      if (stats.opens != null) opens += stats.opens;
    }
  }

  return {
    totalCount: data.rows.length,
    activeCount,
    staleCount,
    inactiveCount,
    uncollectedCount,
    blockpiToday: blockpiRow?.today?.calls ?? null,
    blockpiMonth: blockpiRow?.month?.calls ?? null,
    orcaCalls: hasOrcaCalls ? orcaCalls : null,
    orcaActiveChains,
    failures: hasErrorTelemetry ? failures : null,
    limited: hasErrorTelemetry ? limited : null,
    opens: hasErrorTelemetry ? opens : null,
  };
}
