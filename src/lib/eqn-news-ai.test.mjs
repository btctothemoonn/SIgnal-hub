import assert from "node:assert/strict";
import { openEqnNewsStore } from "./eqn-news-store.ts";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { createEqnMarketClient } from "./eqn-news-market.ts";
import * as client from "./news-terminal-client.ts";

const store = openEqnNewsStore(":memory:");
const now = Date.now();
const story = (no, zh, coins = [], channels = ["main"]) => normalizeEqnNews({
  no, zh, coins, channels, source: "wire", time: new Date(now - no * 1000).toISOString(),
}, "mcp", now);
try {
  const news = story(1, "比特币和狗狗币 ETF 新进展", ["BTC"]);
  store.upsert(news);
  store.upsert(story(2, "DOGEUSDT 价格监测", ["DOGE"], ["pricechange"]));
  store.upsert(story(3, "例行维护"));
  const before = store.feedRevision();
  const { analyzeNewsPairs } = await import("./eqn-news-ai.ts");
  const market = createEqnMarketClient({ fetch: async url => url.includes("exchangeInfo")
    ? Response.json({ symbols: [{ symbol: "DOGEUSDT", baseAsset: "DOGE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }] })
    : Response.json([{ universe: [{ name: "DOGE", isDelisted: true }] }, [{}]]) });
  const shared = { AI_SUMMARY_MODEL: "MiniMax-M3", AI_SUMMARY_API_KEY: "test", AI_SUMMARY_BASE_URL: "https://example.test" };
  const env = { ...shared, ALPHA_SUMMARY_MODEL: "gpt-6.2-sol", ALPHA_SUMMARY_API_KEY: "news-test",
    ALPHA_SUMMARY_BASE_URL: "https://api.openai.com/v1/", ALPHA_SUMMARY_REASONING_EFFORT: "low" };
  for (const config of [shared, { ...env, ALPHA_SUMMARY_BASE_URL: "https://example.test/v1" }, { ...env, ALPHA_SUMMARY_API_KEY: "" }]) {
    assert.equal(await analyzeNewsPairs(store, { env: config, fetch: async () => assert.fail("Do not use shared or untrusted endpoints") }), null);
  }
  const response = content => Response.json({ choices: [{ message: { content } }] });
  const run = content => analyzeNewsPairs(store, { market, env, fetch: async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer news-test");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.response_format.type, "json_object");
    assert.ok(body.max_completion_tokens > 0);
    for (const key of ["temperature", "thinking", "max_tokens", "reasoning_split"]) assert.ok(!(key in body));
    return response(content);
  } });
  await assert.rejects(analyzeNewsPairs(store, {
    env, fetch: async () => new Response(null, { status: 402 }),
  }), { status: 402, retryAfterMs: 900000 });
  assert.equal(store.get("1").aiPairs, undefined);
  await assert.rejects(run("malformed"));
  assert.equal(store.feedRevision(), before);
  await run('{"symbols":["BTC","DOGE","DOGE","NOTREAL","BAD/USDT"]}');
  assert.ok(store.feedRevision() > before);
  const updated = store.feed().items[0];
  assert.deepEqual(updated.coins, news.coins);
  assert.equal(updated.score, news.score);
  assert.deepEqual(updated.aiPairs, [{ symbol: "DOGE", venue: "binance", pair: "DOGEUSDT" }]);
  assert.equal(client.newsAiPairs(updated, "hyperliquid").length, 0);
  assert.equal(client.newsAiPairs(updated, "binance")[0].pair, "DOGEUSDT");
  const reading = client.refreshNewsPairs([news, story(9, "历史")], [story(8, "新到"), updated]);
  assert.deepEqual(reading.map(item => item.id), ["1", "9"]);
  assert.deepEqual(reading[0].aiPairs, updated.aiPairs);
  assert.equal(client.refreshNewsPairs([story(1, "另一版本")], [updated])[0].aiPairs, undefined);
  store.upsert(news);
  assert.deepEqual(store.get("1").aiPairs, updated.aiPairs);
  await run('{"symbols":[]}');
  assert.deepEqual(store.get("3").aiPairs, []);
  assert.equal(store.get("2").aiPairs, undefined);
  assert.equal(await run("should never request again"), null);
  const revised = story(1, "修订后仅涉及比特币", ["BTC"]);
  store.upsert(revised);
  store.saveAiPairs(news, updated.aiPairs);
  assert.equal(store.get("1").aiPairs, undefined, "late results cannot attach to changed text");
  const google = { ...env, ALPHA_SUMMARY_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    ALPHA_SUMMARY_MODEL: "gemini-3.5-flash-lite", ALPHA_SUMMARY_API_KEY: "google-test" };
  await assert.rejects(analyzeNewsPairs(store, { env: google, fetch: async () => new Response(null, { status: 429 }) }),
    { status: 429, retryAfterMs: 900000 });
  const result = await analyzeNewsPairs(store, { env: google, fetch: async (url, init) => {
    assert.equal(url, google.ALPHA_SUMMARY_BASE_URL + "chat/completions");
    assert.equal(init.headers.Authorization, "Bearer google-test");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "gemini-3.5-flash-lite");
    assert.equal(body.max_tokens, 1024);
    assert.ok(!("reasoning_effort" in body));
    return response('{"symbols":[]}');
  } });
  assert.equal(result.pairs, 0);
} finally { store.close(); }
