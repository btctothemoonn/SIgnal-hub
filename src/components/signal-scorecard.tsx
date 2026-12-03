"use client";

import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { KpiStrip, KpiTile } from "@/components/kpi-tile";
import { FreshnessBadge, useNow } from "@/components/market-context";
import type { ScorecardEntryView, ScorecardGroup, ScorecardHorizon, ScorecardStatus } from "@/lib/signal-ledger";
import type { ScorecardData } from "@/lib/signal-scorecard-view";

// 复盘 · 信号实盘记分卡: each board signal's live record next to the backtest it was built on.
const REFRESH_MS = 5 * 60_000;
// Settled a few minutes after each hour; two missed hours turn the badge yellow, six red.
const SCORECARD_LATE_MS = 2 * 60 * 60_000;
const SCORECARD_STALE_MS = 6 * 60 * 60_000;
const ENTRY_PREVIEW = 20;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const dateFormatter = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<ScorecardStatus, { label: string; className: string; dot: string }> = {
  ok: { label: "正常", className: "text-success", dot: "bg-success" },
  weak: { label: "偏弱", className: "text-warning", dot: "bg-warning" },
  failing: { label: "可能失效", className: "text-danger", dot: "bg-danger" },
  insufficient: { label: "样本不足", className: "text-muted", dot: "bg-line" },
  observe: { label: "观察", className: "text-muted", dot: "bg-line" },
};

const REASON: Record<string, string> = { stop: "硬止损", trail: "跌破离场线", peak: "站上前高", bounce: "反弹离场", time: "到期" };

function kindLabel(entry: Pick<ScorecardEntryView, "kind" | "variant">) {
  switch (entry.kind) {
    case "runner_run": return "主升";
    case "runner_watch": return "启动观察";
    case "runner_exit": return entry.variant === "strong" ? "庄撤退 · 强" : "庄撤退 · 中";
    case "equity_breakdown": return entry.variant === "strong" ? "破位 · 强" : "破位";
    case "equity_gap": return entry.variant === "up" ? "跳空高开" : "跳空低开";
    case "equity_offhours": return entry.variant === "up" ? "休市大涨" : "休市大跌";
    case "equity_strong": return "强势榜";
    default: return entry.kind;
  }
}

const pct = (value: number | null | undefined, digits = 1) =>
  value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
const tone = (value: number | null | undefined) =>
  value === null || value === undefined || value === 0 ? "text-muted" : value > 0 ? "text-success" : "text-danger";
const ratio = (value: number | null | undefined) => (value === null || value === undefined ? "—" : value.toFixed(2));
const coin = (symbol: string) => symbol.replace(/USDT$/, "");
const hours = (value: number | null | undefined) =>
  value === null || value === undefined ? "—" : value >= 48 ? `${(value / 24).toFixed(1)} 天` : `${Math.round(value)} 小时`;
function price(value: number) {
  if (!Number.isFinite(value)) return "—";
  return value >= 100 ? value.toFixed(2) : value >= 1 ? value.toFixed(4) : value.toPrecision(4);
}

function StatusBadge({ status, n, min }: { status: ScorecardStatus; n: number; min: number }) {
  const meta = STATUS[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full bg-workspace-surface-raised px-2.5 py-1 text-[11px] font-semibold ${meta.className}`}>
      <span className={`size-1.5 rounded-full ${meta.dot}`} />
      {meta.label}{status === "insufficient" ? ` ${n}/${min}` : ""}
    </span>
  );
}

function Chip({ children }: { children: ReactNode }) {
  return <span className="rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-muted">{children}</span>;
}

function HorizonTable({ rows, group }: { rows: ScorecardHorizon[]; group: ScorecardGroup }) {
  const bt = group.backtest?.horizons ?? {};
  const showBacktest = Object.keys(bt).length > 0;
  return (
    <table className="w-full text-xs tabular-nums">
      <thead>
        <tr className="text-left text-muted">
          <th className="py-1 font-medium">价格变化</th>
          <th className="py-1 text-right font-medium">实盘平均</th>
          <th className="py-1 text-right font-medium">{group.direction === "long" ? "上涨比例" : "下跌比例"}</th>
          {showBacktest ? <th className="py-1 text-right font-medium">回测平均</th> : null}
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        {rows.map(row => (
          <tr key={`${row.subset}:${row.key}`}>
            <td className="py-1.5 text-foreground">
              {row.label}{row.subset === "compare" ? <span className="ml-1 text-muted">（{group.compareLabel}，回测口径）</span> : null}
            </td>
            <td className={`py-1.5 text-right font-semibold ${tone(row.meanPct)}`}>{pct(row.meanPct, 2)}<span className="ml-1 font-normal text-muted">n={row.n}</span></td>
            <td className="py-1.5 text-right text-foreground">{row.hitPct === null ? "—" : `${Math.round(row.hitPct)}%`}</td>
            {showBacktest ? <td className="py-1.5 text-right text-muted">{row.subset === "compare" || !group.compareLabel ? pct(bt[row.key], 1) : ""}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GroupCard({ group, min }: { group: ScorecardGroup; min: number }) {
  const t = group.trade, bt = group.backtest;
  const counts = group.counts;
  const compareRows = group.horizons.filter(row => row.subset === "compare");
  return (
    <article aria-label={group.label} className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-bold text-foreground">{group.label}</h3>
        <Chip>{group.market === "crypto" ? "加密" : "美股"}</Chip>
        <Chip>{group.direction === "long" ? "做多方向" : "做空方向"}</Chip>
        <span className="ml-auto"><StatusBadge status={group.status} n={t?.n ?? 0} min={min} /></span>
      </header>
      {/* Watched signals with a simulated-trade backtest (主升, 启动观察, 庄撤退 · 中) show it before their first live trade too. */}
      {t || group.mode === "trade" || bt?.trades !== undefined ? (
        <table className="mt-3 w-full text-xs tabular-nums">
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1 font-medium">模拟交易</th>
              <th className="py-1 text-right font-medium">实盘</th>
              <th className="py-1 text-right font-medium">回测</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            <tr><td className="py-1.5 text-foreground">已平仓笔数</td><td className="py-1.5 text-right font-semibold">{t?.n ?? 0}</td><td className="py-1.5 text-right text-muted">{bt?.trades ?? "—"}</td></tr>
            <tr><td className="py-1.5 text-foreground">胜率</td><td className="py-1.5 text-right font-semibold">{t ? `${t.winRatePct.toFixed(0)}%` : "—"}</td><td className="py-1.5 text-right text-muted">{bt?.winRatePct === undefined ? "—" : `${bt.winRatePct}%`}</td></tr>
            <tr><td className="py-1.5 text-foreground">平均每笔（未扣费）</td><td className={`py-1.5 text-right font-semibold ${tone(t?.meanGrossPct)}`}>{pct(t?.meanGrossPct, 2)}</td><td className="py-1.5 text-right text-muted">{pct(bt?.meanPct, 1)}</td></tr>
            <tr><td className="py-1.5 text-foreground">平均每笔（扣手续费和资金费）</td><td className={`py-1.5 text-right font-semibold ${tone(t?.meanNetPct)}`}>{pct(t?.meanNetPct, 2)}{t && t.netN < t.n ? <span className="ml-1 font-normal text-muted">n={t.netN}</span> : null}</td><td className="py-1.5 text-right text-muted">—</td></tr>
            <tr><td className="py-1.5 text-foreground">盈亏比</td><td className="py-1.5 text-right font-semibold">{t ? (t.profitFactor === null ? (t.n ? "无亏损" : "—") : ratio(t.profitFactor)) : "—"}</td><td className="py-1.5 text-right text-muted">{ratio(bt?.profitFactor)}</td></tr>
            <tr><td className="py-1.5 text-foreground">持有时间（中位数）</td><td className="py-1.5 text-right font-semibold">{hours(t?.medianHoldHours)}</td><td className="py-1.5 text-right text-muted">—</td></tr>
          </tbody>
        </table>
      ) : null}
      <div className="mt-3">
        <HorizonTable rows={group.mode === "trade" ? group.horizons.filter(row => row.subset === "all") : [...group.horizons.filter(row => row.subset === "all"), ...compareRows]} group={group} />
      </div>
      <footer className="mt-3 space-y-1 text-[11px] leading-relaxed text-muted">
        <p>共 {counts.total} 条 · 进行中 {counts.open} · 已结算 {counts.settled}{counts.late ? ` · 迟到 ${counts.late} 条（不计入统计）` : ""}</p>
        <p>{group.rule}{bt ? `。回测 ${bt.period}：${bt.note}` : ""}</p>
      </footer>
    </article>
  );
}

function EntryResult({ entry }: { entry: ScorecardEntryView }) {
  if (entry.trade) {
    return (
      <span className="tabular-nums">
        <b className={tone(entry.trade.grossPct)}>{pct(entry.trade.grossPct)}</b>
        <span className="ml-1 text-muted">{REASON[entry.trade.reason] ?? entry.trade.reason}{entry.trade.netPct !== null ? ` · 净 ${pct(entry.trade.netPct)}` : ""}</span>
      </span>
    );
  }
  if (entry.open) {
    return <span className="tabular-nums"><span className="text-muted">持有中 </span><b className={tone(entry.open.markPct)}>{pct(entry.open.markPct)}</b></span>;
  }
  const first = Object.entries(entry.horizons).find(([, value]) => value !== null);
  return first ? <span className="tabular-nums"><span className="text-muted">已结算 </span><b className={tone(first[1])}>{pct(first[1])}</b></span>
    : <span className="text-muted">{entry.status === "settled" ? (entry.incomplete ? "数据不全" : "已结算") : "等待结算"}</span>;
}

function EntryList({ entries }: { entries: ScorecardEntryView[] }) {
  const [all, setAll] = useState(false);
  if (!entries.length) return <p className="py-8 text-center text-xs text-muted">还没有记录到信号</p>;
  const shown = all ? entries : entries.slice(0, ENTRY_PREVIEW);
  return (
    <>
    <ol className="divide-y divide-line">
      {shown.map(entry => (
        <li key={entry.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-2 text-xs sm:grid-cols-[7.5rem_minmax(0,1fr)_8rem_minmax(0,1.2fr)]">
          <time dateTime={new Date(entry.signalAt).toISOString()} className="order-3 font-mono text-[11px] text-muted sm:order-none">{timeFormatter.format(entry.signalAt)}</time>
          <span className="flex min-w-0 items-center gap-2">
            <b className="truncate text-sm text-foreground">{coin(entry.symbol)}</b>
            <span className={entry.direction === "long" ? "text-success" : "text-danger"}>{kindLabel(entry)}</span>
            {entry.late ? <span className="rounded bg-warning-soft px-1 text-[10px] text-warning">迟到</span> : null}
          </span>
          <span className="order-4 text-right font-mono text-[11px] text-muted sm:order-none sm:text-left">入场 {price(entry.entryPrice)}</span>
          <span className="text-right sm:text-left"><EntryResult entry={entry} /></span>
        </li>
      ))}
    </ol>
    {entries.length > ENTRY_PREVIEW ? <button type="button" aria-expanded={all} onClick={() => setAll(value => !value)}
      className="mt-2 w-full rounded-lg border border-line bg-workspace-surface px-3 py-2 text-xs font-medium text-muted hover:text-foreground">
      {all ? "收起" : `显示全部 ${entries.length} 条`}
    </button> : null}
    </>
  );
}

export function SignalScorecard({ initialData }: { initialData: ScorecardData }) {
  const [data, setData] = useState(initialData);
  const [range, setRange] = useState<"all" | "recent">("all");
  const [market, setMarket] = useState<"all" | "crypto" | "equities">("all");
  const [refreshing, setRefreshing] = useState(false);
  const nowMs = useNow(30_000, Date.parse(initialData.generatedAt));

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const response = await fetch("/api/scorecard", { cache: "no-store" });
      if (response.ok) setData(await response.json() as ScorecardData);
    } catch {
      // Keep the last snapshot; the next interval tries again.
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const snap = data.snapshot;
  const min = snap?.minTrades ?? 20;
  const groups = (snap?.groups[range] ?? []).filter(group => market === "all" || group.market === market);
  const tradeGroups = groups.filter(group => group.mode === "trade");
  const observeGroups = groups.filter(group => group.mode !== "trade");
  const lights = (snap?.groups.all ?? []).filter(group => group.status !== "observe");
  const count = (status: ScorecardStatus) => lights.filter(group => group.status === status).length;
  const entries = (snap?.entries ?? []).filter(entry => market === "all" || entry.market === market);
  const sum = (key: "open" | "settled") => groups.reduce((total, group) => total + group.counts[key], 0);

  const pill = (active: boolean) => `rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${active ? "bg-workspace-surface-raised text-foreground" : "text-muted hover:text-foreground"}`;

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
          <span>统计起点 {dateFormatter.format(data.startedAt)}（上线后开始累计，不回填历史）</span>
          <span>· <FreshnessBadge label="结算" atMs={snap ? Date.parse(snap.computedAt) : null} nowMs={nowMs} warnMs={SCORECARD_LATE_MS}
            staleMs={SCORECARD_STALE_MS} empty="等待第一次结算" />{snap ? " · 每小时结算" : null}</span>
          <span>· 手续费按双边 {snap?.feePct ?? 0.1}% 计</span>
        </p>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} aria-label="刷新记分卡"
          className="inline-flex items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3 py-1.5 text-xs font-semibold text-foreground hover:border-accent disabled:opacity-60">
          <RefreshCw aria-hidden className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "刷新中" : "刷新"}
        </button>
      </div>

      <KpiStrip label="记分卡概览">
        <KpiTile label="已记录信号" value={snap?.total ?? 0} hint="上线以来，含迟到" />
        <KpiTile label="进行中" value={sum("open")} hint="等待离场或周期到期" />
        <KpiTile label="已结算" value={sum("settled")} hint={range === "all" ? "上线以来" : "近 30 天触发"} />
        <KpiTile label="交易信号状态" value={<><span className="text-success">{count("ok")}</span><span className="px-1 text-muted">/</span><span className="text-warning">{count("weak")}</span><span className="px-1 text-muted">/</span><span className="text-danger">{count("failing")}</span></>}
          hint={`正常 / 偏弱 / 可能失效 · ${count("insufficient")} 个样本不足`} />
        <KpiTile label="判定门槛" value={`${min} 笔`} hint="不到这个数只显示，不下结论" />
      </KpiStrip>

      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="统计区间" className="inline-flex gap-1 rounded-full border border-workspace-line-strong bg-workspace-surface p-1">
          <button type="button" aria-pressed={range === "all"} onClick={() => setRange("all")} className={pill(range === "all")}>上线以来</button>
          <button type="button" aria-pressed={range === "recent"} onClick={() => setRange("recent")} className={pill(range === "recent")}>近 30 天</button>
        </div>
        <div role="group" aria-label="市场" className="inline-flex gap-1 rounded-full border border-workspace-line-strong bg-workspace-surface p-1">
          {([["all", "全部"], ["crypto", "妖币雷达"], ["equities", "美股"]] as const).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={market === key} onClick={() => setMarket(key)} className={pill(market === key)}>{label}</button>
          ))}
        </div>
      </div>

      {!snap || snap.total === 0 ? (
        <p className="rounded-xl bg-workspace-surface px-4 py-6 text-center text-sm text-muted">
          记分卡从上线那一刻开始累计。看板出现第一条新信号后，这里会按小时更新它的后续表现。
          <span className="mt-1 block text-xs">信号来源：<Link href="/alerts" className="underline underline-offset-2">妖币雷达</Link> 和 <Link href="/alerts/equities" className="underline underline-offset-2">美股异动</Link>。</span>
        </p>
      ) : null}

      {tradeGroups.length ? (
        <section aria-label="交易信号" className="grid min-w-0 gap-3">
          <h2 className="text-sm font-bold text-foreground">交易信号 <span className="ml-1 text-xs font-normal text-muted">按回测的离场规则模拟每一笔，和回测同口径对比</span></h2>
          <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">{tradeGroups.map(group => <GroupCard key={group.key} group={group} min={min} />)}</div>
        </section>
      ) : null}

      {observeGroups.length ? (
        <section aria-label="观察信号" className="grid min-w-0 gap-3">
          <h2 className="text-sm font-bold text-foreground">观察信号 <span className="ml-1 text-xs font-normal text-muted">回测里没有可交易的优势：照样记录和结算，不亮状态灯、不发失效提醒</span></h2>
          <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">{observeGroups.map(group => <GroupCard key={group.key} group={group} min={min} />)}</div>
        </section>
      ) : null}

      <section aria-label="最近信号" className="min-w-0 rounded-xl bg-workspace-surface p-4">
        <header className="mb-1 flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-bold text-foreground">最近信号</h2>
          <span className="text-xs text-muted">最近 {snap?.entries.length ?? 0} 条 · 北京时间</span>
        </header>
        <EntryList entries={entries} />
      </section>

      <p className="text-[11px] leading-relaxed text-muted">
        「实盘」是看板信号出现后按规则模拟的结果，不是你的真实成交：入场用信号那根 K 线的收盘价，没有滑点。系统晚于 2 小时（美股 3 小时）才看到的信号标为「迟到」，只展示不计入统计。
        至少 {min} 笔后才亮状态灯：盈亏比低于 1 为「可能失效」，胜率明显低于回测（约 95% 置信）为「偏弱」。
      </p>
    </div>
  );
}
