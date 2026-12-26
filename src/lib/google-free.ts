import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { GEMINI_BASE_URL } from "./dedicated-ai.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";

type Env = Record<string, string | undefined>;
export const GOOGLE_MODELS = {
  x: "gemma-4-31b-it",
  telegram: "gemma-4-26b-a4b-it",
  news: "gemini-3.1-flash-lite",
  summary: "gemini-3.5-flash-lite",
  brief: "gemini-3.8-flash",
} as const;

export function freeRouting(env: Env, baseUrl: string) {
  return env.GOOGLE_AI_FREE_ROUTING === "true" && baseUrl === GEMINI_BASE_URL;
}

/** Gemma as translation fallback, off by default (docs/translation-health.md). */
export function gemmaFallback(env: Env) {
  return env.GOOGLE_AI_GEMMA_FALLBACK?.trim().toLowerCase() === "true";
}

// Leave headroom for calls outside Signal Hub. Each model has a separate budget.
const gemma = { rpm: 24, tpm: 15_000, daily: 13_800 };
const lite = { rpm: 12, tpm: 240_000, daily: 480 };
const limits = new Map<string, typeof lite>([
  [GOOGLE_MODELS.x, gemma], [GOOGLE_MODELS.telegram, gemma],
  [GOOGLE_MODELS.news, lite], [GOOGLE_MODELS.summary, lite],
  [GOOGLE_MODELS.brief, { rpm: 4, tpm: 240_000, daily: 18 }],
]);

// Outages, 404s, per-minute 429s, network errors and timeouts pause a model for
// at least a minute, doubling on consecutive failures, but never longer than this.
// Daily-quota 429s are not capped: they stop the model until Pacific midnight.
export const DEFAULT_PAUSE_CAP_MS = 10 * 60_000;
const MIN_PAUSE_MS = 60_000;
// 3.1 Flash-Lite serves news coin identification and translations. Translations
// leave this many daily calls (pro-rated over the rest of the Pacific day) to news.
export const DEFAULT_NEWS_RESERVE = 60;
// The homepage summary may switch to 3.1 Flash-Lite when its own model is unavailable:
// at most this many calls per Pacific day, inside the same news reserve as translations.
export const DEFAULT_SUMMARY_BACKUP_DAILY = 40;
// A summary prompt is hundreds of times longer than a headline. Leave this many tokens
// per minute of the shared model to news and translations.
const SUMMARY_BACKUP_TPM_HEADROOM = 40_000;
// The pro-rated share never drops below this many calls before midnight.
const NEWS_RESERVE_FLOOR = 5;
// No caller queues longer than one token window.
export const MAX_QUEUE_MS = 65_000;

function nonNegativeInt(raw: string | undefined, fallback: number) {
  const value = Number(raw?.trim());
  return Number.isSafeInteger(value) && value >= 0 && raw?.trim() ? value : fallback;
}
export function pauseCapMs(env: Env) {
  return nonNegativeInt(env.GOOGLE_AI_PAUSE_CAP_MS, DEFAULT_PAUSE_CAP_MS);
}
export function newsReserve(env: Env) {
  return nonNegativeInt(env.GOOGLE_AI_NEWS_RESERVE, DEFAULT_NEWS_RESERVE);
}
export function summaryBackupDaily(env: Env) {
  return nonNegativeInt(env.GOOGLE_AI_SUMMARY_BACKUP_DAILY, DEFAULT_SUMMARY_BACKUP_DAILY);
}

const pacific = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });
const pacificClock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hourCycle: "h23",
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });

function pacificOffset(at: number) {
  const p = Object.fromEntries(pacificClock.formatToParts(at).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
}

/** The next midnight in America/Los_Angeles, when Google resets daily quotas. */
export function nextPacificMidnight(now = Date.now()) {
  const [y, m, d] = pacific.format(now).split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d + 1);
  const guess = wall - pacificOffset(now);
  return wall - pacificOffset(guess);
}

export type GoogleCapacityReason =
  "paused" | "daily" | "reserved" | "backup_limit" | "busy" | "too_large" | "unknown_model";

export class GoogleCapacityError extends Error {
  readonly retryAfterMs: number;
  readonly reason: GoogleCapacityReason;
  readonly until: number;
  constructor(retryAfterMs: number, reason: GoogleCapacityReason = "busy", now = Date.now()) {
    super("Google model temporarily unavailable");
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
    this.until = now + retryAfterMs;
  }
}

// Gemini tokenizers average about four Latin characters per token and at most
// one token per CJK character. Count ASCII at three characters per token and
// every other code point as a full token so the reservation stays conservative
// without treating UTF-8 bytes as tokens (CJK is three bytes per character).
export function estimateTokens(text: string) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 0x80) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3) + other;
}

// All workers use one project. Never persist prompts or credentials here.
function transaction<T>(env: Env, fn: (db: DatabaseSync) => T) {
  const path = getRuntimeDataPath(env, "google-free.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // Columns of `budget` stay fixed so older and newer releases can share the file.
    // Older releases ignore `summary_backup`.
    db.exec(`PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS budget(model TEXT PRIMARY KEY, day TEXT, calls INTEGER, blocked INTEGER);
      CREATE TABLE IF NOT EXISTS recent(model TEXT, at INTEGER, tokens INTEGER, PRIMARY KEY(model,at));
      CREATE TABLE IF NOT EXISTS strikes(model TEXT PRIMARY KEY, failures INTEGER);
      CREATE TABLE IF NOT EXISTS summary_backup(day TEXT PRIMARY KEY, calls INTEGER);
      BEGIN IMMEDIATE`);
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

type Purpose = "default" | "translation" | "summary_backup";

/** Throws when the model may not be called at all right now; per-minute limits are separate. */
function assertDailyCapacity(db: DatabaseSync, env: Env, model: string, now: number, purpose: Purpose) {
  const day = pacific.format(now);
  db.prepare(`INSERT INTO budget VALUES(?,?,0,0) ON CONFLICT(model) DO UPDATE
    SET day=excluded.day, calls=0 WHERE day<>excluded.day`).run(model, day);
  const row = db.prepare("SELECT calls,blocked FROM budget WHERE model=?").get(model)!;
  if (Number(row.blocked) > now) throw new GoogleCapacityError(Number(row.blocked) - now, "paused", now);
  const midnight = nextPacificMidnight(now);
  const daily = limits.get(model)!.daily;
  if (Number(row.calls) >= daily) throw new GoogleCapacityError(midnight - now, "daily", now);
  if (purpose !== "default" && model === GOOGLE_MODELS.news) {
    // Keep the news share for the rest of today. It shrinks with the time left (but
    // keeps a small floor) so translations can still use whatever news did not need.
    const reserve = newsReserve(env);
    const held = Math.min(reserve, Math.max(NEWS_RESERVE_FLOOR,
      Math.ceil(reserve * Math.min(1, (midnight - now) / 86_400_000))));
    if (Number(row.calls) >= daily - held) throw new GoogleCapacityError(midnight - now, "reserved", now);
  }
  if (purpose === "summary_backup") {
    const used = Number(db.prepare("SELECT calls FROM summary_backup WHERE day=?").get(day)?.calls ?? 0);
    if (used >= summaryBackupDaily(env)) throw new GoogleCapacityError(midnight - now, "backup_limit", now);
  }
}

/** Why the summary may not use its backup model right now, or null. Reserves nothing. */
export function summaryBackupUnavailable(env: Env, now = Date.now()): GoogleCapacityReason | "disabled" | null {
  if (summaryBackupDaily(env) === 0) return "disabled";
  try {
    transaction(env, db => assertDailyCapacity(db, env, GOOGLE_MODELS.news, now, "summary_backup"));
    return null;
  } catch (error) {
    // A locked budget file must not stop the main model.
    return error instanceof GoogleCapacityError ? error.reason : "busy";
  }
}

function reserveSlot(env: Env, model: string, tokens: number, now: number, purpose: Purpose) {
  const limit = limits.get(model);
  if (!limit) throw new GoogleCapacityError(60_000, "unknown_model", now);
  const tpm = limit.tpm - (purpose === "summary_backup" ? SUMMARY_BACKUP_TPM_HEADROOM : 0);
  // Only a request that can never fit in one minute is refused outright.
  if (tokens > tpm) throw new GoogleCapacityError(60_000, "too_large", now);
  return transaction(env, db => {
    assertDailyCapacity(db, env, model, now, purpose);
    db.prepare("DELETE FROM recent WHERE at<=?").run(now - 60_000);
    const recent = db.prepare("SELECT at,tokens FROM recent WHERE model=? ORDER BY at").all(model);
    const rpmWait = recent.length ? Number(recent.at(-1)!.at) + 60_000 / limit.rpm - now : 0;
    let tpmWait = 0;
    let total = recent.reduce((n, r) => n + Number(r.tokens), tokens);
    for (const item of recent) {
      if (total <= tpm) break;
      tpmWait = Math.max(tpmWait, Number(item.at) + 60_000 - now);
      total -= Number(item.tokens);
    }
    const wait = Math.max(rpmWait, tpmWait);
    if (wait > 0) return wait;
    db.prepare("INSERT INTO recent VALUES(?,?,?)").run(model, now, tokens);
    db.prepare("UPDATE budget SET calls=calls+1 WHERE model=?").run(model);
    if (purpose === "summary_backup") {
      const day = pacific.format(now);
      db.prepare("DELETE FROM summary_backup WHERE day<>?").run(day);
      db.prepare("INSERT INTO summary_backup VALUES(?,1) ON CONFLICT(day) DO UPDATE SET calls=calls+1").run(day);
    }
    return 0;
  });
}

export function reserveGoogleCall(env: Env, model: string, tokens: number, now = Date.now(),
  purpose: Purpose = "default") {
  return reserveSlot(env, model, tokens, now, purpose);
}

export type PauseReason = "daily_quota" | "rate_limit" | "upstream" | "not_found" | "network" | "timeout";

function pause(env: Env, model: string, reason: PauseReason, retryAfterMs: number, day?: string) {
  const now = Date.now();
  const { until, failures } = transaction(env, db => {
    if (day) {
      // Daily quota: stop until the Pacific day rolls over. Not capped.
      db.prepare("UPDATE budget SET calls=? WHERE model=? AND day=?").run(limits.get(model)!.daily, model, day);
      return { until: nextPacificMidnight(now), failures: 0 };
    }
    db.prepare(`INSERT INTO strikes VALUES(?,1) ON CONFLICT(model) DO UPDATE SET failures=min(failures+1,20)`).run(model);
    const failures = Number(db.prepare("SELECT failures FROM strikes WHERE model=?").get(model)!.failures);
    const ms = Math.min(Math.max(retryAfterMs || 0, MIN_PAUSE_MS * 2 ** (failures - 1)), pauseCapMs(env));
    // max(): a longer pause already in place (for example set by hand) is never shortened.
    db.prepare("UPDATE budget SET blocked=max(blocked,?) WHERE model=?").run(now + ms, model);
    const row = db.prepare("SELECT blocked FROM budget WHERE model=?").get(model);
    return { until: Number(row?.blocked ?? now + ms), failures };
  });
  console.warn(JSON.stringify({ event: "google_free.paused", model, reason,
    until: new Date(until).toISOString(), pausedMs: until - now, ...(failures ? { failures } : {}) }));
}

export function isDailyQuotaDetail(detail: string) {
  return /perday|per.day|requests_per_day|\bRPD\b/i.test(detail);
}

function clearStrikes(env: Env, model: string) {
  transaction(env, db => db.prepare("DELETE FROM strikes WHERE model=?").run(model));
}

export async function chatFetch(env: Env, baseUrl: string, init: RequestInit & { body: string },
  send: (url: string, init?: RequestInit) => Promise<Response> = fetch, maxWaitMs = 12_000,
  options: { purpose?: Purpose } = {}) {
  const url = baseUrl + "/chat/completions";
  if (!freeRouting(env, baseUrl)) return send(url, init);
  const { model } = JSON.parse(init.body) as { model: string };
  // The summary borrows the news model: apart from a used-up daily quota, its long
  // requests say nothing about short news and translation calls, so they neither pause
  // that model nor touch its failure count.
  const backup = options.purpose === "summary_backup";
  // Reserve an estimate, then replace it with Google's measured input.
  const tokens = estimateTokens(init.body);
  // One total queue budget across every round. Callers pass a limit well below
  // their own request timeout so the HTTP call keeps enough time once queued.
  const deadline = Date.now() + Math.min(Math.max(0, maxWaitMs), MAX_QUEUE_MS);
  let at: number;
  let lastWait = 0;
  for (;;) {
    // The caller gave up before or between queue rounds: a capacity skip, not a
    // model failure (no pause, no strike, no per-text backoff).
    if (init.signal?.aborted) throw new GoogleCapacityError(lastWait || 60_000, "busy");
    at = Date.now();
    const wait = reserveSlot(env, model, tokens, at, options.purpose ?? "default");
    if (!wait) break;
    // Does not fit in the remaining queue budget: skip now so the caller can try a
    // free fallback model instead of draining its own timeout.
    if (at + wait > deadline) throw new GoogleCapacityError(wait, "busy", at);
    lastWait = wait;
    try {
      await sleep(wait, undefined, { signal: init.signal ?? undefined });
    } catch (error) {
      if (init.signal?.aborted) throw new GoogleCapacityError(wait, "busy", at);
      throw error;
    }
  }
  let response: Response;
  try {
    response = await send(url, init);
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (!backup) pause(env, model, name === "TimeoutError" || name === "AbortError" ? "timeout" : "network", 0);
    throw error;
  }
  if (response.status === 429 || response.status >= 500 || response.status === 404) {
    const retry = response.headers.get("retry-after") ?? "";
    const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    const detail = response.status === 429 ? await response.clone().text().catch(() => "") : "";
    const daily = isDailyQuotaDetail(detail);
    if (daily || !backup) pause(env, model, daily ? "daily_quota" : response.status === 429 ? "rate_limit" :
      response.status === 404 ? "not_found" : "upstream", delay > 0 ? delay : 0,
    daily ? pacific.format(at) : undefined);
  } else if (response.ok) {
    if (!backup) clearStrikes(env, model);
    const payload = await response.clone().json().catch(() => null);
    const actual = payload?.usage?.prompt_tokens;
    if (Number.isSafeInteger(actual) && actual > 0) {
      transaction(env, db => db.prepare("UPDATE recent SET tokens=? WHERE model=? AND at=?").run(actual, model, at));
    }
  }
  return response;
}
