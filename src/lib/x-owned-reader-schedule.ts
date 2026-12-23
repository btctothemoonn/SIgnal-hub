import type { DatabaseSync } from "node:sqlite";

// PM #100: the long-running worker keeps its start-to-start schedule across restarts, so a restart never
// starts an extra round. Only the worker's daemon mode writes here; --once and --doctor never touch it.
// Times are ISO strings. The web only reads this table (read-only database, never creates it).
export type XOwnedReaderSchedule = {
  lastStartedAt: string | null; lastFinishedAt: string | null; lastStatus: string | null;
  processStartedAt: string | null; nextStartAt: string | null; interruptedAt: string | null;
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

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}
function ensureTable(db: DatabaseSync) {
  db.exec(`create table if not exists x_owned_reader_schedule (
    id integer primary key check(id=1), last_started_at text, last_finished_at text, last_status text,
    process_started_at text, next_start_at text, interrupted_at text, updated_at text not null
  )`);
}
function update(db: DatabaseSync, nowMs: number, fields: Partial<Record<"last_started_at"|"last_finished_at"|"last_status"|"process_started_at"|"next_start_at"|"interrupted_at", string | null>>) {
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
  return { lastStartedAt: text(row.last_started_at), lastFinishedAt: text(row.last_finished_at), lastStatus: text(row.last_status),
    processStartedAt: text(row.process_started_at), nextStartAt: text(row.next_start_at), interruptedAt: text(row.interrupted_at) };
}

/**
 * Called once when the daemon starts. The previous start is the later of the saved one and the newest per-author
 * attempt (every round stamps its authors at start; this also covers the first deploy of this code). Corrupt
 * values are ignored. If every value is in the future (clock moved back or bad data) the round waits one
 * interval from now: never forever, never at once. Nothing usable (first install) runs at once.
 */
export function restoreXOwnedReaderSchedule(db: DatabaseSync, nowMs: number): XOwnedReaderScheduleRestore {
  ensureTable(db);
  const saved = readXOwnedReaderSchedule(db);
  const candidates: { at: number; source: "saved" | "derived" }[] = [];
  const savedMs = ms(saved?.lastStartedAt);
  if (Number.isFinite(savedMs)) candidates.push({ at: savedMs, source: "saved" });
  let connectingSince: number | null = null;
  if (tableExists(db, "x_owned_reader_state")) {
    for (const row of db.prepare("select last_attempt_at, status from x_owned_reader_state where last_attempt_at is not null").all() as { last_attempt_at: unknown; status: unknown }[]) {
      const at = ms(row.last_attempt_at);
      if (!Number.isFinite(at)) continue;
      candidates.push({ at, source: "derived" });
      // A finished round never leaves an author "connecting": such rows mean the round was cut off.
      if (row.status === "connecting" && at <= nowMs + FUTURE_TOLERANCE_MS) connectingSince = Math.max(connectingSince ?? -Infinity, at);
    }
  }
  const usable = candidates.filter(item => item.at <= nowMs + FUTURE_TOLERANCE_MS).sort((a, b) => b.at - a.at || (a.source === "saved" ? -1 : 1));
  const best = usable[0];
  const lastStartedAt = best ? Math.min(best.at, nowMs) : candidates.length ? nowMs : null;
  const source = best ? best.source : candidates.length ? "future" : "none";

  let interruptedAt: string | null = null;
  const finishedMs = ms(saved?.lastFinishedAt);
  if (saved?.lastStartedAt && Number.isFinite(savedMs) && savedMs <= nowMs + FUTURE_TOLERANCE_MS && !(finishedMs >= savedMs)) interruptedAt = saved.lastStartedAt;
  else if (connectingSince !== null && !(finishedMs >= connectingSince)) interruptedAt = new Date(connectingSince).toISOString();
  // Authors the cut-off round never finished stay "connecting" with the window that round opened itself
  // (pending_through_at equal to its attempt time). Drop that window so the next scheduled round reads them through
  // its own start instead of stopping at the cut-off. An older backlog window (pending before the attempt) is kept.
  if (interruptedAt && tableExists(db, "x_owned_reader_state")) {
    db.prepare("update x_owned_reader_state set pending_through_at=null where status='connecting' and pending_through_at=last_attempt_at").run();
  }
  // Save a start that did not come from this table (first deploy of this code, or a later --once run), so the
  // record the web and deploy readiness read matches the schedule this process follows.
  const derivedStart = lastStartedAt !== null && source !== "saved" ? new Date(lastStartedAt).toISOString() : null;
  update(db, nowMs, {
    process_started_at: new Date(nowMs).toISOString(), next_start_at: null, interrupted_at: interruptedAt,
    ...(derivedStart ? { last_started_at: derivedStart, ...(interruptedAt ? {} : { last_finished_at: derivedStart }) } : {}),
  });
  return { lastStartedAt, source, interruptedAt };
}

export function recordXOwnedReaderRoundStart(db: DatabaseSync, startedMs: number) {
  update(db, startedMs, { last_started_at: new Date(startedMs).toISOString() });
}
export function recordXOwnedReaderRoundEnd(db: DatabaseSync, endedMs: number, status: string | null) {
  update(db, endedMs, { last_finished_at: new Date(endedMs).toISOString(), last_status: status });
}
export function recordXOwnedReaderNextStart(db: DatabaseSync, nextStartMs: number | null, nowMs = Date.now()) {
  update(db, nowMs, { next_start_at: nextStartMs === null ? null : new Date(nextStartMs).toISOString() });
}
