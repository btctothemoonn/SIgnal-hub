import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, beforeEach } from "node:test";
import { resetAiProviderCircuitBreakers } from "./ai-provider-fallback.ts";
import { getAlphaSummaryForDisplay, getOrCreateAlphaSummary } from "./alpha-summary.ts";
import { GEMINI_BASE_URL } from "./dedicated-ai.ts";
import {
  chatFetch, GOOGLE_MODELS, nextPacificMidnight, reserveGoogleCall, summaryBackupUnavailable,
} from "./google-free.ts";
import { summaryFailureDetail, summaryFailureText } from "./summary-failure.ts";
import { openTelegramPipelineDb, upsertTelegramPipelineChannel, upsertTelegramPipelineMessage } from "./telegram-pipeline-store.ts";
import { openXPipelineDb } from "./x-pipeline-store.ts";

// Every model reply is simulated; nothing here reaches Google.
const MAIN = GOOGLE_MODELS.summary;
const BACKUP = GOOGLE_MODELS.news;
const KEY = "fake-google-key-123456";
const PROMPT_MARK = "documented testing milestones";
const BUSY = "模型繁忙，稍后自动重试";
const root = mkdtempSync(join(tmpdir(), "summary-backup-"));
const original = { fetch: globalThis.fetch, warn: console.warn };
const savedPaths = { t: process.env.TELEGRAM_PIPELINE_DB, x: process.env.X_PIPELINE_DB };
let env, calls, replies, logs, step = 0;

const good = () => Response.json({ usage: { prompt_tokens: 900 }, choices: [{ message: { content: JSON.stringify({
  headline: "备用也能总结", stocks: [], crypto: [],
  events: [{ title: "Release", change: "Announced", whyTrack: "Observable", evidenceType: "reported",
    watch: ["Results"], invalidate: ["Withdrawn"], sourceIds: ["telegram:100:1"] }],
}) } }] });
const fail = (status, message = "The model is overloaded. Please try again later.", details = []) => () =>
  Response.json([{ error: { code: status, message, details } }], { status });
const hang = (_url, init) => new Promise((_resolve, reject) => {
  const keepAlive = setTimeout(() => {}, 60_000);
  init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(init.signal.reason); }, { once: true });
});
const quotaDb = (run) => {
  const db = new DatabaseSync(join(env.SIGNAL_HUB_RUNTIME_DIR, "google-free.sqlite"));
  try { return run(db); } finally { db.close(); }
};
const used = () => quotaDb((db) => Number(db.prepare("SELECT sum(calls) AS n FROM summary_backup").get().n ?? 0));
const setBudget = (model, field, value) => {
  reserveGoogleCall(env, model, 1);
  quotaDb((db) => {
    db.prepare(`UPDATE budget SET ${field}=? WHERE model=?`).run(value, model);
    db.exec("DELETE FROM recent");
  });
};
/** Forget the per-minute spacing and pauses, as if minutes had passed. */
const later = () => {
  resetAiProviderCircuitBreakers();
  quotaDb((db) => db.exec("DELETE FROM recent; UPDATE budget SET blocked=0"));
};
const summaryDb = (sql, ...values) => {
  const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  try { db.prepare(sql).run(...values); } finally { db.close(); }
};
const events = (name) => logs.map((line) => { try { return JSON.parse(line); } catch { return {}; } }).filter((e) => e.event === name);
const generate = (extra = {}) => getOrCreateAlphaSummary({ env, force: true, scope: "12h", ...extra });

beforeEach(() => {
  resetAiProviderCircuitBreakers();
  const dir = join(root, String(step += 1));
  env = {
    SIGNAL_HUB_RUNTIME_DIR: dir, AI_SUMMARY_PROVIDER: "gemini", GOOGLE_AI_FREE_ROUTING: "true",
    ALPHA_SUMMARY_BASE_URL: GEMINI_BASE_URL, ALPHA_SUMMARY_MODEL: MAIN, ALPHA_SUMMARY_API_KEY: KEY,
    AI_SUMMARY_API_KEY: "paid-key", AI_SUMMARY_FALLBACK_API_KEY: "paid-backup-key",
    SIGNAL_SUMMARY_DB: join(dir, "summaries.sqlite"),
    TELEGRAM_PIPELINE_DB: join(dir, "telegram.sqlite"), X_PIPELINE_DB: join(dir, "x.sqlite"),
  };
  process.env.TELEGRAM_PIPELINE_DB = env.TELEGRAM_PIPELINE_DB;
  process.env.X_PIPELINE_DB = env.X_PIPELINE_DB;
  calls = []; logs = [];
  replies = { [MAIN]: good, [BACKUP]: good };
  reserveGoogleCall(env, GOOGLE_MODELS.x, 1); // creates the directory and the shared budget file
  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  upsertTelegramPipelineChannel({ ref: "r", title: "Research", username: "research", channelId: "100",
    link: "https://t.me/research", avatar: null, avatarUpdatedAt: null }, telegram);
  upsertTelegramPipelineMessage({ channelRef: "r", channelTitle: "Research", channelUsername: "research", channelId: "100",
    channelLink: "https://t.me/research", channelAvatar: null, messageId: 1, messageUrl: "https://t.me/research/1",
    text: `Project announces a protocol release with ${PROMPT_MARK}.`, createdAt: new Date(Date.now() - 60_000).toISOString(),
    views: 0, forwards: 0, origin: "realtime", media: null }, telegram);
  telegram.close();
  openXPipelineDb(env.X_PIPELINE_DB).close();
  console.warn = (line) => { logs.push(String(line)); };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, GEMINI_BASE_URL + "/chat/completions", "never a paid provider");
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    const { model } = JSON.parse(init.body);
    calls.push(model);
    return replies[model](url, init);
  };
});
after(() => {
  globalThis.fetch = original.fetch;
  console.warn = original.warn;
  for (const [name, value] of [["TELEGRAM_PIPELINE_DB", savedPaths.t], ["X_PIPELINE_DB", savedPaths.x]]) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test("the main model alone serves a healthy generation", async () => {
  const result = await generate();
  assert.equal(result.model, MAIN);
  assert.deepEqual(calls, [MAIN]);
  assert.equal(used(), 0);
  assert.deepEqual(events("alpha_summary.fallback"), []);
});

test("503 switches to the backup in the same generation and is logged without secrets", async () => {
  replies[MAIN] = fail(503);
  const result = await generate();
  assert.equal(result.status, "generated");
  assert.equal(result.error, null);
  assert.equal(result.model, BACKUP);
  assert.deepEqual(calls, [MAIN, BACKUP]);
  assert.equal(used(), 1);
  const [event] = events("alpha_summary.fallback");
  assert.deepEqual({ ...event, durationMs: 0 }, { event: "alpha_summary.fallback", scope: "12h", primary: MAIN,
    reason: "upstream", backup: BACKUP, result: "success", durationMs: 0 });
  assert.ok(!logs.join("\n").includes(KEY) && !logs.join("\n").includes(PROMPT_MARK));
});

test("a paused main model goes straight to the backup", async () => {
  setBudget(MAIN, "blocked", Date.now() + 300_000);
  const result = await generate();
  assert.equal(result.model, BACKUP);
  assert.deepEqual(calls, [BACKUP]);
  assert.equal(events("alpha_summary.fallback")[0].reason, "paused");
});

test("network errors, dropped answers, per-minute and daily limits switch", async (t) => {
  const quota = "You exceeded your current quota, please check your plan and billing details.";
  for (const [name, reply, reason] of [
    ["network", async () => { throw new TypeError("fetch failed"); }, "network"],
    ["dropped answer", () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) })), "network"],
    ["per-minute 429", fail(429, quota, [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }]), "rate_limit"],
    ["daily 429", fail(429, quota, [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }]), "daily"],
  ]) await t.test(name, async () => {
    later();
    calls = []; logs = [];
    replies[MAIN] = reply;
    assert.equal((await generate()).model, BACKUP);
    assert.deepEqual(calls, [MAIN, BACKUP]);
    assert.equal(events("alpha_summary.fallback")[0].reason, reason);
  });
});

test("the main model's used-up local daily budget switches", async () => {
  setBudget(MAIN, "calls", 480);
  assert.equal((await generate()).model, BACKUP);
  assert.deepEqual(calls, [BACKUP]);
  assert.equal(events("alpha_summary.fallback")[0].reason, "daily");
});

test("configuration errors do not switch", async (t) => {
  for (const [status, text] of [[400, "模型配置有误，请检查设置"], [401, "模型密钥或权限有误，请检查配置"],
    [403, "模型密钥或权限有误，请检查配置"]]) await t.test(String(status), async () => {
    later();
    calls = [];
    replies[MAIN] = fail(status, "Request had invalid authentication credentials.");
    const result = await generate();
    assert.deepEqual(calls, [MAIN]);
    assert.equal(result.status, "error");
    assert.equal(result.error, text);
    assert.equal(used(), 0);
  });
});

test("both failing keeps the old summary, shows Chinese, and leaves news and translations running", async () => {
  const before = await generate();
  later();
  logs = []; calls = [];
  replies[MAIN] = fail(503);
  replies[BACKUP] = fail(503);
  const result = await generate();
  assert.deepEqual(calls, [MAIN, BACKUP], "one request each, no retry storm");
  assert.equal(result.status, "error");
  assert.equal(result.error, BUSY);
  assert.equal(result.summary.headline, before.summary.headline);
  assert.equal(result.generatedAt, before.generatedAt, "the time of the last good summary stays");
  assert.ok(Date.parse(result.lastAttemptAt) >= Date.parse(before.generatedAt));
  assert.match(events("alpha_summary.failed")[0].error, /HTTP 503 The model is overloaded/, "the original error is in the log");
  assert.equal(events("alpha_summary.fallback")[0].result, "failed");
  assert.deepEqual(events("google_free.paused").map((e) => e.model), [MAIN]);
  quotaDb((db) => db.exec("DELETE FROM recent"));
  assert.equal(reserveGoogleCall(env, BACKUP, 100), 0, "news may call the shared model right away");
  assert.equal(quotaDb((db) => db.prepare("SELECT 1 FROM strikes WHERE model=?").get(BACKUP)), undefined);

  later();
  calls = [];
  assert.equal((await generate({ force: false })).error, BUSY);
  assert.deepEqual(calls, [], "the five-minute pause after a failure still holds");
});

test("an unusable backup answer is not repaired with a second request", async () => {
  replies[MAIN] = fail(503);
  replies[BACKUP] = () => Response.json({ choices: [{ message: { content: `{"headline": ${PROMPT_MARK}` } }] });
  assert.equal((await generate()).error, BUSY);
  assert.deepEqual(calls, [MAIN, BACKUP]);
  const [event] = events("alpha_summary.fallback");
  assert.equal(event.backupReason, "output");
  assert.ok(!logs.join("\n").includes(PROMPT_MARK), "no model output in the log");
});

test("the daily cap counts across generations, resets by Pacific date, and 0 turns the backup off", async () => {
  env.GOOGLE_AI_SUMMARY_BACKUP_DAILY = "1";
  replies[MAIN] = fail(503);
  assert.equal((await generate()).model, BACKUP);
  later();
  calls = []; logs = [];
  const capped = await generate();
  assert.deepEqual(calls, [MAIN]);
  assert.equal(capped.error, BUSY);
  assert.equal(events("alpha_summary.fallback")[0].backupReason, "backup_limit");
  const midnight = nextPacificMidnight();
  assert.equal(summaryBackupUnavailable(env, midnight - 1000), "backup_limit");
  assert.equal(summaryBackupUnavailable(env, midnight), null);

  env.GOOGLE_AI_SUMMARY_BACKUP_DAILY = "0";
  later();
  calls = []; logs = [];
  assert.equal((await generate()).status, "error");
  assert.deepEqual(calls, [MAIN]);
  assert.deepEqual(events("alpha_summary.fallback"), []);
});

test("the default cap is 40 and the cap is enforced when the slot is taken", async () => {
  const body = { method: "POST", body: JSON.stringify({ model: BACKUP, messages: [] }) };
  const send = async () => Response.json({});
  const call = () => chatFetch(env, GEMINI_BASE_URL, body, send, 0, { purpose: "summary_backup" });
  await call();
  quotaDb((db) => db.exec("UPDATE summary_backup SET calls=39; DELETE FROM recent"));
  await call();
  quotaDb((db) => db.exec("DELETE FROM recent"));
  await assert.rejects(call(), (error) => error.reason === "backup_limit");
  assert.equal(used(), 40);
  assert.equal(reserveGoogleCall(env, BACKUP, 1), 0, "news is not limited by the summary's cap");
});

test("the news share and its tokens are left alone", async () => {
  env.GOOGLE_AI_NEWS_RESERVE = "5"; // the floor, so the time of day does not matter
  replies[MAIN] = fail(503);
  setBudget(BACKUP, "calls", 475);
  assert.equal((await generate()).status, "error");
  assert.deepEqual(calls, [MAIN]);
  assert.equal(events("alpha_summary.fallback")[0].backupReason, "reserved");
  assert.equal(reserveGoogleCall(env, BACKUP, 1), 0, "news still has its share");

  setBudget(BACKUP, "calls", 0);
  quotaDb((db) => db.prepare("INSERT INTO recent VALUES(?,?,?)").run(BACKUP, Date.now() - 20_000, 190_000));
  const big = JSON.stringify({ model: BACKUP, text: "字".repeat(15_000) });
  await assert.rejects(chatFetch(env, GEMINI_BASE_URL, { body: big }, async () => Response.json({}), 0, { purpose: "summary_backup" }),
    (error) => error.reason === "busy");
  assert.equal(reserveGoogleCall(env, BACKUP, 15_000), 0, "the last 40,000 tokens a minute stay with news");
});

test("a backup summary is fresh until its normal renewal", async () => {
  replies[MAIN] = fail(503);
  assert.equal((await generate()).model, BACKUP);
  later();
  calls = [];
  replies[MAIN] = good;
  const tasks = [];
  const read = (now) => getAlphaSummaryForDisplay({ env, scope: "12h", now, schedule: (task) => tasks.push(task) });
  for (const minutes of [0, 1, 10, 60, 130]) {
    const shown = await read(new Date(Date.now() + minutes * 60_000));
    assert.equal(shown.summary.headline, "备用也能总结");
    assert.equal(shown.refreshing, undefined);
  }
  await generate({ force: false });
  assert.equal(tasks.length, 0);
  assert.deepEqual(calls, []);
  // Turning the backup off later does not make its summaries stale.
  env.GOOGLE_AI_SUMMARY_BACKUP_DAILY = "0";
  await read(new Date());
  assert.equal(tasks.length, 0);
  delete env.GOOGLE_AI_SUMMARY_BACKUP_DAILY;
  // Due after the usual 140 minutes: one refresh, by the main model again.
  summaryDb("update alpha_summary_cache set generated_at = ?, input_hash = 'older input'", new Date(Date.now() - 150 * 60_000).toISOString());
  summaryDb("update alpha_summary_refresh_leases set started_at = ?", Date.now() - 150 * 60_000);
  assert.equal((await read(new Date())).refreshing, true);
  await tasks[0]();
  assert.deepEqual(calls, [MAIN]);
});

test("a hanging main model leaves time for the backup inside one deadline", async () => {
  env.AI_SUMMARY_TIMEOUT_MS = "2000";
  replies[MAIN] = hang;
  let started = Date.now();
  assert.equal((await generate()).model, BACKUP);
  let elapsed = Date.now() - started;
  assert.ok(elapsed >= 1100 && elapsed < 1900, `main stopped at 60%: ${elapsed}`);
  assert.equal(events("alpha_summary.fallback")[0].reason, "timeout");

  later();
  logs = [];
  replies[BACKUP] = hang;
  started = Date.now();
  const result = await generate();
  elapsed = Date.now() - started;
  assert.ok(elapsed >= 1900 && elapsed < 2900, `both share one deadline: ${elapsed}`);
  assert.equal(result.error, "模型响应超时，稍后自动重试");
  assert.deepEqual(events("google_free.paused").map((e) => e.model), [MAIN]);

  // Without a backup the main model keeps the whole deadline.
  later();
  env.GOOGLE_AI_SUMMARY_BACKUP_DAILY = "0";
  started = Date.now();
  await generate();
  assert.ok(Date.now() - started >= 1900);
});

test("concurrent requests for one scope share one generation", async () => {
  replies[MAIN] = fail(503);
  await Promise.all([1, 2, 3].map(() => generate({ force: false })));
  assert.deepEqual(calls, [MAIN, BACKUP]);
});

test("raw errors stored by an earlier release are shown in Chinese", async () => {
  await generate();
  summaryDb("update alpha_summary_cache set status = 'error', error = ?, last_attempt_at = ?",
    "AI summary HTTP 503 The model is overloaded. (503)", new Date().toISOString());
  const shown = await getAlphaSummaryForDisplay({ env, scope: "12h", schedule: () => {} });
  assert.equal(shown.error, BUSY);
});

test("error texts are Chinese and stable; log details drop credentials and long quotes", () => {
  for (const raw of ["AI summary HTTP 429 You exceeded your current quota", "fetch failed", "The operation was aborted due to timeout",
    "AI summary HTTP 404 not found", "AI summary missing target groups", "something else", "All configured AI providers are temporarily blocked"]) {
    const text = summaryFailureText(raw);
    assert.ok(!/[a-z]/i.test(text), `${raw} -> ${text}`);
    assert.equal(summaryFailureText(text), text);
  }
  const detail = summaryFailureDetail(new Error(`bad key ${KEY} at "${"private prompt ".repeat(8)}" Bearer abc.def`), env);
  assert.ok(!detail.includes(KEY) && !detail.includes("private prompt") && !detail.includes("abc.def"), detail);
});
