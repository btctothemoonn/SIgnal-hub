import type {
  ProviderPoolSnapshot,
  ProviderPoolStatus,
  RpcLeasePoolSnapshot,
} from "./rpc-lease-broker.ts";
import type { RpcPoolProvider, RpcPriority } from "./rpc-pool-config.ts";
import type {
  AnkrEstimateQuota,
  RpcRowState,
  RpcUsage,
  RpcUsageRow,
  ScanSharedBudget,
} from "./rpc-usage-reader.ts";

const LEASE_POOL_PROVIDER_ORDER: readonly RpcPoolProvider[] = ["blockpi", "ankr", "drpc", "publicnode"];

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

export type RatioPercentage = {
  pct: number;
  fillPct: number;
  text: string;
};

export type ErrorRateBadge = {
  label: string;
  tone: "healthy" | "warning" | "critical" | "neutral";
};

export type RowQuotaVisual = {
  kind: "quota" | "share" | "unconfigured" | "unbounded_empty" | "missing" | "inactive";
  tone: QuotaTone | "info" | "accent";
  fillPct: number;
  primaryLabel: string;
  secondaryLabel: string;
  ariaLabel: string;
};

export type RowVisualModel = {
  activeState: RpcRowState;
  activeNote: string | null;
  quotaCell: RowQuotaVisual;
  todaySubLabel: string | null;
  monthSubLabel: string | null;
  errorRate: ErrorRateBadge | null;
};

export const QUOTA_WARNING_PCT = 30;
export const QUOTA_CRITICAL_PCT = 10;

export function formatCount(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "未统计";
  return Math.round(value).toLocaleString("en-US");
}

export function formatUnitCount(value: number | null | undefined, unit: string): string {
  if (value == null || !Number.isFinite(value)) return "未统计";
  return unit ? `${formatCount(value)} ${unit}` : formatCount(value);
}

export function formatRu(value?: number | null): string {
  return formatUnitCount(value, "RU");
}

export function formatCu(value?: number | null): string {
  return formatUnitCount(value, "CU");
}

export function formatCredits(value?: number | null): string {
  return formatUnitCount(value, "Credits");
}

/** Compact shorthand (e.g. 36.42M / 850K) for large numbers so big balances scan immediately. */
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

/** Percentage of part / total for call share, quota burn, or error rate. Never returns NaN. */
export function formatRatioPercentage(
  part: number | null | undefined,
  total: number | null | undefined,
): RatioPercentage | null {
  if (
    part == null ||
    total == null ||
    !Number.isFinite(part) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    part < 0
  ) {
    return null;
  }
  if (part === 0) {
    return { pct: 0, fillPct: 0, text: "0%" };
  }
  const raw = (part / total) * 100;
  if (raw < 0.1) {
    return { pct: raw, fillPct: 1, text: "<0.1%" };
  }
  if (part === total) {
    return { pct: 100, fillPct: 100, text: "100%" };
  }
  if (raw > 99.9 && raw < 100) {
    return { pct: raw, fillPct: raw, text: ">99.9%" };
  }
  const tenths = Math.round(raw * 10);
  return {
    pct: tenths / 10,
    fillPct: Math.min(100, tenths / 10),
    text: formatTenthsPct(tenths),
  };
}

export function formatErrorRate(
  failures: number | null | undefined,
  calls: number | null | undefined,
): ErrorRateBadge | null {
  if (
    failures == null ||
    calls == null ||
    !Number.isFinite(failures) ||
    !Number.isFinite(calls) ||
    failures < 0 ||
    calls < 0
  ) {
    return null;
  }
  if (calls === 0) {
    return failures === 0
      ? { label: "无调用", tone: "neutral" }
      : { label: "跨日失败", tone: "warning" };
  }
  if (failures === 0) {
    return { label: "正常 100%", tone: "healthy" };
  }
  const ratio = formatRatioPercentage(failures, calls);
  if (!ratio) return null;
  return {
    label: `报错 ${ratio.text}`,
    tone: ratio.pct >= 10 ? "critical" : "warning",
  };
}

export function buildQuotaCardModel(input: {
  remaining: number | null | undefined;
  total: number | null | undefined;
  /** Optional actual spent units; when > total, keeps truthful used & >100% while clamping remaining to 0. */
  used?: number | null | undefined;
  expired: boolean;
  healthyLabel?: string;
  warningLabel?: string;
  criticalLabel?: string;
  depletedLabel?: string;
  expiredLabel?: string;
  unboundedLabel?: string;
}): QuotaCardModel {
  const {
    remaining,
    total,
    expired,
    healthyLabel = "余量充足",
    warningLabel = "余量偏低",
    criticalLabel = "余量告急",
    depletedLabel = "已耗尽",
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
      used: input.used != null && Number.isFinite(input.used) && input.used >= 0 ? input.used : null,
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
      used: input.used != null && Number.isFinite(input.used) && input.used >= 0 ? input.used : null,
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
      used: input.used != null && Number.isFinite(input.used) && input.used >= 0 ? input.used : 0,
      remainingPct: 0,
      usedPct: 0,
      remainingPctText: "0%",
      usedPctText: "0%",
      fillPct: 0,
      expired,
    };
  }

  const actualUsed =
    input.used != null && Number.isFinite(input.used) && input.used >= 0
      ? input.used
      : Math.max(0, total - safeRemaining);
  const pct = formatQuotaPercentages(safeRemaining, total);
  const overCapRatio = actualUsed > total ? formatRatioPercentage(actualUsed, total) : null;
  const usedPct = overCapRatio ? overCapRatio.pct : pct.usedPct;
  const usedPctText = overCapRatio ? overCapRatio.text : pct.usedPctText;

  let capacityTone: Exclude<QuotaTone, "expired"> = "healthy";
  let capacityLabel = healthyLabel;

  if (safeRemaining === 0 || actualUsed >= total) {
    capacityTone = "critical";
    capacityLabel = depletedLabel;
  } else if (pct.remainingPct <= QUOTA_CRITICAL_PCT) {
    capacityTone = "critical";
    capacityLabel = criticalLabel;
  } else if (pct.remainingPct <= QUOTA_WARNING_PCT) {
    capacityTone = "warning";
    capacityLabel = warningLabel;
  }

  const tone: QuotaTone = expired ? "expired" : capacityTone;
  const statusLabel = expired ? expiredLabel : capacityLabel;

  return {
    kind: safeRemaining === 0 || actualUsed >= total ? "depleted" : "metered",
    tone,
    capacityTone,
    statusLabel,
    remaining: safeRemaining,
    total,
    used: actualUsed,
    remainingPct: pct.remainingPct,
    usedPct,
    remainingPctText: pct.remainingPctText,
    usedPctText,
    fillPct: Math.max(0, Math.min(100, (safeRemaining / total) * 100)),
    expired,
  };
}

export function buildAnkrEstimateModel(ankr: AnkrEstimateQuota | null | undefined): QuotaCardModel {
  if (!ankr || ankr.cap == null) {
    return buildQuotaCardModel({ remaining: null, total: null, expired: Boolean(ankr?.expired) });
  }
  return buildQuotaCardModel({
    remaining: ankr.month?.remaining,
    total: ankr.cap,
    used: ankr.month?.estUnits,
    expired: ankr.expired,
    healthyLabel: "估算充足",
    warningLabel: "估算偏低",
    criticalLabel: "估算告急",
    depletedLabel: "估算已耗尽",
    expiredLabel: "估算快照过期",
    unboundedLabel: "未配置上限",
  });
}

export function buildSharedBudgetModel(
  scanBudget: ScanSharedBudget | null | undefined,
  preferredPeriod: "today" | "month",
): { model: QuotaCardModel; slicePeriod: "today" | "month" | null } {
  if (!scanBudget) {
    return {
      slicePeriod: null,
      model: buildQuotaCardModel({ remaining: null, total: null, expired: false }),
    };
  }
  const preferred = scanBudget[preferredPeriod];
  const fallbackPeriod: "today" | "month" = preferredPeriod === "month" ? "today" : "month";
  const slice = preferred ?? scanBudget[fallbackPeriod] ?? null;
  const slicePeriod = preferred ? preferredPeriod : scanBudget[fallbackPeriod] ? fallbackPeriod : null;

  return {
    slicePeriod,
    model: buildQuotaCardModel({
      remaining: slice?.remaining,
      total: slice?.cap,
      used: slice?.used,
      expired: scanBudget.expired,
      healthyLabel: "预算充足",
      expiredLabel: "快照已过期",
      unboundedLabel: "未配置上限",
    }),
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

function getRowActiveState(row: RpcUsageRow, period: "today" | "month"): RpcRowState {
  return row.periodState?.[period] ?? row.state;
}

function getRowActiveNote(row: RpcUsageRow, period: "today" | "month"): string | null {
  if (row.periodNote) return row.periodNote[period];
  return row.accountingNote;
}

function isPureLocalRow(row: RpcUsageRow): boolean {
  return row.origin === "local" || row.id.startsWith("local:");
}

function rowScanCallsForPeriod(row: RpcUsageRow, period: "today" | "month"): number | null {
  if (row.scanCalls !== undefined && row.scanCalls !== null) {
    return row.scanCalls[period];
  }
  if (isPureLocalRow(row)) return null;
  if (row.quotaKind === "shared_chain" || row.quotaKind === "unbounded") {
    return row[period]?.calls ?? null;
  }
  return null;
}

function rowLocalPublicCallsForPeriod(row: RpcUsageRow, period: "today" | "month"): number | null {
  if (row.quotaKind !== "unbounded") return null;
  if (row.localCalls !== undefined && row.localCalls !== null) {
    return row.localCalls[period];
  }
  if (isPureLocalRow(row)) {
    return row[period]?.calls ?? null;
  }
  return null;
}

export function summarizeRpcNodes(data: RpcUsage, period: "today" | "month") {
  let activeCount = 0;
  let staleCount = 0;
  let inactiveCount = 0;
  let uncollectedCount = 0;

  let publicCalls = 0;
  let hasPublicCalls = false;
  const publicActiveChainSet = new Set<string>();

  let sitePublicCalls = 0;
  let hasSitePublicCalls = false;

  let scanCalls = 0;
  let hasScanCalls = false;
  const scanActiveChainSet = new Set<string>();

  let failures = 0;
  let limited = 0;
  let opens = 0;
  let errorMeteredCalls = 0;
  let hasErrorTelemetry = false;
  let hasLimitedTelemetry = false;
  let hasOpensTelemetry = false;

  const blockpiRow = data.rows.find((row) => row.provider === "blockpi") ?? null;

  for (const row of data.rows) {
    const activeState = getRowActiveState(row, period);
    if (activeState === "已采集") activeCount += 1;
    else if (activeState === "已过期") staleCount += 1;
    else if (activeState === "未接入" || activeState === "未启用") inactiveCount += 1;
    else uncollectedCount += 1;

    const stats = row[period];
    if (row.quotaKind === "unbounded") {
      if (activeState === "已采集") publicActiveChainSet.add(row.chain ?? row.id);
      if (stats) {
        publicCalls += stats.calls;
        hasPublicCalls = true;
      }
      const localPub = rowLocalPublicCallsForPeriod(row, period);
      if (localPub != null) {
        sitePublicCalls += localPub;
        hasSitePublicCalls = true;
      }
    }

    const rowScan = rowScanCallsForPeriod(row, period);
    if (rowScan != null) {
      scanCalls += rowScan;
      hasScanCalls = true;
    }
    const isScanActive =
      row.scanFresh !== undefined
        ? row.scanFresh
        : !isPureLocalRow(row) &&
          (row.quotaKind === "shared_chain" || row.quotaKind === "unbounded") &&
          activeState === "已采集";
    if (isScanActive && (row.quotaKind === "shared_chain" || row.quotaKind === "unbounded")) {
      scanActiveChainSet.add(row.chain ?? row.id);
    }

    if (stats && stats.failures != null) {
      hasErrorTelemetry = true;
      failures += stats.failures;
      // P1-2: Only rows metered in real request counts ("次") may enter the error-rate denominator (never CU / RU).
      if (row.unit === "次") {
        errorMeteredCalls += stats.calls;
      }
      if (stats.limited != null) {
        hasLimitedTelemetry = true;
        limited += stats.limited;
      }
      if (stats.opens != null) {
        hasOpensTelemetry = true;
        opens += stats.opens;
      }
    }
  }

  const blockpiToday = blockpiRow?.today?.calls ?? null;
  const blockpiMonth = blockpiRow?.month?.calls ?? null;

  return {
    totalCount: data.rows.length,
    activeCount,
    staleCount,
    inactiveCount,
    uncollectedCount,
    blockpiToday,
    blockpiMonth,
    blockpiTodayPct: formatRatioPercentage(blockpiToday, data.plan?.total),
    blockpiMonthPct: formatRatioPercentage(blockpiMonth, data.plan?.total),
    publicCalls: hasPublicCalls ? publicCalls : null,
    publicActiveChains: publicActiveChainSet.size,
    sitePublicCalls: hasSitePublicCalls ? sitePublicCalls : null,
    scanCalls: hasScanCalls ? scanCalls : null,
    scanActiveChains: scanActiveChainSet.size,
    hasNonPublicChain: Boolean(data.scanBudget?.hasNonPublic),
    failures: hasErrorTelemetry ? failures : null,
    limited: hasLimitedTelemetry ? limited : null,
    opens: hasOpensTelemetry ? opens : null,
    errorRate: hasErrorTelemetry ? formatErrorRate(failures, errorMeteredCalls) : null,
  };
}

export function buildRowVisuals(
  data: RpcUsage,
  period: "today" | "month",
  planModel: QuotaCardModel,
  budgetResult: { model: QuotaCardModel; slicePeriod: "today" | "month" | null },
  ankrModel: QuotaCardModel = buildAnkrEstimateModel(data.ankrEstimate),
): Map<string, RowVisualModel> {
  const periodLabel = period === "today" ? "今日" : "本月";

  let publicTodayTotal = 0;
  let publicMonthTotal = 0;
  let scanTodayTotal = 0;
  let scanMonthTotal = 0;

  for (const row of data.rows) {
    if (row.quotaKind === "unbounded") {
      if (row.today) publicTodayTotal += row.today.calls;
      if (row.month) publicMonthTotal += row.month.calls;
    }
    const scanT = rowScanCallsForPeriod(row, "today");
    const scanM = rowScanCallsForPeriod(row, "month");
    if (scanT != null) scanTodayTotal += scanT;
    if (scanM != null) scanMonthTotal += scanM;
  }

  const map = new Map<string, RowVisualModel>();

  for (const row of data.rows) {
    const visual = buildSingleRowVisual(row, {
      data,
      period,
      periodLabel,
      planModel,
      budgetResult,
      ankrModel,
      publicTodayTotal,
      publicMonthTotal,
      scanTodayTotal,
      scanMonthTotal,
    });
    map.set(row.id, visual);
  }

  return map;
}

function buildEmptyChainQuotaVisual(input: {
  row: RpcUsageRow;
  activeState: RpcRowState;
  stats: RpcUsageRow["today"];
  periodLabel: string;
  scopeLabel: string;
}): RowQuotaVisual {
  const { row, activeState, stats, periodLabel, scopeLabel } = input;
  const expired = activeState === "已过期";
  const scopeWithFreshness = expired ? `${scopeLabel} · 快照已过期` : scopeLabel;

  if (stats == null) {
    const primaryLabel = activeState === "未统计" ? "未统计" : "该周期未统计";
    return {
      kind: "missing",
      tone: expired ? "expired" : "neutral",
      fillPct: 0,
      primaryLabel,
      secondaryLabel: scopeWithFreshness,
      ariaLabel: `${row.name}${primaryLabel}，${scopeWithFreshness}`,
    };
  }

  const primaryLabel = `${periodLabel} 0 次`;
  return {
    kind: "unbounded_empty",
    tone: expired ? "expired" : "neutral",
    fillPct: 0,
    primaryLabel,
    secondaryLabel: scopeWithFreshness,
    ariaLabel: `${row.name}${primaryLabel}，${scopeWithFreshness}`,
  };
}

function formatEstimatedUnitsSubLabel(
  estUnits: number | null | undefined,
  estUnit: string | null | undefined,
  capRatio?: RatioPercentage | null,
): string | null {
  if (estUnits == null || !Number.isFinite(estUnits) || !estUnit) return null;
  const compact = formatCompactNumber(estUnits);
  const amount = compact ? `${compact} ${estUnit}` : `${formatCount(estUnits)} ${estUnit}`;
  if (capRatio) {
    return `估算 ${amount} · 占上限 ${capRatio.text}`;
  }
  return `估算 ${amount}`;
}

function buildSingleRowVisual(
  row: RpcUsageRow,
  ctx: {
    data: RpcUsage;
    period: "today" | "month";
    periodLabel: string;
    planModel: QuotaCardModel;
    budgetResult: { model: QuotaCardModel; slicePeriod: "today" | "month" | null };
    ankrModel: QuotaCardModel;
    publicTodayTotal: number;
    publicMonthTotal: number;
    scanTodayTotal: number;
    scanMonthTotal: number;
  },
): RowVisualModel {
  const { data, period, periodLabel, planModel, budgetResult, ankrModel } = ctx;
  const activeState = getRowActiveState(row, period);
  const activeNote = getRowActiveNote(row, period);
  const stats = row[period];
  const errorRate = stats ? formatErrorRate(stats.failures, stats.calls) : null;

  if (row.quotaKind === "inactive") {
    const reason =
      activeState === "未接入" ? "未接入统计" : activeState === "未统计" ? "暂无调用记录" : "暂未启用";
    return {
      activeState,
      activeNote,
      quotaCell: {
        kind: "inactive",
        tone: "neutral",
        fillPct: 0,
        primaryLabel: "—",
        secondaryLabel: reason,
        ariaLabel: `${row.name}${reason}`,
      },
      todaySubLabel: null,
      monthSubLabel: null,
      errorRate: null,
    };
  }

  if (row.quotaKind === "plan") {
    const todayPct = formatRatioPercentage(row.today?.calls, data.plan?.total);
    const monthPct = formatRatioPercentage(row.month?.calls, data.plan?.total);

    let quotaCell: RowQuotaVisual;
    if (planModel.remainingPct != null) {
      const expiredAria = planModel.expired ? "，样本已过期" : "";
      quotaCell = {
        kind: "quota",
        tone: planModel.tone,
        fillPct: planModel.fillPct,
        primaryLabel: `余 ${planModel.remainingPctText}`,
        secondaryLabel: planModel.expired ? "样本已过期" : `已用 ${planModel.usedPctText}`,
        ariaLabel: `${row.name}套餐剩余 ${planModel.remainingPctText}，已用 ${planModel.usedPctText}${expiredAria}`,
      };
    } else if (planModel.kind === "unbounded") {
      quotaCell = {
        kind: "unconfigured",
        tone: planModel.expired ? "expired" : "neutral",
        fillPct: 0,
        primaryLabel: "未配置总额",
        secondaryLabel: planModel.expired ? "已有余量样本 · 样本已过期" : "已有余量样本",
        ariaLabel: `${row.name}未配置套餐总额${planModel.expired ? "，样本已过期" : ""}`,
      };
    } else {
      quotaCell = {
        kind: "missing",
        tone: "neutral",
        fillPct: 0,
        primaryLabel: "未统计",
        secondaryLabel: "暂无套餐快照",
        ariaLabel: `${row.name}暂未统计配额`,
      };
    }

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: todayPct ? `占套餐 ${todayPct.text}` : null,
      monthSubLabel: monthPct ? `占套餐 ${monthPct.text}` : null,
      errorRate,
    };
  }

  if (row.quotaKind === "ankr_estimate") {
    const ankrCap = data.ankrEstimate?.cap ?? null;
    const todayCapRatio =
      ankrCap != null ? formatRatioPercentage(row.today?.estUnits, ankrCap) : null;
    const monthCapRatio =
      ankrCap != null ? formatRatioPercentage(row.month?.estUnits, ankrCap) : null;
    const expired = activeState === "已过期";

    let quotaCell: RowQuotaVisual;
    if (ankrCap != null) {
      if (ankrModel.remainingPct != null) {
        const expiredAria = ankrModel.expired ? "，估算快照已过期" : "";
        quotaCell = {
          kind: "quota",
          tone: ankrModel.tone,
          fillPct: ankrModel.fillPct,
          primaryLabel: `月余估算 ${ankrModel.remainingPctText}`,
          secondaryLabel: ankrModel.expired
            ? `月用估算 ${ankrModel.usedPctText} · 快照已过期`
            : `月用估算 ${ankrModel.usedPctText} · 非官方余额`,
          ariaLabel: `Ankr 月度估算剩余 ${ankrModel.remainingPctText}，估算已用 ${ankrModel.usedPctText}，非官方余额${expiredAria}`,
        };
      } else {
        quotaCell = {
          kind: "missing",
          tone: expired ? "expired" : "neutral",
          fillPct: 0,
          primaryLabel: activeState === "未统计" ? "未统计" : "该周期未统计",
          secondaryLabel: expired ? "估算月上限 · 快照已过期" : "估算月上限 · 非官方余额",
          ariaLabel: `Ankr 月度估算${expired ? "该周期未统计，快照已过期" : "未统计"}`,
        };
      }
    } else if (stats == null) {
      quotaCell = {
        kind: "missing",
        tone: expired ? "expired" : "neutral",
        fillPct: 0,
        primaryLabel: activeState === "未统计" ? "未统计" : "该周期未统计",
        secondaryLabel: expired ? "未配置月上限 · 快照已过期" : "未配置月上限 · 本地估算",
        ariaLabel: `Ankr ${expired ? "该周期未统计，快照已过期" : "未配置月上限"}`,
      };
    } else {
      quotaCell = {
        kind: "unconfigured",
        tone: expired ? "expired" : "neutral",
        fillPct: 0,
        primaryLabel: stats.calls === 0 ? `${periodLabel} 0 次` : "未配置月上限",
        secondaryLabel: expired ? "本地估算用量 · 快照已过期" : "仅展示本地估算用量",
        ariaLabel: `Ankr 未配置月上限，仅展示本地估算用量${expired ? "，快照已过期" : ""}`,
      };
    }

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: formatEstimatedUnitsSubLabel(row.today?.estUnits, row.today?.estUnit, todayCapRatio),
      monthSubLabel: formatEstimatedUnitsSubLabel(row.month?.estUnits, row.month?.estUnit, monthCapRatio),
      errorRate,
    };
  }

  if (row.quotaKind === "drpc_pool") {
    const drpc = data.leasePool?.providers.drpc;
    const todayCu = row.today?.estUnits ?? drpc?.usedToday;
    const monthCu = row.month?.estUnits ?? drpc?.usedMonth;
    const todayPct = formatRatioPercentage(todayCu, drpc?.monthlyCap);
    const monthPct = formatRatioPercentage(monthCu, drpc?.monthlyCap);
    const remPct =
      drpc?.availableUnits != null && drpc?.monthlyCap != null && drpc.monthlyCap > 0
        ? formatQuotaPercentages(drpc.availableUnits, drpc.monthlyCap)
        : null;
    const tone: QuotaTone =
      drpc?.status === "breaker_open" || drpc?.status === "exhausted"
        ? "critical"
        : drpc?.status === "degraded_p1" || drpc?.status === "degraded_p2"
          ? "warning"
          : drpc?.status === "stale"
            ? "expired"
            : "healthy";

    const quotaCell: RowQuotaVisual = remPct
      ? {
          kind: "quota",
          tone,
          fillPct: remPct.remainingPct,
          primaryLabel: `池余 ${remPct.remainingPctText}`,
          secondaryLabel:
            drpc?.status === "breaker_open"
              ? "熔断冷却中"
              : `已用 ${remPct.usedPctText} · getLogs ≤ ${drpc?.maxGetLogsRange ?? 100} 块`,
          ariaLabel: `dRPC 共享池剩余 ${remPct.remainingPctText}，已用 ${remPct.usedPctText}`,
        }
      : {
          kind: "unconfigured",
          tone: "neutral",
          fillPct: 0,
          primaryLabel: "未配置上限",
          secondaryLabel: `getLogs ≤ ${drpc?.maxGetLogsRange ?? 100} 块`,
          ariaLabel: "dRPC 共享池未配置月上限",
        };

    const formatCuSub = (cu: number | null | undefined, ratio: RatioPercentage | null) => {
      if (cu == null || !Number.isFinite(cu)) return ratio ? `占月上限 ${ratio.text}` : null;
      const compact = formatCompactNumber(cu);
      const amount = compact ? `${compact} CU` : `${formatCount(cu)} CU`;
      return ratio ? `${amount} · 占月上限 ${ratio.text}` : amount;
    };

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: formatCuSub(todayCu, todayPct),
      monthSubLabel: formatCuSub(monthCu, monthPct),
      // Only compute error rate when row is metered in real call counts ("次"), never CU.
      errorRate: row.unit === "次" ? errorRate : null,
    };
  }

  if (row.quotaKind === "shared_budget") {
    const todayPct = formatRatioPercentage(data.scanBudget?.today?.used, data.scanBudget?.today?.cap);
    const monthPct = formatRatioPercentage(data.scanBudget?.month?.used, data.scanBudget?.month?.cap);
    const { model: bModel, slicePeriod } = budgetResult;
    const sliceText = slicePeriod === "today" ? "日" : "月";

    const quotaCell: RowQuotaVisual =
      bModel.remainingPct != null
        ? {
            kind: "quota",
            tone: bModel.tone,
            fillPct: bModel.fillPct,
            primaryLabel: `自设预算余 ${bModel.remainingPctText}`,
            secondaryLabel: bModel.expired
              ? `${sliceText}已用 ${bModel.usedPctText} · 快照已过期`
              : `${sliceText}已用 ${bModel.usedPctText} · 三链共用`,
            ariaLabel: `三链自设${sliceText}预算剩余 ${bModel.remainingPctText}，已用 ${bModel.usedPctText}${bModel.expired ? "，快照已过期" : ""}`,
          }
        : {
            kind: "missing",
            tone: bModel.expired ? "expired" : "neutral",
            fillPct: 0,
            primaryLabel: activeState === "未统计" ? "未统计" : "该周期未统计",
            secondaryLabel: bModel.expired ? "三链共用上限 · 快照已过期" : "三链共用上限",
            ariaLabel: bModel.expired ? "三链自设预算该周期未统计，快照已过期" : "三链自设预算未统计",
          };

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: todayPct ? `占日上限 ${todayPct.text}` : null,
      monthSubLabel: monthPct ? `占月上限 ${monthPct.text}` : null,
      errorRate: null,
    };
  }

  if (row.quotaKind === "unbounded") {
    const todayShare = formatRatioPercentage(row.today?.calls, ctx.publicTodayTotal);
    const monthShare = formatRatioPercentage(row.month?.calls, ctx.publicMonthTotal);
    const activeShare = period === "today" ? todayShare : monthShare;
    const expired = activeState === "已过期";

    const quotaCell: RowQuotaVisual = activeShare
      ? {
          kind: "share",
          tone: expired ? "expired" : "info",
          fillPct: activeShare.fillPct,
          primaryLabel: `占公共调用 ${activeShare.text}`,
          secondaryLabel: expired ? "无配额上限 · 快照已过期" : "无配额上限",
          ariaLabel: `${row.name}${periodLabel}占公共节点调用 ${activeShare.text}，${expired ? "无配额上限，快照已过期" : "无配额上限"}`,
        }
      : buildEmptyChainQuotaVisual({
          row,
          activeState,
          stats,
          periodLabel,
          scopeLabel: "无配额上限",
        });

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: todayShare ? `占公共 ${todayShare.text}` : null,
      monthSubLabel: monthShare ? `占公共 ${monthShare.text}` : null,
      errorRate,
    };
  }

  if (row.quotaKind === "local_other") {
    const expired = activeState === "已过期";
    const isUnconfiguredPaid = row.provider === "alchemy";
    const limitTag = isUnconfiguredPaid ? "未接入上限" : "无配额上限";
    const scopeLabel = isUnconfiguredPaid ? "未接入上限 · 本地估算" : "无配额上限";
    const scopeWithFreshness = expired ? `${scopeLabel} · 快照已过期` : scopeLabel;
    const quotaCell: RowQuotaVisual =
      stats == null
        ? {
            kind: "missing",
            tone: expired ? "expired" : "neutral",
            fillPct: 0,
            primaryLabel: activeState === "未统计" ? "未统计" : "该周期未统计",
            secondaryLabel: scopeWithFreshness,
            ariaLabel: `${row.name}${activeState === "未统计" ? "未统计" : "该周期未统计"}${expired ? "，快照已过期" : ""}`,
          }
        : {
            kind: isUnconfiguredPaid ? "unconfigured" : "unbounded_empty",
            tone: expired ? "expired" : "neutral",
            fillPct: 0,
            primaryLabel: stats.calls === 0 ? `${periodLabel} 0 次` : limitTag,
            secondaryLabel: expired ? "站点本地计量 · 快照已过期" : "站点本地计量",
            ariaLabel: `${row.name}站点本地计量，${limitTag}${expired ? "，快照已过期" : ""}`,
          };

    return {
      activeState,
      activeNote,
      quotaCell,
      todaySubLabel: formatEstimatedUnitsSubLabel(row.today?.estUnits, row.today?.estUnit),
      monthSubLabel: formatEstimatedUnitsSubLabel(row.month?.estUnits, row.month?.estUnit),
      errorRate,
    };
  }

  // shared_chain: alchemy or custom mode chain sharing the 3-chain CU self-cap (pure scan component only!)
  const scanToday = rowScanCallsForPeriod(row, "today");
  const scanMonth = rowScanCallsForPeriod(row, "month");
  const todayShare = formatRatioPercentage(scanToday, ctx.scanTodayTotal);
  const monthShare = formatRatioPercentage(scanMonth, ctx.scanMonthTotal);
  const activeShare = period === "today" ? todayShare : monthShare;
  const expired = activeState === "已过期";

  const quotaCell: RowQuotaVisual = activeShare
    ? {
        kind: "share",
        tone: expired ? "expired" : "accent",
        fillPct: activeShare.fillPct,
        primaryLabel: `占多链调用 ${activeShare.text}`,
        secondaryLabel: expired ? "共用三链自设预算 · 快照已过期" : "共用三链自设预算",
        ariaLabel: `${row.name}${periodLabel}占多链调用 ${activeShare.text}，${expired ? "共用三链自设预算，快照已过期" : "共用三链自设预算"}`,
      }
    : buildEmptyChainQuotaVisual({
        row,
        activeState,
        stats,
        periodLabel,
        scopeLabel: "共用三链自设预算",
      });

  return {
    activeState,
    activeNote,
    quotaCell,
    todaySubLabel: todayShare ? `占多链 ${todayShare.text}` : null,
    monthSubLabel: monthShare ? `占多链 ${monthShare.text}` : null,
    errorRate,
  };
}

export type LeaseProviderCardView = {
  provider: RpcPoolProvider;
  label: string;
  unit: ProviderPoolSnapshot["unit"];
  configured: boolean;
  status: ProviderPoolStatus;
  statusLabel: string;
  tone: QuotaTone | "info";
  isUnbounded: boolean;
  remainingPct: number | null;
  remainingPctText: string;
  fillPct: number;
  availableText: string;
  capText: string;
  usedTodayText: string;
  usedMonthText: string;
  usedSummaryText: string;
  activeLeasedText: string;
  activeLeaseCount: number;
  reservedText: string | null;
  planShrunk: boolean;
  capabilityBadge: string | null;
  allowedPriorities: Record<RpcPriority, boolean>;
  breakerCountdown: { label: string; tone: "neutral" | "warning" | "critical" } | null;
  breakerReason: string | null;
  ariaLabel: string;
};

export type LeasePoolViewModel = {
  enabled: boolean;
  updatedAtMs: number;
  activeLeaseCount: number;
  btwReserve: {
    reserveRu: number;
    reserveText: string;
    dailyRuText: string;
    multiplier: number;
    basisText: string;
    source: "measured_2x" | "fallback";
    tone: QuotaTone;
    planShrunk: boolean;
    planExpired: boolean;
    snapshotStale: boolean;
  };
  providers: LeaseProviderCardView[];
  activeLeases: Array<{
    leaseId: string;
    clientId: string;
    provider: RpcPoolProvider;
    providerLabel: string;
    chainLabel: string;
    priority: RpcPriority;
    unit: string;
    usedText: string;
    grantedText: string;
    ttlCountdown: { label: string; tone: "neutral" | "warning" | "critical" } | null;
  }>;
};

function providerStatusMeta(status: ProviderPoolStatus): { label: string; tone: QuotaTone | "info" } {
  switch (status) {
    case "healthy":
      return { label: "正常放行", tone: "healthy" };
    case "degraded_p2":
      return { label: "P2 降级", tone: "warning" };
    case "degraded_p1":
      return { label: "仅 P0 放行", tone: "warning" };
    case "exhausted":
      return { label: "额度耗尽", tone: "critical" };
    case "breaker_open":
      return { label: "熔断冷却", tone: "critical" };
    case "stale":
      return { label: "快照过期", tone: "expired" };
    case "unconfigured":
    default:
      return { label: "未配置", tone: "neutral" };
  }
}

function formatLeaseChain(chain: string): string {
  if (chain === "bsc") return "BSC";
  if (chain === "ethereum") return "ETH";
  if (chain === "base") return "Base";
  return chain.toUpperCase();
}

export function buildLeasePoolView(
  leasePool: RpcLeasePoolSnapshot | null | undefined,
  now: number,
): LeasePoolViewModel | null {
  if (!leasePool) return null;

  const providers: LeaseProviderCardView[] = LEASE_POOL_PROVIDER_ORDER.map((key) => {
    const p = leasePool.providers[key];
    const isUnbounded = p.monthlyCap == null;
    const meta = providerStatusMeta(p.status);
    const tone: QuotaTone | "info" =
      isUnbounded && p.status === "healthy" ? "info" : meta.tone;

    let remainingPctText = "—";
    let fillPct = 0;
    if (isUnbounded) {
      remainingPctText = "无上限";
      fillPct = 100;
    } else if (p.remainingPct != null) {
      const formatted = formatQuotaPercentages(
        p.availableUnits ?? 0,
        Math.max(1, (p.monthlyCap ?? 0) - p.reservedUnits),
      );
      remainingPctText = formatted.remainingPctText;
      fillPct = formatted.remainingPct;
    }

    const compactAvail = formatCompactNumber(p.availableUnits);
    const compactCap = formatCompactNumber(p.monthlyCap);
    const availableText = isUnbounded
      ? "免费兜底（无上限）"
      : p.availableUnits != null
        ? `${compactAvail ?? formatCount(p.availableUnits)} ${p.unit}`
        : "未统计";
    const capText = isUnbounded
      ? "无上限"
      : p.monthlyCap != null
        ? `${compactCap ?? formatCount(p.monthlyCap)} ${p.unit}`
        : "未配置";

    const capabilityBadge =
      p.provider === "drpc"
        ? `getLogs ≤ ${p.maxGetLogsRange} 块`
        : p.provider === "blockpi" && p.maxRps
          ? `≤ ${p.maxRps} req/s`
          : null;

    const reservedText =
      p.reservedUnits > 0
        ? `${formatCompactNumber(p.reservedUnits) ?? formatCount(p.reservedUnits)} ${p.unit}`
        : null;

    const breakerCountdown = p.breakerUntilMs ? formatCountdown(p.breakerUntilMs, now) : null;

    return {
      provider: p.provider,
      label: p.label,
      unit: p.unit,
      configured: p.configured,
      status: p.status,
      statusLabel: meta.label,
      tone,
      isUnbounded,
      remainingPct: p.remainingPct,
      remainingPctText,
      fillPct,
      availableText,
      capText,
      usedTodayText: `${formatCompactNumber(p.usedToday) ?? formatCount(p.usedToday)} ${p.unit}`,
      usedMonthText: `${formatCompactNumber(p.usedMonth) ?? formatCount(p.usedMonth)} ${p.unit}`,
      usedSummaryText: `${formatCompactNumber(p.usedToday) ?? formatCount(p.usedToday)} / ${formatCompactNumber(p.usedMonth) ?? formatCount(p.usedMonth)} ${p.unit}`,
      activeLeasedText: `${formatCompactNumber(p.activeLeasedUnits) ?? formatCount(p.activeLeasedUnits)} ${p.unit}`,
      activeLeaseCount: p.activeLeaseCount,
      reservedText,
      planShrunk: p.planShrunk,
      capabilityBadge,
      allowedPriorities: {
        P0: p.allowedPriorities.includes("P0"),
        P1: p.allowedPriorities.includes("P1"),
        P2: p.allowedPriorities.includes("P2"),
      },
      breakerCountdown,
      breakerReason: p.breakerReason,
      ariaLabel: isUnbounded
        ? `${p.label} 免费无配额上限，当前状态 ${meta.label}`
        : `${p.label} 可分配池余量 ${remainingPctText}，状态 ${meta.label}`,
    };
  });

  const btw = leasePool.btwReserve;
  const reserveText = `${formatCompactNumber(btw.reserveRu) ?? formatCount(btw.reserveRu)} RU`;
  const dailyRuText = `${formatCompactNumber(btw.dailyRu) ?? formatCount(btw.dailyRu)} RU`;
  const basisText =
    btw.source === "measured_2x"
      ? `按 btw-shadow 实测日用量 ${dailyRuText} × ${btw.multiplier} 倍预留`
      : `btw-shadow 样本不足，按安全兜底 ${dailyRuText} × ${btw.multiplier} 倍预留`;
  const btwTone: QuotaTone = btw.planExpired
    ? "critical"
    : btw.planShrunk || btw.snapshotStale
      ? "warning"
      : "healthy";

  const activeLeases = leasePool.activeLeases.map((l) => ({
    leaseId: l.leaseId,
    clientId: l.clientId,
    provider: l.provider,
    providerLabel: leasePool.providers[l.provider]?.label ?? l.provider,
    chainLabel: formatLeaseChain(l.chain),
    priority: l.priority,
    unit: l.unit,
    usedText: `${formatCount(l.usedUnits)} ${l.unit}`,
    grantedText: `${formatCount(l.grantedUnits)} ${l.unit}`,
    ttlCountdown: formatCountdown(l.expiresAtMs, now),
  }));

  return {
    enabled: leasePool.enabled,
    updatedAtMs: leasePool.updatedAtMs,
    activeLeaseCount: leasePool.activeLeaseCount,
    btwReserve: {
      reserveRu: btw.reserveRu,
      reserveText,
      dailyRuText,
      multiplier: btw.multiplier,
      basisText,
      source: btw.source,
      tone: btwTone,
      planShrunk: btw.planShrunk,
      planExpired: btw.planExpired,
      snapshotStale: btw.snapshotStale,
    },
    providers,
    activeLeases,
  };
}
