"use client";

import Link from "next/link";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { FreshnessBadge, useNow } from "@/components/market-context";
import { friendlyFetchError } from "@/lib/friendly-fetch-error";
import type { ScorecardEntryView, ScorecardGroup, ScorecardHorizon, ScorecardStatus } from "@/lib/signal-ledger";
import type { ScorecardData } from "@/lib/signal-scorecard-view";
import { observeSummary, progressCell, scorecardObservationVerdict, tradeOpenText } from "@/lib/scorecard-format";

// 复盘 · 信号实盘记分卡: each board signal's live record next to the backtest it was built on.
const REFRESH_MS = 5 * 60_000;
// Settled a few minutes after each hour; two missed hours turn the badge yellow, six red.
const SCORECARD_LATE_MS = 2 * 60 * 60_000;
const SCORECARD_STALE_MS = 6 * 60 * 60_000;
const ENTRY_PAGE = 20;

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
    case "runner_early": return "起涨点";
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

function TradeTable({ group }: { group: ScorecardGroup }) {
  const t = group.trade, bt = group.backtest;
  return (
    <table className="w-full text-xs tabular-nums">
      <thead>
        <tr className="text-left text-muted">
          <th className="py-1 font-medium">模拟交易</th>
          <th className="py-1 text-right font-medium">实盘</th>
          <th className="py-1 text-right font-medium">回测</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        <tr><td className="py-1.5 text-foreground">已平仓笔数</td><td className="py-1.5 text-right font-semibold">{t?.n ?? 0}</td><td className="py-1.5 text-right text-muted">{bt?.trades ?? "—"}</td></tr>
        <tr><td className="py-1.5 text-foreground">胜率</td><td className="py-1.5 text-right font-semibold">{winRate(group)}</td><td className="py-1.5 text-right text-muted">{btWinRate(group)}</td></tr>
        <tr><td className="py-1.5 text-foreground">平均每笔（未扣费）</td><td className={`py-1.5 text-right font-semibold ${tone(t?.meanGrossPct)}`}>{pct(t?.meanGrossPct, 2)}</td><td className="py-1.5 text-right text-muted">{pct(bt?.meanPct, 1)}</td></tr>
        <tr><td className="py-1.5 text-foreground">平均每笔（扣手续费和资金费）</td><td className={`py-1.5 text-right font-semibold ${tone(t?.meanNetPct)}`}>{pct(t?.meanNetPct, 2)}{t && t.netN < t.n ? <span className="ml-1 font-normal text-muted">n={t.netN}</span> : null}</td><td className="py-1.5 text-right text-muted">—</td></tr>
        <tr><td className="py-1.5 text-foreground">盈亏比</td><td className="py-1.5 text-right font-semibold">{profitFactor(group)}</td><td className="py-1.5 text-right text-muted">{ratio(bt?.profitFactor)}</td></tr>
        <tr><td className="py-1.5 text-foreground">持有时间（中位数）</td><td className="py-1.5 text-right font-semibold">{hours(t?.medianHoldHours)}</td><td className="py-1.5 text-right text-muted">—</td></tr>
      </tbody>
    </table>
  );
}

const winRate = (group: ScorecardGroup) => (group.trade ? `${group.trade.winRatePct.toFixed(0)}%` : "—");
const btWinRate = (group: ScorecardGroup) => (group.backtest?.winRatePct === undefined ? "—" : `${group.backtest.winRatePct}%`);
const profitFactor = (group: ScorecardGroup) => {
  const t = group.trade;
  return t ? (t.profitFactor === null ? (t.n ? "无亏损" : "—") : ratio(t.profitFactor)) : "—";
};
// Observe groups without trades: the first "all" horizon carries the hit rate and mean move.

function GroupDetail({ group }: { group: ScorecardGroup }) {
  const bt = group.backtest, counts = group.counts;
  const compareRows = group.horizons.filter(row => row.subset === "compare");
  return (
    <div className="grid min-w-0 gap-3 pt-2">
      {/* Watched signals with a simulated-trade backtest (主升, 启动观察, 庄撤退 · 中) show it before their first live trade too. */}
      {group.trade || group.mode === "trade" || bt?.trades !== undefined ? <TradeTable group={group} /> : null}
      <HorizonTable rows={group.mode === "trade" ? group.horizons.filter(row => row.subset === "all") : [...group.horizons.filter(row => row.subset === "all"), ...compareRows]} group={group} />
      <div className="space-y-1 text-[11px] leading-relaxed text-muted">
        <p>共 {counts.total} 条 · 进行中 {counts.open} · 已结算 {counts.settled}{counts.late ? ` · 迟到 ${counts.late} 条（不计入统计）` : ""}</p>
        <p>{group.rule}{bt ? `。回测 ${bt.period}：${bt.note}` : ""}</p>
      </div>
    </div>
  );
}

function Disclosure({ label, openLabel = "收起", children, className = "" }: { label: string; openLabel?: string; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="inline-flex items-center gap-1 rounded-md text-xs font-medium text-muted hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <ChevronDown aria-hidden className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
        {open ? openLabel : label}
      </button>
      {open ? children : null}
    </div>
  );
}

function Header({ group, min }: { group: ScorecardGroup; min: number }) {
  return (
    <header className="flex flex-wrap items-center gap-2">
      <h3 className="text-sm font-bold text-foreground">{group.label}</h3>
      <Chip>{group.market === "crypto" ? "加密" : "美股"}</Chip>
      <Chip>{group.direction === "long" ? "上行复盘" : "下行复盘"}</Chip>
      <Chip>观察</Chip>
      <span className="ml-auto"><StatusBadge status={group.status} n={group.trade?.n ?? 0} min={min} /></span>
    </header>
  );
}

function Versus({ label, live, backtest }: { label: string; live: string; backtest: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-workspace-surface-raised px-3 py-2">
      <p className="text-[11px] text-muted">{label}</p>
      <p className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 tabular-nums">
        <b className="text-xl font-bold text-foreground">{live}</b>
        <span className="text-xs text-muted">实盘 · 回测 {backtest}</span>
      </p>
    </div>
  );
}

function TradeCard({ group, min }: { group: ScorecardGroup; min: number }) {
  const n = group.trade?.n ?? 0;
  const progress = Math.min(100, (n / min) * 100);
  const verdict = scorecardObservationVerdict(group.trade, min);
  return (
    <article aria-label={group.label} className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <Header group={group} min={min} />
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Versus label="胜率" live={winRate(group)} backtest={btWinRate(group)} />
        <Versus label="盈亏比" live={profitFactor(group)} backtest={ratio(group.backtest?.profitFactor)} />
      </div>
      <div className="mt-3">
        <div className="flex items-baseline justify-between text-[11px] text-muted">
          <span>样本进度（满 {min} 笔亮灯）</span><span className="tabular-nums text-foreground">{n}/{min} 笔</span>
        </div>
        <div role="progressbar" aria-label={`${group.label} 样本进度`} aria-valuemin={0} aria-valuemax={min} aria-valuenow={Math.min(n, min)}
          className="mt-1 h-1.5 overflow-hidden rounded-full bg-workspace-surface-raised">
          <div className={`h-full rounded-full ${n >= min ? STATUS[group.status].dot : "bg-accent"}`} style={{ width: `${progress}%` }} />
        </div>
      </div>
      <p className="mt-2 text-[11px] text-muted tabular-nums">
        均益（净）<b className={tone(group.trade?.meanNetPct)}>{pct(group.trade?.meanNetPct, 2)}</b> · 进行中 {tradeOpenText(group)} · {verdict}
      </p>
      <Disclosure label="展开详细数据与规则" className="mt-2"><GroupDetail group={group} /></Disclosure>
    </article>
  );
}

function RunCard({ group, min }: { group: ScorecardGroup; min: number }) {
  const sum = observeSummary(group);
  const cell = progressCell(group);
  const verdict = scorecardObservationVerdict(group.trade, min);
  return (
    <article aria-label={group.label} className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <Header group={group} min={min} />
      <dl className="mt-2 grid grid-cols-3 gap-2 text-xs tabular-nums">
        <div><dt className="text-[11px] text-muted">{cell.label}</dt><dd className="font-semibold text-foreground">{cell.done} / {cell.open}</dd></div>
        <div><dt className="text-[11px] text-muted">胜率</dt><dd className="font-semibold text-foreground">{sum.win}</dd></div>
        <div><dt className="text-[11px] text-muted">均益</dt><dd className={`font-semibold ${tone(sum.meanValue)}`}>{sum.mean}</dd></div>
      </dl>
      <p className="mt-2 text-[11px] text-muted">{verdict}</p>
      <Disclosure label="展开窗口表与规则" className="mt-2"><GroupDetail group={group} /></Disclosure>
    </article>
  );
}

function ObserveRow({ group }: { group: ScorecardGroup }) {
  const [open, setOpen] = useState(false);
  const sum = observeSummary(group);
  const cell = progressCell(group);
  return (
    <li className="py-2">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 text-xs tabular-nums sm:grid-cols-[minmax(0,1.4fr)_4rem_6rem_8rem_4.5rem]">
        <b className="truncate text-foreground">{group.label}</b>
        <span className="hidden text-muted sm:block">{group.market === "crypto" ? "加密" : "美股"}</span>
        <span className="text-muted sm:text-foreground"><span className="sm:hidden">{cell.short} </span>{cell.done} / {cell.open}{group.trade ? <span className="hidden text-muted sm:inline"> 笔</span> : null}</span>
        <span><span className="text-foreground">{sum.win}</span><span className="px-1 text-muted">/</span><span className={tone(sum.meanValue)}>{sum.mean}</span></span>
        <button type="button" aria-expanded={open} aria-label={`${group.label} 详情`} onClick={() => setOpen(value => !value)}
          className="justify-self-end rounded-md text-xs font-medium text-muted hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
          详情 <span aria-hidden className={`inline-block transition-transform ${open ? "rotate-90" : ""}`}>▸</span>
        </button>
      </div>
      {open ? <GroupDetail group={group} /> : null}
    </li>
  );
}

function ObserveTable({ groups }: { groups: ScorecardGroup[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <span>其余 {groups.length} 类观察信号 <span className="font-normal text-muted">{groups.map(group => group.label.replace(/^美股 · /, "")).join("、")}</span></span>
        <ChevronDown aria-hidden className={`size-4 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <>
          <div className="mt-3 hidden grid-cols-[minmax(0,1.4fr)_4rem_6rem_8rem_4.5rem] gap-x-3 border-b border-line pb-1 text-[11px] text-muted sm:grid">
            <span>信号</span><span>市场</span><span>已结算/进行中<span className="block text-[10px]">有模拟交易的按平仓笔数</span></span><span>胜率 / 均益</span><span className="text-right">详情</span>
          </div>
          <ul className="divide-y divide-line">{groups.map(group => <ObserveRow key={group.key} group={group} />)}</ul>
        </>
      ) : null}
    </div>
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
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(entries.length / ENTRY_PAGE));
  const current = Math.min(page, pages - 1);
  if (!entries.length) return <p className="py-8 text-center text-xs text-muted">没有符合条件的信号</p>;
  const shown = entries.slice(current * ENTRY_PAGE, (current + 1) * ENTRY_PAGE);
  const pager = "rounded-lg border border-line bg-workspace-surface px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground disabled:opacity-40";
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
    {pages > 1 ? (
      <nav aria-label="信号分页" className="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
        <button type="button" className={pager} disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button>
        <span className="tabular-nums">第 {current + 1} / {pages} 页 · 每页 {ENTRY_PAGE} 条</span>
        <button type="button" className={pager} disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>下一页</button>
      </nav>
    ) : null}
    </>
  );
}

type EntryStatus = "all" | "open" | "settled" | "late";

function RecentSignals({ entries }: { entries: ScorecardEntryView[] }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("all");
  const [status, setStatus] = useState<EntryStatus>("all");
  const late = entries.filter(entry => entry.late).length;
  const kinds = [...new Set(entries.map(kindLabel))];
  const filtered = entries.filter(entry => (kind === "all" || kindLabel(entry) === kind)
    && (status === "all" || (status === "late" ? entry.late : !entry.late && entry.status === status)));
  const select = "min-w-0 rounded-lg border border-line bg-workspace-surface px-2 py-1.5 text-xs text-foreground";
  return (
    <section aria-label="最近信号" className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex w-full items-center justify-between gap-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <span className="text-sm font-bold text-foreground">最近信号明细 <span className="ml-1 text-xs font-normal text-muted">共 {entries.length} 条（含迟到 {late} 条）· 北京时间</span></span>
        <ChevronDown aria-hidden className={`size-4 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div className="mt-3 grid min-w-0 gap-2">
          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            <label className="grid gap-0.5 text-[11px] text-muted">种类
              <select className={select} value={kind} onChange={event => setKind(event.target.value)}>
                <option value="all">全部</option>{kinds.map(label => <option key={label} value={label}>{label}</option>)}
              </select>
            </label>
            <label className="grid gap-0.5 text-[11px] text-muted">状态
              <select className={select} value={status} onChange={event => setStatus(event.target.value as EntryStatus)}>
                <option value="all">全部</option><option value="open">进行中</option><option value="settled">已结算</option><option value="late">迟到</option>
              </select>
            </label>
          </div>
          <EntryList key={`${kind}:${status}`} entries={filtered} />
        </div>
      ) : null}
    </section>
  );
}

export function SignalScorecard({ initialData }: { initialData: ScorecardData }) {
  const [data, setData] = useState(initialData);
  const [range, setRange] = useState<"all" | "recent">("all");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(() => {
    const parsed = Date.parse(initialData.generatedAt);
    return Number.isFinite(parsed) ? parsed : null;
  });
  const nowMs = useNow(30_000, Date.parse(initialData.generatedAt));

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const response = await fetch("/api/scorecard", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const next = (await response.json()) as ScorecardData;
      setData(next);
      setRefreshError(null);
      const parsed = Date.parse(next.generatedAt);
      setLastSuccessAt(Number.isFinite(parsed) ? parsed : Date.now());
    } catch (error) {
      // Keep the last snapshot; surface the failure clearly to the user.
      setRefreshError(friendlyFetchError(error, "暂时无法读取最新记分卡"));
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
  // US equities left the review on 2026-12-08; a snapshot written before that may still carry their groups.
  // Display copy labels all crypto signals as 观察, separate from scorecard status lights and failing pushes.
  const groups = (snap?.groups[range] ?? []).filter(group => group.market === "crypto");
  const entries = (snap?.entries ?? []).filter(entry => entry.market === "crypto");
  const monitoredGroups = groups.filter(group => group.mode === "trade");
  const observeGroups = groups.filter(group => group.mode !== "trade");
  const runGroup = observeGroups.find(group => group.key === "run");
  const otherObserve = observeGroups.filter(group => group !== runGroup);
  const sum = (key: "total" | "open" | "settled") => groups.reduce((total, group) => total + group.counts[key], 0);

  const pill = (active: boolean) => `rounded-full px-3 py-1 text-xs font-semibold transition-colors ${active ? "bg-workspace-surface-raised text-foreground" : "text-muted hover:text-foreground"}`;
  const methodology = `「实盘」是看板信号出现后按规则模拟的结果，不是你的真实成交：入场用信号那根 K 线的收盘价，没有滑点，手续费按双边 ${snap?.feePct ?? 0.1}% 计。系统晚于 2 小时才看到的信号标为「迟到」，只展示不计入统计。至少 ${min} 笔后对开启失效提醒的信号亮状态灯：盈亏比低于 1 为「可能失效」，胜率明显低于回测（约 95% 置信）为「偏弱」。所有信号界面均仅作展示和复盘（观察），不作为买卖依据。`;

  return (
    <div className="grid min-w-0 gap-4">
      <header className="grid min-w-0 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-base font-bold text-foreground">信号还有没有用</h2>
          <div role="group" aria-label="统计区间" className="inline-flex gap-1 rounded-full border border-workspace-line-strong bg-workspace-surface p-0.5">
            <button type="button" aria-pressed={range === "all"} onClick={() => setRange("all")} className={pill(range === "all")}>上线以来</button>
            <button type="button" aria-pressed={range === "recent"} onClick={() => setRange("recent")} className={pill(range === "recent")}>近 30 天</button>
          </div>
          <button type="button" onClick={() => void refresh()} disabled={refreshing} aria-label="刷新记分卡"
            className="inline-flex items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3 py-1 text-xs font-semibold text-foreground hover:border-accent disabled:opacity-60">
            <RefreshCw aria-hidden className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing ? "刷新中" : "刷新"}
          </button>
        </div>
        <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted">
          <span>统计起点 {dateFormatter.format(data.startedAt)}</span>
          <span>· <FreshnessBadge label="结算" atMs={snap ? Date.parse(snap.computedAt) : null} nowMs={nowMs} warnMs={SCORECARD_LATE_MS}
            staleMs={SCORECARD_STALE_MS} empty="等待第一次结算" /></span>
          <span>· 共 {sum("total")} 条（进行中 {sum("open")} / 已结算 {sum("settled")}）</span>
        </p>
        {refreshError ? (
          <div
            role="alert"
            data-scorecard-refresh-error
            className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            <span>
              {snap
                ? `刷新失败，仍显示上次结果${lastSuccessAt ? `（上次成功 ${timeFormatter.format(lastSuccessAt)}）` : ""}：${refreshError}`
                : `记分卡读取失败：${refreshError}`}
            </span>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void refresh()}
              className="shrink-0 rounded-md border border-danger/40 bg-panel px-2.5 py-1 text-xs font-semibold text-danger transition-colors hover:bg-panel-strong disabled:opacity-60"
            >
              {refreshing ? "读取中..." : "重试读取"}
            </button>
          </div>
        ) : null}
      </header>

      {!snap || entries.length === 0 ? (
        <p className="rounded-xl bg-workspace-surface px-4 py-6 text-center text-sm text-muted">
          记分卡从上线那一刻开始累计。看板出现第一条新信号后，这里会按小时更新它的后续表现。
          <span className="mt-1 block text-xs">信号来源：<Link href="/alerts" className="underline underline-offset-2">妖币雷达</Link>（美股自 2026-12-08 起不复盘）。</span>
        </p>
      ) : null}

      {monitoredGroups.length ? (
        <section aria-label="观察信号（含失效提醒）" className="grid min-w-0 gap-2">
          <h2 className="text-sm font-bold text-foreground">观察信号 · 含失效提醒 <span className="ml-1 text-xs font-normal text-muted">按回测离场规则模拟，满 {min} 笔亮状态灯并开启失效提醒；界面统一标「观察」，仅作展示和复盘</span></h2>
          <div className={`grid min-w-0 items-start gap-3 ${monitoredGroups.length > 1 ? "lg:grid-cols-2" : ""}`}>{monitoredGroups.map(group => <TradeCard key={group.key} group={group} min={min} />)}</div>
        </section>
      ) : null}

      {observeGroups.length ? (
        <section aria-label="观察信号" className="grid min-w-0 gap-2">
          <h2 className="text-sm font-bold text-foreground">观察信号 <span className="ml-1 text-xs font-normal text-muted">照样记录和结算，不亮灯、不发失效提醒；仅作展示和复盘</span></h2>
          {runGroup ? <RunCard group={runGroup} min={min} /> : null}
          {otherObserve.length ? <ObserveTable groups={otherObserve} /> : null}
        </section>
      ) : null}

      <RecentSignals entries={entries} />

      <p className="hidden text-[11px] leading-relaxed text-muted sm:block">{methodology}</p>
      <Disclosure label="口径说明" className="sm:hidden"><p className="mt-1 text-[11px] leading-relaxed text-muted">{methodology}</p></Disclosure>
    </div>
  );
}
