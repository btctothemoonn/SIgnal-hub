import assert from "node:assert/strict";
import test from "node:test";
import {
  buildQuotaCardModel,
  formatCompactNumber,
  formatCountdown,
  formatQuotaPercentages,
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

test("summarizeRpcNodes aggregates active nodes, BlockPI burn, Orca calls and error telemetry", () => {
  const mock = {
    day: "2026-12-16",
    month: "2026-12",
    now: Date.parse("2026-12-16T08:00:00Z"),
    sample: { checked: Date.parse("2026-12-16T07:45:00Z"), remaining: 36_420_000 },
    plan: { total: 50_000_000, expires: Date.parse("2027-01-15T00:00:00Z") },
    grant: { ceiling: 10_000_000, until: Date.parse("2026-12-20T00:00:00Z"), left: 6_450_000 },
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
        at: Date.parse("2026-12-16T07:55:00Z"),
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
        at: Date.parse("2026-12-16T07:50:00Z"),
        lastSuccessMs: Date.parse("2026-12-16T07:49:00Z"),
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
        at: Date.parse("2026-12-16T07:50:00Z"),
        lastSuccessMs: Date.parse("2026-12-16T07:49:00Z"),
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
        at: Date.parse("2026-12-16T04:00:00Z"),
        lastSuccessMs: Date.parse("2026-12-16T03:58:00Z"),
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
  };

  const today = summarizeRpcNodes(mock, "today");
  assert.equal(today.activeCount, 3);
  assert.equal(today.staleCount, 1);
  assert.equal(today.inactiveCount, 2);
  assert.equal(today.blockpiToday, 125_000);
  assert.equal(today.orcaCalls, 690);
  assert.equal(today.orcaActiveChains, 2);
  assert.equal(today.failures, 3);
  assert.equal(today.limited, 1);
  assert.equal(today.opens, 0);

  const month = summarizeRpcNodes(mock, "month");
  assert.equal(month.orcaCalls, 20_400);
  assert.equal(month.failures, 25);
  assert.equal(month.limited, 10);
  assert.equal(month.opens, 1);
});
