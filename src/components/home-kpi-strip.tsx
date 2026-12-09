import { HomeTodayTile } from "@/components/home-today-tile";
import { KpiStrip, KpiTile as Tile } from "@/components/kpi-tile";
import { MARKET_TICKER_FRESH_MS } from "@/lib/market-alerts-core";
import { getMarketAlertsStore } from "@/lib/market-alerts-store";
import { openHoldingMonitorStore } from "@/lib/holding-monitor-store";
import { countRecent, freshTicker, holdingStatusLabel } from "@/lib/home-kpis";

type FeedItem = { createdAt: string };

function priceText(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  return value >= 1000
    ? value.toLocaleString("en-US", { maximumFractionDigits: 0 })
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function readMarket(nowMs: number) {
  try {
    const store = getMarketAlertsStore();
    const tickers = store.getMarketTickers(nowMs);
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
  return (
    <KpiStrip data-home-kpis label="今日概览" className="mb-3 lg:mb-4">
      <HomeTodayTile label="BTC" value={priceText(market.btc?.price)} available={Boolean(market.btc)}
        dayPct={market.btc?.dayPct} dayStartMs={market.btc?.dayStartMs} />
      <HomeTodayTile label="ETH" value={priceText(market.eth?.price)} available={Boolean(market.eth)}
        dayPct={market.eth?.dayPct} dayStartMs={market.eth?.dayStartMs} />
      <Tile label="近 1 小时信号" value={String(tg + x)} hint={`X ${x} · TG ${tg}`} />
      <Tile label="近 1 小时异动" value={market.alerts1h == null ? "—" : String(market.alerts1h)} hint="查看异动 →" href="/alerts" />
      <Tile label="持仓监控" value={holding.positions == null ? "—" : `${holding.positions} 个仓位`}
        hint={holdingLabel.label} hintTone={holdingLabel.tone} href="/holding" />
    </KpiStrip>
  );
}
