import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeStorageRoot } from "./runtime-storage.ts";
import { ONCHAIN_STALE_MS } from "./onchain-scan-ingest.ts";
import { validRpcTotals, type OnchainStatus } from "./onchain-scan-types.ts";
import {
  ANKR_CREDITS_PER_CALL,
  readLocalRpcUsage,
  type LocalRpcTotals,
  type LocalRpcUsage,
  type LocalRpcUsageRow,
} from "./rpc-local-meter.ts";
import { readRpcLeaseSnapshot, type RpcLeasePoolSnapshot } from "./rpc-lease-broker.ts";
import { isRpcPoolEnabled, readRpcLeaseSecret } from "./rpc-pool-config.ts";

const hour = 3600_000;
const LOCAL_STALE_MS = 15 * 60_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const time = (n: unknown): n is number => count(n) && n > 0 && n < 1e13;
const safeHost = (v: unknown): string | null =>
  typeof v === "string" && /^[a-z0-9.-]{1,120}(?::\d{1,5})?$/i.test(v.trim()) ? v.trim() : null;

type EnvLike = Record<string, string | undefined>;

export type RpcRowState = "已采集" | "已过期" | "未统计" | "未接入" | "未启用";
export type RpcProviderKind = "blockpi" | "ankr" | "public" | "alchemy" | "custom" | "shared_budget" | "drpc";
export type RpcQuotaScope =
  | "plan"
  | "ankr_estimate"
  | "drpc_pool"
  | "shared_budget"
  | "unbounded"
  | "shared_chain"
  | "local_other"
  | "inactive";
export type RpcRowOrigin = "collector" | "scan" | "local" | "merged" | "shared_budget" | "inactive";
export type ScanChainMode = "public" | "alchemy" | "custom";

export type RpcPeriodMetrics = {
  calls: number;
  failures: number | null;
  limited: number | null;
  opens: number | null;
  /** Optional estimated provider units (e.g. Ankr Credits, site Alchemy CU). Always an estimate, never billing data. */
  estUnits?: number | null;
  estUnit?: string | null;
};

export type RpcSourceBreakdown = {
  today: number | null;
  month: number | null;
};

export type RpcUsageRow = {
  id: string;
  name: string;
  source: string;
  provider: RpcProviderKind;
  origin?: RpcRowOrigin;
  chain: "bsc" | "ethereum" | "base" | "multi" | null;
  host: string | null;
  unit: string;
  state: RpcRowState;
  /** Per-period freshness evaluated strictly from the sources that actually contributed to that period. */
  periodState?: { today: RpcRowState; month: RpcRowState } | null;
  /** Per-period accounting caveat (e.g. stale source for today vs month). */
  periodNote?: { today: string | null; month: string | null } | null;
  /** Pure scan-side call component for this row (never includes site-local calls). */
  scanCalls?: RpcSourceBreakdown | null;
  /** Pure site-local call component for this row (never includes multi-chain scan calls). */
  localCalls?: RpcSourceBreakdown | null;
  /** Whether the scan component on this row is currently fresh (used for deduplicated scanActiveChains). */
  scanFresh?: boolean;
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

export type AnkrEstimateSlice = {
  calls: number;
  estUnits: number;
  failures: number;
  limited: number;
};

export type AnkrEstimateQuota = {
  at: number | null;
  since: string | null;
  expired: boolean;
  chains: string[];
  /** Configured ANKR_MONTHLY_CAP (Credits), or null when not configured. Never guessed. */
  cap: number | null;
  today: AnkrEstimateSlice | null;
  month: (AnkrEstimateSlice & { remaining: number | null }) | null;
};

function positiveInt(value: string | undefined): number | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function formatChainName(chain: string): string {
  const lower = chain.toLowerCase();
  if (lower === "bsc") return "BSC";
  if (lower === "ethereum" || lower === "eth") return "ETH";
  if (lower === "base") return "Base";
  return chain.toUpperCase();
}

function formatCountPlain(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function minDate(a: string | null | undefined, b: string | null | undefined): string | null {
  if (a && b) return a <= b ? a : b;
  return a || b || null;
}

function sumLocalTotals(rows: readonly LocalRpcUsageRow[], key: "today" | "month"): LocalRpcTotals {
  let calls = 0;
  let estUnits = 0;
  let failures = 0;
  let limited = 0;
  for (const r of rows) {
    calls += r[key].calls;
    estUnits += r[key].estUnits;
    failures += r[key].failures;
    limited += r[key].limited;
  }
  return { calls, estUnits, failures, limited };
}

function mergeNullableSum(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

function mergePublicMetrics(a: RpcPeriodMetrics | null, b: RpcPeriodMetrics | null): RpcPeriodMetrics | null {
  if (!a && !b) return null;
  if (a && !b) return a;
  if (!a && b) return b;
  return {
    calls: a!.calls + b!.calls,
    failures: mergeNullableSum(a!.failures, b!.failures),
    limited: mergeNullableSum(a!.limited, b!.limited),
    opens: a!.opens ?? b!.opens ?? null,
  };
}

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
    time(p.expires)
      ? // PM #95 R1: an already expired plan is kept (as in the lease broker), so the page shows it as expired
        // instead of dropping it and showing the leftover balance as usable.
        { total: p.total, expires: p.expires }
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

function envCacheTag(env: EnvLike): string {
  return [
    env.ANKR_MONTHLY_CAP?.trim() ?? "",
    env.RPC_ANKR_MONTHLY_CAP?.trim() ?? "",
    env.RPC_POOL_MODE?.trim() ?? "",
    env.RPC_LEASE_ENABLED?.trim() ?? "",
    env.RPC_BLOCKPI_MONTHLY_CAP?.trim() ?? "",
    env.RPC_BLOCKPI_POST_EXPIRY_CAP?.trim() ?? "",
    env.RPC_DRPC_MONTHLY_CAP?.trim() ?? "",
    env.RPC_BTW_SHADOW_RESERVE_MULTIPLIER?.trim() ?? "",
    env.RPC_BTW_SHADOW_FALLBACK_DAILY_RU?.trim() ?? "",
    env.RPC_LEASE_SECRET_FILE?.trim() ?? "",
    isRpcPoolEnabled(env) ? "1" : "0",
    readRpcLeaseSecret(env) ? "1" : "0",
  ].join("|");
}

function sources(root: string, now: number, env: EnvLike) {
  return {
    root,
    day: date(now),
    envTag: envCacheTag(env),
    loaded: now,
    pi: optional(() => blockpi(root, now)),
    scan: optional(() => readScanStatus(root, now)),
    local: optional(() => readLocalRpcUsage(root, now, env)),
    leasePool: optional(() => readRpcLeaseSnapshot(root, now, env)),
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

function chainSourceLabel(mode: ScanChainMode | null, host: string | null, mergedLocal = false): string {
  if (mode === "alchemy") return "Alchemy · 共用三链自设预算";
  if (mode === "custom") return host ? `自定义节点 (${host}) · 共用三链自设预算` : "自定义节点 · 共用三链自设预算";
  return mergedLocal ? "PublicNode · 公共节点（全站合并）" : "PublicNode · 公共节点";
}

function validLocalSnapshot(local: LocalRpcUsage | null, now: number) {
  if (!local) return null;
  if (local.flushedMs != null && (!time(local.flushedMs) || local.flushedMs > now + 300_000)) {
    return null;
  }
  return local;
}

/**
 * Evaluate freshness and note for one period strictly from the sources that actually contributed to it,
 * so a fresh yesterday-only source can never mask an expired today contributor.
 */
function evaluateDualPeriodState(input: {
  periodLabel: "今日" | "本月";
  scanHasData: boolean;
  localHasData: boolean;
  scanContributes: boolean;
  localContributes: boolean;
  scanExpired: boolean;
  localExpired: boolean;
  legacyNoMonth?: boolean;
}): { state: RpcRowState; note: string | null } {
  const {
    periodLabel,
    scanHasData,
    localHasData,
    scanContributes,
    localContributes,
    scanExpired,
    localExpired,
    legacyNoMonth = false,
  } = input;

  if (!scanHasData && !localHasData) return { state: "未统计", note: null };

  if (legacyNoMonth) {
    return {
      state: scanExpired && localExpired ? "已过期" : "已采集",
      note: "多链扫描为旧格式缺少月累计，已暂隐合并月总计",
    };
  }

  // Both sources contribute to this period
  if (scanContributes && localContributes) {
    if (scanExpired && localExpired) {
      return { state: "已过期", note: null };
    }
    if (scanExpired) {
      return {
        state: "已采集",
        note: `多链扫描快照已过期，${periodLabel}已合并但多链扫描未更新`,
      };
    }
    if (localExpired) {
      return {
        state: "已采集",
        note: `站点本地计量快照已过期，${periodLabel}已合并但本地计量未更新`,
      };
    }
    return { state: "已采集", note: null };
  }

  // Only local contributes to this period
  if (localContributes && !scanContributes) {
    if (localExpired) {
      return {
        state: "已过期",
        note: scanHasData
          ? `站点本地计量快照已过期；多链扫描尚无${periodLabel}数据`
          : null,
      };
    }
    return {
      state: "已采集",
      note: scanHasData
        ? scanExpired
          ? `多链扫描快照已过期，${periodLabel}仅含站点本地计量`
          : `多链扫描尚无${periodLabel}数据，${periodLabel}仅含站点本地计量`
        : null,
    };
  }

  // Only scan contributes to this period
  if (scanContributes && !localContributes) {
    if (scanExpired) {
      return {
        state: "已过期",
        note: localHasData
          ? `多链扫描快照已过期；站点本地计量尚无${periodLabel}数据`
          : null,
      };
    }
    return {
      state: "已采集",
      note: localHasData
        ? localExpired
          ? `站点本地计量快照已过期，${periodLabel}仅含多链扫描`
          : `站点本地计量尚无${periodLabel}数据，${periodLabel}仅含多链扫描`
        : null,
    };
  }

  // Neither source contributes to this period (e.g. UTC day/month rollover)
  const allExpired =
    (!scanHasData || scanExpired) && (!localHasData || localExpired);
  return {
    state: allExpired ? "已过期" : "已采集",
    note: null,
  };
}

function formatBlockpiLocalNote(input: {
  rows: readonly LocalRpcUsageRow[];
  hasOfficial: boolean;
  localPeriods: { today: boolean; month: boolean };
  localExpired: boolean;
}): string | null {
  const { rows, hasOfficial, localPeriods, localExpired } = input;
  if (!rows.length) return null;

  const byChain = new Map<string, { today: number; month: number }>();
  for (const r of rows) {
    const label = formatChainName(r.chain);
    const cur = byChain.get(label) ?? { today: 0, month: 0 };
    if (localPeriods.today) cur.today += r.today.calls;
    if (localPeriods.month) cur.month += r.month.calls;
    byChain.set(label, cur);
  }

  const chainSegments: string[] = [];
  for (const [chainLabel, totals] of [...byChain.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const parts: string[] = [];
    if (totals.today > 0) parts.push(`今日 ${formatCountPlain(totals.today)} 次`);
    if (totals.month > 0) parts.push(`本月 ${formatCountPlain(totals.month)} 次`);
    if (parts.length > 0) {
      chainSegments.push(`${chainLabel} ${parts.join(" / ")}`);
    }
  }
  if (!chainSegments.length) return null;

  const staleSuffix = localExpired ? "；本地计量快照已过期" : "";
  if (hasOfficial) {
    return `另含站点本地调用（${chainSegments.join("、")}；未计入上方 RU${staleSuffix}）`;
  }
  return `官方 RU 快照未采集；另记录站点本地调用（${chainSegments.join("、")}${staleSuffix}）`;
}

// Cache source reads only. Re-evaluate calendar and freshness boundaries on every GET.
export function readRpcUsage(
  now = Date.now(),
  root = getRuntimeStorageRoot(),
  env: EnvLike = process.env,
) {
  const day = date(now);
  const month = day.slice(0, 7);
  const envTag = envCacheTag(env);
  if (
    !cache ||
    cache.root !== root ||
    cache.day !== day ||
    cache.envTag !== envTag ||
    now < cache.loaded ||
    now - cache.loaded >= 60_000
  ) {
    cache = sources(root, now, env);
  }
  const { pi, scan, leasePool } = cache;
  const local = validLocalSnapshot(cache.local, now);

  const periods = (at: number) => ({ today: date(at) === day, month: date(at).startsWith(month) });
  const metrics = (calls: number): RpcPeriodMetrics => ({ calls, failures: null, limited: null, opens: null });
  const emptyBase = {
    host: null,
    periodState: null,
    periodNote: null,
    scanCalls: null,
    localCalls: null,
    scanFresh: false,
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

  const localFlushed = local?.flushedMs ?? null;
  const localPeriods = localFlushed != null ? periods(localFlushed) : { today: false, month: false };
  const localExpired = Boolean(local && (localFlushed == null || now - localFlushed >= LOCAL_STALE_MS));
  const localRows = local?.rows ?? [];

  const ankrCap = local ? positiveInt(env.ANKR_MONTHLY_CAP) : null;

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

  // ── 1. BlockPI (official RU ledger; list site-side BlockPI calls per chain objectively, never mix into RU) ──
  const localBlockpiRows = localRows.filter((r) => r.provider === "blockpi");
  const blockpiNote = formatBlockpiLocalNote({
    rows: localBlockpiRows,
    hasOfficial: Boolean(pi),
    localPeriods,
    localExpired,
  });

  const blockpiRow: RpcUsageRow = {
    ...emptyBase,
    id: "blockpi",
    name: "BlockPI",
    source: "BSC 归档节点",
    provider: "blockpi",
    origin: "collector",
    chain: "bsc",
    unit: "RU",
    quotaKind: "plan",
    accountingNote: blockpiNote,
    since: pi?.since ?? null,
    at: pi?.at ?? null,
    state: !pi ? "未统计" : now - pi.at >= 15 * 60_000 ? "已过期" : "已采集",
    today: pi && periods(pi.at).today ? metrics(pi.today) : null,
    month: pi && periods(pi.at).month ? metrics(pi.month) : null,
  };

  // ── 2. Shared 3-chain CU self-cap (only when any scan chain runs alchemy/custom) ──
  const sharedBudgetRows: RpcUsageRow[] =
    scan && scanBudget && hasNonPublic
      ? [
          {
            ...emptyBase,
            id: "shared-cu-budget",
            name: "三链自设预算",
            source: sharedBudgetSourceLabel(scanBudget.modes, scanBudget.hosts),
            provider: "shared_budget",
            origin: "shared_budget",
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

  // ── 3. Ankr (site-side local meter; Credits are ESTIMATES per JSON-RPC request item, cap only from ANKR_MONTHLY_CAP) ──
  const localAnkrRows = localRows.filter((r) => r.provider === "ankr");
  let ankrEstimate: AnkrEstimateQuota | null = null;
  let ankrRow: RpcUsageRow;

  if (local && localAnkrRows.length > 0) {
    const ankrChains = [...new Set(localAnkrRows.map((r) => formatChainName(r.chain)))];
    const todaySum = localPeriods.today ? sumLocalTotals(localAnkrRows, "today") : null;
    const monthSum = localPeriods.month ? sumLocalTotals(localAnkrRows, "month") : null;
    const monthRemaining =
      monthSum && ankrCap != null ? Math.max(0, ankrCap - monthSum.estUnits) : null;

    ankrEstimate = {
      at: localFlushed,
      since: local.since,
      expired: localExpired,
      chains: ankrChains,
      cap: ankrCap,
      today: todaySum,
      month: monthSum ? { ...monthSum, remaining: monthRemaining } : null,
    };

    const ankrState: RpcRowState = localExpired ? "已过期" : todaySum || monthSum ? "已采集" : "未统计";
    ankrRow = {
      ...emptyBase,
      id: "ankr",
      name: "Ankr",
      source: `${ankrChains.join(" / ")} 归档节点 · 按 JSON-RPC 请求项估算（${ANKR_CREDITS_PER_CALL} Credits/项）`,
      provider: "ankr",
      origin: "local",
      chain: ankrChains.length === 1 && localAnkrRows[0].chain === "bsc" ? "bsc" : "multi",
      unit: "次",
      state: ankrState,
      quotaKind: "ankr_estimate",
      localCalls: { today: todaySum?.calls ?? null, month: monthSum?.calls ?? null },
      accountingNote:
        ankrCap != null
          ? "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计），非 Ankr 官方账单余额"
          : "Credits 按 JSON-RPC 请求项估算（200 Credits/项，批量按项计）；未配置 ANKR_MONTHLY_CAP，不展示上限百分比",
      since: local.since,
      at: localFlushed,
      today: todaySum
        ? {
            calls: todaySum.calls,
            failures: todaySum.failures,
            limited: todaySum.limited,
            opens: null,
            estUnits: todaySum.estUnits,
            estUnit: "Credits",
          }
        : null,
      month: monthSum
        ? {
            calls: monthSum.calls,
            failures: monthSum.failures,
            limited: monthSum.limited,
            opens: null,
            estUnits: monthSum.estUnits,
            estUnit: "Credits",
          }
        : null,
    };
  } else {
    ankrRow = {
      ...emptyBase,
      id: "ankr",
      name: "Ankr",
      source: "BSC 归档节点",
      provider: "ankr",
      origin: "inactive",
      chain: "bsc",
      state: local ? "未统计" : "未接入",
      quotaKind: "inactive",
      unit: "",
    };
  }

  // ── 4. Multi-chain rows (BSC / ETH / Base) + PublicNode dual-source merge with per-period freshness ──
  const localPublicByChain = new Map<string, LocalRpcUsageRow[]>();
  for (const r of localRows) {
    if (r.provider !== "publicnode") continue;
    const key = r.chain.toLowerCase();
    const list = localPublicByChain.get(key) ?? [];
    list.push(r);
    localPublicByChain.set(key, list);
  }

  const extraPublicRows: RpcUsageRow[] = [];

  const chainRows: RpcUsageRow[] = SCAN_CHAINS.map(({ key, label }, i) => {
    const entry = scan?.readings[i] ?? null;
    const t = entry?.reading ?? null;
    const mode = entry?.mode ?? null;
    const isSharedPaid = mode === "alchemy" || mode === "custom";
    const scanToday = scan && t && scanPeriods.today ? t.today : null;
    const scanMonth = scan && t && scanPeriods.month ? t.month : null;
    const scanHasData = Boolean(scan && t);

    const localPubGroup = localPublicByChain.get(key) ?? [];
    localPublicByChain.delete(key);

    if (isSharedPaid) {
      // Never mix site-side PublicNode calls into an Alchemy/custom scan row: emit a dedicated site PublicNode row instead.
      if (local && localPubGroup.length > 0) {
        const lToday = localPeriods.today ? sumLocalTotals(localPubGroup, "today") : null;
        const lMonth = localPeriods.month ? sumLocalTotals(localPubGroup, "month") : null;
        const localState: RpcRowState = localExpired ? "已过期" : lToday || lMonth ? "已采集" : "未统计";
        extraPublicRows.push({
          ...emptyBase,
          id: `local:publicnode:${key}`,
          name: `PublicNode · ${label}`,
          source: "PublicNode · 站点公共节点",
          provider: "public",
          origin: "local",
          chain: key,
          unit: "次",
          quotaKind: "unbounded",
          localCalls: { today: lToday?.calls ?? null, month: lMonth?.calls ?? null },
          since: local.since,
          at: localFlushed,
          state: localState,
          periodState: { today: localState, month: localState },
          today: lToday
            ? { calls: lToday.calls, failures: lToday.failures, limited: lToday.limited, opens: null }
            : null,
          month: lMonth
            ? { calls: lMonth.calls, failures: lMonth.failures, limited: lMonth.limited, opens: null }
            : null,
        });
      }

      let accountingNote: string;
      if ((scanMonth?.calls ?? 0) > 0) {
        accountingNote = "按链汇总，可能含切换前公共节点调用";
      } else if ((scanToday?.calls ?? 0) > 0) {
        accountingNote = "按链汇总，当日切换可能含切换前节点调用";
      } else {
        accountingNote = "按链汇总调用，额度计入三链共用自设预算";
      }

      const scanState: RpcRowState = !scanHasData ? "未统计" : scanExpired ? "已过期" : "已采集";
      return {
        ...emptyBase,
        id: `chain:${key}`,
        name: label,
        source: chainSourceLabel(mode, entry?.host ?? null),
        provider: mode,
        origin: "scan",
        chain: key,
        host: entry?.host ?? null,
        unit: "次",
        quotaKind: "shared_chain",
        scanCalls: scanHasData ? { today: scanToday?.calls ?? null, month: scanMonth?.calls ?? null } : null,
        scanFresh: scanHasData && !scanExpired,
        accountingNote,
        since: t?.since ?? null,
        detailSince: t?.detailSince ?? null,
        at: scan?.at ?? null,
        lastSuccessMs: t?.lastSuccessMs ?? null,
        state: scanState,
        periodState: { today: scanState, month: scanState },
        today: scanToday,
        month: scanMonth,
      };
    }

    // Public mode (or no scan snapshot): merge scan PublicNode + local PublicNode for this chain, keeping source breakdowns & per-period freshness.
    const localHasData = Boolean(local && localPubGroup.length > 0);
    const lTodaySum = localHasData && localPeriods.today ? sumLocalTotals(localPubGroup, "today") : null;
    const lMonthSum = localHasData && localPeriods.month ? sumLocalTotals(localPubGroup, "month") : null;
    const localToday: RpcPeriodMetrics | null = lTodaySum
      ? { calls: lTodaySum.calls, failures: lTodaySum.failures, limited: lTodaySum.limited, opens: null }
      : null;
    const localMonth: RpcPeriodMetrics | null = lMonthSum
      ? { calls: lMonthSum.calls, failures: lMonthSum.failures, limited: lMonthSum.limited, opens: null }
      : null;

    const mergedBoth = scanHasData && localHasData;
    const mergedToday = mergePublicMetrics(scanToday, localToday);
    // Avoid inconsistent partial month sums when a legacy scan payload lacks month totals.
    const scanLegacyNoMonth = Boolean(scanHasData && scanPeriods.month && t && t.month == null);
    const mergedMonth = scanLegacyNoMonth ? null : mergePublicMetrics(scanMonth, localMonth);

    const todayEval = evaluateDualPeriodState({
      periodLabel: "今日",
      scanHasData,
      localHasData,
      scanContributes: scanToday != null,
      localContributes: localToday != null,
      scanExpired,
      localExpired,
    });
    const monthEval = evaluateDualPeriodState({
      periodLabel: "本月",
      scanHasData,
      localHasData,
      scanContributes: scanMonth != null,
      localContributes: localMonth != null,
      scanExpired,
      localExpired,
      legacyNoMonth: mergedBoth && scanLegacyNoMonth,
    });

    const mergedAt =
      scanHasData && localHasData
        ? Math.max(scan!.at, localFlushed ?? 0) || scan!.at
        : scanHasData
          ? scan!.at
          : localHasData
            ? localFlushed
            : null;
    const mergedSince = minDate(t?.since, localHasData ? local?.since : null);
    const mergedDetailSince =
      t?.detailSince && mergedSince && t.detailSince > mergedSince ? t.detailSince : null;

    const origin: RpcRowOrigin = mergedBoth ? "merged" : scanHasData ? "scan" : localHasData ? "local" : "scan";

    return {
      ...emptyBase,
      id: `chain:${key}`,
      name: label,
      source: chainSourceLabel(mode, entry?.host ?? null, mergedBoth),
      provider: "public",
      origin,
      chain: key,
      host: entry?.host ?? null,
      unit: "次",
      quotaKind: "unbounded",
      scanCalls: scanHasData ? { today: scanToday?.calls ?? null, month: scanMonth?.calls ?? null } : null,
      localCalls: localHasData ? { today: localToday?.calls ?? null, month: localMonth?.calls ?? null } : null,
      scanFresh: scanHasData && !scanExpired,
      accountingNote: todayEval.note ?? monthEval.note,
      since: mergedSince,
      detailSince: mergedDetailSince,
      at: mergedAt,
      lastSuccessMs: t?.lastSuccessMs ?? null,
      state: todayEval.state,
      periodState: { today: todayEval.state, month: monthEval.state },
      periodNote: { today: todayEval.note, month: monthEval.note },
      today: mergedToday,
      month: mergedMonth,
    };
  });

  // Any remaining unexpected chains recorded on PublicNode locally
  for (const [chainKey, group] of localPublicByChain.entries()) {
    if (!local || group.length === 0) continue;
    const lToday = localPeriods.today ? sumLocalTotals(group, "today") : null;
    const lMonth = localPeriods.month ? sumLocalTotals(group, "month") : null;
    const localState: RpcRowState = localExpired ? "已过期" : lToday || lMonth ? "已采集" : "未统计";
    extraPublicRows.push({
      ...emptyBase,
      id: `local:publicnode:${chainKey}`,
      name: `PublicNode · ${formatChainName(chainKey)}`,
      source: "PublicNode · 站点公共节点",
      provider: "public",
      origin: "local",
      chain: null,
      unit: "次",
      quotaKind: "unbounded",
      localCalls: { today: lToday?.calls ?? null, month: lMonth?.calls ?? null },
      since: local.since,
      at: localFlushed,
      state: localState,
      periodState: { today: localState, month: localState },
      today: lToday
        ? { calls: lToday.calls, failures: lToday.failures, limited: lToday.limited, opens: null }
        : null,
      month: lMonth
        ? { calls: lMonth.calls, failures: lMonth.failures, limited: lMonth.limited, opens: null }
        : null,
    });
  }

  // ── 5. Other local providers (dRPC, site-side Alchemy, site-side Custom) ──
  const localDrpcRows = localRows.filter((r) => r.provider === "drpc");
  const leaseDrpc = leasePool?.providers.drpc ?? null;
  const drpcPoolActive = Boolean(
    leasePool && leaseDrpc && (leaseDrpc.configured || leaseDrpc.callsMonth > 0 || leaseDrpc.activeLeaseCount > 0),
  );
  let drpcRow: RpcUsageRow;
  if (drpcPoolActive && leaseDrpc && leasePool) {
    const drpcState: RpcRowState =
      leaseDrpc.status === "breaker_open" || leaseDrpc.status === "stale" ? "已过期" : "已采集";
    // P1-2: Keep real HTTP call counts in `calls` (unit: "次") and CU spend in `estUnits` ("CU"),
    // so global error rates and dRPC row error rates are NEVER diluted by CU denominators, and month errors use monthly totals.
    drpcRow = {
      ...emptyBase,
      id: "drpc",
      name: "dRPC",
      source: `多链共享池 · CU 配额（eth_getLogs 限 ${leaseDrpc.maxGetLogsRange} 块/次）`,
      provider: "drpc",
      origin: "shared_budget",
      chain: "multi",
      unit: "次",
      state: drpcState,
      periodState: { today: drpcState, month: drpcState },
      quotaKind: "drpc_pool",
      accountingNote: `单次 eth_getLogs 严格分段 ≤ ${leaseDrpc.maxGetLogsRange} 区块；Key 仅本机读取，永不入库或回传`,
      since: leasePool.day,
      at: leasePool.updatedAtMs,
      today: {
        calls: leaseDrpc.callsToday,
        failures: leaseDrpc.failuresToday,
        limited: leaseDrpc.limitedToday,
        opens: leaseDrpc.breakerUntilMs ? 1 : 0,
        estUnits: leaseDrpc.usedToday,
        estUnit: "CU",
      },
      month: {
        calls: leaseDrpc.callsMonth,
        failures: leaseDrpc.failuresMonth,
        limited: leaseDrpc.limitedMonth,
        opens: leaseDrpc.breakerUntilMs ? 1 : 0,
        estUnits: leaseDrpc.usedMonth,
        estUnit: "CU",
      },
    };
  } else if (local && localDrpcRows.length > 0) {
    const drpcChains = [...new Set(localDrpcRows.map((r) => formatChainName(r.chain)))];
    const dToday = localPeriods.today ? sumLocalTotals(localDrpcRows, "today") : null;
    const dMonth = localPeriods.month ? sumLocalTotals(localDrpcRows, "month") : null;
    const dState: RpcRowState = localExpired ? "已过期" : dToday || dMonth ? "已采集" : "未统计";
    drpcRow = {
      ...emptyBase,
      id: "drpc",
      name: "dRPC",
      source: `${drpcChains.join(" / ")} 备用节点 · 本地计量`,
      provider: "drpc",
      origin: "local",
      chain: null,
      unit: "次",
      state: dState,
      periodState: { today: dState, month: dState },
      quotaKind: "local_other",
      localCalls: { today: dToday?.calls ?? null, month: dMonth?.calls ?? null },
      since: local.since,
      at: localFlushed,
      today: dToday
        ? { calls: dToday.calls, failures: dToday.failures, limited: dToday.limited, opens: null }
        : null,
      month: dMonth
        ? { calls: dMonth.calls, failures: dMonth.failures, limited: dMonth.limited, opens: null }
        : null,
    };
  } else {
    drpcRow = {
      ...emptyBase,
      id: "drpc",
      name: "dRPC",
      source: "备用节点",
      provider: "drpc",
      origin: "inactive",
      chain: null,
      state: "未启用",
      quotaKind: "inactive",
      unit: "",
    };
  }

  const extraLocalOtherRows: RpcUsageRow[] = [];

  const localAlchemyRows = localRows.filter((r) => r.provider === "alchemy");
  if (local && localAlchemyRows.length > 0) {
    const chains = [...new Set(localAlchemyRows.map((r) => formatChainName(r.chain)))];
    const aToday = localPeriods.today ? sumLocalTotals(localAlchemyRows, "today") : null;
    const aMonth = localPeriods.month ? sumLocalTotals(localAlchemyRows, "month") : null;
    const aState: RpcRowState = localExpired ? "已过期" : aToday || aMonth ? "已采集" : "未统计";
    extraLocalOtherRows.push({
      ...emptyBase,
      id: "local:alchemy",
      name: "Alchemy (站点)",
      source: `${chains.join(" / ")} · 站点本地估算 (CU)`,
      provider: "alchemy",
      origin: "local",
      chain: "multi",
      unit: "次",
      state: aState,
      periodState: { today: aState, month: aState },
      quotaKind: "local_other",
      localCalls: { today: aToday?.calls ?? null, month: aMonth?.calls ?? null },
      accountingNote: "站点本地按方法 CU 估算，未接入上限，独立于三链自设 CU 预算",
      since: local.since,
      at: localFlushed,
      today: aToday
        ? {
            calls: aToday.calls,
            failures: aToday.failures,
            limited: aToday.limited,
            opens: null,
            estUnits: aToday.estUnits,
            estUnit: "CU",
          }
        : null,
      month: aMonth
        ? {
            calls: aMonth.calls,
            failures: aMonth.failures,
            limited: aMonth.limited,
            opens: null,
            estUnits: aMonth.estUnits,
            estUnit: "CU",
          }
        : null,
    });
  }

  const localCustomRows = localRows.filter((r) => r.provider === "custom");
  if (local && localCustomRows.length > 0) {
    const chains = [...new Set(localCustomRows.map((r) => formatChainName(r.chain)))];
    const cToday = localPeriods.today ? sumLocalTotals(localCustomRows, "today") : null;
    const cMonth = localPeriods.month ? sumLocalTotals(localCustomRows, "month") : null;
    const cState: RpcRowState = localExpired ? "已过期" : cToday || cMonth ? "已采集" : "未统计";
    extraLocalOtherRows.push({
      ...emptyBase,
      id: "local:custom",
      name: "自定义节点 (站点)",
      source: `${chains.join(" / ")} · 站点本地计量`,
      provider: "custom",
      origin: "local",
      chain: "multi",
      unit: "次",
      state: cState,
      periodState: { today: cState, month: cState },
      quotaKind: "local_other",
      localCalls: { today: cToday?.calls ?? null, month: cMonth?.calls ?? null },
      accountingNote: "未匹配已知提供商 host 的站点调用，无配置上限",
      since: local.since,
      at: localFlushed,
      today: cToday
        ? { calls: cToday.calls, failures: cToday.failures, limited: cToday.limited, opens: null }
        : null,
      month: cMonth
        ? { calls: cMonth.calls, failures: cMonth.failures, limited: cMonth.limited, opens: null }
        : null,
    });
  }

  const rows: RpcUsageRow[] = [
    blockpiRow,
    ...sharedBudgetRows,
    ankrRow,
    ...chainRows,
    ...extraPublicRows,
    ...extraLocalOtherRows,
    drpcRow,
  ];

  return {
    day,
    month,
    now,
    rows,
    sample: pi?.sample ?? null,
    plan: pi?.plan ?? null,
    grant: pi?.grant ?? null,
    ankrEstimate,
    scanBudget,
    leasePool: (leasePool ?? null) as RpcLeasePoolSnapshot | null,
    sampleExpired:
      !!pi?.sample && (now - pi.sample.checked >= 6 * hour || (pi.plan && pi.plan.expires <= now) === true),
    grantExpired: !!pi?.grant && pi.grant.until <= now + 15_000,
  };
}
export type RpcUsage = ReturnType<typeof readRpcUsage>;
