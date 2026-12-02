import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pushNow, pushNowMs } from "./important-push-test-fixtures.mjs";
import { createNewsPushSource } from "./web-push-worker.ts";
import { getOrCreateDailyInvestmentBrief, readDailyBriefPushOutboxAfter } from "./daily-investment-brief.ts";
const { qualifyImportantNews, createImportantNewsPushStore, normalizePushAssessment, newsPublicationTimeBasis } = await import("./important-news-push.ts");
const assessment = { exceptional: true, category: "已公布的重大政策决定", severity: 5, fact: "正式公布了重大政策决定。", impact: "显著改变市场资金成本。", candidateIndexes: [1] };
const item = { rank: 1, importance: "high", title: "重大政策正式公布", topic: "宏观 / 地缘政治 / 原油", candidateIndexes: [1], sourceNames: ["Reuters"], sourceUrls: ["https://www.reuters.com/world/policy"], imageUrl: null, whatHappened: assessment.fact, investmentImpact: assessment.impact, watchNext: "后续实施", pushAssessment: assessment, pushAssessedAt: pushNow, validatedSources: [{ sourceId: "policy-1", canonicalUrl: "https://www.reuters.com/world/policy", source: "Reuters", publishedAt: pushNow, timeBasis: "publication" }] };
const qualify = (overrides = {}, generatedAt = pushNow) => qualifyImportantNews({ item: { ...item, ...overrides }, generatedAt }, pushNowMs);
assert.equal(qualify().priority, 1);
assert.equal(qualify({ pushAssessment: undefined }), null);
assert.equal(qualify({ importance: "medium" }), null);
assert.equal(qualify({ pushAssessment: { ...assessment, category: "普通评论" } }), null);
assert.equal(qualify({ validatedSources: [{ ...item.validatedSources[0], timeBasis: "discovery", publishedAt: null }] }), null);
assert.equal(qualify({ validatedSources: [{ ...item.validatedSources[0], timeBasis: "fallback", publishedAt: pushNow }] }), null);
assert.equal(qualify({ validatedSources: [{ ...item.validatedSources[0], publishedAt: new Date(pushNowMs + 1).toISOString() }] }), null);
assert.equal(qualify({}, new Date(pushNowMs - 12 * 3600_000 - 1).toISOString()), null);
assert.equal(normalizePushAssessment({ ...assessment, candidateIndexes: [1.5] }).exceptional, false, "fractional references cannot be rounded into real evidence");
assert.equal(newsPublicationTimeBasis("invalid"), "fallback");
assert.equal(newsPublicationTimeBasis("2026-10-02"), "discovery", "date-only search metadata is not a publication instant");
assert.equal(newsPublicationTimeBasis("2026-10-02 10:00:00"), "discovery", "unspecified timezone cannot prove a publication instant");
// 重磅 only: severity 5 and no speculative wording.
assert.equal(normalizePushAssessment({ ...assessment, severity: 4 }).exceptional, false, "severity 4 is important, not 重磅");
assert.equal(normalizePushAssessment({ ...assessment, severity: undefined }).exceptional, false, "missing severity never pushes");
assert.equal(normalizePushAssessment({ ...assessment, severity: 5.5 }).exceptional, false);
assert.equal(normalizePushAssessment({ ...assessment, fact: "印度储备银行即将决定利率。" }).exceptional, false, "not yet happened");
assert.equal(qualify({ title: "美联储预计下周降息" }), null, "speculative title");
{
  const capDb = new DatabaseSync(":memory:");
  try {
    const store = createImportantNewsPushStore(capDb);
    const story = (n, rank = n) => ({ ...item, rank, title: `重磅事件${n}`, sourceUrls: [`https://www.reuters.com/s${n}`],
      validatedSources: [{ ...item.validatedSources[0], sourceId: `s${n}`, canonicalUrl: `https://www.reuters.com/s${n}` }] });
    const edition = (items, at = pushNowMs) => store.appendGeneratedBrief({ success: true, status: "generated", generatedAt: new Date(at).toISOString(), error: null,
      brief: { title: "简报", marketPulse: "", items: items.map(entry => ({ ...entry, pushAssessedAt: new Date(at).toISOString(), validatedSources: entry.validatedSources.map(source => ({ ...source, publishedAt: new Date(at).toISOString() })) })), watchVariables: [], priorityLine: "" } }, at);
    const first = edition([story(2, 2), story(1, 1), story(3, 3)]);
    assert.deepEqual(first.events.map(event => event.title), ["重磅事件1"], "one push per edition, the top-ranked one");
    assert.equal(first.snapshot.brief.items.find(entry => entry.title === "重磅事件2").pushEventId, undefined);
    assert.equal(edition([story(2)], pushNowMs + 60_000).events.length, 1, "a capped item can still push in a later edition");
    assert.equal(edition([story(4)], pushNowMs + 120_000).events.length, 1);
    assert.equal(edition([story(5)], pushNowMs + 180_000).events.length, 0, "at most three per 24h");
    assert.deepEqual(store.recentPushedTitles(pushNowMs + 180_000), ["重磅事件1", "重磅事件2", "重磅事件4"]);
    const nextDay = pushNowMs + 86_400_000 + 1;
    assert.equal(edition([story(5)], nextDay).events.length, 1, "the window rolls");
  } finally { capDb.close(); }
}
{
  const { buildDailyBriefPrompt, getDailyBriefPeriod } = await import("./daily-investment-brief.ts");
  const prompt = buildDailyBriefPrompt({ period: getDailyBriefPeriod({ now: new Date(pushNowMs), env: {} }), candidates: [], pushedTitles: ["西班牙大选结果出炉"] });
  assert.match(prompt, /只有 5 才 exceptional=true/);
  assert.match(prompt, /- 西班牙大选结果出炉/, "already-pushed events are listed so follow-ups are dropped");
  assert.match(prompt, /"severity": 3/);
}
const db = new DatabaseSync(":memory:");
try {
  const news = createImportantNewsPushStore(db);
  const snapshot = { success: true, status: "generated", generatedAt: pushNow, error: null, brief: { title: "简报", marketPulse: "", items: [item], watchVariables: [], priorityLine: "" } };
  const first = news.appendGeneratedBrief(snapshot, pushNowMs);
  assert.equal(first.events.length, 1);
  assert.equal(first.snapshot.brief.items[0].pushEventId, first.events[0].id);
  assert.equal(news.appendGeneratedBrief({ ...snapshot, brief: { ...snapshot.brief, items: [{ ...item, title: "政策改写标题" }] } }, pushNowMs).events.length, 0);
  assert.equal(news.appendGeneratedBrief({ ...snapshot, brief: { ...snapshot.brief, items: [{ ...item, sourceUrls: ["https://apnews.com/policy"], validatedSources: [{ ...item.validatedSources[0], canonicalUrl: "https://apnews.com/policy" }] }] } }, pushNowMs).events.length, 0, "normalized title aliases merge source rewrites");
  assert.equal(news.appendGeneratedBrief({ ...snapshot, status: "cached" }, pushNowMs).events.length, 0);
  assert.equal(news.getBaseline().lastSequence, 1);
  const cutoff = pushNowMs + 90 * 86_400_000;
  db.exec("CREATE TABLE daily_brief_cache(date_key TEXT PRIMARY KEY); INSERT INTO daily_brief_cache VALUES ('2025-01-01'),('2026-10-02')");
  const empty = at => ({ ...snapshot, generatedAt: new Date(at).toISOString(), brief: { ...snapshot.brief, items: [] } });
  news.appendGeneratedBrief(empty(cutoff), cutoff);
  assert.ok(news.readSnapshot(first.events[0].id), "the retention boundary is inclusive");
  news.appendGeneratedBrief(empty(cutoff + 1), cutoff + 1);
  assert.equal(news.readSnapshot(first.events[0].id), null, "expired edition body is pruned even without new push events");
  assert.equal(news.readEvidence(first.events[0].id), null);
  assert.equal(db.prepare("select count(*) as n from important_news_push_alias").get().n, 0);
  assert.equal(news.getBaseline().lastSequence, 1, "cleanup never touches delivery sequence or outbox");
  assert.deepEqual(db.prepare("select date_key from daily_brief_cache").all().map(row => row.date_key), ["2026-10-02"]);
} finally { db.close(); }

const dir = mkdtempSync(join(tmpdir(), "news-push-integration-"));
const env = { DAILY_BRIEF_DB: join(dir, "brief.sqlite"), MINIMAX_API_KEY: "fixture-key", DAILY_BRIEF_NEWS_PUSH_ENABLED: "true" };
const candidate = { id: "https://www.reuters.com/world/policy", source: "Reuters", title: item.title, summary: assessment.fact, url: item.sourceUrls[0], publishedAt: pushNow, publicationTimeBasis: "publication", imageUrl: null, language: "English", country: "US" };
let calls = 0;
const generate = async (request) => { calls++; return { brief: { title: "简报", marketPulse: "", items: [{ ...item, validatedSources: undefined, pushAssessedAt: undefined }], watchVariables: [], priorityLine: "" }, provider: request.provider }; };
try {
  const quietEnv = { ...env, DAILY_BRIEF_DB: join(dir, "quiet.sqlite"), DAILY_BRIEF_NEWS_PUSH_ENABLED: undefined };
  const quiet = await getOrCreateDailyInvestmentBrief({
    now: new Date(pushNowMs), env: quietEnv, collectCandidates: async () => [candidate], requestBrief: generate,
  });
  assert.equal(quiet.status, "generated");
  assert.equal(quiet.brief.items[0].title, item.title);
  assert.equal(quiet.brief.items[0].pushEventId, undefined);
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, quietEnv).length, 0);
  calls = 0;
  const result = await getOrCreateDailyInvestmentBrief({ now: new Date(pushNowMs), env, collectCandidates: async () => [candidate], requestBrief: generate });
  assert.equal(result.status, "generated");
  assert.equal(result.brief.items[0].validatedSources[0].timeBasis, "publication");
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, env).length, 1);
  assert.ok(result.brief.items[0].pushEventId);
  const queued = readDailyBriefPushOutboxAfter(0, 100, env)[0].event;
  assert.equal(createNewsPushSource(env).revalidate(queued, pushNowMs), true);
  assert.equal(createNewsPushSource({ ...env, DAILY_BRIEF_NEWS_PUSH_ENABLED: undefined }).revalidate(queued, pushNowMs), false,
    "previously queued general news must not be dispatched by default");
  await getOrCreateDailyInvestmentBrief({ now: new Date(pushNowMs), env, collectCandidates: async () => [candidate], requestBrief: generate });
  assert.equal(calls, 1, "push assessment shares existing generation request");
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, env).length, 1);
  const nextCandidate = { ...candidate, id: "https://apnews.com/new-fact", url: "https://apnews.com/new-fact", source: "AP News", title: "新的独立事件" };
  await getOrCreateDailyInvestmentBrief({ force: true, now: new Date(pushNowMs + 1_000), env, collectCandidates: async () => [nextCandidate], requestBrief: generate });
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, env).length, 1, "old title with unrelated current index cannot become a new event");
  const injector = new DatabaseSync(env.DAILY_BRIEF_DB);
  const before = injector.prepare("SELECT snapshot_json FROM daily_brief_cache").get().snapshot_json;
  injector.exec("CREATE TRIGGER fail_cache BEFORE UPDATE ON daily_brief_cache BEGIN SELECT RAISE(ABORT, 'cache write failed'); END;");
  await assert.rejects(getOrCreateDailyInvestmentBrief({ force: true, now: new Date(pushNowMs + 2_000), env, collectCandidates: async () => [nextCandidate], requestBrief: async request => ({ brief: { title: "新简报", items: [{ ...item, title: nextCandidate.title, sourceUrls: [], validatedSources: undefined, pushAssessedAt: undefined }], marketPulse: "", priorityLine: "", watchVariables: [] }, provider: request.provider }) }), /cache write failed/);
  assert.equal(injector.prepare("SELECT snapshot_json FROM daily_brief_cache").get().snapshot_json, before);
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, env).length, 1, "failed cache transaction rolls back news aliases and outbox");
  injector.exec("DROP TRIGGER fail_cache;"); injector.close();
} finally { rmSync(dir, { recursive: true, force: true }); }

// Regression: verified Google News RSS article links for Reuters/AP must pass push provenance validation
const rssDir = mkdtempSync(join(tmpdir(), "news-push-rss-"));
try {
  const rssEnv = { ...env, DAILY_BRIEF_DB: join(rssDir, "brief.sqlite") };
  const rssCandidate = {
    id: "https://news.google.com/rss/articles/CBMiUkFVX3lxTE0?oc=5",
    source: "Reuters",
    title: "重大央行政策突发",
    summary: assessment.fact,
    url: "https://news.google.com/rss/articles/CBMiUkFVX3lxTE0?oc=5",
    publishedAt: pushNow,
    publicationTimeBasis: "publication",
    imageUrl: null,
    language: "English",
    country: "US",
  };
  const rssResult = await getOrCreateDailyInvestmentBrief({
    now: new Date(pushNowMs),
    env: rssEnv,
    collectCandidates: async () => [rssCandidate],
    requestBrief: async (request) => ({
      brief: {
        title: "简报",
        marketPulse: "",
        items: [{ ...item, title: rssCandidate.title, sourceUrls: [rssCandidate.url], validatedSources: undefined, pushAssessedAt: undefined }],
        watchVariables: [],
        priorityLine: "",
      },
      provider: request.provider,
    }),
  });
  assert.equal(rssResult.status, "generated");
  assert.equal(readDailyBriefPushOutboxAfter(0, 100, rssEnv).length, 1, "Google News RSS Reuters article should qualify for important push");
} finally { rmSync(rssDir, { recursive: true, force: true }); }
console.log("important news assessment, provenance and outbox tests passed");
