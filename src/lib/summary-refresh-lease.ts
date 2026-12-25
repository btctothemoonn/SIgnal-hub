import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Both web slots and the prewarm worker generate summaries. One row per summary, in the summary database itself, says
// who is generating it and when the last run started, so they never pay for the same summary twice.

/** Runs of the same summary start at least this far apart unless somebody forces one or nothing usable is stored. */
export const SUMMARY_REFRESH_GAP_MS = 5 * 60_000;
// A running generation renews its lease, so its length does not matter; a killed process frees it after this long.
const LEASE_TTL_MS = 90_000;
const HEARTBEAT_MS = 20_000;
// node:sqlite blocks the whole process while it waits for a lock.
const LOCK_WAIT_MS = 250;

export type SummaryRefreshClaim =
  | { state: "claimed"; owner: string }
  /** Another run is alive / ended less than the gap ago / the database could not be written right now. */
  | { state: "running" | "recent" | "unavailable" };

type Db = DatabaseSync;

function withShortWait<T>(db: Db, run: () => T): T {
  db.exec(`pragma busy_timeout = ${LOCK_WAIT_MS}`);
  try { return run(); } finally { db.exec("pragma busy_timeout = 5000"); }
}

function blockedBy(db: Db, key: string, now: number, gap: boolean): "running" | "recent" | null {
  const row = db.prepare("select started_at, expires_at from alpha_summary_refresh_leases where scope_key = ?").get(key);
  if (!row) return null;
  // The end of a lease is wall-clock time; it never lies further ahead than one TTL unless the clock was set back.
  const left = Number(row.expires_at) - Date.now();
  if (left > 0 && left <= LEASE_TTL_MS) return "running";
  return gap && Math.abs(now - Number(row.started_at)) < SUMMARY_REFRESH_GAP_MS ? "recent" : null;
}

/** Atomically takes the right to generate one summary. `force` takes it from whoever holds it. */
export function claimSummaryRefresh(db: Db, key: string, { now, gap, force = false }: {
  now: number; gap: boolean; force?: boolean;
}): SummaryRefreshClaim {
  try {
    return withShortWait(db, () => {
      if (!db.prepare("select 1 from sqlite_master where name = 'alpha_summary_refresh_leases'").get()) {
        db.exec(`create table if not exists alpha_summary_refresh_leases (
          scope_key text primary key, owner text not null, started_at integer not null, expires_at integer not null
        )`);
      }
      // Most reads end here without taking the write lock.
      const early = force ? null : blockedBy(db, key, now, gap);
      if (early) return { state: early };
      db.exec("begin immediate");
      try {
        const blocked = force ? null : blockedBy(db, key, now, gap);
        const owner = randomUUID();
        if (!blocked) {
          db.prepare(`insert into alpha_summary_refresh_leases(scope_key, owner, started_at, expires_at) values (?, ?, ?, ?)
            on conflict(scope_key) do update set owner = excluded.owner, started_at = excluded.started_at,
              expires_at = excluded.expires_at`).run(key, owner, now, Date.now() + LEASE_TTL_MS);
        }
        db.exec("commit");
        return blocked ? { state: blocked } : { state: "claimed", owner };
      } catch (error) {
        try { db.exec("rollback"); } catch {}
        throw error;
      }
    });
  } catch (error) {
    console.warn("Summary refresh lease unavailable", error instanceof Error ? error.message : error);
    return { state: "unavailable" };
  }
}

function setLeaseEnd(db: Db, key: string, owner: string, expiresAt: number) {
  try {
    return withShortWait(db, () => Number(db.prepare(
      "update alpha_summary_refresh_leases set expires_at = ? where scope_key = ? and owner = ?",
    ).run(expiresAt, key, owner).changes) > 0);
  } catch { return null; }
}

/** False only when somebody else has taken the lease since; a locked database is not a loss. */
export function renewSummaryRefresh(db: Db, key: string, owner: string) {
  return setLeaseEnd(db, key, owner, Date.now() + LEASE_TTL_MS) !== false;
}

/** Ends the run but keeps its start time for the gap. */
export function endSummaryRefresh(db: Db, key: string, owner: string) {
  setLeaseEnd(db, key, owner, 0);
}

/** Keeps the lease while `run` works and ends it afterwards, whatever the outcome. */
export async function holdSummaryRefresh<T>(db: Db, key: string, owner: string, run: () => Promise<T>): Promise<T> {
  const heartbeat = setInterval(() => renewSummaryRefresh(db, key, owner), HEARTBEAT_MS);
  heartbeat.unref();
  try { return await run(); } finally {
    clearInterval(heartbeat);
    endSummaryRefresh(db, key, owner);
  }
}
