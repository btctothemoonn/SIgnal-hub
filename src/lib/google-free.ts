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

// Leave headroom for calls outside Signal Hub. Each model has a separate budget.
const gemma = { rpm: 24, tpm: 15_000, daily: 13_800 };
const lite = { rpm: 12, tpm: 240_000, daily: 480 };
const limits = new Map<string, typeof lite>([
  [GOOGLE_MODELS.x, gemma], [GOOGLE_MODELS.telegram, gemma],
  [GOOGLE_MODELS.news, lite], [GOOGLE_MODELS.summary, lite],
  [GOOGLE_MODELS.brief, { rpm: 4, tpm: 240_000, daily: 18 }],
]);

const pacific = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });

export class GoogleCapacityError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super("Google model temporarily unavailable");
    this.retryAfterMs = retryAfterMs;
  }
}

// All workers use one project. Never persist prompts or credentials here.
function transaction<T>(env: Env, fn: (db: DatabaseSync) => T) {
  const path = getRuntimeDataPath(env, "google-free.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS budget(model TEXT PRIMARY KEY, day TEXT, calls INTEGER, blocked INTEGER);
      CREATE TABLE IF NOT EXISTS recent(model TEXT, at INTEGER, tokens INTEGER, PRIMARY KEY(model,at));
      BEGIN IMMEDIATE`);
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

export function reserveGoogleCall(env: Env, model: string, tokens: number, now = Date.now()) {
  const limit = limits.get(model);
  if (!limit || tokens > limit.tpm) throw new GoogleCapacityError(60_000);
  return transaction(env, db => {
    const day = pacific.format(now);
    db.prepare(`INSERT INTO budget VALUES(?,?,0,0) ON CONFLICT(model) DO UPDATE
      SET day=excluded.day, calls=0 WHERE day<>excluded.day`).run(model, day);
    const row = db.prepare("SELECT calls,blocked FROM budget WHERE model=?").get(model)!;
    if (Number(row.blocked) > now) throw new GoogleCapacityError(Number(row.blocked) - now);
    if (Number(row.calls) >= limit.daily) throw new GoogleCapacityError(60_000);
    db.prepare("DELETE FROM recent WHERE at<=?").run(now - 60_000);
    const recent = db.prepare("SELECT at,tokens FROM recent WHERE model=? ORDER BY at").all(model);
    let wait = recent.length ? Number(recent.at(-1)!.at) + 60_000 / limit.rpm - now : 0;
    let total = recent.reduce((n, r) => n + Number(r.tokens), tokens);
    for (const item of recent) {
      if (total <= limit.tpm) break;
      wait = Math.max(wait, Number(item.at) + 60_000 - now);
      total -= Number(item.tokens);
    }
    if (wait > 0) return wait;
    db.prepare("INSERT INTO recent VALUES(?,?,?)").run(model, now, tokens);
    db.prepare("UPDATE budget SET calls=calls+1 WHERE model=?").run(model);
    return 0;
  });
}

function pause(env: Env, model: string, ms: number, day?: string) {
  transaction(env, db => {
    db.prepare("UPDATE budget SET blocked=max(blocked,?) WHERE model=?").run(Date.now() + ms, model);
    if (day) db.prepare("UPDATE budget SET calls=? WHERE model=? AND day=?").run(limits.get(model)!.daily, model, day);
  });
}

export async function chatFetch(env: Env, baseUrl: string, init: RequestInit & { body: string },
  send: (url: string, init?: RequestInit) => Promise<Response> = fetch, maxWaitMs = 12_000) {
  const url = baseUrl + "/chat/completions";
  if (!freeRouting(env, baseUrl)) return send(url, init);
  const { model } = JSON.parse(init.body) as { model: string };
  // Reserve a conservative byte estimate, then replace it with Google's measured input.
  const tokens = Buffer.byteLength(init.body);
  const deadline = Date.now() + maxWaitMs;
  let at: number;
  for (;;) {
    init.signal?.throwIfAborted();
    at = Date.now();
    const wait = reserveGoogleCall(env, model, tokens, at);
    if (!wait) break;
    if (at + wait > deadline) throw new GoogleCapacityError(wait);
    await sleep(wait, undefined, { signal: init.signal ?? undefined });
  }
  let response: Response;
  try {
    response = await send(url, init);
  } catch (error) {
    pause(env, model, 60_000);
    throw error;
  }
  if (response.status === 429 || response.status >= 500 || response.status === 404) {
    const retry = response.headers.get("retry-after") ?? "";
    const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    const detail = response.status === 429 ? await response.clone().text().catch(() => "") : "";
    pause(env, model, Math.max(60_000, delay || 0),
      /perday|per.day|requests_per_day|\bRPD\b/i.test(detail) ? pacific.format(at) : undefined);
  } else if (response.ok) {
    const payload = await response.clone().json().catch(() => null);
    const actual = payload?.usage?.prompt_tokens;
    if (Number.isSafeInteger(actual) && actual > 0) {
      transaction(env, db => db.prepare("UPDATE recent SET tokens=? WHERE model=? AND at=?").run(actual, model, at));
    }
  }
  return response;
}
