import { KpiStrip, KpiTile, pctTone, signedPct } from "@/components/kpi-tile";
import type { AlphaResearchStock } from "@/lib/alpha-research-pool";
import { summarizeStocksPool } from "@/lib/stocks-pool-kpis";

export function StocksPoolKpis({ stocks, sectorCount }: { stocks: AlphaResearchStock[]; sectorCount: number }) {
  const summary = summarizeStocksPool(stocks);
  const noLive = summary.live === 0;
  return (
    <KpiStrip data-stocks-pool-kpis label="研究池概览">
      <KpiTile label="研究池" value={`${summary.total} 只`} hint={`${sectorCount} 个板块`} />
      <KpiTile label="今日涨 / 跌" value={noLive ? "—" : `${summary.up} / ${summary.down}`}
        valueClassName={noLive ? "text-muted" : summary.up >= summary.down ? "text-success" : "text-danger"}
        hint={noLive ? "实时行情未获取" : `实时行情 ${summary.live} 只`} hintTone={noLive ? "warning" : "muted"} />
      <KpiTile label="7 日最强" value={summary.strongest?.ticker ?? "—"}
        hint={summary.strongest ? signedPct(summary.strongest.pct) : "等待行情"} hintTone={pctTone(summary.strongest?.pct)} />
      <KpiTile label="7 日最弱" value={summary.weakest?.ticker ?? "—"}
        hint={summary.weakest ? signedPct(summary.weakest.pct) : "等待行情"} hintTone={pctTone(summary.weakest?.pct)} />
      <KpiTile label="财报窗口" value={`${summary.upcomingEarnings} 只临近`}
        hint={`近期已发布 ${summary.recentEarnings} 只`} />
    </KpiStrip>
  );
}
