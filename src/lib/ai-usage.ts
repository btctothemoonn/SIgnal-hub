import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRuntimeDataPath } from "./runtime-storage.ts";

type EnvLike = Record<string, string | undefined>;

type UsageMetrics = {
  calls: number;
  errors: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokenSamples: number;
  avgDurationMs: number | null;
};

export type AiUsageSummary = {
  windowDays: number;
  generatedAt: string;
  totals: UsageMetrics;
  byDay: Array<UsageMetrics & { day: string }>;
  byProvider: Array<UsageMetrics & { providerId: string; model: string }>;
};

const WINDOW_DAYS = 7;
const RETENTION_DAYS = 8;

function dayKey(atMs: number) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(atMs));
}

function usagePath(env: EnvLike) {
  return getRuntimeDataPath(env, "ai-usage.sqlite");
}

function openUsageDb(env: EnvLike) {
  const path = usagePath(env);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS ai_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at_ms INTEGER NOT NULL,
        day TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        ok INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_usage_day ON ai_usage_events(day);`);
    if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
      db.exec("BEGIN IMMEDIATE");
      // Workers can open the same legacy database concurrently. Recheck while locked.
      if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
        db.exec(`ALTER TABLE ai_usage_events ADD COLUMN input_tokens INTEGER;
          ALTER TABLE ai_usage_events ADD COLUMN output_tokens INTEGER;
          ALTER TABLE ai_usage_events ADD COLUMN total_tokens INTEGER;
          ALTER TABLE ai_usage_events ADD COLUMN duration_ms INTEGER;
          PRAGMA user_version = 1;`);
      }
      db.exec("COMMIT");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function addKnown(a: number | null, b: number | null) {
  return a === null ? b : b === null ? a : a + b;
}

export function readResponseTokens(usage: unknown) {
  const values = (usage && typeof usage === "object" ? usage : {}) as Record<string, unknown>;
  const input = count(values.prompt_tokens) ?? count(values.input_tokens);
  const output = count(values.completion_tokens) ?? count(values.output_tokens);
  const total = count(values.total_tokens) ?? (input !== null && output !== null ? input + output : null);
  return { input, output, total };
}

export function recordAiProviderAttempt(input: {
  providerId: string;
  model: string;
  ok: boolean;
  usage?: unknown;
  responses?: ReturnType<typeof readResponseTokens>[];
  durationMs?: number;
  atMs?: number;
  env?: EnvLike;
}) {
  const providerId = input.providerId.replace(/[^\w.-]/g, "").slice(0, 40) || "unknown";
  const model = input.model.replace(/[^\w.+-]/g, "").slice(0, 80) || "unknown";
  const atMs = input.atMs ?? Date.now();
  const db = openUsageDb(input.env ?? process.env);
  try {
    const tokens = readResponseTokens(input.usage);
    for (const response of input.responses ?? []) {
      tokens.input = addKnown(tokens.input, response.input);
      tokens.output = addKnown(tokens.output, response.output);
      tokens.total = addKnown(tokens.total, response.total);
    }
    db.prepare(`INSERT INTO ai_usage_events
      (at_ms, day, provider_id, model, ok, input_tokens, output_tokens, total_tokens, duration_ms)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(atMs, dayKey(atMs), providerId, model, input.ok ? 1 : 0,
        tokens.input, tokens.output, tokens.total, count(input.durationMs));
    const cutoff = dayKey(atMs - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    db.prepare("DELETE FROM ai_usage_events WHERE day < ?").run(cutoff);
  } finally {
    db.close();
  }
}

export function readAiUsageSummary(env: EnvLike = process.env, nowMs = Date.now()): AiUsageSummary {
  const db = openUsageDb(env);
  try {
    const start = dayKey(nowMs - (WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000);
    const end = dayKey(nowMs);
    const metrics = `COUNT(CASE WHEN ok = 1 THEN 1 END) AS calls,
      COUNT(CASE WHEN ok = 0 THEN 1 END) AS errors,
      SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
      SUM(total_tokens) AS totalTokens, COUNT(total_tokens) AS tokenSamples,
      ROUND(AVG(duration_ms)) AS avgDurationMs`;
    const from = "FROM ai_usage_events WHERE day BETWEEN ? AND ?";
    db.exec("BEGIN");
    const totals = db.prepare(`SELECT ${metrics} ${from}`).get(start, end) as UsageMetrics;
    const byDay = db.prepare(`SELECT day, ${metrics} ${from} GROUP BY day ORDER BY day`)
      .all(start, end) as AiUsageSummary["byDay"];
    const byProvider = db.prepare(`SELECT provider_id AS providerId, model, ${metrics} ${from}
      GROUP BY provider_id, model ORDER BY provider_id, model`).all(start, end) as AiUsageSummary["byProvider"];
    db.exec("COMMIT");
    return {
      windowDays: WINDOW_DAYS,
      generatedAt: new Date(nowMs).toISOString(),
      totals,
      byDay,
      byProvider,
    };
  } finally {
    db.close();
  }
}
