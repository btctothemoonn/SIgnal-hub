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
    ? Response.json({ symbols: [{ symbol: "DOGEUSDT", baseAsset: "DOGE", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }] })
    : Response.json([{ universe: [{ name: "DOGE", isDelisted: true }] }, [{}]]) });
  const env = { AI_SUMMARY_MODEL: "MiniMax-M3", AI_SUMMARY_API_KEY: "test", AI_SUMMARY_BASE_URL: "https://example.test" };
  const response = content => Response.json({ choices: [{ message: { content } }] });
  const run = content => analyzeNewsPairs(store, { market, env, fetch: async () => response(content) });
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
} finally { store.close(); }
