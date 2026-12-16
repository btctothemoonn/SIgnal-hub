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
  Info,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import type { RpcUsage } from "@/lib/rpc-usage-reader";
import {
  buildQuotaCardModel,
  formatCompactNumber,
  formatCountdown,
  formatCount,
  formatRelativeAge,
  formatRu,
  formatUtcStamp,
  summarizeRpcNodes,
  type QuotaCardModel,
  type QuotaTone,
} from "@/lib/rpc-quota-view";

const TABLE_FIELDS = ["今日", "本月", "报错", "其中 429", "触发熔断", "最近成功"] as const;

type TonePalette = {
  text: string;
  badge: string;
  bar: string;
  stroke: string;
  glow: string;
  dot: string;
};

function getTonePalette(tone: QuotaTone, primaryAccent = false): TonePalette {
  if (tone === "healthy") {
    if (primaryAccent) {
      return {
        text: "text-accent",
        badge: "border-accent/30 bg-accent-soft text-accent",
        bar: "bg-accent",
        stroke: "var(--accent)",
        glow: "from-accent/[0.09] via-accent/[0.02] to-transparent",
        dot: "bg-accent",
      };
    }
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

function QuotaRingGauge({
  model,
  palette,
  label,
}: {
  model: QuotaCardModel;
  palette: TonePalette;
  label: string;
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
              : "剩余";

  const ariaLabel =
    model.remainingPct != null
      ? `${label}剩余 ${model.remainingPctText}，已用 ${model.usedPctText}`
      : `${label}${centerSubLabel}`;

  return (
    <div
      role="img"
      aria-label={ariaLabel}
      className="relative flex h-[96px] w-[96px] shrink-0 items-center justify-center sm:h-[108px] sm:w-[108px]"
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
            model.remainingPctText.length >= 6 ? "text-lg sm:text-xl" : "text-xl sm:text-2xl"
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
  usedLabel,
  totalLabel,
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
  usedLabel: string;
  totalLabel: string;
  model: QuotaCardModel;
  primaryAccent?: boolean;
  icon: "package" | "grant";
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
                {icon === "package" ? <Sparkles size={14} /> : <ShieldCheck size={14} />}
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
                  ≈ {compactRemaining} RU
                </span>
              )}
            </div>

            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <strong
                className={`break-all text-3xl font-extrabold leading-none tracking-tight tabular-nums sm:text-[2.125rem] ${
                  model.kind === "missing" ? "text-muted" : palette.text
                }`}
              >
                {model.remaining == null ? "未统计" : formatCount(model.remaining)}
              </strong>
              {model.remaining != null && (
                <span className="text-sm font-bold text-muted">RU</span>
              )}
            </div>

            <p className="mt-2 text-xs text-muted tabular-nums">
              {model.kind === "metered" || model.kind === "depleted" ? (
                <>
                  {totalLabel}{" "}
                  <span className="font-semibold text-foreground/85">
                    {formatRu(model.total)}
                  </span>
                  {compactTotal ? ` (${compactTotal})` : ""}
                </>
              ) : model.kind === "unbounded" ? (
                "已采到余量样本，暂无经审核的套餐总额配置"
              ) : model.kind === "zero-cap" ? (
                `${totalLabel} 0 RU`
              ) : (
                "暂未读取到有效本地快照"
              )}
            </p>
          </div>

          <QuotaRingGauge model={model} palette={palette} label={title} />
        </div>

        {/* High-contrast horizontal progress bar with dual percentage readout */}
        <div className="mt-5">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <span className={`h-2 w-2 rounded-full ${palette.dot}`} />
              <span className={model.kind === "missing" ? "text-muted" : palette.text}>
                剩余 {model.remainingPctText}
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
                className={`h-full rounded-full transition-[width] duration-700 ease-out ${palette.bar}`}
                style={{ width: `${model.fillPct}%` }}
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
            <dt className="text-[11px] font-medium text-muted">剩余额度</dt>
            <dd
              className={`mt-0.5 truncate font-bold ${
                model.kind === "missing" ? "text-muted" : palette.text
              }`}
              title={formatRu(model.remaining)}
            >
              {model.remaining == null ? "未统计" : formatCount(model.remaining)}
            </dd>
            <dd className="text-[10px] text-muted">
              {model.remainingPct != null ? `${model.remainingPctText} 剩余` : "RU"}
            </dd>
          </div>

          <div className="min-w-0 border-l border-line pl-2.5">
            <dt className="text-[11px] font-medium text-muted">{usedLabel}</dt>
            <dd
              className="mt-0.5 truncate font-bold text-foreground"
              title={formatRu(model.used)}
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
              title={formatRu(model.total)}
            >
              {model.total == null ? "未配置" : formatCount(model.total)}
            </dd>
            <dd className="text-[10px] text-muted">
              {compactTotal ? `≈ ${compactTotal} RU` : model.total != null ? "RU" : "无上限数据"}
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

  const summary = useMemo(
    () => (data ? summarizeRpcNodes(data, period) : null),
    [data, period],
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

  if (!data || !planModel || !grantModel || !summary) {
    return <LoadingSkeleton />;
  }

  const sampleAge = formatRelativeAge(data.sample?.checked, data.now);
  const planCountdown = formatCountdown(data.plan?.expires, data.now);
  const grantCountdown = formatCountdown(data.grant?.until, data.now);
  const periodLabel = period === "today" ? "今日" : "本月";

  const blockpiBurnText =
    summary.blockpiToday != null || summary.blockpiMonth != null
      ? `今日消耗 ${formatRu(summary.blockpiToday)} · 本月累计 ${formatRu(summary.blockpiMonth)}`
      : null;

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

      {/* Hero Section: Glanceable Remaining Quota & Percentage Spotlight */}
      <section aria-label="BlockPI 套餐和本地授权" className="grid gap-4 lg:grid-cols-2">
        <QuotaSpotlightCard
          testId="rpc-quota-card-blockpi"
          title="BlockPI · 套餐剩余额度"
          subtitle="香港 BTW · BSC 主力节点（套餐余量样本）"
          heroCaption="当前剩余额度"
          usedLabel="已用"
          totalLabel="套餐总额"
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
          title="香港 BTW · 本地授权名义余量"
          subtitle="按授权上限扣除累计记账，不按月重置"
          heroCaption="当前名义余量"
          usedLabel="已扣减"
          totalLabel="授权上限"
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
      </section>

      {/* Mid Overview KPI Strip */}
      <section
        aria-label="RPC 节点运行概览"
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
      >
        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>活跃采集节点</span>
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
              <span className="font-semibold text-warning">{summary.staleCount} 节点已过期</span>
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
              {period === "today"
                ? formatCount(summary.blockpiToday)
                : formatCount(summary.blockpiMonth)}
            </strong>
            {(period === "today" ? summary.blockpiToday : summary.blockpiMonth) != null && (
              <span className="text-xs font-semibold text-muted">RU</span>
            )}
          </div>
          <p className="mt-1 truncate text-[11px] text-muted">
            {period === "today"
              ? `本月累计 ${formatRu(summary.blockpiMonth)}`
              : `今日消耗 ${formatRu(summary.blockpiToday)}`}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-muted">
            <span>Orca 公共节点 ({periodLabel})</span>
            <Activity size={14} className="text-info" />
          </div>
          <div className="mt-2 flex items-baseline gap-1">
            <strong className="truncate text-2xl font-extrabold tracking-tight text-foreground">
              {formatCount(summary.orcaCalls)}
            </strong>
            {summary.orcaCalls != null && (
              <span className="text-xs font-semibold text-muted">次</span>
            )}
          </div>
          <p className="mt-1 text-[11px] text-muted">
            无配额上限 · {summary.orcaActiveChains} 条链正常采集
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
          <p className="mt-1 text-[11px] text-muted">
            {summary.failures != null
              ? `429 限流 ${formatCount(summary.limited)} · 熔断 ${formatCount(summary.opens)}`
              : "暂无报错周期统计"}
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
            aria-label="报错与熔断统计周期"
            className="inline-flex items-center gap-1 rounded-xl border border-line bg-panel p-1 text-xs"
          >
            <span className="px-2 text-[11px] font-medium text-muted">报错与熔断</span>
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

        <div className="lg:overflow-hidden lg:rounded-2xl lg:border lg:border-line lg:bg-panel">
          <table className="block w-full text-sm lg:table">
            <thead className="hidden border-b border-line bg-workspace-surface-raised/50 text-right text-xs font-semibold text-muted lg:table-header-group">
              <tr>
                <th className="px-5 py-3.5 text-left">节点 / 来源</th>
                {TABLE_FIELDS.map((field) => (
                  <th key={field} className="px-3 py-3.5">
                    {field}
                  </th>
                ))}
                <th className="px-5 py-3.5">快照 / 记录起点</th>
              </tr>
            </thead>
            <tbody className="grid gap-3 sm:grid-cols-2 lg:table-row-group lg:divide-y lg:divide-line">
              {data.rows.map((row) => {
                const stats = row[period];
                const isInactive = !row.unit;
                const stateStyle = rowStateClass(row.state);
                const isBlockpi = row.name === "BlockPI";
                const isOrcaPublic = row.source === "Orca 公共节点";
                const blockpiBadgePalette = getTonePalette(planModel.tone, true);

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
                    toneClass:
                      todayText === "未统计"
                        ? "text-xs font-normal text-muted"
                        : "font-semibold text-foreground",
                  },
                  {
                    label: TABLE_FIELDS[1],
                    text: monthText,
                    toneClass:
                      monthText === "未统计"
                        ? "text-xs font-normal text-muted"
                        : "font-semibold text-foreground",
                  },
                  {
                    label: TABLE_FIELDS[2],
                    text: formatCount(failuresVal),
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
                    toneClass: "text-xs font-normal text-muted",
                  },
                ];

                return (
                  <tr
                    key={row.name}
                    className={`grid grid-cols-3 gap-y-3 rounded-2xl border border-line bg-panel p-4 transition-colors lg:table-row lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:hover:bg-workspace-surface-raised/50 ${
                      isInactive ? "opacity-70" : ""
                    }`}
                  >
                    <th
                      scope="row"
                      className="col-span-3 text-left font-normal lg:px-5 lg:py-4"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-foreground">{row.name}</span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stateStyle.pill}`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${stateStyle.dot}`} />
                          {row.state}
                        </span>
                        {isBlockpi && planModel.remainingPct != null && (
                          <span
                            className={`rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${blockpiBadgePalette.badge}`}
                          >
                            余 {planModel.remainingPctText}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                        <span>{row.source}</span>
                        {isOrcaPublic && (
                          <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 text-[10px] font-medium text-muted">
                            无配额上限
                          </span>
                        )}
                      </div>
                    </th>

                    {cells.map((cell, idx) => (
                      <td
                        key={cell.label}
                        className={`lg:px-3 lg:py-4 lg:text-right ${
                          idx < 2
                            ? "col-span-3 flex items-center justify-between rounded-lg bg-workspace-surface-raised/55 px-3 py-2 lg:table-cell lg:rounded-none lg:bg-transparent"
                            : idx === 5
                              ? "col-span-3 flex items-center justify-between border-t border-line/70 pt-2.5 lg:table-cell lg:border-0 lg:pt-4"
                              : "col-span-1 flex flex-col gap-0.5 lg:table-cell"
                        } ${isInactive ? "hidden lg:table-cell" : ""} ${cell.toneClass}`}
                      >
                        <span className="text-[11px] font-normal text-muted lg:hidden">
                          {cell.label}
                        </span>
                        <span>{isInactive ? "—" : cell.text}</span>
                      </td>
                    ))}

                    <td
                      className={`col-span-3 text-xs leading-5 text-muted lg:px-5 lg:py-4 lg:text-right ${
                        isInactive ? "hidden lg:table-cell" : ""
                      }`}
                    >
                      {row.at ? (
                        <div>
                          <span className="lg:hidden">快照 </span>
                          <span className="text-foreground/80">{formatUtcStamp(row.at)}</span>
                        </div>
                      ) : row.unit ? (
                        "暂无快照"
                      ) : (
                        "—"
                      )}
                      {row.since && <div className="text-[11px]">自 {row.since} 起</div>}
                      {row.detailSince && row.since && row.detailSince > row.since && (
                        <div className="text-[11px]">429 / 熔断自 {row.detailSince} 起</div>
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
        <ul className="space-y-1 pl-4 list-disc marker:text-muted/60">
          <li>
            BlockPI 按香港 BTW 采集器保守记账，含 WS 通知和套餐检查，不含网站请求。套餐样本与本地记账独立。
          </li>
          <li>
            Orca 按链统计公共 RPC 调用（无配额上限），含重试，排除本地拒绝。报错按节点故障计，429 为其中的明确状态码；三链共用熔断，仅记在触发链。
          </li>
          <li>
            只累计有记录的时段。香港导出满 15 分钟、Orca 推送超过 2 小时标记过期，跨日或跨月缺少新快照时显示未统计。
          </li>
        </ul>
      </footer>
    </div>
  );
}
