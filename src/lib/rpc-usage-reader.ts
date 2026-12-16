import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeStorageRoot } from "./runtime-storage.ts";
import { ONCHAIN_STALE_MS } from "./onchain-scan-ingest.ts";
import { validRpcTotals, type OnchainStatus } from "./onchain-scan-types.ts";

const hour = 3600_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const time = (n: unknown): n is number => count(n) && n > 0 && n < 1e13;
const safeHost = (v: unknown): string | null =>
  typeof v === "string" && /^[a-z0-9.-]{1,120}(?::\d{1,5})?$/i.test(v.trim()) ? v.trim() : null;

export type RpcRowState = "已采集" | "已过期" | "未统计" | "未接入" | "未启用";
export type RpcProviderKind = "blockpi" | "ankr" | "public" | "alchemy" | "custom" | "shared_budget" | "drpc";
export type RpcQuotaScope = "plan" | "shared_budget" | "unbounded" | "shared_chain" | "inactive";
export type ScanChainMode = "public" | "alchemy" | "custom";

export type RpcPeriodMetrics = {
  calls: number;
  failures: number | null;
  limited: number | null;
  opens: number | null;
};

export type RpcUsageRow = {
  id: string;
  name: string;
  source: string;
  provider: RpcProviderKind;
  chain: "bsc" | "ethereum" | "base" | "multi" | null;
  host: string | null;
  unit: string;
  state: RpcRowState;
  quotaKind: RpcQuotaScope;
  accountingNote: string | null;
  since: string | null;
  detailSince: string | null;
  at: number | null;
  lastSuccessMs: number | null;
  today: RpcPeriodMetrics | null;
  month: RpcPeriodMetrics | null;
};

export type ScanBudgetSlice = {
  used: number;
  cap: number;
  remaining: number;
};

export type ScanSharedBudget = {
  at: number;
  expired: boolean;
  hasNonPublic: boolean;
  chains: string[];
  modes: ScanChainMode[];
  hosts: string[];
  today: ScanBudgetSlice | null;
  month: ScanBudgetSlice | null;
};

function blockpi(root: string, now: number) {
  const file = join(root, "rpc-blockpi.json");
  if (statSync(file).size > 4096) return null;
  const p = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (
    !time(p.at) ||
    p.at > now ||
    !time(p.since) ||
    p.since > p.at ||
    !count(p.today) ||
    !count(p.month) ||
    !count(p.spent) ||
    p.today > p.month ||
    p.month > p.spent
  ) {
    return null;
  }
  const sample =
    time(p.checked) && p.checked <= p.at && count(p.remaining) && p.remaining <= 50_000_000
      ? { checked: p.checked, remaining: p.remaining }
      : null;
  const plan =
    sample &&
    count(p.total) &&
    p.total > 0 &&
    p.total <= 50_000_000 &&
    p.total >= sample.remaining &&
    time(p.expires) &&
    p.expires > sample.checked
      ? { total: p.total, expires: p.expires }
      : null;
  const grant =
    sample && count(p.ceiling) && p.ceiling <= 50_000_000 && time(p.until)
      ? { ceiling: p.ceiling, until: p.until, left: Math.max(0, p.ceiling - p.spent) }
      : null;
  return { at: p.at, since: date(p.since), today: p.today, month: p.month, sample, plan, grant };
}

const SCAN_CHAINS = [
  { key: "bsc", label: "BSC" },
  { key: "ethereum", label: "ETH" },
  { key: "base", label: "Base" },
] as const;

type ChainScanReading = {
  since: string | null;
  detailSince: string | null;
  lastSuccessMs: number | null;
  today: RpcPeriodMetrics;
  month: RpcPeriodMetrics | null;
};

type ChainScanEntry = {
  mode: ScanChainMode;
  host: string | null;
  reading: ChainScanReading | null;
};

function isScanChainMode(value: unknown): value is ScanChainMode {
  return value === "public" || value === "alchemy" || value === "custom";
}

function readScanStatus(root: string, now: number) {
  const db = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    const row = db.prepare("SELECT json, updated_ms FROM onchain_scan_status WHERE k='status'").get();
    if (!row || typeof row.json !== "string" || !time(row.updated_ms) || row.updated_ms > now + 300_000) return null;
    const { usage, chains: modes } = JSON.parse(row.json) as OnchainStatus;
    if (!Array.isArray(modes) || !usage || typeof usage !== "object" || usage.day !== date(row.updated_ms)) return null;

    const totals = validRpcTotals(usage.totals, row.updated_ms, usage.day) ? usage.totals : undefined;
    const readings: (ChainScanEntry | null)[] = SCAN_CHAINS.map(({ key: chain }) => {
      const chainMode = modes.find((m) => m?.chain === chain && isScanChainMode(m.mode));
      if (!chainMode || !isScanChainMode(chainMode.mode)) return null;
      const host = safeHost(chainMode.host);
      const t = totals?.[chain];
      if (t) {
        return { mode: chainMode.mode, host, reading: t.since ? t : null };
      }
      const old = usage.byChain?.[chain];
      if (!count(old?.calls) || !count(old?.failures)) {
        return { mode: chainMode.mode, host, reading: null };
      }
      return {
        mode: chainMode.mode,
        host,
        reading: {
          since: usage.day,
          detailSince: null,
          lastSuccessMs: null,
          month: null,
          today: { calls: old.calls, failures: old.failures, limited: null, opens: null },
        },
      };
    });

    const dayBudget: ScanBudgetSlice | null =
      count(usage.cu) && count(usage.capCu) && usage.capCu > 0
        ? { used: usage.cu, cap: usage.capCu, remaining: Math.max(0, usage.capCu - usage.cu) }
        : null;
    const rawMonthBudget: ScanBudgetSlice | null =
      count(usage.monthCu) && count(usage.monthCapCu) && usage.monthCapCu > 0
        ? { used: usage.monthCu, cap: usage.monthCapCu, remaining: Math.max(0, usage.monthCapCu - usage.monthCu) }
        : null;
    const monthBudget =
      rawMonthBudget && (!dayBudget || dayBudget.used <= rawMonthBudget.used) ? rawMonthBudget : null;

    return {
      at: row.updated_ms,
      readings,
      budget: { day: dayBudget, month: monthBudget },
    };
  } finally {
    db.close();
  }
}

function optional<T>(read: () => T) {
  try {
    return read();
  } catch {
    return null;
  }
}

function sources(root: string, now: number) {
  return {
    root,
    loaded: now,
    pi: optional(() => blockpi(root, now)),
    scan: optional(() => readScanStatus(root, now)),
  };
}
let cache: ReturnType<typeof sources> | undefined;

function sharedBudgetSourceLabel(modes: readonly ScanChainMode[], hosts: readonly string[]): string {
  const hasAlchemy = modes.includes("alchemy");
  const hasCustom = modes.includes("custom");
  if (hasAlchemy && hasCustom) {
    return "Alchemy / 自定义节点 · 三链共用 CU 上限";
  }
  if (hasAlchemy) {
    return "Alchemy · 三链共用 CU 上限";
  }
  if (hosts.length === 1) {
    return `自定义节点 (${hosts[0]}) · 三链共用 CU 上限`;
  }
  return "自定义节点 · 三链共用 CU 上限";
}

function chainSourceLabel(mode: ScanChainMode | null, host: string | null): string {
  if (mode === "alchemy") return "Alchemy · 共用三链自设预算";
  if (mode === "custom") return host ? `自定义节点 (${host}) · 共用三链自设预算` : "自定义节点 · 共用三链自设预算";
  return "PublicNode · 公共节点";
}

// Cache source reads only. Re-evaluate calendar and freshness boundaries on every GET.
export function readRpcUsage(now = Date.now(), root = getRuntimeStorageRoot()) {
  if (!cache || cache.root !== root || now < cache.loaded || now - cache.loaded >= 60_000) {
    cache = sources(root, now);
  }
  const { pi, scan } = cache;
  const day = date(now);
  const month = day.slice(0, 7);
  const periods = (at: number) => ({ today: date(at) === day, month: date(at).startsWith(month) });
  const metrics = (calls: number): RpcPeriodMetrics => ({ calls, failures: null, limited: null, opens: null });
  const emptyBase = {
    host: null,
    accountingNote: null,
    since: null,
    detailSince: null,
    at: null,
    lastSuccessMs: null,
    today: null,
    month: null,
  };

  const scanPeriods = scan ? periods(scan.at) : { today: false, month: false };
  const scanExpired = Boolean(scan && now - scan.at > ONCHAIN_STALE_MS);

  const nonPublicChains = scan
    ? SCAN_CHAINS.map((c, i) => ({ label: c.label, entry: scan.readings[i] })).filter(
        (x): x is { label: (typeof SCAN_CHAINS)[number]["label"]; entry: ChainScanEntry } =>
          Boolean(x.entry && x.entry.mode !== "public"),
      )
    : [];
  const hasNonPublic = nonPublicChains.length > 0;
  const budgetToday = scan && scanPeriods.today ? scan.budget.day : null;
  const budgetMonth = scan && scanPeriods.month ? scan.budget.month : null;

  const scanBudget: ScanSharedBudget | null =
    scan && (hasNonPublic || budgetToday || budgetMonth)
      ? {
          at: scan.at,
          expired: scanExpired,
          hasNonPublic,
          chains: nonPublicChains.map((x) => x.label),
          modes: [...new Set(nonPublicChains.map((x) => x.entry.mode))],
          hosts: [
            ...new Set(
              nonPublicChains
                .map((x) => x.entry.host)
                .filter((h): h is string => Boolean(h)),
            ),
          ],
          today: budgetToday,
          month: budgetMonth,
        }
      : null;

  const earliestScanSince =
    scan?.readings
      .map((entry) => entry?.reading?.since ?? null)
      .filter((s): s is string => Boolean(s))
      .sort()[0] ?? null;

  const blockpiRow: RpcUsageRow = {
    ...emptyBase,
    id: "blockpi",
    name: "BlockPI",
    source: "BSC 归档节点",
    provider: "blockpi",
    chain: "bsc",
    unit: "RU",
    quotaKind: "plan",
    since: pi?.since ?? null,
    at: pi?.at ?? null,
    state: !pi ? "未统计" : now - pi.at >= 15 * 60_000 ? "已过期" : "已采集",
    today: pi && periods(pi.at).today ? metrics(pi.today) : null,
    month: pi && periods(pi.at).month ? metrics(pi.month) : null,
  };

  const sharedBudgetRows: RpcUsageRow[] =
    scan && scanBudget && hasNonPublic
      ? [
          {
            ...emptyBase,
            id: "shared-cu-budget",
            name: "三链自设预算",
            source: sharedBudgetSourceLabel(scanBudget.modes, scanBudget.hosts),
            provider: "shared_budget",
            chain: "multi",
            unit: "CU",
            quotaKind: "shared_budget",
            accountingNote: "BSC / ETH / Base 三链共用此自设 CU 上限，非第三方账号套餐总额",
            since: earliestScanSince,
            at: scan.at,
            state: scanExpired ? "已过期" : budgetToday || budgetMonth ? "已采集" : "未统计",
            today: budgetToday ? metrics(budgetToday.used) : null,
            month: budgetMonth ? metrics(budgetMonth.used) : null,
          },
        ]
      : [];

  const ankrRow: RpcUsageRow = {
    ...emptyBase,
    id: "ankr",
    name: "Ankr",
    source: "BSC 归档节点",
    provider: "ankr",
    chain: "bsc",
    state: "未接入",
    quotaKind: "inactive",
    unit: "",
  };

  const chainRows: RpcUsageRow[] = SCAN_CHAINS.map(({ key, label }, i) => {
    const entry = scan?.readings[i] ?? null;
    const t = entry?.reading ?? null;
    const mode = entry?.mode ?? null;
    const isSharedPaid = mode === "alchemy" || mode === "custom";
    const rowToday = scan && t && scanPeriods.today ? t.today : null;
    const rowMonth = scan && t && scanPeriods.month ? t.month : null;

    let accountingNote: string | null = null;
    if (isSharedPaid) {
      if ((rowMonth?.calls ?? 0) > 0) {
        accountingNote = "按链汇总，可能含切换前公共节点调用";
      } else if ((rowToday?.calls ?? 0) > 0) {
        accountingNote = "按链汇总，当日切换可能含切换前节点调用";
      } else {
        accountingNote = "按链汇总调用，额度计入三链共用自设预算";
      }
    }

    return {
      id: `chain:${key}`,
      name: label,
      source: chainSourceLabel(mode, entry?.host ?? null),
      provider: mode ?? "public",
      chain: key,
      host: entry?.host ?? null,
      unit: "次",
      quotaKind: isSharedPaid ? "shared_chain" : "unbounded",
      accountingNote,
      since: t?.since ?? null,
      detailSince: t?.detailSince ?? null,
      at: scan?.at ?? null,
      lastSuccessMs: t?.lastSuccessMs ?? null,
      state: !scan || !t ? "未统计" : scanExpired ? "已过期" : "已采集",
      today: rowToday,
      month: rowMonth,
    };
  });

  const drpcRow: RpcUsageRow = {
    ...emptyBase,
    id: "drpc",
    name: "dRPC",
    source: "备用节点",
    provider: "drpc",
    chain: null,
    state: "未启用",
    quotaKind: "inactive",
    unit: "",
  };

  const rows: RpcUsageRow[] = [blockpiRow, ...sharedBudgetRows, ankrRow, ...chainRows, drpcRow];

  return {
    day,
    month,
    now,
    rows,
    sample: pi?.sample ?? null,
    plan: pi?.plan ?? null,
    grant: pi?.grant ?? null,
    scanBudget,
    sampleExpired:
      !!pi?.sample && (now - pi.sample.checked >= 6 * hour || (pi.plan && pi.plan.expires <= now) === true),
    grantExpired: !!pi?.grant && pi.grant.until <= now + 15_000,
  };
}
export type RpcUsage = ReturnType<typeof readRpcUsage>;
