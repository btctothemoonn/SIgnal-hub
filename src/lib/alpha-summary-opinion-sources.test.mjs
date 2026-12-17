import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindAlphaSummaryOpinionSources,
  getOrCreateAlphaSummary,
  parseAlphaSummaryContent,
  stripLeakedSummarySourceIds,
} from "./alpha-summary.ts";
import { openTelegramPipelineDb, upsertTelegramPipelineChannel, upsertTelegramPipelineMessage } from "./telegram-pipeline-store.ts";
import { openXPipelineDb } from "./x-pipeline-store.ts";

// Ids the model pastes into prose are removed; the link carries them now.
assert.equal(
  stripLeakedSummarySourceIds("若守住 7350，周五非农公布后也有反弹机会。原消息：telegram:2955560057:6800。"),
  "若守住 7350，周五非农公布后也有反弹机会。",
);
assert.equal(stripLeakedSummarySourceIds("见原文（x:1999111222333）后再判断"), "见原文后再判断");
assert.equal(stripLeakedSummarySourceIds("SPX 7350 支撑，x: 轴不变"), "SPX 7350 支撑，x: 轴不变");

// Fresh model output keeps only ids; any links the model writes are ignored.
const parsed = parseAlphaSummaryContent(JSON.stringify({
  headline: "测试",
  stocks: [{ target: "NVDA", opinions: [
    { author: "Kenny", view: "换回正股", sourceIds: ["x:1", "x:1", "x:404"], sources: [{ id: "x:1", link: "https://evil.example/x" }] },
    { author: "Kenny", view: "换回正股", sourceIds: ["x:2"] },
    { author: "Bob", view: "没有来源" },
  ] }],
  crypto: [],
}));
assert.deepEqual(parsed.stocks[0].opinions, [
  { author: "Kenny", view: "换回正股", sourceIds: ["x:1", "x:404", "x:2"] },
  { author: "Bob", view: "没有来源" },
]);

const bound = bindAlphaSummaryOpinionSources(parsed, [
  { id: "x:1", link: "https://x.com/kenny/status/1" },
  { id: "x:2", link: "https://x.com/kenny/status/2" },
  { id: "x:3", link: "javascript:alert(1)" },
]);
assert.deepEqual(bound.stocks[0].opinions, [
  { author: "Kenny", view: "换回正股", sources: [
    { id: "x:1", link: "https://x.com/kenny/status/1" },
    { id: "x:2", link: "https://x.com/kenny/status/2" },
  ] },
  { author: "Bob", view: "没有来源" },
], "only supplied messages with an http(s) link become sources");
assert.deepEqual(bound.crypto, []);

// End to end: generation binds the links and the SQLite cache keeps them.
const directory = mkdtempSync(join(tmpdir(), "summary-opinion-sources-"));
const originalFetch = globalThis.fetch;
const originalTelegramPath = process.env.TELEGRAM_PIPELINE_DB;
const originalXPath = process.env.X_PIPELINE_DB;
const now = new Date("2026-10-02T04:00:00.000Z");
const env = {
  AI_SUMMARY_API_KEY: "fixture-key",
  AI_SUMMARY_BASE_URL: "https://signal-summary.fixture/v1",
  AI_SUMMARY_MODEL: "fixture-model",
  SIGNAL_SUMMARY_DB: join(directory, "summaries.sqlite"),
  TELEGRAM_PIPELINE_DB: join(directory, "telegram.sqlite"),
  X_PIPELINE_DB: join(directory, "x.sqlite"),
};
process.env.TELEGRAM_PIPELINE_DB = env.TELEGRAM_PIPELINE_DB;
process.env.X_PIPELINE_DB = env.X_PIPELINE_DB;
let calls = 0;
let lastPrompt = "";
globalThis.fetch = async (_url, init) => {
  calls += 1;
  lastPrompt = JSON.parse(init.body).messages.at(-1).content;
  return Response.json({ choices: [{ message: { content: JSON.stringify({
    headline: "协议发布值得跟踪",
    stocks: [],
    crypto: [{ target: "Protocol", opinions: [{
      author: "Research",
      view: "测试里程碑值得跟踪。原消息：telegram:100:1。",
      sourceIds: ["telegram:100:1", "telegram:100:999"],
    }] }],
    events: [{
      title: "Protocol release", change: "A release was announced",
      whyTrack: "The testing milestone is observable", evidenceType: "reported",
      watch: ["Check published test results"], invalidate: ["Release is withdrawn"],
      sourceIds: ["telegram:100:1"],
    }],
  }) } }] });
};
try {
  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  upsertTelegramPipelineChannel({ ref: "research", title: "Research", username: "research", channelId: "100", link: "https://t.me/research", avatar: null, avatarUpdatedAt: null }, telegram);
  upsertTelegramPipelineMessage({
    channelRef: "research", channelTitle: "Research", channelUsername: "research",
    channelId: "100", channelLink: "https://t.me/research", channelAvatar: null,
    messageId: 1, messageUrl: "https://t.me/research/1",
    text: "Project 1 announces a new protocol release with documented testing milestones.",
    createdAt: "2026-10-02T03:01:00.000Z", views: 0, forwards: 0, origin: "realtime", media: null,
  }, telegram);
  telegram.close();
  openXPipelineDb(env.X_PIPELINE_DB).close();

  const first = await getOrCreateAlphaSummary({ now, env, force: true });
  assert.equal(first.status, "generated");
  assert.match(lastPrompt, /sourceIds 必须指向写下这段看法的那一层/);
  assert.deepEqual(first.summary.crypto, [{ target: "Protocol", opinions: [{
    author: "Research",
    view: "测试里程碑值得跟踪。",
    sources: [{ id: "telegram:100:1", link: "https://t.me/research/1", author: "Research" }],
  }] }]);
  const cached = await getOrCreateAlphaSummary({ now, env });
  assert.equal(calls, 1, "the cached summary is reused");
  assert.deepEqual(cached.summary.crypto, first.summary.crypto, "opinion links survive SQLite cache reads");
} finally {
  globalThis.fetch = originalFetch;
  if (originalTelegramPath === undefined) delete process.env.TELEGRAM_PIPELINE_DB;
  else process.env.TELEGRAM_PIPELINE_DB = originalTelegramPath;
  if (originalXPath === undefined) delete process.env.X_PIPELINE_DB;
  else process.env.X_PIPELINE_DB = originalXPath;
  rmSync(directory, { recursive: true, force: true });
}

console.log("ok - summary opinions link to their supplied original messages");
