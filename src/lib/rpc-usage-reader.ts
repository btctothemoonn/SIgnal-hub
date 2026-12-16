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

function blockpi(root: string, now: number) {
  const file = join(root, "rpc-blockpi.json");
  if (statSync(file).size > 4096) return null;
  const p = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (!time(p.at) || p.at > now || !time(p.since) || p.since > p.at ||
    !count(p.today) || !count(p.month) || !count(p.spent) || p.today > p.month || p.month > p.spent) return null;
  const sample = time(p.checked) && p.checked <= p.at && count(p.remaining) && p.remaining <= 50_000_000
    ? { checked: p.checked, remaining: p.remaining } : null;
  const plan = sample && count(p.total) && p.total > 0 && p.total <= 50_000_000 && p.total >= sample.remaining
    && time(p.expires) && p.expires > sample.checked ? { total: p.total, expires: p.expires } : null;
  const grant = sample && count(p.ceiling) && p.ceiling <= 50_000_000 && time(p.until)
    ? { ceiling: p.ceiling, until: p.until, left: Math.max(0, p.ceiling - p.spent) } : null;
  return { at: p.at, since: date(p.since), today: p.today, month: p.month, sample, plan, grant };
}

const chains = ["bsc", "ethereum", "base"] as const;
function orca(root: string, now: number) {
  const db = new DatabaseSync(join(root, "market-alerts", "altcoin-probe.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    const row = db.prepare("SELECT json, updated_ms FROM onchain_scan_status WHERE k='status'").get();
    if (!row || typeof row.json !== "string" || !time(row.updated_ms) || row.updated_ms > now + 300_000) return null;
    const { usage, chains: modes } = JSON.parse(row.json) as OnchainStatus;
    if (!Array.isArray(modes) || usage.day !== date(row.updated_ms)) return null;
    const totals = validRpcTotals(usage.totals, row.updated_ms, usage.day) ? usage.totals : undefined;
    const readings = chains.map(chain => {
      if (!modes.some(m => m?.chain === chain && m.mode === "public")) return null;
      const t = totals?.[chain];
      if (t) return t.since ? t : null;
      const old = usage.byChain?.[chain];
      if (!count(old?.calls) || !count(old?.failures)) return null;
      return { since: usage.day, detailSince: null, lastSuccessMs: null, month: null,
        today: { calls: old.calls, failures: old.failures, limited: null, opens: null } };
    });
    return { at: row.updated_ms, readings };
  } finally {
    db.close();
  }
}

function optional<T>(read: () => T) {
  try { return read(); } catch { return null; }
}

function sources(root: string, now: number) {
  return { root, loaded: now, pi: optional(() => blockpi(root, now)), scan: optional(() => orca(root, now)) };
}
let cache: ReturnType<typeof sources> | undefined;

// Cache source reads only. Re-evaluate calendar and freshness boundaries on every GET.
export function readRpcUsage(now = Date.now(), root = getRuntimeStorageRoot()) {
  if (!cache || cache.root !== root || now < cache.loaded || now - cache.loaded >= 60_000) cache = sources(root, now);
  const { pi, scan } = cache;
  const day = date(now);
  const month = day.slice(0, 7);
  const periods = (at: number) => ({ today: date(at) === day, month: date(at).startsWith(month) });
  const metrics = (calls: number) => ({ calls, failures: null, limited: null, opens: null });
  const empty = { since: null, detailSince: null, at: null, today: null, month: null, lastSuccessMs: null };
  const rows = [
    { ...empty, name: "BlockPI", source: "香港 BTW · BSC", unit: "RU", since: pi?.since, at: pi?.at,
      state: !pi ? "未统计" : now - pi.at >= 15 * 60_000 ? "已过期" : "已采集",
      today: pi && periods(pi.at).today ? metrics(pi.today) : null,
      month: pi && periods(pi.at).month ? metrics(pi.month) : null },
    { ...empty, name: "Ankr", source: "香港 · BSC", state: "未接入", unit: "" },
    ...["BSC", "ETH", "Base"].map((name, i) => {
      const t = scan?.readings[i];
      return { name, source: "Orca 公共节点", unit: "次", since: t?.since, detailSince: t?.detailSince,
        at: scan?.at, lastSuccessMs: t?.lastSuccessMs,
        state: !scan || !t ? "未统计" : now - scan.at > ONCHAIN_STALE_MS ? "已过期" : "已采集",
        today: scan && t && periods(scan.at).today ? t.today : null,
        month: scan && t && periods(scan.at).month ? t.month : null };
    }),
    { ...empty, name: "dRPC", source: "备用节点", state: "未启用", unit: "" },
  ];
  return { day, month, now, rows, sample: pi?.sample ?? null, plan: pi?.plan ?? null, grant: pi?.grant ?? null,
    sampleExpired: !!pi?.sample && (now - pi.sample.checked >= 6 * hour || (pi.plan && pi.plan.expires <= now) === true),
    grantExpired: !!pi?.grant && pi.grant.until <= now + 15_000 };
}
export type RpcUsage = ReturnType<typeof readRpcUsage>;
