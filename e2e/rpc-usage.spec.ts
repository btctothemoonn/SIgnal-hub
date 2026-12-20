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
    ankrEstimate: null,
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
      // Distinct daily (90% remaining) vs monthly (20% remaining) budgets for clear period-toggle verification.
      today: { used: 30_000, cap: 300_000, remaining: 270_000 },
      month: { used: 7_200_000, cap: 9_000_000, remaining: 1_800_000 },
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
        today: { calls: 30_000, failures: null, limited: null, opens: null },
        month: { calls: 7_200_000, failures: null, limited: null, opens: null },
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

test("RPC panel displays shared 3-chain CU self-budget, distinct daily/monthly toggle and provider-switch caveat", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let apiCalls = 0;

  await page.route("**/api/rpc-usage", async (route) => {
    apiCalls += 1;
    await route.fulfill({ json: buildAlchemyMixedUsage() });
  });

  await loginToRpc(page);

  const mainText = await page.locator("main").innerText();
  expect(mainText).not.toMatch(/香港|Orca/i);

  // Hero card defaults to monthly self-budget (20% remaining -> warning "余量偏低")
  const budgetCard = page.getByTestId("rpc-quota-card-budget");
  await expect(budgetCard).toBeVisible();
  await expect(budgetCard).toContainText("多链扫描 · 自设预算剩余");
  await expect(budgetCard).toContainText("非账号套餐总额");
  await expect(budgetCard).toContainText("20%");
  await expect(budgetCard).toContainText("余量偏低");

  // Initial period is "今日": shared budget row shows daily 90% remaining, BSC 50%, ETH 30%
  const sharedRow = page.getByTestId("rpc-row-shared-cu-budget");
  await expect(sharedRow).toContainText("三链自设预算");
  await expect(sharedRow).toContainText("自设预算余 90%");
  await expect(sharedRow).toContainText("占日上限 10%");
  await expect(sharedRow).toContainText("占月上限 80%");

  const ethRow = page.getByTestId("rpc-row-chain:ethereum");
  await expect(ethRow).toContainText("Alchemy");
  await expect(ethRow).toContainText("可能含切换前公共节点调用");
  await expect(ethRow).toContainText("占多链调用 30%");
  await expect(ethRow).toContainText("共用三链自设预算");

  const bscRow = page.getByTestId("rpc-row-chain:bsc");
  await expect(bscRow).toContainText("bsc-paid.example.com");
  await expect(bscRow).toContainText("占多链调用 50%");
  expect(apiCalls).toBe(1);

  // Switch period to "本月": percentages update cleanly without refetching
  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(sharedRow).toContainText("自设预算余 20%");
  await expect(bscRow).toContainText("占多链调用 70%");
  await expect(ethRow).toContainText("占多链调用 20%");
  expect(apiCalls).toBe(1);

  // Switch back to "今日": restores daily 90% and 50%
  await page.getByRole("button", { name: "今日", exact: true }).click();
  await expect(sharedRow).toContainText("自设预算余 90%");
  await expect(bscRow).toContainText("占多链调用 50%");
  expect(apiCalls).toBe(1);

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `alchemy mixed mode no overflow at ${width}px`).toBe(true);
  }

  expect(errors).toEqual([]);
});

test("RPC quota panel gracefully handles depleted (0%), missing-period fallback and failed states", async ({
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
    const base = buildAlchemyMixedUsage();
    await route.fulfill({
      json: {
        ...base,
        sample: { checked: BASE_NOW - 10 * 60_000, remaining: 0 },
        plan: { total: 50_000_000, expires: BASE_NOW + 10 * 86_400_000 },
        grant: null,
        scanBudget: {
          ...base.scanBudget,
          today: { used: 300_000, cap: 300_000, remaining: 0 },
          month: { used: 9_000_000, cap: 9_000_000, remaining: 0 },
        },
        rows: [
          base.rows[0],
          {
            ...base.rows[1],
            today: { calls: 300_000, failures: null, limited: null, opens: null },
            month: { calls: 9_000_000, failures: null, limited: null, opens: null },
          },
          base.rows[2],
          // Cross-day expired shared_chain: today=null, month has calls -> must say 该周期未统计 (never 今日 0 次)
          {
            ...base.rows[3],
            state: "已过期",
            today: null,
            month: { calls: 4_000, failures: 2, limited: 0, opens: 0 },
          },
          // Legacy unbounded chain missing month: today has calls, month=null -> month must say 该周期未统计 (never 本月 0 次)
          {
            ...base.rows[5],
            state: "已采集",
            today: { calls: 50, failures: 0, limited: null, opens: null },
            month: null,
          },
          base.rows[6],
        ],
        sampleExpired: false,
        grantExpired: false,
      },
    });
  });

  await loginToRpc(page);
  await expect(page.locator("main").getByRole("alert")).toContainText("读取本地 RPC 快照失败");

  mode = "edge";
  await page.getByRole("button", { name: "重新读取" }).click();

  const blockpiCard = page.getByTestId("rpc-quota-card-blockpi");
  const grantCard = page.getByTestId("rpc-quota-card-grant");
  const budgetCard = page.getByTestId("rpc-quota-card-budget");
  await expect(blockpiCard).toContainText("已耗尽");
  await expect(blockpiCard).toContainText("0%");
  await expect(blockpiCard).toContainText("100%");
  await expect(grantCard).toContainText("未统计");
  await expect(budgetCard).toContainText("已耗尽");
  await expect(budgetCard).toContainText("0%");

  await expect(page.getByTestId("rpc-row-blockpi")).toContainText("余 0%");
  await expect(page.getByTestId("rpc-row-shared-cu-budget")).toContainText("自设预算余 0%");

  // Missing today on expired shared_chain must show "该周期未统计" + "快照已过期", never "今日 0 次"
  const bscRow = page.getByTestId("rpc-row-chain:bsc");
  await expect(bscRow).toContainText("该周期未统计");
  await expect(bscRow).toContainText("快照已过期");
  await expect(bscRow).not.toContainText("今日 0 次");

  // Switch to "本月": BSC shows month share, Base (month=null) shows "该周期未统计", never "本月 0 次"
  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(bscRow).toContainText("占多链调用 100%");
  const baseRow = page.getByTestId("rpc-row-chain:base");
  await expect(baseRow).toContainText("该周期未统计");
  await expect(baseRow).not.toContainText("本月 0 次");

  expect(errors).toEqual([]);
});

test("RPC panel displays Ankr 200M estimated cap, hides remaining % when cap is null, and shows merged PublicNode + BlockPI fallback note", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  let ankrCap: number | null = 200_000_000;
  await page.route("**/api/rpc-usage", async (route) => {
    const base = buildMockUsage();
    await route.fulfill({
      json: {
        ...base,
        ankrEstimate: {
          at: BASE_NOW - 3 * 60_000,
          since: "2026-12-01",
          expired: false,
          chains: ["BSC"],
          cap: ankrCap,
          today: { calls: 1_500, estUnits: 300_000, failures: 2, limited: 1 },
          month: {
            calls: 45_000,
            estUnits: 9_000_000,
            failures: 12,
            limited: 3,
            remaining: ankrCap != null ? Math.max(0, ankrCap - 9_000_000) : null,
          },
        },
        rows: [
          {
            ...base.rows[0],
            accountingNote: "另含站点本地调用（BSC 今日 18 次 / 本月 142 次；未计入上方 RU）",
          },
          {
            id: "ankr",
            name: "Ankr",
            source: "BSC 归档节点 · 按 JSON-RPC 请求项估算（200 Credits/项）",
            provider: "ankr",
            origin: "local",
            chain: "bsc",
            host: null,
            unit: "次",
            state: "已采集",
            quotaKind: "ankr_estimate",
            accountingNote:
              ankrCap != null
                ? "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），非 Ankr 官方账单余额"
                : "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计）；未配置 ANKR_MONTHLY_CAP，不展示上限百分比",
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 3 * 60_000,
            lastSuccessMs: null,
            today: { calls: 1_500, failures: 2, limited: 1, opens: null, estUnits: 300_000, estUnit: "Credits" },
            month: { calls: 45_000, failures: 12, limited: 3, opens: null, estUnits: 9_000_000, estUnit: "Credits" },
          },
          {
            ...base.rows[2],
            source: "PublicNode · 公共节点（全站合并）",
          },
          ...base.rows.slice(3),
        ],
      },
    });
  });

  await loginToRpc(page);

  const mainText = await page.locator("main").innerText();
  expect(mainText).not.toMatch(/香港|Orca/i);

  // 1. With 200M cap: Ankr Spotlight card is shown with explicit "估算" labels
  const ankrCard = page.getByTestId("rpc-quota-card-ankr");
  await expect(ankrCard).toBeVisible();
  await expect(ankrCard).toContainText("Ankr · 月度估算剩余额度");
  await expect(ankrCard).toContainText("估算剩余");
  await expect(ankrCard).toContainText("95.5%");
  await expect(ankrCard).toContainText("非官方余额");
  await expect(ankrCard).toContainText("估算充足");

  const ankrRow = page.getByTestId("rpc-row-ankr");
  await expect(ankrRow).toContainText("月余估算 95.5%");
  await expect(ankrRow).toContainText("估算 300K Credits · 占上限 0.2%");
  await expect(ankrRow).toContainText("估算 9M Credits · 占上限 4.5%");

  // BlockPI shows objective per-chain site local calls without mixing into RU
  const blockpiRow = page.getByTestId("rpc-row-blockpi");
  await expect(blockpiRow).toContainText("125,000 RU");
  await expect(blockpiRow).toContainText("另含站点本地调用");
  await expect(blockpiRow).toContainText("BSC 今日 18 次 / 本月 142 次");
  await expect(blockpiRow).not.toContainText("回退");

  // Merged PublicNode source visible
  await expect(page.getByTestId("rpc-row-chain:bsc")).toContainText("全站合并");

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `ankr 200M cap no overflow at ${width}px`).toBe(true);
  }

  // 2. Without cap (ANKR_MONTHLY_CAP unset): Ankr Hero card disappears, row never shows remaining %
  await page.setViewportSize({ width: 1440, height: 960 });
  ankrCap = null;
  await page.getByRole("button", { name: "刷新快照" }).click();
  await expect(ankrCard).toHaveCount(0);
  await expect(ankrRow).toContainText("未配置月上限");
  await expect(ankrRow).toContainText("估算 9M Credits");
  await expect(ankrRow).not.toContainText("月余估算");
  await expect(ankrRow).not.toContainText("占上限");

  expect(errors).toEqual([]);
});

test("P2 regressions: Ankr over-cap (1200/1000=120%), isolated scan vs site PublicNode, and bidirectional cross-day expiry", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  let includeReverseCrossDay = false;

  await page.route("**/api/rpc-usage", async (route) => {
    const base = buildMockUsage();
    const extraRows = includeReverseCrossDay
      ? [
          // P2 #3 Direction B: Base merged with yesterday fresh local (today=null) + today expired scan (today=已过期, month=已采集)
          {
            id: "chain:base",
            name: "Base",
            source: "PublicNode · 公共节点（全站合并）",
            provider: "public",
            origin: "merged",
            chain: "base",
            host: "base-rpc.publicnode.com",
            unit: "次",
            state: "已过期",
            periodState: { today: "已过期", month: "已采集" },
            periodNote: {
              today: "多链扫描快照已过期；站点本地计量尚无今日数据",
              month: "多链扫描快照已过期，本月已合并但多链扫描未更新",
            },
            scanCalls: { today: 4, month: 14 },
            localCalls: { today: null, month: 5 },
            scanFresh: false,
            quotaKind: "unbounded",
            accountingNote: "多链扫描快照已过期；站点本地计量尚无今日数据",
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 3 * 3600_000,
            lastSuccessMs: null,
            today: { calls: 4, failures: 0, limited: 0, opens: null },
            month: { calls: 19, failures: 0, limited: 0, opens: null },
          },
        ]
      : [];
    await route.fulfill({
      json: {
        ...base,
        ankrEstimate: {
          at: BASE_NOW - 3 * 60_000,
          since: "2026-12-01",
          expired: false,
          chains: ["BSC"],
          cap: 1_000,
          today: { calls: 6, estUnits: 1_200, failures: 1, limited: 0 },
          month: { calls: 6, estUnits: 1_200, failures: 1, limited: 0, remaining: 0 },
        },
        scanBudget: {
          at: BASE_NOW - 5 * 60_000,
          expired: false,
          hasNonPublic: true,
          chains: ["BSC"],
          modes: ["alchemy"],
          hosts: ["bnb-mainnet.g.alchemy.com"],
          today: { used: 26, cap: 300_000, remaining: 299_974 },
          month: { used: 26, cap: 9_000_000, remaining: 8_999_974 },
        },
        rows: [
          base.rows[0],
          {
            id: "ankr",
            name: "Ankr",
            source: "BSC 归档节点 · 按 JSON-RPC 请求项估算（200 Credits/项）",
            provider: "ankr",
            origin: "local",
            chain: "bsc",
            host: null,
            unit: "次",
            state: "已采集",
            quotaKind: "ankr_estimate",
            accountingNote: "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），非 Ankr 官方账单余额",
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 3 * 60_000,
            lastSuccessMs: null,
            today: { calls: 6, failures: 1, limited: 0, opens: null, estUnits: 1_200, estUnit: "Credits" },
            month: { calls: 6, failures: 1, limited: 0, opens: null, estUnits: 1_200, estUnit: "Credits" },
          },
          // P2 #2: BSC-only Alchemy scan (1 call) + site PublicNode BSC (7 calls)
          {
            id: "chain:bsc",
            name: "BSC",
            source: "Alchemy · 共用三链自设预算",
            provider: "alchemy",
            origin: "scan",
            chain: "bsc",
            host: "bnb-mainnet.g.alchemy.com",
            unit: "次",
            state: "已采集",
            periodState: { today: "已采集", month: "已采集" },
            scanCalls: { today: 1, month: 1 },
            localCalls: null,
            scanFresh: true,
            quotaKind: "shared_chain",
            accountingNote: "按链汇总，可能含切换前公共节点调用",
            since: "2026-12-01",
            detailSince: "2026-12-02",
            at: BASE_NOW - 5 * 60_000,
            lastSuccessMs: BASE_NOW - 5 * 60_000,
            today: { calls: 1, failures: 0, limited: 0, opens: null },
            month: { calls: 1, failures: 0, limited: 0, opens: null },
          },
          {
            id: "local:publicnode:bsc",
            name: "PublicNode · BSC",
            source: "PublicNode · 站点公共节点",
            provider: "public",
            origin: "local",
            chain: "bsc",
            host: null,
            unit: "次",
            state: "已采集",
            periodState: { today: "已采集", month: "已采集" },
            scanCalls: null,
            localCalls: { today: 7, month: 7 },
            scanFresh: false,
            quotaKind: "unbounded",
            accountingNote: null,
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 3 * 60_000,
            lastSuccessMs: null,
            today: { calls: 7, failures: 0, limited: 0, opens: null },
            month: { calls: 7, failures: 0, limited: 0, opens: null },
          },
          // P2 #3 Direction A: ETH merged with yesterday fresh scan + today expired local (today=已过期, month=已采集)
          {
            id: "chain:ethereum",
            name: "ETH",
            source: "PublicNode · 公共节点（全站合并）",
            provider: "public",
            origin: "merged",
            chain: "ethereum",
            host: "ethereum-rpc.publicnode.com",
            unit: "次",
            state: "已过期",
            periodState: { today: "已过期", month: "已采集" },
            periodNote: {
              today: "站点本地计量快照已过期；多链扫描尚无今日数据",
              month: "站点本地计量快照已过期，本月已合并但本地计量未更新",
            },
            scanCalls: { today: null, month: 20 },
            localCalls: { today: 3, month: 3 },
            scanFresh: false,
            quotaKind: "unbounded",
            accountingNote: "站点本地计量快照已过期；多链扫描尚无今日数据",
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 25 * 60_000,
            lastSuccessMs: null,
            today: { calls: 3, failures: 0, limited: 0, opens: null },
            month: { calls: 23, failures: 0, limited: 0, opens: null },
          },
          ...extraRows,
          // P3 #6: site-side Alchemy without cap -> "未接入上限"
          {
            id: "local:alchemy",
            name: "Alchemy (站点)",
            source: "BSC · 站点本地估算 (CU)",
            provider: "alchemy",
            origin: "local",
            chain: "multi",
            host: null,
            unit: "次",
            state: "已采集",
            quotaKind: "local_other",
            accountingNote: "站点本地按方法 CU 估算，未接入上限，独立于三链自设 CU 预算",
            since: "2026-12-01",
            detailSince: null,
            at: BASE_NOW - 3 * 60_000,
            lastSuccessMs: null,
            today: { calls: 4, failures: 0, limited: 0, opens: null, estUnits: 104, estUnit: "CU" },
            month: { calls: 4, failures: 0, limited: 0, opens: null, estUnits: 104, estUnit: "CU" },
          },
        ],
      },
    });
  });

  await loginToRpc(page);

  // P2 #1: Verify all 4 places agree on 1,200 Credits / 120% used & 0 / 0% remaining
  const ankrCard = page.getByTestId("rpc-quota-card-ankr");
  await expect(ankrCard).toContainText("估算已耗尽");
  await expect(ankrCard).toContainText("0%");
  await expect(ankrCard).toContainText("120%");
  await expect(ankrCard).toContainText("1,200");
  await expect(ankrCard.locator('dd[title="1,200 Credits"]')).toBeVisible();
  await expect(ankrCard.locator('[role="img"]')).toHaveAttribute("aria-label", /已用 120%/);

  const ankrRow = page.getByTestId("rpc-row-ankr");
  await expect(ankrRow).toContainText("月余估算 0%");
  await expect(ankrRow).toContainText("月用估算 120%");
  await expect(ankrRow).toContainText("估算 1,200 Credits · 占上限 120%");
  await expect(ankrRow).toContainText("200 Credits/项");

  // P2 #2: Verify KPI card shows pure scan 1 次 / 1 条链 + separate site PublicNode 10 次, and BSC share is 100% (not 12.5%)
  const overview = page.locator('section[aria-label="RPC 节点运行概览"]');
  await expect(overview).toContainText(/多链扫描调用 \(今日\)\s*1\s*次/);
  await expect(overview).toContainText("1 条链正常采集 · 另含站点公共节点 10 次");
  // P3 #5: no row has opens telemetry -> 熔断 未统计 (not 0)
  await expect(overview).toContainText("熔断 未统计");

  const bscRow = page.getByTestId("rpc-row-chain:bsc");
  await expect(bscRow).toContainText("占多链调用 100%");
  await expect(bscRow).not.toContainText("12.5%");

  // P2 #3 Direction A: ETH cross-day expired on today -> switches to 已采集 on month
  const ethRow = page.getByTestId("rpc-row-chain:ethereum");
  await expect(ethRow).toContainText("已过期");
  await expect(ethRow).toContainText("站点本地计量快照已过期；多链扫描尚无今日数据");
  await expect(ethRow.locator('[role="progressbar"]')).toHaveAttribute("aria-label", /快照已过期/);

  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(ethRow).toContainText("已采集");
  await expect(ethRow).toContainText("本月已合并但本地计量未更新");

  // P2 #3 Direction B: Base cross-day expired scan sole today contributor -> 已过期 on today, 已采集 on month
  includeReverseCrossDay = true;
  await page.getByRole("button", { name: "刷新快照" }).click();
  const baseRow = page.getByTestId("rpc-row-chain:base");
  await expect(baseRow).toContainText("已采集");
  await expect(baseRow).toContainText("本月已合并但多链扫描未更新");

  await page.getByRole("button", { name: "今日", exact: true }).click();
  await expect(baseRow).toContainText("已过期");
  await expect(baseRow).toContainText("多链扫描快照已过期；站点本地计量尚无今日数据");
  await expect(baseRow.locator('[role="progressbar"]')).toHaveAttribute("aria-label", /快照已过期/);

  // P3 #6: site-side Alchemy shows 未接入上限
  const localAlchemyRow = page.getByTestId("rpc-row-local:alchemy");
  await expect(localAlchemyRow).toContainText("未接入上限");
  await expect(localAlchemyRow).not.toContainText("无配额上限");

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `P2 regressions no overflow at ${width}px`).toBe(true);
  }

  expect(errors).toEqual([]);
});

test("Step 2: /settings/rpc renders shared lease pool, btw-shadow 2x reserve, dRPC 100-block cap, active leases and zero overflow", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.route("**/api/rpc-usage", async (route) => {
    const base = buildMockUsage();
    await route.fulfill({
      json: {
        ...base,
        leasePool: {
          enabled: true,
          updatedAtMs: BASE_NOW - 20_000,
          day: "2026-12-16",
          month: "2026-12",
          activeLeaseCount: 2,
          activeLeases: [
            {
              leaseId: "ls_a1b2c3d4e5f601",
              clientId: "watch-coin",
              provider: "ankr",
              chain: "bsc",
              priority: "P0",
              unit: "Credits",
              grantedUnits: 500_000,
              usedUnits: 120_000,
              issuedAtMs: BASE_NOW - 45_000,
              expiresAtMs: BASE_NOW + 135_000,
              maxGetLogsRange: 5_000,
            },
            {
              leaseId: "ls_a1b2c3d4e5f602",
              clientId: "onchain-scan",
              provider: "drpc",
              chain: "base",
              priority: "P1",
              unit: "CU",
              grantedUnits: 150_000,
              usedUnits: 36_000,
              issuedAtMs: BASE_NOW - 30_000,
              expiresAtMs: BASE_NOW + 150_000,
              maxGetLogsRange: 100,
            },
          ],
          btwReserve: {
            dailyRu: 1_250_000,
            multiplier: 2,
            reserveRu: 2_500_000,
            source: "measured_2x",
            snapshotAtMs: BASE_NOW - 120_000,
            snapshotStale: false,
            sampleExpired: false,
            planExpired: false,
            planShrunk: true,
            effectiveCap: 25_000_000,
            configuredCap: 50_000_000,
          },
          providers: {
            blockpi: {
              provider: "blockpi",
              label: "BlockPI",
              unit: "RU",
              configured: true,
              monthlyCap: 25_000_000,
              configuredCap: 50_000_000,
              planShrunk: true,
              usedToday: 240_000,
              usedMonth: 4_800_000,
              callsToday: 2_800,
              callsMonth: 56_000,
              failuresToday: 0,
              failuresMonth: 0,
              limitedToday: 0,
              limitedMonth: 0,
              activeLeasedUnits: 0,
              activeLeaseCount: 0,
              reservedUnits: 2_500_000,
              availableUnits: 7_875_000,
              remainingPct: 35,
              status: "degraded_p2",
              allowedPriorities: ["P0", "P1"],
              breakerUntilMs: null,
              breakerReason: null,
              maxGetLogsRange: 5_000,
              maxRps: 20,
              planNote: null,
            },
            ankr: {
              provider: "ankr",
              label: "Ankr",
              unit: "Credits",
              configured: true,
              monthlyCap: 200_000_000,
              configuredCap: 200_000_000,
              planShrunk: false,
              usedToday: 320_000,
              usedMonth: 18_000_000,
              callsToday: 1_600,
              callsMonth: 90_000,
              failuresToday: 1,
              failuresMonth: 6,
              limitedToday: 0,
              limitedMonth: 1,
              activeLeasedUnits: 380_000,
              activeLeaseCount: 1,
              reservedUnits: 0,
              availableUnits: 181_620_000,
              remainingPct: 90.8,
              status: "healthy",
              allowedPriorities: ["P0", "P1", "P2"],
              breakerUntilMs: null,
              breakerReason: null,
              maxGetLogsRange: 5_000,
              maxRps: 30,
              planNote: null,
            },
            drpc: {
              provider: "drpc",
              label: "dRPC",
              unit: "CU",
              configured: true,
              monthlyCap: 50_000_000,
              configuredCap: 50_000_000,
              planShrunk: false,
              usedToday: 480_000,
              usedMonth: 6_200_000,
              callsToday: 8_000,
              callsMonth: 103_000,
              failuresToday: 80,
              failuresMonth: 412,
              limitedToday: 2,
              limitedMonth: 19,
              activeLeasedUnits: 114_000,
              activeLeaseCount: 1,
              reservedUnits: 0,
              availableUnits: 43_686_000,
              remainingPct: 87.4,
              status: "healthy",
              allowedPriorities: ["P0", "P1", "P2"],
              breakerUntilMs: null,
              breakerReason: null,
              maxGetLogsRange: 100,
              maxRps: 25,
              planNote: null,
            },
            publicnode: {
              provider: "publicnode",
              label: "PublicNode",
              unit: "calls",
              configured: true,
              monthlyCap: null,
              configuredCap: null,
              planShrunk: false,
              usedToday: 690,
              usedMonth: 20_400,
              callsToday: 690,
              callsMonth: 20_400,
              failuresToday: 3,
              failuresMonth: 25,
              limitedToday: 1,
              limitedMonth: 10,
              activeLeasedUnits: 0,
              activeLeaseCount: 0,
              reservedUnits: 0,
              availableUnits: null,
              remainingPct: null,
              status: "healthy",
              allowedPriorities: ["P0", "P1", "P2"],
              breakerUntilMs: null,
              breakerReason: null,
              maxGetLogsRange: 5_000,
              maxRps: null,
              planNote: null,
            },
          },
        },
        rows: [
          ...base.rows.slice(0, 5),
          {
            id: "drpc",
            name: "dRPC",
            source: "多链共享池 · CU 配额（eth_getLogs 限 100 块/次）",
            provider: "drpc",
            origin: "shared_budget",
            chain: "multi",
            host: null,
            unit: "次",
            state: "已采集",
            periodState: { today: "已采集", month: "已采集" },
            quotaKind: "drpc_pool",
            accountingNote: "单次 eth_getLogs 严格分段 ≤ 100 区块；Key 仅本机读取，永不入库或回传",
            since: "2026-12-16",
            detailSince: null,
            at: BASE_NOW - 20_000,
            lastSuccessMs: null,
            today: { calls: 8_000, failures: 80, limited: 2, opens: 0, estUnits: 480_000, estUnit: "CU" },
            month: { calls: 103_000, failures: 412, limited: 19, opens: 0, estUnits: 6_200_000, estUnit: "CU" },
          },
        ],
      },
    });
  });

  await loginToRpc(page);

  // Unified view must never reintroduce HK / Orca regional labels
  const mainText = await page.locator("main").innerText();
  expect(mainText).not.toMatch(/香港|Orca/i);

  const leaseSection = page.getByTestId("rpc-lease-pool-section");
  await expect(leaseSection).toBeVisible();
  await expect(leaseSection).toContainText("共享池与预算租约中心");
  await expect(leaseSection).toContainText("租约中心在线");
  await expect(leaseSection).toContainText("活跃租约 2");

  const btwBanner = page.getByTestId("rpc-btw-reserve-banner");
  await expect(btwBanner).toContainText("btw-shadow 独立预留水位：2.5M RU");
  await expect(btwBanner).toContainText("BlockPI 套餐缩容已收紧");

  const blockpiPoolCard = page.getByTestId("rpc-pool-card-blockpi");
  await expect(blockpiPoolCard).toContainText("RU");
  await expect(blockpiPoolCard).toContainText("P2 降级");
  await expect(blockpiPoolCard).toContainText("2.5M RU");

  const ankrPoolCard = page.getByTestId("rpc-pool-card-ankr");
  await expect(ankrPoolCard).toContainText("Credits");
  await expect(ankrPoolCard).toContainText("90.8%");

  const drpcPoolCard = page.getByTestId("rpc-pool-card-drpc");
  await expect(drpcPoolCard).toContainText("CU");
  await expect(drpcPoolCard).toContainText("getLogs ≤ 100 块");
  await expect(drpcPoolCard).toContainText("87.4%");

  const pubPoolCard = page.getByTestId("rpc-pool-card-publicnode");
  await expect(pubPoolCard).toContainText("无上限");

  const activeLeases = page.getByTestId("rpc-active-leases");
  await expect(activeLeases).toBeVisible();
  await expect(activeLeases).toContainText("watch-coin");
  await expect(activeLeases).toContainText("onchain-scan");

  const drpcRow = page.getByTestId("rpc-row-drpc");
  await expect(drpcRow).toContainText("池余 87.4%");
  await expect(drpcRow).toContainText("getLogs ≤ 100 块");
  await expect(drpcRow).toContainText("8,000 次");
  await expect(drpcRow).toContainText("480K CU · 占月上限 1%");
  await expect(drpcRow).toContainText("报错 1%");

  // P1-2: Global error rate must NOT be diluted by dRPC CU (83 / 8,690 = 1%, NOT <0.1%!)
  const overview = page.locator('section[aria-label="RPC 节点运行概览"]');
  await expect(overview).toContainText("83");
  await expect(overview).toContainText("报错 1%");
  await expect(overview).not.toContainText("报错 <0.1%");

  // Switching to "本月" displays distinct monthly failures (25 + 412 = 437)
  await page.getByRole("button", { name: "本月", exact: true }).click();
  await expect(drpcRow).toContainText("412");
  await expect(overview).toContainText("437");
  await page.getByRole("button", { name: "今日", exact: true }).click();

  const screenshotDir = process.env.RPC_STEP2_SCREENSHOT_DIR?.trim();

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => window.scrollTo(0, 0));
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/rpc-step2-desktop-1440.png`, fullPage: true });
  }
  const desktopOk = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(desktopOk, "desktop 1440px zero horizontal overflow").toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/rpc-step2-mobile-390.png`, fullPage: true });
  }
  const mobileOk = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(mobileOk, "mobile 390px zero horizontal overflow").toBe(true);

  for (const width of [768, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    expect(noOverflow, `Step 2 lease pool no overflow at ${width}px`).toBe(true);
  }

  expect(errors).toEqual([]);
});
