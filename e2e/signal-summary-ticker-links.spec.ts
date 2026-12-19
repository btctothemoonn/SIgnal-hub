import { expect, test } from "@playwright/test";
import type { AlphaSummarySnapshot } from "../src/lib/alpha-summary";
import { createEqnMarketClient, parseEqnMarketQuery } from "../src/lib/eqn-news-market";
import { withSummaryTargetSymbols } from "../src/lib/summary-target-links";

// Raw cached summary with NO pre-populated symbol or venue fields: decoration happens from simulated exchange metadata.
const rawCachedSnapshot: AlphaSummarySnapshot = {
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
      { target: "NVDA（英伟达）", opinions: [{ author: "算力观察", view: "推理集群需求维持高位。" }] },
      { target: "Alphabet（谷歌）", opinions: [{ author: "云厂商观察", view: "TPU 产能继续扩张。" }] },
      { target: "Alphabet（Google）", opinions: [{ author: "AI 搜索笔记", view: "Gemini 商业化加速。" }] },
      { target: "谷歌（Alphabet）", opinions: [{ author: "广告追踪", view: "搜索广告增速稳健。" }] },
      { target: "Alphabet（GOOG.L）", opinions: [{ author: "本地后缀", view: "括号为本地后缀时按公司名链 GOOGL。" }] },
      { target: "SK海力士（000660.KS）", opinions: [{ author: "存储追踪", view: "韩股本地代码按公司名链 SKHYNIX。" }] },
      { target: "英伟达（nasdaq）", opinions: [{ author: "美股追踪", view: "括号为普通词时按公司名链 NVDA。" }] },
      { target: "特斯拉（on）", opinions: [{ author: "电车观察", view: "小写普通词即使撞合约名也按公司名链 TSLA。" }] },
      { target: "ALPHABET（GOOG）", opinions: [{ author: "股类核对", view: "C 类股无合约时不应跳 GOOGL。" }] },
      { target: "ALPHABET（goog）", opinions: [{ author: "股类核对", view: "小写括号代码无合约时不应跳 GOOGL。" }] },
      { target: "Alphabet（GooG）", opinions: [{ author: "股类核对", view: "混写括号代码无合约时不应跳 GOOGL。" }] },
      { target: "GOOG.L", opinions: [{ author: "股类核对", view: "带交易所后缀代码不应折叠为 GOOGL。" }] },
      { target: "xyz:GOOG.L", opinions: [{ author: "股类核对", view: "带前缀的未知带点代码不应折叠为 GOOGL。" }] },
      { target: "Berkshire Hathaway（BRK.A）", opinions: [{ author: "股类核对", view: "A 类股无合约时不应跳 BRKB。" }] },
      { target: "COHR（Coherent）", opinions: [{ author: "光通信笔记", view: "800G/1.6T 交付节奏加快。" }] },
      { target: "希捷", opinions: [{ author: "存储追踪", view: "硬盘周期景气。" }] },
      { target: "三星电子（SAMSUNGEM）", opinions: [{ author: "元件观察", view: "MLCC 需求回升。" }] },
      { target: "英伟达供应商", opinions: [{ author: "供应链笔记", view: "上游提及不应误链。" }] },
      { target: "英伟达 2x", opinions: [{ author: "杠杆观察", view: "杠杆提及不应误链。" }] },
      { target: "HOYA", opinions: [{ author: "日股研究", view: "光掩模基板产能紧张。" }] },
      { target: "泡泡玛特", opinions: [{ author: "消费追踪", view: "海外门店继续扩张。" }] },
    ],
    crypto: [
      { target: "STX", opinions: [{ author: "链上研究", view: "同名币应进币安永续。" }] },
      { target: "BTC（比特币）", opinions: [{ author: "链上风向", view: "现货 ETF 持续净流入。" }] },
      { target: "狗狗币（meme）", opinions: [{ author: "迷因观察", view: "小写 meme 不应盖过狗狗币本体。" }] },
      { target: "以太坊（gas）", opinions: [{ author: "链上观察", view: "小写 gas 不应盖过以太坊本体。" }] },
      { target: "龙虾", opinions: [{ author: "中文合约", view: "币安中文合约活跃。" }] },
      { target: "kPEPE", opinions: [{ author: "缩放合约", view: "HL 原名写法可识别。" }] },
      { target: "Bitget", opinions: [{ author: "行业快讯", view: "交易所公告上新活动。" }] },
    ],
  },
};

const BINANCE_SYMBOLS = [
  { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "ETHUSDT", baseAsset: "ETH", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "DOGEUSDT", baseAsset: "DOGE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "MEMEUSDT", baseAsset: "MEME", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "GASUSDT", baseAsset: "GAS", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "STXUSDT", baseAsset: "STX", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "1000PEPEUSDT", baseAsset: "1000PEPE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "龙虾USDT", baseAsset: "龙虾", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" },
  { symbol: "NVDAUSDT", baseAsset: "NVDA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "TSLAUSDT", baseAsset: "TSLA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "ONUSDT", baseAsset: "ON", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "GOOGLUSDT", baseAsset: "GOOGL", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SKHYNIXUSDT", baseAsset: "SKHYNIX", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "BRKBUSDT", baseAsset: "BRKB", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SAMSUNGUSDT", baseAsset: "SAMSUNG", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
  { symbol: "SAMSUNGEMUSDT", baseAsset: "SAMSUNGEM", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" },
];
const HL_MAIN = [{ name: "BTC" }, { name: "STX" }, { name: "kPEPE" }];
const HL_XYZ = [{ name: "xyz:NVDA" }, { name: "xyz:COHR" }, { name: "xyz:STX" }];

function createSimulatedExchange() {
  const candleRequests: Array<{ venue: "binance" | "hyperliquid"; pair: string }> = [];
  const nowMs = Date.now();
  const baseBucket = Math.floor(nowMs / 300_000) * 300_000 - 300_000;

  const market = createEqnMarketClient({
    rateLimit: null,
    optionalWaitMs: 50,
    valuations: () => ({ marketCap: null, fdv: null, ticker: null }),
    fetch: async (url, init) => {
      const targetUrl = String(url);
      if (targetUrl.includes("fapi.binance.com/fapi/v1/exchangeInfo")) {
        return Response.json({ symbols: BINANCE_SYMBOLS });
      }
      if (targetUrl.includes("fapi.binance.com/fapi/v1/klines")) {
        const parsed = new URL(targetUrl);
        const pair = parsed.searchParams.get("symbol") ?? "";
        if (parsed.searchParams.get("interval") !== "1h") {
          candleRequests.push({ venue: "binance", pair });
        }
        return Response.json([
          [baseBucket - 300_000, "100.0", "102.0", "99.5", "101.2", "1200"],
          [baseBucket, "101.2", "103.5", "100.8", "102.8", "1500"],
        ]);
      }
      if (targetUrl.includes("fapi.binance.com/fapi/v1/ticker/24hr")) {
        return Response.json({ lastPrice: "102.8", quoteVolume: "50000000", closeTime: nowMs });
      }
      if (targetUrl.includes("fapi.binance.com/fapi/v1/premiumIndex")) {
        return Response.json({ lastFundingRate: "0.0001" });
      }
      if (targetUrl.includes("fapi.binance.com/fapi/v1/openInterest")) {
        return Response.json({ openInterest: "10000" });
      }
      if (targetUrl.includes("api.hyperliquid.xyz/info")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.type === "metaAndAssetCtxs") {
          const rows = body.dex === "xyz" ? HL_XYZ : HL_MAIN;
          return Response.json([
            { universe: rows },
            rows.map(() => ({ markPx: "88.5", dayNtlVlm: "12000000", funding: "0.0001", openInterest: "5000" })),
          ]);
        }
        if (body.type === "candleSnapshot") {
          const coin = String(body.req?.coin ?? "");
          if (body.req?.interval !== "1h") {
            candleRequests.push({ venue: "hyperliquid", pair: coin });
          }
          return Response.json([
            { t: baseBucket - 300_000, o: "87.0", h: "88.2", l: "86.5", c: "87.8", v: "900" },
            { t: baseBucket, o: "87.8", h: "89.1", l: "87.4", c: "88.5", v: "1100" },
          ]);
        }
      }
      return new Response("not found", { status: 404 });
    },
  });

  return { market, candleRequests };
}

for (const viewport of [
  { name: "desktop", width: 1440, height: 1000 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`Summary links resolve from exchange metadata and open exact venue/pair K-lines (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    const { market, candleRequests } = createSimulatedExchange();
    const decorated = await withSummaryTargetSymbols(rawCachedSnapshot, { market });

    await page.route("**/api/signal-summary**", (route) => route.fulfill({ json: decorated }));
    await page.route("**/api/alpha-summary**", (route) => route.fulfill({ json: decorated }));
    await page.route("**/api/stocks-hynix-premium**", (route) =>
      route.fulfill({ json: { success: false, status: "empty", points: [], error: null } }),
    );
    await page.route("**/api/eqn-news/market**", async (route) => {
      const url = new URL(route.request().url());
      const query = parseEqnMarketQuery(url.searchParams);
      const view = (url.searchParams.get("view") || "full") as "full" | "chart" | "stats";
      const payload = await market.getMarket(query, view);
      await route.fulfill({ json: payload });
    });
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

    // Contract targets render with expected section-aware symbol & venue.
    for (const [section, label, href, title] of [
      [stocks, "NVDA（英伟达）", "/news?symbol=xyz%3ANVDA", "前往新闻交易查看 xyz:NVDA K 线与下单"],
      [stocks, "Alphabet（谷歌）", "/news?symbol=xyz%3AGOOGL", "前往新闻交易查看 xyz:GOOGL K 线与下单"],
      [stocks, "Alphabet（Google）", "/news?symbol=xyz%3AGOOGL", "前往新闻交易查看 xyz:GOOGL K 线与下单"],
      [stocks, "谷歌（Alphabet）", "/news?symbol=xyz%3AGOOGL", "前往新闻交易查看 xyz:GOOGL K 线与下单"],
      [stocks, "Alphabet（GOOG.L）", "/news?symbol=xyz%3AGOOGL", "前往新闻交易查看 xyz:GOOGL K 线与下单"],
      [stocks, "SK海力士（000660.KS）", "/news?symbol=xyz%3ASKHYNIX", "前往新闻交易查看 xyz:SKHYNIX K 线与下单"],
      [stocks, "英伟达（nasdaq）", "/news?symbol=xyz%3ANVDA", "前往新闻交易查看 xyz:NVDA K 线与下单"],
      [stocks, "特斯拉（on）", "/news?symbol=xyz%3ATSLA", "前往新闻交易查看 xyz:TSLA K 线与下单"],
      [stocks, "COHR（Coherent）", "/news?symbol=xyz%3ACOHR&venue=hyperliquid", "前往新闻交易查看 xyz:COHR K 线与下单"],
      [stocks, "希捷", "/news?symbol=xyz%3ASTX&venue=hyperliquid", "前往新闻交易查看 xyz:STX K 线与下单"],
      [stocks, "三星电子（SAMSUNGEM）", "/news?symbol=xyz%3ASAMSUNGEM", "前往新闻交易查看 xyz:SAMSUNGEM K 线与下单"],
      [crypto, "STX", "/news?symbol=STX", "前往新闻交易查看 STX K 线与下单"],
      [crypto, "BTC（比特币）", "/news?symbol=BTC", "前往新闻交易查看 BTC K 线与下单"],
      [crypto, "狗狗币（meme）", "/news?symbol=DOGE", "前往新闻交易查看 DOGE K 线与下单"],
      [crypto, "以太坊（gas）", "/news?symbol=ETH", "前往新闻交易查看 ETH K 线与下单"],
      [crypto, "龙虾", "/news?symbol=%E9%BE%99%E8%99%BE", "前往新闻交易查看 龙虾 K 线与下单"],
      [crypto, "kPEPE", "/news?symbol=PEPE", "前往新闻交易查看 PEPE K 线与下单"],
    ] as const) {
      const link = section.getByRole("link", { name: label, exact: true });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", href);
      await expect(link).toHaveAttribute("title", title);
    }

    // Non-contract targets and partial mentions remain plain text with 0 links.
    for (const [section, label] of [
      [stocks, "ALPHABET（GOOG）"],
      [stocks, "ALPHABET（goog）"],
      [stocks, "Alphabet（GooG）"],
      [stocks, "GOOG.L"],
      [stocks, "xyz:GOOG.L"],
      [stocks, "Berkshire Hathaway（BRK.A）"],
      [stocks, "英伟达供应商"],
      [stocks, "英伟达 2x"],
      [stocks, "HOYA"],
      [stocks, "泡泡玛特"],
      [crypto, "Bitget"],
    ] as const) {
      const heading = section.getByRole("heading", { name: label, exact: true });
      await expect(heading).toBeVisible();
      await expect(heading.locator("a")).toHaveCount(0);
    }

    // Zero horizontal overflow in dark and light themes.
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    await page.screenshot({ path: `test-results/summary-ticker-links-${viewport.name}-dark.png`, fullPage: false });

    await page.getByRole("button", { name: /切换主题/ }).click();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await expect(stocks.getByRole("link", { name: "NVDA（英伟达）", exact: true })).toHaveCSS("color", "rgb(68, 109, 13)");
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    await page.screenshot({ path: `test-results/summary-ticker-links-${viewport.name}-light.png`, fullPage: false });

    // 1) Click "希捷" (stocks) -> must open Hyperliquid xyz:STX, NEVER Binance STXUSDT coin!
    candleRequests.length = 0;
    await stocks.getByRole("link", { name: "希捷", exact: true }).click();
    await expect(page).toHaveURL(/\/news\?symbol=xyz%3ASTX&venue=hyperliquid$/);
    const terminal = page.locator("[data-news-terminal]");
    await expect(terminal).toBeVisible();
    const venueSelect = terminal.locator('select[aria-label="交易账户"]');
    await expect(venueSelect).toHaveValue("hyperliquid");
    await expect(terminal).toContainText("xyz:STX");
    await expect(terminal).not.toContainText("币安暂无");
    await expect.poll(() => candleRequests.some((req) => req.venue === "hyperliquid" && req.pair === "xyz:STX")).toBe(true);
    expect(candleRequests.some((req) => req.venue === "binance" && req.pair === "STXUSDT")).toBe(false);

    // Manual venue switch must stick and never be overwritten back to URL venue.
    await venueSelect.selectOption("binance");
    await expect(venueSelect).toHaveValue("binance");

    // 2) Go back and click "STX" (crypto) -> must open Binance STXUSDT coin!
    await page.goto("/");
    if (viewport.width < 1024) {
      await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
    }
    candleRequests.length = 0;
    await page.locator("[data-signal-summary-pane]").getByRole("region", { name: "币圈", exact: true }).getByRole("link", { name: "STX", exact: true }).click();
    await expect(page).toHaveURL(/\/news\?symbol=STX$/);
    await expect(venueSelect).toHaveValue("binance");
    await expect(terminal).toContainText("STXUSDT");
    await expect.poll(() => candleRequests.some((req) => req.venue === "binance" && req.pair === "STXUSDT")).toBe(true);

    // 3) Go back and click "COHR（Coherent）" (HL-only stock) -> must open Hyperliquid xyz:COHR!
    await page.goto("/");
    if (viewport.width < 1024) {
      await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
    }
    candleRequests.length = 0;
    await page.locator("[data-signal-summary-pane]").getByRole("region", { name: "股票", exact: true }).getByRole("link", { name: "COHR（Coherent）", exact: true }).click();
    await expect(page).toHaveURL(/\/news\?symbol=xyz%3ACOHR&venue=hyperliquid$/);
    await expect(venueSelect).toHaveValue("hyperliquid");
    await expect(terminal).toContainText("xyz:COHR");
    await expect(terminal).not.toContainText("币安暂无");
    await expect.poll(() => candleRequests.some((req) => req.venue === "hyperliquid" && req.pair === "xyz:COHR")).toBe(true);

    expect(errors).toEqual([]);
  });
}
