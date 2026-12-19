import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { join } from "node:path";
import { normalizeEqnNews } from "../src/lib/eqn-news-core";
import { resolveEqnAsset } from "../src/lib/eqn-news-market";
import { openMarketAlertsStore } from "../src/lib/market-alerts-store";
import { usMarketState } from "../src/lib/us-market-calendar";
import { marketSignalsDbPath, openMarketSignalsStore } from "../src/lib/market-signals";
import type { NewsFeed, NewsMarket, TradeStatus } from "../src/lib/news-terminal-types";

const now = Date.now();
const feed: NewsFeed = {
  items: [{
    id: "fixture-news-1", no: 1001, publishedAt: now - 60_000, receivedAt: now,
    channels: ["main", "binance"], kind: "listing", source: "binance_listing", sourceName: "币安公告",
    title: "币安新增 SOL 永续合约交易支持", original: "Binance announces new SOL perpetual trading support",
    url: "https://www.binance.com/en/support/announcement", images: [],
    coins: [{ symbol: "SOL", assetId: "solana", marketCapAtPublish: 70_000_000_000 }],
    digest: ["永续合约交易开放", "请关注资金费率变化"], score: 85,
  }], nextCursor: null,
  status: { enabled: true, connected: true, updatedAt: now, lastMessageAt: now, error: null },
};
const status: TradeStatus = {
  enabled: true, mode: "live", unlocked: false, unlockExpiresAt: null, csrfToken: "fixture-csrf",
  accounts: ["binance", "hyperliquid"].map(venue => ({
    venue: venue as "binance" | "hyperliquid", configured: true, connected: true,
    availableBalance: 500, equity: 550,
    positions: [{ symbol: "SOL", side: "long", size: 1, notional: 150, entryPrice: 145, markPrice: 150, unrealizedPnl: 5, liquidationPrice: 110, leverage: 3 }],
    orders: [], error: null, updatedAt: now,
  })),
  limits: { maxOrderNotional: 500, maxSymbolNotional: 1000, maxTotalNotional: 3000, maxLeverage: 5, maxDailyLoss: 200, slippagePct: 1 },
  logs: [], error: null,
};

async function setup(page: Page, options: {
  statsGate?: Promise<void>;
  onSocket?: (socket: WebSocketRoute) => void;
  tradeStatus?: TradeStatus;
  equityStory?: NewsFeed["items"][number];
  markets?: Record<string, Partial<NewsMarket>>;
  /** Exchange contract lists: the market mock then resolves symbols with the production resolver. */
  metadata?: Partial<Record<"binance" | "hyperliquid", unknown[]>>;
} = {}) {
  const items = options.equityStory ? [options.equityStory] : feed.items;
  let unlocked = false;
  const orders: Record<string, unknown>[] = [];
  let blocked: string[] = [];
  await page.routeWebSocket(/wss:\/\//, (socket) => { options.onSocket?.(socket); });
  await page.route("**/api/eqn-news**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/stream")) {
      await route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
      return;
    }
    if (url.pathname.endsWith("/sources")) {
      if (route.request().method() === "PUT") blocked = route.request().postDataJSON().blocked.map((value: string) => value.toLowerCase());
      const sources = [["binance_listing", "币安公告", 12], ["Price Monitor", "Price Monitor", 2166]].map(([source, name, count]) => ({ source, name, count, count24h: 3, lastAt: now, blocked: blocked.includes(String(source).toLowerCase()) }));
      await route.fulfill({ json: { sources, blocked } });
      return;
    }
    if (url.pathname.endsWith("/market")) {
      if (url.searchParams.get("view") === "stats") await options.statsGate;
      const symbol = url.searchParams.get("symbol") || "BTC";
      const venue = url.searchParams.get("venue") || "binance";
      if (symbol === "SOL") expect(url.searchParams.get("assetId")).toBe("solana");
      const candles = Array.from({ length: 100 }, (_, index) => {
        const open = 145 + Math.sin(index / 5) * 4 + index / 20;
        return { time: Math.floor(now / 300_000) * 300 - (99 - index) * 300, open, high: open + 1.5, low: open - 1.4, close: open + Math.sin(index) * .7, volume: 100 + index };
      });
      const view = url.searchParams.get("view");
      const market: NewsMarket = { symbol, pair: venue === "binance" ? `${symbol}USDT` : symbol, venue: venue as "binance" | "hyperliquid", tradable: !options.equityStory, price: 150, change24h: view === "chart" ? null : 4.2, changeDayStartMs: view === "chart" ? null : Math.floor((Date.now() + 8 * 3_600_000) / 86_400_000) * 86_400_000 - 8 * 3_600_000, marketCap: view === "chart" ? null : 70e9, fdv: view === "chart" ? null : 80e9, volume24h: view === "chart" ? null : 4e9, fundingRate: view === "chart" ? null : .0001, openInterest: view === "chart" ? null : 5e8, candles: view === "stats" ? [] : candles, fetchedAt: Date.now(), error: null };
      const rows = options.metadata?.[venue as "binance" | "hyperliquid"];
      if (rows) {
        const asset = resolveEqnAsset(symbol, venue as "binance" | "hyperliquid", rows);
        Object.assign(market, asset
          ? { symbol: asset.symbol, pair: asset.pair, tradable: asset.tradable, alternatives: asset.alternatives }
          : { pair: null, tradable: false, candles: [], price: null, error: `暂无 ${symbol} 合约行情` });
      }
      await route.fulfill({ json: { ...market, ...options.markets?.[`${venue}:${symbol}`] } });
      return;
    }
    if (url.pathname.endsWith(items[0].id)) {
      await route.fulfill({ json: { item: items[0], relatedNews: items, reactions: [{ minutes: 1, change: 1.5 }, { minutes: 5, change: null }], signals: [{ title: "SOL 暴涨预警", occurredAt: new Date(now).toISOString(), url: "/alerts" }] } });
      return;
    }
    await route.fulfill({ json: { ...feed, items: items.filter(item => !blocked.includes(item.source.toLowerCase())) } });
  });
  await page.route("**/api/trade/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("status")) { await route.fulfill({ json: { ...(options.tradeStatus ?? status), unlocked, unlockExpiresAt: unlocked ? now + 48 * 3600000 : null } }); return; }
    expect(request.headers()["x-csrf-token"]).toBe("fixture-csrf");
    if (path.endsWith("unlock")) { unlocked = true; await route.fulfill({ json: { success: true } }); return; }
    if (path.endsWith("lock")) unlocked = false;
    if (path.endsWith("order")) orders.push(request.postDataJSON());
    await route.fulfill({ json: { success: true } });
  });
  await page.goto("/login?next=%2Fnews");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/news$/);
  return orders;
}

for (const [width, height] of [[1600, 1000], [390, 844]]) {
  test(`trade expiry survives reload and clears on lock at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const orders = await setup(page);
    const form = page.locator("[data-news-trade-form]");
    if (width < 768) await page.goto("/news?symbol=BTC");
    await expect(form).toBeVisible();
    const pin = form.getByLabel("交易 PIN", { exact: true });
    await pin.scrollIntoViewIfNeeded();
    await expect(pin).toBeInViewport({ ratio: 1 });
    await pin.fill("123456");
    await form.getByRole("button", { name: "解锁", exact: true }).click();
    const expires = new Date(now + 48 * 3600000);
    const display = new Date(expires.getTime() + 8 * 3600000).toISOString().slice(5, 16).replace("T", " ");
    await expect(form.locator("time")).toHaveText(`解锁至 ${display}`);
    await page.reload();
    await expect(form.locator("time")).toHaveAttribute("datetime", expires.toISOString());
    await expect(form.getByLabel("交易 PIN", { exact: true })).toHaveCount(0);
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await form.locator("time").evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(form.locator("time")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`trade-expiry-${width}.png`) });
    await form.getByRole("button", { name: "锁定", exact: true }).click();
    await expect(form.locator("time")).toHaveCount(0);
    await expect(form.getByLabel("交易 PIN", { exact: true })).toBeVisible();
    expect(orders).toEqual([]);
  });
}

test("Tradfin hashtags open the ARM and ANT charts from the same news card", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const equityStory = normalizeEqnNews({
    no: 1002, time: now, source: "Tradfin", channels: ["tradfi"], coins: [],
    zh: "*Arm与Anthropic达成合作，共同推进物理AI的模型硬件标准 #ARM • #ANT",
  }, "mcp")!;
  const orders = await setup(page, { equityStory });
  for (const symbol of ["ARM", "ANT"]) {
    await page.getByTitle(`查看 ${symbol} 行情`, { exact: true }).click();
    await expect(page.getByText(`Price · ${symbol}USDT`)).toBeVisible();
    await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  }
  expect(orders).toEqual([]);
});

test("a locked position opens its chart on desktop and mobile without trading", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const orders = await setup(page, { tradeStatus: {
    ...status,
    accounts: status.accounts.map(account => ({
      ...account,
      positions: account.positions.map(p => ({ ...p, symbol: "BARD", leverage: 1 })),
    })),
  } });
  const search = page.getByRole("textbox", { name: "行情币种" });
  await search.fill("PNUT");
  await search.press("Enter");
  await expect(page.getByText("Price · PNUTUSDT")).toBeVisible();
  const interval = page.getByRole("button", { name: "15m", exact: true });
  await interval.click();
  const positions = page.locator("[data-news-positions]");
  await expect(positions.getByRole("button", { name: "平仓", exact: true })).toBeDisabled();
  const chart = positions.getByRole("button", { name: /BARD.*K 线/ });
  await chart.getByText("多 1×").click();
  await expect(search).toHaveValue("BARD");
  await expect(page.getByText("Price · BARDUSDT")).toBeVisible();
  await expect(interval).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 700 });
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(search).toHaveValue("SOL");
  await chart.getByText("BARD").click();
  await expect(search).toHaveValue("BARD");
  await expect(page.getByText("Price · BARDUSDT")).toBeVisible();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeInViewport();
  await expect(page.locator("[data-news-chart-reactions]")).toHaveCount(0);
  expect(orders).toHaveLength(0);
});

test("position chart keyboard navigation cancels a pending close and keeps the venue", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const orders = await setup(page, { tradeStatus: {
    ...status,
    accounts: status.accounts.map(account => ({
      ...account,
      positions: account.positions.map(p => ({ ...p, symbol: "kPEPE", side: "short" as const })),
    })),
  } });
  const venue = page.getByRole("combobox", { name: "交易账户" });
  await venue.selectOption("hyperliquid");
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  const positions = page.locator("[data-news-positions]");
  const close = positions.getByRole("button", { name: "平仓", exact: true });
  await close.click();
  await expect(positions.getByText("确认平仓")).toBeVisible();
  await positions.getByRole("button", { name: /kPEPE.*K 线/ }).press("Enter");
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("PEPE");
  await expect(venue).toHaveValue("hyperliquid");
  await expect(close).toBeEnabled();
  await expect(page.getByText(/5 秒内再次点击确认平仓/)).toHaveCount(0);
  expect(orders).toHaveLength(0);
});

test("news amount shortcuts split the order cap and clear pending confirmation", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const orders = await setup(page, { tradeStatus: {
    ...status,
    accounts: status.accounts.map(account => ({ ...account, availableBalance: 4303.81 })),
    limits: { ...status.limits, maxOrderNotional: 20 },
  } });
  const form = page.locator("[data-news-trade-form]");
  await form.getByLabel("杠杆").selectOption("5");
  await form.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await form.getByRole("button", { name: "解锁", exact: true }).click();
  await expect(form.getByText("已解锁")).toBeVisible();
  const amount = form.getByLabel("下单名义价值");
  const buy = form.getByRole("button", { name: "开多", exact: true });
  await expect(form.getByText("已超出单笔上限 20 USDT")).toBeVisible();
  await expect(buy).toBeDisabled();
  const shortcuts = form.getByRole("group", { name: "按单笔可用额度快选" });
  await expect(shortcuts.getByRole("button")).toHaveCount(4);
  for (const value of [5, 10, 15, 20]) {
    const button = shortcuts.getByRole("button").filter({ hasText: `${value * 5}%` });
    await button.click();
    await expect(amount).toHaveValue(String(value));
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(shortcuts.locator('[aria-pressed="true"]')).toHaveCount(1);
  }
  await expect(form.getByText("单笔上限 20 USDT", { exact: true })).toBeVisible();
  await form.screenshot({ path: testInfo.outputPath("order-cap.png") });
  await buy.click();
  await expect(form.getByText("确认开多")).toBeVisible();
  await shortcuts.getByText("50%").click();
  await expect(buy).toBeEnabled();
  await amount.fill("0");
  await expect(form.getByText("请输入大于 0 的金额")).toBeVisible();
  await expect(buy).toBeDisabled();
  await amount.fill("21");
  await expect(buy).toBeDisabled();
  await expect(form.getByRole("button", { name: "开空", exact: true })).toBeDisabled();
  expect(orders).toHaveLength(0);
});

test("TradFi commodity aliases and Han-named Binance contracts submit their exchange symbols", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const contract = (base: string, contractType = "TRADIFI_PERPETUAL", marginAsset = "USDT") =>
    ({ symbol: `${base}USDT`, baseAsset: base, quoteAsset: "USDT", marginAsset, status: "TRADING", contractType });
  const orders = await setup(page, { metadata: { binance: [
    contract("BTC", "PERPETUAL"), contract("SOL", "PERPETUAL"), contract("XAU"), contract("NVDA"),
    contract("龙虾", "PERPETUAL"), contract("PREIPO", "PERPETUAL", "USDC"),
  ] } });
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  const search = page.getByRole("textbox", { name: "行情币种" });
  for (const [input, symbol] of [["黄金", "XAU"], ["nvda", "NVDA"], ["龙虾", "龙虾"]]) {
    await search.fill(input);
    await search.press("Enter");
    await expect(search).toHaveValue(input.toUpperCase());
    const openShort = page.getByRole("button", { name: "开空", exact: true });
    await expect(openShort).toBeEnabled();
    await openShort.click();
    await page.getByRole("button", { name: "确认开空", exact: true }).click();
    await expect.poll(() => orders.length).toBeGreaterThan(0);
    expect(orders.at(-1)).toMatchObject({ venue: "binance", symbol, side: "sell" });
    orders.length = 0;
  }
  await search.fill("PREIPO");
  await search.press("Enter");
  await expect(page.getByText("此合约暂仅支持看盘")).toBeVisible();
  await expect(page.getByRole("button", { name: "开空", exact: true })).toBeDisabled();
  expect(orders).toHaveLength(0);
});

test("Hyperliquid xyz equity and commodity contracts trade and open their charts from positions", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const xyzStatus: TradeStatus = { ...status, accounts: status.accounts.map(account => account.venue === "hyperliquid"
    ? { ...account, positions: [{ symbol: "xyz:GOLD", side: "long", size: .05, notional: 215, entryPrice: 4200, markPrice: 4300, unrealizedPnl: 5, liquidationPrice: 3000, leverage: 5 }] }
    : account) };
  const orders = await setup(page, { tradeStatus: xyzStatus, metadata: { hyperliquid: [
    { name: "BTC" }, { name: "SOL" }, { name: "xyz:NVDA" }, { name: "xyz:CL" }, { name: "xyz:GOLD" },
  ] } });
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  await page.getByRole("combobox", { name: "交易账户" }).selectOption("hyperliquid");
  const search = page.getByRole("textbox", { name: "行情币种" });
  for (const [input, symbol] of [["NVDA", "xyz:NVDA"], ["原油", "xyz:CL"]]) {
    await search.fill(input);
    await search.press("Enter");
    const openLong = page.getByRole("button", { name: "开多", exact: true });
    await expect(openLong).toBeEnabled();
    await openLong.click();
    await page.getByRole("button", { name: "确认开多", exact: true }).click();
    await expect.poll(() => orders.length).toBeGreaterThan(0);
    expect(orders.at(-1)).toMatchObject({ venue: "hyperliquid", symbol, side: "buy" });
    orders.length = 0;
  }
  await page.getByTitle("查看 xyz:GOLD K 线", { exact: true }).click();
  await expect(search).toHaveValue("xyz:GOLD");
  await expect(page.getByRole("button", { name: "开多", exact: true })).toBeEnabled();
});

test("Hyperliquid xyz:STX never trades as the same-named STX coin", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const stockStatus: TradeStatus = { ...status, accounts: status.accounts.map(account => account.venue === "hyperliquid"
    ? { ...account, positions: [{ symbol: "xyz:STX", side: "long", size: 1, notional: 30, entryPrice: 30, markPrice: 30, unrealizedPnl: 0, liquidationPrice: 10, leverage: 3 }] }
    : account) };
  const orders = await setup(page, { tradeStatus: stockStatus, metadata: { hyperliquid: [{ name: "BTC" }, { name: "SOL" }, { name: "STX" }, { name: "xyz:STX" }] } });
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  await page.getByRole("combobox", { name: "交易账户" }).selectOption("hyperliquid");
  const search = page.getByRole("textbox", { name: "行情币种" });
  const openLong = page.getByRole("button", { name: "开多", exact: true });
  const buyOnce = async (symbol: string) => {
    await expect(openLong).toBeEnabled();
    await openLong.click();
    await page.getByRole("button", { name: "确认开多", exact: true }).click();
    await expect.poll(() => orders.length).toBeGreaterThan(0);
    expect(orders.at(-1)).toMatchObject({ venue: "hyperliquid", symbol, side: "buy" });
    orders.length = 0;
  };
  // Position jump keeps the dex prefix.
  await page.getByTitle("查看 xyz:STX K 线", { exact: true }).click();
  await expect(search).toHaveValue("xyz:STX");
  await buyOnce("xyz:STX");
  // A bare name opens the coin and offers the stock; the button switches.
  await search.fill("stx");
  await search.press("Enter");
  await expect(search).toHaveValue("STX");
  await buyOnce("STX");
  await page.getByRole("button", { name: "同名合约 xyz:STX", exact: true }).click();
  await expect(search).toHaveValue("xyz:STX");
  await buyOnce("xyz:STX");
  // Typed lowercase prefix works too, and the stock offers the coin back.
  await search.fill("xyz:stx");
  await search.press("Enter");
  await expect(search).toHaveValue("xyz:STX");
  await expect(page.getByRole("button", { name: "同名合约 STX", exact: true })).toBeVisible();
  await buyOnce("xyz:STX");
});

test("news desktop links story to chart, verifies nonblank canvas, and submits one confirmed order", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1600, height: 1000 });
  const orders = await setup(page);
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("SOL");
  const chart = page.locator("[data-news-chart]");
  await expect(chart.locator("canvas").first()).toBeVisible();
  const theme = page.getByRole("button", { name: /^切换主题/ });
  const palettes = [
    { name: "dark", up: [74, 222, 128], down: [248, 113, 113] },
    { name: "light", up: [21, 128, 61], down: [220, 38, 38] },
  ];
  for (const palette of palettes) {
    if (palette.name === "light") await theme.click();
    await expect.poll(async () => {
      expect(errors).toEqual([]);
      return chart.locator("canvas").evaluateAll((canvases, { up, down }) =>
        canvases.some(canvas => {
          const chartCanvas = canvas as HTMLCanvasElement;
          const context = chartCanvas.getContext("2d");
          if (!context) return false;
          const pixels = context.getImageData(0, 0, chartCanvas.width, chartCanvas.height).data;
          let upPixels = 0;
          let downPixels = 0;
          for (let index = 0; index < pixels.length; index += 4) {
            if (pixels[index + 3] < 240) continue;
            const red = pixels[index], green = pixels[index + 1], blue = pixels[index + 2];
            if (red === up[0] && green === up[1] && blue === up[2]) upPixels++;
            if (red === down[0] && green === down[1] && blue === down[2]) downPixels++;
          }
          return upPixels > 100 && downPixels > 100;
        }), palette);
    }, { message: "Chart candles use the " + palette.name + " theme colors" }).toBe(true);
  }
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  const openLong = page.getByRole("button", { name: "开多", exact: true });
  await expect(openLong).toBeEnabled();
  await openLong.click();
  expect(orders).toHaveLength(0);
  await page.getByRole("button", { name: "确认开多", exact: true }).click();
  await expect.poll(() => orders.length).toBe(1);
  expect(orders[0]).toMatchObject({ venue: "binance", symbol: "SOL", notional: 200, leverage: 3, type: "market", side: "buy" });
  expect(orders[0].clientOrderId).toMatch(/^[a-f0-9]{32}$/);
  await page.getByRole("combobox", { name: "交易账户" }).selectOption("hyperliquid");
  await expect(page.getByRole("combobox", { name: "交易账户" })).toHaveValue("hyperliquid");
  await expect(page.locator("[data-news-terminal]")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("news-desktop.png"), fullPage: true });
  expect(errors).toEqual([]);
});

test("news mobile fits viewport and opens and closes the trading detail sheet", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("news-mobile-feed.png"), fullPage: true });
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.getByRole("button", { name: "返回新闻列表" })).toBeVisible();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  const form = page.locator("[data-news-trade-form]");
  await form.getByRole("button", { name: "50", exact: true }).click();
  await expect(form.getByLabel("下单名义价值")).toHaveValue("50");
  await form.getByText("100%", { exact: true }).click();
  await expect(form.getByLabel("下单名义价值")).toHaveValue("500");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("news-mobile-trade.png"), fullPage: true });
  const mobileNav = page.getByRole("navigation", { name: "Mobile primary navigation" });
  await expect(mobileNav.getByRole("link")).toHaveCount(8);
  await expect(mobileNav.locator('a[href="/news"]')).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "返回新闻列表" }).click();
  await expect(page.getByRole("button", { name: feed.items[0].title, exact: true })).toBeVisible();
});

test("a sharp crypto crash and a separate equity board open the chosen Binance market on mobile", async ({ page }) => {
  const runtimeDir = process.env.SIGNAL_E2E_RUNTIME_DIR!;
  const market = openMarketAlertsStore(join(runtimeDir, "market.sqlite"));
  const signals = openMarketSignalsStore(marketSignalsDbPath({ SIGNAL_HUB_RUNTIME_DIR: runtimeDir }));
  try {
    const observed = Date.now();
    signals.replaceSymbolClasses([
      { symbol: "DOGEUSDT", underlyingType: "COIN", activeUsdtPerpetual: true },
      { symbol: "AAOIUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true },
      { symbol: "NVDAUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true },
      { symbol: "XAUUSDT", underlyingType: "COMMODITY", activeUsdtPerpetual: true },
    ], observed);
    const minute = Math.floor(observed / 60_000) * 60_000;
    const boundary = Math.floor(minute / 300_000) * 300_000;
    const minuteCount = 240 + (minute - boundary) / 60_000;
    market.recordCardMinutes(Array.from({ length: minuteCount }, (_, i) => ({
      symbol: "AAOIUSDT", at: minute - (minuteCount - i) * 60_000,
      open: 43, high: 44, low: 42, close: 43.5, quoteVolume: 50_000, observeVolume: false,
    })), observed);
    // AAOI last closed at 40 and trades at 43.5: +8.75% off-hours, or today's gap while in session.
    const lastClosed = usMarketState(observed).lastClosed;
    signals.writeEquitySnapshot({ hourMs: observed, computedAt: new Date(observed).toISOString(), lastSession: lastClosed.key, symbols: [{
      symbol: "AAOIUSDT", lastSession: lastClosed.key, lastClose: 40, prevClose: 37, open30: 41, liveOpen30: null,
      sessionVolume: 5_000_000, offVolume: 3_000_000, spark: [36, 37, 38, 37, 40],
    }] });
    market.upsertMarketTickers([{ symbol: "AAOIUSDT", price: 43.5, pct24h: 8, quoteVolume: 5_000_000, updatedAt: new Date(observed).toISOString() }]);
    for (const symbol of ["DOGEUSDT", "AAOIUSDT", "XAUUSDT"]) {
      market.insertMarketAlertEvent({
        id: "deep-link-" + symbol, symbol, type: "volatility", side: "SHORT", level: 2,
        stage: "暴跌升级", trigger: "A趋势·实时", source: "ws", price: 1, changePct: -12,
        volumeRatio: 5, score: null, metrics: { strengthPct: 12 }, reasons: [], occurredAt: new Date(observed).toISOString(),
      });
    }
  } finally {
    signals.close();
    market.close();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const orders = await setup(page);
  await page.evaluate(() => localStorage.setItem("signal-hub:news-terminal:v1", JSON.stringify({ symbol: "ETH", venue: "hyperliquid" })));
  await page.goto("/alerts");
  // The crypto board lists minute alerts in its collapsed flow; equities and commodities stay off it.
  const flow = page.getByRole("region", { name: "实时异动流", exact: true });
  await flow.getByText("实时异动流").click();
  await expect(flow.getByRole("link", { name: /查看 (AAOI|XAU) 实时行情/ })).toHaveCount(0);
  const symbolLink = flow.getByRole("link", { name: "查看 DOGE 实时行情" });
  await expect(symbolLink).toHaveAttribute("href", "/news?symbol=DOGEUSDT");
  await symbolLink.click();
  await expect(page).toHaveURL(/\/news\?symbol=DOGEUSDT$/);
  await expect(page.getByRole("button", { name: "返回新闻列表" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("DOGE");
  await expect(page.getByRole("combobox", { name: "交易账户" })).toHaveValue("binance");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  await page.goto("/alerts");
  await page.getByRole("link", { name: "美股与 ETF", exact: true }).click();
  await expect(page).toHaveURL(/\/alerts\/equities$/);
  await expect(page.getByRole("link", { name: "美股与 ETF" })).toHaveAttribute("aria-current", "page");
  // The equities board leads with off-hours moves while the US market is closed and with today's gaps in session.
  const phase = usMarketState(Date.now()).phase;
  const lead = page.getByRole("region", { name: phase === "open" ? "今日开盘跳空" : "盘外异动", exact: true });
  const aaoi = lead.getByRole("link", { name: "查看 AAOI 实时行情" });
  await expect(aaoi).toHaveAttribute("href", "/news?symbol=AAOIUSDT");
  await expect(page.locator("#equity-DOGEUSDT, #equity-XAUUSDT")).toHaveCount(0);
  expect((await page.request.get("/api/market-signals?market=equities")).status()).toBe(404);
  await aaoi.click();
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("AAOI");
  await expect(page.getByRole("combobox", { name: "交易账户" })).toHaveValue("binance");
  expect(orders).toHaveLength(0);
});

test("news and trading data require website login", async ({ request }) => {
  const news = await request.get("/api/eqn-news");
  const sources = await request.get("/api/eqn-news/sources");
  const trade = await request.get("/api/trade/status");
  expect(news.status()).toBe(401);
  expect(sources.status()).toBe(401);
  expect(trade.status()).toBe(401);
});

test("news sources can be blocked and restored from settings", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  await page.getByRole("button", { name: "显示与交易设置" }).click();
  const manager = page.getByRole("region", { name: "新闻来源接入" });
  await expect(manager.getByText("2 接入 · 0 屏蔽")).toBeVisible();
  const binance = manager.getByLabel("屏蔽 币安公告");
  await binance.uncheck();
  await expect(manager.getByText("1 接入 · 1 屏蔽")).toBeVisible();
  await expect(page.getByRole("button", { name: feed.items[0].title, exact: true })).toHaveCount(0);
  await expect(page.getByLabel("新闻来源", { exact: true }).locator("option", { hasText: "币安公告" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("news-source-manager.png") });
  await manager.getByLabel("接入 币安公告").check();
  await expect(page.getByRole("button", { name: feed.items[0].title, exact: true })).toBeVisible();
});

test("reopened chart renders the last cached candles while a slow refresh is pending", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  await page.route("**/api/eqn-news/market?*", async route => {
    await new Promise(resolve => setTimeout(resolve, 6_000));
    await route.fallback();
  });
  await page.reload();
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible({ timeout: 2_000 });
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  await expect(page.getByRole("button", { name: "开多", exact: true })).toBeDisabled();
});

test("failed market refresh disables opening with retained chart data", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const orders = await setup(page);
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await page.getByLabel("交易 PIN", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  const openLong = page.getByRole("button", { name: "开多", exact: true });
  await expect(openLong).toBeEnabled();
  await page.route("**/api/eqn-news/market?*", route => route.fulfill({
    status: 503, json: { error: "测试行情暂不可用" },
  }));
  await page.getByRole("button", { name: "刷新新闻与行情" }).click();
  await expect(page.getByText("测试行情暂不可用")).toBeVisible();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  await expect(openLong).toBeDisabled();
  expect(orders).toHaveLength(0);
});

test("chart renders before slow display statistics and keeps its candles when they arrive", async ({ page }) => {
  let release!: () => void;
  const statsGate = new Promise<void>(resolve => { release = resolve; });
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page, { statsGate });
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("SOL");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible({ timeout: 2_000 });
  await expect(page.locator("[data-news-market-status]")).toHaveText("轮询");
  release();
  await expect(page.getByText("FDV", { exact: false }).first()).toContainText("80B");
  // PM #34: the stats' today change (with its SGT day) reaches the page as a number, not --.
  await expect(page.locator("[data-news-today-change]")).toHaveText("+4.20%");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
});

test("hover preloads one chart and selecting it reuses the same request", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/eqn-news/market") && url.searchParams.get("symbol") === "SOL" && url.searchParams.get("view") === "chart") requests.push(url.href);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  const coin = page.getByTitle("查看 SOL 行情", { exact: true });
  await coin.hover();
  await expect.poll(() => requests.length).toBe(1);
  await coin.click();
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("SOL");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  expect(requests).toHaveLength(1);
});

test("live candles update price, reconnect fills history, and switching coin closes the old socket", async ({ page }) => {
  await page.clock.install();
  const sockets: WebSocketRoute[] = [];
  let solCharts = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/eqn-news/market") && url.searchParams.get("symbol") === "SOL" && url.searchParams.get("view") === "chart") solCharts++;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page, { onSocket: socket => sockets.push(socket) });
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect.poll(() => sockets.filter(socket => socket.url().includes("solusdt")).length).toBe(1);
  const send = (socket: WebSocketRoute, price: string) => socket.send(JSON.stringify({ e: "kline", E: Date.now(), s: "SOLUSDT", k: { s: "SOLUSDT", i: "5m", t: Math.floor(Date.now() / 300_000) * 300_000, o: "150", h: "170", l: "149", c: price, v: "200" } }));
  const first = sockets.find(socket => socket.url().includes("solusdt"))!;
  send(first, "160");
  await expect(page.locator("[data-news-market-status]")).toHaveText("实时");
  await expect(page.getByTitle("查看 SOL 行情", { exact: true })).toContainText("160");
  const before = solCharts;
  await page.clock.fastForward(31_000);
  expect(solCharts).toBe(before);
  first.close({ code: 1001, reason: "test reconnect" });
  await page.clock.runFor(1_100);
  await expect.poll(() => sockets.filter(socket => socket.url().includes("solusdt")).length).toBe(2);
  await expect.poll(() => solCharts).toBeGreaterThan(before);
  const second = sockets.filter(socket => socket.url().includes("solusdt"))[1];
  send(second, "165");
  await expect(page.getByTitle("查看 SOL 行情", { exact: true })).toContainText("165");
  let closed = false;
  second.onClose(() => { closed = true; });
  await page.getByRole("textbox", { name: "行情币种" }).fill("BTC");
  await page.getByRole("textbox", { name: "行情币种" }).press("Enter");
  await expect.poll(() => closed).toBe(true);
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("BTC");
});

test("unavailable live candles fall back to REST without losing the chart", async ({ page }) => {
  await page.clock.install();
  let requests = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/eqn-news/market") && url.searchParams.get("symbol") === "SOL" && url.searchParams.get("view") === "chart") requests++;
  });
  await setup(page);
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  expect(requests).toBe(1);
  await page.clock.fastForward(31_000);
  await expect.poll(() => requests).toBe(2);
  await expect(page.locator("[data-news-market-status]")).toHaveText("轮询");
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
});

test("mobile preloads the visible coin chart without fetching its display statistics", async ({ page }) => {
  const views: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/eqn-news/market") && url.searchParams.get("symbol") === "SOL") views.push(url.searchParams.get("view") || "full");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await expect.poll(() => views).toEqual(["chart"]);
  await page.getByRole("button", { name: feed.items[0].title, exact: true }).click();
  await expect(page.locator("[data-news-chart] canvas").first()).toBeVisible();
  expect(views.filter(view => view === "chart")).toHaveLength(1);
});

test("AI pair appears on a live update and opens the chart without an order", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const orders = await setup(page);
  const symbol = page.getByRole("textbox", { name: "行情币种" });
  await expect(symbol).toHaveValue("BTC");
  await page.route("**/api/eqn-news?*", route => route.fulfill({ json: {
    ...feed, items: [{ ...feed.items[0], coins: [], aiPairs: [{ symbol: "DOGE", venue: "binance", pair: "DOGEUSDT" }] }],
  } }));
  await page.route("**/api/eqn-news/stream", route => route.fulfill({
    contentType: "text/event-stream", body: "data: {}\n\n",
  }));
  const pair = page.getByRole("button", { name: /DOGEUSDT.*AI 推断/ });
  await expect(pair).toBeVisible({ timeout: 12000 });
  await expect(symbol).toHaveValue("BTC");
  await pair.click();
  await expect(symbol).toHaveValue("DOGE");
  expect(orders).toEqual([]);
});
