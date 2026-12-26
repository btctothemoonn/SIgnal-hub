"use client";

import {
  Activity,
  ArrowUpRight,
  Bitcoin,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Cpu,
  ExternalLink,
  Flame,
  Globe2,
  LoaderCircle,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  groupDailyBriefItems,
  getDailyBriefGroup,
  splitMarketPulse,
  type DailyBriefGroupId,
} from "@/lib/daily-brief-display";
import type {
  DailyBriefHistoryEntry,
  DailyBriefItem,
  DailyBriefSnapshot,
} from "@/lib/daily-investment-brief";

const BRIEF_GROUPS = [
  { id: "ai", label: "AI 科技", icon: Cpu },
  { id: "crypto", label: "币圈", icon: Bitcoin },
  { id: "markets", label: "宏观市场", icon: Globe2 },
] as const;

function formatTime(value: string | null) {
  if (!value) return "暂无";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "暂无";
  return `${new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date)} UTC+8`;
}

function formatHistoryDate(dateKey: string) {
  const [, month, day] = dateKey.split("-").map(Number);
  return `${month}月${day}日`;
}

function historyEntryFromSnapshot(
  snapshot: DailyBriefSnapshot,
): DailyBriefHistoryEntry | null {
  if (!snapshot.success || !snapshot.brief) return null;
  return {
    dateKey: snapshot.period.dateKey,
    label: snapshot.period.label,
    generatedAt: snapshot.generatedAt,
    title: snapshot.brief.title,
    itemCount: snapshot.brief.items.length,
  };
}

function statusLabel(snapshot: DailyBriefSnapshot, pending: boolean) {
  if (pending) return "生成中";
  if (snapshot.status === "generated") return "已生成";
  if (snapshot.status === "cached") return "最近一次简报";
  if (snapshot.status === "needs_key") return "等待密钥";
  if (snapshot.status === "error") return "生成失败";
  return "暂无缓存";
}

function sourceSummary(snapshot: DailyBriefSnapshot) {
  const entries = Object.entries(snapshot.sourceCounts);
  if (entries.length === 0) return "独立新闻源暂未返回内容";
  return entries.map(([name, count]) => `${name} ${count}`).join(" · ");
}

function ItemImage({ item }: { item: DailyBriefItem }) {
  if (!item.imageUrl) {
    return (
      <div className="flex aspect-[16/7] min-h-28 items-center justify-center border-b border-line bg-workspace-canvas text-muted sm:aspect-auto sm:min-h-full sm:border-b-0 sm:border-r">
        <div className="flex flex-col items-center gap-2">
          <Globe2 aria-hidden className="h-5 w-5" />
          <span className="text-xs font-semibold">
            {item.sourceNames[0] || "News"}
          </span>
        </div>
      </div>
    );
  }

  const safeImageUrl = item.imageUrl.replace(/["\\]/g, "\\$&");
  return (
    <div
      role="img"
      aria-label={`${item.title} 配图`}
      className="aspect-[16/7] min-h-28 border-b border-line bg-workspace-canvas bg-cover bg-center bg-no-repeat sm:aspect-auto sm:min-h-full sm:border-b-0 sm:border-r"
      style={{ backgroundImage: `url("${safeImageUrl}")` }}
    />
  );
}

function BriefFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-w-0 gap-1 px-3 py-2.5 sm:grid-cols-[4.75rem_minmax(0,1fr)] sm:gap-3">
      <div className="text-[11px] font-semibold text-muted">{label}</div>
      <p className="min-w-0 text-[13px] leading-relaxed text-foreground">
        {value}
      </p>
    </div>
  );
}

const FALLBACK_TICKER_PATTERNS: Array<[string, RegExp]> = [
  ["BTC", /\b(BTC|BITCOIN)\b|比特币/i],
  ["ETH", /\b(ETH|ETHEREUM)\b|以太坊/i],
  ["SOL", /\b(SOL|SOLANA)\b/i],
  ["BNB", /\b(BNB)\b|币安币/i],
  ["XRP", /\b(XRP|RIPPLE)\b/i],
  ["DOGE", /\b(DOGE|DOGECOIN)\b|狗狗币/i],
  ["HYPE", /\b(HYPE|HYPERLIQUID)\b/i],
  ["NVDA", /\b(NVDA|NVIDIA)\b|英伟达/i],
  ["TSLA", /\b(TSLA|TESLA)\b|特斯拉/i],
  ["AAPL", /\b(AAPL|APPLE)\b|苹果/i],
  ["AMD", /\b(AMD)\b/i],
  ["COIN", /\b(COIN|COINBASE)\b/i],
  ["MSTR", /\b(MSTR|MICROSTRATEGY)\b/i],
];

function resolveCardTickers(item: DailyBriefItem): string[] {
  if (item.tickers && item.tickers.length > 0) return item.tickers.slice(0, 4);
  const text = `${item.title} ${item.whatHappened} ${item.investmentImpact}`;
  const found: string[] = [];
  for (const [ticker, pattern] of FALLBACK_TICKER_PATTERNS) {
    if (pattern.test(text)) {
      found.push(ticker);
      if (found.length >= 4) break;
    }
  }
  return found;
}

function BriefItemCard({ item }: { item: DailyBriefItem }) {
  const cardTickers = resolveCardTickers(item);
  const directionTone =
    item.impactDirection === "bullish"
      ? { label: "利多", className: "border-success/30 bg-success-soft text-success" }
      : item.impactDirection === "bearish"
        ? { label: "利空", className: "border-danger/30 bg-danger-soft text-danger" }
        : item.impactDirection === "neutral"
          ? { label: "中性", className: "border-line bg-workspace-surface-raised text-muted" }
          : null;
  const tone =
    item.importance === "high"
      ? {
          border: "border-l-danger",
          badge: "border-danger/25 bg-danger-soft text-danger",
          label: "高优先",
        }
      : item.importance === "medium"
        ? {
            border: "border-l-warning",
            badge: "border-warning/25 bg-warning-soft text-warning",
            label: "中优先",
          }
        : {
            border: "border-l-info",
            badge: "border-info/25 bg-info-soft text-info",
            label: "观察",
          };

  return (
    <article
      id={item.pushEventId ? `news-push-${item.pushEventId}` : undefined}
      data-daily-brief-card
      className={[
        "min-w-0 overflow-hidden rounded-xl border border-l-2 border-transparent bg-workspace-surface transition-colors hover:border-accent/35",
        tone.border,
      ].join(" ")}
    >
      <div className="grid min-w-0 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
        <ItemImage item={item} />
        <div className="min-w-0 p-3">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-muted">
              #{item.rank}
            </span>
            <span
              className={[
                "rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                tone.badge,
              ].join(" ")}
            >
              {tone.label}
            </span>
            {directionTone ? (
              <span
                className={[
                  "rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                  directionTone.className,
                ].join(" ")}
              >
                {directionTone.label}
              </span>
            ) : null}
            <span className="min-w-0 truncate text-[11px] font-semibold text-muted">
              {item.topic}
            </span>
            {item.sourceNames.length > 1 ? (
              <span data-daily-brief-source-count className="ml-auto shrink-0 rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[10px] font-semibold text-muted">
                {item.sourceNames.length} 个来源
              </span>
            ) : null}
          </div>

          <h3 className="mt-2 text-[15px] font-semibold leading-snug text-foreground">
            {item.title}
          </h3>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
            {(item.sourceNames.length > 0
              ? item.sourceNames
              : ["Reuters", "AP News"]
            ).map((source) => (
              <span
                key={source}
                className="rounded-md border border-line bg-workspace-surface-raised px-1.5 py-0.5 font-semibold"
              >
                {source}
              </span>
            ))}
            {item.sourceUrls.map((sourceUrl, index) => (
              <a
                key={sourceUrl}
                href={sourceUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`打开原文 ${index + 1}`}
                className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-1.5 py-0.5 font-semibold text-accent transition-colors hover:border-accent/60"
              >
                原文 {index + 1}
                <ExternalLink aria-hidden className="h-3 w-3" />
              </a>
            ))}
            {cardTickers.map((ticker) => (
              <Link
                key={ticker}
                href={`/news?symbol=${encodeURIComponent(ticker)}`}
                title={`前往新闻交易查看 ${ticker} K 线与下单`}
                className="inline-flex items-center gap-0.5 rounded-md border border-workspace-line-strong bg-workspace-surface-raised px-1.5 py-0.5 font-semibold text-foreground transition-colors hover:border-accent/60 hover:text-accent"
              >
                {ticker}
                <ArrowUpRight aria-hidden className="h-3 w-3" />
              </Link>
            ))}
            {cardTickers.length > 0 ? (
              <Link
                href="/alerts"
                title="查看市场异动"
                className="inline-flex items-center gap-1 rounded-md border border-line bg-workspace-surface px-1.5 py-0.5 font-semibold text-muted transition-colors hover:border-workspace-line-strong hover:text-foreground"
              >
                <Activity aria-hidden className="h-3 w-3" />
                异动
              </Link>
            ) : null}
          </div>
        </div>
      </div>

      <div className="divide-y divide-line border-t border-line bg-workspace-surface-raised/45">
        <BriefFact label="发生了什么" value={item.whatHappened || "证据不足。"} />
        <BriefFact label="投资影响" value={item.investmentImpact || "等待更多确认。"} />
        <BriefFact label="后续关注" value={item.watchNext || "继续观察后续数据。"} />
      </div>
    </article>
  );
}

export function DailyBriefPanel({
  initialSnapshot,
  initialHistory,
  initialPushEventId,
}: {
  initialSnapshot: DailyBriefSnapshot;
  initialHistory: DailyBriefHistoryEntry[];
  initialPushEventId?: string;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [history, setHistory] = useState(initialHistory);
  const [selectedDate, setSelectedDate] = useState(
    initialSnapshot.period.dateKey,
  );
  const [snapshotCache, setSnapshotCache] = useState<
    Record<string, DailyBriefSnapshot>
  >(() => ({ [initialSnapshot.period.dateKey]: initialSnapshot }));
  const [historyPendingDate, setHistoryPendingDate] = useState<string | null>(
    null,
  );
  const [activeGroup, setActiveGroup] = useState<DailyBriefGroupId>(() => {
    const target = initialPushEventId ? initialSnapshot.brief?.items.find(item => item.pushEventId === initialPushEventId) : undefined;
    return target ? getDailyBriefGroup(target) : 'ai';
  });
  const scrolledPush = useRef<string | null>(null);
  const [marketContextExpanded, setMarketContextExpanded] = useState(false);
  const [highPriorityOnly, setHighPriorityOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);
  const pulseLines = splitMarketPulse(snapshot.brief?.marketPulse ?? "");
  const groupedItems = useMemo(
    () => groupDailyBriefItems(snapshot.brief?.items ?? []),
    [snapshot.brief?.items],
  );
  const visibleItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return groupedItems[activeGroup].filter((item) => {
      if (highPriorityOnly && item.importance !== "high") return false;
      if (!query) return true;
      const haystack = [
        item.title,
        item.topic,
        item.whatHappened,
        item.investmentImpact,
        item.watchNext,
        ...item.sourceNames,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [activeGroup, groupedItems, highPriorityOnly, searchQuery]);
  useEffect(() => {
    if (!initialPushEventId || scrolledPush.current === initialPushEventId ||
      !groupedItems[activeGroup].some(item => item.pushEventId === initialPushEventId)) return;
    const target = document.getElementById(`news-push-${initialPushEventId}`);
    if (target) { target.scrollIntoView({ block: 'center' }); scrolledPush.current = initialPushEventId; }
  }, [activeGroup, groupedItems, initialPushEventId]);

  const regenerate = async () => {
    setPending(true);
    setUiError(null);
    try {
      const response = await fetch("/api/daily-brief", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      const next = (await response
        .json()
        .catch(() => null)) as DailyBriefSnapshot | null;
      if (!response.ok) {
        throw new Error(next?.error || `HTTP ${response.status}`);
      }
      if (!next) throw new Error("接口没有返回可读取的简报数据");
      setSnapshot(next);
      setSelectedDate(next.period.dateKey);
      setSnapshotCache((current) => ({
        ...current,
        [next.period.dateKey]: next,
      }));
      const nextHistoryEntry = historyEntryFromSnapshot(next);
      if (nextHistoryEntry) {
        setHistory((current) =>
          [
            nextHistoryEntry,
            ...current.filter(
              (entry) => entry.dateKey !== nextHistoryEntry.dateKey,
            ),
          ]
            .sort((left, right) => right.dateKey.localeCompare(left.dateKey))
            .slice(0, 15),
        );
      }
      if (!next.success && next.error) {
        setUiError(`生成请求失败：${next.error}`);
      }
    } catch (error) {
      setUiError(
        `生成请求失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setPending(false);
    }
  };

  const selectHistoryDate = async (dateKey: string) => {
    if (dateKey === selectedDate || historyPendingDate) return;
    setUiError(null);
    const cachedSnapshot = snapshotCache[dateKey];
    if (cachedSnapshot) {
      setSnapshot(cachedSnapshot);
      setSelectedDate(dateKey);
      setActiveGroup("ai");
      return;
    }

    setHistoryPendingDate(dateKey);
    try {
      const response = await fetch(
        `/api/daily-brief?date=${encodeURIComponent(dateKey)}`,
        { cache: "no-store" },
      );
      const next = (await response.json().catch(() => null)) as
        | DailyBriefSnapshot
        | { error?: string }
        | null;
      if (!response.ok || !next || !("period" in next)) {
        const message = next && "error" in next ? next.error : null;
        throw new Error(message || `HTTP ${response.status}`);
      }
      setSnapshot(next);
      setSelectedDate(dateKey);
      setActiveGroup("ai");
      setSnapshotCache((current) => ({ ...current, [dateKey]: next }));
    } catch (error) {
      setUiError(
        `历史简报读取失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setHistoryPendingDate(null);
    }
  };

  return (
    <section data-daily-brief className="mx-auto w-full max-w-[1400px]">
      <div data-daily-brief-hero className="mb-3 flex flex-col gap-3 rounded-xl bg-[linear-gradient(135deg,var(--brand-soft),var(--workspace-surface)_62%)] p-4 sm:p-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-workspace-surface-raised px-2.5 py-1 text-xs font-semibold text-muted">
              DAILY BRIEF
            </span>
            <span className="rounded-full bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent">
              {statusLabel(snapshot, pending)}
            </span>
          </div>
          <h2 className="mt-2.5 text-xl font-extrabold leading-tight tracking-tight text-foreground sm:text-[1.75rem]">
            {snapshot.brief?.title || "每日投资简报"}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-muted sm:text-sm">
            {snapshot.period.label} · 更新 {formatTime(snapshot.generatedAt)} ·{" "}
            {snapshot.model} · 来源 {sourceSummary(snapshot)}
          </p>
        </div>
        <button
          type="button"
          onClick={regenerate}
          disabled={pending}
          className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full bg-brand px-4 text-sm font-bold text-brand-contrast transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
        >
          <RefreshCw
            aria-hidden
            className={["h-4 w-4", pending ? "animate-spin" : ""].join(" ")}
          />
          手动生成
        </button>
      </div>

      {history.length > 0 ? (
        <div className="mb-3 flex min-w-0 flex-col gap-2 rounded-xl bg-workspace-surface px-4 py-3 sm:flex-row sm:items-center">
          <div className="flex shrink-0 items-center gap-2 text-xs font-semibold text-muted">
            <CalendarDays aria-hidden className="h-4 w-4" />
            <span>历史简报</span>
            <span className="rounded-md bg-workspace-surface-raised px-1.5 py-0.5 text-[10px]">
              近15天
            </span>
          </div>
          <div className="min-w-0 flex-1 overflow-x-auto">
            <div className="flex w-max gap-1.5">
              {history.map((entry) => {
                const selected = selectedDate === entry.dateKey;
                const loading = historyPendingDate === entry.dateKey;
                return (
                  <button
                    key={entry.dateKey}
                    type="button"
                    aria-pressed={selected}
                    title={entry.title}
                    disabled={historyPendingDate !== null}
                    onClick={() => selectHistoryDate(entry.dateKey)}
                    className={[
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors disabled:cursor-wait disabled:opacity-60",
                      selected
                        ? "border-accent/40 bg-accent-soft text-foreground"
                        : "border-line bg-workspace-surface text-muted hover:border-workspace-line-strong hover:text-foreground",
                    ].join(" ")}
                  >
                    {loading ? (
                      <LoaderCircle aria-hidden className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    <span>{formatHistoryDate(entry.dateKey)}</span>
                    <span className="text-[10px] font-medium text-muted">
                      {entry.itemCount}条
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {snapshot.error ? (
        <div className="mb-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm font-semibold text-danger">
          {snapshot.error}
        </div>
      ) : null}

      {uiError ? (
        <div className="mb-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm font-semibold text-danger">
          {uiError}
        </div>
      ) : null}

      {!snapshot.brief ? (
        <div className="rounded-xl border border-dashed border-line bg-workspace-surface p-8 text-center">
          <div className="text-lg font-semibold text-foreground">
            暂无每日投资简报缓存
          </div>
          <p className="mt-2 text-sm text-muted">
            后台会在每天 00:00 / 08:00 / 16:00 自动生成；也可以现在手动生成。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <div
            data-mobile-market-context
            className="overflow-hidden rounded-xl bg-workspace-surface"
          >
            <div className={snapshot.brief.priorityLine ? "grid min-w-0 lg:grid-cols-[minmax(0,1fr)_20rem]" : ""}>
              <div className="min-w-0 p-3 sm:p-4">
                <h3 className="mb-2 flex items-center gap-2 text-sm font-bold text-foreground">
                  <Activity aria-hidden className="size-4 text-accent" />
                  市场速览
                  <span className="text-[10px] font-semibold tracking-widest text-muted">MARKET PULSE</span>
                </h3>
                <ol className="flex flex-col gap-2">
                  {pulseLines.map((line, index) => (
                    <li
                      key={index}
                      className={[
                        "gap-3 border-t border-line pt-2 text-sm leading-6 first:border-0 first:pt-0 sm:text-[15px] sm:leading-7",
                        marketContextExpanded || index === 0 ? "flex" : "hidden lg:flex",
                      ].join(" ")}
                    >
                      {pulseLines.length > 1 && (
                        <span aria-hidden className="shrink-0 font-mono text-xs leading-[inherit] font-semibold text-accent">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                      )}
                      <p className={marketContextExpanded ? "wrap-anywhere" : "wrap-anywhere line-clamp-3 lg:line-clamp-none"}>
                        {line}
                      </p>
                    </li>
                  ))}
                </ol>
              </div>
              {snapshot.brief.priorityLine ? (
                <div
                  className={[
                    "m-3 mt-0 rounded-lg bg-accent-soft px-3 py-3 sm:m-4 sm:mt-0 lg:ml-0 lg:mt-4",
                    marketContextExpanded ? "" : "hidden lg:block",
                  ].join(" ")}
                >
                  <div className="mb-1.5 text-[11px] font-bold text-accent">
                    今日主线
                  </div>
                  <p className="text-sm font-semibold leading-relaxed text-foreground">
                    {snapshot.brief.priorityLine}
                  </p>
                </div>
              ) : null}
            </div>
            {snapshot.brief.watchVariables.length > 0 ? (
              <div
                className={[
                  "flex flex-wrap gap-1.5 border-t border-line px-3 py-2.5 sm:px-4",
                  marketContextExpanded ? "" : "hidden lg:flex",
                ].join(" ")}
              >
                {snapshot.brief.watchVariables.map((variable) => (
                  <span
                    key={variable}
                    className="rounded-full bg-workspace-surface-raised px-2.5 py-1 text-[11px] font-semibold text-muted"
                  >
                    {variable}
                  </span>
                ))}
              </div>
            ) : null}
            <button
              type="button"
              aria-expanded={marketContextExpanded}
              onClick={() => setMarketContextExpanded((current) => !current)}
              className="flex h-9 w-full items-center justify-center gap-1.5 border-t border-line text-xs font-semibold text-muted transition-colors hover:bg-workspace-surface-raised hover:text-foreground lg:hidden"
            >
              {marketContextExpanded ? (
                <ChevronUp aria-hidden className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              )}
              {marketContextExpanded ? "收起背景" : "展开背景"}
            </button>
          </div>

          <div className="rounded-xl bg-workspace-surface p-1">
            <div
              role="tablist"
              aria-label="投资情报分类"
              className="grid grid-cols-3 gap-1"
            >
              {BRIEF_GROUPS.map((group) => {
                const selected = activeGroup === group.id;
                const Icon = group.icon;
                return (
                  <button
                    key={group.id}
                    id={`daily-brief-tab-${group.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`daily-brief-panel-${group.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveGroup(group.id)}
                    className={[
                      "flex h-10 min-w-0 items-center justify-center gap-1 rounded-md border px-1 text-[11px] font-semibold transition-colors sm:gap-1.5 sm:px-2 sm:text-sm",
                      selected
                        ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                        : "border-transparent text-muted hover:bg-workspace-surface hover:text-foreground",
                    ].join(" ")}
                  >
                    <Icon aria-hidden className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
                    <span className="whitespace-nowrap">{group.label}</span>
                    <span
                      className={[
                        "inline-flex min-w-4 items-center justify-center rounded-md px-0.5 py-0.5 text-[10px] sm:min-w-5 sm:px-1",
                        selected
                          ? "bg-workspace-surface text-foreground"
                          : "bg-workspace-surface-raised text-muted",
                      ].join(" ")}
                    >
                      {groupedItems[group.id].length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-workspace-line-strong bg-workspace-surface px-3 py-2 shadow-sm">
            <button
              type="button"
              aria-pressed={highPriorityOnly}
              onClick={() => setHighPriorityOnly((current) => !current)}
              className={[
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-semibold transition-colors",
                highPriorityOnly
                  ? "border-danger/40 bg-danger-soft text-danger"
                  : "border-line bg-workspace-surface-raised text-muted hover:text-foreground",
              ].join(" ")}
            >
              <Flame aria-hidden className="h-3.5 w-3.5" />
              只看高优先
            </button>
            <div className="relative min-w-[12rem] flex-1">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="筛选标题、币种或关键词..."
                aria-label="筛选情报关键词"
                className="h-8 w-full rounded-md border border-line bg-workspace-surface-raised pl-8 pr-7 text-xs text-foreground placeholder:text-muted focus:border-accent/50 focus:outline-none"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="清空筛选"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-foreground"
                >
                  <X aria-hidden className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
            {(highPriorityOnly || searchQuery.trim()) ? (
              <span className="text-xs font-medium text-muted">
                匹配 {visibleItems.length} / {groupedItems[activeGroup].length} 条
              </span>
            ) : null}
          </div>

          <div
            id={`daily-brief-panel-${activeGroup}`}
            role="tabpanel"
            aria-labelledby={`daily-brief-tab-${activeGroup}`}
          >
            {visibleItems.length > 0 ? (
              <div className="grid min-w-0 gap-3 lg:grid-cols-2">
                {visibleItems.map((item) => (
                  <BriefItemCard
                    key={`${item.rank}:${item.title}`}
                    item={item}
                  />
                ))}
              </div>
            ) : (
              <div className="flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed border-workspace-line-strong bg-workspace-surface px-4 text-center">
                <Globe2 aria-hidden className="h-5 w-5 text-muted" />
                <div className="mt-2 text-sm font-semibold text-foreground">
                  {highPriorityOnly || searchQuery.trim()
                    ? "当前筛选条件下暂无匹配情报"
                    : "当前分类暂无重点情报"}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
