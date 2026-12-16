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
    scanBudget: {
      at: BASE_NOW - 10 * 60_000,
      expired: false,
      hasNonPublic: false,
      chains: [],
      modes: [],
      hosts: [],
      today: { used: 55_000, cap: 300_000, remaining: 245_000 },
      month: { used: 1_650_000, cap: 9_000_000, remaining: 7_350_000 },
    },
    sampleExpired: false,
    grantExpired: false,
    rows: [
      {
        id: "blockpi",
        name: "BlockPI",
        source: "BSC 归档节点",
        provider: "blockpi",
        chain: "bsc",
        host: null,
        unit: "RU",
        state: "已采集",
        quotaKind: "plan",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: null,
        at: BASE_NOW - 5 * 60_000,
        lastSuccessMs: null,
        today: { calls: 125_000, failures: null, limited: null, opens: null },
        month: { calls: 2_840_000, failures: null, limited: null, opens: null },
      },
      {
        id: "ankr",
        name: "Ankr",
        source: "BSC 归档节点",
        provider: "ankr",
        chain: "bsc",
        host: null,
        unit: "",
        state: "未接入",
        quotaKind: "inactive",
        accountingNote: null,
        since: null,
        detailSince: null,
        at: null,
        lastSuccessMs: null,
        today: null,
        month: null,
      },
      {
        id: "chain:bsc",
        name: "BSC",
        source: "PublicNode · 公共节点",
        provider: "public",
        chain: "bsc",
        host: "bsc-rpc.publicnode.com",
        unit: "次",
        state: "已采集",
        quotaKind: "unbounded",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 10 * 60_000,
        lastSuccessMs: BASE_NOW - 11 * 60_000,
        today: { calls: 420, failures: 2, limited: 1, opens: 0 },
        month: { calls: 12_300, failures: 18, limited: 7, opens: 1 },
      },
      {
        id: "chain:ethereum",
        name: "ETH",
        source: "PublicNode · 公共节点",
        provider: "public",
        chain: "ethereum",
        host: "ethereum-rpc.publicnode.com",
        unit: "次",
        state: "已采集",
        quotaKind: "unbounded",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 10 * 60_000,
        lastSuccessMs: BASE_NOW - 11 * 60_000,
        today: { calls: 180, failures: 0, limited: 0, opens: 0 },
        month: { calls: 5_100, failures: 3, limited: 1, opens: 0 },
      },
      {
        id: "chain:base",
        name: "Base",
        source: "PublicNode · 公共节点",
        provider: "public",
        chain: "base",
        host: "base-rpc.publicnode.com",
        unit: "次",
        state: "已过期",
        quotaKind: "unbounded",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 4 * 3_600_000,
        lastSuccessMs: BASE_NOW - 4 * 3_600_000,
        today: { calls: 90, failures: 1, limited: 0, opens: 0 },
        month: { calls: 3_000, failures: 4, limited: 2, opens: 0 },
      },
      {
        id: "drpc",
        name: "dRPC",
        source: "备用节点",
        provider: "drpc",
        chain: null,
        host: null,
        unit: "",
        state: "未启用",
        quotaKind: "inactive",
        accountingNote: null,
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

function buildAlchemyMixedUsage() {
  return buildMockUsage({
    scanBudget: {
      at: BASE_NOW - 8 * 60_000,
      expired: false,
      hasNonPublic: true,
      chains: ["BSC", "ETH"],
      modes: ["custom", "alchemy"],
      hosts: ["bsc-paid.example.com", "eth-mainnet.g.alchemy.com"],
      today: { used: 55_000, cap: 300_000, remaining: 245_000 },
      month: { used: 1_650_000, cap: 9_000_000, remaining: 7_350_000 },
    },
    rows: [
      {
        id: "blockpi",
        name: "BlockPI",
        source: "BSC 归档节点",
        provider: "blockpi",
        chain: "bsc",
        host: null,
        unit: "RU",
        state: "已采集",
        quotaKind: "plan",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: null,
        at: BASE_NOW - 5 * 60_000,
        lastSuccessMs: null,
        today: { calls: 125_000, failures: null, limited: null, opens: null },
        month: { calls: 2_840_000, failures: null, limited: null, opens: null },
      },
      {
        id: "shared-cu-budget",
        name: "三链自设预算",
        source: "Alchemy / 自定义节点 · 三链共用 CU 上限",
        provider: "shared_budget",
        chain: "multi",
        host: null,
        unit: "CU",
        state: "已采集",
        quotaKind: "shared_budget",
        accountingNote: "BSC / ETH / Base 三链共用此自设 CU 上限，非第三方账号套餐总额",
        since: "2026-12-01",
        detailSince: null,
        at: BASE_NOW - 8 * 60_000,
        lastSuccessMs: null,
        today: { calls: 55_000, failures: null, limited: null, opens: null },
        month: { calls: 1_650_000, failures: null, limited: null, opens: null },
      },
      {
        id: "ankr",
        name: "Ankr",
        source: "BSC 归档节点",
        provider: "ankr",
        chain: "bsc",
        host: null,
        unit: "",
        state: "未接入",
        quotaKind: "inactive",
        accountingNote: null,
        since: null,
        detailSince: null,
        at: null,
        lastSuccessMs: null,
        today: null,
        month: null,
      },
      {
        id: "chain:bsc",
        name: "BSC",
        source: "自定义节点 (bsc-paid.example.com) · 共用三链自设预算",
        provider: "custom",
        chain: "bsc",
        host: "bsc-paid.example.com",
        unit: "次",
        state: "已采集",
        quotaKind: "shared_chain",
        accountingNote: "按链汇总，可能含切换前公共节点调用",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 8 * 60_000,
        lastSuccessMs: BASE_NOW - 9 * 60_000,
        today: { calls: 500, failures: 1, limited: 0, opens: 0 },
        month: { calls: 14_000, failures: 12, limited: 3, opens: 0 },
      },
      {
        id: "chain:ethereum",
        name: "ETH",
        source: "Alchemy · 共用三链自设预算",
        provider: "alchemy",
        chain: "ethereum",
        host: "eth-mainnet.g.alchemy.com",
        unit: "次",
        state: "已采集",
        quotaKind: "shared_chain",
        accountingNote: "按链汇总，可能含切换前公共节点调用",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 8 * 60_000,
        lastSuccessMs: BASE_NOW - 9 * 60_000,
        today: { calls: 300, failures: 0, limited: 0, opens: 0 },
        month: { calls: 4_000, failures: 2, limited: 0, opens: 0 },
      },
      {
        id: "chain:base",
        name: "Base",
        source: "PublicNode · 公共节点",
        provider: "public",
        chain: "base",
        host: "base-rpc.publicnode.com",
        unit: "次",
        state: "已采集",
        quotaKind: "unbounded",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: BASE_NOW - 8 * 60_000,
        lastSuccessMs: BASE_NOW - 9 * 60_000,
        today: { calls: 200, failures: 0, limited: 0, opens: 0 },
        month: { calls: 2_000, failures: 1, limited: 0, opens: 0 },
      },
      {
        id: "drpc",
        name: "dRPC",
        source: "备用节点",
        provider: "drpc",
        chain: null,
        host: null,
        unit: "",
        state: "未启用",
        quotaKind: "inactive",
        accountingNote: null,
        since: null,
        detailSince: null,
        at: null,
        lastSuccessMs: null,
        today: null,
        month: null,
      },
    ],
  });
}

async function loginToRpc(page: import("@playwright/test").Page) {
  await page.goto("/login?next=%2Fsettings%2Frpc");
  await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/settings\/rpc$/);
}

test("RPC unified panel removes region labels, shows row-level quota/share percentages and stays overflow-free", async ({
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

  // Zero HK / Orca regional labels anywhere in main content
  const mainText = await page.locator("main").innerText();
  expect(mainText).not.toMatch(/香港|Orca/i);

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

  // Row-level percentage bars and sublabels
  const blockpiRow = page.getByTestId("rpc-row-blockpi");
  await expect(blockpiRow).toContainText("余 72.8%");
  await expect(blockpiRow).toContainText("占套餐 0.3%");
  await expect(blockpiRow).toContainText("占套餐 5.7%");

  const bscRow = page.getByTestId("rpc-row-chain:bsc");
  await expect(bscRow).toContainText("占公共调用 60.9%");
  await expect(bscRow).toContainText("无配额上限");
  await expect(bscRow).toContainText("报错 0.5%");

  const ethRow = page.getByTestId("rpc-row-chain:ethereum");
  await expect(ethRow).toContainText("占公共调用 26.1%");
  await expect(ethRow).toContainText("正常 100%");

  await expect(page.getByTestId("rpc-row-ankr")).toContainText("未接入统计");
  await expect(page.getByTestId("rpc-row-drpc")).toContainText("暂未启用");
  expect(apiCalls).toBe(1);

  // Switching period must reuse the same snapshot and update share %
  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(page.getByText("20,400")).toBeVisible();
  await expect(bscRow).toContainText("占公共调用 60.3%");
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

test("RPC panel displays shared 3-chain CU self-budget and provider-switch caveat for alchemy/custom modes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.route("**/api/rpc-usage", async (route) => {
    await route.fulfill({ json: buildAlchemyMixedUsage() });
  });

  await loginToRpc(page);

  const mainText = await page.locator("main").innerText();
  expect(mainText).not.toMatch(/香港|Orca/i);

  const budgetCard = page.getByTestId("rpc-quota-card-budget");
  await expect(budgetCard).toBeVisible();
  await expect(budgetCard).toContainText("多链扫描 · 自设预算剩余");
  await expect(budgetCard).toContainText("非账号套餐总额");
  await expect(budgetCard).toContainText("81.7%");

  const sharedRow = page.getByTestId("rpc-row-shared-cu-budget");
  await expect(sharedRow).toContainText("三链自设预算");
  await expect(sharedRow).toContainText("自设预算余 81.7%");
  await expect(sharedRow).toContainText("占日上限 18.3%");
  await expect(sharedRow).toContainText("占月上限 18.3%");

  const ethRow = page.getByTestId("rpc-row-chain:ethereum");
  await expect(ethRow).toContainText("Alchemy");
  await expect(ethRow).toContainText("可能含切换前公共节点调用");
  await expect(ethRow).toContainText("占多链调用 30%");
  await expect(ethRow).toContainText("共用三链自设预算");

  const bscRow = page.getByTestId("rpc-row-chain:bsc");
  await expect(bscRow).toContainText("bsc-paid.example.com");
  await expect(bscRow).toContainText("占多链调用 50%");

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `alchemy mixed mode no overflow at ${width}px`).toBe(true);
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
