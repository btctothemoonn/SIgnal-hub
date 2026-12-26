// PM #107: is the 985 connection down? Written by the 985 worker, read by the owned reader, the health page and the
// watchdog. Used only with X_985_DETECT_ENABLED. All times are milliseconds since the machine started: nobody sets that
// clock, every process reads the same one, so changing the system time can neither start, end nor lengthen an outage.
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { SystemHealthItem } from "./system-health.ts";

const MINUTE = 60_000;
/** No byte for this long, heartbeats included, means the connection is dead. */
export const X_985_SILENT_MS = 3 * MINUTE;
/** An outage opens after this much time without a working connection within the last WINDOW_MS. */
const OPEN_MS = 3 * MINUTE;
const WINDOW_MS = 10 * MINUTE;
/** It ends once one connection has delivered bytes for this long. */
const STEADY_MS = 10 * MINUTE;
/** The worker saves every 15 s; after this long without a save it is stopped or stuck. */
const STALE_MS = 90_000;
const SCOPE = "985-outage";

export type HostTime = { boot: string; ms: number };
type Down = { from: number; to: number; ms: number };
/** `unseen`: another version ran for a while and the stream was back meanwhile, so the next outage is a new one. */
type Outage = { id: string; downMs: number; unseen?: boolean };
type OutageRecord = HostTime & {
  /** What the previous version's tables said at the last save. */
  marker: string;
  upSince: number | null;
  downFrom: number | null;
  /** Finished down periods within WINDOW_MS. `ms` leaves out time in which the worker itself was not running. */
  downs: Down[];
  outage: Outage | null;
};

let boot: string | undefined;
export function hostTime(): HostTime {
  try { boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { boot = ""; }
  return { boot, ms: Math.round(uptime() * 1000) };
}

/** Missing or damaged counts as "not known", never as an outage. */
function readRecord(db: DatabaseSync): OutageRecord | null {
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value);
  try {
    const record = JSON.parse(String(db.prepare("select detail from x_health where scope=?").get(SCOPE)?.detail)) as OutageRecord;
    return typeof record.boot === "string" && typeof record.marker === "string" && number(record.ms)
      && [record.upSince, record.downFrom].every(value => value === null || number(value))
      && Array.isArray(record.downs) && record.downs.every(down => number(down?.from) && number(down.to) && number(down.ms))
      && (record.outage === null || (typeof record.outage.id === "string" && number(record.outage.downMs))) ? record : null;
  } catch { return null; }
}

/** The down period still running. Once reconnected it stands still: either a byte confirms that end, or `lost` adds the rest. */
function runningDown(record: OutageRecord) {
  return record.downFrom === null ? 0 : Math.max(0, (record.upSince ?? record.ms) - record.downFrom);
}

/** updated_at stays fixed: x_health's newest time feeds the "X data is old" check, which this row must not hide. */
function writeRecord(db: DatabaseSync, record: OutageRecord) {
  db.prepare(`insert into x_health(scope,status,detail,updated_at) values(?,'internal',?,'1970-01-01T00:00:00.000Z')
    on conflict(scope) do update set detail=excluded.detail`).run(SCOPE, JSON.stringify(record));
}

/** Changes whenever the stream connects or drops, also when an older version or the switched-off worker records it. */
function streamMarker(db: DatabaseSync) {
  const read = (sql: string) => { try { return String(Object.values(db.prepare(sql).get() ?? {})[0] ?? ""); } catch { return ""; } };
  return `${read("select connected_since_at from x_985_stream where id=1")}|${read("select unavailable_since_at from x_985_failover_control where id=1")}`;
}

type MonitorOptions = {
  clock?: () => HostTime;
  /** Runs a write; must swallow its failure. The next save, at most 15 s later, writes the whole state again. */
  write?: (action: () => void) => void;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

/** Worker side. The caller first records each change in the previous version's tables, then here; at the start with tick(). */
export function create985Monitor(db: DatabaseSync, { clock = hostTime, write = action => action(), log = () => {} }: MonitorOptions = {}) {
  const start = clock();
  const before = readRecord(db);
  const state: OutageRecord = { ...start, marker: "", upSince: null, downFrom: start.ms, downs: [], outage: before?.outage ?? null };
  if (before) {
    const known = runningDown(before);
    const otherVersionRan = before.marker !== streamMarker(db);
    if (state.outage) {
      if (!state.outage.unseen) state.outage.downMs += known;
      if (otherVersionRan) state.outage.unseen = true;
    } else if (!otherVersionRan && before.boot === start.boot && before.ms <= start.ms) {
      // While this process was gone nothing was received either. That counts for the takeover, not for the alert.
      state.downs = [...before.downs, { from: before.downFrom ?? before.ms, to: start.ms, ms: known }];
    }
  }
  let lastByte = start.ms;
  // After a connection that went silent, "ready" alone does not prove that data flows again.
  let unproven = false;

  function endDown(to: number) {
    const from = state.downFrom!;
    if (state.outage && !state.outage.unseen) state.outage.downMs += to - from;
    else state.downs.push({ from, to, ms: to - from });
    state.downFrom = null;
  }
  function settle(now: number) {
    if (state.outage && state.upSince !== null && state.downFrom === null && lastByte - state.upSince >= STEADY_MS) {
      log("monitor985_outage_ended", { id: state.outage.id, downMs: state.outage.downMs });
      state.outage = null; state.downs = [];
    }
    state.downs = state.downs.filter(down => down.to > now - WINDOW_MS);
    if (state.outage && !state.outage.unseen) return;
    const within = (from: number, to: number) => to - Math.max(from, now - WINDOW_MS);
    const total = state.downs.reduce((sum, down) => sum + within(down.from, down.to), state.downFrom === null ? 0 : within(state.downFrom, now));
    if (total < OPEN_MS) return;
    state.outage = { id: `${state.boot.slice(0, 8)}-${now}`, downMs: state.downs.reduce((sum, down) => sum + down.ms, 0) };
    state.downs = [];
    log("monitor985_outage_started", { id: state.outage.id });
  }
  function save(now: number) {
    settle(now);
    state.ms = now;
    write(() => { state.marker = streamMarker(db); writeRecord(db, state); });
  }
  return {
    ready() {
      const now = clock().ms;
      lastByte = now;
      if (state.upSince !== null) return;
      state.upSince = now;
      if (!unproven) endDown(now);
      save(now);
    },
    bytes() {
      lastByte = clock().ms;
      if (state.upSince !== null && state.downFrom !== null && lastByte - state.upSince >= 1_000) { endDown(state.upSince); unproven = false; }
    },
    /** `silent`: given up because no byte came, so it was down since the last one. */
    lost(silent = false) {
      const now = clock().ms;
      if (state.upSince !== null) {
        state.downFrom ??= silent ? lastByte : now;
        state.upSince = null;
        unproven ||= silent;
      }
      save(now);
    },
    tick() { save(clock().ms); },
  };
}

/** What the record says now, or null when it cannot tell (no record, an older worker, a reboot): the previous rules apply then. */
export function get985Outage(db: DatabaseSync, clock: () => HostTime = hostTime) {
  const record = readRecord(db);
  const now = clock();
  if (!record || record.boot !== now.boot || now.ms < record.ms) return null;
  const stale = now.ms - record.ms >= STALE_MS;
  if (stale && record.marker !== streamMarker(db)) return null;
  const outage = record.outage;
  const open = outage !== null && !outage.unseen;
  return { stale, up: record.upSince !== null, outageId: outage?.id ?? null,
    active: open || (stale && now.ms - (record.downFrom ?? record.ms) >= OPEN_MS),
    downMs: open ? outage.downMs + runningDown(record) : 0 };
}

/** One line on the health page. Without meta (state not known) the watchdog changes nothing; a stopped worker is the service item's to report. */
export function x985HealthItem(db: DatabaseSync, clock?: () => HostTime): SystemHealthItem {
  const now = get985Outage(db, clock);
  const item = { id: "x-985", label: "985 连接", updatedAt: null, stale: false };
  if (!now || now.stale) return { ...item, status: "unknown", detail: "状态未知，采集进程没有上报" };
  const minutes = Math.floor(now.downMs / MINUTE);
  const [status, detail] = now.active
    ? now.up ? ["warning", `已重连，稳定 10 分钟后算恢复（累计断开 ${minutes} 分钟）`] as const : ["error", `已断开 ${minutes} 分钟`] as const
    : ["ok", now.up ? "连接正常" : "正在连接"] as const;
  return { ...item, status, detail, meta: { outageId: now.outageId, downMs: now.downMs } };
}
