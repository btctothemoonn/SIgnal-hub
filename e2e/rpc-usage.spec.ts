import { expect, test } from "@playwright/test";

const BASE_NOW = Date.parse("2026-12-16T08:00:00Z");

function buildMockUsage(overrides: Record<string, unknown> = {}) {
  return {
    day: "2026-12-16",
    month: "2026-12",
    now: BASE_NOW,
    sample: { checked: BASE_NOW - 12 * 60_000, remaining: 36_420_000 },
    plan: { total: 50_000_000, expires: BASE_NOW + 30 * 86_400_000 },
    grant: { ceiling: 10_000_000, until: BASE_NOW + 4 * 86_400_000, left: 2_200_000 },
    sampleExpired: false,
    grantExpired: false,
    rows: [
      {
        name: "BlockPI",
        source: "香港 BTW · BSC",
        unit: "RU",
        state: "已采集",
        since: "2026-12-01",
        detailSince: null,
        at: BASE_NOW - 5 * 60_000,
        lastSuccessMs: null,
        today: { calls: 125_000, failures: null, limited: null, opens: null },
        month: { calls: 2_840_000, failures: null, limited: null, opens: null },
      },
      {
        name: "Ankr",
        source: "香港 · BSC",
        unit: "",
        state: "未接入",
        since: null,
        detailSince: null,
        at: null,
        lastSuccessMs: null,
        today: null,
        month: null,
      },
      {
        name: "BSC",
        source: "Orca 公共节点",
        unit: "次",
        state: "已采集",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 10 * 60_000,
        lastSuccessMs: BASE_NOW - 11 * 60_000,
        today: { calls: 420, failures: 2, limited: 1, opens: 0 },
        month: { calls: 12_300, failures: 18, limited: 7, opens: 1 },
      },
      {
        name: "ETH",
        source: "Orca 公共节点",
        unit: "次",
        state: "已采集",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 10 * 60_000,
        lastSuccessMs: BASE_NOW - 11 * 60_000,
        today: { calls: 180, failures: 0, limited: 0, opens: 0 },
        month: { calls: 5_100, failures: 3, limited: 1, opens: 0 },
      },
      {
        name: "Base",
        source: "Orca 公共节点",
        unit: "次",
        state: "已过期",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 4 * 3_600_000,
        lastSuccessMs: BASE_NOW - 4 * 3_600_000,
        today: { calls: 90, failures: 1, limited: 0, opens: 0 },
        month: { calls: 3_000, failures: 4, limited: 2, opens: 0 },
      },
      {
        name: "dRPC",
        source: "备用节点",
        unit: "",
        state: "未启用",
        since: null,
        detailSince: null,
        at: null,
        lastSuccessMs: null,
        today: null,
        month: null,
      },
    ],
    ...overrides,
  };
}

async function loginToRpc(page: import("@playwright/test").Page) {
  await page.goto("/login?next=%2Fsettings%2Frpc");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/settings\/rpc$/);
}

test("RPC quota panel highlights remaining quota, percentages, period toggle, refresh and responsive layout", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let apiCalls = 0;

  await page.route("**/api/rpc-usage", async (route) => {
    apiCalls += 1;
    await route.fulfill({ json: buildMockUsage() });
  });

  await loginToRpc(page);

  const blockpiCard = page.getByTestId("rpc-quota-card-blockpi");
  const grantCard = page.getByTestId("rpc-quota-card-grant");

  await expect(blockpiCard).toBeVisible();
  await expect(blockpiCard).toContainText("36,420,000");
  await expect(blockpiCard).toContainText("72.8%");
  await expect(blockpiCard).toContainText("27.2%");
  await expect(blockpiCard).toContainText("余量充足");

  await expect(grantCard).toBeVisible();
  await expect(grantCard).toContainText("2,200,000");
  await expect(grantCard).toContainText("22%");
  await expect(grantCard).toContainText("78%");
  await expect(grantCard).toContainText("余量偏低");
  expect(apiCalls).toBe(1);

  // Switching period must reuse the same snapshot without refetching
  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(page.getByText("20,400")).toBeVisible();
  expect(apiCalls).toBe(1);

  // Manual refresh triggers a single new request
  await page.getByRole("button", { name: "刷新快照" }).click();
  await expect.poll(() => apiCalls).toBe(2);

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `no horizontal overflow at ${width}px`).toBe(true);
  }

  expect(errors).toEqual([]);
});

test("RPC quota panel gracefully handles depleted, unbounded, missing and failed states", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  let mode: "fail" | "edge" = "fail";
  await page.route("**/api/rpc-usage", async (route) => {
    if (mode === "fail") {
      await route.fulfill({ status: 500, json: { error: "boom" } });
      return;
    }
    await route.fulfill({
      json: buildMockUsage({
        sample: { checked: BASE_NOW - 10 * 60_000, remaining: 0 },
        plan: { total: 50_000_000, expires: BASE_NOW + 10 * 86_400_000 },
        grant: null,
        sampleExpired: false,
        grantExpired: false,
      }),
    });
  });

  await loginToRpc(page);
  await expect(page.locator("main").getByRole("alert")).toContainText("读取本地 RPC 快照失败");

  mode = "edge";
  await page.getByRole("button", { name: "重新读取" }).click();

  const blockpiCard = page.getByTestId("rpc-quota-card-blockpi");
  const grantCard = page.getByTestId("rpc-quota-card-grant");
  await expect(blockpiCard).toContainText("已耗尽");
  await expect(blockpiCard).toContainText("0%");
  await expect(blockpiCard).toContainText("100%");
  await expect(grantCard).toContainText("未统计");

  expect(errors).toEqual([]);
});
