import Link from "next/link";
import { getMarketAlertWorkerView } from "@/lib/market-alerts-health";
import {
  aggregateWinRate, rankMovers, type BoardSummary, type SignalGrade,
} from "@/lib/market-board-overview";
import type { MarketSignalsBoardData } from "@/lib/market-signals-view";

type Ticker = MarketSignalsBoardData["tickers"][number];

const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 0 });

function signed(value: number | null | undefined, digits = 1) {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function toneOf(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-foreground";
  return value > 0 ? "text-success" : "text-danger";
}

function KpiTile({ label, value, hint, valueClassName = "text-foreground" }: {
  label: string; value: string; hint: string; valueClassName?: string;
}) {
  return (
    <div className="w-[9.5rem] shrink-0 snap-start rounded-lg bg-workspace-surface px-3.5 py-2.5 sm:w-auto sm:min-w-0 sm:px-4 sm:py-3">
      <dt className="truncate text-xs font-semibold text-muted">{label}</dt>
      <dd className={`mt-0.5 font-extrabold tabular-nums tracking-tight ${valueClassName} text-xl sm:text-2xl`}>{value}</dd>
      <dd className="truncate text-xs font-semibold text-muted">{hint}</dd>
    </div>
  );
}

export function MarketBoardKpis({ summary, windowKey, rates, btc24h, equities }: {
  summary: BoardSummary;
  windowKey: string;
  rates: MarketSignalsBoardData["focusWinRates"];
  btc24h: number | null | undefined;
  equities: boolean;
}) {
  const hit = aggregateWinRate(rates.rows, "1h");
  const winRate = (
    <KpiTile key="win" label={`近 ${rates.windowDays} 天胜率`}
      value={hit.rate == null ? "—" : percent.format(hit.rate)}
      valueClassName={hit.rate == null ? "text-muted" : hit.rate >= 0.5 ? "text-success" : "text-danger"}
      hint={hit.settled ? `1h 口径 · ${hit.wins}/${hit.settled}` : "1h 口径 · 暂无结算"} />
  );
  return (
    <dl data-market-board-kpis aria-label="异动总览"
      className={`-mx-3 flex min-w-0 snap-x gap-2.5 overflow-x-auto px-3 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-3 sm:gap-3 sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden ${equities ? "xl:grid-cols-4" : "xl:grid-cols-5"}`}>
      <KpiTile label={`活跃信号 · ${windowKey}`} value={String(summary.total)}
        hint={`S 级 ${summary.grades.S} · A 级 ${summary.grades.A} · B 级 ${summary.grades.B}`} />
      {equities ? <>
        <KpiTile label="强暴涨" value={String(summary.up)} valueClassName={summary.up ? "text-success" : "text-foreground"} hint="合约价格快速拉升" />
        <KpiTile label="强暴跌" value={String(summary.down)} valueClassName={summary.down ? "text-danger" : "text-foreground"} hint="合约价格快速下挫" />
        {winRate}
      </> : <>
        <KpiTile label="突发异动" value={String(summary.special)} hint={`暴涨 ${summary.up} · 暴跌 ${summary.down} · 轧空 ${summary.squeeze}`} />
        <KpiTile label="启动 / 转弱" value={`${summary.startup} / ${summary.weakening}`} hint="启动候选 · 大涨后转弱" />
        {winRate}
        <KpiTile label="BTC 24h" value={signed(btc24h, 2)} valueClassName={toneOf(btc24h)} hint="市场方向参考" />
      </>}
    </dl>
  );
}

const gradeStyles: Record<SignalGrade, string> = {
  S: "bg-accent-soft text-accent",
  A: "bg-info-soft text-info",
  B: "bg-workspace-surface-raised text-muted",
};

export function SignalGradeBadge({ grade, lifecycle }: { grade: SignalGrade | null; lifecycle?: "startup" | "weakening" }) {
  const text = grade ?? (lifecycle === "weakening" ? "弱" : lifecycle === "startup" ? "启" : "·");
  const style = grade ? gradeStyles[grade]
    : lifecycle === "weakening" ? "bg-danger-soft text-danger" : "bg-info-soft text-info";
  const title = grade ? `${grade} 级信号` : lifecycle === "weakening" ? "大涨后转弱" : "启动候选";
  return (
    // Lifecycle cards already show their stage in the label pill, so their badge is decorative.
    <span data-signal-grade={grade ?? lifecycle} title={title} aria-hidden={grade ? undefined : true}
      className={`grid size-9 shrink-0 place-items-center rounded-md text-sm font-extrabold ${style}`}>
      <span aria-hidden>{text}</span>{grade ? <span className="sr-only">{title}</span> : null}
    </span>
  );
}

export function MarketMovers({ tickers, symbols, equities }: { tickers: Ticker[]; symbols: string[]; equities: boolean }) {
  const movers = rankMovers(tickers, symbols, 8);
  const max = Math.max(1, ...movers.map(ticker => Math.abs(ticker.pct24h ?? 0)));
  return (
    <section aria-label="24h 涨跌排行" className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <header className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-bold text-foreground">24h 涨跌排行</h2>
        <span className="text-xs font-semibold text-muted">按绝对涨跌幅</span>
      </header>
      {movers.length ? (
        <ol className="grid gap-0.5">
          {movers.map((ticker, index) => {
            const value = ticker.pct24h ?? 0;
            const base = ticker.symbol.replace(/USDT$/, "");
            return (
              <li key={ticker.symbol}>
                <Link href={`/news?symbol=${encodeURIComponent(ticker.symbol)}`} prefetch={false}
                  aria-label={`${base} 24h ${signed(value)}`}
                  className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-1.5 py-1.5 transition-colors hover:bg-workspace-surface-raised">
                  <span className="text-xs font-bold tabular-nums text-muted">{index + 1}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-foreground">{base}</span>
                    <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-workspace-surface-raised">
                      <span className={`block h-full rounded-full ${value >= 0 ? "bg-success" : "bg-danger"}`}
                        style={{ width: `${Math.max(4, (Math.abs(value) / max) * 100)}%` }} />
                    </span>
                  </span>
                  <span className={`text-sm font-bold tabular-nums ${toneOf(value)}`}>{signed(value)}</span>
                </Link>
              </li>
            );
          })}
        </ol>
      ) : <p className="py-6 text-center text-xs text-muted">{equities ? "暂无合约行情" : "暂无行情"}</p>}
    </section>
  );
}

const WORKERS = [
  { key: "volatilityWs", label: "波动 · 实时" },
  { key: "volatilityRest", label: "波动 · 补扫" },
  { key: "squeeze", label: "轧空扫描" },
  { key: "opportunity", label: "机会扫描" },
] as const;

export function MarketWorkerStatus({ health, equities, nowMs }: {
  health: MarketSignalsBoardData["health"]; equities: boolean; nowMs: number;
}) {
  const workers = equities ? WORKERS.slice(0, 2) : WORKERS;
  return (
    <section aria-label="服务状态" className="min-w-0 rounded-xl bg-workspace-surface p-4">
      <h2 className="mb-2.5 text-sm font-bold text-foreground">服务状态</h2>
      <ul className="flex flex-wrap gap-1.5">
        {workers.map(worker => {
          const view = getMarketAlertWorkerView(health[worker.key], nowMs);
          const tone = view.online ? "bg-success-soft text-success" : view.tone === "danger" ? "bg-danger-soft text-danger" : "bg-warning-soft text-warning";
          return (
            <li key={worker.key} title={view.detail}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${tone}`}>
              <span aria-hidden className="size-1.5 rounded-full bg-current" />
              {worker.label}<span className="sr-only">：{view.label}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
