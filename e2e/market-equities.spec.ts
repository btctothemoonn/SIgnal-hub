import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { openMarketAlertsStore } from "../src/lib/market-alerts-store";
import { marketSignalsDbPath, openMarketSignalsStore } from "../src/lib/market-signals";
import { usMarketState } from "../src/lib/us-market-calendar";

test("the equities board shows off-hours moves or today's gaps, breakdowns and strong names, with leveraged ETFs folded in", async ({ page }) => {
  const runtime = process.env.SIGNAL_E2E_RUNTIME_DIR!;
  const store = openMarketAlertsStore(join(runtime, "market.sqlite"));
  const signals = openMarketSignalsStore(marketSignalsDbPath({ SIGNAL_HUB_RUNTIME_DIR: runtime }));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const now = Date.now();
  const market = usMarketState(now);
  const last = market.lastClosed.key;
  try {
    const symbols = ["MRVLUSDT", "MVLLUSDT", "OKLOUSDT", "BEUSDT", "THINUSDT"];
    signals.replaceSymbolClasses(symbols.map(symbol => ({ symbol, underlyingType: "EQUITY", activeUsdtPerpetual: true })), now);
    const state = (symbol: string, lastClose: number, extra = {}) => ({
      symbol, lastSession: last, lastClose, prevClose: lastClose, open30: lastClose, liveOpen30: null,
      sessionVolume: 5_000_000, offVolume: 3_000_000, spark: [lastClose * 0.9, lastClose * 0.95, lastClose], ...extra,
    });
    signals.writeEquitySnapshot({ hourMs: now, computedAt: new Date(now).toISOString(), lastSession: last, symbols: [
      // MRVL: last session opened 9% above the prior close; now trades 8% under its last close.
      state("MRVLUSDT", 100, { prevClose: 90, open30: 98.1 }),
      state("MVLLUSDT", 50),
      state("OKLOUSDT", 115, { breakdown: { pumpPct: 40, peak: 140, peakSession: last, base: 100, triggerSession: last, triggerPrice: 100, strong: true, lowSince: 100 } }),
      state("BEUSDT", 120, { strong: { gainPct: 20, high: 120 } }),
      state("THINUSDT", 10, { sessionVolume: 100_000 }),
    ] });
    const quote = (symbol: string, price: number) => ({ symbol, price, pct24h: 0, quoteVolume: 5_000_000, updatedAt: new Date(now).toISOString() });
    store.upsertMarketTickers([quote("MRVLUSDT", 92), quote("MVLLUSDT", 42), quote("OKLOUSDT", 105), quote("BEUSDT", 121), quote("THINUSDT", 5)]);
    // An alert on the 2x product is a move of MRVL in the flow.
    store.insertMarketAlertEvent({
      id: "equity-flow-mvll", symbol: "MVLLUSDT", type: "volatility", side: "SHORT", level: 2, stage: "暴跌升级", trigger: "A趋势·实时",
      source: "ws", price: 42, changePct: -12, volumeRatio: 3, score: null, metrics: {}, reasons: [],
      occurredAt: new Date(now - 10 * 60_000).toISOString(), createdAt: new Date(now - 10 * 60_000).toISOString(),
    });
  } finally {
    signals.close();
    store.close();
  }

  await page.goto("/login?next=%2Falerts%2Fequities");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/alerts\/equities$/);

  const clock = page.getByRole("status", { name: "美股时段" });
  await expect(clock).toContainText(market.phase === "open" ? "距收盘" : "距开盘");
  if (market.phase === "open") {
    // In session, today's gap leads with the live price against the last close until the open+30m bar arrives.
    const gaps = page.getByRole("region", { name: "今日开盘跳空", exact: true });
    await expect(gaps.locator("#equity-gap-MRVLUSDT")).toContainText("-8.0%");
    await expect(page.getByRole("region", { name: "休市异动" })).toHaveCount(0);
  } else {
    const off = page.getByRole("region", { name: "休市异动", exact: true });
    const mrvl = off.locator("#equity-MRVLUSDT");
    await expect(mrvl).toContainText("-8.0%");
    await expect(mrvl).toContainText("MVLL 2x");
    await expect(mrvl.getByRole("img", { name: /MRVL 近 3 个交易日收盘价，现价 92/ })).toBeVisible();
    await expect(off.locator("#equity-MVLLUSDT, #equity-THINUSDT")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "上一交易日开盘跳空", exact: true }).locator("#equity-gap-MRVLUSDT")).toContainText("+9.0%");
  }
  const breakdowns = page.getByRole("region", { name: "大涨后破位", exact: true });
  await expect(breakdowns.locator("#equity-OKLOUSDT")).toContainText("大涨后破位 · 强");
  await expect(breakdowns.locator("#equity-OKLOUSDT")).toContainText("距高点 -25.0%");
  await expect(page.getByRole("region", { name: "强势榜", exact: true })).toContainText("BE");

  const flow = page.getByRole("region", { name: "实时异动流", exact: true });
  await flow.getByText("实时异动流").click();
  await expect(flow.getByRole("link", { name: "查看 MRVL 实时行情" })).toBeVisible();
  await expect(flow.getByRole("link", { name: "查看 MVLL 实时行情" })).toHaveCount(0);

  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/market-equities") && response.ok());
  await page.getByRole("button", { name: "刷新行情" }).click();
  await refreshed;
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
