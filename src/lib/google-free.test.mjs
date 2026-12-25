import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GEMINI_BASE_URL } from "./dedicated-ai.ts";
import {
  chatFetch, estimateTokens, nextPacificMidnight, reserveGoogleCall, GOOGLE_MODELS as models, GoogleCapacityError,
} from "./google-free.ts";
import { getTranslationProvider, translateText, isTranslationDeferred } from "./translate.ts";
import { analyzeNewsPairs } from "./eqn-news-ai.ts";

const root = mkdtempSync(join(tmpdir(), "google-free-"));
const env = { SIGNAL_HUB_RUNTIME_DIR: root, GOOGLE_AI_FREE_ROUTING: "true",
  ALPHA_SUMMARY_BASE_URL: GEMINI_BASE_URL, ALPHA_SUMMARY_API_KEY: "fake-google",
  ALPHA_SUMMARY_MODEL: models.summary, AI_TRANSLATION_PROVIDER: "gemini" };
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
const originalWarn = console.warn;
const warnings = [];
const sub = name => ({ ...env, SIGNAL_HUB_RUNTIME_DIR: join(root, name) });
const db = e => new DatabaseSync(join(e.SIGNAL_HUB_RUNTIME_DIR, "google-free.sqlite"));
const blockedUntil = (e, model) => { const d = db(e); try {
  return Number(d.prepare("SELECT blocked FROM budget WHERE model=?").get(model).blocked);
} finally { d.close(); } };
const setCalls = (e, model, calls) => { const d = db(e); try {
  d.prepare("UPDATE budget SET calls=? WHERE model=?").run(calls, model);
} finally { d.close(); } };
const unblock = e => { try { const d = db(e); try { d.prepare("UPDATE budget SET blocked=0").run(); } finally { d.close(); } } catch {} };
const capacity = (reason) => e => e instanceof GoogleCapacityError && e.reason === reason;
const body = (model, chars = 10) => JSON.stringify({ model, messages: [{ role: "user", content: "x".repeat(chars) }] });
const reply = (status, text = "", headers = {}) => async () => new Response(text, { status, headers });
const ok = async () => Response.json({ choices: [{ message: { content: "好" } }], usage: { prompt_tokens: 5 } });
try {
  console.warn = (...args) => { warnings.push(args.join(" ")); };

  // Pacing within a minute and across Pacific days.
  const clock = sub("clock");
  const start = Date.parse("2026-07-12T06:50:00Z");
  assert.equal(reserveGoogleCall(clock, models.x, 9000, start), 0);
  assert.equal(reserveGoogleCall(clock, models.x, 300, start + 10), 2490);
  assert.equal(reserveGoogleCall(clock, models.telegram, 300, start + 10), 0);
  assert.equal(reserveGoogleCall(clock, models.x, 7000, start + 3000), 57000, "waits for the token window");
  assert.equal(reserveGoogleCall(clock, models.x, 7000, start + 60000), 0);
  assert.throws(() => reserveGoogleCall(clock, models.x, 15_001, start), capacity("too_large"));
  assert.throws(() => reserveGoogleCall(clock, "unknown", 1, start), capacity("unknown_model"));
  for (let i = 0; i < 18; i++) assert.equal(reserveGoogleCall(clock, models.brief, 12, start + i * 16000), 0);
  assert.throws(() => reserveGoogleCall(clock, models.brief, 1, start + 300000), capacity("daily"));
  assert.equal(reserveGoogleCall(clock, models.brief, 1, start + 600000), 0, "Pacific midnight");
  assert.equal(nextPacificMidnight(start), Date.parse("2026-07-12T07:00:00Z"), "PDT");
  assert.equal(nextPacificMidnight(Date.parse("2026-12-20T14:38:00Z")), Date.parse("2026-12-21T08:00:00Z"), "PST");
  assert.equal(nextPacificMidnight(Date.parse("2026-03-08T09:30:00Z")), Date.parse("2026-03-09T07:00:00Z"), "01:30 PST on the spring-forward day");

  // Token estimate: ASCII at three characters per token, every other code point one token.
  assert.equal(estimateTokens("a".repeat(16_000)), 5334);
  assert.equal(estimateTokens("比特币"), 3);
  assert.equal(estimateTokens("BTC 涨了"), 4);
  // A 16,000-byte request used to be refused on Gemma (15,000 TPM); it now fits.
  const big = sub("big");
  const bigBody = body(models.x, 16_000 - body(models.x, 0).length);
  assert.equal(Buffer.byteLength(bigBody), 16_000);
  assert.equal((await chatFetch(big, GEMINI_BASE_URL, { body: bigBody }, ok)).status, 200);
  // A single request above the model's per-minute limit is still refused locally.
  let sent = 0;
  await assert.rejects(chatFetch(big, GEMINI_BASE_URL, { body: body(models.telegram, 46_000) },
    async () => { sent++; return ok(); }), capacity("too_large"));
  assert.equal(sent, 0);
  // Not enough tokens left this minute: wait for the window when it fits the queue limit.
  const full = db(big);
  full.prepare("INSERT INTO recent VALUES(?,?,?)").run(models.telegram, Date.now() - 58_500, 14_900);
  full.close();
  await assert.rejects(chatFetch(big, GEMINI_BASE_URL, { body: body(models.telegram, 3000) }, ok, 0),
    capacity("busy"), "a window beyond the queue limit is skipped at once");
  const waitStart = Date.now();
  assert.equal((await chatFetch(big, GEMINI_BASE_URL, { body: body(models.telegram, 3000) }, ok, 5000)).status, 200);
  assert.ok(Date.now() - waitStart >= 1000, "waited for the token window instead of throwing");
  // A request-rate queue beyond the limit still fails fast.
  await assert.rejects(chatFetch(big, GEMINI_BASE_URL, { body: body(models.telegram) }, ok, 0), capacity("busy"));
  // Whatever the caller passes, the total queue never exceeds 65 s.
  const fullMinute = sub("full-minute");
  { const d = (reserveGoogleCall(fullMinute, models.summary, 1), db(fullMinute));
    d.prepare("INSERT INTO recent VALUES(?,?,?)").run(models.summary, Date.now() + 70_000, 239_000); d.close(); }
  await assert.rejects(chatFetch(fullMinute, GEMINI_BASE_URL, { body: body(models.summary, 3000) }, ok, 240_000),
    capacity("busy"), "queue capped at 65 s");
  // The caller aborts before or while queued: capacity skip, never a pause or a failure.
  const aborted = sub("aborted");
  sent = 0;
  await assert.rejects(chatFetch(aborted, GEMINI_BASE_URL, { body: body(models.x), signal: AbortSignal.abort() },
    async () => { sent++; return ok(); }), capacity("busy"));
  reserveGoogleCall(aborted, models.x, 1);
  await assert.rejects(chatFetch(aborted, GEMINI_BASE_URL, { body: body(models.x), signal: AbortSignal.timeout(200) },
    async () => { sent++; return ok(); }, 5000), capacity("busy"));
  assert.equal(sent, 0);
  assert.equal(blockedUntil(aborted, models.x), 0, "no pause after an abort in the queue");

  // Pauses: capped, logged, escalating, cleared on success, never shortening a longer pause.
  const p = sub("pause");
  warnings.length = 0;
  let before = Date.now();
  await chatFetch(p, GEMINI_BASE_URL, { body: body(models.summary) },
    reply(503, "busy", { "retry-after": String(25 * 3600) }));
  let until = blockedUntil(p, models.summary);
  assert.ok(until <= Date.now() + 10 * 60_000 && until >= before + 10 * 60_000 - 50, "25h Retry-After capped at 10 min");
  const logged = JSON.parse(warnings.find(w => w.includes("google_free.paused")));
  assert.equal(logged.model, models.summary);
  assert.equal(logged.reason, "upstream");
  assert.equal(Date.parse(logged.until), until);
  assert.ok(!/fake-google|xxxxxxxx/.test(warnings.join("\n")), "no key or prompt in logs");
  assert.throws(() => reserveGoogleCall(p, models.summary, 1), capacity("paused"));

  const capped = { ...sub("cap"), GOOGLE_AI_PAUSE_CAP_MS: "120000" };
  for (const expected of [60_000, 120_000, 120_000]) {
    unblock(capped); // clear the pause but keep the failure count
    before = Date.now();
    await chatFetch(capped, GEMINI_BASE_URL, { body: body(models.x) }, async () => { throw new TypeError("fetch failed"); })
      .catch(() => {});
    const last = JSON.parse(warnings.at(-1));
    assert.ok(Math.abs(last.pausedMs - expected) < 50 && blockedUntil(capped, models.x) >= before + expected,
      `consecutive failures pause ${expected}ms`);
  }
  assert.equal(JSON.parse(warnings.at(-1)).reason, "network");
  unblock(capped);
  await chatFetch(capped, GEMINI_BASE_URL, { body: body(models.x) }, ok);
  unblock(capped);
  await chatFetch(capped, GEMINI_BASE_URL, { body: body(models.x) }, reply(500));
  assert.ok(Math.abs(JSON.parse(warnings.at(-1)).pausedMs - 60_000) < 50, "success resets the escalation");

  // A long pause written by hand (e.g. skip Gemma for 24h) is kept, not shortened.
  const manual = sub("manual");
  const handSet = Date.now() + 24 * 3600_000;
  // The hand-written pause lands while a request is in flight; its 503 must not shorten it.
  await chatFetch(manual, GEMINI_BASE_URL, { body: body(models.x) }, async () => {
    const r = db(manual); r.prepare("UPDATE budget SET blocked=? WHERE model=?").run(handSet, models.x); r.close();
    return new Response("", { status: 503 });
  });
  assert.throws(() => reserveGoogleCall(manual, models.x, 1), e => capacity("paused")(e) && e.until === handSet);

  // Daily-quota 429: stops until Pacific midnight, beyond the 10-minute cap.
  const daily = sub("daily");
  warnings.length = 0;
  await chatFetch(daily, GEMINI_BASE_URL, { body: body(models.news) }, reply(429,
    JSON.stringify([{ error: { details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] } }]),
    { "retry-after": "30" }));
  const midnight = nextPacificMidnight();
  assert.throws(() => reserveGoogleCall(daily, models.news, 1, Math.min(Date.now() + 11 * 60_000, midnight - 1)),
    e => capacity("daily")(e) && e.until === midnight);
  assert.equal(reserveGoogleCall(daily, models.news, 1, midnight + 1), 0);
  const dailyLog = JSON.parse(warnings.find(w => w.includes("google_free.paused")));
  assert.deepEqual([dailyLog.reason, Date.parse(dailyLog.until)], ["daily_quota", midnight]);
  // A per-minute 429 honours Retry-After (at least a minute) but stays capped.
  await chatFetch(daily, GEMINI_BASE_URL, { body: body(models.summary) }, reply(429, "quota exceeded", { "retry-after": "120" }));
  assert.throws(() => reserveGoogleCall(daily, models.summary, 1), e => e.retryAfterMs > 110_000 && e.retryAfterMs <= 120_000);

  // News keeps a share of 3.1 Flash-Lite that translations cannot use.
  const reserve = sub("reserve");
  const noon = Date.parse("2026-12-20T20:00:00Z"); // 12:00 PST, half the day left
  reserveGoogleCall(reserve, models.news, 1, noon - 600_000);
  setCalls(reserve, models.news, 449);
  assert.equal(reserveGoogleCall(reserve, models.news, 1, noon, "translation"), 0, "449 < 480 - 30");
  assert.throws(() => reserveGoogleCall(reserve, models.news, 1, noon + 60_000, "translation"), capacity("reserved"));
  assert.equal(reserveGoogleCall(reserve, models.news, 1, noon + 60_000), 0, "news still allowed");
  const lastMinute = Date.parse("2026-12-21T07:59:00Z");
  setCalls(reserve, models.news, 474);
  assert.equal(reserveGoogleCall(reserve, models.news, 1, lastMinute, "translation"), 0,
    "the unused share is released by midnight");
  assert.throws(() => reserveGoogleCall(reserve, models.news, 1, lastMinute + 5000, "translation"), capacity("reserved"),
    "but at least 5 calls stay with news");
  assert.equal(reserveGoogleCall({ ...reserve, GOOGLE_AI_NEWS_RESERVE: "3" }, models.news, 1, lastMinute + 10_000,
    "translation"), 0, "the floor never exceeds the configured reserve");

  // Independent Node processes competing for exactly the same time slot.
  const race = () => new Promise((resolve, reject) => {
    const js = 'import {reserveGoogleCall, GOOGLE_MODELS} from "./src/lib/google-free.ts";' +
      'console.log(reserveGoogleCall(process.env, GOOGLE_MODELS.news, 100, 1790000000000))';
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", js],
      { env: { ...originalEnv, SIGNAL_HUB_RUNTIME_DIR: join(root, "race") } });
    let output = "";
    child.stdout.on("data", b => output += b);
    child.on("error", reject);
    child.on("close", code => code ? reject(new Error("quota worker failed")) : resolve(Number(output)));
  });
  assert.deepEqual((await Promise.all([race(), race(), race()])).sort(), [0, 5000, 5000]);

  // Gemma is off by default: Flash-Lite is the only model asked and its own failure decides the backoff.
  {
    process.env = { ...originalEnv, ...sub("tr-solo") };
    delete process.env.GOOGLE_AI_GEMMA_FALLBACK;
    for (const namespace of ["x-pipeline", "telegram-pipeline"]) {
      assert.deepEqual(getTranslationProvider(namespace).fallbacks, []);
    }
    const source = "US spot Ether funds reported net inflows of $200 million this week.";
    const asked = [];
    let reply = () => Response.json({ choices: [{message:{content:"以太"}}] });
    globalThis.fetch = async (_url, init) => { asked.push(JSON.parse(init.body).model); return reply(); };
    assert.equal(await translateText(source + " A"), null);
    assert.equal(isTranslationDeferred(source + " A"), true, "an unusable answer backs off this text");
    assert.equal(await translateText(source + " A"), null);
    assert.deepEqual(asked, [models.news], "a deferred text sends nothing");
    // A 503 pauses the model, not the text; other texts are skipped without a request.
    setCalls(process.env, models.news, 1);
    { const d = db(process.env); d.exec("DELETE FROM recent"); d.close(); }
    reply = () => Response.json([{error:{message:"busy"}}], {status:503});
    assert.equal(await translateText(source + " B"), null);
    assert.equal(isTranslationDeferred(source + " B"), false);
    assert.ok(blockedUntil(process.env, models.news) > Date.now());
    assert.equal(await translateText(source + " C"), null);
    assert.equal(isTranslationDeferred(source + " C"), false);
    assert.deepEqual(asked, [models.news, models.news], "a paused primary gets no extra requests and nothing else is asked");
    process.env.GOOGLE_AI_GEMMA_FALLBACK = "false";
    assert.deepEqual(getTranslationProvider("x-pipeline").fallbacks, []);
  }

  // With GOOGLE_AI_GEMMA_FALLBACK=true: 3.1 Flash-Lite first, then the pipeline's own Gemma, then the other.
  const gemmaEnv = { ...originalEnv, GOOGLE_AI_GEMMA_FALLBACK: "true" };
  process.env = { ...gemmaEnv, ...env };
  assert.deepEqual(getTranslationProvider("x-pipeline").fallbacks, [models.x, models.telegram]);
  assert.deepEqual(getTranslationProvider("telegram-pipeline").fallbacks, [models.telegram, models.x]);
  let calls = [];
  let failing = new Set();
  const text = "US spot Bitcoin funds reported net inflows of $500 million this week.";
  const answer = "美国现货比特币基金本周报告净流入五亿美元。";
  globalThis.fetch = async (url, init) => {
    assert.equal(url, GEMINI_BASE_URL + "/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer fake-google");
    const { model, reasoning_effort } = JSON.parse(init.body);
    calls.push(model);
    if (failing.has(model)) return Response.json([{error:{message:"busy"}}], {status:503});
    if (model.startsWith("gemma-")) assert.equal(reasoning_effort, "none");
    return Response.json({ choices: [{message:{content:"<thought>discard</thought>" + answer}}], usage:{prompt_tokens:32} });
  };
  const [a, b] = await Promise.all([translateText(text), translateText(text)]);
  assert.equal(a.text, answer);
  assert.equal(b.text, answer);
  assert.deepEqual(calls, [models.news], "no Gemma wait when Flash-Lite works");
  assert.equal(isTranslationDeferred(text), false);

  calls = [];
  failing = new Set([models.news]);
  assert.equal((await translateText(text + " 1", {cacheNamespace:"telegram-pipeline"})).text, answer);
  assert.deepEqual(calls, [models.news, models.telegram]);
  // Flash-Lite is now paused; Gemma serves X and the skip is logged once per pause.
  calls = [];
  warnings.length = 0;
  failing = new Set([models.x]);
  assert.equal((await translateText(text + " 2")).text, answer);
  assert.equal((await translateText(text + " 3")).text, answer);
  assert.deepEqual(calls, [models.x, models.telegram, models.telegram]);
  const skips = warnings.filter(w => w.includes("gemini_translation_skip"));
  assert.equal(skips.length, 2, "one skip line for Flash-Lite and one for the newly paused Gemma 31B");
  assert.deepEqual(skips.map(s => JSON.parse(s).reason), ["paused", "paused"]);
  assert.equal(isTranslationDeferred(text + " 3"), false);

  // Flash-Lite has reached the news share: translation goes straight to Gemma.
  process.env = { ...gemmaEnv, ...sub("tr-reserved") };
  reserveGoogleCall(process.env, models.news, 1);
  setCalls(process.env, models.news, 476);
  calls = [];
  warnings.length = 0;
  failing = new Set();
  assert.equal((await translateText(text + " 4")).text, answer);
  assert.deepEqual(calls, [models.x]);
  assert.equal(JSON.parse(warnings.find(w => w.includes("gemini_translation_skip"))).reason, "reserved");

  // Flash-Lite's window does not fit the queue limit: skip at once to an idle Gemma,
  // without pausing the healthy model or deferring the text.
  process.env = { ...gemmaEnv, ...sub("tr-busy") };
  const crowd = (model, tokens) => {
    reserveGoogleCall(process.env, model, 1, Date.now() - 61_000);
    const d = db(process.env);
    d.prepare("INSERT INTO recent VALUES(?,?,?)").run(model, Date.now() - 1000, tokens);
    d.close();
  };
  crowd(models.news, 239_990);
  calls = [];
  warnings.length = 0;
  const busyStart = Date.now();
  assert.equal((await translateText(text + " 5")).text, answer);
  assert.ok(Date.now() - busyStart < 3000, "did not wait out the Flash-Lite window");
  assert.deepEqual(calls, [models.x]);
  assert.equal(blockedUntil(process.env, models.news), 0);
  assert.ok(!warnings.some(w => w.includes("google_free.paused")));
  assert.equal(isTranslationDeferred(text + " 5"), false);
  // Every model busy: no translation now, but no pause and no per-text backoff either.
  crowd(models.x, 14_990);
  crowd(models.telegram, 14_990);
  calls = [];
  assert.equal(await translateText(text + " 6"), null);
  assert.deepEqual(calls, []);
  assert.ok(!warnings.some(w => w.includes("google_free.paused") || w.includes("translation_failure")));
  assert.equal(isTranslationDeferred(text + " 6"), false);
  process.env = { ...gemmaEnv, ...env };

  const init = {body: JSON.stringify({ model: models.summary })};
  reserveGoogleCall(env, models.summary, 1);
  await assert.rejects(chatFetch(env, GEMINI_BASE_URL, init, globalThis.fetch, 0), GoogleCapacityError);

  const item = {id:"test", coins:[], channels:[], title:"routine", original:"routine", publishedAt:Date.now()};
  const newsEnv = {...env, SIGNAL_HUB_RUNTIME_DIR: join(root, "news")};
  await analyzeNewsPairs({feed:()=>({items:[item]}), saveAiPairs:()=>true}, {
    env: newsEnv, fetch: async (url, init) => {
      assert.equal(JSON.parse(init.body).model, models.news);
      return Response.json({choices:[{message:{content:'{"symbols":[]}'}}]});
    }
  });
  console.log("ok - Google free models, cross-process quotas, capped pauses, token estimate, news reserve, fallbacks");
} finally {
  console.warn = originalWarn;
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
  rmSync(root,{recursive:true,force:true});
}
