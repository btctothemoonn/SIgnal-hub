import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAiUsageSummary } from "./ai-usage.ts";
import * as translateModule from "./translate.ts";

const { cleanTranslationText, translateText } = translateModule;

const originalFetch = globalThis.fetch;
const originalEnv = {
  SIGNAL_HUB_RUNTIME_DIR: process.env.SIGNAL_HUB_RUNTIME_DIR,
  AI_TRANSLATION_ALLOW_SUMMARY_KEY: process.env.AI_TRANSLATION_ALLOW_SUMMARY_KEY,
  AI_TRANSLATION_API_KEY: process.env.AI_TRANSLATION_API_KEY,
  AI_TRANSLATION_BASE_URL: process.env.AI_TRANSLATION_BASE_URL,
  AI_TRANSLATION_MODEL: process.env.AI_TRANSLATION_MODEL,
  TRANSLATION_PROVIDERS: process.env.TRANSLATION_PROVIDERS,
  MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
  AI_SUMMARY_API_KEY: process.env.AI_SUMMARY_API_KEY,
  AI_SUMMARY_BASE_URL: process.env.AI_SUMMARY_BASE_URL,
  AI_SUMMARY_MODEL: process.env.AI_SUMMARY_MODEL,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  OPENAI_MODEL: process.env.OPENAI_MODEL,
};

const finalTranslation =
  "NVDA \u4f9b\u5e94\u5546\u68c0\u67e5\u4e0a\u4fee\uff0c\u4e91\u8d44\u672c\u5f00\u652f\u4ecd\u7136\u5f3a\u52b2\u3002";
delete process.env.TRANSLATION_PROVIDERS;
process.env.MINIMAX_API_KEY = "test-key";
process.env.TRANSLATION_PROVIDERS = "google,minimax,mymemory";
assert.deepEqual(translateModule.getTranslationProviderNames(), ["minimax"]);
assert.equal(
  cleanTranslationText(
    "\u6700\u7ec8\u8bd1\u6587\uff1a\u201cNVDA \u4f9b\u5e94\u94fe\u9700\u6c42\u4ecd\u5f3a\u52b2\u3002\u201d",
  ),
  "NVDA \u4f9b\u5e94\u94fe\u9700\u6c42\u4ecd\u5f3a\u52b2\u3002",
);
const requests = [];
const usageDir = mkdtempSync(join(tmpdir(), "translate-usage-"));
process.env.SIGNAL_HUB_RUNTIME_DIR = usageDir;
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), init });
  return Response.json({
    usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    choices: [
      {
        message: {
          content: `<think>I should translate this financial update directly.</think>\nTranslation: ${finalTranslation}`,
        },
      },
    ],
  });
};

process.env.TRANSLATION_PROVIDERS = "minimax";
process.env.MINIMAX_API_KEY = "test-key";
process.env.AI_SUMMARY_BASE_URL = "https://api.minimaxi.com/v1";
process.env.AI_SUMMARY_MODEL = "MiniMax-M2.7";

try {
  const translated = await translateText(
    "NVDA supplier checks raised. Cloud capex remains strong.",
    {
      targetLanguage: "zh-CN",
      cacheNamespace: `translate-test-${Date.now()}`,
    },
  );

  assert.equal(translated?.provider, "minimax");
  assert.equal(translated?.sourceLanguage, "auto");
  assert.equal(translated?.targetLanguage, "zh-CN");
  assert.equal(translated?.text, finalTranslation);
  assert.equal(translated?.text.includes("<think>"), false);
  assert.equal(requests.length, 1);
  const usage = readAiUsageSummary().totals;
  assert.equal(usage.totalTokens, 19);
  assert.ok(Number.isFinite(usage.avgDurationMs) && usage.avgDurationMs >= 0);
  assert.equal(requests[0].url, "https://api.minimaxi.com/v1/chat/completions");
  const body = JSON.parse(String(requests[0].init.body));
  assert.equal(body.model, "MiniMax-M3");
  assert.deepEqual(body.thinking, { type: "disabled" }, "MiniMax reasoning is disabled for translation");
  assert.ok(body.messages[1].content.includes("NVDA supplier checks raised"));
} finally {
  rmSync(usageDir, { recursive: true, force: true });
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

const summaryOnlyRequests = [];
globalThis.fetch = async (url, init) => {
  summaryOnlyRequests.push({ url: String(url), init });
  return Response.json({
    choices: [{ message: { content: finalTranslation } }],
  });
};

process.env.TRANSLATION_PROVIDERS = "minimax";
delete process.env.AI_TRANSLATION_ALLOW_SUMMARY_KEY;
delete process.env.AI_TRANSLATION_API_KEY;
delete process.env.AI_TRANSLATION_BASE_URL;
delete process.env.AI_TRANSLATION_MODEL;
delete process.env.MINIMAX_API_KEY;
process.env.AI_SUMMARY_API_KEY = "summary-only-key";
process.env.AI_SUMMARY_BASE_URL = "http://127.0.0.1:1435/v1";
process.env.AI_SUMMARY_MODEL = "chatgpt/gpt-5.2-instant";

try {
  const translated = await translateText(
    "NVDA supplier checks raised. Cloud capex remains strong.",
    {
      targetLanguage: "zh-CN",
      cacheNamespace: `translate-summary-key-test-${Date.now()}`,
    },
  );

  assert.equal(translated, null);
  assert.equal(summaryOnlyRequests.length, 0);

  process.env.AI_TRANSLATION_API_KEY = `test-quota-${Date.now()}`;
  let quotaRequests = 0;
  globalThis.fetch = async () => {
    quotaRequests += 1;
    return Response.json({ error: { code: "insufficient_quota" } }, { status: 429 });
  };
  assert.equal(await translateText("Crude oil futures rose after the inventory report."), null);
  assert.equal(await translateText("Copper futures slipped ahead of the market open."), null);
  assert.equal(quotaRequests, 1);
  const originalNow = Date.now;
  const started = originalNow();
  try {
    Date.now = () => started + 6 * 60_000;
    await translateText("Gold futures advanced after the inventory report.");
    assert.equal(quotaRequests, 2);
  } finally {
    Date.now = originalNow;
  }
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

console.log("ok - translate minimax provider");
