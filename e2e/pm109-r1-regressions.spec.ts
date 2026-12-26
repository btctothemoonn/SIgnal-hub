import { expect, test, type Page } from "@playwright/test";

async function login(page: Page, nextPath: string) {
  await page.goto(`/login?next=${encodeURIComponent(nextPath)}`);
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(`${nextPath === "/" ? "/$" : `${nextPath}$`}`));
}

const emptyTgSnapshot = {
  provider: "telegram",
  mode: "mtproto",
  isConfigured: true,
  isConnected: true,
  status: "live",
  channels: [],
  feed: [],
  note: "",
  errors: [],
};

const emptyXSnapshot = {
  provider: "6551",
  baseUrl: "",
  isConfigured: true,
  isConnected: true,
  status: "live",
  watchAccounts: [],
  trackedKeywords: [],
  feed: [],
  note: "",
  errors: [],
};

const tgWithItem = {
  ...emptyTgSnapshot,
  feed: [
    {
      id: "alpha:r1-1",
      channelRef: "alpha",
      channelTitle: "Alpha TG",
      channelUsername: "alpha",
      channelId: "11",
      channelLink: "https://t.me/alpha",
      channelAvatar: null,
      messageUrl: "https://t.me/alpha/1",
      text: "R1 test telegram signal",
      createdAt: "2026-12-26T05:59:00.000Z",
      views: 10,
      forwards: 0,
      origin: "history",
      media: null,
      translation: null,
      quotedMessage: null,
    },
  ],
};

const emptySummary = {
  success: true,
  status: "empty",
  configured: false,
  summary: null,
  generatedAt: null,
  itemCount: 0,
  period: { scope: "12h", audience: "signals", label: "最近 12 小时", timeZone: "Asia/Shanghai" },
  sourceCounts: { telegram: 0, x: 0, stocks: 0 },
  error: null,
};

async function installControllableEventSource(page: Page) {
  await page.addInitScript(() => {
    type Handler = ((ev: Event) => void) | null;
    type FakeES = {
      url: string;
      readyState: number;
      onopen: Handler;
      onerror: Handler;
      listeners: Map<string, ((event: MessageEvent<string>) => void)[]>;
      close: () => void;
    };
    const streams: FakeES[] = [];
    class FixtureEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 1;
      onopen: Handler = null;
      onerror: Handler = null;
      listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
      constructor(public url: string) {
        streams.push(this);
        setTimeout(() => {
          if (this.readyState !== 2) this.onopen?.(new Event("open"));
        }, 20);
      }
      addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
      }
      close() {
        this.readyState = 2;
      }
    }
    window.EventSource = FixtureEventSource as unknown as typeof EventSource;
    Object.defineProperty(window, "__sse", {
      value: {
        error(urlPart: string) {
          for (const s of streams.filter(x => x.url.includes(urlPart) && x.readyState !== 2)) {
            s.onerror?.(new Event("error"));
          }
        },
        open(urlPart: string) {
          for (const s of streams.filter(x => x.url.includes(urlPart) && x.readyState !== 2)) {
            s.onopen?.(new Event("open"));
          }
        },
        emit(urlPart: string, type: string, data: unknown) {
          const payload = JSON.stringify(data);
          for (const s of streams.filter(x => x.url.includes(urlPart) && x.readyState !== 2)) {
            for (const fn of s.listeners.get(type) || []) {
              fn(new MessageEvent(type, { data: payload }));
            }
          }
        },
      },
    });
  });
}

async function stubHomeAuxApis(page: Page) {
  await page.route("**/api/signal-summary**", (route) => route.fulfill({ json: emptySummary }));
  await page.route("**/api/alpha-summary**", (route) => route.fulfill({ json: emptySummary }));
  await page.route("**/api/stocks-hynix-premium**", (route) =>
    route.fulfill({ json: { success: false, status: "empty", points: [], error: null } }),
  );
  await page.route("**/api/eqn-news/stream*", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" }),
  );
}

test("R1-2a/b: brief SSE restart (3.3s) and repeated 2s reconnects never flash error while REST is healthy", async ({ page }) => {
  await installControllableEventSource(page);
  await stubHomeAuxApis(page);
  await page.route(/\/api\/telegram(\?|$)/, (route) => route.fulfill({ json: tgWithItem }));
  await page.route(/\/api\/x(\?|$)/, (route) => route.fulfill({ json: emptyXSnapshot }));

  await login(page, "/");
  await expect(page.getByText("R1 test telegram signal")).toBeVisible();

  // Case a: server restart disconnects both streams for 3.3s then reconnects.
  await page.evaluate(() => {
    const sse = (window as unknown as { __sse: { error: (u: string) => void; open: (u: string) => void } }).__sse;
    sse.error("/api/telegram/events");
    sse.error("/api/x/events");
  });
  await page.waitForTimeout(1500);
  await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
  await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
  await page.waitForTimeout(1800);
  await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
  await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
  await page.evaluate(() => {
    const sse = (window as unknown as { __sse: { open: (u: string) => void } }).__sse;
    sse.open("/api/telegram/events");
    sse.open("/api/x/events");
  });

  // Case b: repeated disconnect/reconnect every 2s across 4 cycles (8s) -> zero red flashes.
  for (let i = 0; i < 4; i += 1) {
    await page.evaluate(() => {
      const sse = (window as unknown as { __sse: { error: (u: string) => void } }).__sse;
      sse.error("/api/telegram/events");
      sse.error("/api/x/events");
    });
    await page.waitForTimeout(1000);
    await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
    await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
    await page.evaluate(() => {
      const sse = (window as unknown as { __sse: { open: (u: string) => void } }).__sse;
      sse.open("/api/telegram/events");
      sse.open("/api/x/events");
    });
    await page.waitForTimeout(500);
  }
});

test("R1-2c: SSE unavailable while REST succeeds stays green after subsequent SSE errors (past 2.3s)", async ({ page }) => {
  await installControllableEventSource(page);
  await stubHomeAuxApis(page);
  await page.route(/\/api\/telegram(\?|$)/, (route) => route.fulfill({ json: tgWithItem }));
  await page.route(/\/api\/x(\?|$)/, (route) => route.fulfill({ json: emptyXSnapshot }));

  await login(page, "/");
  await expect(page.getByText("R1 test telegram signal")).toBeVisible();

  // Trigger repeated SSE errors (at 0s and 2.3s) while REST is healthy.
  await page.evaluate(() => {
    const sse = (window as unknown as { __sse: { error: (u: string) => void } }).__sse;
    sse.error("/api/telegram/events");
    sse.error("/api/x/events");
  });
  await page.waitForTimeout(2300);
  await page.evaluate(() => {
    const sse = (window as unknown as { __sse: { error: (u: string) => void } }).__sse;
    sse.error("/api/telegram/events");
    sse.error("/api/x/events");
  });
  await page.waitForTimeout(500);
  await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
  await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("尚未取得最新信号数据");
});

test("R1-2d: TG REST+SSE fail while X succeeds with empty feed shows error and NEVER 暂无已采集信号", async ({ page }) => {
  await installControllableEventSource(page);
  await stubHomeAuxApis(page);
  await page.route(/\/api\/telegram(\?|$)/, (route) =>
    route.fulfill({ status: 503, json: { error: "TG down" } }),
  );
  await page.route(/\/api\/x(\?|$)/, (route) => route.fulfill({ json: emptyXSnapshot }));

  await login(page, "/");
  await page.evaluate((xSnap) => {
    const sse = (window as unknown as {
      __sse: { error: (u: string) => void; emit: (u: string, t: string, d: unknown) => void };
    }).__sse;
    sse.error("/api/telegram/events");
    sse.emit("/api/x/events", "x-snapshot", xSnap);
  }, emptyXSnapshot);

  const errorBox = page.locator("[data-signal-feed-error]");
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText("Telegram");
  await expect(page.locator("body")).not.toContainText("暂无已采集信号");
});

test("R2-1: real live SSE stays green when /api/telegram + /api/x (or X only) return a one-off 502 on focus after 16s", async ({ page }) => {
  test.setTimeout(90_000);
  await stubHomeAuxApis(page);

  let failTgOnce = false;
  let failXOnce = false;
  let serveTgItem = false;
  let tg502Count = 0;
  let x502Count = 0;

  await page.route(/\/api\/telegram(\?|$)/, async (route) => {
    if (failTgOnce) {
      failTgOnce = false;
      tg502Count += 1;
      await route.fulfill({ status: 502, json: { error: "Bad Gateway" } });
      return;
    }
    if (serveTgItem) {
      await route.fulfill({ json: tgWithItem });
      return;
    }
    await route.continue();
  });
  await page.route(/\/api\/x(\?|$)/, async (route) => {
    if (failXOnce) {
      failXOnce = false;
      x502Count += 1;
      await route.fulfill({ status: 502, json: { error: "Bad Gateway" } });
      return;
    }
    await route.continue();
  });

  const tgStreamReady = page.waitForResponse(
    (res) => res.url().includes("/api/telegram/events") && res.status() === 200,
  );
  const xStreamReady = page.waitForResponse(
    (res) => res.url().includes("/api/x/events") && res.status() === 200,
  );

  await login(page, "/");
  await Promise.all([tgStreamReady, xStreamReady]);

  // Step 1 (empty feed): wait 16s (past the 15s focus refresh throttle), then fail both /api/telegram and /api/x once on focus.
  await page.waitForTimeout(16_000);
  failTgOnce = true;
  failXOnce = true;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => tg502Count).toBe(1);
  await expect.poll(() => x502Count).toBe(1);

  await page.waitForTimeout(3_000);
  await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
  await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("尚未取得最新信号数据");
  await expect(page.locator("body")).not.toContainText("暂时无法更新，当前显示旧数据");

  // Step 2 (populated feed): wait another 16s, let /api/telegram return an item while only /api/x fails 502 once on focus -> still stays green.
  await page.waitForTimeout(16_000);
  serveTgItem = true;
  failXOnce = true;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => x502Count).toBe(2);
  await expect(page.getByText("R1 test telegram signal")).toBeVisible();

  await page.waitForTimeout(3_000);
  await expect(page.locator("[data-signal-feed-error]")).toHaveCount(0);
  await expect(page.locator("[data-signal-feed-stale]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("尚未取得最新信号数据");
  await expect(page.locator("body")).not.toContainText("暂时无法更新，当前显示旧数据");
});

test("R1-5: Holding add-API dialog clears Key/Secret/error on cancel, Esc, backdrop, close, save success; preserves on save failure", async ({ page }) => {
  let postShouldFail = true;
  await page.route("**/api/holdings/binance*", async (route) => {
    if (route.request().method() === "POST") {
      if (postShouldFail) {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ success: false, error: "API Key 格式无效" }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true }),
        });
      }
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: "请先配置 Binance 只读 API Key" }),
    });
  });

  await login(page, "/holding");

  const openDialog = async () => {
    await page.getByRole("button", { name: "添加 API" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  };
  const keyInput = () => page.getByPlaceholder("输入 Binance API Key");
  const secretInput = () => page.getByPlaceholder("输入 Binance API Secret");

  // 1) Save failure preserves inputs and shows error.
  await openDialog();
  await keyInput().fill("BAD_KEY_123");
  await secretInput().fill("BAD_SECRET_456");
  await page.getByRole("button", { name: "保存并刷新" }).click();
  await expect(page.getByText("API Key 格式无效")).toBeVisible();
  await expect(keyInput()).toHaveValue("BAD_KEY_123");
  await expect(secretInput()).toHaveValue("BAD_SECRET_456");

  // 2) Cancel clears Key, Secret, and error.
  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openDialog();
  await expect(keyInput()).toHaveValue("");
  await expect(secretInput()).toHaveValue("");
  await expect(page.getByText("API Key 格式无效")).toHaveCount(0);

  // 3) Escape clears Key and Secret.
  await keyInput().fill("ESC_KEY");
  await secretInput().fill("ESC_SECRET");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openDialog();
  await expect(keyInput()).toHaveValue("");
  await expect(secretInput()).toHaveValue("");

  // 4) Backdrop click clears Key and Secret.
  await keyInput().fill("BACKDROP_KEY");
  await secretInput().fill("BACKDROP_SECRET");
  await page.getByRole("dialog").click({ position: { x: 4, y: 4 } });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openDialog();
  await expect(keyInput()).toHaveValue("");
  await expect(secretInput()).toHaveValue("");

  // 5) Close button clears Key and Secret.
  await keyInput().fill("CLOSE_KEY");
  await secretInput().fill("CLOSE_SECRET");
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openDialog();
  await expect(keyInput()).toHaveValue("");
  await expect(secretInput()).toHaveValue("");

  // 6) Save success clears Key, Secret, and closes dialog.
  postShouldFail = false;
  await keyInput().fill("GOOD_KEY");
  await secretInput().fill("GOOD_SECRET");
  await page.getByRole("button", { name: "保存并刷新" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openDialog();
  await expect(keyInput()).toHaveValue("");
  await expect(secretInput()).toHaveValue("");
});

test("R1-nice: /news switching channel while offline does not display another channel's cached news", async ({ page }) => {
  const now = Date.now();
  await page.routeWebSocket(/wss:\/\//, () => {});
  await page.route("**/api/trade/status*", (route) =>
    route.fulfill({
      json: {
        enabled: false,
        mode: "disabled",
        unlocked: false,
        unlockExpiresAt: null,
        csrfToken: null,
        accounts: [],
        limits: { maxOrderNotional: 500, maxSymbolNotional: 1000, maxTotalNotional: 3000, maxLeverage: 5, maxDailyLoss: 200, slippagePct: 1 },
        logs: [],
        error: null,
      },
    }),
  );
  await page.route("**/api/eqn-news**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/stream")) {
      await route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
      return;
    }
    if (url.pathname.endsWith("/sources")) {
      await route.fulfill({ json: { sources: [], blocked: [] } });
      return;
    }
    if (url.pathname.endsWith("/market")) {
      await route.fulfill({ json: { symbol: "BTC", venue: "binance", pair: "BTCUSDT", tradable: false, price: null, candles: [], fetchedAt: now, error: null } });
      return;
    }
    const channel = url.searchParams.get("channel") || "all";
    if (channel === "all") {
      await route.fulfill({
        json: {
          items: [
            {
              id: "all-story-1",
              no: 1,
              publishedAt: now - 60_000,
              receivedAt: now,
              channels: ["main"],
              kind: "news",
              source: "eqn",
              sourceName: "方程式",
              title: "主站专属旧新闻标题",
              original: "Main channel story",
              url: "https://eqn.news/1",
              images: [],
              coins: [],
              digest: [],
              score: 50,
            },
          ],
          nextCursor: null,
          status: { enabled: true, connected: true, updatedAt: now, lastMessageAt: now, error: null },
        },
      });
      return;
    }
    await route.fulfill({ status: 503, json: { error: "offline" } });
  });

  await login(page, "/news");
  await expect(page.getByText("主站专属旧新闻标题")).toBeVisible();

  // Switch to 币安 while offline (503): must NOT show 主站专属旧新闻标题 under 币安!
  await page.getByRole("tab", { name: "币安" }).click();
  await expect(page.locator("[data-news-load-error]")).toBeVisible();
  await expect(page.getByText("主站专属旧新闻标题")).toHaveCount(0);
});
