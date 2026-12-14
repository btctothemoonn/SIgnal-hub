import Link from "next/link";
import { AltcoinProbePanel } from "@/components/altcoin-probe-panel";
import { AppShell } from "@/components/app-shell";
import { MarketEquityBoard } from "@/components/market-equity-board";
import { MarketRunnerBoard } from "@/components/market-runner-board";
import { OnchainScanPanel } from "@/components/onchain-scan-panel";
import { readProbeSnapshot } from "@/lib/altcoin-probe-worker";
import { openOnchainDb, readOnchainSnapshot } from "@/lib/onchain-scan-ingest";
import { getBoardWorkerHealth } from "@/lib/market-alerts-health";
import type { MarketBoardMarket } from "@/lib/market-signals";
import { getMarketEquityBoardData } from "@/lib/market-equities-view";
import { getMarketRunnerBoardData } from "@/lib/market-runners-view";

const markets = [
  { market: "crypto", href: "/alerts", label: "币异动" },
  { market: "probe", href: "/alerts/probe", label: "山寨尽调" },
  { market: "equities", href: "/alerts/equities", label: "美股与 ETF" },
] as const;

type FocusTab = MarketBoardMarket | "probe";

export function MarketFocusPage({ market }: { market: FocusTab }) {
  if (market === "probe") {
    return (
      <AppShell activeNav="alerts" subtitle="异动 · 山寨尽调" mainClassName="mx-auto min-h-0 w-full max-w-[2400px] px-3 py-3 sm:px-5 lg:py-4">
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2"><MarketTabs market={market} /></div>
        <AltcoinProbePanel snapshot={readProbeSnapshotSafe()} />
        <OnchainScanPanel snapshot={readOnchainSnapshotSafe()} />
      </AppShell>
    );
  }
  const equities = market === "equities";
  // Crypto shows the multi-day run lifecycle; US equities the session board (off-hours moves, gaps, breakdowns).
  const data = equities ? getMarketEquityBoardData() : getMarketRunnerBoardData();
  const { online, total } = getBoardWorkerHealth(data.health, market, Date.parse(data.generatedAt));

  return (
    <AppShell
      activeNav="alerts"
      subtitle={equities ? "美股合约 · 重点观察" : "异动 · 妖币雷达 · 重点观察"}
      mainClassName="mx-auto min-h-0 w-full max-w-[2400px] px-3 py-3 sm:px-5 lg:py-4"
      statusPills={[{
        label: "异动",
        children: "实时行情",
        status: `${online}/${total} 在线`,
        tone: online === total ? "text-success" : "text-warning",
      }]}
    >
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <MarketTabs market={market} />
        {equities ? <p className="text-xs text-muted">币安美股及 ETF 的 USDT 永续合约：盘外异动、开盘跳空、大涨后破位，杠杆 ETF 归到对应正股。</p>
          : <p className="text-xs text-muted">妖币雷达：跟住持续上涨的币，在大涨后破位时提示庄撤退。阶段按小时收盘价计算，离场与撤退每 15 分钟确认。</p>}
      </div>
      {"offHours" in data ? <MarketEquityBoard initialData={data} /> : <MarketRunnerBoard initialData={data} />}
    </AppShell>
  );
}

function MarketTabs({ market }: { market: FocusTab }) {
  return (
    <nav aria-label="观察市场" className="inline-flex gap-1 rounded-full border border-workspace-line-strong bg-workspace-surface p-1">
      {markets.map(item => <Link key={item.market} href={item.href} prefetch={false}
        aria-current={market === item.market ? "page" : undefined}
        className={`rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors ${market === item.market ? "bg-workspace-surface-raised text-foreground" : "text-muted hover:text-foreground"}`}>
        {item.label}
      </Link>)}
    </nav>
  );
}

// The probe store is written by the market worker; a missing or locked file must not break the board.
function readProbeSnapshotSafe() {
  try {
    return readProbeSnapshot();
  } catch (error) {
    return { generatedAtMs: Date.now(), dayVerdict: null, cases: [], calendar: [], errors: [`尽调数据暂不可读：${error instanceof Error ? error.message : String(error)}`.slice(0, 120)] };
  }
}

// Pushed by the Orca compute node into new tables of the same file; absent tables or a locked file render nothing.
function readOnchainSnapshotSafe() {
  try {
    const db = openOnchainDb();
    try { return readOnchainSnapshot(db, Date.now()); } finally { db.close(); }
  } catch {
    return null;
  }
}
