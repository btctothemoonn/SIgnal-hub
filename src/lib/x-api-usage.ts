import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getXPipelineConfig } from "./x-pipeline-config.ts";

type EnvLike = Record<string, string | undefined>;

export type XApiUsageKind = "tweet_by_id" | "user_tweets";

export type XApiUsageSnapshot = {
  dateKey: string;
  timeZone: string;
  limit: number | null;
  pointsUsed: number;
  remaining: number | null;
  authorized: boolean;
  blocked: boolean;
  updatedAt: string | null;
  authorizedAt: string | null;
};

export type XApiUsageReservation = {
  allowed: boolean;
  kind: XApiUsageKind;
  points: number;
  snapshot: XApiUsageSnapshot;
  reason: string | null;
};

type DbRow = Record<string, unknown>;

const INVALID_LIMIT_FALLBACK = 500;
const DEFAULT_TIME_ZONE = "Asia/Shanghai";

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function boolValue(value: unknown): boolean {
  return value === 1 || value === true || value === "1";
}

function numberValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nowIso(now = new Date()): string {
  return now.toISOString();
}

export function getXApiUsageTimeZone(env: EnvLike = process.env): string {
  return env.X_API_USAGE_TIME_ZONE?.trim() || DEFAULT_TIME_ZONE;
}

export function getXApiDailyPointLimit(env: EnvLike = process.env): number | null {
  const raw = env.X_DAILY_POINT_LIMIT?.trim();
  if (!raw) return null;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit >= 0 ? limit : INVALID_LIMIT_FALLBACK;
}

export function getXApiPointCost(
  kind: XApiUsageKind,
  env: EnvLike = process.env,
): number {
  if (kind === "user_tweets") {
    return positiveInt(env.X_USER_TWEETS_POINTS, 3);
  }
  return positiveInt(env.X_TWEET_BY_ID_POINTS, 1);
}

export function getXApiUsageDateKey(
  now = new Date(),
  env: EnvLike = process.env,
): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: getXApiUsageTimeZone(env),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function openXApiUsageDb(path = getXPipelineConfig().dbPath): DatabaseSync {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("pragma busy_timeout = 5000");
  db.exec("pragma journal_mode = wal");
  db.exec("pragma synchronous = normal");
  initXApiUsageDb(db);
  return db;
}

export function initXApiUsageDb(db: DatabaseSync) {
  db.exec(`
    create table if not exists x_api_usage_daily (
      date_key text primary key,
      time_zone text not null,
      points_used integer not null default 0,
      authorized integer not null default 0,
      authorized_at text,
      updated_at text not null
    );

    create table if not exists x_api_usage_events (
      id integer primary key autoincrement,
      date_key text not null,
      kind text not null,
      points integer not null,
      status text not null,
      detail text not null default '',
      created_at text not null
    );
  `);
}

function ensureDailyRow(
  db: DatabaseSync,
  dateKey: string,
  timeZone: string,
  now: Date,
) {
  db.prepare(
    `
    insert into x_api_usage_daily(date_key, time_zone, points_used, authorized, authorized_at, updated_at)
    values (?, ?, 0, 0, null, ?)
    on conflict(date_key) do nothing
  `,
  ).run(dateKey, timeZone, nowIso(now));
}

function readDailySnapshot(db: DatabaseSync, dateKey: string, env: EnvLike): XApiUsageSnapshot {
  const row = db.prepare("select * from x_api_usage_daily where date_key = ?").get(dateKey) as DbRow;
  const limit = getXApiDailyPointLimit(env);
  const pointsUsed = numberValue(row.points_used);
  const authorized = boolValue(row.authorized);
  return {
    dateKey: String(row.date_key || ""),
    timeZone: String(row.time_zone || getXApiUsageTimeZone(env)),
    limit,
    pointsUsed,
    remaining: limit === null ? null : Math.max(0, limit - pointsUsed),
    authorized,
    blocked: limit !== null && !authorized && pointsUsed >= limit,
    updatedAt: nullableString(row.updated_at),
    authorizedAt: nullableString(row.authorized_at),
  };
}

export function getXApiUsageSnapshot({
  db,
  env = process.env,
  now = new Date(),
}: {
  db?: DatabaseSync;
  env?: EnvLike;
  now?: Date;
} = {}): XApiUsageSnapshot {
  const ownedDb = db ?? openXApiUsageDb();
  try {
    if (db) initXApiUsageDb(db);
    const dateKey = getXApiUsageDateKey(now, env);
    const timeZone = getXApiUsageTimeZone(env);
    ensureDailyRow(ownedDb, dateKey, timeZone, now);
    return readDailySnapshot(ownedDb, dateKey, env);
  } finally {
    if (!db) ownedDb.close();
  }
}

export function authorizeXApiUsageToday({
  db,
  env = process.env,
  now = new Date(),
}: {
  db?: DatabaseSync;
  env?: EnvLike;
  now?: Date;
} = {}): XApiUsageSnapshot {
  const ownedDb = db ?? openXApiUsageDb();
  try {
    if (db) initXApiUsageDb(db);
    const dateKey = getXApiUsageDateKey(now, env);
    const timeZone = getXApiUsageTimeZone(env);
    ensureDailyRow(ownedDb, dateKey, timeZone, now);
    const at = nowIso(now);
    ownedDb
      .prepare(
        `
        update x_api_usage_daily
        set authorized = 1, authorized_at = ?, updated_at = ?
        where date_key = ?
      `,
      )
      .run(at, at, dateKey);
    return readDailySnapshot(ownedDb, dateKey, env);
  } finally {
    if (!db) ownedDb.close();
  }
}

export function reserveXApiPoints({
  db,
  env = process.env,
  now = new Date(),
  kind,
  points = getXApiPointCost(kind, env),
  detail = "",
  dailyRequestLimit,
}: {
  db?: DatabaseSync;
  env?: EnvLike;
  now?: Date;
  kind: XApiUsageKind;
  points?: number;
  detail?: string;
  // A capped operation has a separate daily count by (kind, detail), and a hard point ceiling.
  dailyRequestLimit?: number;
}): XApiUsageReservation {
  const ownedDb = db ?? openXApiUsageDb();
  let reservationStarted = false;
  try {
    if (db) initXApiUsageDb(db);
    ownedDb.exec("savepoint x_api_reserve");
    reservationStarted = true;
    const dateKey = getXApiUsageDateKey(now, env);
    const timeZone = getXApiUsageTimeZone(env);
    ensureDailyRow(ownedDb, dateKey, timeZone, now);
    const current = readDailySnapshot(ownedDb, dateKey, env);

    let reason: string | null = null;
    if (current.limit !== null && current.pointsUsed + points > current.limit && (!current.authorized || dailyRequestLimit !== undefined)) {
      reason = `daily X API point limit reached (${current.pointsUsed}/${current.limit})`;
    } else if (dailyRequestLimit !== undefined) {
      const row = ownedDb.prepare(`
        select count(*) as count from x_api_usage_events
        where date_key = ? and kind = ? and detail = ? and status = 'reserved'
      `).get(dateKey, kind, detail);
      const used = Number(row?.count);
      if (used >= dailyRequestLimit) reason = `daily request limit reached (${used}/${dailyRequestLimit})`;
    }
    if (reason) {
      ownedDb.exec("release x_api_reserve");
      return {
        allowed: false,
        kind,
        points,
        snapshot: current,
        reason,
      };
    }

    const at = nowIso(now);
    ownedDb
      .prepare(
        `
        update x_api_usage_daily
        set points_used = points_used + ?, updated_at = ?
        where date_key = ?
      `,
      )
      .run(points, at, dateKey);
    ownedDb
      .prepare(
        `
        insert into x_api_usage_events(date_key, kind, points, status, detail, created_at)
        values (?, ?, ?, 'reserved', ?, ?)
      `,
      )
      .run(dateKey, kind, points, detail, at);

    const snapshot = readDailySnapshot(ownedDb, dateKey, env);
    ownedDb.exec("release x_api_reserve");
    return {
      allowed: true,
      kind,
      points,
      snapshot,
      reason: null,
    };
  } catch (error) {
    if (reservationStarted) ownedDb.exec("rollback to x_api_reserve; release x_api_reserve");
    throw error;
  } finally {
    if (!db) ownedDb.close();
  }
}
