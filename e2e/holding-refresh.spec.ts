import { expect, test } from "@playwright/test";

test("holding tabs poll only the visible account and use Tiger's stored snapshot", async ({ page }) => {
  const requests: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/holdings/**", async route => {
    const url = new URL(route.request().url());
    requests.push(url.pathname.replace("/api/holdings/", "") + url.search);
    if (url.pathname === "/api/holdings/binance") {
      await route.fulfill({ json: { success: true, snapshot: {
        exchange: "binance", accountMode: "standard", updatedAt: new Date().toISOString(),
        spotBalances: [], futuresPositions: [], warnings: [],
        summary: { spotAssetCount: 0, futuresPositionCount: 0, futuresWalletBalance: 0,
          futuresUnrealizedPnl: 0, futuresMarginBalance: 0, futuresAvailableBalance: 0,
          futuresLongNotional: 0, futuresShortNotional: 0, futuresGrossNotional: 0, futuresNetNotional: 0 },
      }, equityHistory: [] } });
      return;
    }
    if (url.pathname === "/api/holdings/monitor") {
      await route.fulfill({ json: { success: true, snapshot: {
        status: "live", positions: [], events: [], updatedAt: null, lastSuccessAt: null, error: null,
      } } });
      return;
    }
    // The other tabs can poll and force a retry even when their account is unconfigured.
    await route.fulfill({ json: { success: false, error: "测试账户未配置" } });
  });
  await page.clock.install();
  await page.goto("/login?next=%2Fholding");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  const count = (path: string) => requests.filter(value => value === path).length;
  const visibility = (state: "hidden" | "visible") => page.evaluate(next => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: next });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

  await expect(page.getByRole("region", { name: "持仓监控" })).toContainText("监控中");
  const binanceEndpoints = ["binance", "monitor", "risk"];
  await expect.poll(() => binanceEndpoints.map(count)).toEqual([1, 1, 1]);
  await page.clock.fastForward(30_000);
  await expect.poll(() => binanceEndpoints.map(count)).toEqual([2, 2, 2]);
  await visibility("hidden");
  await page.clock.fastForward(90_000);
  expect(binanceEndpoints.map(count)).toEqual([2, 2, 2]);
  await visibility("visible");
  await expect.poll(() => binanceEndpoints.map(count)).toEqual([3, 3, 3]);

  await page.getByRole("tab", { name: "美股证券" }).click();
  await expect.poll(() => count("tiger")).toBe(1);
  await page.clock.fastForward(30_000);
  await expect.poll(() => count("tiger?cacheOnly=1")).toBe(1);
  await visibility("hidden");
  await page.clock.fastForward(90_000);
  expect(count("tiger?cacheOnly=1")).toBe(1);
  await visibility("visible");
  await expect.poll(() => count("tiger?cacheOnly=1")).toBe(2);
  await page.getByRole("button", { name: "刷新 Tiger 持仓" }).click();
  await expect.poll(() => count("tiger?refresh=1")).toBe(1);

  await page.getByRole("tab", { name: "跟踪账户" }).click();
  await expect.poll(() => count("tracked?profile=alex")).toBe(1);
  await page.clock.fastForward(30_000);
  await expect.poll(() => count("tracked?profile=alex")).toBe(2);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect.poll(() => count("tracked?profile=alex&refresh=1")).toBe(1);
  expect(binanceEndpoints.map(count)).toEqual([3, 3, 3]);
  expect(count("tiger?cacheOnly=1")).toBe(2);
  expect(errors).toEqual([]);
});
