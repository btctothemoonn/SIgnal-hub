import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    const symbols = ["MRVLUSDT", "MVLLUSDT", "OKLOUSDT", "BEUSDT", "THINUSDT", "SKHYUSDT", "NVDUSDT", "ANTUSDT", "ANUUUSDT", "ANDDUSDT", "STXXUSDT", "AGPUUSDT", "LYTEUSDT"];
    signals.replaceSymbolClasses([
      ...symbols.map(symbol => ({ symbol, underlyingType: "EQUITY", activeUsdtPerpetual: true })),
      { symbol: "SKHYNIXUSDT", underlyingType: "KR_EQUITY", activeUsdtPerpetual: true },
      { symbol: "BTCUSDT", underlyingType: "COIN", activeUsdtPerpetual: true },
    ], now);
    // Holdings: a 2x MRVL contract (folds into MRVL), a Korean stock contract, and a coin that is left out.
    const monitor = new DatabaseSync(join(runtime, "holding-monitor.sqlite"));
    monitor.exec("CREATE TABLE IF NOT EXISTS holding_monitor_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL)");
    monitor.prepare("INSERT OR REPLACE INTO holding_monitor_state VALUES(1,?)").run(JSON.stringify({
      updatedAt: new Date(now).toISOString(),
      positions: [
        { symbol: "MVLLUSDT", side: "LONG", missing: 0 }, { symbol: "SKHYNIXUSDT", side: "LONG", missing: 0 },
        { symbol: "BTCUSDT", side: "SHORT", missing: 0 },
      ],
    }));
    monitor.close();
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
      // The SK hynix ADR (same company as the held SKHYNIX contract) and an unfolded inverse ETF.
      state("SKHYUSDT", 128),
      state("NVDUSDT", 10),
      // Standalone leveraged ETFs (ANUU/ANDD stay on their own row in movers without skewing AI 软件 stats,
      // and gap >= 4% so GapList visibility of direction + multiple is verified across narrow/wide viewports)
      // and STXX (1x Seagate stock on Binance).
      state("ANTUSDT", 100),
      state("ANUUUSDT", 20, { prevClose: 18, open30: 19.8, sessionVolume: 50_000_000 }),
      state("ANDDUSDT", 20, { prevClose: 22, open30: 19.8, sessionVolume: 50_000_000 }),
      state("STXXUSDT", 500),
      // Reclassified normal contracts: AGPU → 云厂商, LYTE → 网络光模块.
      state("AGPUUSDT", 10),
      state("LYTEUSDT", 25),
    ] });
    const quote = (symbol: string, price: number) => ({ symbol, price, pct24h: 0, quoteVolume: 5_000_000, updatedAt: new Date(now).toISOString(), quotedAt: new Date(now).toISOString() });
    store.upsertMarketTickers([
      quote("MRVLUSDT", 92), quote("MVLLUSDT", 42), quote("OKLOUSDT", 105), quote("BEUSDT", 121), quote("THINUSDT", 5),
      quote("SKHYNIXUSDT", 936.01), quote("SKHYUSDT", 128.05), quote("NVDUSDT", 10),
      quote("ANTUSDT", 102), quote("ANUUUSDT", 24.5), quote("ANDDUSDT", 15.5), quote("STXXUSDT", 555),
      quote("AGPUUSDT", 10.6), quote("LYTEUSDT", 26.25),
    ]);
    // PM #34: today's change from the 00:00 SGT open (900 → 936.01 = +4.0%).
    const dayStart = Math.floor((now + 8 * 3_600_000) / 86_400_000) * 86_400_000 - 8 * 3_600_000;
    store.upsertDayOpens([
      { symbol: "SKHYNIXUSDT", dayStartMs: dayStart, open: 900, openTimeMs: dayStart },
      { symbol: "ANTUSDT", dayStartMs: dayStart, open: 100, openTimeMs: dayStart },
      { symbol: "ANUUUSDT", dayStartMs: dayStart, open: 20, openTimeMs: dayStart },
      { symbol: "ANDDUSDT", dayStartMs: dayStart, open: 20, openTimeMs: dayStart },
      { symbol: "STXXUSDT", dayStartMs: dayStart, open: 500, openTimeMs: dayStart },
      { symbol: "AGPUUSDT", dayStartMs: dayStart, open: 10, openTimeMs: dayStart },
      { symbol: "LYTEUSDT", dayStartMs: dayStart, open: 25, openTimeMs: dayStart },
    ]);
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
  await expect(clock).toContainText(market.phase === "open" ? "距收盘" : "常规开盘");
  await expect(clock).toContainText("UTC+8");
  await expect(clock.locator("[data-segment]")).toHaveCount(4);

  // Holdings: strip in the calendar and a tag on the folded MRVL row; the coin position is not shown.
  const calendar = page.getByRole("region", { name: "事件日历", exact: true });
  await expect(calendar).toContainText("UTC+8");
  await expect(calendar.locator("[data-holding]")).toHaveCount(2);
  await expect(calendar.locator('[data-holding="MRVL"]')).toContainText("MVLL 2x 多");
  await expect(calendar.locator('[data-holding="SKHYNIX"]')).toContainText("SK海力士");
  // Each holding card shows the held contract's own price and today's change, not the same-company ADR's.
  await expect(calendar.locator('[data-holding="SKHYNIX"] [data-holding-quote]')).toContainText("936.01");
  await expect(calendar.locator('[data-holding="SKHYNIX"] [data-holding-quote]')).toContainText("+4.0%");
  await expect(calendar).not.toContainText("BTC");
  if (market.phase === "open") {
    // In session, today's gap leads with the live price against the last close until the open+30m bar arrives.
    const gaps = page.getByRole("region", { name: "今日开盘跳空", exact: true });
    await expect(gaps.locator("#equity-gap-MRVLUSDT")).toContainText("-8.0%");
    await expect(page.getByRole("region", { name: "盘外异动" })).toHaveCount(0);
  } else {
    const off = page.getByRole("region", { name: "盘外异动", exact: true });
    const mrvl = off.locator('[data-symbol="MRVLUSDT"]');
    await expect(mrvl).toContainText("-8.0%");
    await expect(mrvl).toContainText("MVLL 2x");
    await expect(mrvl.locator("[data-holding-tag]")).toContainText("持仓 MVLL 2x 多");
    await expect(mrvl.getByRole("img", { name: /MRVL 近 3 个交易日收盘价，现价 92/ })).toBeVisible();
    await expect(off.locator('[data-symbol="MVLLUSDT"], [data-symbol="THINUSDT"]')).toHaveCount(0);
    await expect(page.getByRole("region", { name: "上一交易日开盘跳空", exact: true }).locator('[data-symbol="MRVLUSDT"]')).toContainText("+9.0%");
  }
  const breakdowns = page.getByRole("region", { name: "大涨后破位", exact: true });
  await expect(breakdowns.locator('[data-symbol="OKLOUSDT"]')).toContainText("大涨后破位 · 强");
  await expect(breakdowns.locator('[data-symbol="OKLOUSDT"]')).toContainText("距高点 -25.0%");
  await expect(page.getByRole("region", { name: "强势榜", exact: true })).toContainText("BE");

  const flow = page.getByRole("region", { name: "实时异动流", exact: true });
  await flow.getByText("实时异动流").click();
  await expect(flow.getByRole("link", { name: "查看 MRVL 实时行情" })).toBeVisible();
  await expect(flow.getByRole("link", { name: "查看 MVLL 实时行情" })).toHaveCount(0);

  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/market-equities") && response.ok());
  await page.getByRole("button", { name: "刷新行情" }).click();
  await refreshed;
  for (const viewport of [
    { width: 2560, height: 1200 },
    { width: 1920, height: 1080 },
    { width: 1720, height: 1080 },
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 1024, height: 800 },
    { width: 440, height: 956 },
    { width: 390, height: 844 },
    { width: 360, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const scope = page.locator(viewport.width >= 1440 ? "[data-wide-layout]" : "[data-narrow-layout]");
    const asiaSection = scope.getByRole("region", { name: "亚洲 AI 合约 · 24h", exact: true });
    const asiaPrice = asiaSection.locator('[data-symbol="SKHYNIXUSDT"] [data-asia-price]');
    await expect(asiaPrice).toBeVisible();
    await expect(asiaPrice).toContainText("936.01");
    // Both layouts show the SGT-midnight change, labelled 今日.
    await expect(asiaSection.locator('[data-symbol="SKHYNIXUSDT"]')).toContainText("+4.0%今日");
    // Both day-change lists say at the top when the change starts (SGT midnight).
    await expect(asiaSection.locator("[data-since-header]")).toContainText("00:00");
    const moverSection = scope.getByRole("region", { name: "美股涨跌排行 · 今日", exact: true });
    await expect(moverSection.locator("[data-since-header]")).toContainText("涨跌起算");
    await expect(moverSection.locator('[data-symbol="MRVLUSDT"]')).toBeVisible();
    await expect(moverSection.locator('[data-symbol="SKHYUSDT"]')).toBeVisible();
    // Folded and hidden-unfolded leveraged products never get their own ranking row.
    await expect(moverSection.locator('[data-symbol="NVDUSDT"]')).toHaveCount(0);
    await expect(moverSection.locator('[data-symbol="MVLLUSDT"]')).toHaveCount(0);
    // Standalone leveraged ETFs (ANUU/ANDD) and 1x STXX keep their own ranking rows with real names, prices and dayPct.
    const anuuRow = moverSection.locator('[data-symbol="ANUUUSDT"]');
    await expect(anuuRow).toBeVisible();
    await expect(anuuRow).toContainText("Anthropic 2x · AI 软件");
    await expect(anuuRow).toContainText("24.500");
    await expect(anuuRow).toContainText("+22.5%");
    const anddRow = moverSection.locator('[data-symbol="ANDDUSDT"]');
    await expect(anddRow).toBeVisible();
    await expect(anddRow).toContainText("Anthropic 反向 2x · AI 软件");
    await expect(anddRow).toContainText("15.500");
    await expect(anddRow).toContainText("-22.5%");
    const stxxRow = moverSection.locator('[data-symbol="STXXUSDT"]');
    await expect(stxxRow).toBeVisible();
    await expect(stxxRow).toContainText("希捷 · 硬盘");
    await expect(stxxRow).toContainText("555.00");
    await expect(stxxRow).toContainText("+11.0%");
    await expect(moverSection.locator('[data-symbol="ANTUSDT"]')).not.toContainText("ANUU");
    // AI 软件 category tile reflects ANT (+2.00%, ↑1 ↓0) only, unaffected by ANUU/ANDD; 硬盘 reflects STXX (+11.00%).
    const catRegion = scope.getByRole("region", { name: "分类涨跌", exact: true });
    const aiSoftTile = catRegion.locator("li", { hasText: "AI 软件" });
    await expect(aiSoftTile).toContainText("+2.00%");
    await expect(aiSoftTile).toContainText("↑1 ↓0");
    await expect(aiSoftTile).not.toContainText("ANUU");
    const hddTile = catRegion.locator("li", { hasText: "硬盘" });
    await expect(hddTile).toContainText("+11.00%");
    await expect(hddTile).toContainText("↑1 ↓0");
    // Reclassified contracts show their new categories and count in those category tiles.
    await expect(moverSection.locator('[data-symbol="AGPUUSDT"]')).toContainText("Axe Compute · 云厂商");
    await expect(moverSection.locator('[data-symbol="LYTEUSDT"]')).toContainText("Roundhill 光通信 ETF · 网络光模块");
    const cloudTile = catRegion.locator("li", { hasText: "云厂商" });
    await expect(cloudTile).toContainText("+6.00%");
    await expect(cloudTile).toContainText("↑1 ↓0");
    const opticsTile = catRegion.locator("li", { hasText: "网络光模块" });
    await expect(opticsTile).toContainText("+5.00%");
    await expect(opticsTile).toContainText("↑1 ↓0");

    const categoryBox = await scope.getByRole("region", { name: "分类涨跌", exact: true }).boundingBox();
    const asiaBox = await asiaSection.boundingBox();
    const gapSection = scope.getByRole("region", { name: market.phase === "open" ? "今日开盘跳空" : "上一交易日开盘跳空", exact: true });
    const gapPrice = gapSection.locator('[data-symbol="MRVLUSDT"] [data-gap-price]');
    await expect(gapPrice).toBeVisible();
    await expect(gapPrice).toContainText("92");
    await expect(gapPrice).toContainText("现价");
    await expect(gapSection.locator('[data-symbol="MRVLUSDT"] [data-gap-ref]')).toContainText("开盘30分");
    // In GapList, ANUU/ANDD direction and multiple must remain fully visible without horizontal clipping at 360/390/1720px+.
    for (const [sym, needle] of [["ANUUUSDT", "2x"], ["ANDDUSDT", "反向 2x"]] as const) {
      const tag = gapSection.locator(`[data-symbol="${sym}"] [data-category-tag]`);
      await expect(tag).toBeVisible();
      await expect(tag).toContainText(needle);
      const visibility = await tag.evaluate((el, text) => {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const node = el.firstChild;
        const full = el.textContent ?? "";
        const idx = full.indexOf(text);
        let needleVisible = false;
        if (node && node.nodeType === Node.TEXT_NODE && idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + text.length);
          const rects = [...range.getClientRects()];
          needleVisible = rects.length > 0 && rects.every(r => r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.bottom <= box.bottom + 1);
        }
        return {
          clipped: el.scrollWidth > el.clientWidth + 1,
          ellipsis: style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap",
          needleVisible,
        };
      }, needle);
      expect(visibility.clipped, `${sym} clipped at ${viewport.width}px`).toBe(false);
      expect(visibility.ellipsis, `${sym} nowrap-ellipsis at ${viewport.width}px`).toBe(false);
      expect(visibility.needleVisible, `${sym} "${needle}" visible at ${viewport.width}px`).toBe(true);
    }
    const gapBox = await gapSection.boundingBox();
    const calBox = await scope.getByRole("region", { name: "事件日历", exact: true }).boundingBox();
    expect(categoryBox && asiaBox && gapBox && calBox).toBeTruthy();

    if (viewport.width >= 1440) {
      const compactBar = scope.locator("[data-wide-compact-bar]");
      await expect(compactBar).toBeVisible();
      await expect(compactBar).toContainText(/距/);
      await expect(scope.locator("[data-wide-holdings]")).toBeVisible();
      const wideCal = scope.getByRole("region", { name: "事件日历", exact: true });
      await expect(wideCal.locator("[data-calendar-grid]")).toHaveCount(0);
      await expect(wideCal.locator("[data-holdings-strip]")).toHaveCount(0);
      // US ranking | gaps | Asia (rightmost) in one row from 1720px; below that Asia drops under the other two.
      const moverBox = await scope.getByRole("region", { name: "美股涨跌排行 · 今日", exact: true }).boundingBox();
      expect(moverBox).toBeTruthy();
      expect(calBox!.x + calBox!.width).toBeLessThanOrEqual(moverBox!.x + 1);
      expect(moverBox!.x + moverBox!.width).toBeLessThanOrEqual(gapBox!.x + 1);
      expect(Math.abs(moverBox!.y - gapBox!.y)).toBeLessThanOrEqual(2);
      if (viewport.width >= 1720) {
        expect(gapBox!.x + gapBox!.width).toBeLessThanOrEqual(asiaBox!.x + 1);
        expect(Math.abs(asiaBox!.y - gapBox!.y)).toBeLessThanOrEqual(2);
      } else {
        expect(asiaBox!.y).toBeGreaterThanOrEqual(Math.max(moverBox!.y + moverBox!.height, gapBox!.y + gapBox!.height) - 1);
      }
      expect(Math.max(gapBox!.x + gapBox!.width, asiaBox!.x + asiaBox!.width)).toBeLessThanOrEqual(categoryBox!.x + 1);
      const catItemBoxes = await scope.getByRole("region", { name: "分类涨跌", exact: true }).locator("li").evaluateAll(items => items.map(el => el.getBoundingClientRect().width));
      for (const w of catItemBoxes) expect(w).toBeGreaterThanOrEqual(230);
      // 1440px Asia symbol link, off-hours symbol link, and gap reference line must not be clipped.
      const symLink = asiaSection.locator('[data-symbol="SKHYNIXUSDT"] a').first();
      const symMetrics = await symLink.evaluate(el => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
      expect(symMetrics.w).toBeGreaterThanOrEqual(50);
      expect(symMetrics.clipped).toBe(false);
      const gapRefMetrics = await gapSection.locator('[data-symbol="MRVLUSDT"] [data-gap-ref]').evaluate(el => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
      expect(gapRefMetrics.w).toBeGreaterThanOrEqual(140);
      expect(gapRefMetrics.clipped).toBe(false);
      if (market.phase !== "open") {
        const offLink = scope.getByRole("region", { name: "盘外异动", exact: true }).locator('[data-symbol="MRVLUSDT"] a').first();
        const offMetrics = await offLink.evaluate(el => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
        expect(offMetrics.w).toBeGreaterThanOrEqual(35);
        expect(offMetrics.clipped).toBe(false);
      }
      // No duplicate DOM ids on the page.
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
    } else {
      const firstUsSection = scope.getByRole("region", { name: market.phase === "open" ? "今日开盘跳空" : "盘外异动", exact: true });
      const usBox = await firstUsSection.boundingBox();
      expect(usBox).toBeTruthy();
      expect(asiaBox!.y).toBeGreaterThanOrEqual(categoryBox!.y + categoryBox!.height - 1);
      expect(asiaBox!.y + asiaBox!.height).toBeLessThanOrEqual(usBox!.y + 1);
      await expect(scope.getByRole("region", { name: "强势榜", exact: true }).locator("details")).toHaveCount(0);
    }
  }
  // Pre-hydration SSR 1920px check: block client JS bundles so hydration never runs; SSR HTML+CSS must already be 3-column.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.route("**/*.js", route => route.abort());
  await page.goto("/alerts/equities", { waitUntil: "load" });
  const coldAsiaBox = await page.locator("[data-wide-layout]").getByRole("region", { name: "亚洲 AI 合约 · 24h", exact: true }).boundingBox();
  expect(coldAsiaBox).toBeTruthy();
  expect(coldAsiaBox!.y).toBeLessThan(500);
  await expect(page.locator("[data-narrow-layout]")).toBeHidden();
  await page.unroute("**/*.js");
  expect(errors).toEqual([]);
});
