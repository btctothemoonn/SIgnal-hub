"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock3,
  Database,
  Flame,
  Gauge,
  Info,
  Layers,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { RpcUsage } from "@/lib/rpc-usage-reader";
import {
  buildAnkrEstimateModel,
  buildLeasePoolView,
  buildQuotaCardModel,
  buildRowVisuals,
  buildSharedBudgetModel,
  formatCompactNumber,
  formatCount,
  formatCountdown,
  formatCredits,
  formatCu,
  formatRatioPercentage,
  formatRelativeAge,
  formatRu,
  formatUnitCount,
  formatUtcStamp,
  summarizeRpcNodes,
  type ErrorRateBadge,
  type LeasePoolViewModel,
  type QuotaCardModel,
  type QuotaTone,
  type RowQuotaVisual,
} from "@/lib/rpc-quota-view";

const TABLE_FIELDS = ["今日", "本月", "报错", "429", "熔断", "最近成功"] as const;

type TonePalette = {
  text: string;
  badge: string;
  bar: string;
  stroke: string;
  glow: string;
  dot: string;
};

function getTonePalette(tone: QuotaTone | "info" | "accent", primaryAccent = false): TonePalette {
  if (tone === "info") {
    return {
      text: "text-info",
      badge: "border-info/30 bg-info/10 text-info",
      bar: "bg-info/80",
      stroke: "var(--info)",
      glow: "from-info/[0.08] via-info/[0.02] to-transparent",
      dot: "bg-info",
    };
  }
  if (tone === "accent" || (tone === "healthy" && primaryAccent)) {
    return {
      text: "text-accent",
      badge: "border-accent/30 bg-accent-soft text-accent",
      bar: "bg-accent",
      stroke: "var(--accent)",
      glow: "from-accent/[0.09] via-accent/[0.02] to-transparent",
      dot: "bg-accent",
    };
  }
  if (tone === "healthy") {
    return {
      text: "text-success",
      badge: "border-success/30 bg-success-soft text-success",
      bar: "bg-success",
      stroke: "var(--success)",
      glow: "from-success/[0.08] via-success/[0.02] to-transparent",
      dot: "bg-success",
    };
  }
  if (tone === "warning" || tone === "expired") {
    return {
      text: "text-warning",
      badge: "border-warning/35 bg-warning-soft text-warning",
      bar: tone === "expired" ? "bg-warning/75" : "bg-warning",
      stroke: "var(--warning)",
      glow: "from-warning/[0.09] via-warning/[0.02] to-transparent",
      dot: "bg-warning",
    };
  }
  if (tone === "critical") {
    return {
      text: "text-danger",
      badge: "border-danger/35 bg-danger-soft text-danger",
      bar: "bg-danger",
      stroke: "var(--danger)",
      glow: "from-danger/[0.10] via-danger/[0.02] to-transparent",
      dot: "bg-danger",
    };
  }
  return {
    text: "text-foreground",
    badge: "border-line bg-workspace-surface-raised text-muted",
    bar: "bg-muted/40",
    stroke: "var(--muted)",
    glow: "from-foreground/[0.03] via-transparent to-transparent",
    dot: "bg-muted/60",
  };
}

function errorRateTextClass(tone: ErrorRateBadge["tone"]) {
  if (tone === "healthy") return "text-success";
  if (tone === "critical") return "text-danger";
  if (tone === "warning") return "text-warning";
  return "text-muted";
}

function QuotaRingGauge({
  model,
  palette,
  label,
  compact = false,
  remainingLabel = "剩余",
}: {
  model: QuotaCardModel;
  palette: TonePalette;
  label: string;
  compact?: boolean;
  remainingLabel?: string;
}) {
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const clampedFill = Math.max(0, Math.min(100, model.fillPct));
  const dashOffset = circumference * (1 - clampedFill / 100);
  const showArc = (model.kind === "metered" || model.kind === "depleted") && clampedFill > 0;

  const centerSubLabel =
    model.kind === "missing"
      ? "未统计"
      : model.kind === "unbounded"
        ? "无上限"
        : model.kind === "zero-cap"
          ? "上限 0"
          : model.kind === "depleted"
            ? "已耗尽"
            : model.expired
              ? "样本过期"
              : remainingLabel;

  const ariaLabel =
    model.remainingPct != null
      ? `${label}${remainingLabel} ${model.remainingPctText}，已用 ${model.usedPctText}${model.expired ? "，样本已过期" : ""}`
      : `${label}${centerSubLabel}`;

  return (
    <div
      role="img"
      aria-label={ariaLabel}
      className={`relative flex shrink-0 items-center justify-center ${
        compact ? "h-[88px] w-[88px] sm:h-[94px] sm:w-[94px]" : "h-[96px] w-[96px] sm:h-[108px] sm:w-[108px]"
      }`}
    >
      <svg
        viewBox="0 0 108 108"
        className="h-full w-full -rotate-90"
        aria-hidden="true"
      >
        <circle
          cx="54"
          cy="54"
          r={radius}
          fill="none"
          strokeWidth="8.5"
          className="stroke-foreground/[0.09]"
          strokeDasharray={model.kind === "unbounded" || model.expired ? "4 4" : undefined}
        />
        {showArc && (
          <circle
            cx="54"
            cy="54"
            r={radius}
            fill="none"
            stroke={palette.stroke}
            strokeWidth="8.5"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className="transition-[stroke-dashoffset] duration-700 ease-out"
            style={{ opacity: model.expired ? 0.65 : 1 }}
          />
        )}
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
        <span
          className={`font-extrabold leading-none tracking-tight tabular-nums ${
            compact
              ? model.remainingPctText.length >= 6
                ? "text-base sm:text-lg"
                : "text-lg sm:text-xl"
              : model.remainingPctText.length >= 6
                ? "text-lg sm:text-xl"
                : "text-xl sm:text-2xl"
          } ${model.kind === "missing" || model.kind === "unbounded" ? "text-muted" : palette.text}`}
        >
          {model.remainingPctText}
        </span>
        <span className="mt-1 text-[10px] font-semibold tracking-wide text-muted">
          {centerSubLabel}
        </span>
      </div>
    </div>
  );
}

function QuotaSpotlightCard({
  title,
  subtitle,
  heroCaption,
  remainingLabel = "剩余",
  usedLabel,
  totalLabel,
  unit = "RU",
  compact = false,
  model,
  primaryAccent,
  icon,
  footerLines,
  burnMeta,
  testId,
}: {
  title: string;
  subtitle: string;
  heroCaption: string;
  remainingLabel?: string;
  usedLabel: string;
  totalLabel: string;
  unit?: "RU" | "CU" | "Credits";
  compact?: boolean;
  model: QuotaCardModel;
  primaryAccent?: boolean;
  icon: "package" | "grant" | "budget" | "estimate";
  footerLines: Array<{
    key: string;
    icon: "clock" | "calendar" | "info";
    text: string;
    pill?: { label: string; tone: "neutral" | "warning" | "critical" } | null;
  }>;
  burnMeta?: string | null;
  testId: string;
}) {
  const palette = getTonePalette(model.tone, primaryAccent);
  const compactRemaining = formatCompactNumber(model.remaining);
  const compactTotal = formatCompactNumber(model.total);
  const compactUsed = formatCompactNumber(model.used);

  const StatusIcon =
    model.tone === "critical"
      ? ShieldAlert
      : model.tone === "warning" || model.tone === "expired"
        ? AlertTriangle
        : model.tone === "healthy"
          ? CheckCircle2
          : Info;

  return (
    <article
      data-testid={testId}
      className="relative flex flex-col justify-between overflow-hidden rounded-2xl border border-line bg-panel p-5 transition-colors hover:border-foreground/15 sm:p-6"
    >
      {/* Subtle radial status accent wash */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b ${palette.glow}`}
      />

      <div className="relative">
        {/* Card header */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${palette.badge}`}
              >
                {icon === "package" ? (
                  <Sparkles size={14} />
                ) : icon === "budget" ? (
                  <Gauge size={14} />
                ) : icon === "estimate" ? (
                  <Database size={14} />
                ) : (
                  <ShieldCheck size={14} />
                )}
              </span>
              <h2 className="truncate text-sm font-bold text-foreground sm:text-[15px]">
                {title}
              </h2>
            </div>
            <p className="mt-1 text-xs leading-snug text-muted">{subtitle}</p>
          </div>

          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-semibold ${palette.badge}`}
          >
            <StatusIcon size={12} />
            {model.statusLabel}
          </span>
        </div>

        {/* Focal center: Hero Remaining Balance + Radial Ring Gauge */}
        <div className="mt-5 flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-muted">{heroCaption}</span>
              {compactRemaining && (
                <span className="rounded-md bg-workspace-surface-raised px-1.5 py-0.5 text-[11px] font-semibold text-muted tabular-nums">
                  ≈ {compactRemaining} {unit}
                </span>
              )}
            </div>

            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
              <strong
                className={`font-extrabold leading-none tracking-tight tabular-nums ${
                  compact
                    ? "text-2xl xl:text-[1.75rem]"
                    : "break-words text-2xl sm:text-[2.125rem]"
                } ${model.kind === "missing" ? "text-muted" : palette.text}`}
              >
                {model.remaining == null ? "未统计" : formatCount(model.remaining)}
              </strong>
              {model.remaining != null && (
                <span className="text-sm font-bold text-muted">{unit}</span>
              )}
            </div>

            <p className="mt-2 text-xs text-muted tabular-nums">
              {model.kind === "metered" || model.kind === "depleted" ? (
                <>
                  {totalLabel}{" "}
                  <span className="font-semibold text-foreground/85">
                    {formatUnitCount(model.total, unit)}
                  </span>
                  {compactTotal ? ` (${compactTotal})` : ""}
                </>
              ) : model.kind === "unbounded" ? (
                "已采到余量样本，暂无经审核的套餐总额配置"
              ) : model.kind === "zero-cap" ? (
                `${totalLabel} 0 ${unit}`
              ) : (
                "暂未读取到有效本地快照"
              )}
            </p>
          </div>

          <QuotaRingGauge
            model={model}
            palette={palette}
            label={title}
            compact={compact}
            remainingLabel={remainingLabel}
          />
        </div>

        {/* High-contrast horizontal progress bar with dual percentage readout */}
        <div className="mt-5">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <span className={`h-2 w-2 rounded-full ${palette.dot}`} />
              <span className={model.kind === "missing" ? "text-muted" : palette.text}>
                {remainingLabel} {model.remainingPctText}
              </span>
            </span>
            <span className="font-medium text-muted">
              {usedLabel}{" "}
              <span className="font-semibold text-foreground/80">
                {model.usedPctText}
              </span>
            </span>
          </div>

          <div
            role="progressbar"
            aria-label={`${title}剩余比例`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              model.remainingPct != null ? Math.round(model.remainingPct * 10) / 10 : undefined
            }
            className="relative h-2.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
          >
            {model.kind === "unbounded" ? (
              <div
                className="h-full w-full opacity-40"
                style={{
                  backgroundImage:
                    "repeating-linear-gradient(90deg, var(--muted) 0, var(--muted) 6px, transparent 6px, transparent 12px)",
                }}
              />
            ) : (
              <div
                className={`h-full w-full origin-left rounded-full transition-transform duration-500 ease-out ${palette.bar}`}
                style={{ transform: `scaleX(${Math.max(0, Math.min(100, model.fillPct)) / 100})` }}
              />
            )}
            {/* Quarter tick markers for instant visual estimation */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 grid grid-cols-4"
            >
              <span className="border-r border-panel/60" />
              <span className="border-r border-panel/60" />
              <span className="border-r border-panel/60" />
              <span />
            </div>
          </div>
        </div>

        {/* 3-column Remaining / Used / Total comparison tray */}
        <dl className="mt-4 grid grid-cols-3 gap-2 rounded-xl border border-line/80 bg-workspace-surface-raised/70 p-3 text-xs tabular-nums">
          <div className="min-w-0">
            <dt className="text-[11px] font-medium text-muted">
              {remainingLabel === "剩余" ? "剩余额度" : "估算剩余"}
            </dt>
            <dd
              className={`mt-0.5 truncate font-bold ${
                model.kind === "missing" ? "text-muted" : palette.text
              }`}
              title={formatUnitCount(model.remaining, unit)}
            >
              {model.remaining == null ? "未统计" : formatCount(model.remaining)}
            </dd>
            <dd className="text-[10px] text-muted">
              {model.remainingPct != null ? `${model.remainingPctText} ${remainingLabel}` : unit}
            </dd>
          </div>

          <div className="min-w-0 border-l border-line pl-2.5">
            <dt className="text-[11px] font-medium text-muted">{usedLabel}</dt>
            <dd
              className="mt-0.5 truncate font-bold text-foreground"
              title={formatUnitCount(model.used, unit)}
            >
              {model.used == null ? "未统计" : formatCount(model.used)}
            </dd>
            <dd className="text-[10px] text-muted">
              {model.usedPct != null
                ? `${model.usedPctText}${compactUsed ? ` · ${compactUsed}` : ""}`
                : "—"}
            </dd>
          </div>

          <div className="min-w-0 border-l border-line pl-2.5">
            <dt className="text-[11px] font-medium text-muted">{totalLabel}</dt>
            <dd
              className="mt-0.5 truncate font-bold text-foreground"
              title={formatUnitCount(model.total, unit)}
            >
              {model.total == null ? "未配置" : formatCount(model.total)}
            </dd>
            <dd className="text-[10px] text-muted">
              {compactTotal ? `≈ ${compactTotal} ${unit}` : model.total != null ? unit : "无上限数据"}
            </dd>
          </div>
        </dl>
      </div>

      {/* Footer timestamps & contextual burn rate */}
      <div className="relative mt-4 space-y-1.5 border-t border-line pt-3.5 text-xs text-muted">
        {burnMeta && (
          <div className="flex items-center gap-1.5 font-medium text-foreground/85 tabular-nums">
            <Flame size={13} className="shrink-0 text-accent" />
            <span>{burnMeta}</span>
          </div>
        )}
        {footerLines.map((line) => {
          const LineIcon =
            line.icon === "clock"
              ? Clock3
              : line.icon === "calendar"
                ? CalendarClock
                : Info;
          const pillTone =
            line.pill?.tone === "critical"
              ? "bg-danger-soft text-danger"
              : line.pill?.tone === "warning"
                ? "bg-warning-soft text-warning"
                : "bg-workspace-surface-raised text-muted";

          return (
            <div key={line.key} className="flex flex-wrap items-center gap-x-2 gap-y-1 leading-5">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <LineIcon size={13} className="shrink-0 opacity-75" />
                <span>{line.text}</span>
              </span>
              {line.pill && (
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${pillTone}`}
                >
                  {line.pill.label}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </article>
  );
}

function RowQuotaBar({ visual }: { visual: RowQuotaVisual }) {
  const palette = getTonePalette(visual.tone, visual.kind === "quota" && visual.tone === "healthy");
  const isBarActive = visual.kind === "quota" || visual.kind === "share";

  if (visual.kind === "inactive") {
    return (
      <div className="flex items-center justify-between gap-2 text-xs text-muted lg:block">
        <span className="font-medium text-muted">{visual.primaryLabel}</span>
        <span className="text-[11px] text-muted/85 lg:mt-0.5 lg:block">{visual.secondaryLabel}</span>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-1.5 text-left">
      <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
        <span
          className={`font-semibold leading-tight ${
            isBarActive || visual.tone === "expired" ? palette.text : "text-muted"
          }`}
        >
          {visual.primaryLabel}
        </span>
        <span
          className={`shrink-0 text-[10px] font-medium lg:hidden ${
            visual.tone === "expired" ? "text-warning" : "text-muted"
          }`}
        >
          {visual.secondaryLabel}
        </span>
      </div>

      <div
        role="progressbar"
        aria-label={visual.ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={isBarActive ? Math.round(visual.fillPct * 10) / 10 : undefined}
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
      >
        {isBarActive ? (
          <div
            className={`h-full w-full origin-left rounded-full transition-transform duration-300 ease-out ${palette.bar}`}
            style={{ transform: `scaleX(${Math.max(0, Math.min(100, visual.fillPct)) / 100})` }}
          />
        ) : visual.kind === "unconfigured" || visual.kind === "unbounded_empty" ? (
          <div
            className="h-full w-full opacity-35"
            style={{
              backgroundImage:
                "repeating-linear-gradient(90deg, var(--muted) 0, var(--muted) 4px, transparent 4px, transparent 8px)",
            }}
          />
        ) : null}
      </div>

      <div
        className={`hidden text-[11px] leading-tight lg:block ${
          visual.tone === "expired" ? "text-warning" : "text-muted"
        }`}
      >
        {visual.secondaryLabel}
      </div>
    </div>
  );
}

function LeasePoolSection({ view, now }: { view: LeasePoolViewModel; now: number }) {
  const updatedAge = formatRelativeAge(view.updatedAtMs, now);
  const btwPalette = getTonePalette(view.btwReserve.tone);

  return (
    <section
      data-testid="rpc-lease-pool-section"
      aria-label="共享池与租约中心"
      className="space-y-3 rounded-2xl border border-line bg-panel/85 p-4 sm:p-5"
    >
      {/* Header row: Title, status pill, btw-shadow 2x watermark reserve */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent-soft text-accent">
              <Layers size={14} />
            </span>
            <h2 className="text-sm font-bold text-foreground sm:text-base">
              共享池与预算租约中心
            </h2>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                view.enabled
                  ? "border-success/30 bg-success-soft text-success"
                  : "border-line bg-workspace-surface-raised text-muted"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${view.enabled ? "bg-success" : "bg-muted/60"}`}
              />
              {view.enabled ? "租约中心在线" : "账本只读"}
            </span>
            <span className="rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[11px] font-semibold text-muted tabular-nums">
              活跃租约 {view.activeLeaseCount}
            </span>
          </div>
          <p className="text-xs text-muted">
            控制面集中分配租约，数据面直连上游；各提供商按自有单位独立核算，不跨单位相加
            {updatedAge ? ` · 更新于 ${updatedAge}` : ""}
          </p>
        </div>

        {/* btw-shadow 2x reserve watermark pill */}
        <div
          data-testid="rpc-btw-reserve-banner"
          className={`flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border px-3 py-2 text-xs ${btwPalette.badge}`}
        >
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <Lock size={12} className="shrink-0" />
            btw-shadow 独立预留水位：{view.btwReserve.reserveText}
          </span>
          <span className="text-[11px] opacity-85">({view.btwReserve.basisText})</span>
          {view.btwReserve.planShrunk && (
            <span className="rounded-md bg-warning/20 px-1.5 py-0.5 text-[10.5px] font-bold text-warning">
              BlockPI 套餐缩容已收紧
            </span>
          )}
        </div>
      </div>

      {/* 4-provider shared pool grid */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {view.providers.map((p) => {
          const palette = getTonePalette(p.tone, p.tone === "healthy");
          return (
            <article
              key={p.provider}
              data-testid={`rpc-pool-card-${p.provider}`}
              className="flex flex-col justify-between rounded-xl border border-line bg-workspace-surface-raised/55 p-3.5"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-bold text-foreground">{p.label}</h3>
                      <span className="rounded bg-panel px-1.5 py-0.5 text-[10px] font-semibold text-muted">
                        {p.unit}
                      </span>
                    </div>
                    {p.capabilityBadge && (
                      <p className="mt-0.5 text-[10.5px] text-muted">{p.capabilityBadge}</p>
                    )}
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${palette.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${palette.dot}`} />
                    {p.statusLabel}
                  </span>
                </div>

                {/* Remaining percentage + accessible progress bar */}
                <div className="mt-3 space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                    <span className={`text-base font-extrabold ${palette.text}`}>
                      {p.remainingPctText}
                    </span>
                    <span className="truncate text-[11px] text-muted" title={p.availableText}>
                      {p.isUnbounded ? "无配额上限" : `可分 ${p.availableText}`}
                    </span>
                  </div>

                  <div
                    role="progressbar"
                    aria-label={p.ariaLabel}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={
                      p.isUnbounded
                        ? 100
                        : p.remainingPct != null
                          ? Math.round(p.remainingPct * 10) / 10
                          : undefined
                    }
                    className="relative h-2 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
                  >
                    {p.isUnbounded ? (
                      <div
                        className="h-full w-full opacity-45"
                        style={{
                          backgroundImage:
                            "repeating-linear-gradient(90deg, var(--info) 0, var(--info) 5px, transparent 5px, transparent 10px)",
                        }}
                      />
                    ) : (
                      <div
                        className={`h-full w-full origin-left rounded-full transition-transform duration-300 ease-out ${palette.bar}`}
                        style={{
                          transform: `scaleX(${Math.max(0, Math.min(100, p.fillPct)) / 100})`,
                        }}
                      />
                    )}
                  </div>
                </div>

                {/* Own-unit breakdown */}
                <dl className="mt-3 space-y-1 text-[11px] text-muted tabular-nums">
                  {!p.isUnbounded && (
                    <div className="flex items-center justify-between gap-2">
                      <dt>有效月上限</dt>
                      <dd className="font-semibold text-foreground/85">
                        {p.capText}
                        {p.planShrunk && (
                          <span className="ml-1 text-[10px] font-bold text-warning">缩容</span>
                        )}
                      </dd>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <dt className="shrink-0 whitespace-nowrap">池今日 / 本月</dt>
                    <dd
                      className="truncate font-medium text-foreground/80"
                      title={`${p.usedTodayText} / ${p.usedMonthText}`}
                    >
                      {p.usedSummaryText}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt>活跃租约占用</dt>
                    <dd className="font-medium text-foreground/80">
                      {p.activeLeasedText} ({p.activeLeaseCount})
                    </dd>
                  </div>
                  {p.reservedText && (
                    <div className="flex items-center justify-between gap-2 text-warning">
                      <dt>btw-shadow 预留</dt>
                      <dd className="font-semibold">{p.reservedText}</dd>
                    </div>
                  )}
                </dl>
              </div>

              {/* Footer: P0 / P1 / P2 QoS badges + breaker warning */}
              <div className="mt-3 space-y-1.5 border-t border-line/70 pt-2.5">
                <div className="flex items-center justify-between gap-1 text-[10.5px]">
                  <span className="text-muted">优先级放行</span>
                  <div className="flex items-center gap-1">
                    {(["P0", "P1", "P2"] as const).map((prio) => {
                      const ok = p.allowedPriorities[prio];
                      return (
                        <span
                          key={prio}
                          className={`rounded px-1.5 py-0.5 font-semibold ${
                            ok
                              ? "bg-success-soft text-success"
                              : "bg-foreground/[0.06] text-muted/70 line-through"
                          }`}
                        >
                          {prio}
                        </span>
                      );
                    })}
                  </div>
                </div>
                {p.breakerCountdown && (
                  <div className="flex items-center justify-between gap-1 rounded-md bg-danger-soft px-2 py-1 text-[10.5px] font-semibold text-danger">
                    <span className="truncate">{p.breakerReason || "熔断冷却"}</span>
                    <span className="shrink-0">{p.breakerCountdown.label}</span>
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* Active lease table (only rendered when leases are currently held) */}
      {view.activeLeases.length > 0 && (
        <div
          data-testid="rpc-active-leases"
          className="rounded-xl border border-line bg-panel/70 p-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-foreground">当前活跃租约</span>
            <span className="text-[11px] text-muted">
              超时自动回收未用额度，避免单机异常锁死共享池
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {view.activeLeases.map((lease) => (
              <div
                key={lease.leaseId}
                className="flex items-center justify-between gap-2 rounded-lg border border-line/80 bg-workspace-surface-raised/60 px-2.5 py-2 text-xs tabular-nums"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-semibold text-foreground">{lease.clientId}</span>
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-bold text-accent">
                      {lease.priority}
                    </span>
                    <span className="text-[11px] text-muted">
                      {lease.providerLabel} · {lease.chainLabel}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted">
                    已报 {lease.usedText} / 租约 {lease.grantedText}
                  </div>
                </div>
                {lease.ttlCountdown && (
                  <span className="shrink-0 rounded-md bg-panel px-1.5 py-0.5 text-[10.5px] font-semibold text-muted">
                    {lease.ttlCountdown.label}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function LoadingSkeleton() {
  return (
    <div className="space-y-4 pb-8" aria-busy="true" aria-label="正在读取本地快照">
      <div className="flex items-center justify-between gap-2">
        <div className="h-5 w-64 animate-pulse rounded-lg bg-panel" />
        <div className="h-8 w-24 animate-pulse rounded-lg bg-panel" />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="rounded-2xl border border-line bg-panel p-6"
          >
            <div className="flex items-center justify-between">
              <div className="h-5 w-40 animate-pulse rounded-md bg-workspace-surface-raised" />
              <div className="h-6 w-20 animate-pulse rounded-full bg-workspace-surface-raised" />
            </div>
            <div className="mt-6 flex items-center justify-between gap-4">
              <div className="space-y-2.5">
                <div className="h-3.5 w-24 animate-pulse rounded bg-workspace-surface-raised" />
                <div className="h-9 w-48 animate-pulse rounded-lg bg-workspace-surface-raised" />
                <div className="h-3.5 w-36 animate-pulse rounded bg-workspace-surface-raised" />
              </div>
              <div className="h-24 w-24 shrink-0 animate-pulse rounded-full bg-workspace-surface-raised" />
            </div>
            <div className="mt-5 h-2.5 w-full animate-pulse rounded-full bg-workspace-surface-raised" />
            <div className="mt-4 h-16 w-full animate-pulse rounded-xl bg-workspace-surface-raised" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="h-20 animate-pulse rounded-2xl border border-line bg-panel"
          />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-2xl border border-line bg-panel" />
    </div>
  );
}

function rowStateClass(state: string) {
  if (state === "已采集") {
    return {
      pill: "border-success/25 bg-success-soft text-success",
      dot: "bg-success",
    };
  }
  if (state === "已过期") {
    return {
      pill: "border-warning/30 bg-warning-soft text-warning",
      dot: "bg-warning",
    };
  }
  return {
    pill: "border-line bg-workspace-surface-raised text-muted",
    dot: "bg-muted/60",
  };
}

export function RpcUsagePanel() {
  const [data, setData] = useState<RpcUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [period, setPeriod] = useState<"today" | "month">("today");

  const loadSnapshot = useCallback(async () => {
    setRefreshing(true);
    try {
      const response = await fetch("/api/rpc-usage", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = (await response.json()) as RpcUsage;
      setData(json);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/rpc-usage", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<RpcUsage>;
      })
      .then((json) => {
        if (!controller.signal.aborted) {
          setData(json);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
        }
      });
    return () => controller.abort();
  }, []);

  const planModel = useMemo(
    () =>
      data
        ? buildQuotaCardModel({
            remaining: data.sample?.remaining,
            total: data.plan?.total,
            expired: data.sampleExpired,
            healthyLabel: "余量充足",
            expiredLabel: "样本已过期",
            unboundedLabel: "未配置套餐总额",
          })
        : null,
    [data],
  );

  const grantModel = useMemo(
    () =>
      data
        ? buildQuotaCardModel({
            remaining: data.grant?.left,
            total: data.grant?.ceiling,
            expired: Boolean(data.grant && (data.grantExpired || data.sampleExpired)),
            healthyLabel: "授权充足",
            expiredLabel: data.grantExpired ? "授权已过期" : "样本已过期",
            unboundedLabel: "无上限数据",
          })
        : null,
    [data],
  );

  const heroBudget = useMemo(
    () => (data?.scanBudget ? buildSharedBudgetModel(data.scanBudget, "month") : null),
    [data],
  );

  const rowBudget = useMemo(
    () => buildSharedBudgetModel(data?.scanBudget, period),
    [data, period],
  );

  const ankrModel = useMemo(
    () => buildAnkrEstimateModel(data?.ankrEstimate),
    [data],
  );

  const leasePoolView = useMemo(
    () => (data ? buildLeasePoolView(data.leasePool, data.now) : null),
    [data],
  );

  const summary = useMemo(
    () => (data ? summarizeRpcNodes(data, period) : null),
    [data, period],
  );

  const rowVisuals = useMemo(
    () => (data && planModel ? buildRowVisuals(data, period, planModel, rowBudget, ankrModel) : null),
    [data, period, planModel, rowBudget, ankrModel],
  );

  if (failed && !data) {
    return (
      <div
        role="alert"
        className="mt-2 flex flex-col items-start justify-between gap-4 rounded-2xl border border-warning/35 bg-panel p-5 sm:flex-row sm:items-center"
      >
        <div className="flex items-start gap-3">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning-soft text-warning">
            <AlertTriangle size={18} />
          </span>
          <div>
            <p className="text-sm font-semibold text-foreground">读取本地 RPC 快照失败</p>
            <p className="mt-0.5 text-xs text-muted">
              请检查管理员登录状态或稍后重试。本页面仅读取本地缓存快照，不会发起外部探测。
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadSnapshot()}
          disabled={refreshing}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-line bg-workspace-surface-raised px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-60"
        >
          <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
          重新读取
        </button>
      </div>
    );
  }

  if (!data || !planModel || !grantModel || !summary || !rowVisuals) {
    return <LoadingSkeleton />;
  }

  const sampleAge = formatRelativeAge(data.sample?.checked, data.now);
  const planCountdown = formatCountdown(data.plan?.expires, data.now);
  const grantCountdown = formatCountdown(data.grant?.until, data.now);
  const periodLabel = period === "today" ? "今日" : "本月";

  const blockpiBurnText =
    summary.blockpiToday != null || summary.blockpiMonth != null
      ? `今日消耗 ${formatRu(summary.blockpiToday)}${summary.blockpiTodayPct ? ` (${summary.blockpiTodayPct.text})` : ""} · 本月累计 ${formatRu(summary.blockpiMonth)}${summary.blockpiMonthPct ? ` (${summary.blockpiMonthPct.text})` : ""}`
      : null;

  const showAnkrCard = Boolean(data.ankrEstimate && data.ankrEstimate.cap != null);
  const showSharedBudgetCard = Boolean(data.scanBudget?.hasNonPublic && heroBudget);
  const heroCardCount = 2 + (showAnkrCard ? 1 : 0) + (showSharedBudgetCard ? 1 : 0);
  const compactHero = heroCardCount === 3;
  const heroGridClass = heroCardCount === 3 ? "lg:grid-cols-3" : "lg:grid-cols-2";

  const ankrAge = formatRelativeAge(data.ankrEstimate?.at, data.now);
  const ankrBurnText = data.ankrEstimate
    ? data.ankrEstimate.today
      ? `今日估算 ${formatCredits(data.ankrEstimate.today.estUnits)} (${formatCount(data.ankrEstimate.today.calls)} 次)${
          data.ankrEstimate.month
            ? ` · 本月 ${formatCredits(data.ankrEstimate.month.estUnits)} (${formatCount(data.ankrEstimate.month.calls)} 次)`
            : ""
        }`
      : data.ankrEstimate.month
        ? `本月估算 ${formatCredits(data.ankrEstimate.month.estUnits)} (${formatCount(data.ankrEstimate.month.calls)} 次)`
        : null
    : null;

  const scanBudgetAge = formatRelativeAge(data.scanBudget?.at, data.now);
  const scanTodayPct = formatRatioPercentage(data.scanBudget?.today?.used, data.scanBudget?.today?.cap);
  const scanBudgetBurnText = data.scanBudget
    ? data.scanBudget.today
      ? `今日 ${formatCu(data.scanBudget.today.used)} / ${formatCount(data.scanBudget.today.cap)}${scanTodayPct ? ` (${scanTodayPct.text})` : ""}${data.scanBudget.month ? ` · 本月累计 ${formatCu(data.scanBudget.month.used)}` : ""}`
      : data.scanBudget.month
        ? `本月累计 ${formatCu(data.scanBudget.month.used)}`
        : null
    : null;

  const blockpiActiveValue = period === "today" ? summary.blockpiToday : summary.blockpiMonth;
  const blockpiActivePct = period === "today" ? summary.blockpiTodayPct : summary.blockpiMonthPct;

  return (
    <div className="space-y-5 pb-10 tabular-nums">
      {/* Top snapshot status & manual refresh bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-xl border border-line bg-panel/80 px-3.5 py-2.5 text-xs">
        <span className="inline-flex items-center gap-1.5 rounded-md bg-workspace-surface-raised px-2 py-0.5 font-semibold text-foreground">
          <Clock3 size={12} className="text-accent" />
          UTC {data.day}
        </span>

        <span className="order-3 w-full text-muted sm:order-2 sm:w-auto sm:flex-1">
          按 UTC 自然日和自然月统计 · 打开时读取本地快照
          {failed && (
            <span className="ml-2 inline-flex items-center gap-1 rounded-md bg-warning-soft px-2 py-0.5 font-semibold text-warning">
              <AlertTriangle size={11} /> 上次刷新失败，当前显示旧快照
            </span>
          )}
        </span>

        <button
          type="button"
          onClick={() => void loadSnapshot()}
          disabled={refreshing}
          className="order-2 inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line bg-workspace-surface-raised px-2.5 py-1 text-xs font-semibold text-foreground transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-60 sm:order-3 sm:px-3 sm:py-1.5"
        >
          <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
          {refreshing ? "刷新中…" : "刷新快照"}
        </button>
      </div>

      {/* Hero Section: Glanceable Remaining Quota, Local Estimate & Self-Budget Spotlight */}
      <section
        aria-label="RPC 套餐额度与自设预算"
        className={`grid gap-4 ${heroGridClass}`}
      >
        <QuotaSpotlightCard
          testId="rpc-quota-card-blockpi"
          title="BlockPI · 套餐剩余额度"
          subtitle="BSC 归档节点 · 套餐余量样本"
          heroCaption="当前剩余额度"
          usedLabel="已用"
          totalLabel="套餐总额"
          unit="RU"
          compact={compactHero}
          model={planModel}
          primaryAccent
          icon="package"
          burnMeta={blockpiBurnText}
          footerLines={[
            {
              key: "sample",
              icon: "clock",
              text: `样本 ${formatUtcStamp(data.sample?.checked)} UTC · 满 6 小时过期`,
              pill: sampleAge
                ? {
                    label: sampleAge,
                    tone: data.sampleExpired ? "warning" : "neutral",
                  }
                : null,
            },
            {
              key: "expires",
              icon: "calendar",
              text: `套餐到期 ${formatUtcStamp(data.plan?.expires)} UTC`,
              pill: planCountdown,
            },
          ]}
        />

        <QuotaSpotlightCard
          testId="rpc-quota-card-grant"
          title="BlockPI · 本地授权名义余量"
          subtitle="按授权上限扣除累计记账，不按月重置"
          heroCaption="当前名义余量"
          usedLabel="已扣减"
          totalLabel="授权上限"
          unit="RU"
          compact={compactHero}
          model={grantModel}
          icon="grant"
          footerLines={[
            {
              key: "until",
              icon: "calendar",
              text: `授权截止 ${formatUtcStamp(data.grant?.until)} UTC`,
              pill: grantCountdown,
            },
            {
              key: "note",
              icon: "info",
              text: "仅展示本地账本名义读数，实际放行仍由采集器判断。",
            },
          ]}
        />

        {showAnkrCard && data.ankrEstimate && (
          <QuotaSpotlightCard
            testId="rpc-quota-card-ankr"
            title="Ankr · 月度估算剩余额度"
            subtitle={`${data.ankrEstimate.chains.join(" / ")} 归档节点 · 本地按调用估算（非官方余额）`}
            heroCaption="本月估算剩余额度"
            remainingLabel="估算剩余"
            usedLabel="本月估算已用"
            totalLabel="月度估算上限"
            unit="Credits"
            compact={compactHero}
            model={ankrModel}
            icon="estimate"
            burnMeta={ankrBurnText}
            footerLines={[
              {
                key: "ankr-at",
                icon: "clock",
                text: `本地落盘 ${formatUtcStamp(data.ankrEstimate.at)} UTC · 满 15 分钟过期`,
                pill: ankrAge
                  ? {
                      label: ankrAge,
                      tone: data.ankrEstimate.expired ? "warning" : "neutral",
                    }
                  : null,
              },
              {
                key: "ankr-note",
                icon: "info",
                text: "按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），仅供预算参考，不代表 Ankr 官方账户余额。",
              },
            ]}
          />
        )}

        {showSharedBudgetCard && heroBudget && data.scanBudget && (
          <QuotaSpotlightCard
            testId="rpc-quota-card-budget"
            title="多链扫描 · 自设预算剩余"
            subtitle="BSC / ETH / Base 三链共用自设 CU 上限（非账号套餐总额）"
            heroCaption={heroBudget.slicePeriod === "today" ? "今日自设预算剩余" : "本月自设预算剩余"}
            usedLabel={heroBudget.slicePeriod === "today" ? "今日已用" : "本月已用"}
            totalLabel={heroBudget.slicePeriod === "today" ? "三链日上限" : "三链月上限"}
            unit="CU"
            compact={compactHero}
            model={heroBudget.model}
            icon="budget"
            burnMeta={scanBudgetBurnText}
            footerLines={[
              {
                key: "scan-at",
                icon: "clock",
                text: `快照 ${formatUtcStamp(data.scanBudget.at)} UTC · 满 2 小时过期`,
                pill: scanBudgetAge
                  ? {
                      label: scanBudgetAge,
                      tone: data.scanBudget.expired ? "warning" : "neutral",
                    }
                  : null,
              },
              {
                key: "scope",
                icon: "info",
                text: `已切付费/自定义链：${data.scanBudget.chains.join(" / ")}，三链共用预算不拆分。`,
              },
            ]}
          />
        )}
      </section>

      {/* Shared Pool & Lease Broker Overview (shown when Step 2 lease pool is active/present) */}
      {leasePoolView && <LeasePoolSection view={leasePoolView} now={data.now} />}

      {/* Mid Overview KPI Strip */}
      <section
        aria-label="RPC 节点运行概览"
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
      >
        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>活跃节点 / 提供商</span>
            <Database size={14} className="text-accent" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <strong className="text-2xl font-extrabold tracking-tight text-foreground">
              {summary.activeCount}
            </strong>
            <span className="text-xs font-semibold text-muted">/ {summary.totalCount}</span>
          </div>
          <p className="mt-1 text-[11px] text-muted">
            {summary.staleCount > 0 ? (
              <span className="font-semibold text-warning">{summary.staleCount} 项快照已过期</span>
            ) : (
              "全部在线节点新鲜"
            )}
            {summary.inactiveCount > 0 ? ` · ${summary.inactiveCount} 未启用/未接入` : ""}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>BlockPI {periodLabel}消耗</span>
            <Flame size={14} className="text-accent" />
          </div>
          <div className="mt-2 flex items-baseline gap-1">
            <strong className="truncate text-2xl font-extrabold tracking-tight text-foreground">
              {formatCount(blockpiActiveValue)}
            </strong>
            {blockpiActiveValue != null && (
              <span className="text-xs font-semibold text-muted">RU</span>
            )}
          </div>
          <p className="mt-1 truncate text-[11px] text-muted">
            {blockpiActivePct ? `占套餐 ${blockpiActivePct.text} · ` : ""}
            {period === "today"
              ? `本月累计 ${formatRu(summary.blockpiMonth)}`
              : `今日消耗 ${formatRu(summary.blockpiToday)}`}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>
              {summary.hasNonPublicChain
                ? `多链扫描调用 (${periodLabel})`
                : `公共节点调用 (${periodLabel})`}
            </span>
            <Activity size={14} className="text-info" />
          </div>
          <div className="mt-2 flex items-baseline gap-1">
            <strong className="truncate text-2xl font-extrabold tracking-tight text-foreground">
              {formatCount(summary.hasNonPublicChain ? summary.scanCalls : summary.publicCalls)}
            </strong>
            {(summary.hasNonPublicChain ? summary.scanCalls : summary.publicCalls) != null && (
              <span className="text-xs font-semibold text-muted">次</span>
            )}
          </div>
          <p className="mt-1 text-[11px] text-muted">
            {summary.hasNonPublicChain
              ? summary.sitePublicCalls != null && summary.sitePublicCalls > 0
                ? `${summary.scanActiveChains} 条链正常采集 · 另含站点公共节点 ${formatCount(summary.sitePublicCalls)} 次`
                : `三链共用自设 CU 预算 · ${summary.scanActiveChains} 条链正常采集`
              : `无配额上限 · ${summary.publicActiveChains} 条链正常采集`}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>{periodLabel}报错与熔断</span>
            {summary.opens && summary.opens > 0 ? (
              <ShieldAlert size={14} className="text-danger" />
            ) : summary.failures && summary.failures > 0 ? (
              <AlertTriangle size={14} className="text-warning" />
            ) : (
              <CheckCircle2 size={14} className="text-success" />
            )}
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <strong
              className={`text-2xl font-extrabold tracking-tight ${
                summary.opens && summary.opens > 0
                  ? "text-danger"
                  : summary.failures && summary.failures > 0
                    ? "text-warning"
                    : summary.failures === 0
                      ? "text-success"
                      : "text-muted"
              }`}
            >
              {formatCount(summary.failures)}
            </strong>
            {summary.failures != null && (
              <span className="text-xs font-semibold text-muted">次报错</span>
            )}
          </div>
          <p className="mt-1 truncate text-[11px] text-muted">
            {summary.failures != null ? (
              <>
                {summary.errorRate ? (
                  <span className={`font-semibold ${errorRateTextClass(summary.errorRate.tone)}`}>
                    {summary.errorRate.label}
                  </span>
                ) : null}
                {summary.errorRate ? " · " : ""}
                429 {formatCount(summary.limited)} · 熔断 {formatCount(summary.opens)}
              </>
            ) : (
              "暂无报错周期统计"
            )}
          </p>
        </div>
      </section>

      {/* Node Details Section */}
      <section aria-label="节点明细" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-foreground">节点与提供商明细</h2>
            <span className="rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[11px] font-semibold text-muted">
              {data.rows.length} 项
            </span>
          </div>

          <div
            role="group"
            aria-label="占比与报错统计周期"
            className="inline-flex items-center gap-1 rounded-xl border border-line bg-panel p-1 text-xs"
          >
            <span className="px-2 text-[11px] font-medium text-muted">占比与报错</span>
            {(["today", "month"] as const).map((p) => {
              const active = p === period;
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPeriod(p)}
                  className={`rounded-lg px-3 py-1.5 font-semibold transition-colors ${
                    active
                      ? "bg-accent-soft text-accent shadow-xs"
                      : "text-muted hover:text-foreground"
                  }`}
                >
                  {p === "today" ? "今日" : "本月"}
                </button>
              );
            })}
          </div>
        </div>

        <div className="lg:overflow-x-auto lg:rounded-2xl lg:border lg:border-line lg:bg-panel">
          <table className="block w-full text-sm lg:table">
            <thead className="hidden border-b border-line bg-workspace-surface-raised/50 text-right text-xs font-semibold text-muted lg:table-header-group">
              <tr>
                <th className="px-4 py-3.5 text-left lg:min-w-[210px]">节点 / 提供商</th>
                <th className="w-[168px] px-3 py-3.5 text-left">额度 / 占比</th>
                {TABLE_FIELDS.map((field) => (
                  <th key={field} className="whitespace-nowrap px-2.5 py-3.5">
                    {field}
                  </th>
                ))}
                <th className="whitespace-nowrap px-4 py-3.5">快照 / 起点</th>
              </tr>
            </thead>
            <tbody className="grid gap-3 sm:grid-cols-2 lg:table-row-group lg:divide-y lg:divide-line">
              {data.rows.map((row) => {
                const stats = row[period];
                const visual = rowVisuals.get(row.id)!;
                const isInactive = !row.unit;
                const stateStyle = rowStateClass(visual.activeState);

                const todayText = row.today
                  ? `${formatCount(row.today.calls)} ${row.unit}`
                  : "未统计";
                const monthText = row.month
                  ? `${formatCount(row.month.calls)} ${row.unit}`
                  : "未统计";
                const failuresVal = stats?.failures ?? null;
                const limitedVal = stats?.limited ?? null;
                const opensVal = stats?.opens ?? null;
                const lastSuccessText = formatUtcStamp(row.lastSuccessMs);

                const cells = [
                  {
                    label: TABLE_FIELDS[0],
                    text: todayText,
                    sub: visual.todaySubLabel,
                    subClass: "text-muted",
                    toneClass:
                      todayText === "未统计"
                        ? "text-xs font-normal text-muted"
                        : "font-semibold text-foreground",
                  },
                  {
                    label: TABLE_FIELDS[1],
                    text: monthText,
                    sub: visual.monthSubLabel,
                    subClass: "text-muted",
                    toneClass:
                      monthText === "未统计"
                        ? "text-xs font-normal text-muted"
                        : "font-semibold text-foreground",
                  },
                  {
                    label: TABLE_FIELDS[2],
                    text: formatCount(failuresVal),
                    sub: visual.errorRate?.label ?? null,
                    subClass: visual.errorRate ? errorRateTextClass(visual.errorRate.tone) : "text-muted",
                    toneClass:
                      failuresVal == null
                        ? "text-xs font-normal text-muted"
                        : failuresVal > 0
                          ? "font-semibold text-warning"
                          : "text-muted",
                  },
                  {
                    label: TABLE_FIELDS[3],
                    text: formatCount(limitedVal),
                    sub: null,
                    subClass: "text-muted",
                    toneClass:
                      limitedVal == null
                        ? "text-xs font-normal text-muted"
                        : limitedVal > 0
                          ? "font-semibold text-warning"
                          : "text-muted",
                  },
                  {
                    label: TABLE_FIELDS[4],
                    text: formatCount(opensVal),
                    sub: null,
                    subClass: "text-muted",
                    toneClass:
                      opensVal == null
                        ? "text-xs font-normal text-muted"
                        : opensVal > 0
                          ? "font-bold text-danger"
                          : "text-muted",
                  },
                  {
                    label: TABLE_FIELDS[5],
                    text: lastSuccessText,
                    sub: null,
                    subClass: "text-muted",
                    toneClass: "text-xs font-normal text-muted",
                  },
                ];

                return (
                  <tr
                    key={row.id}
                    data-testid={`rpc-row-${row.id}`}
                    className={`grid grid-cols-3 gap-y-2.5 rounded-2xl border border-line bg-panel p-4 transition-colors lg:table-row lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:hover:bg-workspace-surface-raised/50 ${
                      isInactive ? "opacity-70" : ""
                    }`}
                  >
                    <th
                      scope="row"
                      className="col-span-3 text-left font-normal lg:px-4 lg:py-3.5"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-foreground">{row.name}</span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stateStyle.pill}`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${stateStyle.dot}`} />
                          {visual.activeState}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                        <span>{row.source}</span>
                      </div>
                      {visual.activeNote && (
                        <div className="mt-1 inline-flex items-center gap-1 rounded-md bg-workspace-surface-raised px-1.5 py-0.5 text-[10.5px] leading-snug text-muted">
                          <Info size={11} className="shrink-0 opacity-75" />
                          <span>{visual.activeNote}</span>
                        </div>
                      )}
                    </th>

                    {/* Quota / Share Percentage Cell */}
                    <td className="col-span-3 rounded-xl bg-workspace-surface-raised/55 px-3 py-2.5 lg:table-cell lg:rounded-none lg:bg-transparent lg:px-3 lg:py-3.5 lg:align-middle">
                      <RowQuotaBar visual={visual.quotaCell} />
                    </td>

                    {cells.map((cell, idx) => (
                      <td
                        key={cell.label}
                        className={`lg:px-2.5 lg:py-3.5 lg:text-right lg:align-middle ${
                          idx < 2
                            ? "col-span-3 flex items-center justify-between gap-2 rounded-lg bg-workspace-surface-raised/55 px-3 py-2 lg:table-cell lg:rounded-none lg:bg-transparent"
                            : idx === 5
                              ? "col-span-3 flex items-center justify-between border-t border-line/70 pt-2.5 lg:table-cell lg:border-0 lg:pt-3.5"
                              : "col-span-1 flex flex-col gap-0.5 lg:table-cell"
                        } ${isInactive ? "hidden lg:table-cell" : ""} ${cell.toneClass}`}
                      >
                        <span className="text-[11px] font-normal text-muted lg:hidden">
                          {cell.label}
                        </span>
                        <div className="flex flex-col items-end lg:block">
                          <span className="whitespace-nowrap">{isInactive ? "—" : cell.text}</span>
                          {!isInactive && cell.sub && (
                            <span
                              className={`block text-[10.5px] font-medium leading-tight ${cell.subClass}`}
                            >
                              {cell.sub}
                            </span>
                          )}
                        </div>
                      </td>
                    ))}

                    <td
                      className={`col-span-3 text-xs leading-5 text-muted lg:px-4 lg:py-3.5 lg:text-right lg:align-middle ${
                        isInactive ? "hidden lg:table-cell" : ""
                      }`}
                    >
                      {row.at ? (
                        <div className="whitespace-nowrap">
                          <span className="lg:hidden">快照 </span>
                          <span className="text-foreground/80">{formatUtcStamp(row.at)}</span>
                        </div>
                      ) : row.unit ? (
                        "暂无快照"
                      ) : (
                        "—"
                      )}
                      {row.since && <div className="whitespace-nowrap text-[11px]">自 {row.since} 起</div>}
                      {row.detailSince && row.since && row.detailSince > row.since && (
                        <div className="whitespace-nowrap text-[11px]">
                          429 / 熔断自 {row.detailSince} 起
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Footnotes & Accounting Boundary */}
      <footer className="rounded-2xl border border-line bg-panel/70 p-4 text-xs leading-5 text-muted">
        <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground/85">
          <Info size={13} className="text-accent" />
          统计口径与过期说明
        </div>
        <ul className="list-disc space-y-1 pl-4 marker:text-muted/60">
          <li>
            BlockPI 按独立采集器保守记账（RU），含 WS 通知与套餐检查；站点侧 BlockPI 本地调用（按链计次）仅作副标列示，不与官方 RU 混加。套餐余量样本与本地授权账本各自独立。
          </li>
          <li>
            Ankr 由站点本地计量按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），不代表官方账户精确余额，也不与 BlockPI RU 或多链 CU 相加；仅在配置 ANKR_MONTHLY_CAP 后展示月度估算剩余百分比。
          </li>
          <li>
            公共节点（PublicNode）按同链合并多链扫描与站点本地调用（单位均为次，无配额上限，百分比表示同周期调用占比与报错率）；若某链切至 Alchemy 或自定义节点，站点公共节点单独成行且不计入扫描统计，扫描链行当月累计可能含切换前公共节点调用。
          </li>
          <li>
            「三链自设预算」展示 BSC / ETH / Base 三链共用的自设 CU 上限剩余比例，非第三方账号套餐总额。BlockPI 导出与站点本地落盘满 15 分钟、多链扫描快照满 2 小时标过期，各周期按实际贡献来源独立判断新鲜度，跨 UTC 日或跨月缺新快照时显示未统计。
          </li>
          {leasePoolView && (
            <li>
              预算租约中心仅管理跨任务配额分发与熔断状态（数据面直连上游）。BlockPI 始终为独立采集器 btw-shadow 预留其实际日用量 2 倍水位（样本不足时启用安全兜底），且套餐缩容或到期时自动收紧发放；dRPC 单次 eth_getLogs 严格按 100 区块上限分段；不同提供商计量单位（RU / Credits / CU / 次）各自核算，绝不直接相加。
            </li>
          )}
        </ul>
      </footer>
    </div>
  );
}
