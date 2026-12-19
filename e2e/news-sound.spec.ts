import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { normalizeApeWireMessage } from "../src/lib/apewire-news";
import { normalizeEqnNews } from "../src/lib/eqn-news-core";
import { openEqnNewsStore } from "../src/lib/eqn-news-store";
import { newsSoundVolumeToGain } from "../src/lib/news-sound-audio";
import {
  NEWS_SOUND_DEFAULT_VOLUME,
  NEWS_SOUND_PLAYED_KEY,
  NEWS_SOUND_PREFS_KEY,
  NEWS_SOUND_STATE_KEY,
} from "../src/lib/news-sound-config";

type AudioTelemetry = {
  resumes: number;
  plays: number;
  frequencies: number[];
  masterGains: number[];
  compressors: number;
};

async function installAudioMock(page: Page) {
  await page.addInitScript(() => {
    const telemetry: AudioTelemetry = {
      resumes: 0,
      plays: 0,
      frequencies: [],
      masterGains: [],
      compressors: 0,
    };
    (window as unknown as { __newsSoundTelemetry?: typeof telemetry }).__newsSoundTelemetry = telemetry;

    class MockAudioContext {
      state = "suspended";
      currentTime = 0;
      destination = { kind: "destination" };
      private compressors = new Set<unknown>();
      private listeners = new Set<() => void>();

      createDynamicsCompressor() {
        const makeParam = () => ({
          value: 0,
          setValueAtTime(v: number) {
            this.value = v;
          },
        });
        const comp = {
          threshold: makeParam(),
          knee: makeParam(),
          ratio: makeParam(),
          attack: makeParam(),
          release: makeParam(),
          connect() {},
        };
        this.compressors.add(comp);
        telemetry.compressors += 1;
        return comp;
      }

      createOscillator() {
        const osc = {
          type: "sine",
          frequency: {
            value: 0,
            setValueAtTime(v: number) {
              this.value = v;
              telemetry.frequencies.push(Number(v.toFixed(2)));
            },
          },
          connect() {},
          start() {},
          stop() {},
          onended: null as (() => void) | null,
        };
        return osc;
      }

      createGain() {
        const { destination, compressors } = this;
        const gainNode = {
          gain: {
            value: 0,
            setValueAtTime(v: number) {
              this.value = v;
            },
            linearRampToValueAtTime(v: number) {
              this.value = v;
            },
            exponentialRampToValueAtTime(v: number) {
              this.value = v;
            },
            cancelScheduledValues() {},
          },
          connect(dest: unknown) {
            if (dest === destination || compressors.has(dest)) {
              telemetry.plays += 1;
              telemetry.masterGains.push(gainNode.gain.value);
            }
          },
          disconnect() {},
        };
        return gainNode;
      }

      async resume() {
        telemetry.resumes += 1;
        this.state = "running";
        for (const fn of this.listeners) fn();
      }

      async close() {
        this.state = "closed";
      }

      addEventListener(_type: string, fn: () => void) {
        this.listeners.add(fn);
      }

      removeEventListener(_type: string, fn: () => void) {
        this.listeners.delete(fn);
      }
    }

    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: MockAudioContext,
    });
  });
}

async function readTelemetry(page: Page): Promise<AudioTelemetry> {
  return page.evaluate(
    () =>
      (window as unknown as { __newsSoundTelemetry?: AudioTelemetry }).__newsSoundTelemetry ?? {
        resumes: 0,
        plays: 0,
        frequencies: [],
        masterGains: [],
        compressors: 0,
      },
  );
}

async function login(page: Page, next = "/news") {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(next.replace(/[?]/g, "\\?").replace(/[.*+^${}()|[\]]/g, "\\$&")));
}

function openTestNewsStore() {
  const runtimeDir = process.env.SIGNAL_E2E_RUNTIME_DIR!;
  return openEqnNewsStore(join(runtimeDir, "eqn-news", "news.sqlite"));
}

test("default sound switches are all off, per-channel/source switches persist across /news and /settings", async ({ page }, testInfo) => {
  await installAudioMock(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  const now = Date.now();
  const store = openTestNewsStore();
  try {
    store.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 9001,
          text: "ApeWire 测试快讯：BTC 突破关键阻力\n\n$BTC\n\n@apewirenews",
          date: now - 30_000,
        },
        now,
      )!,
    );
    store.upsert(
      normalizeEqnNews(
        {
          no: 90001,
          time: now - 25_000,
          source: "EquationNews",
          channels: ["main", "binance"],
          zh: "EquationNews 测试新闻：币安新公告",
          en: "EquationNews test story",
        },
        "mcp",
        now,
      )!,
    );
    store.upsert(
      normalizeEqnNews(
        {
          no: 90002,
          time: now - 20_000,
          source: "Tradfin",
          channels: ["tradfi"],
          zh: "Tradfin 测试：NVDA 盘后异动",
          en: "Tradfin test: NVDA moves after hours",
        },
        "mcp",
        now,
      )!,
    );
  } finally {
    store.close();
  }

  await page.routeWebSocket(/wss:\/\//, () => {});
  await login(page, "/news");

  // Default state: all switches off, no unlock prompt rendered.
  await expect(page.locator("[data-news-sound-unlock]")).toHaveCount(0);
  const binanceBell = page.getByRole("button", { name: "币安提示音", exact: true });
  await expect(binanceBell).toHaveAttribute("aria-pressed", "false");

  // Enable channel bell directly in channel filter bar.
  await binanceBell.click();
  await expect(binanceBell).toHaveAttribute("aria-pressed", "true");

  // Filter source to ApeWire and toggle its quick sound bell.
  await page.getByRole("combobox", { name: "新闻来源" }).selectOption("apewire");
  const apeQuickBell = page.getByRole("button", { name: "ApeWire 提示音", exact: true });
  await expect(apeQuickBell).toHaveAttribute("aria-pressed", "false");
  await apeQuickBell.click();
  await expect(apeQuickBell).toHaveAttribute("aria-pressed", "true");

  // Open sound settings drawer from toolbar and verify both rules + screenshot.
  await page.getByRole("button", { name: "新闻提示音设置", exact: true }).click();
  const soundDrawer = page.locator('[data-news-sound-settings="terminal"]');
  await expect(soundDrawer).toBeVisible();
  await expect(soundDrawer.getByRole("button", { name: "频道 币安 提示音", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(soundDrawer.getByRole("button", { name: "来源 ApeWire 提示音", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(soundDrawer.getByRole("checkbox", { name: "新闻提示音总开关" })).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("news-sound-switches.png") });

  // Reload /news and verify persistence.
  await page.reload();
  await expect(page.getByRole("button", { name: "币安提示音", exact: true })).toHaveAttribute("aria-pressed", "true");

  // Navigate to /settings -> 重要通知 and verify sync + master switch toggle.
  await page.goto("/settings");
  await page.getByRole("button", { name: "重要通知", exact: true }).click();
  const settingsCard = page.locator('[data-news-sound-settings="card"]');
  await expect(settingsCard).toBeVisible();
  await expect(settingsCard.getByRole("button", { name: "频道 币安 提示音", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(settingsCard.getByRole("button", { name: "来源 ApeWire 提示音", exact: true })).toHaveAttribute("aria-pressed", "true");

  const masterToggle = settingsCard.getByRole("checkbox", { name: "新闻提示音总开关" });
  await masterToggle.uncheck();
  await expect(masterToggle).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("settings-news-sound.png") });

  await page.reload();
  await page.getByRole("button", { name: "重要通知", exact: true }).click();
  await expect(page.locator('[data-news-sound-settings="card"]').getByRole("checkbox", { name: "新闻提示音总开关" })).not.toBeChecked();
});

test("non-news page shows unlock prompt, unlocks on click, plays chime on live matching SSE news, and suppresses backfill/duplicates", async ({ page }, testInfo) => {
  await installAudioMock(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  const baseNow = Date.now();
  const store = openTestNewsStore();
  try {
    // Baseline item existing before page opens must NOT ring.
    store.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 9101,
          text: "基线已存在的 ApeWire 快讯\n\n@apewirenews",
          date: baseNow - 20_000,
        },
        baseNow,
      )!,
    );
  } finally {
    store.close();
  }

  await login(page, "/alerts");
  await page.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, channels: ["tradfi"], sources: ["apewire"] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  // Fresh navigation to non-news page /alerts without user gesture yet.
  await page.goto("/alerts");
  const unlockPrompt = page.locator("[data-news-sound-unlock]");
  await expect(unlockPrompt).toBeVisible();
  await expect(unlockPrompt).toContainText("点一下开启新闻提示音");
  await page.screenshot({ path: testInfo.outputPath("news-sound-unlock-prompt.png") });

  // Wait briefly to confirm baseline load produced 0 chimes.
  await page.waitForTimeout(800);
  expect((await readTelemetry(page)).plays).toBe(0);

  // Click unlock prompt -> resumes AudioContext and prompt disappears.
  await unlockPrompt.getByRole("button").click();
  await expect(unlockPrompt).toHaveCount(0);
  expect((await readTelemetry(page)).resumes).toBeGreaterThanOrEqual(1);

  // 1) Unmatched live item, 2) 15-min old backfill, and 3) 90-second short backfill must NOT ring.
  const store2 = openTestNewsStore();
  try {
    const t1 = Date.now();
    store2.upsert(
      normalizeEqnNews(
        {
          no: 91002,
          time: t1,
          source: "Price Monitor",
          channels: ["pricechange"],
          zh: "未开启提示音的普通波动",
        },
        "mcp",
        t1,
      )!,
    );
    store2.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 9102,
          text: "15 分钟前补抓的旧 ApeWire 消息\n\n@apewirenews",
          date: t1 - 15 * 60_000,
        },
        t1,
      )!,
    );
    store2.upsert(
      normalizeEqnNews(
        {
          no: 91090,
          time: t1 - 90_000,
          source: "Tradfin",
          channels: ["tradfi"],
          zh: "90 秒前发布的补抓消息不应响铃",
        },
        "mcp",
        t1,
      )!,
    );
  } finally {
    store2.close();
  }
  await page.waitForTimeout(2_000);
  expect((await readTelemetry(page)).plays).toBe(0);

  // 3) Live matching ApeWire item -> triggers two-tone ding-dong chime on /alerts!
  const store3 = openTestNewsStore();
  try {
    const t2 = Date.now();
    store3.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 9103,
          text: "实时新到的 ApeWire 重要快讯\n\n$ETH\n\n@apewirenews",
          date: t2,
        },
        t2,
      )!,
    );
  } finally {
    store3.close();
  }

  await expect.poll(async () => (await readTelemetry(page)).plays, { timeout: 10_000 }).toBe(1);
  const afterFirst = await readTelemetry(page);
  expect(afterFirst.frequencies.slice(0, 6)).toEqual([880, 1760, 2640, 1174.66, 2349.32, 3523.98]);
  expect(afterFirst.compressors).toBe(1);
  expect(afterFirst.masterGains[0]).toBeCloseTo(newsSoundVolumeToGain(NEWS_SOUND_DEFAULT_VOLUME), 4);

  // 4) Live matching TradFi channel item after coalesce gap -> plays second chime.
  await page.waitForTimeout(1_700);
  const store4 = openTestNewsStore();
  try {
    const t3 = Date.now();
    store4.upsert(
      normalizeEqnNews(
        {
          no: 91004,
          time: t3,
          source: "Tradfin",
          channels: ["tradfi"],
          zh: "TradFi 频道实时重要消息 #NVDA",
        },
        "mcp",
        t3,
      )!,
    );
  } finally {
    store4.close();
  }
  await expect.poll(async () => (await readTelemetry(page)).plays, { timeout: 10_000 }).toBe(2);

  // Verify played IDs persisted in localStorage.
  const persisted = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "[]"), NEWS_SOUND_PLAYED_KEY);
  expect(persisted).toContain("id:ape:2123456789:9103");
  expect(persisted).toContain("id:91004");
});

test("two open non-news tabs play only once when a matching live news item arrives", async ({ context }) => {
  const page1 = await context.newPage();
  const page2 = await context.newPage();
  await installAudioMock(page1);
  await installAudioMock(page2);
  await page1.setViewportSize({ width: 1280, height: 800 });
  await page2.setViewportSize({ width: 1280, height: 800 });

  await login(page1, "/alerts");
  await page1.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, channels: [], sources: ["apewire"] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  await page1.goto("/alerts");
  await page2.goto("/holding");

  await expect(page1.locator("[data-news-sound-unlock]")).toBeVisible();
  await expect(page2.locator("[data-news-sound-unlock]")).toBeVisible();

  // Unlock both tabs so either could play if coordination failed.
  await page1.locator("[data-news-sound-unlock] button").click();
  await page2.locator("[data-news-sound-unlock] button").click();
  await expect(page1.locator("[data-news-sound-unlock]")).toHaveCount(0);
  await expect(page2.locator("[data-news-sound-unlock]")).toHaveCount(0);

  // Give baseline fetches a moment to finish before injecting the live story.
  await page1.waitForTimeout(1_000);

  const store = openTestNewsStore();
  try {
    const now = Date.now();
    store.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 9201,
          text: "双标签去重测试：只应响一次\n\n$SOL\n\n@apewirenews",
          date: now,
        },
        now,
      )!,
    );
  } finally {
    store.close();
  }

  await expect
    .poll(
      async () => (await readTelemetry(page1)).plays + (await readTelemetry(page2)).plays,
      { timeout: 10_000 },
    )
    .toBe(1);

  // Wait an extra 2s to confirm the follower tab does not fire a second chime.
  await page1.waitForTimeout(2_000);
  const total = (await readTelemetry(page1)).plays + (await readTelemetry(page2)).plays;
  expect(total).toBe(1);

  await page1.close();
  await page2.close();
});

test("WS-to-official upgrade does not double-chime, delayed binance channel enrichment chimes once, and /alerts + /news share one SSE", async ({ context }) => {
  const trackStreamsScript = () => {
    const streams: EventSource[] = [];
    (window as unknown as { __newsStreams?: EventSource[] }).__newsStreams = streams;
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (String(url).includes("/api/eqn-news/stream")) streams.push(this);
      }
    };
  };
  const openStreamCount = (p: Page) =>
    p.evaluate(() => ((window as unknown as { __newsStreams?: EventSource[] }).__newsStreams ?? []).filter((s) => s.readyState === 1).length);

  const alertsPage = await context.newPage();
  const newsPage = await context.newPage();
  await installAudioMock(alertsPage);
  await installAudioMock(newsPage);
  await alertsPage.addInitScript(trackStreamsScript);
  await newsPage.addInitScript(trackStreamsScript);
  await newsPage.routeWebSocket(/wss:\/\//, () => {});
  await alertsPage.setViewportSize({ width: 1280, height: 800 });
  await newsPage.setViewportSize({ width: 1440, height: 900 });

  await login(alertsPage, "/alerts");
  await alertsPage.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, channels: ["main"], sources: [] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  // Leader is non-news /alerts (unlocked).
  await alertsPage.goto("/alerts");
  await expect(alertsPage.locator("[data-news-sound-unlock]")).toBeVisible();
  await alertsPage.locator("[data-news-sound-unlock] button").click();
  await expect(alertsPage.locator("[data-news-sound-unlock]")).toHaveCount(0);
  await expect.poll(() => openStreamCount(alertsPage), { timeout: 5_000 }).toBe(1);

  // Open /news in a second tab -> must reuse leader's single SSE (0 open SSE on /news).
  await newsPage.goto("/news");
  await expect(newsPage.locator("[data-news-terminal]")).toBeVisible();
  await alertsPage.waitForTimeout(800);
  expect(await openStreamCount(alertsPage)).toBe(1);
  expect(await openStreamCount(newsPage)).toBe(0);

  // 1) WS temporary id -> official id 15258 with rewritten title/original must chime ONLY ONCE,
  //    and follower /news tab still receives the live feed update via BroadcastChannel relay.
  const stamp1 = Math.floor(Date.now() / 1000);
  const store1 = openTestNewsStore();
  try {
    store1.upsert(
      normalizeEqnNews(
        { news_title: "WS", source_name: "BWENEWS", timestamp: stamp1, url: "https://example.com/15258" },
        "ws",
        Date.now(),
      )!,
    );
  } finally {
    store1.close();
  }
  await expect.poll(async () => (await readTelemetry(alertsPage)).plays, { timeout: 10_000 }).toBe(1);
  await expect(newsPage.getByRole("button", { name: "WS", exact: true })).toBeVisible({ timeout: 10_000 });

  await alertsPage.waitForTimeout(1_700);
  const store2 = openTestNewsStore();
  try {
    store2.upsert(
      normalizeEqnNews(
        {
          no: 15258,
          time: stamp1 * 1000 + 689,
          source: "BWENEWS",
          channels: ["main"],
          zh: "Story 15258",
          en: "Original 15258",
          source_url: "https://example.com/15258",
        },
        "mcp",
        Date.now(),
      )!,
    );
  } finally {
    store2.close();
  }
  await expect(newsPage.getByRole("button", { name: "Story 15258", exact: true })).toBeVisible({ timeout: 10_000 });
  await alertsPage.waitForTimeout(2_000);
  expect((await readTelemetry(alertsPage)).plays).toBe(1);
  expect((await readTelemetry(newsPage)).plays).toBe(0);

  // 2) Switch subscription to ONLY binance channel: WS arrives main-only (silent), then official
  //    15259 adds binance channel -> must chime ONCE (total plays 1 -> 2), never twice.
  await newsPage.getByRole("button", { name: "主站提示音", exact: true }).click();
  await newsPage.getByRole("button", { name: "币安提示音", exact: true }).click();
  await alertsPage.waitForTimeout(1_000);

  const stamp2 = Math.floor(Date.now() / 1000);
  const store3 = openTestNewsStore();
  try {
    store3.upsert(
      normalizeEqnNews(
        { news_title: "Binance new listing", source_name: "BWENEWS", timestamp: stamp2, url: "https://example.com/15259" },
        "ws",
        Date.now(),
      )!,
    );
  } finally {
    store3.close();
  }
  await expect(newsPage.getByRole("button", { name: "Binance new listing", exact: true })).toBeVisible({ timeout: 10_000 });
  await alertsPage.waitForTimeout(1_700);
  const playsAfterMainOnlyWs = (await readTelemetry(alertsPage)).plays + (await readTelemetry(newsPage)).plays;
  expect(playsAfterMainOnlyWs).toBe(1);

  const store4 = openTestNewsStore();
  try {
    store4.upsert(
      normalizeEqnNews(
        {
          no: 15259,
          time: stamp2 * 1000 + 100,
          source: "BWENEWS",
          channels: ["main", "binance"],
          zh: "Binance new listing",
          en: "Original 15259",
          source_url: "https://example.com/15259",
        },
        "mcp",
        Date.now(),
      )!,
    );
  } finally {
    store4.close();
  }
  await expect
    .poll(
      async () => (await readTelemetry(alertsPage)).plays + (await readTelemetry(newsPage)).plays,
      { timeout: 10_000 },
    )
    .toBe(2);

  // Still only 1 open SSE across both tabs.
  expect((await openStreamCount(alertsPage)) + (await openStreamCount(newsPage))).toBe(1);

  await newsPage.close();
  await alertsPage.close();
});

test("early Hyperliquid venue selection on /news is never reverted even with active sound prefs", async ({ page }) => {
  await installAudioMock(page);
  await page.routeWebSocket(/wss:\/\//, () => {});
  await page.setViewportSize({ width: 1600, height: 900 });

  await login(page, "/alerts");
  await page.evaluate(
    ({ prefsKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, channels: ["binance"], sources: ["apewire"] }),
      );
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY },
  );

  // Immediately select hyperliquid right after navigating to /news.
  await page.goto("/news");
  const venue = page.getByRole("combobox", { name: "交易账户" });
  await venue.selectOption("hyperliquid");
  await page.waitForTimeout(500);
  await expect(venue).toHaveValue("hyperliquid");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("signal-hub:news-terminal:v1") || "{}"));
  expect(saved.venue).toBe("hyperliquid");
});

test("R2 #1 & #2: delayed tier2/ApeWire arrivals ring once, unrelated rule addition preserves WS->tier2 enrichment, and handover preserves WS->tier2 enrichment", async ({ context }) => {
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  await installAudioMock(pageA);
  await installAudioMock(pageB);
  await pageA.routeWebSocket(/wss:\/\//, () => {});
  await pageA.setViewportSize({ width: 1440, height: 900 });
  await pageB.setViewportSize({ width: 1280, height: 800 });

  await login(pageA, "/alerts");
  // Simulate an active session where tier2 was armed 130s ago and apewire 90s ago.
  await pageA.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      const nowMs = Date.now();
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, channels: ["tier2"], sources: ["apewire"] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.setItem(
        stateKey,
        JSON.stringify({
          ruleStarts: { "ch:tier2": nowMs - 130_000, "src:apewire": nowMs - 90_000 },
          ruleBaselines: { "ch:tier2": [], "src:apewire": [] },
          lastActiveAt: nowMs,
        }),
      );
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  await pageA.goto("/news");
  await expect(pageA.locator("[data-news-sound-unlock]")).toBeVisible();
  await pageA.locator("[data-news-sound-unlock] button").click();
  await expect(pageA.locator("[data-news-sound-unlock]")).toHaveCount(0);
  await pageA.waitForTimeout(800);

  // 1) Pre-open 90s backfill (published 90s BEFORE tier2 was armed) must NOT ring.
  const sPre = openTestNewsStore();
  try {
    const now = Date.now();
    sPre.upsert(
      normalizeEqnNews(
        { no: 93201, time: now - 220_000, source: "BWENEWS", channels: ["tier2"], zh: "开页前90秒补抓" },
        "mcp",
        now,
      )!,
    );
  } finally {
    sPre.close();
  }
  await pageA.waitForTimeout(1_800);
  expect((await readTelemetry(pageA)).plays).toBe(0);

  // 2) Slow tier2 poll: published 77s ago (after arming), ingested now -> MUST ring once.
  const sSlow77 = openTestNewsStore();
  try {
    const now = Date.now();
    sSlow77.upsert(
      normalizeEqnNews(
        { no: 93303, time: now - 77_000, source: "BWENEWS", channels: ["tier2"], zh: "Tier2 slow 77s" },
        "mcp",
        now,
      )!,
    );
  } finally {
    sSlow77.close();
  }
  await expect.poll(async () => (await readTelemetry(pageA)).plays, { timeout: 10_000 }).toBe(1);

  // 3) Slow tier2 poll >120s (125s lag) -> MUST ring once.
  await pageA.waitForTimeout(1_700);
  const sSlow125 = openTestNewsStore();
  try {
    const now = Date.now();
    sSlow125.upsert(
      normalizeEqnNews(
        { no: 93304, time: now - 125_000, source: "BWENEWS", channels: ["tier2"], zh: "Tier2 slow 125s" },
        "mcp",
        now,
      )!,
    );
  } finally {
    sSlow125.close();
  }
  await expect.poll(async () => (await readTelemetry(pageA)).plays, { timeout: 10_000 }).toBe(2);

  // 4) Delayed ApeWire (65s after publish, after arming) -> MUST ring once.
  await pageA.waitForTimeout(1_700);
  const sApe65 = openTestNewsStore();
  try {
    const now = Date.now();
    sApe65.upsert(
      normalizeApeWireMessage(
        { channelId: "2100000000", username: "apewirenewsCN", messageId: 93402, text: "ApeWire delayed 65s", date: now - 65_000 },
        now,
      )!,
    );
  } finally {
    sApe65.close();
  }
  await expect.poll(async () => (await readTelemetry(pageA)).plays, { timeout: 10_000 }).toBe(3);

  // 5) WS 301 arrives main-only, then user adds unrelated `binance` rule, then 301 upgrades with `tier2` -> MUST ring once.
  await pageA.waitForTimeout(1_700);
  const t301 = Math.floor(Date.now() / 1000);
  const sWs301 = openTestNewsStore();
  try {
    sWs301.upsert(
      normalizeEqnNews(
        { news_title: "Listing 93301", source_name: "BWENEWS", timestamp: t301, url: "https://example.com/93301" },
        "ws",
        Date.now(),
      )!,
    );
  } finally {
    sWs301.close();
  }
  await expect(pageA.getByRole("button", { name: "Listing 93301", exact: true })).toBeVisible({ timeout: 10_000 });
  await pageA.getByRole("button", { name: "币安提示音", exact: true }).click();
  await pageA.waitForTimeout(1_200);
  const sOff301 = openTestNewsStore();
  try {
    sOff301.upsert(
      normalizeEqnNews(
        { no: 93301, time: t301 * 1000 + 100, source: "BWENEWS", channels: ["main", "tier2"], zh: "Listing 93301", en: "Original 93301", source_url: "https://example.com/93301" },
        "mcp",
        Date.now(),
      )!,
    );
  } finally {
    sOff301.close();
  }
  await expect.poll(async () => (await readTelemetry(pageA)).plays, { timeout: 10_000 }).toBe(4);

  // 6) WS 305 arrives main-only, leader Tab A closes, Tab B takes over, then 305 upgrades with `tier2` -> Tab B MUST ring once.
  await pageB.goto("/alerts");
  await expect(pageB.locator("[data-news-sound-unlock]")).toBeVisible();
  await pageB.locator("[data-news-sound-unlock] button").click();
  await expect(pageB.locator("[data-news-sound-unlock]")).toHaveCount(0);

  const t305 = Math.floor(Date.now() / 1000);
  const sWs305 = openTestNewsStore();
  try {
    sWs305.upsert(
      normalizeEqnNews(
        { news_title: "Listing 93305", source_name: "BWENEWS", timestamp: t305, url: "https://example.com/93305" },
        "ws",
        Date.now(),
      )!,
    );
  } finally {
    sWs305.close();
  }
  await pageA.waitForTimeout(1_200);
  await pageA.close();
  await pageB.waitForTimeout(1_200);
  const sOff305 = openTestNewsStore();
  try {
    sOff305.upsert(
      normalizeEqnNews(
        { no: 93305, time: t305 * 1000 + 100, source: "BWENEWS", channels: ["main", "tier2"], zh: "Listing 93305", en: "Original 93305", source_url: "https://example.com/93305" },
        "mcp",
        Date.now(),
      )!,
    );
  } finally {
    sOff305.close();
  }
  await expect.poll(async () => (await readTelemetry(pageB)).plays, { timeout: 10_000 }).toBe(1);

  await pageB.close();
});

for (const mode of ["broadcast-channel", "localstorage-only"] as const) {
  test(`R2 #2 (${mode}): closing leader right after news upsert still plays that item once on takeover tab`, async ({ context }) => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    await installAudioMock(pageA);
    await installAudioMock(pageB);
    if (mode === "localstorage-only") {
      const disableBC = () => {
        Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
      };
      await pageA.addInitScript(disableBC);
      await pageB.addInitScript(disableBC);
    }
    await pageA.routeWebSocket(/wss:\/\//, () => {});
    await pageB.routeWebSocket(/wss:\/\//, () => {});
    await pageA.setViewportSize({ width: 1280, height: 800 });
    await pageB.setViewportSize({ width: 1280, height: 800 });

    const baseId = mode === "broadcast-channel" ? 94500 : 95500;
    await login(pageA, "/news");
    await pageA.evaluate(
      ({ prefsKey, playedKey, stateKey }) => {
        localStorage.removeItem(prefsKey);
        localStorage.removeItem(playedKey);
        localStorage.removeItem(stateKey);
      },
      { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
    );
    await pageA.goto("/news");
    await pageB.goto("/news");

    // Arm `main` on pageA and unlock pageB.
    await pageA.getByRole("button", { name: "主站提示音", exact: true }).click();
    await expect(pageB.locator("[data-news-sound-unlock]")).toBeVisible({ timeout: 5_000 });
    await pageB.locator("[data-news-sound-unlock] button").click();
    await expect(pageB.locator("[data-news-sound-unlock]")).toHaveCount(0);
    await pageA.waitForTimeout(1_000);

    // 502 arrives and rings once on leader (pageA).
    const s502 = openTestNewsStore();
    try {
      const now = Date.now();
      s502.upsert(normalizeEqnNews({ no: baseId + 2, time: now, source: "BWENEWS", channels: ["main"], zh: `Before close ${baseId + 2}` }, "mcp", now)!);
    } finally {
      s502.close();
    }
    await expect.poll(async () => (await readTelemetry(pageA)).plays + (await readTelemetry(pageB)).plays, { timeout: 10_000 }).toBe(1);
    const leaderIsA = (await readTelemetry(pageA)).plays === 1;
    const leader = leaderIsA ? pageA : pageB;
    const follower = leaderIsA ? pageB : pageA;

    // Wait past coalesce gap, insert 503, and close leader immediately (~45ms) before SSE ticks.
    await follower.waitForTimeout(1_700);
    const s503 = openTestNewsStore();
    try {
      const now = Date.now();
      s503.upsert(normalizeEqnNews({ no: baseId + 3, time: now, source: "BWENEWS", channels: ["main"], zh: `Live handover ${baseId + 3}` }, "mcp", now)!);
    } finally {
      s503.close();
    }
    await leader.close();

    // Follower takes over, shows 503, and chimes ONCE for 503 (never replaying 502).
    await expect(follower.getByRole("button", { name: `Live handover ${baseId + 3}`, exact: true })).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await readTelemetry(follower)).plays, { timeout: 10_000 }).toBe(1);

    // 504 arrives after handover -> follower chimes a second time (total 2).
    await follower.waitForTimeout(1_700);
    const s504 = openTestNewsStore();
    try {
      const now = Date.now();
      s504.upsert(normalizeEqnNews({ no: baseId + 4, time: now, source: "BWENEWS", channels: ["main"], zh: `After close ${baseId + 4}` }, "mcp", now)!);
    } finally {
      s504.close();
    }
    await expect.poll(async () => (await readTelemetry(follower)).plays, { timeout: 10_000 }).toBe(2);

    await follower.close();
  });
}

test("PM #81: volume slider defaults to 80%, drives test play, persists, syncs across tabs to leader playback, and renders cleanly on desktop & mobile", async ({ context }, testInfo) => {
  const settingsPage = await context.newPage();
  const leaderPage = await context.newPage();
  await installAudioMock(settingsPage);
  await installAudioMock(leaderPage);
  await settingsPage.setViewportSize({ width: 1440, height: 900 });
  await leaderPage.setViewportSize({ width: 1280, height: 800 });

  await login(settingsPage, "/settings");
  await settingsPage.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.removeItem(prefsKey);
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  await settingsPage.goto("/settings");
  await settingsPage.getByRole("button", { name: "重要通知", exact: true }).click();
  const settingsCard = settingsPage.locator('[data-news-sound-settings="card"]');
  await expect(settingsCard).toBeVisible();

  const slider = settingsCard.getByRole("slider", { name: "提示音音量" });
  const valueOutput = settingsCard.locator("[data-news-sound-volume-value]");
  await expect(slider).toHaveValue(String(NEWS_SOUND_DEFAULT_VOLUME));
  await expect(valueOutput).toHaveText(`${NEWS_SOUND_DEFAULT_VOLUME}%`);

  // Default switches remain all off
  await expect(settingsCard).toContainText("默认全部关闭");

  // Capture desktop dark screenshot of settings card with volume slider
  expect(await settingsPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await settingsPage.screenshot({ path: testInfo.outputPath("settings-volume-desktop-dark.png") });

  // Switch to light theme and capture desktop light screenshot, then restore dark
  await settingsPage.evaluate(() => document.documentElement.classList.remove("dark"));
  await settingsPage.waitForTimeout(250);
  await settingsPage.screenshot({ path: testInfo.outputPath("settings-volume-desktop-light.png") });
  await settingsPage.evaluate(() => document.documentElement.classList.add("dark"));
  await settingsPage.waitForTimeout(250);

  // Test play at default 80%
  await settingsCard.getByRole("button", { name: "试听提示音" }).click();
  await expect.poll(async () => (await readTelemetry(settingsPage)).plays).toBe(1);
  expect((await readTelemetry(settingsPage)).masterGains[0]).toBeCloseTo(newsSoundVolumeToGain(80), 4);
  expect((await readTelemetry(settingsPage)).compressors).toBe(1);

  // Adjust slider to 35% and verify test play uses 35%
  await slider.fill("35");
  await expect(valueOutput).toHaveText("35%");
  await settingsCard.getByRole("button", { name: "试听提示音" }).click();
  await expect.poll(async () => (await readTelemetry(settingsPage)).plays).toBe(2);
  expect((await readTelemetry(settingsPage)).masterGains[1]).toBeCloseTo(newsSoundVolumeToGain(35), 4);

  // Adjust slider to 0% -> test play emits no new chime and shows silent hint
  await slider.fill("0");
  await expect(valueOutput).toHaveText("0%");
  await settingsCard.getByRole("button", { name: "试听提示音" }).click();
  await expect(settingsCard).toContainText("0%（静音）");
  expect((await readTelemetry(settingsPage)).plays).toBe(2);

  // Adjust slider to 65%, enable ApeWire rule, and reload settingsPage (leaving it locked as follower)
  await slider.fill("65");
  await expect(valueOutput).toHaveText("65%");
  await settingsCard.getByRole("button", { name: "来源 ApeWire 提示音", exact: true }).click();
  await settingsPage.evaluate(
    ({ playedKey, stateKey }) => {
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );
  await settingsPage.reload();

  // Open leader tab (/alerts) and unlock audio there FIRST while settingsPage is still locked
  // so leaderPage deterministically preempts settingsPage and holds the single SSE leader lease.
  await leaderPage.goto("/alerts");
  await expect(leaderPage.locator("[data-news-sound-unlock]")).toBeVisible();
  await leaderPage.locator("[data-news-sound-unlock] button").click();
  await expect(leaderPage.locator("[data-news-sound-unlock]")).toHaveCount(0);
  await leaderPage.waitForTimeout(1_000);

  // Now open 重要通知 on follower settingsPage, confirm 65% persisted, then change volume to 45%
  await settingsPage.getByRole("button", { name: "重要通知", exact: true }).click();
  const reloadedSlider = settingsPage.locator('[data-news-sound-settings="card"]').getByRole("slider", { name: "提示音音量" });
  await expect(reloadedSlider).toHaveValue("65");
  await expect(settingsPage.locator('[data-news-sound-settings="card"] [data-news-sound-volume-value]')).toHaveText("65%");

  await reloadedSlider.fill("45");
  await expect(settingsPage.locator('[data-news-sound-settings="card"] [data-news-sound-volume-value]')).toHaveText("45%");
  await leaderPage.waitForTimeout(300);

  const store = openTestNewsStore();
  try {
    const now = Date.now();
    store.upsert(
      normalizeApeWireMessage(
        {
          channelId: "2123456789",
          username: "apewirenewsCN",
          messageId: 98101,
          text: "跨标签同步音量测试快讯\n\n$BTC\n\n@apewirenews",
          date: now,
        },
        now,
      )!,
    );
  } finally {
    store.close();
  }

  await expect.poll(async () => (await readTelemetry(leaderPage)).plays, { timeout: 10_000 }).toBe(1);
  const leaderTel = await readTelemetry(leaderPage);
  expect(leaderTel.masterGains[0]).toBeCloseTo(newsSoundVolumeToGain(45), 4);
  expect(leaderTel.compressors).toBe(1);
  expect((await readTelemetry(settingsPage)).plays).toBe(0);

  // Mobile viewport check (390x844, dark + light) with zero horizontal overflow
  await settingsPage.setViewportSize({ width: 390, height: 844 });
  await reloadedSlider.fill("80");
  await expect(settingsPage.locator('[data-news-sound-settings="card"] [data-news-sound-volume-value]')).toHaveText("80%");
  expect(await settingsPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await settingsPage.screenshot({ path: testInfo.outputPath("settings-volume-mobile-dark.png") });
  await settingsPage.evaluate(() => document.documentElement.classList.remove("dark"));
  await settingsPage.waitForTimeout(250);
  await settingsPage.screenshot({ path: testInfo.outputPath("settings-volume-mobile-light.png") });

  await leaderPage.close();
  await settingsPage.close();
});

test("PM #81 R1/R2: OfflineAudioContext rendering preserves peak headroom (< 0.85, 0 clipped) and news priority across reverse & 3-way overlaps, rapid clicks, and compressor failure", async ({ page }) => {
  const compileTs = (relPath: string) =>
    ts.transpileModule(readFileSync(join(process.cwd(), relPath), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;

  const configJs = compileTs("src/lib/news-sound-config.ts");
  const audioJs = compileTs("src/lib/news-sound-audio.ts");

  await page.goto("about:blank");
  const results = await page.evaluate(
    async ({ configSource, audioSource }) => {
      const configExports: Record<string, unknown> = {};
      const audioExports: Record<string, unknown> = {};
      new Function("exports", configSource)(configExports);
      new Function("exports", "require", audioSource)(audioExports, () => configExports);
      const playNewsChime = audioExports.playNewsChime as (
        ctx: OfflineAudioContext,
        opts: { volume: number; kind?: "chime" | "test" },
      ) => boolean;

      type Trigger = { at: number; volume: number; kind?: "chime" | "test" };
      async function renderCase({
        label,
        triggers,
        sampleRate = 48_000,
        disableCompressor = false,
        tapLiveChannel = false,
      }: {
        label: string;
        triggers: Trigger[];
        sampleRate?: number;
        disableCompressor?: boolean;
        tapLiveChannel?: boolean;
      }) {
        const lastAt = Math.max(...triggers.map((t) => t.at));
        const renderDuration = tapLiveChannel ? lastAt + 1.6 : lastAt + 0.9;
        const ctx = new OfflineAudioContext(2, Math.ceil(sampleRate * renderDuration), sampleRate);

        let currentKind: "chime" | "test" = "chime";
        let expectMasterGain = false;

        if (tapLiveChannel) {
          const merger = ctx.createChannelMerger(2);
          merger.connect(ctx.destination);

          if (disableCompressor) {
            ctx.createDynamicsCompressor = () => {
              throw new Error("DynamicsCompressor unavailable");
            };
          } else {
            const origCreateComp = ctx.createDynamicsCompressor.bind(ctx);
            ctx.createDynamicsCompressor = () => {
              const comp = origCreateComp();
              const origConnect = comp.connect.bind(comp);
              comp.connect = ((dest: unknown) => {
                if (dest === ctx.destination) {
                  return origConnect(merger, 0, 0);
                }
                return origConnect(dest as AudioNode);
              }) as typeof comp.connect;
              return comp;
            };
          }

          const origCreateGain = ctx.createGain.bind(ctx);
          ctx.createGain = () => {
            const gain = origCreateGain();
            const isMaster = expectMasterGain;
            const kindForGain = currentKind;
            expectMasterGain = false;
            if (isMaster) {
              if (kindForGain === "chime") {
                gain.connect(merger, 0, 1);
              }
              if (disableCompressor) {
                const origConnect = gain.connect.bind(gain);
                gain.connect = ((dest: unknown) => {
                  if (dest === ctx.destination) {
                    return origConnect(merger, 0, 0);
                  }
                  return origConnect(dest as AudioNode);
                }) as typeof gain.connect;
              }
            }
            return gain;
          };
        } else if (disableCompressor) {
          ctx.createDynamicsCompressor = () => {
            throw new Error("DynamicsCompressor unavailable");
          };
        }

        const fire = (trig: Trigger) => {
          currentKind = trig.kind ?? "chime";
          expectMasterGain = trig.volume > 0;
          playNewsChime(ctx, { volume: trig.volume, kind: trig.kind });
          expectMasterGain = false;
        };

        const byTime = new Map<number, Trigger[]>();
        for (const trig of triggers) {
          const list = byTime.get(trig.at) ?? [];
          list.push(trig);
          byTime.set(trig.at, list);
        }
        const sortedTimes = [...byTime.keys()].sort((a, b) => a - b);
        for (const t of sortedTimes) {
          const batch = byTime.get(t)!;
          if (t === 0) {
            for (const trig of batch) fire(trig);
          } else {
            void ctx.suspend(t).then(() => {
              for (const trig of batch) fire(trig);
              void ctx.resume();
            });
          }
        }
        const buffer = await ctx.startRendering();
        const measure = (data: Float32Array) => {
          let peak = 0;
          let over = 0;
          let first = -1;
          let last = -1;
          for (let i = 0; i < data.length; i += 1) {
            const abs = Math.abs(data[i]);
            if (abs > peak) peak = abs;
            if (abs >= 1) over += 1;
            if (abs > 0.0001) {
              if (first === -1) first = i;
              last = i;
            }
          }
          const durationMs = first >= 0 ? Number((((last - first) * 1000) / sampleRate).toFixed(2)) : 0;
          return { peak: Number(peak.toFixed(5)), over, durationMs };
        };

        const mix = measure(buffer.getChannelData(0));
        const live = tapLiveChannel ? measure(buffer.getChannelData(1)) : null;
        return { label, sampleRate, disableCompressor, tapLiveChannel, ...mix, live };
      }

      return Promise.all([
        renderCase({ label: "0% single", triggers: [{ at: 0, volume: 0 }] }),
        renderCase({ label: "80% single 48k", triggers: [{ at: 0, volume: 80 }], sampleRate: 48_000 }),
        renderCase({ label: "80% single 44.1k", triggers: [{ at: 0, volume: 80 }], sampleRate: 44_100 }),
        renderCase({ label: "100% single 48k", triggers: [{ at: 0, volume: 100 }], sampleRate: 48_000 }),
        renderCase({ label: "100% single 44.1k", triggers: [{ at: 0, volume: 100 }], sampleRate: 44_100 }),
        renderCase({
          label: "100% 200ms double-click 48k",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
        }),
        renderCase({
          label: "100% 200ms double-click 44.1k",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "test" },
          ],
          sampleRate: 44_100,
        }),
        renderCase({
          label: "100% 80ms x5 rapid clicks 48k",
          triggers: [0, 0.08, 0.16, 0.24, 0.32].map((at) => ({ at, volume: 100, kind: "test" })),
          sampleRate: 48_000,
        }),
        renderCase({
          label: "80% 80ms x5 rapid clicks 48k",
          triggers: [0, 0.08, 0.16, 0.24, 0.32].map((at) => ({ at, volume: 80, kind: "test" })),
          sampleRate: 48_000,
        }),
        renderCase({
          label: "100% same-tick x3",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0, volume: 100, kind: "test" },
            { at: 0, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
        }),
        renderCase({
          label: "100% test + live news overlap (200ms)",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "chime" },
          ],
          sampleRate: 48_000,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% reverse same-tick (news + test at 0ms) 48k",
          triggers: [
            { at: 0, volume: 100, kind: "chime" },
            { at: 0, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% reverse same-tick (news + test at 0ms) 44.1k",
          triggers: [
            { at: 0, volume: 100, kind: "chime" },
            { at: 0, volume: 100, kind: "test" },
          ],
          sampleRate: 44_100,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% 3-way interleave (0ms test, 200ms news, 208ms test) 48k",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "chime" },
            { at: 0.208, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% 3-way interleave (0ms test, 200ms news, 208ms test) 44.1k",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "chime" },
            { at: 0.208, volume: 100, kind: "test" },
          ],
          sampleRate: 44_100,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% 3-way interleave no-compressor 48k",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "chime" },
            { at: 0.208, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          disableCompressor: true,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% reverse same-tick no-compressor 48k",
          triggers: [
            { at: 0, volume: 100, kind: "chime" },
            { at: 0, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          disableCompressor: true,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% repeated previews during news coalesce (80ms news, 88/160/240ms test)",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.08, volume: 100, kind: "chime" },
            { at: 0.088, volume: 100, kind: "test" },
            { at: 0.16, volume: 100, kind: "test" },
            { at: 0.24, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          tapLiveChannel: true,
        }),
        renderCase({
          label: "100% no-compressor 200ms double-click",
          triggers: [
            { at: 0, volume: 100, kind: "test" },
            { at: 0.2, volume: 100, kind: "test" },
          ],
          sampleRate: 48_000,
          disableCompressor: true,
        }),
        renderCase({
          label: "100% no-compressor 80ms x5 rapid clicks",
          triggers: [0, 0.08, 0.16, 0.24, 0.32].map((at) => ({ at, volume: 100, kind: "test" })),
          sampleRate: 48_000,
          disableCompressor: true,
        }),
      ]);
    },
    { configSource: configJs, audioSource: audioJs },
  );

  for (const row of results) {
    expect(row.over, `${row.label} clipped`).toBe(0);
    if (row.label.startsWith("0%")) {
      expect(row.peak).toBe(0);
    } else {
      expect(row.peak, `${row.label} peak`).toBeGreaterThan(0.35);
      expect(row.peak, `${row.label} peak headroom`).toBeLessThan(0.85);
    }
    if (row.tapLiveChannel && row.live) {
      expect(row.live.over, `${row.label} news channel clipped`).toBe(0);
      expect(row.live.peak, `${row.label} news channel audible peak`).toBeGreaterThan(0.5);
      expect(row.live.durationMs, `${row.label} news channel full duration`).toBeGreaterThan(650);
    }
  }
});

test("PM #81 R1: storage write failure (QuotaExceededError) preserves in-session volume for 10% test play, 0% live mute, and BroadcastChannel leader sync", async ({ context }) => {
  const settingsPage = await context.newPage();
  const leaderPage = await context.newPage();
  await installAudioMock(settingsPage);
  await installAudioMock(leaderPage);
  await settingsPage.setViewportSize({ width: 1440, height: 900 });
  await leaderPage.setViewportSize({ width: 1280, height: 800 });

  await login(settingsPage, "/settings");
  await settingsPage.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, volume: 100, channels: ["main"], sources: [] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  // 1) Same-tab 100% -> 10% test play under QuotaExceededError must play at 10% (never stale 100%)
  await settingsPage.goto("/settings");
  await settingsPage.getByRole("button", { name: "重要通知", exact: true }).click();
  const card = settingsPage.locator('[data-news-sound-settings="card"]');
  const slider = card.getByRole("slider", { name: "提示音音量" });
  await expect(slider).toHaveValue("100");
  await card.getByRole("button", { name: "试听提示音" }).click();
  await expect.poll(async () => (await readTelemetry(settingsPage)).plays).toBe(1);
  expect((await readTelemetry(settingsPage)).masterGains[0]).toBeCloseTo(1, 4);

  // Inject QuotaExceededError on NEWS_SOUND_PREFS_KEY writes while keeping reads & other keys working
  await settingsPage.evaluate((prefsKey) => {
    const orig = Storage.prototype.setItem;
    (window as unknown as { __origSetItem?: typeof orig }).__origSetItem = orig;
    Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
      if (key === prefsKey) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return orig.call(this, key, value);
    };
  }, NEWS_SOUND_PREFS_KEY);

  await slider.fill("10");
  await expect(slider).toHaveValue("10");
  await expect(card.locator("[data-news-sound-save-warning]")).toHaveText("保存失败，仅本次有效");
  await card.getByRole("button", { name: "试听提示音" }).click();
  await expect.poll(async () => (await readTelemetry(settingsPage)).plays).toBe(2);
  expect((await readTelemetry(settingsPage)).masterGains[1]).toBeCloseTo(newsSoundVolumeToGain(10), 4);

  // 2) Same-tab 100% (in storage) -> 0% mute under QuotaExceededError must silence live SSE news
  await slider.press("Home");
  await expect(slider).toHaveValue("0");
  await card.getByRole("button", { name: "试听提示音" }).click();
  await expect(card).toContainText("0%（静音）");
  expect((await readTelemetry(settingsPage)).plays).toBe(2);
  await settingsPage.waitForTimeout(800);

  const s1 = openTestNewsStore();
  try {
    const now = Date.now();
    s1.upsert(
      normalizeEqnNews(
        { no: 98201, time: now, source: "BWENEWS", channels: ["main"], zh: "Quota 0% mute test 98201" },
        "mcp",
        now,
      )!,
    );
  } finally {
    s1.close();
  }
  await expect
    .poll(async () => settingsPage.evaluate((k) => localStorage.getItem(k) || "", NEWS_SOUND_PLAYED_KEY), {
      timeout: 10_000,
    })
    .toContain("98201");
  await settingsPage.waitForTimeout(600);
  expect((await readTelemetry(settingsPage)).plays).toBe(2);

  // 3) Cross-tab BroadcastChannel volume carry when follower's storage write fails
  await settingsPage.reload();
  await leaderPage.goto("/alerts");
  await expect(leaderPage.locator("[data-news-sound-unlock]")).toBeVisible();
  await leaderPage.locator("[data-news-sound-unlock] button").click();
  await expect(leaderPage.locator("[data-news-sound-unlock]")).toHaveCount(0);
  await leaderPage.waitForTimeout(1_000);

  await settingsPage.getByRole("button", { name: "重要通知", exact: true }).click();
  await settingsPage.evaluate((prefsKey) => {
    const orig = Storage.prototype.setItem;
    (window as unknown as { __origSetItem?: typeof orig }).__origSetItem = orig;
    Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
      if (key === prefsKey) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return orig.call(this, key, value);
    };
  }, NEWS_SOUND_PREFS_KEY);

  const followerSlider = settingsPage
    .locator('[data-news-sound-settings="card"]')
    .getByRole("slider", { name: "提示音音量" });
  await followerSlider.fill("10");
  await expect(
    settingsPage.locator('[data-news-sound-settings="card"] [data-news-sound-save-warning]'),
  ).toHaveText("保存失败，仅本次有效");
  await leaderPage.waitForTimeout(300);

  const s2 = openTestNewsStore();
  try {
    const now = Date.now();
    s2.upsert(
      normalizeEqnNews(
        { no: 98202, time: now, source: "BWENEWS", channels: ["main"], zh: "Cross-tab BC quota 10% test 98202" },
        "mcp",
        now,
      )!,
    );
  } finally {
    s2.close();
  }
  await expect.poll(async () => (await readTelemetry(leaderPage)).plays, { timeout: 10_000 }).toBe(1);
  expect((await readTelemetry(leaderPage)).masterGains[0]).toBeCloseTo(newsSoundVolumeToGain(10), 4);

  // Restore storage writes and verify warning clears on next adjustment
  await settingsPage.evaluate(() => {
    const orig = (window as unknown as { __origSetItem?: typeof Storage.prototype.setItem }).__origSetItem;
    if (orig) Storage.prototype.setItem = orig;
  });
  await followerSlider.fill("50");
  await expect(
    settingsPage.locator('[data-news-sound-settings="card"] [data-news-sound-save-warning]'),
  ).toHaveCount(0);

  await leaderPage.close();
  await settingsPage.close();
});

test("PM #81 R2: live SSE news chime is never cancelled by a same-tick preview click on /settings", async ({ page }) => {
  await page.addInitScript(() => {
    const trace: Array<{ id: number; entries: Array<unknown[]>; now: number }> = [];
    (window as unknown as { __pm81OverlapTrace?: typeof trace }).__pm81OverlapTrace = trace;
    const NativeCtx = window.AudioContext;
    let masters = 0;
    let armed = false;
    (window as unknown as { __armMicrotaskPreview?: () => void }).__armMicrotaskPreview = () => {
      armed = true;
    };
    class TracedAudioContext extends NativeCtx {
      createGain(): GainNode {
        const gain = super.createGain();
        const origConnect = gain.connect.bind(gain);
        const entries: Array<unknown[]> = [];
        const origSet = gain.gain.setValueAtTime.bind(gain.gain);
        gain.gain.setValueAtTime = (value: number, startTime: number) => {
          entries.push(["setValueAtTime", value, startTime]);
          return origSet(value, startTime);
        };
        const origLinear = gain.gain.linearRampToValueAtTime.bind(gain.gain);
        gain.gain.linearRampToValueAtTime = (value: number, endTime: number) => {
          entries.push(["linearRampToValueAtTime", value, endTime]);
          return origLinear(value, endTime);
        };
        const origCancel = gain.gain.cancelScheduledValues.bind(gain.gain);
        gain.gain.cancelScheduledValues = (cancelTime: number) => {
          entries.push(["cancelScheduledValues", cancelTime]);
          return origCancel(cancelTime);
        };
        gain.connect = ((dest: unknown) => {
          const res = (origConnect as (d: unknown) => unknown)(dest);
          if (armed && dest instanceof DynamicsCompressorNode) {
            const id = ++masters;
            trace.push({ id, entries, now: this.currentTime });
            if (id === 1) {
              const btn = Array.from(document.querySelectorAll("button")).find(
                (el) => el.textContent?.trim() === "试听提示音",
              );
              queueMicrotask(() => btn?.click());
            }
          }
          return res;
        }) as typeof gain.connect;
        return gain;
      }
    }
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: TracedAudioContext,
    });
  });

  await login(page, "/settings");
  await page.evaluate(
    ({ prefsKey, playedKey, stateKey }) => {
      localStorage.setItem(
        prefsKey,
        JSON.stringify({ enabled: true, volume: 80, channels: ["main"], sources: [] }),
      );
      localStorage.removeItem(playedKey);
      localStorage.removeItem(stateKey);
    },
    { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
  );

  await page.goto("/settings");
  await page.getByRole("button", { name: "重要通知", exact: true }).click();
  await page.getByRole("button", { name: "试听提示音" }).click();
  await page.waitForTimeout(900);

  // Arm same-tick microtask preview right before injecting live SSE news
  await page.evaluate(() => {
    (window as unknown as { __armMicrotaskPreview?: () => void }).__armMicrotaskPreview?.();
  });

  const store = openTestNewsStore();
  try {
    const now = Date.now();
    store.upsert(
      normalizeEqnNews(
        { no: 98301, time: now, source: "BWENEWS", channels: ["main"], zh: "News priority live overlap 98301" },
        "mcp",
        now,
      )!,
    );
  } finally {
    store.close();
  }

  await expect
    .poll(async () => page.evaluate((k) => localStorage.getItem(k) || "", NEWS_SOUND_PLAYED_KEY), {
      timeout: 10_000,
    })
    .toContain("98301");
  await expect
    .poll(
      async () =>
        page.evaluate(
          () => ((window as unknown as { __pm81OverlapTrace?: unknown[] }).__pm81OverlapTrace ?? []).length,
        ),
      { timeout: 10_000 },
    )
    .toBe(2);

  const trace = await page.evaluate(
    () =>
      (window as unknown as {
        __pm81OverlapTrace?: Array<{ id: number; entries: Array<unknown[]>; now: number }>;
      }).__pm81OverlapTrace ?? [],
  );
  const [live, preview] = trace;
  expect(live.entries.some((e) => e[0] === "setValueAtTime" && e[1] === 0)).toBe(false);
  expect(live.entries.some((e) => e[0] === "linearRampToValueAtTime" && e[1] === 0)).toBe(false);
  const liveStart = Number(live.entries[0]?.[2]);
  const previewStart = Number(preview.entries[0]?.[2]);
  expect(previewStart).toBeGreaterThanOrEqual(liveStart + 0.68);
});

for (const sequence of [
  { label: "100%->0%", steps: [{ delayMs: 70, volume: 100 }, { delayMs: 350, volume: 0 }], newsNo: 98311 },
  {
    label: "100%->75%->0%",
    steps: [
      { delayMs: 70, volume: 100 },
      { delayMs: 200, volume: 75 },
      { delayMs: 350, volume: 0 },
    ],
    newsNo: 98312,
  },
]) {
  test(`PM #81 R2 follow-up (${sequence.label}): 0% preview click cancels deferred preview while preserving full news chime`, async ({ page }) => {
    await page.addInitScript((steps) => {
      type CaptureRec = {
        id: number;
        entries: Array<unknown[]>;
        sr: number;
        n: number;
        first: number;
        last: number;
        pk: number;
        span: number;
      };
      const captures: CaptureRec[] = [];
      const processors: ScriptProcessorNode[] = [];
      let armed = false;
      let masters = 0;
      (window as unknown as { __zeroCancelCaptures?: CaptureRec[] }).__zeroCancelCaptures = captures;
      (window as unknown as { __zeroCancelProcessors?: ScriptProcessorNode[] }).__zeroCancelProcessors = processors;
      (window as unknown as { __armZeroCancelTest?: () => void }).__armZeroCancelTest = () => {
        armed = true;
      };

      const NativeCtx = window.AudioContext;
      class CaptureAudioContext extends NativeCtx {
        createGain(): GainNode {
          const gain = super.createGain();
          const origConnect = gain.connect.bind(gain);
          const entries: Array<unknown[]> = [];
          const origSet = gain.gain.setValueAtTime.bind(gain.gain);
          gain.gain.setValueAtTime = (value: number, startTime: number) => {
            entries.push(["setValueAtTime", value, startTime]);
            return origSet(value, startTime);
          };
          const origLinear = gain.gain.linearRampToValueAtTime.bind(gain.gain);
          gain.gain.linearRampToValueAtTime = (value: number, endTime: number) => {
            entries.push(["linearRampToValueAtTime", value, endTime]);
            return origLinear(value, endTime);
          };
          const origCancel = gain.gain.cancelScheduledValues.bind(gain.gain);
          gain.gain.cancelScheduledValues = (cancelTime: number) => {
            entries.push(["cancelScheduledValues", cancelTime]);
            return origCancel(cancelTime);
          };

          gain.connect = ((dest: unknown) => {
            const res = (origConnect as (d: unknown) => unknown)(dest);
            if (armed && dest instanceof DynamicsCompressorNode) {
              const id = ++masters;
              const rec: CaptureRec = { id, entries, sr: this.sampleRate, n: 0, first: -1, last: -1, pk: 0, span: 0 };
              captures.push(rec);
              const monitor = this.createScriptProcessor(2048, 1, 1);
              processors.push(monitor);
              monitor.onaudioprocess = (ev) => {
                const data = ev.inputBuffer.getChannelData(0);
                for (let i = 0; i < data.length; i += 1) {
                  const mag = Math.abs(data[i]);
                  if (mag > rec.pk) rec.pk = mag;
                  if (mag > 0.0001) {
                    if (rec.first === -1) rec.first = rec.n;
                    rec.last = rec.n;
                  }
                  rec.n += 1;
                }
                rec.span = rec.first >= 0 ? (rec.last - rec.first) / rec.sr : 0;
              };
              origConnect(monitor);
              monitor.connect(this.destination);

              if (id === 1) {
                const btn = Array.from(document.querySelectorAll("button")).find(
                  (el) => el.textContent?.trim() === "试听提示音",
                );
                const slider = document.querySelector<HTMLInputElement>("input.news-sound-volume-slider");
                const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
                for (const step of steps) {
                  setTimeout(() => {
                    if (slider && setVal) {
                      setVal.call(slider, String(step.volume));
                      slider.dispatchEvent(new Event("input", { bubbles: true }));
                      slider.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                    queueMicrotask(() => btn?.click());
                  }, step.delayMs);
                }
              }
            }
            return res;
          }) as typeof gain.connect;
          return gain;
        }
      }
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        writable: true,
        value: CaptureAudioContext,
      });
    }, sequence.steps);

    await login(page, "/settings");
    await page.evaluate(
      ({ prefsKey, playedKey, stateKey }) => {
        localStorage.setItem(
          prefsKey,
          JSON.stringify({ enabled: true, volume: 100, channels: ["main"], sources: [] }),
        );
        localStorage.removeItem(playedKey);
        localStorage.removeItem(stateKey);
      },
      { prefsKey: NEWS_SOUND_PREFS_KEY, playedKey: NEWS_SOUND_PLAYED_KEY, stateKey: NEWS_SOUND_STATE_KEY },
    );

    await page.goto("/settings");
    await page.getByRole("button", { name: "重要通知", exact: true }).click();
    const card = page.locator('[data-news-sound-settings="card"]');
    await card.getByRole("button", { name: "试听提示音" }).click();
    await page.waitForTimeout(900);

    await page.evaluate(() => {
      (window as unknown as { __armZeroCancelTest?: () => void }).__armZeroCancelTest?.();
    });

    const store = openTestNewsStore();
    try {
      const now = Date.now();
      store.upsert(
        normalizeEqnNews(
          {
            no: sequence.newsNo,
            time: now,
            source: "BWENEWS",
            channels: ["main"],
            zh: `Deferred preview zero-cancel ${sequence.newsNo}`,
          },
          "mcp",
          now,
        )!,
      );
    } finally {
      store.close();
    }

    await expect
      .poll(async () => page.evaluate((k) => localStorage.getItem(k) || "", NEWS_SOUND_PLAYED_KEY), {
        timeout: 10_000,
      })
      .toContain(String(sequence.newsNo));
    await page.waitForTimeout(1_500);

    await expect(card.getByRole("slider", { name: "提示音音量" })).toHaveValue("0");
    await expect(card).toContainText("当前音量为 0%（静音）");

    const captures = await page.evaluate(
      () =>
        (window as unknown as {
          __zeroCancelCaptures?: Array<{ id: number; entries: Array<unknown[]>; pk: number; span: number }>;
        }).__zeroCancelCaptures ?? [],
    );
    expect(captures.length).toBe(2);
    const [live, deferredPreview] = captures;
    expect(live.entries.length).toBe(1);
    expect(live.pk).toBeGreaterThan(0.4);
    expect(live.span).toBeGreaterThan(0.65);
    expect(deferredPreview.pk).toBe(0);
  });
}
