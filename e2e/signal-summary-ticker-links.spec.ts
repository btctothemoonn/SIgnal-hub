import { expect, test } from "@playwright/test";

const snapshot = {
  success: true,
  status: "cached",
  configured: true,
  period: {
    key: "fixture-ticker-links",
    scope: "12h",
    audience: "signals",
    inputBudgetVersion: 4,
    signalContentVersion: 4,
    label: "最近 12 小时",
    startAt: "2026-12-18T00:00:00Z",
    endAt: "2026-12-18T12:00:00Z",
    timeZone: "Asia/Shanghai",
  },
  generatedAt: "2026-12-18T12:00:00Z",
  lastAttemptAt: "2026-12-18T12:00:00Z",
  model: "fixture",
  itemCount: 36,
  sourceCounts: { telegram: 12, x: 24, stocks: 0 },
  coverage: {
    candidateCount: 80,
    selectedCount: 36,
    startAt: "2026-12-18T00:30:00Z",
    endAt: "2026-12-18T11:50:00Z",
  },
  error: null,
  summary: {
    headline: "算力与光模块仍是讨论核心，部分日港股与交易所标的保持纯文字展示。",
    authors: [],
    consensus: [],
    risks: [],
    watchlist: [],
    stocks: [
      { target: "NVDA（英伟达）", symbol: "NVDA", opinions: [{ author: "算力观察", view: "推理集群需求维持高位。" }] },
      { target: "COHR（Coherent）", symbol: "COHR", opinions: [{ author: "光通信笔记", view: "800G/1.6T 交付节奏加快。" }] },
      { target: "英伟达", symbol: "NVDA", opinions: [{ author: "芯片追踪", view: "关注下季毛利率指引。" }] },
      { target: "HOYA", opinions: [{ author: "日股研究", view: "光掩模基板产能紧张。" }] },
      { target: "AGC", opinions: [{ author: "材料观察", view: "玻璃基板进度待确认。" }] },
      { target: "泡泡玛特", opinions: [{ author: "消费追踪", view: "海外门店继续扩张。" }] },
    ],
    crypto: [
      { target: "BTC（比特币）", symbol: "BTC", opinions: [{ author: "链上风向", view: "现货 ETF 持续净流入。" }] },
      { target: "WLD", symbol: "WLD", opinions: [{ author: "加密研究", view: "生态活跃度回升。" }] },
      { target: "Bitget", opinions: [{ author: "行业快讯", view: "交易所公告上新活动。" }] },
    ],
  },
};

const newsMarketStub = {
  symbol: "NVDA",
  pair: "NVDAUSDT",
  venue: "binance",
  tradable: false,
  price: 138.4,
  change24h: 2.35,
  marketCap: null,
  fdv: null,
  volume24h: 82_000_000,
  fundingRate: 0.0001,
  openInterest: 15_000_000,
  candles: [
    { time: 1766059200, open: 135.2, high: 137.0, low: 134.9, close: 136.8, volume: 1200 },
    { time: 1766059500, open: 136.8, high: 138.9, low: 136.5, close: 138.4, volume: 1500 },
  ],
  fetchedAt: 1766059600000,
  error: null,
};

for (const viewport of [
  { name: "desktop", width: 1440, height: 1000 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`Summary contract targets link to /news?symbol= while non-contract targets stay plain text (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.route("**/api/signal-summary**", (route) => route.fulfill({ json: snapshot }));
    await page.route("**/api/alpha-summary**", (route) => route.fulfill({ json: snapshot }));
    await page.route("**/api/stocks-hynix-premium**", (route) =>
      route.fulfill({ json: { success: false, status: "empty", points: [], error: null } }),
    );
    await page.route("**/api/eqn-news/market**", (route) => route.fulfill({ json: newsMarketStub }));
    await page.route("**/api/eqn-news/feed**", (route) =>
      route.fulfill({ json: { items: [], nextBefore: null, hasMore: false, sources: [], fetchedAt: Date.now() } }),
    );
    await page.route("**/api/eqn-news/stream**", (route) =>
      route.fulfill({ status: 200, contentType: "text/event-stream", body: ": ok\n\n" }),
    );
    await page.route("**/api/eqn-news/trade**", (route) =>
      route.fulfill({ json: { configured: false, accounts: [], orders: [], positions: [], error: null } }),
    );

    await page.goto("/login?next=%2F");
    await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/$/);

    const warning = page.getByRole("alertdialog");
    if (await warning.isVisible()) {
      await warning.getByRole("button", { name: "知道了", exact: true }).click();
    }
    if (viewport.width < 1024) {
      await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
    }

    const pane = page.locator("[data-signal-summary-pane]");
    const stocks = pane.getByRole("region", { name: "股票", exact: true });
    const crypto = pane.getByRole("region", { name: "币圈", exact: true });

    // Contract targets render as links with expected href and title.
    for (const [section, label, symbol] of [
      [stocks, "NVDA（英伟达）", "NVDA"],
      [stocks, "COHR（Coherent）", "COHR"],
      [stocks, "英伟达", "NVDA"],
      [crypto, "BTC（比特币）", "BTC"],
      [crypto, "WLD", "WLD"],
    ] as const) {
      const link = section.getByRole("link", { name: label, exact: true });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", `/news?symbol=${symbol}`);
      await expect(link).toHaveAttribute("title", `前往新闻交易查看 ${symbol} K 线与下单`);
    }

    // Non-contract targets remain plain headings with no anchor inside.
    for (const [section, label] of [
      [stocks, "HOYA"],
      [stocks, "AGC"],
      [stocks, "泡泡玛特"],
      [crypto, "Bitget"],
    ] as const) {
      const heading = section.getByRole("heading", { name: label, exact: true });
      await expect(heading).toBeVisible();
      await expect(heading.locator("a")).toHaveCount(0);
    }

    // Verify no horizontal overflow in dark mode, capture dark screenshot.
    const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(darkOverflow).toBe(false);
    await page.screenshot({ path: `test-results/summary-ticker-links-${viewport.name}-dark.png`, fullPage: false });

    // Switch to light mode via the theme toggle and wait for accent color transition to settle.
    await page.getByRole("button", { name: /切换主题/ }).click();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await expect(stocks.getByRole("link", { name: "NVDA（英伟达）", exact: true })).toHaveCSS("color", "rgb(68, 109, 13)");
    const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(lightOverflow).toBe(false);
    await page.screenshot({ path: `test-results/summary-ticker-links-${viewport.name}-light.png`, fullPage: false });

    // Clicking a contract target navigates to /news?symbol=NVDA.
    await stocks.getByRole("link", { name: "NVDA（英伟达）", exact: true }).click();
    await expect(page).toHaveURL(/\/news\?symbol=NVDA$/);
    await expect(page.locator("[data-news-terminal]")).toBeVisible();
    expect(errors).toEqual([]);
  });
}
