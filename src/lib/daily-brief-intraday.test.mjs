import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getIntradayWindow, runDailyBriefIntraday } from "./daily-brief-intraday.ts";
import { readDailyBriefPushOutboxAfter, getDailyInvestmentBriefForPush } from "./daily-investment-brief.ts";
import { IMPORTANT_NEWS_CATEGORIES } from "./important-news-push.ts";

const at = (minute) => new Date(Date.UTC(2026, 10, 30, 0, minute)); // 08:00 Shanghai
for (const [minute, active, next] of [[0, false, 45], [44, false, 45], [45, true, 90],
  [450, true, 480], [480, false, 525], [960, false, 1005]]) {
  const window = getIntradayWindow(at(minute), {});
  assert.equal(window.slot !== null, active);
  assert.equal(window.nextAt, at(next).getTime());
}

const dir = mkdtempSync(join(tmpdir(), "intraday-"));
try {
  const defaultEnv = { DAILY_BRIEF_DB: join(dir, "brief.sqlite") };
  assert.deepEqual(await runDailyBriefIntraday({
    now: at(45), env: defaultEnv,
    collect: async () => { throw new Error("disabled news push must not fetch sources"); },
  }), { assessed: 0, pushed: 0 });
  const env = { ...defaultEnv, DAILY_BRIEF_NEWS_PUSH_ENABLED: "true" };
  const news = { id: "rss1", url: "https://reuters.com/story?utm_source=rss", source: "Reuters",
    title: "Confirmed announcement", summary: "Facts reported by the issuer", publishedAt: at(40).toISOString(),
    publicationTimeBasis: "publication", imageUrl: null, country: null, language: null };
  const collect = async ({ env }) => {
    assert.equal(env.DAILY_BRIEF_MINIMAX_SEARCH_ENABLED, "false");
    assert.equal(env.DAILY_BRIEF_FMP_ENABLED, "false");
    return [news, { ...news, url: "https://reuters.com/story" },
      { ...news, url: "https://untrusted.invalid/x" }, { ...news, url: "https://reuters.com/y", publicationTimeBasis: "fallback" },
      { ...news, publishedAt: at(-800).toISOString(), url: "https://reuters.com/old" }];
  };
  let calls = 0;
  const assess = async (batch) => {
    calls++;
    assert.deepEqual(batch.map(x => x.id), ["rss1"]);
    return [{ candidateIndexes: [1], exceptional: true, severity: 5, category: IMPORTANT_NEWS_CATEGORIES[0], fact: "已公布", impact: "影响结算" }];
  };
  const unexpected = () => assert.fail("should not collect or assess");
  await runDailyBriefIntraday({ env, now: at(0), collect: unexpected, assess: unexpected });
  await runDailyBriefIntraday({ env: { ...env, DAILY_BRIEF_ENABLED: "false" }, now: at(45), collect: unexpected, assess: unexpected });
  await runDailyBriefIntraday({ env: { ...env, DAILY_BRIEF_INTRADAY_ENABLED: "false" }, now: at(45), collect: unexpected, assess: unexpected });
  await assert.rejects(runDailyBriefIntraday({ env, now: at(45), collect, assess: async () => { throw Error("offline"); } }), /offline/);
  await assert.rejects(runDailyBriefIntraday({ env, now: at(46), collect: async () => [],
    assess: async () => [{ exceptional: true, candidateIndexes: [999] }] }), /assessment/i);
  assert.equal(readDailyBriefPushOutboxAfter(0, 10, env).length, 0);
  const fault = new DatabaseSync(env.DAILY_BRIEF_DB);
  try {
    fault.exec("CREATE TRIGGER reject_event BEFORE INSERT ON important_push_outbox BEGIN SELECT RAISE(ABORT,'disk fault'); END");
    await assert.rejects(runDailyBriefIntraday({ env, now: at(47), collect: async () => [], assess }), /disk fault/);
    fault.exec("DROP TRIGGER reject_event");
  } finally { fault.close(); }
  const recovered = await runDailyBriefIntraday({ env, now: at(48), collect: async () => [], assess });
  assert.equal(recovered.pushed, 1);
  await runDailyBriefIntraday({ env, now: at(49), collect: unexpected, assess: unexpected });
  await runDailyBriefIntraday({ env, now: at(90), collect, assess: unexpected });
  assert.equal(calls, 2, "the failed outbox transaction is retried exactly once");
  const [{ event }] = readDailyBriefPushOutboxAfter(0, 10, env);
  assert.deepEqual(event.evidence, ["https://reuters.com/story"]);
  assert.equal(getDailyInvestmentBriefForPush(event.id, env).brief.items[0].pushEventId, event.id);
  const db = new DatabaseSync(env.DAILY_BRIEF_DB);
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM daily_brief_cache").get().n, 0);
  } finally { db.close(); }

  // Exercise the production collector and classifier against local response fixtures only.
  const originalFetch = globalThis.fetch;
  const runtimeDir = process.env.SIGNAL_HUB_RUNTIME_DIR;
  process.env.SIGNAL_HUB_RUNTIME_DIR = dir;
  try {
    const settings = { ...env, MINIMAX_API_KEY: "fixture", FMP_API_KEY: "fixture", FINNHUB_API_KEY: "fixture" };
    globalThis.fetch = async () => new Response(null, { status: 503 });
    await assert.rejects(runDailyBriefIntraday({ env: settings, now: at(135) }), /RSS/);
    let aiCalls = 0;
    const articleUrl = "https://news.google.com/rss/articles/fixture";
    globalThis.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "api.minimaxi.com") {
        const body = JSON.parse(init.body);
        assert.equal(body.model, "MiniMax-M3");
        assert.deepEqual(JSON.parse(body.messages[1].content).map(c => c.title), ["Routine update"]);
        aiCalls++;
        return Response.json({ choices: [{ message: { content: '{"assessments":[]}' } }] });
      }
      assert.ok(["news.google.com", "api.theblockbeats.news"].includes(url.hostname));
      return new Response(url.searchParams.get("q")?.includes("reuters.com")
        ? `<rss><item><title>Routine update</title><link>${articleUrl}</link><source>Reuters</source><pubDate>${at(132).toUTCString()}</pubDate></item></rss>`
        : "<rss/>");
    };
    assert.deepEqual(await runDailyBriefIntraday({ env: settings, now: at(140) }), { assessed: 1, pushed: 0 });
    assert.deepEqual(await runDailyBriefIntraday({ env: settings, now: at(180) }), { assessed: 0, pushed: 0 });
    assert.equal(aiCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (runtimeDir === undefined) delete process.env.SIGNAL_HUB_RUNTIME_DIR;
    else process.env.SIGNAL_HUB_RUNTIME_DIR = runtimeDir;
  }
} finally { rmSync(dir, { recursive: true, force: true }); }

console.log("ok - intraday independent news: schedule, incremental assessment, restart/retry, shared push evidence");
