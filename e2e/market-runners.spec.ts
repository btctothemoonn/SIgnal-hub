import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { openMarketAlertsStore } from "../src/lib/market-alerts-store";
import { buildRunnerSnapshot } from "../src/lib/market-runners";
import { marketSignalsDbPath, openMarketSignalsStore } from "../src/lib/market-signals";

const H = 3_600_000;
const flat = (n: number, value = 1) => Array.from({ length: n }, () => value);
const ramp = (n: number, from: number, to: number) => Array.from({ length: n }, (_, i) => from + (to - from) * (i + 1) / n);

test("the crypto board shows each coin once in its run stage, with merged minute alerts", async ({ page }) => {
  const runtime = process.env.SIGNAL_E2E_RUNTIME_DIR!;
  const store = openMarketAlertsStore(join(runtime, "market.sqlite"));
  const signals = openMarketSignalsStore(marketSignalsDbPath({ SIGNAL_HUB_RUNTIME_DIR: runtime }));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const now = Date.now();
  // The last hourly close is an hour old, so the live zone has an hour of minutes to draw.
  const last = Math.floor(now / H) * H - 2 * H;
  try {
    const coins = {
      // Both runs have a unique low: RUNNER rises for 48h and peaks 10 bars before the last close.
      RUNNERUSDT: [...flat(199, 1.04), 1, ...ramp(48, 1, 2), ...flat(10, 1.95)],
      RISERUSDT: [...flat(239, 1.04), 1, ...ramp(18, 1, 1.9)],
      // Pumped +200% and broke down on the latest hour.
      DUMPUSDT: [...flat(221), ...ramp(24, 1, 3), ...flat(12, 2.4), 2.0],
      // Chinese-named exit coin to verify real /holding [data-position-runner] anchor navigation.
      牛来USDT: [...flat(221), ...ramp(24, 1, 3), ...flat(12, 2.4), 2.0],
      CLIMBUSDT: [...flat(186), ...ramp(24, 1, 1.05), ...ramp(24, 1.05, 1.15), ...ramp(24, 1.15, 1.3)],
      QUIETUSDT: flat(258),
      // +200% over its base and still at the high: tagged 强主升.
      ROCKETUSDT: [...flat(210), ...ramp(48, 1, 3)],
    };
    signals.replaceSymbolClasses([...Object.keys(coins), "SWINGUSDT"].map(symbol => ({ symbol, underlyingType: "COIN", activeUsdtPerpetual: true })), now);
    for (const [symbol, closes] of Object.entries(coins)) {
      signals.upsertPositioning(closes.map((close, i) => ({
        symbol, hourMs: last - (closes.length - 1 - i) * H, close,
        oiValue: i === closes.length - 1 ? 150 : i === closes.length - 25 ? 100 : null, funding: null,
      })));
    }
    signals.markPositioning(last, now);
    signals.writeRunnerSnapshot(buildRunnerSnapshot(signals.readPositioningSeries(last - 30 * 24 * H, new Set(Object.keys(coins))), now)!);
    // Since that close RUNNER slid from 1.95 to 1.6 minute by minute, and the live price is under the 1.5 trail.
    const minuteStart = last + H;
    const minuteCount = Math.floor((now - minuteStart) / 60_000) - 1;
    store.recordCardMinutes(Array.from({ length: minuteCount }, (_, i) => {
      const close = 1.95 - 0.35 * (i + 1) / minuteCount;
      return { symbol: "RUNNERUSDT", at: minuteStart + i * 60_000, open: close, high: close, low: close, close, quoteVolume: 1, observeVolume: false };
    }), now);
    store.upsertMarketTickers([{ symbol: "RUNNERUSDT", price: 1.45, pct24h: -20, quoteVolume: 8e7, updatedAt: new Date(now).toISOString() }]);
    const alert = (id: string, symbol: string, side: "LONG" | "SHORT", level: number, minutesAgo: number) => store.insertMarketAlertEvent({
      id, symbol, type: "volatility", side, level, stage: side === "LONG" ? "暴涨预警" : "暴跌预警", trigger: "A趋势·实时", source: "ws",
      price: 1, changePct: side === "LONG" ? 6 * level : -6 * level, volumeRatio: 3, score: null, metrics: {}, reasons: [],
      occurredAt: new Date(now - minutesAgo * 60_000).toISOString(), createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
    });
    alert("runner-flow-1", "RUNNERUSDT", "LONG", 1, 50);
    alert("runner-flow-2", "RUNNERUSDT", "LONG", 2, 48);
    alert("runner-flow-3", "RUNNERUSDT", "LONG", 3, 46);
    alert("runner-flow-4", "SWINGUSDT", "LONG", 2, 40);
    alert("runner-flow-5", "SWINGUSDT", "SHORT", 2, 20);
  } finally {
    signals.close();
    store.close();
  }

  await page.goto("/login?next=%2Falerts");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/alerts$/);

  const running = page.getByRole("region", { name: "主升中", exact: true });
  const exits = page.getByRole("region", { name: "庄撤退", exact: true });
  const watch = page.getByRole("region", { name: "启动观察", exact: true });
  const runner = running.locator('[data-symbol="RUNNERUSDT"]');
  await expect(runner).toBeVisible();
  // The live price is 27.5% under the peak, so the pill reads topping and the trail warning shows.
  await expect(runner).toContainText("见顶迹象");
  await expect(runner).toContainText("现价已跌破离场线");
  await expect(runner).toContainText("离场线 1.5000");
  await expect(runner).toContainText("OI 24h+50.0%");
  // RUNNER's run is +100%, under the +150% strong-run tag.
  await expect(runner.getByText("强主升 · 待验证")).toHaveCount(0);
  await expect(running.locator('[data-symbol="ROCKETUSDT"]').getByText("强主升 · 待验证")).toBeVisible();
  // The hourly line is extended to the live quote, which is under the trail here.
  await expect(runner.getByRole("img", { name: "RUNNER 近 10 天小时收盘价，现价 1.4500" })).toBeVisible();
  await expect(runner.locator("[data-live-price]")).toHaveCount(1);
  await expect(runner.getByRole("link", { name: "打开 RUNNER 实时 K 线" })).toHaveAttribute("href", "/news?symbol=RUNNERUSDT");
  await expect(runner.getByRole("link", { name: "查看 RUNNER 实时行情" })).toHaveAttribute("href", "/news?symbol=RUNNERUSDT");
  const dump = exits.locator('[data-symbol="DUMPUSDT"]');
  await expect(dump).toContainText("庄撤退 · 强");
  await expect(dump).toContainText("失效条件：收盘收复高点 3.0000");
  await expect(watch.locator('[data-symbol="CLIMBUSDT"]')).toContainText("连涨 3 天");
  await expect(page.locator('[data-symbol="QUIETUSDT"]')).toHaveCount(0);
  await expect(page.getByRole("region", { name: "突发异动" })).toHaveCount(0);

  const flow = page.getByRole("region", { name: "实时异动流", exact: true });
  await expect(flow).toContainText("24h 3 波 · 原始 5 条预警");
  await expect(flow.getByText("3 条合并")).toBeHidden();
  await flow.getByText("实时异动流").click();
  await expect(flow.getByText(/急涨 L3 · 3 条合并/)).toBeVisible();
  await expect(flow.getByText("多空反复")).toBeVisible();

  // Refresh reads the board again at once instead of waiting for the next poll. The quote time is the
  // newest quote's own time, so a refresh without a new quote leaves it unchanged.
  const quoteTime = page.locator("[data-quote-time] time");
  const before = await quoteTime.getAttribute("datetime");
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/market-runners") && response.ok());
  await page.getByRole("button", { name: "刷新行情" }).click();
  const board = await (await refreshed).json();
  await expect(page.getByRole("button", { name: "刷新行情" })).toBeEnabled();
  await expect(quoteTime).toHaveAttribute("datetime", before!);

  const peak = last + H - 10 * H;
  const sincePeakHours = Math.round((Date.parse(board.generatedAt) - peak) / H);
  const riser = running.locator('[data-symbol="RISERUSDT"]');
  const cardDate = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
  });
  await expect(runner.getByText(cardDate.format(peak - 48 * H), { exact: true })).toBeVisible();
  await expect(runner).toContainText(`高点 2.0000 ${cardDate.format(peak)}`);
  await expect(runner.getByText(cardDate.format(peak), { exact: true })).toBeVisible();
  await expect(riser.getByText(cardDate.format(last + H - 18 * H), { exact: true })).toBeVisible();
  await expect(riser).toContainText(`高点 1.9000 ${cardDate.format(last + H)}`);
  await expect(riser.getByText(cardDate.format(last + H), { exact: true })).toBeVisible();
  for (const viewport of [
    { width: 2560, height: 1200 },
    { width: 1920, height: 1080 },
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const scope = page.locator(viewport.width >= 1440 ? "[data-wide-layout]" : "[data-narrow-layout]");
    const sRunning = scope.getByRole("region", { name: "主升中", exact: true });
    const sWatch = scope.getByRole("region", { name: "启动观察", exact: true });
    const sExits = scope.getByRole("region", { name: "庄撤退", exact: true });
    const sRunner = sRunning.locator('[data-symbol="RUNNERUSDT"]');
    const sRiser = sRunning.locator('[data-symbol="RISERUSDT"]');
    await expect(sRunner.getByText(`见顶迹象 · 上升 2 天 · 见顶 ${sincePeakHours} 小时`, { exact: true })).toBeVisible();
    await expect(sRiser.getByText("主升中 · 上升 18 小时", { exact: true })).toBeVisible();
    const [left, top, below] = await Promise.all([sRunning.boundingBox(), sWatch.boundingBox(), sExits.boundingBox()]);
    expect(below!.y).toBeGreaterThanOrEqual(top!.y + top!.height - 1);
    if (viewport.width >= 1440) {
      await expect(scope.locator("[data-wide-compact-bar]")).toBeVisible();
      const sCal = scope.getByRole("region", { name: "事件日历", exact: true });
      const sTemp = scope.getByRole("region", { name: "市场温度", exact: true });
      await expect(sCal.locator("[data-calendar-grid]")).toHaveCount(0);
      const [calBox, tempBox] = await Promise.all([sCal.boundingBox(), sTemp.boundingBox()]);
      expect(calBox!.x + calBox!.width).toBeLessThanOrEqual(left!.x + 1);
      expect(top!.x).toBeGreaterThanOrEqual(left!.x + left!.width - 1);
      expect(Math.abs(top!.y - left!.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(top!.x - below!.x)).toBeLessThanOrEqual(2);
      expect(below!.x + below!.width).toBeLessThanOrEqual(tempBox!.x + 1);
      // Key text, K-line chart, and metrics row visible width & no-clip check at 1440px, plus zero duplicate DOM IDs.
      const symLink = sRunner.locator("a").first();
      const symMetrics = await symLink.evaluate(el => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
      expect(symMetrics.w).toBeGreaterThanOrEqual(45);
      expect(symMetrics.clipped).toBe(false);
      const chartBox = await sRunner.getByRole("img").boundingBox();
      expect(chartBox && chartBox.width).toBeGreaterThanOrEqual(180);
      // Metrics row & text visible width check at 1440px.
      const metricText = sRunner.getByText(/OI 24h/).first();
      const metricMetrics = await metricText.evaluate(el => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
      expect(metricMetrics.w).toBeGreaterThanOrEqual(25);
      expect(metricMetrics.clipped).toBe(false);
      // Compact bar shows 回测/实盘 labels.
      await expect(scope.locator("[data-wide-compact-bar]")).toContainText("回测/实盘");
      const dupIds = await page.evaluate(() => {
        const seen = new Set<string>();
        const dups: string[] = [];
        for (const el of document.querySelectorAll("[id]")) {
          if (seen.has(el.id)) dups.push(el.id);
          seen.add(el.id);
        }
        return dups;
      });
      expect(dupIds).toEqual([]);
      // Cross-breakpoint controlled details state: flow was opened at 1280px and stays open at >=1440px.
      await expect(scope.getByRole("region", { name: "实时异动流", exact: true }).locator("details")).toHaveAttribute("open", "");
    } else if (viewport.width >= 1024) {
      expect(top!.x).toBeGreaterThanOrEqual(left!.x + left!.width - 1);
      expect(Math.abs(top!.y - left!.y)).toBeLessThanOrEqual(2);
    } else {
      expect(top!.y).toBeGreaterThanOrEqual(left!.y + left!.height - 1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  // Off-screen hash anchor /alerts#coin-DUMPUSDT at 1920x360: initially below viewport (scrollY=0), navigating scrolls visible wide card into viewport.
  await page.setViewportSize({ width: 1920, height: 360 });
  await page.goto("/alerts", { waitUntil: "load" });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const anchoredDump = page.locator('[data-wide-layout] [data-symbol="DUMPUSDT"]');
  await expect(anchoredDump).toBeVisible();
  const initialDumpTop = await anchoredDump.evaluate(el => el.getBoundingClientRect().top);
  expect(initialDumpTop).toBeGreaterThan(360);
  await page.goto("/alerts#coin-DUMPUSDT", { waitUntil: "load" });
  await expect(anchoredDump).toBeVisible();
  await expect(anchoredDump).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  // Pre-hydration SSR 1920px check: block client JS bundles so hydration never runs; SSR HTML+CSS must already be 3-column.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.route("**/*.js", route => route.abort());
  await page.goto("/alerts", { waitUntil: "load" });
  const coldRunBox = await page.locator("[data-wide-layout]").getByRole("region", { name: "主升中", exact: true }).boundingBox();
  expect(coldRunBox).toBeTruthy();
  expect(coldRunBox!.y).toBeLessThan(350);
  await expect(page.locator("[data-narrow-layout]")).toBeHidden();
  await page.unroute("**/*.js");
  await page.goto("/alerts", { waitUntil: "load" });
  await page.setViewportSize({ width: 1280, height: 800 });

  // Older snapshots may omit the peak time or encode it as null.
  for (const coin of board.runners.coins) {
    if (coin.symbol === "RUNNERUSDT") delete coin.peakAt;
    if (coin.symbol === "RISERUSDT") coin.peakAt = null;
  }
  await page.route("**/api/market-runners", route => route.fulfill({ json: board }));
  await page.getByRole("button", { name: "刷新行情" }).click();
  await expect(runner.getByText("高点 2.0000", { exact: true })).toBeVisible();
  await expect(riser.getByText("高点 1.9000", { exact: true })).toBeVisible();
  await expect(runner.getByText("见顶迹象", { exact: true })).toBeVisible();
  await expect(riser.getByText("主升中", { exact: true })).toBeVisible();
  for (const card of [runner, riser]) {
    const chart = card.getByRole("img");
    await expect(chart.getByText("起涨", { exact: true })).toBeVisible();
    await expect(chart.getByText("高点", { exact: true })).toHaveCount(0);
  }
  // Verify real /holding [data-position-runner] link for Chinese symbol (牛来USDT) across 390/1440/1920.
  await page.route("**/api/holdings/binance", route => route.fulfill({
    json: {
      success: true,
      snapshot: {
        exchange: "binance", accountMode: "standard", updatedAt: new Date().toISOString(),
        spotBalances: [], warnings: [],
        futuresPositions: [{
          symbol: "牛来USDT", side: "LONG", positionAmt: 100, entryPrice: 1.5, markPrice: 2.0,
          notional: 200, unrealizedProfit: 50, leverage: 5, liquidationPrice: 0.9, marginType: "cross",
        }],
        summary: {
          spotAssetCount: 0, futuresPositionCount: 1, futuresWalletBalance: 1000,
          futuresUnrealizedPnl: 50, futuresMarginBalance: 1050, futuresAvailableBalance: 900,
          futuresLongNotional: 200, futuresShortNotional: 0, futuresGrossNotional: 200, futuresNetNotional: 200,
        },
      },
      equityHistory: [],
    },
  }));
  await page.route("**/api/holdings/monitor", route => route.fulfill({
    json: { success: true, snapshot: { status: "live", positions: [], events: [], updatedAt: null, lastSuccessAt: null, error: null } },
  }));
  for (const width of [390, 1440, 1920]) {
    await page.setViewportSize({ width, height: 320 });
    await page.goto("/alerts", { waitUntil: "load" });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    const scope = page.locator(width >= 1440 ? "[data-wide-layout]" : "[data-narrow-layout]");
    const target = scope.locator('[data-symbol="牛来USDT"]');
    await expect(target).toBeVisible();
    expect(await target.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThan(320);

    await page.goto("/holding", { waitUntil: "load" });
    const runnerLink = page.locator('a[data-position-runner][href*="牛来USDT"], a[data-position-runner][href*="%E7%89%9B%E6%9D%A5USDT"]').first();
    await expect(runnerLink).toBeVisible();
    await runnerLink.click();
    await expect(page).toHaveURL(/\/alerts#coin-/);
    await expect(target).toBeVisible();
    await expect(target).toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  }
  await page.unroute("**/api/holdings/binance");
  await page.unroute("**/api/holdings/monitor");

  await page.getByRole("link", { name: "美股与 ETF", exact: true }).click();
  await expect(page).toHaveURL(/\/alerts\/equities$/);
  expect(errors).toEqual([]);
});
