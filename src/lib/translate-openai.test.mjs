import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAiUsageSummary } from "./ai-usage.ts";
import { getTranslationProviderNames, translateText } from "./translate.ts";

const dir = mkdtempSync(join(tmpdir(), "translate-openai-"));
const originalFetch = globalThis.fetch;
const originalEnv = process.env;
const calls = [];
const text = "US spot bitcoin ETFs took in $571M this week, ending a six-week run of outflows.";
try {
  process.env = {
    ...originalEnv, SIGNAL_HUB_RUNTIME_DIR: dir,
    AI_TRANSLATION_PROVIDER: "openai", AI_TRANSLATION_MODEL: "MiniMax-M3",
    AI_TRANSLATION_BASE_URL: "https://api.minimaxi.com/v1", MINIMAX_API_KEY: "minimax-test",
    ALPHA_SUMMARY_BASE_URL: "https://api.openai.com/v1", ALPHA_SUMMARY_API_KEY: "openai-test",
    ALPHA_SUMMARY_MODEL: "gpt-6.2-sol", AI_TRANSLATION_MAX_TOKENS: "1732",
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({
      usage: { prompt_tokens: 20, completion_tokens: 32, total_tokens: 52 },
      choices: [{ message: { content: "美国现货比特币 ETF 本周净流入 5.71 亿美元，结束了连续六周的资金外流。" } }],
    });
  };
  const result = await translateText(text);
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer openai-test");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "gpt-5.4-mini");
  assert.equal(body.reasoning_effort, "none");
  assert.equal(body.max_completion_tokens, 1732);
  for (const field of ["max_tokens", "thinking", "temperature"]) assert.ok(!(field in body));
  assert.equal(result?.provider, "openai");
  assert.deepEqual(getTranslationProviderNames(), ["openai"]);
  assert.equal(readAiUsageSummary().byProvider[0].providerId, "openai");
  assert.equal(process.env.ALPHA_SUMMARY_MODEL, "gpt-6.2-sol");

  process.env.ALPHA_SUMMARY_BASE_URL = "https://example.org/v1";
  assert.equal(await translateText(text + " Extra.", { cacheNamespace: "wrong-url" }), null);
  process.env.ALPHA_SUMMARY_BASE_URL = "https://api.openai.com/v1";
  delete process.env.ALPHA_SUMMARY_API_KEY;
  assert.equal(await translateText(text + " Missing key."), null);
  assert.equal(calls.length, 1, "no fallback or cross-provider credential reuse");
  process.env.AI_TRANSLATION_PROVIDER = "gemini";
  process.env.ALPHA_SUMMARY_API_KEY = "google-test";
  assert.equal(await translateText(text, { cacheNamespace: "wrong-provider" }), null);
  assert.equal(calls.length, 1);
  process.env.ALPHA_SUMMARY_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
  process.env.ALPHA_SUMMARY_MODEL = "gemini-3.5-flash-lite";
  assert.equal((await translateText(text))?.provider, "gemini");
  assert.deepEqual(getTranslationProviderNames(), ["gemini"]);
  assert.equal(calls[1].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(calls[1].init.headers.Authorization, "Bearer google-test");
  const googleBody = JSON.parse(calls[1].init.body);
  assert.equal(googleBody.model, "gemini-3.1-flash-lite");
  assert.equal(googleBody.max_tokens, 1732);
  for (const field of ["thinking", "reasoning_effort", "max_completion_tokens"]) assert.ok(!(field in googleBody));
  delete process.env.AI_TRANSLATION_PROVIDER;
  assert.deepEqual(getTranslationProviderNames(), ["minimax"]);
  assert.equal((await translateText(text))?.provider, "minimax");
} finally {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
  rmSync(dir, { recursive: true, force: true });
}
