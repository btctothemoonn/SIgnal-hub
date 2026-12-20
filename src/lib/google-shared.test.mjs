import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAlphaSummaryProviderCandidates } from "./alpha-summary.ts";
import { GEMINI_BASE_URL } from "./dedicated-ai.ts";
import { aiRewrite } from "./altcoin-probe-worker.ts";
import { collectIndependentDailyBriefCandidates } from "./daily-brief-independent-sources.ts";
import { runDailyBriefIntraday } from "./daily-brief-intraday.ts";
import { reserveGoogleCall } from "./google-free.ts";

const root = mkdtempSync(join(tmpdir(), "hub-shared-"));
const originalFetch = globalThis.fetch;
const originalEnv = process.env;
try {
  process.env = { ...process.env, SIGNAL_HUB_RUNTIME_DIR: root };
  const env = {
    SIGNAL_HUB_RUNTIME_DIR: root, GOOGLE_AI_FREE_ROUTING: "true", AI_SUMMARY_PROVIDER: "gemini",
    ALPHA_SUMMARY_BASE_URL: GEMINI_BASE_URL + "/", ALPHA_SUMMARY_API_KEY: "google-test",
    MINIMAX_API_KEY: "sk-cp-test", MINIMAX_WEB_SEARCH_API_KEY: "sk-cp-test",
    AI_SUMMARY_API_KEY: "paid", AI_SUMMARY_FALLBACK_API_KEY: "paid-backup", DEEPSEEK_API_KEY: "paid",
    DAILY_BRIEF_DB: join(root, "brief.sqlite"), DAILY_BRIEF_NEWS_PUSH_ENABLED: "true",
  };
  const model = "gemini-3.5-flash-lite";
  assert.deepEqual(getAlphaSummaryProviderCandidates(env), [{ id: "gemini", baseUrl: GEMINI_BASE_URL, apiKey: "google-test", model }]);
  for (const change of [{ALPHA_SUMMARY_BASE_URL: "https://example.org/v1"}, {ALPHA_SUMMARY_API_KEY:""}, {GOOGLE_AI_FREE_ROUTING:"false"}]) {
    assert.deepEqual(getAlphaSummaryProviderCandidates({...env,...change}), []);
  }
  const requests = [];
  await collectIndependentDailyBriefCandidates({
    env: {...env, DAILY_BRIEF_REUTERS_AP_RSS_ENABLED: "false", DAILY_BRIEF_BLOCKBEATS_ENABLED: "false"},
    fetchFn: async url => { requests.push(url); return Response.json({}); },
  });
  assert.deepEqual(requests, [], "no MiniMax search when RSS is unavailable");
  const response = content => Response.json({choices:[{message:{content:JSON.stringify(content)}}]});
  const check = (url, init) => {
    assert.equal(url, GEMINI_BASE_URL + "/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer google-test");
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    assert.equal(body.response_format.type, "json_object");
    assert.ok(!("thinking" in body || "reasoning_split" in body));
  };
  globalThis.fetch = async (url,init) => {
    check(url,init);
    return response({assessments:[]});
  };
  const now = new Date("2026-11-30T00:45:00Z");
  const result = await runDailyBriefIntraday({env,now,collect:async()=>[{
    id:"rss1",url:"https://reuters.com/story",source:"Reuters",title:"Routine update",
    publishedAt:"2026-11-30T00:40:00Z",publicationTimeBasis:"publication"
  }]});
  assert.deepEqual(result,{assessed:1,pushed:0});
  assert.ok(reserveGoogleCall(env,model,1) > 0, "intraday uses the shared limit");
  const probeEnv = {...env,SIGNAL_HUB_RUNTIME_DIR:join(root,"probe")};
  const card = {symbol:"TEST",tag:"转入交易所",path:[],verdictSource:"rule"};
  const rewritten = await aiRewrite(card,probeEnv,async (url,init)=>{
    check(url,init);
    return response({verdict:"已核实",why:["甲","乙"],next:["丙","丁"]});
  });
  assert.equal(rewritten.verdictSource,"gemini");
  console.log("ok - shared Gemini, isolated credentials, quota accounting, no paid fallback");
} finally {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
  rmSync(root,{recursive:true,force:true});
}
