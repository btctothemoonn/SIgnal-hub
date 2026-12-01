"use client";

import { useEffect, useState } from "react";
import { KpiStrip, KpiTile, pctTone, signedPct } from "@/components/kpi-tile";
import type { AlphaResearchStock } from "@/lib/alpha-research-pool";
import { browserClockHost, subscribeLiveClock } from "@/lib/live-clock";
import { summarizeStocksPool } from "@/lib/stocks-pool-kpis";

export function StocksPoolKpis({ stocks, sectorCount }: { stocks: AlphaResearchStock[]; sectorCount: number }) {
  // Freshness is judged against a ticking clock, so a page left open notices when
  // quotes age past the live window (e.g. refreshes keep failing).
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => subscribeLiveClock(setNowMs, browserClockHost()), []);
  const summary = summarizeStocksPool(stocks, nowMs);
  const noLive = summary.live === 0;
  const sevenDayHint = summary.live === 0
    ? "等待实时行情"
    : summary.measuredSevenDay === 0 ? "暂无 7 日 K 线" : `基于 ${summary.measuredSevenDay} 只的 7 日 K 线`;
  return (
    <KpiStrip data-stocks-pool-kpis label="研究池概览">
      <KpiTile label="研究池" value={`${summary.total} 只`} hint={`${sectorCount} 个板块`} />
      <KpiTile label="今日涨 / 跌" value={noLive ? "—" : `${summary.up} / ${summary.down}`}
        valueClassName={noLive ? "text-muted" : summary.up >= summary.down ? "text-success" : "text-danger"}
        hint={noLive ? (summary.staleLive ? "缓存行情已过期" : "实时行情未获取") : `实时行情 ${summary.live} 只`}
        hintTone={noLive ? "warning" : "muted"} />
      <KpiTile label="7 日最强" value={summary.strongest?.ticker ?? "—"}
        valueClassName={summary.strongest ? "text-foreground" : "text-muted"}
        hint={summary.strongest ? signedPct(summary.strongest.pct) : sevenDayHint}
        hintTone={summary.strongest ? pctTone(summary.strongest.pct) : "muted"} />
      <KpiTile label="7 日最弱" value={summary.weakest?.ticker ?? "—"}
        valueClassName={summary.weakest ? "text-foreground" : "text-muted"}
        hint={summary.weakest ? signedPct(summary.weakest.pct) : summary.measuredSevenDay === 1 ? "样本不足" : sevenDayHint}
        hintTone={summary.weakest ? pctTone(summary.weakest.pct) : "muted"} />
      <KpiTile label="财报窗口" value={`${summary.upcomingEarnings} 只临近`}
        hint={`近期已发布 ${summary.recentEarnings} 只`} />
    </KpiStrip>
  );
}
