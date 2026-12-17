import { expect, test, type Page } from "@playwright/test";
import { normalizeEqnNews } from "../src/lib/eqn-news-core";
import { normalizeApeWireMessage } from "../src/lib/apewire-news";
import { apewireDigestEvent, apewirePushEvent } from "../src/lib/apewire-news-push";
import type { NewsFeed, NewsItem, NewsMarket } from "../src/lib/news-terminal-types";

const now = Date.now();
const strip = (record: NewsItem & Record<string, unknown>) => {
  const item: Record<string, unknown> = { ...record };
  for (const key of ["origin", "identity", "sourceUrl", "detail"]) delete item[key];
  return item as NewsItem;
};
const ape = strip(normalizeApeWireMessage({ channelId: "2123456789", username: "apewirenewsCN", messageId: 645,
  text: "美光与苹果扩大合作，涉及美国制造的存储芯片 - GNW\n\n$MU $AAPL\n\n@apewirenews", date: now - 30_000 }, now)!);
const eqn = strip(normalizeEqnNews({ no: 2001, time: now - 60_000, zh: "币安新增 SOL 永续合约交易支持", source: "binance_listing", coins: ["SOL"] }, "mcp", now)!);
const status = { enabled: true, connected: true, updatedAt: now, lastMessageAt: now, error: null };

async function setup(page: Page, next = "/news") {
  const feedRequests: URL[] = [];
  const detailRequests: string[] = [];
  await page.routeWebSocket(/wss:\/\//, () => {});
  await page.route("**/api/trade/**", route => route.fulfill({ json: { enabled: false, mode: "live", unlocked: false, csrfToken: "x", accounts: [], limits: { maxOrderNotional: 0, maxSymbolNotional: 0, maxTotalNotional: 0, maxLeverage: 1, maxDailyLoss: 0, slippagePct: 1 }, logs: [], error: null } }));
  await page.route("**/api/eqn-news**", async route => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
    if (path.endsWith("/sources")) {
      return route.fulfill({ json: { blocked: [], sources: [
        { source: "binance_listing", name: "币安公告", count: 1, count24h: 1, lastAt: now, blocked: false },
        { source: "apewire", name: "ApeWire", count: 1, count24h: 1, lastAt: now, blocked: false },
      ] } });
    }
    if (path.endsWith("/market")) {
      const symbol = url.searchParams.get("symbol") || "BTC";
      const market: NewsMarket = { symbol, pair: `${symbol}USDT`, venue: "binance", tradable: false, price: 100, change24h: null, marketCap: null, fdv: null, volume24h: null, fundingRate: null, openInterest: null, candles: [], fetchedAt: Date.now(), error: null };
      return route.fulfill({ json: market });
    }
    if (path.startsWith("/api/eqn-news/ape:")) {
      detailRequests.push(path.slice("/api/eqn-news/".length));
      return route.fulfill({ json: { item: ape, relatedNews: [], reactions: [{ minutes: 1, change: 0.8 }, { minutes: 5, change: null }, { minutes: 15, change: null }, { minutes: 60, change: null }], signals: [] } });
    }
    feedRequests.push(url);
    const source = url.searchParams.get("source")?.toLowerCase();
    const feed: NewsFeed = { items: [ape, eqn].filter(item => !source || item.source === source), nextCursor: null, status };
    return route.fulfill({ json: feed });
  });
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(next.replace(/[?]/g, "\\?").replace(/[.*+^${}()|[\]]/g, "\\$&")));
  return { feedRequests, detailRequests };
}

test("ApeWire shows as its own labelled source and can be filtered", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const { feedRequests } = await setup(page);
  const card = page.locator(`[data-news-id="${ape.id}"]`);
  await expect(card.locator('[data-source="apewire"]')).toHaveText("ApeWire");
  await expect(page.locator(`[data-news-id="${eqn.id}"]`)).toBeVisible();
  await expect(card.getByTitle("查看 MU 行情", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("apewire-feed.png") });
  await page.getByRole("combobox", { name: "新闻来源" }).selectOption("apewire");
  await expect(page.locator(`[data-news-id="${eqn.id}"]`)).toHaveCount(0);
  await expect(card).toBeVisible();
  expect(feedRequests.at(-1)?.searchParams.get("source")).toBe("apewire");
});

test("a push link opens the ApeWire story and its coin on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const { detailRequests } = await setup(page, `/news?story=${encodeURIComponent(ape.id)}`);
  await expect.poll(() => detailRequests[0]).toBe(ape.id);
  await expect(page.getByRole("textbox", { name: "行情币种" })).toHaveValue("MU");
});

test("a merged push link opens the feed filtered to ApeWire", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const { feedRequests } = await setup(page, "/news?source=apewire");
  await expect(page.getByRole("combobox", { name: "新闻来源" })).toHaveValue("apewire");
  await expect(page.locator(`[data-news-id="${eqn.id}"]`)).toHaveCount(0);
  expect(feedRequests[0].searchParams.get("source")).toBe("apewire");
});

// [blocker 1] Real service worker in Chromium: an ApeWire push keeps its in-site target, so a click opens the
// story (single) or the ApeWire feed (merged) instead of falling back to /settings.
test("ApeWire notifications keep their story and source targets in the service worker", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await context.grantPermissions(["notifications"], { origin: baseURL! });
  const { detailRequests, feedRequests } = await setup(page);
  await page.evaluate(async () => { await navigator.serviceWorker.register("/sw.js"); await navigator.serviceWorker.ready; });
  const cdp = await context.newCDPSession(page);
  const registrations = new Map<string, { registrationId: string; scopeURL: string; isDeleted: boolean }>();
  const active = new Set<string>();
  cdp.on("ServiceWorker.workerRegistrationUpdated", data => { for (const row of data.registrations) registrations.set(row.registrationId, row); });
  cdp.on("ServiceWorker.workerVersionUpdated", data => { for (const version of data.versions) if (version.status === "activated") active.add(version.registrationId); });
  await cdp.send("ServiceWorker.enable");
  const live = () => [...registrations.values()].find(row => row.scopeURL === `${baseURL}/` && !row.isDeleted && active.has(row.registrationId))?.registrationId;
  await expect.poll(live).toBeTruthy();
  const pushNow = Date.now();
  const second = { ...ape, id: "ape:2123456789:646", title: "第二条快讯", publishedAt: pushNow - 5_000 };
  const single = apewirePushEvent({ ...ape, publishedAt: pushNow - 10_000 }, pushNow);
  const digest = apewireDigestEvent([{ ...ape, publishedAt: pushNow - 10_000 }, second], pushNow);
  for (const payload of [single, digest]) await cdp.send("ServiceWorker.deliverPushMessage", { origin: baseURL!, registrationId: live()!, data: JSON.stringify(payload) });
  const notifications = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => ({ title: n.title, target: n.data?.target })));
  await expect.poll(notifications).toEqual(expect.arrayContaining([
    { title: single.title, target: `${baseURL}/news?story=${encodeURIComponent(ape.id)}` },
    { title: digest.title, target: `${baseURL}/news?source=apewire` },
  ]));
  const targets = Object.fromEntries((await notifications()).map(n => [n.title, n.target as string]));
  await page.evaluate(async () => { for (const n of await (await navigator.serviceWorker.ready).getNotifications()) n.close(); });
  await cdp.detach();
  // Following each target (what the click handler opens) lands on the story and on the ApeWire filter.
  await page.goto(targets[single.title]);
  await expect.poll(() => detailRequests.at(-1)).toBe(ape.id);
  await page.goto(targets[digest.title]);
  await expect(page.getByRole("combobox", { name: "新闻来源" })).toHaveValue("apewire");
  expect(feedRequests.at(-1)?.searchParams.get("source")).toBe("apewire");
});
