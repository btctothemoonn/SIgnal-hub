import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  getAlphaSummaryDbPath,
  getAlphaSummaryBaseUrl,
  getAlphaSummaryModel,
  getAlphaSummaryProviderCandidates,
  getAlphaSummaryPeriod,
  getAlphaSummaryRefreshIntervalMs,
  isDeepSeekBaseUrl,
  isMiniMaxBaseUrl,
  normalizeAlphaSummaryAudience,
  parseAlphaSummaryContent,
  shouldReuseCachedAlphaSummary,
} from "./alpha-summary.ts";

const source = readFileSync(new URL("./alpha-summary.ts", import.meta.url), "utf8");
assert.doesNotMatch(source, /function shanghaiLocalToUtcIso/);

const now = new Date("2026-05-07T04:00:00.000Z");

for (const [scope, interval] of [["12h", 8_400_000], ["today", 8_400_000], ["3d", 25_200_000], ["7d", 100_800_000]]) {
  assert.equal(getAlphaSummaryRefreshIntervalMs({}, scope), interval);
  const snapshot = { success: true, generatedAt: now.toISOString(), period: {} };
  assert.equal(shouldReuseCachedAlphaSummary({ snapshot, now: new Date(now.getTime() + interval - 1), env: {}, scope }), true);
  assert.equal(shouldReuseCachedAlphaSummary({ snapshot, now: new Date(now.getTime() + interval), env: {}, scope }), false);
}
assert.equal(getAlphaSummaryRefreshIntervalMs({ AI_SUMMARY_REFRESH_INTERVAL_MS: "9000000" }), 9_000_000);

// The STOCKS audience was retired with the /stocks page (2026-12-08); old values fall back.
assert.equal(normalizeAlphaSummaryAudience("stocks"), "signals");
assert.equal(normalizeAlphaSummaryAudience("bad"), "signals");
assert.equal(isMiniMaxBaseUrl("https://api.minimax.io/v1"), true);
assert.equal(isMiniMaxBaseUrl("https://api.minimaxi.com/v1"), true);
assert.equal(isMiniMaxBaseUrl("https://api.openai.com/v1"), false);
assert.equal(isDeepSeekBaseUrl("https://api.deepseek.com"), true);
assert.equal(isDeepSeekBaseUrl("https://api.deepseek.com/v1"), true);
assert.equal(isDeepSeekBaseUrl("https://api.openai.com/v1"), false);
assert.equal(
  getAlphaSummaryBaseUrl({
    AI_SUMMARY_API_KEY: "minimax-key",
    AI_SUMMARY_BASE_URL: "https://api.minimaxi.com/v1",
  }),
  "https://api.minimaxi.com/v1",
);
assert.equal(
  getAlphaSummaryModel({
    AI_SUMMARY_API_KEY: "minimax-key",
    AI_SUMMARY_BASE_URL: "https://api.minimaxi.com/v1",
    AI_SUMMARY_MODEL: "MiniMax-M3",
  }),
  "MiniMax-M3",
);
assert.deepEqual(
  getAlphaSummaryProviderCandidates({
    AI_SUMMARY_API_KEY: "minimax-key",
    AI_SUMMARY_BASE_URL: "https://api.minimaxi.com/v1",
    AI_SUMMARY_MODEL: "MiniMax-M2.7",
    AI_SUMMARY_FALLBACK_API_KEY: "deepseek-key",
    AI_SUMMARY_FALLBACK_BASE_URL: "https://api.deepseek.com",
    AI_SUMMARY_FALLBACK_MODEL: "deepseek-v4-flash",
  }).map(({ id, baseUrl, model }) => ({ id, baseUrl, model })),
  [
    {
      id: "minimax",
      baseUrl: "https://api.minimaxi.com/v1",
      model: "MiniMax-M2.7",
    },
    {
      id: "deepseek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
    },
  ],
);
assert.match(getAlphaSummaryDbPath({}), /signal-summary\.sqlite$/);
const repairedSummary = parseAlphaSummaryContent(`{
  "headline": "summary",
  "stocks": [{
    "target": "NVDA"
    "opinions": [{
      "author": "@analyst"
      "view": "first"
    }, {
      "author": "@other",
      "view": "second"
    }]
  }],
  "crypto": [],
}`);
assert.equal(repairedSummary.stocks[0].target, "NVDA");
assert.deepEqual(repairedSummary.stocks[0].opinions, [
  { author: "@analyst", view: "first" },
  { author: "@other", view: "second" },
]);

const wrappedSummary = parseAlphaSummaryContent(`<think>drafting</think>
{
  "headline": "wrapped",
  "stocks": [{
    "target": "NVDA",
    "opinions": [{ "author": "@analyst", "view": "view" }]
  }],
  "crypto": []
}
extra diagnostic {"ignored": true}`);
assert.equal(wrappedSummary.headline, "wrapped");
assert.equal(wrappedSummary.stocks[0].opinions[0].author, "@analyst");

const reusableCachePeriod = getAlphaSummaryPeriod({ now });
assert.equal(
  shouldReuseCachedAlphaSummary({
    snapshot: {
      success: false,
      status: "error",
      configured: true,
      period: reusableCachePeriod,
      generatedAt: now.toISOString(),
      model: "chatgpt/gpt-5.2-instant",
      itemCount: 12,
      sourceCounts: { telegram: 6, x: 6 },
      summary: null,
      error: "AI summary returned empty content",
    },
    now,
    env: {},
    scope: "12h",
  }),
  false,
);
assert.equal(
  shouldReuseCachedAlphaSummary({
    snapshot: {
      success: false,
      status: "error",
      configured: true,
      period: reusableCachePeriod,
      generatedAt: now.toISOString(),
      model: "chatgpt/gpt-5.2-instant",
      itemCount: 12,
      sourceCounts: { telegram: 6, x: 6 },
      summary: {
        headline: "cached headline",
        authors: [],
        consensus: [],
        risks: [],
        watchlist: [],
      },
      error: "temporary provider error",
    },
    now,
    env: {},
    scope: "12h",
  }),
  true,
);

const rollingWindowNow = new Date("2026-05-07T06:34:56.000Z");
const rolling12hPeriod = getAlphaSummaryPeriod({
  now: rollingWindowNow,
  scope: "12h",
});
assert.equal(rolling12hPeriod.label, "最近 12 小时");
assert.equal(
  rolling12hPeriod.startAt,
  new Date(rollingWindowNow.getTime() - 12 * 60 * 60 * 1000).toISOString(),
);
assert.equal(rolling12hPeriod.endAt, rollingWindowNow.toISOString());

const rolling24hPeriod = getAlphaSummaryPeriod({
  now: rollingWindowNow,
  scope: "today",
});
assert.equal(rolling24hPeriod.label, "最近 24 小时");
assert.equal(
  rolling24hPeriod.startAt,
  new Date(rollingWindowNow.getTime() - 24 * 60 * 60 * 1000).toISOString(),
);
assert.equal(rolling24hPeriod.endAt, rollingWindowNow.toISOString());

console.log("ok - alpha summary");
