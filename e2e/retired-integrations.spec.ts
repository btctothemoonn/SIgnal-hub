import { expect, test } from "@playwright/test";

test("retired integrations have no settings, navigation, or active endpoints", async ({ page, request }) => {
  for (const path of ["/api/douyin", "/api/douyin/refresh", "/api/wecom/reports", "/api/wecom/ingest"]) {
    const response = await request.post(path, { data: {} });
    expect(response.status()).toBe(410);
    expect(response.headers()["cache-control"]).toBe("no-store");
  }

  await page.goto("/login?next=%2Fsettings");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { name: "监控设置" })).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('a[href="/douyin"], a[href="/wecom"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "抖音博主" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Telegram 频道/ })).toBeVisible();
  }
  const mobileNav = page.getByRole("navigation", { name: "Mobile primary navigation" });
  const links = mobileNav.getByRole("link");
  for (const width of [360, 390, 440]) {
    await page.setViewportSize({ width, height: width === 440 ? 956 : 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await links.evaluateAll(items => items.map(item => item.getAttribute("href"))))
      .toEqual(["/", "/alerts", "/news", "/intel", "/holding", "/watch", "/review", "/settings"]);
    await expect(page.getByRole("button", { name: "更多", exact: true })).toHaveCount(0);
    await expect(mobileNav.locator('a[href="/settings"]')).toHaveAttribute("aria-current", "page");
    const boxes = await links.evaluateAll(items => items.map(item => {
      const r = item.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }));
    for (const box of boxes) {
      expect(box.width).toBeGreaterThan(30);
      expect(box.height).toBeGreaterThanOrEqual(40);
      expect(Math.abs(box.y - boxes[0].y)).toBeLessThanOrEqual(2);
    }
  }

  const settings = await page.request.get("/api/settings");
  expect(settings.ok()).toBe(true);
  expect(Object.keys((await settings.json()).config).sort()).toEqual(["hynixPremiumAlert", "telegramChannels", "twitterAccounts"]);
  const retiredAction = await page.request.post("/api/settings", { data: { action: "douyin.setEnabled", enabled: true } });
  expect(retiredAction.status()).toBe(400);
  for (const path of ["/douyin", "/wecom"]) {
    expect((await page.request.get(path)).status()).toBe(404);
  }
  for (const path of ["/stocks", "/alpha"]) {
    const retired = await page.request.get(path, { maxRedirects: 0 });
    expect(retired.status()).toBe(307);
    expect(retired.headers().location).toBe("/alerts/equities");
  }
  await expect(page.locator('a[href="/stocks"]')).toHaveCount(0);
});
