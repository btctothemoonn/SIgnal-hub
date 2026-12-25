import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAlphaSummaryForDisplay, getOrCreateAlphaSummary } from "./alpha-summary.ts";
import { openTelegramPipelineDb, upsertTelegramPipelineChannel, upsertTelegramPipelineMessage } from "./telegram-pipeline-store.ts";
import { openXPipelineDb } from "./x-pipeline-store.ts";

// A page read must not wait for the model while a usable summary is stored.
const directory = mkdtempSync(join(tmpdir(), "alpha-summary-display-"));
const originalFetch = globalThis.fetch;
const env = {
  AI_SUMMARY_API_KEY: "fixture-key", AI_SUMMARY_BASE_URL: "https://summary.fixture/v1", AI_SUMMARY_MODEL: "fixture-model",
  SIGNAL_SUMMARY_DB: join(directory, "summaries.sqlite"),
  TELEGRAM_PIPELINE_DB: join(directory, "telegram.sqlite"),
  X_PIPELINE_DB: join(directory, "x.sqlite"),
};
let calls = 0;
let failing = false;
let headline = "first";
globalThis.fetch = async () => {
  calls += 1;
  if (failing) throw new Error("fixture provider timeout");
  return Response.json({ choices: [{ message: { content: JSON.stringify({
    headline, stocks: [], crypto: [],
    events: [{ title: "Release", change: "Announced", whyTrack: "Observable", evidenceType: "reported",
      watch: ["Results"], invalidate: ["Withdrawn"], sourceIds: ["telegram:100:1"] }],
  }) } }] });
};
const minutes = (count) => new Date(Date.now() + count * 60_000);
const tasks = [];
const read = (now, extra = {}) => getAlphaSummaryForDisplay({ now, env, schedule: (task) => tasks.push(task), ...extra });
let messageId = 0;
// New input each time: an unchanged input never calls the model again.
const addMessage = () => {
  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  messageId += 1;
  upsertTelegramPipelineMessage({ channelRef: "r", channelTitle: "Research", channelUsername: "research", channelId: "100",
    channelLink: "https://t.me/research", channelAvatar: null, messageId, messageUrl: `https://t.me/research/${messageId}`,
    text: `Project ${messageId} announces a protocol release with documented testing milestones.`, createdAt: minutes(-30).toISOString(),
    views: 0, forwards: 0, origin: "realtime", media: null }, telegram);
  telegram.close();
};
const expire = (age) => {
  addMessage();
  setGeneratedAt(minutes(-age));
};
const setGeneratedAt = (date) => {
  const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  db.prepare("update alpha_summary_cache set generated_at = ?").run(date.toISOString());
  // The run that wrote it is as old as the summary.
  db.prepare("update alpha_summary_refresh_leases set started_at = ?").run(date.getTime());
  db.close();
};
try {
  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  upsertTelegramPipelineChannel({ ref: "r", title: "Research", username: "research", channelId: "100", link: "https://t.me/research", avatar: null, avatarUpdatedAt: null }, telegram);
  telegram.close();
  addMessage();
  openXPipelineDb(env.X_PIPELINE_DB).close();

  const first = await read(minutes(0));
  assert.equal(first.status, "generated", "with nothing stored the page still waits for the first summary");
  assert.equal(calls, 1);
  const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  const plan = db.prepare("explain query plan select period_key from alpha_summary_cache where summary_json is not null order by updated_at desc limit 1").all();
  db.close();
  assert.match(plan.map((row) => row.detail).join(), /alpha_summary_cache_updated_at_idx/);

  const fresh = await read(minutes(10));
  assert.equal(fresh.refreshing, undefined);
  assert.equal(tasks.length, 0, "a fresh summary schedules nothing");

  // Due for renewal: the stored version comes back at once with its real time, and the model runs afterwards.
  const written = minutes(-200);
  addMessage();
  setGeneratedAt(written);
  headline = "second";
  const due = await read(minutes(0));
  assert.equal(calls, 1, "the page read itself never calls the model");
  assert.equal(due.summary.headline, "first");
  assert.equal(due.generatedAt, written.toISOString(), "the shown time is the real generation time");
  assert.equal(due.refreshing, true);
  assert.equal(tasks.length, 1);
  assert.equal((await read(minutes(1))).refreshing, true);
  assert.equal(tasks.length, 1, "quick reloads do not start another generation");
  await tasks.shift()();
  assert.equal(calls, 2);
  const renewed = await read(minutes(1));
  assert.equal(renewed.summary.headline, "second");
  assert.equal(renewed.refreshing, undefined);

  // A failed background run is recorded and shown like any failed attempt.
  expire(200);
  failing = true;
  assert.equal((await read(minutes(6))).refreshing, true);
  await tasks.shift()();
  const failed = await read(minutes(4)); // the attempt was recorded at the real time, minute 0
  assert.equal(failed.status, "error");
  assert.equal(failed.summary.headline, "second");
  assert.equal(tasks.length, 0);
  failing = false;

  // Older than two intervals (140 minutes each): not presentable, so wait for a new one as before.
  expire(300);
  headline = "third";
  const waited = await read(minutes(20));
  assert.equal(waited.summary.headline, "third");
  assert.equal(waited.refreshing, undefined);
  assert.equal(tasks.length, 0);

  // force stays synchronous.
  headline = "forced";
  assert.equal((await getOrCreateAlphaSummary({ env, force: true })).summary.headline, "forced");
} finally {
  globalThis.fetch = originalFetch;
  rmSync(directory, { recursive: true, force: true });
}
console.log("ok - summary page reads");
