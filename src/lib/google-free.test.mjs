import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_BASE_URL } from "./dedicated-ai.ts";
import { chatFetch, reserveGoogleCall, GOOGLE_MODELS as models, GoogleCapacityError } from "./google-free.ts";
import { translateText, isTranslationDeferred } from "./translate.ts";
import { analyzeNewsPairs } from "./eqn-news-ai.ts";

const root = mkdtempSync(join(tmpdir(), "google-free-"));
const env = { SIGNAL_HUB_RUNTIME_DIR: root, GOOGLE_AI_FREE_ROUTING: "true",
  ALPHA_SUMMARY_BASE_URL: GEMINI_BASE_URL, ALPHA_SUMMARY_API_KEY: "fake-google",
  ALPHA_SUMMARY_MODEL: models.summary, AI_TRANSLATION_PROVIDER: "gemini" };
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
try {
  const clock = { ...env, SIGNAL_HUB_RUNTIME_DIR: join(root, "clock") };
  const start = Date.parse("2026-07-12T06:50:00Z");
  assert.equal(reserveGoogleCall(clock, models.x, 9000, start), 0);
  assert.equal(reserveGoogleCall(clock, models.x, 300, start + 10), 2490);
  assert.equal(reserveGoogleCall(clock, models.telegram, 300, start + 10), 0);
  assert.equal(reserveGoogleCall(clock, models.x, 7000, start + 3000), 57000);
  assert.equal(reserveGoogleCall(clock, models.x, 7000, start + 60000), 0);
  assert.throws(() => reserveGoogleCall(clock, models.x, 16000, start), GoogleCapacityError);
  assert.throws(() => reserveGoogleCall(clock, "unknown", 1, start), GoogleCapacityError);
  for (let i = 0; i < 18; i++) assert.equal(reserveGoogleCall(clock, models.brief, 12, start + i * 16000), 0);
  assert.throws(() => reserveGoogleCall(clock, models.brief, 1, start + 300000), GoogleCapacityError);
  assert.equal(reserveGoogleCall(clock, models.brief, 1, start + 600000), 0, "Pacific midnight");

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

  process.env = { ...originalEnv, ...env };
  const calls = [];
  const text = "US spot Bitcoin funds reported net inflows of $500 million this week.";
  const answer = "美国现货比特币基金本周报告净流入五亿美元。";
  globalThis.fetch = async (url, init) => {
    assert.equal(url, GEMINI_BASE_URL + "/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer fake-google");
    const { model, reasoning_effort } = JSON.parse(init.body);
    calls.push(model);
    if (model === models.x) return Response.json([{error:{message:"busy"}}], {status:503});
    if (model === models.telegram) assert.equal(reasoning_effort, "none");
    return Response.json({ choices: [{message:{content:"<thought>discard</thought>" + answer}}], usage:{prompt_tokens:32} });
  };
  const [a, b] = await Promise.all([translateText(text), translateText(text)]);
  assert.equal(a.text, answer);
  assert.equal(b.text, answer);
  assert.deepEqual(calls, [models.x, models.news]);
  assert.equal(isTranslationDeferred(text), false);
  assert.throws(() => reserveGoogleCall(env, models.x, 1), GoogleCapacityError);
  assert.equal((await translateText(text, {cacheNamespace:"telegram-pipeline"})).text, answer);
  assert.equal(calls.at(-1), models.telegram);
  const init = {body: JSON.stringify({ model: models.news })};
  await assert.rejects(chatFetch(env, GEMINI_BASE_URL, init, globalThis.fetch, 0), GoogleCapacityError);

  const item = {id:"test", coins:[], channels:[], title:"routine", original:"routine", publishedAt:Date.now()};
  const newsEnv = {...env, SIGNAL_HUB_RUNTIME_DIR: join(root, "news")};
  await analyzeNewsPairs({feed:()=>({items:[item]}), saveAiPairs:()=>true}, {
    env: newsEnv, fetch: async (url, init) => {
      assert.equal(JSON.parse(init.body).model, models.news);
      return Response.json({choices:[{message:{content:'{"symbols":[]}'}}]});
    }
  });
  await chatFetch(env, GEMINI_BASE_URL, {body:JSON.stringify({model:models.summary})},
    async () => Response.json([{error:{message:"quota exceeded"}}], {status:429,headers:{"retry-after":"120"}}));
  assert.throws(() => reserveGoogleCall(env, models.summary, 1), e=> e.retryAfterMs > 110000);
  console.log("ok - Google free models, cross-process quotas, fallbacks and cooldowns");
} finally {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
  rmSync(root,{recursive:true,force:true});
}
