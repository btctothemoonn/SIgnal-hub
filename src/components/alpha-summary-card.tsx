"use client";

import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { formatSignalSummaryTime, SignalSummaryFreshness } from "./signal-summary-events";
import type {
  AlphaSummaryAudience,
  AlphaSummaryOpinion,
  AlphaSummaryOpinionSource,
  AlphaSummaryScope,
  AlphaSummarySnapshot,
  AlphaSummaryTarget,
} from "@/lib/alpha-summary";
import { requestSignalFeedLocate, type SignalFeedLocateTarget } from "@/lib/signal-feed-locate";

const POLL_INTERVAL_MS = 10 * 60 * 1000;
const MIN_MANUAL_BUSY_MS = 700;
const SUMMARY_SCOPES: {
  id: AlphaSummaryScope;
  label: string;
  title: string;
  emptyWindow: string;
  pollMs: number;
}[] = [
  {
    id: "12h",
    label: "12h",
    title: "短线消息总结",
    emptyWindow: "最近 12 小时",
    pollMs: POLL_INTERVAL_MS,
  },
  {
    id: "today",
    label: "24h",
    title: "24 小时消息总结",
    emptyWindow: "最近 24 小时",
    pollMs: 15 * 60 * 1000,
  },
  {
    id: "3d",
    label: "3天",
    title: "近 3 天趋势总结",
    emptyWindow: "近 3 天",
    pollMs: 30 * 60 * 1000,
  },
];

type AlphaSummaryCardProps = {
  audience?: AlphaSummaryAudience;
  compact?: boolean;
  className?: string;
  deskLabel?: string;
  endpoint?: string;
  showHeaderMeta?: boolean;
};

type AlphaSummaryScopeResultProps = {
  audience: AlphaSummaryAudience;
  compact: boolean;
  scope: AlphaSummaryScope;
  snapshot: AlphaSummarySnapshot | null;
  manualMessage: string | null;
};

function formatTime(raw: string | null) {
  if (!raw) return "n/a";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "n/a";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function scopeConfig(scope: AlphaSummaryScope) {
  return SUMMARY_SCOPES.find((item) => item.id === scope) ?? SUMMARY_SCOPES[0];
}

function scopeTitle(scope: AlphaSummaryScope) {
  return scopeConfig(scope).title;
}

function statusLabel(snapshot: AlphaSummarySnapshot | null) {
  if (!snapshot) return "加载中";
  if (snapshot.status === "needs_key") return "待配置";
  if (snapshot.status === "empty") return "暂无数据";
  if (snapshot.status === "error") return "生成失败";
  if (snapshot.status === "generated") return "已生成";
  return "缓存";
}

function statusTone(snapshot: AlphaSummarySnapshot | null) {
  if (!snapshot) return "bg-info-soft text-info";
  if (snapshot.status === "needs_key" || snapshot.status === "error") {
    return "bg-danger-soft text-danger";
  }
  if (snapshot.status === "empty") return "bg-warning-soft text-warning";
  return "bg-success-soft text-success";
}

function manualResultMessage(snapshot: AlphaSummarySnapshot, label: string) {
  if (snapshot.status === "empty") {
    return `已检查：${label}暂无可总结消息，暂未调用 AI。`;
  }
  if (snapshot.status === "needs_key") {
    return "生成失败：AI key 还没有配置。";
  }
  if (snapshot.status === "error") {
    return `生成失败：${snapshot.error || "请稍后重试。"}`;
  }
  if (snapshot.status === "generated") {
    return `已重新生成：${formatTime(snapshot.generatedAt)}`;
  }
  return `已刷新：${formatTime(snapshot.generatedAt)}`;
}

function locateTarget(source: AlphaSummaryOpinionSource): SignalFeedLocateTarget {
  return source.container
    ? { id: source.id, containerId: source.container.id, ...(source.layer ? { layer: source.layer } : {}) }
    : { id: source.id };
}

function sourceTitle(source: AlphaSummaryOpinionSource, index: number, total: number) {
  const where = source.layer === "reply" ? "（回复上文）" : source.layer === "quote" ? "（被引用原帖）" : "";
  const who = source.author
    ? ` · ${source.author}${source.authorMismatch ? "（非署名本人，仅作相关证据）" : ""}`
    : source.authorMismatch ? " · 非署名本人，仅作相关证据" : "";
  return total > 1 ? `定位到第 ${index + 1}/${total} 条原帖${who}${where}` : `定位到原帖${who}${where}`;
}

// A plain click asks the signal feed on this page to show exactly this post
// (its own row, the group member, or the quote block inside the card that
// carries it). When the feed does not hold it (other filters, older than the
// loaded feed) the link opens the real original post in a new tab.
function locateOnClick(source: AlphaSummaryOpinionSource) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (requestSignalFeedLocate([locateTarget(source)])) event.preventDefault();
  };
}

// The author name goes to the first (most representative) source the author
// wrote; numbered links reach each source, including evidence written by
// somebody else, which never becomes the author's own link.
function OpinionAuthor({ opinion }: { opinion: AlphaSummaryOpinion }) {
  const sources = opinion.sources ?? [];
  const first = sources[0] && !sources[0].authorMismatch ? sources[0] : null;
  const numbered = sources.length > 1 || (sources.length > 0 && !first);
  return (
    <>
      {first ? <a
        href={first.link}
        target="_blank"
        rel="noopener noreferrer"
        data-summary-opinion-source
        data-summary-source-id={first.id}
        title={sourceTitle(first, 0, sources.length)}
        onClick={locateOnClick(first)}
        className="font-medium text-foreground underline decoration-accent/60 decoration-dotted underline-offset-4 transition-colors hover:text-accent hover:decoration-solid"
      >
        {opinion.author}
      </a> : <span className="font-medium">{opinion.author}</span>}
      {numbered ? (
        <span className="ml-1 inline-flex gap-0.5 align-baseline" data-summary-opinion-source-list>
          {sources.map((source, index) => (
            <a
              key={source.id}
              href={source.link}
              target="_blank"
              rel="noopener noreferrer"
              data-summary-opinion-source-index={index + 1}
              data-summary-source-id={source.id}
              aria-label={`${opinion.author} 来源 ${index + 1}${source.authorMismatch ? "（非本人）" : ""}`}
              data-summary-source-author-mismatch={source.authorMismatch || undefined}
              title={sourceTitle(source, index, sources.length)}
              onClick={locateOnClick(source)}
              className={`inline-flex h-4 min-w-4 items-center justify-center rounded border px-1 text-[10px] font-semibold leading-none no-underline transition-colors hover:bg-accent-soft ${
                source.authorMismatch ? "border-dashed border-line text-muted" : "border-accent/40 text-accent"
              }`}
            >
              {index + 1}
            </a>
          ))}
        </span>
      ) : null}
    </>
  );
}

function TargetHeading({ target }: { target: AlphaSummaryTarget }) {
  if (!target.symbol) {
    return (
      <h4 className="break-words text-sm font-semibold text-accent">
        {target.target}
      </h4>
    );
  }
  const params = new URLSearchParams({ symbol: target.symbol });
  if (target.venue === "hyperliquid") params.set("venue", "hyperliquid");
  return (
    <h4 className="break-words text-sm font-semibold text-accent">
      <Link
        href={`/news?${params.toString()}`}
        prefetch={false}
        title={`前往新闻交易查看 ${target.symbol} K 线与下单`}
        data-summary-target-link
        data-summary-target-symbol={target.symbol}
        data-summary-target-venue={target.venue || undefined}
        className="group inline rounded-sm text-accent underline decoration-accent/55 decoration-dotted underline-offset-4 transition-colors hover:decoration-accent hover:decoration-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-panel-strong"
      >
        {target.target}
        <ArrowUpRight
          aria-hidden
          className="ml-0.5 inline-block h-3.5 w-3.5 align-[-0.15em] opacity-75 transition-opacity group-hover:opacity-100"
        />
      </Link>
    </h4>
  );
}

function AlphaSummaryScopeResult({
  audience,
  compact,
  scope,
  snapshot,
  manualMessage,
}: AlphaSummaryScopeResultProps) {
  const summary = snapshot?.summary ?? null;
  const isProblem =
    snapshot?.status === "needs_key" || snapshot?.status === "error";
  const activeScopeTitle = scopeTitle(scope);

  const insightGridClass = compact
    ? "grid gap-3"
    : "grid gap-4 2xl:grid-cols-[minmax(0,1.15fr)_minmax(20rem,0.85fr)]";

  return (
    <div className="px-4 py-4 sm:px-5">
        {audience === "signals" ? <SignalSummaryFreshness snapshot={snapshot} /> : null}
        {manualMessage ? (
          <p
            className={`mb-4 rounded-lg border px-3 py-2 text-xs leading-5 ${
              manualMessage.includes("失败") || manualMessage.includes("请求失败")
                ? "border-danger/30 bg-danger-soft text-danger"
                : "border-line/60 bg-panel-strong text-muted"
            }`}
          >
            {manualMessage}
          </p>
        ) : null}

        {summary ? (
          <div className="space-y-5">
            <div className="border-l-2 border-accent pl-3">
              <p className="text-xs font-semibold uppercase text-muted">
                总结
              </p>
              <h2
                className={`mt-2 break-words font-semibold text-foreground [overflow-wrap:anywhere] ${
                  compact ? "text-lg leading-7" : "text-xl leading-8 sm:text-2xl"
                }`}
              >
                {summary.headline}
              </h2>
            </div>

            <div className={insightGridClass}>
              {[
                { label: "股票", targets: summary.stocks },
                { label: "币圈", targets: summary.crypto },
              ].map(({ label, targets }) => (
                <section key={label} aria-label={label} className="min-w-0 rounded-lg border border-line/60 bg-panel-strong/90 p-4">
                  <h3 className="text-sm font-semibold text-foreground">{label}</h3>
                  {targets ? (
                    targets.length > 0 ? (
                      <div className="mt-3 space-y-4">
                        {targets.map((target) => (
                          <article key={target.target}>
                            <TargetHeading target={target} />
                            <ul className="mt-2 space-y-2">
                              {target.opinions.map((opinion) => (
                                <li key={`${opinion.author}-${opinion.view}`} className="break-words text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
                                  <OpinionAuthor opinion={opinion} />：{opinion.view}
                                </li>
                              ))}
                            </ul>
                          </article>
                        ))}
                      </div>
                    ) : <p className="mt-2 text-sm text-muted">本期暂无相关标的观点。</p>
                  ) : <p className="mt-2 text-sm text-muted">旧版总结正在更新标的分类。</p>}
                </section>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="border-l-2 border-line pl-3">
              <p className="text-xs font-semibold uppercase text-muted">
                {activeScopeTitle}
              </p>
              <h2 className="mt-2 text-xl font-semibold text-foreground">
                等待可总结信号
              </h2>
            </div>
            <p
              className={`rounded-lg border border-line/60 bg-panel-strong px-3 py-2 text-sm leading-6 ${
                isProblem ? "text-danger" : "text-muted"
              }`}
            >
              {snapshot?.error ||
                (snapshot?.status === "empty"
                  ? "当前周期还没有可总结的消息。"
                  : "正在读取本地缓存。")}
            </p>
          </div>
        )}
    </div>
  );
}

export function AlphaSummaryCard({
  audience = "signals",
  compact = false,
  className = "",
  deskLabel = "Signals AI",
  endpoint = "/api/alpha-summary",
  showHeaderMeta = true,
}: AlphaSummaryCardProps) {
  const [scope, setScope] = useState<AlphaSummaryScope>("12h");
  const [snapshotRecord, setSnapshotRecord] = useState<{
    scope: AlphaSummaryScope;
    snapshot: AlphaSummarySnapshot;
  } | null>(null);
  const [busyScope, setBusyScope] = useState<AlphaSummaryScope | null>(null);
  const [manualMessageRecord, setManualMessageRecord] = useState<{
    scope: AlphaSummaryScope;
    message: string;
  } | null>(null);
  const requestsInFlight = useRef<Set<AlphaSummaryScope>>(new Set());
  const abortControllers = useRef<Map<AlphaSummaryScope, Set<AbortController>>>(
    new Map(),
  );
  const snapshot =
    snapshotRecord?.scope === scope ? snapshotRecord.snapshot : null;
  const manualMessage =
    manualMessageRecord?.scope === scope ? manualMessageRecord.message : null;
  const activeScope = scopeConfig(scope);
  const summaryPeriodLabel = snapshot?.period.label ?? activeScope.emptyWindow;
  const metaItems = snapshot
    ? [
        { label: "窗口", value: snapshot.period.label },
        { label: "模型", value: snapshot.model },
        {
          label: "来源",
          value: `${snapshot.itemCount} 条 · TG ${snapshot.sourceCounts.telegram} / X ${snapshot.sourceCounts.x}`,
        },
        {
          label: audience === "signals" ? "成功" : "更新",
          value: audience === "signals"
            ? formatSignalSummaryTime(snapshot.generatedAt, snapshot.period.timeZone)
            : formatTime(snapshot.generatedAt),
        },
      ]
    : [
        { label: "窗口", value: activeScope.emptyWindow },
        { label: "模型", value: "AI" },
        { label: "来源", value: "读取中" },
        { label: "更新", value: "n/a" },
      ];

  const loadSummary = useCallback(
    async (force = false, targetScope: AlphaSummaryScope) => {
      if (requestsInFlight.current.has(targetScope)) return;
      requestsInFlight.current.add(targetScope);
      const controller = new AbortController();
      const scopedControllers =
        abortControllers.current.get(targetScope) ?? new Set<AbortController>();
      scopedControllers.add(controller);
      abortControllers.current.set(targetScope, scopedControllers);
      const startedAt = Date.now();
      const targetScopeConfig = scopeConfig(targetScope);
      const manualProgressMessage = `正在重新生成${targetScopeConfig.label}总结...`;
      if (force) {
        setManualMessageRecord({
          scope: targetScope,
          message: manualProgressMessage,
        });
      }
      setBusyScope(targetScope);
      try {
        const params = new URLSearchParams({ scope: targetScope });
        if (audience !== "signals") params.set("audience", audience);
        const response = await fetch(`${endpoint}?${params.toString()}`, {
          method: force ? "POST" : "GET",
          headers: force ? { "Content-Type": "application/json" } : undefined,
          body: force
            ? JSON.stringify({ force: true, scope: targetScope, audience })
            : undefined,
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = (await response.json()) as AlphaSummarySnapshot;
        if (!controller.signal.aborted && scope === targetScope) {
          setSnapshotRecord({ scope: targetScope, snapshot: payload });
          if (force) {
            setManualMessageRecord({
              scope: targetScope,
              message: manualResultMessage(payload, targetScopeConfig.label),
            });
          }
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          if (force) {
            setManualMessageRecord((current) =>
              current?.scope === targetScope &&
              current.message === manualProgressMessage
                ? null
                : current,
            );
          }
          return;
        }
        if (force && !controller.signal.aborted && scope === targetScope) {
          setManualMessageRecord({
            scope: targetScope,
            message: `请求失败：${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        }
      } finally {
        if (force && !controller.signal.aborted) {
          const waitMs = MIN_MANUAL_BUSY_MS - (Date.now() - startedAt);
          if (waitMs > 0) {
            await new Promise((resolve) => window.setTimeout(resolve, waitMs));
          }
        }
        requestsInFlight.current.delete(targetScope);
        const currentScopedControllers =
          abortControllers.current.get(targetScope);
        currentScopedControllers?.delete(controller);
        if (currentScopedControllers?.size === 0) {
          abortControllers.current.delete(targetScope);
        }
        setBusyScope((current) => (current === targetScope ? null : current));
      }
    },
    [audience, endpoint, scope],
  );

  useEffect(() => {
    const controllers = abortControllers.current;
    const inFlightScopes = requestsInFlight.current;
    const loadTimer = window.setTimeout(() => {
      void loadSummary(false, scope);
    }, 0);
    const pollTimer = window.setInterval(() => {
      void loadSummary(false, scope);
    }, activeScope.pollMs);
    return () => {
      window.clearTimeout(loadTimer);
      window.clearInterval(pollTimer);
      controllers.forEach((scopedControllers) => {
        scopedControllers.forEach((controller) => {
          controller.abort();
        });
      });
      controllers.clear();
      inFlightScopes.clear();
    };
  }, [activeScope.pollMs, loadSummary, scope]);

  const scopeTabs = (
    <div className="grid w-full grid-cols-3 gap-0.5 rounded-lg border border-line/70 bg-workspace-canvas p-0.5 sm:max-w-sm">
      {SUMMARY_SCOPES.map((item) => {
        const selected = item.id === scope;
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={selected}
            onClick={() => setScope(item.id)}
            className={`h-7 rounded-md border px-1.5 text-[11px] font-semibold transition-colors ${
              selected
                ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                : "border-transparent text-muted hover:bg-panel hover:text-foreground"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <section
      className={[
        "relative min-w-0 overflow-hidden rounded-lg border border-line/70 bg-panel-strong shadow-[0_16px_40px_-32px_rgba(15,23,42,0.28)] pointer-events-auto",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="border-b border-line/60 bg-panel-strong/72 px-4 py-3 sm:px-5">
        <div
          className={`flex flex-col gap-2 ${
            compact ? "" : "xl:flex-row xl:items-center xl:justify-between"
          }`}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {showHeaderMeta ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="rounded-md border border-line/70 bg-background/45 px-2 py-1 text-[11px] font-semibold uppercase text-muted">
                  {deskLabel}
                </span>
                <span
                  className={`rounded-md px-2 py-1 text-[11px] font-semibold ${statusTone(snapshot)}`}
                >
                  {statusLabel(snapshot)}
                </span>
                {metaItems.map((item) => (
                  <span
                    key={item.label}
                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-line/60 bg-panel px-2 py-1 text-[11px] text-muted"
                  >
                    <span className="shrink-0">{item.label}</span>
                    <span className="min-w-0 truncate font-medium text-foreground">
                      {item.value}
                    </span>
                  </span>
                ))}
              </div>
            ) : (
              <div
                data-alpha-summary-period
                className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-line/60 bg-panel px-2 py-1 text-[11px] text-muted sm:w-fit"
              >
                <span className="shrink-0">周期</span>
                <span className="min-w-0 truncate font-medium text-foreground">
                  {summaryPeriodLabel}
                </span>
              </div>
            )}

            {scopeTabs}
          </div>

          <div className="flex shrink-0 items-center">
            <button
              type="button"
              disabled={busyScope === scope}
              onClick={() => void loadSummary(true, scope)}
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-accent/40 bg-accent-soft px-3 text-xs font-semibold text-accent transition-colors hover:border-accent/60 hover:bg-accent/20 disabled:opacity-60"
            >
              {busyScope === scope ? "生成中..." : "重新生成"}
            </button>
          </div>
        </div>
      </div>
      <AlphaSummaryScopeResult
        audience={audience}
        compact={compact}
        scope={scope}
        snapshot={snapshot}
        manualMessage={manualMessage}
      />
    </section>
  );
}
