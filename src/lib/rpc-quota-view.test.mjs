import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnkrEstimateModel,
  buildLeasePoolView,
  buildQuotaCardModel,
  buildRowVisuals,
  buildSharedBudgetModel,
  formatCompactNumber,
  formatCountdown,
  formatErrorRate,
  formatQuotaPercentages,
  formatRatioPercentage,
  formatRelativeAge,
  summarizeRpcNodes,
} from "./rpc-quota-view.ts";

test("formatQuotaPercentages keeps exact boundaries and complementary remaining/used sums", () => {
  assert.deepEqual(formatQuotaPercentages(50_000_000, 50_000_000), {
    remainingPct: 100,
    usedPct: 0,
    remainingPctText: "100%",
    usedPctText: "0%",
  });
  assert.deepEqual(formatQuotaPercentages(0, 50_000_000), {
    remainingPct: 0,
    usedPct: 100,
    remainingPctText: "0%",
    usedPctText: "100%",
  });
  const normal = formatQuotaPercentages(36_420_000, 50_000_000);
  assert.equal(normal.remainingPctText, "72.8%");
  assert.equal(normal.usedPctText, "27.2%");
  assert.equal(Number((normal.remainingPct + normal.usedPct).toFixed(1)), 100);

  const tiny = formatQuotaPercentages(100, 50_000_000);
  assert.equal(tiny.remainingPctText, "<0.1%");
  assert.equal(tiny.usedPctText, ">99.9%");

  const nearFull = formatQuotaPercentages(49_999_000, 50_000_000);
  assert.equal(nearFull.remainingPctText, ">99.9%");
  assert.equal(nearFull.usedPctText, "<0.1%");

  const exactHalf = formatQuotaPercentages(25_000_000, 50_000_000);
  assert.equal(exactHalf.remainingPctText, "50%");
  assert.equal(exactHalf.usedPctText, "50%");
});

test("formatRatioPercentage and formatErrorRate handle edge cases without NaN", () => {
  assert.equal(formatRatioPercentage(null, 100), null);
  assert.equal(formatRatioPercentage(10, 0), null);
  assert.deepEqual(formatRatioPercentage(0, 100), { pct: 0, fillPct: 0, text: "0%" });
  assert.deepEqual(formatRatioPercentage(1, 50_000), { pct: 0.002, fillPct: 1, text: "<0.1%" });
  assert.deepEqual(formatRatioPercentage(420, 690), { pct: 60.9, fillPct: 60.9, text: "60.9%" });
  assert.deepEqual(formatRatioPercentage(125_000, 50_000_000), { pct: 0.3, fillPct: 0.3, text: "0.3%" });
  assert.deepEqual(formatRatioPercentage(100, 100), { pct: 100, fillPct: 100, text: "100%" });
  assert.deepEqual(formatRatioPercentage(120, 100), { pct: 120, fillPct: 100, text: "120%" });

  assert.equal(formatErrorRate(null, 100), null);
  assert.deepEqual(formatErrorRate(0, 0), { label: "无调用", tone: "neutral" });
  assert.deepEqual(formatErrorRate(2, 0), { label: "跨日失败", tone: "warning" });
  assert.deepEqual(formatErrorRate(0, 180), { label: "正常 100%", tone: "healthy" });
  assert.deepEqual(formatErrorRate(2, 420), { label: "报错 0.5%", tone: "warning" });
  assert.deepEqual(formatErrorRate(15, 100), { label: "报错 15%", tone: "critical" });
});

test("buildQuotaCardModel classifies healthy, warning, critical, depleted and expired states", () => {
  const healthy = buildQuotaCardModel({ remaining: 35_000_000, total: 50_000_000, expired: false });
  assert.equal(healthy.kind, "metered");
  assert.equal(healthy.tone, "healthy");
  assert.equal(healthy.statusLabel, "余量充足");
  assert.equal(healthy.used, 15_000_000);
  assert.equal(healthy.remainingPctText, "70%");
  assert.equal(healthy.usedPctText, "30%");

  const warning = buildQuotaCardModel({ remaining: 12_000_000, total: 50_000_000, expired: false });
  assert.equal(warning.tone, "warning");
  assert.equal(warning.statusLabel, "余量偏低");
  assert.equal(warning.remainingPctText, "24%");

  const critical = buildQuotaCardModel({ remaining: 3_500_000, total: 50_000_000, expired: false });
  assert.equal(critical.tone, "critical");
  assert.equal(critical.statusLabel, "余量告急");
  assert.equal(critical.remainingPctText, "7%");

  const depleted = buildQuotaCardModel({ remaining: 0, total: 50_000_000, expired: false });
  assert.equal(depleted.kind, "depleted");
  assert.equal(depleted.tone, "critical");
  assert.equal(depleted.statusLabel, "已耗尽");
  assert.equal(depleted.remainingPctText, "0%");
  assert.equal(depleted.usedPctText, "100%");
  assert.equal(depleted.fillPct, 0);

  const expired = buildQuotaCardModel({
    remaining: 4_000_000,
    total: 50_000_000,
    expired: true,
    expiredLabel: "样本已过期",
  });
  assert.equal(expired.tone, "expired");
  assert.equal(expired.capacityTone, "critical");
  assert.equal(expired.statusLabel, "样本已过期");
  assert.equal(expired.remainingPctText, "8%");
});

test("buildQuotaCardModel handles missing, unbounded and zero-cap edge cases without NaN", () => {
  const missing = buildQuotaCardModel({ remaining: null, total: null, expired: false });
  assert.equal(missing.kind, "missing");
  assert.equal(missing.tone, "neutral");
  assert.equal(missing.remainingPctText, "—");
  assert.equal(missing.fillPct, 0);

  const unbounded = buildQuotaCardModel({
    remaining: 18_500_000,
    total: null,
    expired: false,
    unboundedLabel: "未配置套餐总额",
  });
  assert.equal(unbounded.kind, "unbounded");
  assert.equal(unbounded.tone, "neutral");
  assert.equal(unbounded.statusLabel, "未配置套餐总额");
  assert.equal(unbounded.remaining, 18_500_000);
  assert.equal(unbounded.remainingPct, null);

  const unboundedZero = buildQuotaCardModel({ remaining: 0, total: null, expired: false });
  assert.equal(unboundedZero.kind, "unbounded");
  assert.equal(unboundedZero.tone, "critical");
  assert.equal(unboundedZero.statusLabel, "余量为 0");

  const zeroCap = buildQuotaCardModel({ remaining: 0, total: 0, expired: false });
  assert.equal(zeroCap.kind, "zero-cap");
  assert.equal(zeroCap.tone, "neutral");
  assert.equal(zeroCap.remainingPctText, "0%");
  assert.equal(Number.isNaN(zeroCap.fillPct), false);
});

test("formatCompactNumber, formatRelativeAge and formatCountdown format human-readable cues", () => {
  assert.equal(formatCompactNumber(9_999), null);
  assert.equal(formatCompactNumber(12_500), "12.5K");
  assert.equal(formatCompactNumber(36_420_000), "36.42M");
  assert.equal(formatCompactNumber(50_000_000), "50M");

  const now = Date.parse("2026-12-16T08:00:00Z");
  assert.equal(formatRelativeAge(now - 20_000, now), "刚刚");
  assert.equal(formatRelativeAge(now - 12 * 60_000, now), "12 分钟前");
  assert.equal(formatRelativeAge(now - 3 * 3_600_000, now), "3 小时前");

  assert.deepEqual(formatCountdown(now - 1000, now), { label: "已到期", tone: "critical" });
  assert.deepEqual(formatCountdown(now + 25 * 60_000, now), { label: "剩 25 分钟", tone: "critical" });
  assert.deepEqual(formatCountdown(now + 5 * 3_600_000, now), { label: "剩 5 小时", tone: "warning" });
  assert.deepEqual(formatCountdown(now + 2 * 86_400_000, now), { label: "剩 2 天", tone: "warning" });
  assert.deepEqual(formatCountdown(now + 14 * 86_400_000, now), { label: "剩 14 天", tone: "neutral" });
});

test("summarizeRpcNodes and buildRowVisuals compute unified metrics, quota bars, share bars and error rates", () => {
  const now = Date.parse("2026-12-16T08:00:00Z");
  const mock = {
    day: "2026-12-16",
    month: "2026-12",
    now,
    sample: { checked: now - 15 * 60_000, remaining: 36_420_000 },
    plan: { total: 50_000_000, expires: Date.parse("2027-01-15T00:00:00Z") },
    grant: { ceiling: 10_000_000, until: Date.parse("2026-12-20T00:00:00Z"), left: 6_450_000 },
    scanBudget: {
      at: now - 10 * 60_000,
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
        at: now - 5 * 60_000,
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
        at: now - 10 * 60_000,
        lastSuccessMs: now - 11 * 60_000,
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
        at: now - 10 * 60_000,
        lastSuccessMs: now - 11 * 60_000,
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
        at: now - 4 * 3_600_000,
        lastSuccessMs: now - 4 * 3_600_000,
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
  };

  const today = summarizeRpcNodes(mock, "today");
  assert.equal(today.activeCount, 3);
  assert.equal(today.staleCount, 1);
  assert.equal(today.inactiveCount, 2);
  assert.equal(today.blockpiToday, 125_000);
  assert.equal(today.blockpiTodayPct?.text, "0.3%");
  assert.equal(today.blockpiMonthPct?.text, "5.7%");
  assert.equal(today.publicCalls, 690);
  assert.equal(today.publicActiveChains, 2);
  assert.equal(today.failures, 3);
  assert.equal(today.limited, 1);
  assert.equal(today.opens, 0);
  assert.equal(today.errorRate?.label, "报错 0.4%");

  const month = summarizeRpcNodes(mock, "month");
  assert.equal(month.publicCalls, 20_400);
  assert.equal(month.failures, 25);
  assert.equal(month.limited, 10);
  assert.equal(month.opens, 1);

  const planModel = buildQuotaCardModel({
    remaining: mock.sample.remaining,
    total: mock.plan.total,
    expired: false,
  });
  const visualsToday = buildRowVisuals(mock, "today", planModel, buildSharedBudgetModel(mock.scanBudget, "today"));
  assert.equal(visualsToday.get("blockpi")?.quotaCell.primaryLabel, "余 72.8%");
  assert.equal(visualsToday.get("blockpi")?.todaySubLabel, "占套餐 0.3%");
  assert.equal(visualsToday.get("blockpi")?.monthSubLabel, "占套餐 5.7%");
  assert.equal(visualsToday.get("chain:bsc")?.quotaCell.primaryLabel, "占公共调用 60.9%");
  assert.equal(visualsToday.get("chain:bsc")?.quotaCell.secondaryLabel, "无配额上限");
  assert.equal(visualsToday.get("chain:bsc")?.errorRate?.label, "报错 0.5%");
  assert.equal(visualsToday.get("chain:ethereum")?.errorRate?.label, "正常 100%");
  assert.equal(visualsToday.get("ankr")?.quotaCell.secondaryLabel, "未接入统计");
  assert.equal(visualsToday.get("drpc")?.quotaCell.secondaryLabel, "暂未启用");

  const visualsMonth = buildRowVisuals(mock, "month", planModel, buildSharedBudgetModel(mock.scanBudget, "month"));
  assert.equal(visualsMonth.get("chain:bsc")?.quotaCell.primaryLabel, "占公共调用 60.3%");
});

test("buildRowVisuals renders shared 3-chain CU self-cap with distinct daily/monthly percentages and period toggle", () => {
  const now = Date.parse("2026-12-16T08:00:00Z");
  const mock = {
    day: "2026-12-16",
    month: "2026-12",
    now,
    sample: null,
    plan: null,
    grant: null,
    scanBudget: {
      at: now - 5 * 60_000,
      expired: false,
      hasNonPublic: true,
      chains: ["BSC", "ETH", "Base"],
      modes: ["alchemy"],
      hosts: ["bnb-mainnet.g.alchemy.com"],
      today: { used: 30_000, cap: 300_000, remaining: 270_000 },
      month: { used: 7_200_000, cap: 9_000_000, remaining: 1_800_000 },
    },
    sampleExpired: false,
    grantExpired: false,
    rows: [
      {
        id: "shared-cu-budget",
        name: "三链自设预算",
        source: "Alchemy · 三链共用 CU 上限",
        provider: "shared_budget",
        chain: "multi",
        host: null,
        unit: "CU",
        state: "已采集",
        quotaKind: "shared_budget",
        accountingNote: "BSC / ETH / Base 三链共用此自设 CU 上限，非第三方账号套餐总额",
        since: "2026-12-01",
        detailSince: null,
        at: now - 5 * 60_000,
        lastSuccessMs: null,
        today: { calls: 30_000, failures: null, limited: null, opens: null },
        month: { calls: 7_200_000, failures: null, limited: null, opens: null },
      },
      {
        id: "chain:bsc",
        name: "BSC",
        source: "Alchemy · 共用三链自设预算",
        provider: "alchemy",
        chain: "bsc",
        host: "bnb-mainnet.g.alchemy.com",
        unit: "次",
        state: "已采集",
        quotaKind: "shared_chain",
        accountingNote: "按链汇总，可能含切换前公共节点调用",
        since: "2026-12-01",
        detailSince: "2026-12-02",
        at: now - 5 * 60_000,
        lastSuccessMs: now - 6 * 60_000,
        today: { calls: 600, failures: 0, limited: 0, opens: 0 },
        month: { calls: 8_000, failures: 2, limited: 1, opens: 0 },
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
        at: now - 5 * 60_000,
        lastSuccessMs: now - 6 * 60_000,
        today: { calls: 400, failures: 1, limited: 0, opens: 0 },
        month: { calls: 2_000, failures: 1, limited: 0, opens: 0 },
      },
    ],
  };

  const planModel = buildQuotaCardModel({ remaining: null, total: null, expired: false });
  const todayBudget = buildSharedBudgetModel(mock.scanBudget, "today");
  assert.equal(todayBudget.slicePeriod, "today");
  assert.equal(todayBudget.model.remainingPctText, "90%");
  assert.equal(todayBudget.model.tone, "healthy");

  const monthBudget = buildSharedBudgetModel(mock.scanBudget, "month");
  assert.equal(monthBudget.slicePeriod, "month");
  assert.equal(monthBudget.model.remainingPctText, "20%");
  assert.equal(monthBudget.model.tone, "warning");

  const visualsToday = buildRowVisuals(mock, "today", planModel, todayBudget);
  assert.equal(visualsToday.get("shared-cu-budget")?.quotaCell.primaryLabel, "自设预算余 90%");
  assert.equal(visualsToday.get("shared-cu-budget")?.todaySubLabel, "占日上限 10%");
  assert.equal(visualsToday.get("shared-cu-budget")?.monthSubLabel, "占月上限 80%");
  assert.equal(visualsToday.get("chain:bsc")?.quotaCell.kind, "share");
  assert.equal(visualsToday.get("chain:bsc")?.quotaCell.primaryLabel, "占多链调用 60%");
  assert.equal(visualsToday.get("chain:bsc")?.quotaCell.secondaryLabel, "共用三链自设预算");
  assert.equal(visualsToday.get("chain:ethereum")?.quotaCell.primaryLabel, "占多链调用 40%");

  const visualsMonth = buildRowVisuals(mock, "month", planModel, monthBudget);
  assert.equal(visualsMonth.get("shared-cu-budget")?.quotaCell.primaryLabel, "自设预算余 20%");
  assert.equal(visualsMonth.get("shared-cu-budget")?.quotaCell.tone, "warning");
  assert.equal(visualsMonth.get("chain:bsc")?.quotaCell.primaryLabel, "占多链调用 80%");
  assert.equal(visualsMonth.get("chain:ethereum")?.quotaCell.primaryLabel, "占多链调用 20%");

  // Fallback to month slice (20%) when today rolled over
  const rolled = buildSharedBudgetModel({ ...mock.scanBudget, today: null }, "today");
  assert.equal(rolled.slicePeriod, "month");
  assert.equal(rolled.model.remainingPctText, "20%");
});

test("buildRowVisuals distinguishes missing periods (day/month rollover, legacy) from real zero calls on unbounded and shared_chain rows", () => {
  const now = Date.parse("2026-12-16T08:00:00Z");
  const planModel = buildQuotaCardModel({ remaining: null, total: null, expired: false });
  const emptyBudget = buildSharedBudgetModel(null, "today");

  const makeChainRow = (id, quotaKind, overrides) => ({
    id,
    name: id.toUpperCase(),
    source: quotaKind === "unbounded" ? "PublicNode · 公共节点" : "Alchemy · 共用三链自设预算",
    provider: quotaKind === "unbounded" ? "public" : "alchemy",
    chain: "bsc",
    host: null,
    unit: "次",
    state: "已采集",
    quotaKind,
    accountingNote: null,
    since: "2026-12-01",
    detailSince: "2026-12-02",
    at: now - 5 * 60_000,
    lastSuccessMs: now - 6 * 60_000,
    today: null,
    month: null,
    ...overrides,
  });

  for (const quotaKind of ["unbounded", "shared_chain"]) {
    const scopeText = quotaKind === "unbounded" ? "无配额上限" : "共用三链自设预算";

    // 1. Cross-day (same month): today=null, month.calls=10, state="已过期"
    const crossDayData = {
      day: "2026-12-16",
      month: "2026-12",
      now,
      sample: null,
      plan: null,
      grant: null,
      scanBudget: null,
      sampleExpired: false,
      grantExpired: false,
      rows: [
        makeChainRow("chain:cross-day", quotaKind, {
          state: "已过期",
          today: null,
          month: { calls: 10, failures: 0, limited: 0, opens: 0 },
        }),
      ],
    };
    const crossDayToday = buildRowVisuals(crossDayData, "today", planModel, emptyBudget).get("chain:cross-day");
    assert.equal(crossDayToday?.quotaCell.kind, "missing");
    assert.equal(crossDayToday?.quotaCell.tone, "expired");
    assert.equal(crossDayToday?.quotaCell.primaryLabel, "该周期未统计");
    assert.equal(crossDayToday?.quotaCell.secondaryLabel, `${scopeText} · 快照已过期`);
    assert.equal(crossDayToday?.todaySubLabel, null);

    const crossDayMonth = buildRowVisuals(crossDayData, "month", planModel, emptyBudget).get("chain:cross-day");
    assert.equal(crossDayMonth?.quotaCell.kind, "share");
    assert.equal(crossDayMonth?.quotaCell.tone, "expired");
    assert.match(crossDayMonth?.quotaCell.secondaryLabel ?? "", /快照已过期/);

    // 2. Cross-month: today=null, month=null, state="已过期"
    const crossMonthData = {
      ...crossDayData,
      rows: [makeChainRow("chain:cross-month", quotaKind, { state: "已过期", today: null, month: null })],
    };
    for (const p of ["today", "month"]) {
      const cell = buildRowVisuals(crossMonthData, p, planModel, emptyBudget).get("chain:cross-month")?.quotaCell;
      assert.equal(cell?.kind, "missing");
      assert.equal(cell?.tone, "expired");
      assert.equal(cell?.primaryLabel, "该周期未统计");
      assert.equal(cell?.secondaryLabel, `${scopeText} · 快照已过期`);
    }

    // 3. Legacy payload lacking month: today.calls=12, month=null, state="已采集"
    const legacyData = {
      ...crossDayData,
      rows: [
        makeChainRow("chain:legacy", quotaKind, {
          state: "已采集",
          today: { calls: 12, failures: 0, limited: null, opens: null },
          month: null,
        }),
      ],
    };
    const legacyMonth = buildRowVisuals(legacyData, "month", planModel, emptyBudget).get("chain:legacy")?.quotaCell;
    assert.equal(legacyMonth?.kind, "missing");
    assert.equal(legacyMonth?.tone, "neutral");
    assert.equal(legacyMonth?.primaryLabel, "该周期未统计");
    assert.equal(legacyMonth?.secondaryLabel, scopeText);

    // 4. Real calls === 0 (period object present): shows 0 次 instead of 该周期未统计
    const zeroData = {
      ...crossDayData,
      rows: [
        makeChainRow("chain:zero", quotaKind, {
          state: "已采集",
          today: { calls: 0, failures: 0, limited: 0, opens: 0 },
          month: { calls: 0, failures: 0, limited: 0, opens: 0 },
        }),
      ],
    };
    const zeroToday = buildRowVisuals(zeroData, "today", planModel, emptyBudget).get("chain:zero")?.quotaCell;
    assert.equal(zeroToday?.kind, "unbounded_empty");
    assert.equal(zeroToday?.primaryLabel, "今日 0 次");
    assert.equal(zeroToday?.secondaryLabel, scopeText);

    const zeroMonth = buildRowVisuals(zeroData, "month", planModel, emptyBudget).get("chain:zero")?.quotaCell;
    assert.equal(zeroMonth?.kind, "unbounded_empty");
    assert.equal(zeroMonth?.primaryLabel, "本月 0 次");
    assert.equal(zeroMonth?.secondaryLabel, scopeText);
  }
});

test("buildAnkrEstimateModel and buildRowVisuals handle Ankr with 200M cap (estimated), without cap, depleted and missing period", () => {
  const now = Date.parse("2026-12-16T08:00:00Z");
  const planModel = buildQuotaCardModel({ remaining: null, total: null, expired: false });
  const emptyBudget = buildSharedBudgetModel(null, "today");

  const makeAnkrMock = (cap, overrides = {}) => ({
    day: "2026-12-16",
    month: "2026-12",
    now,
    sample: null,
    plan: null,
    grant: null,
    scanBudget: null,
    sampleExpired: false,
    grantExpired: false,
    ankrEstimate: {
      at: now - 3 * 60_000,
      since: "2026-12-01",
      expired: false,
      chains: ["BSC"],
      cap,
      today: { calls: 1_500, estUnits: 300_000, failures: 2, limited: 1 },
      month: {
        calls: 45_000,
        estUnits: 9_000_000,
        failures: 12,
        limited: 3,
        remaining: cap != null ? Math.max(0, cap - 9_000_000) : null,
      },
      ...overrides.ankrEstimate,
    },
    rows: [
      {
        id: "ankr",
        name: "Ankr",
        source: "BSC 归档节点 · 本地估算 (200 Credits/次)",
        provider: "ankr",
        chain: "bsc",
        host: null,
        unit: "次",
        state: "已采集",
        quotaKind: "ankr_estimate",
        accountingNote: "Credits 按每次调用估算，非 Ankr 官方账单余额",
        since: "2026-12-01",
        detailSince: null,
        at: now - 3 * 60_000,
        lastSuccessMs: null,
        today: {
          calls: 1_500,
          failures: 2,
          limited: 1,
          opens: null,
          estUnits: 300_000,
          estUnit: "Credits",
        },
        month: {
          calls: 45_000,
          failures: 12,
          limited: 3,
          opens: null,
          estUnits: 9_000_000,
          estUnit: "Credits",
        },
        ...overrides.row,
      },
    ],
  });

  // 1. With 200M cap: shows estimated remaining % and cap ratio
  const withCap = makeAnkrMock(200_000_000);
  const capModel = buildAnkrEstimateModel(withCap.ankrEstimate);
  assert.equal(capModel.remainingPctText, "95.5%");
  assert.equal(capModel.usedPctText, "4.5%");
  assert.equal(capModel.statusLabel, "估算充足");
  const capVisual = buildRowVisuals(withCap, "today", planModel, emptyBudget, capModel).get("ankr");
  assert.equal(capVisual?.quotaCell.kind, "quota");
  assert.equal(capVisual?.quotaCell.primaryLabel, "月余估算 95.5%");
  assert.match(capVisual?.quotaCell.secondaryLabel ?? "", /非官方余额/);
  assert.equal(capVisual?.todaySubLabel, "估算 300K Credits · 占上限 0.2%");
  assert.equal(capVisual?.monthSubLabel, "估算 9M Credits · 占上限 4.5%");
  assert.equal(capVisual?.errorRate?.label, "报错 0.1%");

  // 2. Without cap (cap=null): NEVER invents a cap or remaining %
  const noCap = makeAnkrMock(null);
  const noCapModel = buildAnkrEstimateModel(noCap.ankrEstimate);
  assert.equal(noCapModel.kind, "missing");
  assert.equal(noCapModel.remainingPct, null);
  const noCapVisual = buildRowVisuals(noCap, "today", planModel, emptyBudget, noCapModel).get("ankr");
  assert.equal(noCapVisual?.quotaCell.kind, "unconfigured");
  assert.equal(noCapVisual?.quotaCell.primaryLabel, "未配置月上限");
  assert.equal(noCapVisual?.todaySubLabel, "估算 300K Credits");
  assert.equal(noCapVisual?.monthSubLabel, "估算 9M Credits");

  // 3. No cap + missing today (cross-day expired): shows 该周期未统计, never 今日 0 次
  const noCapRolled = makeAnkrMock(null, {
    ankrEstimate: { expired: true, today: null },
    row: { state: "已过期", today: null },
  });
  const rolledVisual = buildRowVisuals(
    noCapRolled,
    "today",
    planModel,
    emptyBudget,
    buildAnkrEstimateModel(noCapRolled.ankrEstimate),
  ).get("ankr");
  assert.equal(rolledVisual?.quotaCell.kind, "missing");
  assert.equal(rolledVisual?.quotaCell.tone, "expired");
  assert.equal(rolledVisual?.quotaCell.primaryLabel, "该周期未统计");
  assert.match(rolledVisual?.quotaCell.secondaryLabel ?? "", /快照已过期/);
});

test("P2 #1/#2/#3 and P3 #5/#6 regressions: over-cap Ankr, isolated scan stats, per-period expiry, null opens & site Alchemy label", () => {
  const now = Date.parse("2026-12-16T00:30:00Z");
  const planModel = buildQuotaCardModel({ remaining: 1_000, total: 10_000, expired: true });
  const emptyBudget = buildSharedBudgetModel(null, "today");

  // P2 #1: Ankr over-cap (cap=1000, used=1200) -> remaining 0 / 0%, used 1200 / 120% everywhere
  const overCapData = {
    day: "2026-12-16",
    month: "2026-12",
    now,
    sample: { checked: now - 7 * 3_600_000, remaining: 1_000 },
    plan: { total: 10_000, expires: now + 86_400_000 },
    grant: null,
    scanBudget: null,
    sampleExpired: true,
    grantExpired: false,
    ankrEstimate: {
      at: now - 3 * 60_000,
      since: "2026-12-01",
      expired: false,
      chains: ["BSC"],
      cap: 1_000,
      today: { calls: 6, estUnits: 1_200, failures: 1, limited: 0 },
      month: { calls: 6, estUnits: 1_200, failures: 1, limited: 0, remaining: 0 },
    },
    rows: [
      {
        id: "blockpi",
        name: "BlockPI",
        source: "BSC 归档节点",
        provider: "blockpi",
        origin: "collector",
        chain: "bsc",
        host: null,
        unit: "RU",
        state: "已过期",
        quotaKind: "plan",
        accountingNote: null,
        since: "2026-12-01",
        detailSince: null,
        at: now - 20 * 60_000,
        lastSuccessMs: null,
        today: { calls: 100, failures: null, limited: null, opens: null },
        month: { calls: 9_000, failures: null, limited: null, opens: null },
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
        accountingNote: "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），非 Ankr 官方账单余额",
        since: "2026-12-01",
        detailSince: null,
        at: now - 3 * 60_000,
        lastSuccessMs: null,
        today: { calls: 6, failures: 1, limited: 0, opens: null, estUnits: 1_200, estUnit: "Credits" },
        month: { calls: 6, failures: 1, limited: 0, opens: null, estUnits: 1_200, estUnit: "Credits" },
      },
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
        at: now - 3 * 60_000,
        lastSuccessMs: null,
        today: { calls: 4, failures: 0, limited: 0, opens: null, estUnits: 104, estUnit: "CU" },
        month: { calls: 4, failures: 0, limited: 0, opens: null, estUnits: 104, estUnit: "CU" },
      },
    ],
  };

  const overModel = buildAnkrEstimateModel(overCapData.ankrEstimate);
  assert.equal(overModel.remaining, 0);
  assert.equal(overModel.remainingPctText, "0%");
  assert.equal(overModel.fillPct, 0);
  assert.equal(overModel.used, 1_200);
  assert.equal(overModel.usedPct, 120);
  assert.equal(overModel.usedPctText, "120%");
  assert.equal(overModel.statusLabel, "估算已耗尽");

  const overVisuals = buildRowVisuals(overCapData, "today", planModel, emptyBudget, overModel);
  const ankrVis = overVisuals.get("ankr");
  assert.equal(ankrVis?.quotaCell.primaryLabel, "月余估算 0%");
  assert.match(ankrVis?.quotaCell.secondaryLabel ?? "", /月用估算 120%/);
  assert.match(ankrVis?.quotaCell.ariaLabel ?? "", /估算已用 120%/);
  assert.equal(ankrVis?.monthSubLabel, "估算 1,200 Credits · 占上限 120%");

  // P3 #5: ARIA includes expiry cue on expired BlockPI plan; opens is null (未统计) when no opens telemetry exists
  assert.match(overVisuals.get("blockpi")?.quotaCell.ariaLabel ?? "", /样本已过期/);
  const onlyLocalSummary = summarizeRpcNodes(overCapData, "today");
  assert.equal(onlyLocalSummary.failures, 1);
  assert.equal(onlyLocalSummary.limited, 0);
  assert.equal(onlyLocalSummary.opens, null);

  // P3 #6: site-side Alchemy without cap shows "未接入上限", never "无配额上限"
  const localAlchemyVis = overVisuals.get("local:alchemy");
  assert.equal(localAlchemyVis?.quotaCell.primaryLabel, "未接入上限");
  assert.equal(/无配额上限/.test(localAlchemyVis?.quotaCell.primaryLabel ?? ""), false);

  // P2 #2: BSC-only Alchemy scan (1 call) + site PublicNode BSC (7 calls) -> scanCalls=1, scanActiveChains=1, BSC scan share=100%
  const isolatedData = {
    day: "2026-12-16",
    month: "2026-12",
    now,
    sample: null,
    plan: null,
    grant: null,
    ankrEstimate: null,
    sampleExpired: false,
    grantExpired: false,
    scanBudget: {
      at: now - 60_000,
      expired: false,
      hasNonPublic: true,
      chains: ["BSC"],
      modes: ["alchemy"],
      hosts: ["bnb-mainnet.g.alchemy.com"],
      today: { used: 26, cap: 300_000, remaining: 299_974 },
      month: { used: 26, cap: 9_000_000, remaining: 8_999_974 },
    },
    rows: [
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
        at: now - 60_000,
        lastSuccessMs: now - 60_000,
        today: { calls: 1, failures: 0, limited: 0, opens: 0 },
        month: { calls: 1, failures: 0, limited: 0, opens: 0 },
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
        at: now - 60_000,
        lastSuccessMs: null,
        today: { calls: 7, failures: 0, limited: 0, opens: null },
        month: { calls: 7, failures: 0, limited: 0, opens: null },
      },
    ],
  };

  const isolatedSummary = summarizeRpcNodes(isolatedData, "today");
  assert.equal(isolatedSummary.scanCalls, 1);
  assert.equal(isolatedSummary.scanActiveChains, 1);
  assert.equal(isolatedSummary.sitePublicCalls, 7);
  assert.equal(isolatedSummary.opens, 0);

  const isolatedVisuals = buildRowVisuals(
    isolatedData,
    "today",
    buildQuotaCardModel({ remaining: null, total: null, expired: false }),
    buildSharedBudgetModel(isolatedData.scanBudget, "today"),
  );
  assert.equal(isolatedVisuals.get("chain:bsc")?.quotaCell.primaryLabel, "占多链调用 100%");
  assert.equal(isolatedVisuals.get("local:publicnode:bsc")?.quotaCell.primaryLabel, "占公共调用 100%");

  // P2 #3: per-period freshness in buildRowVisuals updates activeState, activeNote, tone and ARIA across today/month
  const perPeriodData = {
    ...isolatedData,
    scanBudget: null,
    rows: [
      {
        id: "chain:bsc",
        name: "BSC",
        source: "PublicNode · 公共节点（全站合并）",
        provider: "public",
        origin: "merged",
        chain: "bsc",
        host: "bsc-rpc.publicnode.com",
        unit: "次",
        state: "已过期",
        periodState: { today: "已过期", month: "已采集" },
        periodNote: {
          today: "站点本地计量快照已过期；多链扫描尚无今日数据",
          month: "站点本地计量快照已过期，本月已合并但本地计量未更新",
        },
        scanCalls: { today: null, month: 20 },
        localCalls: { today: 7, month: 7 },
        scanFresh: true,
        quotaKind: "unbounded",
        accountingNote: "站点本地计量快照已过期；多链扫描尚无今日数据",
        since: "2026-12-01",
        detailSince: null,
        at: now - 25 * 60_000,
        lastSuccessMs: null,
        today: { calls: 7, failures: 0, limited: 0, opens: null },
        month: { calls: 27, failures: 0, limited: 0, opens: 0 },
      },
    ],
  };

  const todayVis = buildRowVisuals(perPeriodData, "today", planModel, emptyBudget).get("chain:bsc");
  assert.equal(todayVis?.activeState, "已过期");
  assert.equal(todayVis?.quotaCell.tone, "expired");
  assert.match(todayVis?.quotaCell.ariaLabel ?? "", /快照已过期/);
  assert.match(todayVis?.activeNote ?? "", /站点本地计量快照已过期/);

  const monthVis = buildRowVisuals(perPeriodData, "month", planModel, emptyBudget).get("chain:bsc");
  assert.equal(monthVis?.activeState, "已采集");
  assert.equal(monthVis?.quotaCell.tone, "info");
  assert.match(monthVis?.activeNote ?? "", /本月已合并但本地计量未更新/);
});

test("Step 2: buildLeasePoolView keeps provider units isolated and formats btw-shadow reserve, shrink badge and dRPC cap", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  assert.equal(buildLeasePoolView(null, now), null);

  const leasePool = {
    enabled: true,
    updatedAtMs: now - 30_000,
    day: "2026-12-19",
    month: "2026-12",
    activeLeaseCount: 1,
    activeLeases: [
      {
        leaseId: "ls_1234567890abcd",
        clientId: "watch-coin",
        provider: "ankr",
        chain: "bsc",
        priority: "P0",
        unit: "Credits",
        grantedUnits: 200_000,
        usedUnits: 42_000,
        issuedAtMs: now - 20_000,
        expiresAtMs: now + 160_000,
        maxGetLogsRange: 5_000,
      },
    ],
    btwReserve: {
      dailyRu: 1_200_000,
      multiplier: 2,
      reserveRu: 2_400_000,
      source: "measured_2x",
      snapshotAtMs: now - 60_000,
      snapshotStale: false,
      sampleExpired: false,
      planExpired: false,
      planShrunk: true,
      effectiveCap: 20_000_000,
      configuredCap: 50_000_000,
    },
    providers: {
      blockpi: {
        provider: "blockpi",
        label: "BlockPI",
        unit: "RU",
        configured: true,
        monthlyCap: 20_000_000,
        configuredCap: 50_000_000,
        planShrunk: true,
        usedToday: 120_000,
        usedMonth: 2_100_000,
        callsToday: 1_200,
        callsMonth: 21_000,
        failuresToday: 0,
        failuresMonth: 0,
        limitedToday: 0,
        limitedMonth: 0,
        activeLeasedUnits: 0,
        activeLeaseCount: 0,
        reservedUnits: 2_400_000,
        availableUnits: 6_160_000,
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
        usedToday: 42_000,
        usedMonth: 12_000_000,
        callsToday: 210,
        callsMonth: 60_000,
        failuresToday: 0,
        failuresMonth: 0,
        limitedToday: 0,
        limitedMonth: 0,
        activeLeasedUnits: 158_000,
        activeLeaseCount: 1,
        reservedUnits: 0,
        availableUnits: 187_842_000,
        remainingPct: 93.9,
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
        usedToday: 500_000,
        usedMonth: 4_000_000,
        callsToday: 8_000,
        callsMonth: 65_000,
        failuresToday: 2,
        failuresMonth: 19,
        limitedToday: 1,
        limitedMonth: 5,
        activeLeasedUnits: 0,
        activeLeaseCount: 0,
        reservedUnits: 0,
        availableUnits: 46_000_000,
        remainingPct: 92,
        status: "breaker_open",
        allowedPriorities: [],
        breakerUntilMs: now + 600_000,
        breakerReason: "HTTP 429",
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
        usedToday: 300,
        usedMonth: 9_000,
        callsToday: 300,
        callsMonth: 9_000,
        failuresToday: 0,
        failuresMonth: 0,
        limitedToday: 0,
        limitedMonth: 0,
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
  };

  const view = buildLeasePoolView(leasePool, now);
  assert.ok(view);
  assert.equal(view.btwReserve.reserveText, "2.4M RU");
  assert.equal(view.btwReserve.planShrunk, true);
  assert.equal(view.btwReserve.tone, "warning");

  const blockpi = view.providers.find((p) => p.provider === "blockpi");
  assert.equal(blockpi?.unit, "RU");
  assert.equal(blockpi?.statusLabel, "P2 降级");
  assert.equal(blockpi?.allowedPriorities.P2, false);
  assert.equal(blockpi?.allowedPriorities.P1, true);
  assert.equal(blockpi?.reservedText, "2.4M RU");

  const drpc = view.providers.find((p) => p.provider === "drpc");
  assert.equal(drpc?.unit, "CU");
  assert.equal(drpc?.capabilityBadge, "getLogs ≤ 100 块");
  assert.equal(drpc?.statusLabel, "熔断冷却");
  assert.ok(drpc?.breakerCountdown);

  const pub = view.providers.find((p) => p.provider === "publicnode");
  assert.equal(pub?.isUnbounded, true);
  assert.equal(pub?.remainingPctText, "无上限");

  // R1 P1-2: Global error rate & dRPC row error rate must use real call counts ("次"), NEVER CU!
  const usageWithDrpc = {
    day: "2026-12-19",
    month: "2026-12",
    now,
    sample: null,
    plan: null,
    grant: null,
    ankrEstimate: null,
    scanBudget: null,
    leasePool,
    sampleExpired: false,
    grantExpired: false,
    rows: [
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
        detailSince: null,
        at: now - 60_000,
        lastSuccessMs: now - 60_000,
        today: { calls: 690, failures: 3, limited: 1, opens: 0 },
        month: { calls: 10_000, failures: 20, limited: 4, opens: 0 },
      },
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
        quotaKind: "drpc_pool",
        accountingNote: null,
        since: "2026-12-19",
        detailSince: null,
        at: now - 30_000,
        lastSuccessMs: null,
        today: { calls: 100, failures: 10, limited: 1, opens: 1, estUnits: 480_000, estUnit: "CU" },
        month: { calls: 1_000, failures: 50, limited: 5, opens: 1, estUnits: 4_000_000, estUnit: "CU" },
      },
    ],
  };

  // Today: (3 + 10) / (690 + 100) = 13 / 790 = 1.6% (NEVER diluted by 480,000 CU!)
  const sumToday = summarizeRpcNodes(usageWithDrpc, "today");
  assert.equal(sumToday.failures, 13);
  assert.equal(sumToday.errorRate?.label, "报错 1.6%");

  // Month: (20 + 50) / (10,000 + 1,000) = 70 / 11,000 = 0.6% (distinct from today!)
  const sumMonth = summarizeRpcNodes(usageWithDrpc, "month");
  assert.equal(sumMonth.failures, 70);
  assert.equal(sumMonth.limited, 9);
  assert.equal(sumMonth.errorRate?.label, "报错 0.6%");

  const visuals = buildRowVisuals(
    usageWithDrpc,
    "today",
    buildQuotaCardModel({ remaining: null, total: null, expired: false }),
    buildSharedBudgetModel(null, "today"),
  );
  const drpcVis = visuals.get("drpc");
  assert.equal(drpcVis?.errorRate?.label, "报错 10%");
  assert.equal(drpcVis?.errorRate?.tone, "critical");
  assert.equal(drpcVis?.todaySubLabel, "480K CU · 占月上限 1%");
  assert.equal(drpcVis?.monthSubLabel, "4M CU · 占月上限 8%");
});
