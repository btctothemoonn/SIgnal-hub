import { deflateSync, crc32 } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";

const presentSource = { id: "telegram:alpha:11", link: "https://t.me/alpha/11" };
const missingSource = { id: "telegram:outside:77", link: "https://t.me/outside/77" };
const telegramFeed = {
  provider: "telegram", mode: "mtproto", isConfigured: true, isConnected: true, status: "live", channels: [], note: "", errors: [],
  feed: [{
    id: "alpha:11", channelRef: "alpha", channelTitle: "Research notes", channelUsername: "alpha", channelId: "11",
    channelLink: "https://t.me/alpha", channelAvatar: null, messageUrl: presentSource.link,
    text: "Source for the compute demand opinion", createdAt: "2026-10-02T02:00:00.000Z",
    views: 0, forwards: 0, origin: "history", media: null, translation: null, quotedMessage: null,
  }],
};

const snapshot = {
  success: false, status: "error", configured: true,
  period: { key: "fixture", scope: "3d", audience: "signals", inputBudgetVersion: 4, signalContentVersion: 1,
    label: "近 3 天", startAt: "2026-09-29T04:00:00.000Z", endAt: "2026-10-02T04:00:00.000Z", timeZone: "Asia/Shanghai" },
  generatedAt: "2026-10-02T03:00:00.000Z", lastAttemptAt: "2026-10-02T03:30:00.000Z",
  model: "fixture", itemCount: 110, sourceCounts: { telegram: 40, x: 70, stocks: 0 },
  coverage: { candidateCount: 2100, selectedCount: 110, startAt: "2026-09-29T05:00:00.000Z", endAt: "2026-10-02T03:00:00.000Z" },
  error: "测试：更新超时",
  summary: {
    headline: "算力需求与加密资产观点继续分化。",
    authors: [{ name: "旧版作者", coreView: "旧版作者核心观点", sourceCount: 1, alpha: [], watch: [] }],
    consensus: ["旧版核心共识"], risks: ["旧版风险提示"], watchlist: ["旧版观察列表"],
    stocks: [{ target: "NVDA", opinions: [
      { author: "爱丽丝研究", view: "看好算力需求。", sources: [presentSource] },
      { author: "鲍勃观察", view: "估值仍需观察。", sources: [missingSource] },
    ] }],
    crypto: [{ target: "ETH", opinions: [{ author: "卡罗尔", view: "关注生态资金流入。" }] }],
    events: [{ title: "协议发布后的测试进度", change: "来源宣布协议发布", whyTrack: "测试结果可以用于检验发布进度",
      evidenceType: "reported", watch: ["观察下一次公开测试结果"], invalidate: ["发布被撤回或测试暂停"],
      sourceIds: ["x:fixture"], sources: [{ id: "x:fixture", source: "X", author: "@research", createdAt: "2026-10-02T02:00:00.000Z", link: "https://x.com/research/status/fixture" }] }],
  },
};

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`Signal target opinions and retained-result freshness at ${viewport.width}px`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // Verify the UI flow without generating a billable summary or calling sources.
    await page.route("**/api/signal-summary**", (route) => {
      const scope = new URL(route.request().url()).searchParams.get("scope") ?? "12h";
      return route.fulfill({ json: { ...snapshot, period: { ...snapshot.period, scope, label: scope === "3d" ? snapshot.period.label : "最近 12 小时" } } });
    });
    await page.route("**/api/alpha-summary**", (route) => route.fulfill({ json: snapshot }));
    await page.route("**/api/stocks-hynix-premium**", (route) => route.fulfill({ json: { success: false, status: "empty", points: [], error: null } }));
    await page.route("**/api/telegram?**", route => route.fulfill({ json: telegramFeed }));
    await page.route("**/api/telegram/events", route => route.fulfill({ status: 204 }));
    await context.route(missingSource.link, route => route.fulfill({ contentType: "text/html", body: "<title>Fixture original</title>" }));
    await page.goto("/login?next=%2F");
    await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/$/);
    const warning = page.getByRole("alertdialog");
    if (await warning.isVisible()) await warning.getByRole("button", { name: "知道了", exact: true }).click();
    const feed = page.locator("section[data-signal-feed-pane][data-mobile-command-feed]");
    // Phones keep the range buttons behind the filter toggle (d1646ef).
    if (viewport.width < 640) await feed.getByRole("button", { name: "筛选 ▾", exact: true }).click();
    await feed.getByRole("button", { name: "12h", exact: true }).click();
    const sourceCard = feed.locator("article[data-signal-feed-item-id]").filter({ hasText: telegramFeed.feed[0].text });
    await expect(sourceCard).toBeVisible();
    if (viewport.width < 1024) {
      await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
    }
    const pane = page.locator("[data-signal-summary-pane]");
    const threeDayScope = pane.getByRole("button", { name: "3天", exact: true });
    await expect(pane.getByRole("button", { name: "7天", exact: true })).toHaveCount(0);
    const scopeLayout = await threeDayScope.evaluate((button) => {
      const bar = button.parentElement!;
      const buttons = Array.from(bar.querySelectorAll("button"));
      return {
        columns: getComputedStyle(bar).gridTemplateColumns.split(" ").length,
        buttonCount: buttons.length,
        sameRow: buttons.every((item) => item.offsetTop === buttons[0].offsetTop),
      };
    });
    expect(scopeLayout).toEqual({ columns: 3, buttonCount: 3, sameRow: true });
    await threeDayScope.click();
    await expect(threeDayScope).toHaveAttribute("aria-pressed", "true");
    await expect(pane.locator("[data-alpha-summary-period]")).toHaveText("周期近 3 天");
    await expect(pane.getByRole("button", { name: "重新生成", exact: true })).toBeVisible();
    await expect(pane.getByText("更新失败，正在显示上次总结", { exact: true })).toBeVisible();
    await expect(pane.getByText("上次成功生成：2026/10/02 11:00", { exact: true })).toBeVisible();
    await expect(pane.getByText("本次尝试：2026/10/02 11:30", { exact: true })).toBeVisible();
    await expect(pane.getByText("样本时间：2026/09/29 13:00 至 2026/10/02 11:00", { exact: true })).toBeVisible();
    await expect(pane.getByText("实际纳入：110 条 / 候选 2100 条", { exact: true })).toBeVisible();
    await expect(pane.locator("[data-signal-summary-headline]")).toHaveText(snapshot.summary.headline);
    const stocks = pane.getByRole("region", { name: "股票", exact: true });
    const crypto = pane.getByRole("region", { name: "币圈", exact: true });
    await expect(stocks.getByRole("heading", { name: "NVDA", exact: true })).toBeVisible();
    await expect(stocks.getByText("爱丽丝研究：看好算力需求。", { exact: true })).toBeVisible();
    await expect(stocks.getByText("鲍勃观察：估值仍需观察。", { exact: true })).toBeVisible();
    await expect(crypto.getByRole("heading", { name: "ETH", exact: true })).toBeVisible();
    await expect(crypto.getByText("卡罗尔：关注生态资金流入。", { exact: true })).toBeVisible();
    await expect(stocks.getByRole("heading", { name: "ETH", exact: true })).toHaveCount(0);
    await expect(crypto.getByRole("heading", { name: "NVDA", exact: true })).toHaveCount(0);
    await expect(pane.locator("[data-signal-event-id], [data-signal-event-history], [data-signal-new-evidence]")).toHaveCount(0);
    for (const hidden of ["协议发布后的测试进度", "观察下一次公开测试结果", "发布被撤回或测试暂停", "来源陈述", "旧版作者核心观点", "旧版核心共识", "旧版风险提示", "旧版观察列表"]) {
      await expect(pane.getByText(hidden, { exact: true })).toHaveCount(0);
    }
    await expect(pane.locator('a[href="https://x.com/research/status/fixture"]')).toHaveCount(0);
    await crypto.scrollIntoViewIfNeeded();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
    await page.screenshot({ path: `test-results/signal-summary-${viewport.width}.png`, fullPage: false });
    const opened = context.waitForEvent("page");
    await stocks.getByRole("link", { name: "鲍勃观察", exact: true }).click();
    const fallback = await opened;
    await expect(fallback).toHaveURL(missingSource.link);
    await expect(fallback).toHaveTitle("Fixture original");
    await fallback.close();
    await stocks.getByRole("link", { name: "爱丽丝研究", exact: true }).click();
    await expect(sourceCard).toHaveAttribute("data-signal-feed-located", "true");
    if (viewport.width < 1024) {
      await expect(page.getByRole("tab", { name: "最新推送", exact: true })).toHaveAttribute("aria-selected", "true");
    }
    await expect(sourceCard).toBeInViewport();
  });
}

// ---------------------------------------------------------------------------
// PM #71: clicking an author lands on the right post, on screen, every time.
// 130 mixed-height rows (short/long text, late-loading media whose real size
// differs from the reserved one), with the shapes found in the live cache:
// 川沐 NVDA in its own row far down the feed, Wayne Liang inside KawzInvests'
// reply, Arcus Eddie inside 丰密's quote, 狂人说趋势 with two BTC posts, a
// Telegram relay folded into a group, and Jayden Wei whose carrier is not loaded.

function png(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 0x88);
  row[0] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const LATE_IMAGE = png(800, 200);
const BASE_TIME = Date.parse("2026-12-17T03:00:00.000Z");
const at = (row: number) => new Date(BASE_TIME - row * 3 * 60_000).toISOString();
const xStatus = (user: string, id: string) => `https://x.com/${user}/status/${id}`;

const ids = {
  chuanmu: "2133234095446761880",
  kawz: "2133291626474967276",
  wayne: "2133235830596714987",
  fengmi: "2133142030545228105",
  eddie: "2132921309135007854",
  btcNew: "2133256972657107160",
  btcOld: "2133243406457737388",
  kobeissiX: "2133000000000000001",
  jayden: "2132707380207177877",
  benmo: "2132727502393299081",
  stale: "2133235830596714999",
};
const TAIL_ID = "500:1129"; // row 129, the oldest row of the 130

function filler(row: number) {
  const sizes = [1, 14, 4, 26, 2];
  return `Feed row ${row}. ${"Market note with enough words to wrap across the card width. ".repeat(sizes[row % sizes.length])}`;
}

function tweet(row: number, id: string, username: string, displayName: string, text: string, quotedTweet: unknown = null) {
  return {
    id, username, displayName, profileUrl: `https://x.com/${username}`, userAvatar: "", tweetUrl: xStatus(username, id), text,
    createdAt: at(row), hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0,
    media: row % 7 === 3 ? [{ kind: "image", mimeType: "image/png", previewUrl: `https://media.fixture/x-${row}.png`, label: "图片", width: null, height: null }] : [],
    quotedTweet, origin: "watch", queryLabel: "fixture", translation: null,
  };
}

function quoted(id: string, username: string, displayName: string, text: string, relation: "quote" | "reply") {
  return {
    id, text, createdAt: at(200), username, displayName, profileUrl: `https://x.com/${username}`, userAvatar: "",
    tweetUrl: xStatus(username, id), media: [], translation: null, relation,
  };
}

function telegram(row: number, channelId: string, messageId: number, title: string, text: string) {
  return {
    id: `${channelId}:${messageId}`, channelRef: title, channelTitle: title, channelUsername: title.toLowerCase().replace(/\W+/g, ""), channelId,
    channelLink: `https://t.me/c${channelId}`, channelAvatar: null, messageUrl: `https://t.me/c${channelId}/${messageId}`,
    text, createdAt: at(row), views: 0, forwards: 0, origin: "history",
    media: row % 7 === 0 ? { kind: "image", mimeType: "image/png", previewUrl: `https://media.fixture/tg-${row}.png`, label: "图片", width: null, height: null } : null,
    translation: null, quotedMessage: null,
  };
}

const special: Record<number, () => { kind: "x" | "tg"; item: unknown }> = {
  6: () => ({ kind: "x", item: tweet(6, ids.btcNew, "kuangren", "狂人说趋势", "BTC: Strategy 卖币的消息要警惕，短线先看回踩。") }),
  40: () => ({ kind: "tg", item: telegram(40, "1858640084", 9268, "The Kobeissi Letter", `Relay: big move ahead https://x.com/kobeissiletter/status/${ids.kobeissiX}`) }),
  58: () => ({ kind: "x", item: tweet(58, ids.kobeissiX, "kobeissiletter", "The Kobeissi Letter", "Original X post on the dollar and rates.") }),
  70: () => ({ kind: "x", item: tweet(70, ids.kawz, "KawzInvests", "KawzInvests", "Same here.", quoted(ids.wayne, "wayneliang", "Wayne Liang", "NVDA 收盘买，盘前卖出，吃隔夜跳空。", "reply")) }),
  84: () => ({ kind: "x", item: tweet(84, ids.fengmi, "fengmi", "丰密", "值得一看", quoted(ids.eddie, "arcuseddie", "Arcus Eddie (Epic)", "NVDA 占组合 25% 的配置不变。", "quote")) }),
  96: () => ({ kind: "x", item: tweet(96, ids.chuanmu, "chuanmu", "川沐", `NVDA：英伟达与大厂自研芯片的关系，${"长期看算力需求仍在扩张。".repeat(6)}`) }),
  112: () => ({ kind: "x", item: tweet(112, ids.btcOld, "kuangren", "狂人说趋势", "BTC 先见 3 万再说，别急着抄底。") }),
};

const locateTelegram: unknown[] = [];
const locateX: unknown[] = [];
for (let row = 0; row < 130; row += 1) {
  const fixed = special[row]?.();
  if (fixed) (fixed.kind === "x" ? locateX : locateTelegram).push(fixed.item);
  else if (row % 3 === 0) locateTelegram.push(telegram(row, "500", 1000 + row, `Channel ${row % 4}`, filler(row)));
  else locateX.push(tweet(row, String(3_000_000_000 + row), `author${row % 9}`, `Author ${row % 9}`, filler(row)));
}

const v4 = (id: string, user: string, author: string, extra: Record<string, unknown> = {}) => ({ id: `x:${id}`, link: xStatus(user, id), author, ...extra });
const locateSummary = {
  ...snapshot,
  success: true, status: "cached", error: null,
  period: { ...snapshot.period, scope: "12h", label: "最近 12 小时", signalContentVersion: 4 },
  summary: {
    ...snapshot.summary,
    headline: "定位回归夹具。",
    stocks: [
      { target: "NVDA", opinions: [
        { author: "川沐", view: "自研芯片不改变算力需求。", sources: [v4(ids.chuanmu, "chuanmu", "川沐")] },
        { author: "Wayne Liang", view: "收盘买、盘前卖。", sources: [v4(ids.wayne, "wayneliang", "Wayne Liang", { layer: "reply", container: { id: `x:${ids.kawz}`, link: xStatus("KawzInvests", ids.kawz) } })] },
        { author: "Arcus Eddie (Epic)", view: "25% 配置不变。", sources: [v4(ids.eddie, "arcuseddie", "Arcus Eddie (Epic)", { layer: "quote", container: { id: `x:${ids.fengmi}`, link: xStatus("fengmi", ids.fengmi) } })] },
      ] },
      { target: "AMD", opinions: [
        // Review #71-2: the cached container now quotes a different post.
        { author: "错位引用", view: "容器已不再引用该原帖。", sources: [v4(ids.stale, "wayneliang", "Wayne Liang", { layer: "reply", container: { id: `x:${ids.kawz}`, link: xStatus("KawzInvests", ids.kawz) } })] },
      ] },
      { target: "TSLA", opinions: [
        { author: "Jayden Wei", view: "Robotaxi 体验顺畅。", sources: [v4(ids.jayden, "jaydenwei", "Jayden Wei", { layer: "quote", container: { id: `x:${ids.benmo}`, link: xStatus("benmo", ids.benmo) } })] },
      ] },
    ],
    crypto: [
      { target: "BTC", opinions: [
        { author: "狂人说趋势", view: "警惕 Strategy 卖币，先见 3 万。", sources: [v4(ids.btcNew, "kuangren", "狂人说趋势"), v4(ids.btcOld, "kuangren", "狂人说趋势")] },
        { author: "The Kobeissi Letter", view: "美元与利率有大波动。", sources: [{ id: "telegram:1858640084:9268", link: "https://t.me/c1858640084/9268", author: "The Kobeissi Letter" }] },
        // Review #71-1: the very last row of the feed.
        { author: "尾行频道", view: "列表最后一条。", sources: [{ id: `telegram:${TAIL_ID}`, link: `https://t.me/c${TAIL_ID.replace(":", "/")}`, author: "Channel 1" }] },
      ] },
    ],
  },
};

async function openLocateFixture(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await page.addInitScript(() => {
    // Record, at the moment each highlight appears, whether the element is
    // actually visible to the reader (not under the top bar, bottom nav,
    // outside the feed's scroll box, or off to the side on phones).
    const log: { key: string; visible: boolean; detail: string; text: string }[] = [];
    Object.defineProperty(window, "__locateLog", { value: log });
    const keyOf = (element: Element) => {
      const html = element as HTMLElement;
      return html.dataset.signalFeedItemId ? `row:${html.dataset.signalFeedMemberIds}`
        : html.dataset.signalFeedGroupMember ? `member:${html.dataset.signalFeedGroupMember}`
        : html.dataset.signalFeedQuoteOf ? `quote:${html.dataset.signalFeedQuoteOf}`
        : html.hasAttribute("data-signal-feed-member-quote") ? `member-quote:${html.closest<HTMLElement>("[data-signal-feed-group-member]")?.dataset.signalFeedGroupMember}`
        : "unknown";
    };
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      let top = 0;
      let bottom = window.innerHeight;
      const bar = document.querySelector("[data-workspace-topbar]")?.getBoundingClientRect();
      if (bar && bar.height > 0 && bar.top <= 1) top = bar.bottom;
      const nav = document.querySelector('nav[aria-label="Mobile primary navigation"]')?.getBoundingClientRect();
      if (nav && nav.height > 0) bottom = Math.min(bottom, nav.top);
      const timeline = document.querySelector("[data-signal-feed-timeline]");
      if (timeline && getComputedStyle(timeline).overflowY === "auto" && timeline.scrollHeight > timeline.clientHeight + 1) {
        const scrollBox = timeline.getBoundingClientRect();
        top = Math.max(top, scrollBox.top);
        bottom = Math.min(bottom, scrollBox.bottom);
      }
      // A point inside the element's first visible line must hit the element.
      const y = Math.max(box.top, top) + 6;
      const x = Math.min(Math.max(box.left + 24, 1), width - 1);
      const hit = y < bottom ? document.elementFromPoint(x, y) : null;
      const ok = box.top >= top - 2 && box.top < bottom - 24 && box.left >= -2 && box.right <= width + 2 && Boolean(hit && element.contains(hit));
      return { ok, detail: `top=${Math.round(box.top)} bottom=${Math.round(box.bottom)} left=${Math.round(box.left)} region=${Math.round(top)}..${Math.round(bottom)}` };
    };
    const record = (element: Element) => {
      const state = visible(element);
      log.push({ key: keyOf(element), visible: state.ok, detail: state.detail, text: (element.textContent ?? "").slice(0, 400) });
    };
    new MutationObserver((records) => {
      for (const mutation of records) {
        const element = mutation.target as Element;
        if (mutation.type === "attributes" && element.getAttribute("data-signal-feed-located") === "true") record(element);
        // A highlight may also arrive with a freshly rendered card.
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const located of [node, ...node.querySelectorAll('[data-signal-feed-located="true"]')]) {
            if (located.getAttribute("data-signal-feed-located") === "true") record(located);
          }
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-signal-feed-located"] });
    Object.defineProperty(window, "__locateVisible", { value: (element: Element) => visible(element) });
    // Live updates: tests push server events with window.__emitServerEvent.
    const listeners: { source: FixtureEventSource; type: string; listener: (event: MessageEvent) => void }[] = [];
    class FixtureEventSource {
      static CLOSED = 2;
      readyState = 1;
      constructor(public url: string) {}
      addEventListener(type: string, listener: (event: MessageEvent) => void) { listeners.push({ source: this, type, listener }); }
      removeEventListener() {}
      close() { this.readyState = 2; }
    }
    window.EventSource = FixtureEventSource as unknown as typeof EventSource;
    Object.defineProperty(window, "__emitServerEvent", { value: (url: string, type: string, payload: unknown) => {
      for (const entry of listeners) {
        if (entry.source.readyState !== 2 && entry.source.url.includes(url) && entry.type === type) {
          entry.listener(new MessageEvent(type, { data: JSON.stringify(payload) }));
        }
      }
    } });
  });
  const telegramSnapshot = { ...telegramFeed, feed: locateTelegram };
  const xSnapshot = { provider: "6551", baseUrl: "", isConfigured: true, isConnected: true, status: "live", watchAccounts: [], trackedKeywords: [], feed: locateX, note: "", errors: [] };
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/login") return route.continue();
    if (path === "/api/telegram") return route.fulfill({ json: telegramSnapshot });
    if (path === "/api/x") return route.fulfill({ json: xSnapshot });
    if (path === "/api/signal-summary" || path === "/api/alpha-summary") return route.fulfill({ json: locateSummary });
    if (path === "/api/deployment-version") return route.fulfill({ json: { version: null } });
    return route.fulfill({ json: { success: false, status: "empty", points: [], records: [], daily: [], errors: [], error: null } });
  });
  // Media arrives late and at a different size than reserved: the card heights
  // change around the target while the jump is in progress.
  await page.route("https://media.fixture/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 900));
    await route.fulfill({ contentType: "image/png", body: LATE_IMAGE });
  });
  await page.context().route(xStatus("jaydenwei", ids.jayden), (route) => route.fulfill({ contentType: "text/html", body: "<title>Jayden original</title>" }));
  await page.context().route(xStatus("wayneliang", ids.stale), (route) => route.fulfill({ contentType: "text/html", body: "<title>Stale original</title>" }));
  await page.goto("/login?next=%2F");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/$/);
  const warning = page.getByRole("alertdialog");
  if (await warning.isVisible()) await warning.getByRole("button", { name: "知道了", exact: true }).click();
  const feed = page.locator("section[data-signal-feed-pane][data-mobile-command-feed]");
  await expect(feed.locator("article[data-signal-feed-item-id]").first()).toBeVisible();
  await expect(feed.locator(`article[data-signal-feed-member-ids*='"x:${ids.chuanmu}"']`)).toHaveCount(0);
  return feed;
}

// Visible to the reader: a point inside the element hits the element itself
// (not a blank page, the sticky top bar or the bottom navigation).
async function trulyVisible(target: Locator) {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = Math.min(Math.max(box.left + 12, 1), document.documentElement.clientWidth - 1);
    const y = box.top + Math.min(10, box.height / 2);
    const hit = y > 0 && y < window.innerHeight ? document.elementFromPoint(x, y) : null;
    return Boolean(hit && element.contains(hit));
  });
}

// Bring a summary link to the middle of the window before tapping it. Left to
// Playwright, a link under the phone's bottom bar is retried with
// scrollIntoView({inline: "end"}), which also nudges the sideways panel pager
// and flips the page to the feed (a test artifact; fingers scroll vertically).
async function tap(link: Locator) {
  await link.evaluate((element) => {
    const box = element.getBoundingClientRect();
    window.scrollBy({ top: box.top + box.height / 2 - window.innerHeight / 2, behavior: "instant" });
  });
  await link.click();
}

async function summaryPane(page: Page, mobile: boolean) {
  if (mobile) await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
  const pane = page.locator("[data-signal-summary-pane]");
  const headline = pane.locator("[data-signal-summary-headline]");
  await expect(headline).toHaveText("定位回归夹具。");
  await expect(headline).toBeVisible();
  if (mobile) {
    // Let the smooth swipe finish: clicking mid-swipe stops the pager halfway
    // and the page flips between panels (a test race, not a locate issue).
    await pane.evaluate((element) => new Promise<void>((resolve) => {
      let last = Number.NaN;
      let still = 0;
      const step = () => {
        const left = element.getBoundingClientRect().left;
        still = Math.abs(left - last) < 0.5 && Math.abs(left) < 40 ? still + 1 : 0;
        last = left;
        if (still >= 5) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }));
    // Review #71-4: an old locate task must not drag the page away afterwards.
    await expect.poll(() => trulyVisible(headline), { timeout: 4000 }).toBe(true);
  }
  return pane;
}

async function expectLocated(page: Page, target: Locator, key: string) {
  await expect(target).toHaveAttribute("data-signal-feed-located", "true", { timeout: 8000 });
  const log = await page.evaluate(() => Reflect.get(window, "__locateLog") as { key: string; visible: boolean; detail: string }[]);
  const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
  const entry = log.filter((item) => kind === "row" ? item.key.startsWith("row:") && item.key.includes(`"${id}"`) : item.key === key).at(-1);
  expect(entry, `highlight logged for ${key}`).toBeTruthy();
  expect(entry!.visible, `on screen when the highlight began: ${entry!.detail}`).toBe(true);
  // Still on screen after late media settled around it.
  await page.waitForTimeout(1200);
  const later = await target.evaluate((element) => (Reflect.get(window, "__locateVisible") as (element: Element) => { ok: boolean; detail: string })(element));
  expect(later.ok, `still on screen: ${later.detail}`).toBe(true);
}

for (const viewport of [{ width: 1440, height: 880 }, { width: 390, height: 844 }]) {
  const mobile = viewport.width < 1024;
  test(`Summary authors land on the exact post across 130 mixed rows at ${viewport.width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const feed = await openLocateFixture(page, viewport);
    // X rows are grouped by their canonical status URL; find them by member id.
    const row = (id: string) => feed.locator(`article[data-signal-feed-member-ids*='"${id}"']`);

    // 1. A far own row (川沐 NVDA, row 96): long jump through estimated heights.
    let pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "川沐", exact: true }));
    if (mobile) await expect(page.getByRole("tab", { name: "最新推送", exact: true })).toHaveAttribute("aria-selected", "true");
    await expectLocated(page, row(`x:${ids.chuanmu}`), `row:x:${ids.chuanmu}`);
    await page.screenshot({ path: `test-results/feed-locate-row-${viewport.width}.png` });

    // 2. Wayne Liang wrote the replied-to post inside KawzInvests' reply.
    pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "Wayne Liang", exact: true }));
    const replyBlock = row(`x:${ids.kawz}`).locator("[data-signal-feed-quote-of]");
    await expectLocated(page, replyBlock, `quote:x:${ids.kawz}`);
    await expect(replyBlock).toContainText("收盘买");
    await expect(row(`x:${ids.kawz}`)).not.toHaveAttribute("data-signal-feed-located", "true");
    await page.screenshot({ path: `test-results/feed-locate-quote-${viewport.width}.png` });

    // 3. Several sources: the author goes to the first, numbered links to each.
    pane = await summaryPane(page, mobile);
    const btc = pane.getByRole("region", { name: "币圈", exact: true });
    await expect(btc.getByRole("link", { name: "狂人说趋势 来源 1", exact: true })).toBeVisible();
    await tap(btc.getByRole("link", { name: "狂人说趋势 来源 2", exact: true }));
    await expectLocated(page, row(`x:${ids.btcOld}`), `row:x:${ids.btcOld}`);
    await expect(row(`x:${ids.btcNew}`)).not.toHaveAttribute("data-signal-feed-located", "true");

    // 4. A folded group member opens its group and is highlighted itself.
    pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "The Kobeissi Letter", exact: true }));
    const member = feed.locator('[data-signal-feed-group-member="telegram:1858640084:9268"]');
    await expectLocated(page, member, "member:telegram:1858640084:9268");
    await expect(member.locator("xpath=ancestor::details")).toHaveAttribute("open", "");
    await page.screenshot({ path: `test-results/feed-locate-member-${viewport.width}.png` });

    // 5. Rapid clicks: the newest request wins and only it is highlighted.
    pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "狂人说趋势", exact: true }));
    if (mobile) await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
    await tap(pane.getByRole("link", { name: "Arcus Eddie (Epic)", exact: true }));
    const quoteBlock = row(`x:${ids.fengmi}`).locator("[data-signal-feed-quote-of]");
    await expectLocated(page, quoteBlock, `quote:x:${ids.fengmi}`);
    await expect(feed.locator('[data-signal-feed-located="true"]')).toHaveCount(1);

    // 6. The reader scrolling right after a click cancels the jump.
    pane = await summaryPane(page, mobile);
    const before = (await page.evaluate(() => (Reflect.get(window, "__locateLog") as unknown[]).length));
    await pane.getByRole("link", { name: "川沐", exact: true }).evaluate((link) => {
      (link as HTMLElement).click();
      document.querySelector("[data-signal-feed-timeline]")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 120 }));
    });
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => (Reflect.get(window, "__locateLog") as unknown[]).length)).toBe(before);
    await expect(feed.locator('[data-signal-feed-located="true"]')).toHaveCount(0);

    // 8. Review #71-1: the very last row (feed box at its end, window takes the rest).
    pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "尾行频道", exact: true }));
    await expectLocated(page, row(`telegram:${TAIL_ID}`), `row:telegram:${TAIL_ID}`);

    // 9. Review #71-2: a container that no longer quotes the post opens the original instead.
    pane = await summaryPane(page, mobile);
    const staleOpened = context.waitForEvent("page");
    await tap(pane.getByRole("link", { name: "错位引用", exact: true }));
    const stale = await staleOpened;
    await expect(stale).toHaveURL(xStatus("wayneliang", ids.stale));
    await stale.close();
    await expect(row(`x:${ids.kawz}`).locator("[data-signal-feed-quote-of]")).not.toHaveAttribute("data-signal-feed-located", "true");

    // 10. Review #71-4: other navigation takes over a running locate task.
    pane = await summaryPane(page, mobile);
    const chuanmu = row(`x:${ids.chuanmu}`);
    if (mobile) {
      // Back to the summary right after the jump started: the page stays on the summary.
      await tap(pane.getByRole("link", { name: "川沐", exact: true }));
      await page.getByRole("tab", { name: "AI 总结", exact: true }).click();
      await page.waitForTimeout(1500);
      expect(await trulyVisible(pane.locator("[data-signal-summary-headline]"))).toBe(true);
    } else {
      // "Jump to oldest" right after a located highlight wins over the hold phase.
      await tap(pane.getByRole("link", { name: "川沐", exact: true }));
      await expect(chuanmu).toHaveAttribute("data-signal-feed-located", "true", { timeout: 8000 });
      await page.getByRole("button", { name: "跳到最早消息", exact: true }).click();
      await page.waitForTimeout(1500);
      expect(await trulyVisible(row(`telegram:${TAIL_ID}`))).toBe(true);
      expect(await trulyVisible(chuanmu)).toBe(false);
      // A click the feed cannot answer (opens a tab) still ends the old task.
      // Both clicks land in the same task, before the first jump's first frame.
      const logBefore = await page.evaluate(() => (Reflect.get(window, "__locateLog") as unknown[]).length);
      const jaydenOpened = context.waitForEvent("page");
      const wayneLink = await pane.getByRole("link", { name: "Wayne Liang", exact: true }).elementHandle();
      const jaydenLink = await pane.getByRole("link", { name: "Jayden Wei", exact: true }).elementHandle();
      await page.evaluate(([first, second]) => { (first as HTMLElement).click(); (second as HTMLElement).click(); }, [wayneLink, jaydenLink]);
      await (await jaydenOpened).close();
      await page.waitForTimeout(2000);
      expect(await page.evaluate(() => (Reflect.get(window, "__locateLog") as unknown[]).length)).toBe(logBefore);
      await expect(feed.locator('[data-signal-feed-located="true"]')).toHaveCount(0);
    }

    // 7. A post whose carrier is not loaded opens the real original post.
    pane = await summaryPane(page, mobile);
    const opened = context.waitForEvent("page");
    await tap(pane.getByRole("link", { name: "Jayden Wei", exact: true }));
    const original = await opened;
    await expect(original).toHaveURL(xStatus("jaydenwei", ids.jayden));
    await original.close();

    const log = await page.evaluate(() => Reflect.get(window, "__locateLog") as { key: string; visible: boolean; detail: string }[]);
    expect(log.filter((entry) => !entry.visible)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

// Review #71-1: short and partly covered viewports (desktop layout, the feed
// box partly or entirely below the window).
for (const viewport of [{ width: 1366, height: 768 }, { width: 1100, height: 500 }]) {
  test(`Tail row and long jumps land on screen at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const feed = await openLocateFixture(page, viewport);
    const row = (id: string) => feed.locator(`article[data-signal-feed-member-ids*='"${id}"']`);
    let pane = await summaryPane(page, false);
    await tap(pane.getByRole("link", { name: "尾行频道", exact: true }));
    await expectLocated(page, row(`telegram:${TAIL_ID}`), `row:telegram:${TAIL_ID}`);
    pane = await summaryPane(page, false);
    await tap(pane.getByRole("link", { name: "川沐", exact: true }));
    await expectLocated(page, row(`x:${ids.chuanmu}`), `row:x:${ids.chuanmu}`);
    await page.screenshot({ path: `test-results/feed-locate-short-${viewport.width}x${viewport.height}.png` });
    const log = await page.evaluate(() => Reflect.get(window, "__locateLog") as { key: string; visible: boolean; detail: string }[]);
    expect(log.filter((entry) => !entry.visible)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

// Final review #71 (P2): the same reply card swaps what it quotes while the
// jump is under way, or right after the highlight appeared. Somebody else's
// quotation must never carry the highlight.
const swappedKawz = tweet(70, ids.kawz, "KawzInvests", "KawzInvests", "Same here.",
  quoted("2133291626999999999", "other", "Test author", "DIFFERENT QUOTATION", "reply"));
const rehostId = "2133400000000000001";
const rehost = { ...tweet(0, rehostId, "rehost", "Rehost", "Still the best plan.",
  quoted(ids.wayne, "wayneliang", "Wayne Liang", "NVDA 收盘买，盘前卖出，吃隔夜跳空。", "reply")), createdAt: new Date(BASE_TIME + 60_000).toISOString() };
const xEvent = (feed: unknown[]) => ({ provider: "6551", baseUrl: "", isConfigured: true, isConnected: true, status: "live", watchAccounts: [], trackedKeywords: [], feed, note: "", errors: [] });

async function openSwapFixture(page: Page, viewport: { width: number; height: number }) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const feed = await openLocateFixture(page, viewport);
  const row = (id: string) => feed.locator(`article[data-signal-feed-member-ids*='"${id}"']`);
  const emit = (payload: unknown) => page.evaluate((body) =>
    (Reflect.get(window, "__emitServerEvent") as (url: string, type: string, payload: unknown) => void)("/api/x/events", "x-snapshot", body), payload);
  const lit = () => page.evaluate(() => Reflect.get(window, "__locateLog") as { key: string; visible: boolean; text: string }[]);
  const wrongLit = feed.locator('[data-signal-feed-located="true"]', { hasText: /DIFFERENT QUOTATION|UNRELATED/ });
  return { errors, feed, row, emit, lit, wrongLit };
}

for (const viewport of [{ width: 1440, height: 880 }, { width: 390, height: 844 }]) {
  const mobile = viewport.width < 1024;
  test(`A live quote swap during the jump never lights another post at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const { errors, row, lit, wrongLit } = await openSwapFixture(page, viewport);
    // The update arrives with the click, so the jump starts from the old feed
    // and the swap renders (as a transition) a little later: the card now
    // quotes somebody else, and another card quotes the same post. Depending
    // on how soon React renders the transition, the jump moves on to that
    // card, or the highlight on the old quotation (still Wayne's when it lit)
    // ends with the swap.
    const pane = await summaryPane(page, mobile);
    await page.evaluate(([early]) => {
      document.addEventListener("click", () => {
        (Reflect.get(window, "__emitServerEvent") as (url: string, type: string, payload: unknown) => void)("/api/x/events", "x-snapshot", early);
      }, { capture: true, once: true });
    }, [xEvent([swappedKawz, rehost])]);
    await tap(pane.getByRole("link", { name: "Wayne Liang", exact: true }));
    // The update rendered (the old card may have left the render window).
    await expect(row(`x:${rehostId}`)).toHaveCount(1);
    await expect(wrongLit).toHaveCount(0, { timeout: 100 });
    await page.waitForTimeout(1500);
    await expect(wrongLit).toHaveCount(0);
    expect((await lit()).filter((entry) => /DIFFERENT QUOTATION|UNRELATED/.test(entry.text)), "somebody else's quotation never lit").toEqual([]);
    const moved = (await lit()).filter((entry) => entry.key === `quote:x:${rehostId}`);
    for (const entry of moved) expect(entry.visible, "the card still quoting the post is on screen when lit").toBe(true);
    test.info().annotations.push({ type: "path", description: moved.length ? "jump moved to the other card" : "highlight ended with the swap" });
    expect(errors).toEqual([]);
  });

  test(`A live quote swap right after the highlight ends it at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const { errors, feed, row, emit, lit, wrongLit } = await openSwapFixture(page, viewport);
    const kawzQuote = row(`x:${ids.kawz}`).locator("[data-signal-feed-quote-of]");
    const pane = await summaryPane(page, mobile);
    await tap(pane.getByRole("link", { name: "Wayne Liang", exact: true }));
    await expect(kawzQuote).toHaveAttribute("data-signal-feed-located", "true", { timeout: 8000 });
    await page.waitForTimeout(23);
    await emit(xEvent([swappedKawz]));
    await expect(kawzQuote).toContainText("DIFFERENT QUOTATION");
    await expect(kawzQuote).not.toHaveAttribute("data-signal-feed-located", "true", { timeout: 100 });
    await page.waitForTimeout(750);
    await expect(feed.locator('[data-signal-feed-located="true"]')).toHaveCount(0);
    await expect(wrongLit).toHaveCount(0);
    expect((await lit()).filter((entry) => /DIFFERENT QUOTATION|UNRELATED/.test(entry.text))).toEqual([]);
    expect(errors).toEqual([]);
  });
}
