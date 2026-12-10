"use client";
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Activity, ArrowUpRight, Bitcoin, CalendarDays, ChevronDown, ChevronUp, Cpu, ExternalLink, Flame, Globe2, LoaderCircle, RefreshCw, Search, X, } from "lucide-react";
import Link from "next/link.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { groupDailyBriefItems, getDailyBriefGroup, } from "file:///home/orca/Claude-Workspace/signal-hub-release-1210/src/lib/daily-brief-display.ts";
const BRIEF_GROUPS = [
    { id: "ai", label: "AI 科技", icon: Cpu },
    { id: "crypto", label: "币圈", icon: Bitcoin },
    { id: "markets", label: "宏观市场", icon: Globe2 },
];
function formatTime(value) {
    if (!value)
        return "暂无";
    return new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).format(new Date(value));
}
function formatHistoryDate(dateKey) {
    const [, month, day] = dateKey.split("-").map(Number);
    return `${month}月${day}日`;
}
function historyEntryFromSnapshot(snapshot) {
    if (!snapshot.success || !snapshot.brief)
        return null;
    return {
        dateKey: snapshot.period.dateKey,
        label: snapshot.period.label,
        generatedAt: snapshot.generatedAt,
        title: snapshot.brief.title,
        itemCount: snapshot.brief.items.length,
    };
}
function statusLabel(snapshot, pending) {
    if (pending)
        return "生成中";
    if (snapshot.status === "generated")
        return "已生成";
    if (snapshot.status === "cached")
        return "最近一次简报";
    if (snapshot.status === "needs_key")
        return "等待密钥";
    if (snapshot.status === "error")
        return "生成失败";
    return "暂无缓存";
}
function sourceSummary(snapshot) {
    const entries = Object.entries(snapshot.sourceCounts);
    if (entries.length === 0)
        return "独立新闻源暂未返回内容";
    return entries.map(([name, count]) => `${name} ${count}`).join(" · ");
}
function ItemImage({ item }) {
    if (!item.imageUrl) {
        return (_jsx("div", { className: "flex aspect-[16/7] min-h-28 items-center justify-center border-b border-line bg-workspace-canvas text-muted sm:aspect-auto sm:min-h-full sm:border-b-0 sm:border-r", children: _jsxs("div", { className: "flex flex-col items-center gap-2", children: [_jsx(Globe2, { "aria-hidden": true, className: "h-5 w-5" }), _jsx("span", { className: "text-xs font-semibold", children: item.sourceNames[0] || "News" })] }) }));
    }
    const safeImageUrl = item.imageUrl.replace(/["\\]/g, "\\$&");
    return (_jsx("div", { role: "img", "aria-label": `${item.title} 配图`, className: "aspect-[16/7] min-h-28 border-b border-line bg-workspace-canvas bg-cover bg-center bg-no-repeat sm:aspect-auto sm:min-h-full sm:border-b-0 sm:border-r", style: { backgroundImage: `url("${safeImageUrl}")` } }));
}
function BriefFact({ label, value }) {
    return (_jsxs("div", { className: "grid min-w-0 gap-1 px-3 py-2.5 sm:grid-cols-[4.75rem_minmax(0,1fr)] sm:gap-3", children: [_jsx("div", { className: "text-[11px] font-semibold text-muted", children: label }), _jsx("p", { className: "min-w-0 text-[13px] leading-relaxed text-foreground", children: value })] }));
}
const FALLBACK_TICKER_PATTERNS = [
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
function resolveCardTickers(item) {
    if (item.tickers && item.tickers.length > 0)
        return item.tickers.slice(0, 4);
    const text = `${item.title} ${item.whatHappened} ${item.investmentImpact}`;
    const found = [];
    for (const [ticker, pattern] of FALLBACK_TICKER_PATTERNS) {
        if (pattern.test(text)) {
            found.push(ticker);
            if (found.length >= 4)
                break;
        }
    }
    return found;
}
function BriefItemCard({ item }) {
    const cardTickers = resolveCardTickers(item);
    const directionTone = item.impactDirection === "bullish"
        ? { label: "利多", className: "border-success/30 bg-success-soft text-success" }
        : item.impactDirection === "bearish"
            ? { label: "利空", className: "border-danger/30 bg-danger-soft text-danger" }
            : item.impactDirection === "neutral"
                ? { label: "中性", className: "border-line bg-workspace-surface-raised text-muted" }
                : null;
    const tone = item.importance === "high"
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
    return (_jsxs("article", { id: item.pushEventId ? `news-push-${item.pushEventId}` : undefined, "data-daily-brief-card": true, className: [
            "min-w-0 overflow-hidden rounded-xl border border-l-2 border-transparent bg-workspace-surface transition-colors hover:border-accent/35",
            tone.border,
        ].join(" "), children: [_jsxs("div", { className: "grid min-w-0 sm:grid-cols-[9.5rem_minmax(0,1fr)]", children: [_jsx(ItemImage, { item: item }), _jsxs("div", { className: "min-w-0 p-3", children: [_jsxs("div", { className: "flex min-w-0 flex-wrap items-center gap-1.5", children: [_jsxs("span", { className: "text-[11px] font-semibold text-muted", children: ["#", item.rank] }), _jsx("span", { className: [
                                            "rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                                            tone.badge,
                                        ].join(" "), children: tone.label }), directionTone ? (_jsx("span", { className: [
                                            "rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                                            directionTone.className,
                                        ].join(" "), children: directionTone.label })) : null, _jsx("span", { className: "min-w-0 truncate text-[11px] font-semibold text-muted", children: item.topic }), item.sourceNames.length > 1 ? (_jsxs("span", { "data-daily-brief-source-count": true, className: "ml-auto shrink-0 rounded-full bg-workspace-surface-raised px-2 py-0.5 text-[10px] font-semibold text-muted", children: [item.sourceNames.length, " \u4E2A\u6765\u6E90"] })) : null] }), _jsx("h3", { className: "mt-2 text-[15px] font-semibold leading-snug text-foreground", children: item.title }), _jsxs("div", { className: "mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted", children: [(item.sourceNames.length > 0
                                        ? item.sourceNames
                                        : ["Reuters", "AP News"]).map((source) => (_jsx("span", { className: "rounded-md border border-line bg-workspace-surface-raised px-1.5 py-0.5 font-semibold", children: source }, source))), item.sourceUrls.map((sourceUrl, index) => (_jsxs("a", { href: sourceUrl, target: "_blank", rel: "noreferrer", "aria-label": `打开原文 ${index + 1}`, className: "inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-1.5 py-0.5 font-semibold text-accent transition-colors hover:border-accent/60", children: ["\u539F\u6587 ", index + 1, _jsx(ExternalLink, { "aria-hidden": true, className: "h-3 w-3" })] }, sourceUrl))), cardTickers.map((ticker) => (_jsxs(Link, { href: `/news?symbol=${encodeURIComponent(ticker)}`, title: `前往新闻交易查看 ${ticker} K 线与下单`, className: "inline-flex items-center gap-0.5 rounded-md border border-workspace-line-strong bg-workspace-surface-raised px-1.5 py-0.5 font-semibold text-foreground transition-colors hover:border-accent/60 hover:text-accent", children: [ticker, _jsx(ArrowUpRight, { "aria-hidden": true, className: "h-3 w-3" })] }, ticker))), cardTickers.length > 0 ? (_jsxs(Link, { href: "/alerts", title: "\u67E5\u770B\u5E02\u573A\u5F02\u52A8", className: "inline-flex items-center gap-1 rounded-md border border-line bg-workspace-surface px-1.5 py-0.5 font-semibold text-muted transition-colors hover:border-workspace-line-strong hover:text-foreground", children: [_jsx(Activity, { "aria-hidden": true, className: "h-3 w-3" }), "\u5F02\u52A8"] })) : null] })] })] }), _jsxs("div", { className: "divide-y divide-line border-t border-line bg-workspace-surface-raised/45", children: [_jsx(BriefFact, { label: "\u53D1\u751F\u4E86\u4EC0\u4E48", value: item.whatHappened || "证据不足。" }), _jsx(BriefFact, { label: "\u6295\u8D44\u5F71\u54CD", value: item.investmentImpact || "等待更多确认。" }), _jsx(BriefFact, { label: "\u540E\u7EED\u5173\u6CE8", value: item.watchNext || "继续观察后续数据。" })] })] }));
}
export function DailyBriefPanel({ initialSnapshot, initialHistory, initialPushEventId, }) {
    const [snapshot, setSnapshot] = useState(initialSnapshot);
    const [history, setHistory] = useState(initialHistory);
    const [selectedDate, setSelectedDate] = useState(initialSnapshot.period.dateKey);
    const [snapshotCache, setSnapshotCache] = useState(() => ({ [initialSnapshot.period.dateKey]: initialSnapshot }));
    const [historyPendingDate, setHistoryPendingDate] = useState(null);
    const [activeGroup, setActiveGroup] = useState(() => {
        const target = initialPushEventId ? initialSnapshot.brief?.items.find(item => item.pushEventId === initialPushEventId) : undefined;
        return target ? getDailyBriefGroup(target) : 'ai';
    });
    const scrolledPush = useRef(null);
    const [marketContextExpanded, setMarketContextExpanded] = useState(false);
    const [highPriorityOnly, setHighPriorityOnly] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [pending, setPending] = useState(false);
    const [uiError, setUiError] = useState(null);
    const groupedItems = useMemo(() => groupDailyBriefItems(snapshot.brief?.items ?? []), [snapshot.brief?.items]);
    const visibleItems = useMemo(() => {
        const query = searchQuery.trim().toLowerCase();
        return groupedItems[activeGroup].filter((item) => {
            if (highPriorityOnly && item.importance !== "high")
                return false;
            if (!query)
                return true;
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
            !groupedItems[activeGroup].some(item => item.pushEventId === initialPushEventId))
            return;
        const target = document.getElementById(`news-push-${initialPushEventId}`);
        if (target) {
            target.scrollIntoView({ block: 'center' });
            scrolledPush.current = initialPushEventId;
        }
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
                .catch(() => null));
            if (!response.ok) {
                throw new Error(next?.error || `HTTP ${response.status}`);
            }
            if (!next)
                throw new Error("接口没有返回可读取的简报数据");
            setSnapshot(next);
            setSelectedDate(next.period.dateKey);
            setSnapshotCache((current) => ({
                ...current,
                [next.period.dateKey]: next,
            }));
            const nextHistoryEntry = historyEntryFromSnapshot(next);
            if (nextHistoryEntry) {
                setHistory((current) => [
                    nextHistoryEntry,
                    ...current.filter((entry) => entry.dateKey !== nextHistoryEntry.dateKey),
                ]
                    .sort((left, right) => right.dateKey.localeCompare(left.dateKey))
                    .slice(0, 15));
            }
            if (!next.success && next.error) {
                setUiError(`生成请求失败：${next.error}`);
            }
        }
        catch (error) {
            setUiError(`生成请求失败：${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            setPending(false);
        }
    };
    const selectHistoryDate = async (dateKey) => {
        if (dateKey === selectedDate || historyPendingDate)
            return;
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
            const response = await fetch(`/api/daily-brief?date=${encodeURIComponent(dateKey)}`, { cache: "no-store" });
            const next = (await response.json().catch(() => null));
            if (!response.ok || !next || !("period" in next)) {
                const message = next && "error" in next ? next.error : null;
                throw new Error(message || `HTTP ${response.status}`);
            }
            setSnapshot(next);
            setSelectedDate(dateKey);
            setActiveGroup("ai");
            setSnapshotCache((current) => ({ ...current, [dateKey]: next }));
        }
        catch (error) {
            setUiError(`历史简报读取失败：${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            setHistoryPendingDate(null);
        }
    };
    return (_jsxs("section", { "data-daily-brief": true, className: "mx-auto w-full max-w-[1400px]", children: [_jsxs("div", { "data-daily-brief-hero": true, className: "mb-3 flex flex-col gap-3 rounded-xl bg-[linear-gradient(135deg,var(--brand-soft),var(--workspace-surface)_62%)] p-4 sm:p-5 lg:flex-row lg:items-center lg:justify-between", children: [_jsxs("div", { className: "min-w-0", children: [_jsxs("div", { className: "flex flex-wrap items-center gap-2", children: [_jsx("span", { className: "rounded-full bg-workspace-surface-raised px-2.5 py-1 text-xs font-semibold text-muted", children: "DAILY BRIEF" }), _jsx("span", { className: "rounded-full bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent", children: statusLabel(snapshot, pending) })] }), _jsx("h2", { className: "mt-2.5 text-xl font-extrabold leading-tight tracking-tight text-foreground sm:text-[1.75rem]", children: snapshot.brief?.title || "每日投资简报" }), _jsxs("p", { className: "mt-1 text-xs leading-relaxed text-muted sm:text-sm", children: [snapshot.period.label, " \u00B7 \u66F4\u65B0 ", formatTime(snapshot.generatedAt), " \u00B7", " ", snapshot.model, " \u00B7 \u6765\u6E90 ", sourceSummary(snapshot)] })] }), _jsxs("button", { type: "button", onClick: regenerate, disabled: pending, className: "inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full bg-brand px-4 text-sm font-bold text-brand-contrast transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60", children: [_jsx(RefreshCw, { "aria-hidden": true, className: ["h-4 w-4", pending ? "animate-spin" : ""].join(" ") }), "\u624B\u52A8\u751F\u6210"] })] }), history.length > 0 ? (_jsxs("div", { className: "mb-3 flex min-w-0 flex-col gap-2 rounded-xl bg-workspace-surface px-4 py-3 sm:flex-row sm:items-center", children: [_jsxs("div", { className: "flex shrink-0 items-center gap-2 text-xs font-semibold text-muted", children: [_jsx(CalendarDays, { "aria-hidden": true, className: "h-4 w-4" }), _jsx("span", { children: "\u5386\u53F2\u7B80\u62A5" }), _jsx("span", { className: "rounded-md bg-workspace-surface-raised px-1.5 py-0.5 text-[10px]", children: "\u8FD115\u5929" })] }), _jsx("div", { className: "min-w-0 flex-1 overflow-x-auto", children: _jsx("div", { className: "flex w-max gap-1.5", children: history.map((entry) => {
                                const selected = selectedDate === entry.dateKey;
                                const loading = historyPendingDate === entry.dateKey;
                                return (_jsxs("button", { type: "button", "aria-pressed": selected, title: entry.title, disabled: historyPendingDate !== null, onClick: () => selectHistoryDate(entry.dateKey), className: [
                                        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors disabled:cursor-wait disabled:opacity-60",
                                        selected
                                            ? "border-accent/40 bg-accent-soft text-foreground"
                                            : "border-line bg-workspace-surface text-muted hover:border-workspace-line-strong hover:text-foreground",
                                    ].join(" "), children: [loading ? (_jsx(LoaderCircle, { "aria-hidden": true, className: "h-3.5 w-3.5 animate-spin" })) : null, _jsx("span", { children: formatHistoryDate(entry.dateKey) }), _jsxs("span", { className: "text-[10px] font-medium text-muted", children: [entry.itemCount, "\u6761"] })] }, entry.dateKey));
                            }) }) })] })) : null, snapshot.error ? (_jsx("div", { className: "mb-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm font-semibold text-danger", children: snapshot.error })) : null, uiError ? (_jsx("div", { className: "mb-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm font-semibold text-danger", children: uiError })) : null, !snapshot.brief ? (_jsxs("div", { className: "rounded-xl border border-dashed border-line bg-workspace-surface p-8 text-center", children: [_jsx("div", { className: "text-lg font-semibold text-foreground", children: "\u6682\u65E0\u6BCF\u65E5\u6295\u8D44\u7B80\u62A5\u7F13\u5B58" }), _jsx("p", { className: "mt-2 text-sm text-muted", children: "\u540E\u53F0\u4F1A\u5728\u6BCF\u5929 00:00 / 08:00 / 16:00 \u81EA\u52A8\u751F\u6210\uFF1B\u4E5F\u53EF\u4EE5\u73B0\u5728\u624B\u52A8\u751F\u6210\u3002" })] })) : (_jsxs("div", { className: "space-y-3", children: [_jsxs("div", { "data-mobile-market-context": true, className: "overflow-hidden rounded-xl bg-workspace-surface", children: [_jsxs("div", { className: "grid min-w-0 lg:grid-cols-[minmax(0,1fr)_20rem]", children: [_jsxs("div", { className: "min-w-0 p-3 sm:p-4", children: [_jsx("div", { className: "mb-1.5 text-[11px] font-semibold text-muted", children: "MARKET PULSE" }), _jsx("p", { className: [
                                                    "text-sm leading-relaxed text-foreground sm:text-[15px]",
                                                    marketContextExpanded
                                                        ? ""
                                                        : "line-clamp-3 lg:line-clamp-none",
                                                ].join(" "), children: snapshot.brief.marketPulse })] }), snapshot.brief.priorityLine ? (_jsxs("div", { className: [
                                            "m-3 mt-0 rounded-lg bg-accent-soft px-3 py-3 sm:m-4 sm:mt-0 lg:ml-0 lg:mt-4",
                                            marketContextExpanded ? "" : "hidden lg:block",
                                        ].join(" "), children: [_jsx("div", { className: "mb-1.5 text-[11px] font-bold text-accent", children: "\u4ECA\u65E5\u4E3B\u7EBF" }), _jsx("p", { className: "text-sm font-semibold leading-relaxed text-foreground", children: snapshot.brief.priorityLine })] })) : null] }), snapshot.brief.watchVariables.length > 0 ? (_jsx("div", { className: [
                                    "flex flex-wrap gap-1.5 border-t border-line px-3 py-2.5 sm:px-4",
                                    marketContextExpanded ? "" : "hidden lg:flex",
                                ].join(" "), children: snapshot.brief.watchVariables.map((variable) => (_jsx("span", { className: "rounded-full bg-workspace-surface-raised px-2.5 py-1 text-[11px] font-semibold text-muted", children: variable }, variable))) })) : null, _jsxs("button", { type: "button", "aria-expanded": marketContextExpanded, onClick: () => setMarketContextExpanded((current) => !current), className: "flex h-9 w-full items-center justify-center gap-1.5 border-t border-line text-xs font-semibold text-muted transition-colors hover:bg-workspace-surface-raised hover:text-foreground lg:hidden", children: [marketContextExpanded ? (_jsx(ChevronUp, { "aria-hidden": true, className: "h-3.5 w-3.5" })) : (_jsx(ChevronDown, { "aria-hidden": true, className: "h-3.5 w-3.5" })), marketContextExpanded ? "收起背景" : "展开背景"] })] }), _jsx("div", { className: "rounded-xl bg-workspace-surface p-1", children: _jsx("div", { role: "tablist", "aria-label": "\u6295\u8D44\u60C5\u62A5\u5206\u7C7B", className: "grid grid-cols-3 gap-1", children: BRIEF_GROUPS.map((group) => {
                                const selected = activeGroup === group.id;
                                const Icon = group.icon;
                                return (_jsxs("button", { id: `daily-brief-tab-${group.id}`, type: "button", role: "tab", "aria-selected": selected, "aria-controls": `daily-brief-panel-${group.id}`, tabIndex: selected ? 0 : -1, onClick: () => setActiveGroup(group.id), className: [
                                        "flex h-10 min-w-0 items-center justify-center gap-1 rounded-md border px-1 text-[11px] font-semibold transition-colors sm:gap-1.5 sm:px-2 sm:text-sm",
                                        selected
                                            ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                                            : "border-transparent text-muted hover:bg-workspace-surface hover:text-foreground",
                                    ].join(" "), children: [_jsx(Icon, { "aria-hidden": true, className: "h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" }), _jsx("span", { className: "whitespace-nowrap", children: group.label }), _jsx("span", { className: [
                                                "inline-flex min-w-4 items-center justify-center rounded-md px-0.5 py-0.5 text-[10px] sm:min-w-5 sm:px-1",
                                                selected
                                                    ? "bg-workspace-surface text-foreground"
                                                    : "bg-workspace-surface-raised text-muted",
                                            ].join(" "), children: groupedItems[group.id].length })] }, group.id));
                            }) }) }), _jsxs("div", { className: "flex flex-wrap items-center gap-2 rounded-lg border border-workspace-line-strong bg-workspace-surface px-3 py-2 shadow-sm", children: [_jsxs("button", { type: "button", "aria-pressed": highPriorityOnly, onClick: () => setHighPriorityOnly((current) => !current), className: [
                                    "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-semibold transition-colors",
                                    highPriorityOnly
                                        ? "border-danger/40 bg-danger-soft text-danger"
                                        : "border-line bg-workspace-surface-raised text-muted hover:text-foreground",
                                ].join(" "), children: [_jsx(Flame, { "aria-hidden": true, className: "h-3.5 w-3.5" }), "\u53EA\u770B\u9AD8\u4F18\u5148"] }), _jsxs("div", { className: "relative min-w-[12rem] flex-1", children: [_jsx(Search, { "aria-hidden": true, className: "pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" }), _jsx("input", { type: "text", value: searchQuery, onChange: (event) => setSearchQuery(event.target.value), placeholder: "\u7B5B\u9009\u6807\u9898\u3001\u5E01\u79CD\u6216\u5173\u952E\u8BCD...", "aria-label": "\u7B5B\u9009\u60C5\u62A5\u5173\u952E\u8BCD", className: "h-8 w-full rounded-md border border-line bg-workspace-surface-raised pl-8 pr-7 text-xs text-foreground placeholder:text-muted focus:border-accent/50 focus:outline-none" }), searchQuery ? (_jsx("button", { type: "button", "aria-label": "\u6E05\u7A7A\u7B5B\u9009", onClick: () => setSearchQuery(""), className: "absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-foreground", children: _jsx(X, { "aria-hidden": true, className: "h-3.5 w-3.5" }) })) : null] }), (highPriorityOnly || searchQuery.trim()) ? (_jsxs("span", { className: "text-xs font-medium text-muted", children: ["\u5339\u914D ", visibleItems.length, " / ", groupedItems[activeGroup].length, " \u6761"] })) : null] }), _jsx("div", { id: `daily-brief-panel-${activeGroup}`, role: "tabpanel", "aria-labelledby": `daily-brief-tab-${activeGroup}`, children: visibleItems.length > 0 ? (_jsx("div", { className: "grid min-w-0 gap-3 lg:grid-cols-2", children: visibleItems.map((item) => (_jsx(BriefItemCard, { item: item }, `${item.rank}:${item.title}`))) })) : (_jsxs("div", { className: "flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed border-workspace-line-strong bg-workspace-surface px-4 text-center", children: [_jsx(Globe2, { "aria-hidden": true, className: "h-5 w-5 text-muted" }), _jsx("div", { className: "mt-2 text-sm font-semibold text-foreground", children: highPriorityOnly || searchQuery.trim()
                                        ? "当前筛选条件下暂无匹配情报"
                                        : "当前分类暂无重点情报" })] })) })] }))] }));
}
