import type { DatabaseSync } from "node:sqlite";
import { classifyHkRound, type HkRoundKind } from "./x-mutual-backup.ts";

// PM #100: the long-running worker keeps its start-to-start schedule across restarts, so a restart never
// starts an extra round. Only the worker's daemon mode writes here; --once and --doctor never touch it.
// Times are ISO strings. The web only reads this table (read-only database, never creates it).
/** Outcome of a finished round, as PM #98 classifies it: ok, rate_limit, stopped or fail. */
export type XOwnedReaderRoundKind = HkRoundKind;
const KINDS = new Set<string>(["ok", "rate_limit", "stopped", "fail"]);
export type XOwnedReaderSchedule = {
  lastStartedAt: string | null; lastFinishedAt: string | null; lastStatus: string | null; lastKind: XOwnedReaderRoundKind | null;
  processStartedAt: string | null; nextStartAt: string | null; interruptedAt: string | null; intervalMs: number | null;
};
export type XOwnedReaderScheduleRestore = {
  /** Start of the previous round to schedule from (never later than now); null runs at once. */
  lastStartedAt: number | null;
  source: "saved" | "derived" | "future" | "none";
  /** Start of a round the restart cut off, if any. */
  interruptedAt: string | null;
};

/** A saved time up to this far ahead of the clock is treated as now (small clock steps). */
const FUTURE_TOLERANCE_MS = 60_000;
/** An author attempt this much newer than the saved start belongs to a round this table did not record. */
const OUTSIDE_ROUND_MS = 60_000;
type Column = "last_started_at"|"last_finished_at"|"last_status"|"last_kind"|"process_started_at"|"next_start_at"|"interrupted_at"|"interval_ms";

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}
function ensureTable(db: DatabaseSync) {
  db.exec(`create table if not exists x_owned_reader_schedule (
    id integer primary key check(id=1), last_started_at text, last_finished_at text, last_status text,
    process_started_at text, next_start_at text, interrupted_at text, last_kind text, interval_ms integer, updated_at text not null
  )`);
  const columns = new Set(db.prepare("pragma table_info(x_owned_reader_schedule)").all().map(row => String(row.name)));
  for (const [name, type] of [["last_kind", "text"], ["interval_ms", "integer"]]) if (!columns.has(name)) db.exec(`alter table x_owned_reader_schedule add column ${name} ${type}`);
}
function update(db: DatabaseSync, nowMs: number, fields: Partial<Record<Column, string | number | null>>) {
  ensureTable(db);
  const names = Object.keys(fields);
  const updatedAt = new Date(nowMs).toISOString();
  db.prepare(`insert into x_owned_reader_schedule(id,${names.join(",")},updated_at) values(1,${names.map(() => "?").join(",")},?)
    on conflict(id) do update set ${names.map(name => `${name}=excluded.${name}`).join(",")},updated_at=excluded.updated_at`)
    .run(...names.map(name => fields[name as keyof typeof fields] ?? null), updatedAt);
}
const ms = (value: unknown) => typeof value === "string" ? Date.parse(value) : Number.NaN;
const text = (value: unknown) => typeof value === "string" && value ? value : null;

export function readXOwnedReaderSchedule(db: DatabaseSync): XOwnedReaderSchedule | null {
  if (!tableExists(db, "x_owned_reader_schedule")) return null;
  const row = db.prepare("select * from x_owned_reader_schedule where id=1").get() as Record<string, unknown> | undefined;
  if (!row) return null;
  const interval = Number(row.interval_ms);
  return { lastStartedAt: text(row.last_started_at), lastFinishedAt: text(row.last_finished_at), lastStatus: text(row.last_status),
    lastKind: KINDS.has(row.last_kind as string) ? row.last_kind as XOwnedReaderRoundKind : null,
    processStartedAt: text(row.process_started_at), nextStartAt: text(row.next_start_at), interruptedAt: text(row.interrupted_at),
    intervalMs: Number.isSafeInteger(interval) && interval > 0 ? interval : null };
}

/**
 * Result of the last round run by code that kept no schedule (first deploy of this code, or a rollback in between),
 * read from the owned-reader health row that every round writes at its end. Unknown is null, never "ok".
 */
function kindFromHealth(db: DatabaseSync, startMs: number): XOwnedReaderRoundKind | null {
  if (!tableExists(db, "x_health")) return null;
  const row = db.prepare("select status, detail from x_health where scope='owned-reader'").get() as { status: unknown; detail: unknown } | undefined;
  const detail = typeof row?.detail === "string" ? row.detail : null;
  if (row?.status === "live") return "ok";
  if (row?.status === "paused") return classifyHkRound({ status: "paused", reason: detail, nextRetryAt: "unknown" });
  if (row?.status === "error") {
    // An incomplete round writes "<completed>/<attempted> posts-and-quotes checks complete; ..." as its detail.
    const completed = /^(\d+)\/\d+ posts-and-quotes checks complete/.exec(detail || "");
    return completed && Number(completed[1]) > 0 ? "ok" : "fail";
  }
  if (row?.status === "connecting" && tableExists(db, "x_owned_reader_state")) {
    // That round was cut off: it counts as working only if it already finished some authors.
    const done = db.prepare("select 1 from x_owned_reader_state where status='complete' and last_successful_check_at>=? limit 1").get(new Date(startMs).toISOString());
    return done ? "ok" : null;
  }
  return null;
}

/**
 * Called once when the daemon starts. The previous start is the saved one; a per-author attempt more than a minute
 * newer means a round ran without this table (first deploy of this code, or old code after a rollback) and wins.
 * Corrupt values are ignored. If every value is in the future (clock moved back or bad data) the round waits one
 * interval from now: never forever, never at once. Nothing usable (first install) runs at once.
 */
export function restoreXOwnedReaderSchedule(db: DatabaseSync, nowMs: number, intervalMs: number | null = null): XOwnedReaderScheduleRestore {
  ensureTable(db);
  const saved = readXOwnedReaderSchedule(db);
  const savedMs = ms(saved?.lastStartedAt);
  const savedOk = Number.isFinite(savedMs) && savedMs <= nowMs + FUTURE_TOLERANCE_MS;
  let anyValue = Number.isFinite(savedMs);
  let derivedMs = -Infinity;
  let connectingSince: number | null = null;
  if (tableExists(db, "x_owned_reader_state")) {
    for (const row of db.prepare("select last_attempt_at, status from x_owned_reader_state where last_attempt_at is not null").all() as { last_attempt_at: unknown; status: unknown }[]) {
      const at = ms(row.last_attempt_at);
      if (!Number.isFinite(at)) continue;
      anyValue = true;
      if (at > nowMs + FUTURE_TOLERANCE_MS) continue;
      derivedMs = Math.max(derivedMs, at);
      // A finished round never leaves an author "connecting": such rows mean the round was cut off.
      if (row.status === "connecting") connectingSince = Math.max(connectingSince ?? -Infinity, at);
    }
  }
  const outside = Number.isFinite(derivedMs) && (!savedOk || derivedMs > savedMs + OUTSIDE_ROUND_MS);
  const source = outside ? "derived" : savedOk ? "saved" : anyValue ? "future" : "none";
  const startMs = source === "derived" ? derivedMs : source === "saved" ? savedMs : null;
  const lastStartedAt = startMs !== null ? Math.min(startMs, nowMs) : source === "future" ? nowMs : null;

  const finishedMs = ms(saved?.lastFinishedAt);
  let interruptedAt: string | null = null;
  if (source === "saved" && !(finishedMs >= savedMs)) interruptedAt = saved!.lastStartedAt;
  // Only "connecting" rows left by that newest round count; an older mark in this table is not revived.
  else if (source === "derived" && connectingSince !== null && connectingSince >= derivedMs - OUTSIDE_ROUND_MS) interruptedAt = new Date(connectingSince).toISOString();
  // Authors the cut-off round never finished stay "connecting" with the window that round opened itself
  // (pending_through_at equal to its attempt time). Drop that window so the next scheduled round reads them through
  // its own start instead of stopping at the cut-off. An older backlog window (pending before the attempt) is kept.
  if (interruptedAt && tableExists(db, "x_owned_reader_state")) {
    db.prepare("update x_owned_reader_state set pending_through_at=null where status='connecting' and pending_through_at=last_attempt_at").run();
  }
  const fields: Parameters<typeof update>[2] = { process_started_at: new Date(nowMs).toISOString(), next_start_at: null, interrupted_at: interruptedAt,
    ...(intervalMs !== null && intervalMs > 0 ? { interval_ms: intervalMs } : {}) };
  if (lastStartedAt !== null && source !== "saved") {
    // Save a start this table did not see, so the record the web and deploy readiness read matches the schedule this
    // process follows. Never move a saved finish time backwards; an interrupted round has no finish of its own.
    const startAt = new Date(lastStartedAt).toISOString();
    const keepFinish = Number.isFinite(finishedMs) && finishedMs >= lastStartedAt ? saved!.lastFinishedAt : startAt;
    Object.assign(fields, { last_started_at: startAt, last_finished_at: interruptedAt ? (finishedMs < lastStartedAt ? saved!.lastFinishedAt : null) : keepFinish });
    if (source === "derived") Object.assign(fields, { last_status: null, last_kind: kindFromHealth(db, lastStartedAt) });
  }
  update(db, nowMs, fields);
  return { lastStartedAt, source, interruptedAt };
}

export function recordXOwnedReaderRoundStart(db: DatabaseSync, startedMs: number) {
  update(db, startedMs, { last_started_at: new Date(startedMs).toISOString() });
}
export function recordXOwnedReaderRoundEnd(db: DatabaseSync, endedMs: number, status: string | null, kind: XOwnedReaderRoundKind | null = null) {
  update(db, endedMs, { last_finished_at: new Date(endedMs).toISOString(), last_status: status, last_kind: kind });
}
export function recordXOwnedReaderNextStart(db: DatabaseSync, nextStartMs: number | null, nowMs = Date.now()) {
  update(db, nowMs, { next_start_at: nextStartMs === null ? null : new Date(nextStartMs).toISOString() });
}
