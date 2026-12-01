import Link from "next/link";
import type { ReactNode } from "react";
import { MARKET_TICKER_FRESH_MS } from "@/lib/market-alerts-core";
import { getMarketAlertsStore } from "@/lib/market-alerts-store";
import { openHoldingMonitorStore } from "@/lib/holding-monitor-store";
import { countRecent, freshTicker, holdingStatusLabel } from "@/lib/home-kpis";

type FeedItem = { createdAt: string };

function signed(value: number | null | undefined, digits = 2) {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function priceText(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  return value >= 1000
    ? value.toLocaleString("en-US", { maximumFractionDigits: 0 })
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

const toneClass = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  muted: "text-muted",
} as const;

function Tile({ label, value, hint, hintTone = "muted", valueClassName = "text-foreground", href }: {
  label: string; value: ReactNode; hint: ReactNode; hintTone?: keyof typeof toneClass;
  valueClassName?: string; href?: string;
}) {
  const body = (
    <>
      <span className="block truncate text-xs font-semibold text-muted">{label}</span>
      <span className={`mt-0.5 block font-extrabold tabular-nums tracking-tight text-xl sm:text-2xl ${valueClassName}`}>{value}</span>
      <span className={`block truncate text-xs font-semibold ${toneClass[hintTone]}`}>{hint}</span>
    </>
  );
  const className = "block w-[9.5rem] shrink-0 snap-start rounded-lg bg-workspace-surface px-3.5 py-2.5 sm:w-auto sm:min-w-0 sm:px-4 sm:py-3";
  return (
    <li className="contents">
      {href ? (
        <Link href={href} prefetch={false} className={`${className} transition-colors hover:bg-workspace-surface-raised`}>{body}</Link>
      ) : <div className={className}>{body}</div>}
    </li>
  );
}

function readMarket(nowMs: number) {
  try {
    const store = getMarketAlertsStore();
    const tickers = store.getMarketTickers();
    const alerts = store.getBoardAlerts(new Date(nowMs - 3_600_000).toISOString(), new Date(nowMs).toISOString());
    return {
      btc: freshTicker(tickers, "BTCUSDT", nowMs, MARKET_TICKER_FRESH_MS),
      eth: freshTicker(tickers, "ETHUSDT", nowMs, MARKET_TICKER_FRESH_MS),
      alerts1h: alerts.events.length,
    };
  } catch {
    return { btc: null, eth: null, alerts1h: null };
  }
}

function readHolding() {
  try {
    const store = openHoldingMonitorStore();
    try {
      const snapshot = store.snapshot();
      return { status: snapshot.status, positions: snapshot.positions.length };
    } finally {
      store.close();
    }
  } catch {
    return { status: null, positions: null };
  }
}

export type HomeKpis = ReturnType<typeof loadHomeKpis>;

/** Reads the strip's local data once per request; kept out of render so the component stays pure. */
export function loadHomeKpis({ telegramFeed, xFeed, nowMs = Date.now() }: {
  telegramFeed: readonly FeedItem[]; xFeed: readonly FeedItem[]; nowMs?: number;
}) {
  return {
    market: readMarket(nowMs),
    holding: readHolding(),
    tg: countRecent(telegramFeed, nowMs),
    x: countRecent(xFeed, nowMs),
  };
}

export function HomeKpiStrip({ data }: { data: HomeKpis }) {
  const { market, holding, tg, x } = data;
  const holdingLabel = holdingStatusLabel(holding.status);
  const pctTone = (value: number | null | undefined) =>
    value == null || !Number.isFinite(value) || value === 0 ? "muted" : value > 0 ? "success" : "danger";

  return (
    <ul
      data-home-kpis
      aria-label="今日概览"
      className="-mx-3 mb-3 flex min-w-0 snap-x gap-2.5 overflow-x-auto px-3 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-3 sm:gap-3 sm:overflow-visible sm:px-0 lg:mb-4 xl:grid-cols-5 [&::-webkit-scrollbar]:hidden"
    >
      <Tile label="BTC" value={priceText(market.btc?.price)} hint={market.btc ? `24h ${signed(market.btc.pct24h)}` : "行情暂不可用"}
        hintTone={pctTone(market.btc?.pct24h)} />
      <Tile label="ETH" value={priceText(market.eth?.price)} hint={market.eth ? `24h ${signed(market.eth.pct24h)}` : "行情暂不可用"}
        hintTone={pctTone(market.eth?.pct24h)} />
      <Tile label="近 1 小时信号" value={String(tg + x)} hint={`X ${x} · TG ${tg}`} />
      <Tile label="近 1 小时异动" value={market.alerts1h == null ? "—" : String(market.alerts1h)} hint="查看异动 →" href="/alerts" />
      <Tile label="持仓监控" value={holding.positions == null ? "—" : `${holding.positions} 个仓位`}
        hint={holdingLabel.label} hintTone={holdingLabel.tone} href="/holding" />
    </ul>
  );
}
