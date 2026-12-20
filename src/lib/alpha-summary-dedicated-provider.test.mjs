import assert from "node:assert/strict";
import {
  getAlphaSummaryProviderCandidates,
  getAlphaSummaryRequestProviders,
  requestAiSummary,
} from "./alpha-summary.ts";
import { isQuotaExhaustedError, resetAiProviderCircuitBreakers } from "./ai-provider-fallback.ts";

const shared = {
  AI_SUMMARY_API_KEY: "minimax-key",
  AI_SUMMARY_BASE_URL: "https://api.minimaxi.com/v1",
  AI_SUMMARY_MODEL: "MiniMax-M3",
};
const dedicated = {
  ...shared,
  ALPHA_SUMMARY_API_KEY: "openai-key",
  ALPHA_SUMMARY_BASE_URL: "https://api.openai.com/v1/",
  ALPHA_SUMMARY_MODEL: "gpt-6.2-sol",
  ALPHA_SUMMARY_REASONING_EFFORT: "low",
};

// Without the dedicated settings the summary keeps the shared provider.
assert.deepEqual(getAlphaSummaryRequestProviders(shared), getAlphaSummaryProviderCandidates(shared));
assert.deepEqual(
  getAlphaSummaryRequestProviders({ ...shared, ALPHA_SUMMARY_API_KEY: "openai-key" }),
  getAlphaSummaryProviderCandidates(shared),
  "a key without a model must not switch providers",
);

// The dedicated provider goes first and the shared provider stays as fallback;
// the shared candidates used by every other AI feature are unchanged.
assert.deepEqual(getAlphaSummaryRequestProviders(dedicated), [
  { id: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKey: "openai-key", model: "gpt-6.2-sol" },
  { id: "minimax", baseUrl: "https://api.minimaxi.com/v1", apiKey: "minimax-key", model: "MiniMax-M3" },
]);
assert.equal(getAlphaSummaryProviderCandidates(dedicated)[0].model, "MiniMax-M3");

assert.equal(isQuotaExhaustedError("AI summary HTTP 429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)"), true);
assert.equal(isQuotaExhaustedError("AI summary HTTP 429 Rate limit reached for gpt-6.2-sol (rate_limit_exceeded)"), false);

const valid = JSON.stringify({ headline: "ok", stocks: [], crypto: [] });
const originalFetch = globalThis.fetch;
let calls = [];
let openAiQuotaExhausted = false;
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: JSON.parse(init.body) });
  if (String(url).startsWith("https://api.openai.com") && openAiQuotaExhausted) {
    return Response.json(
      { error: { message: "You exceeded your current quota, please check your plan and billing details.", code: "insufficient_quota" } },
      { status: 429 },
    );
  }
  return Response.json({ choices: [{ message: { content: valid } }] });
};
try {
  resetAiProviderCircuitBreakers();
  const result = await requestAiSummary({ prompt: "Summarize supplied messages", env: dedicated });
  assert.equal(result.provider.model, "gpt-6.2-sol");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal("temperature" in calls[0].body, false, "OpenAI reasoning models reject temperature 0.2");
  assert.equal(calls[0].body.reasoning_effort, "low");
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });

  // Exhausted OpenAI credit falls back to the shared MiniMax provider.
  calls = [];
  openAiQuotaExhausted = true;
  const fallback = await requestAiSummary({ prompt: "Summarize supplied messages", env: dedicated });
  assert.equal(fallback.provider.model, "MiniMax-M3");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://api.minimaxi.com/v1/chat/completions");
  assert.equal(calls[1].body.temperature, 0.2);
  assert.equal("reasoning_effort" in calls[1].body, false);

  const google = { ...dedicated, ALPHA_SUMMARY_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    ALPHA_SUMMARY_MODEL: "gemini-3.5-flash-lite", ALPHA_SUMMARY_API_KEY: "google-test" };
  assert.deepEqual(getAlphaSummaryRequestProviders({ ...google, ALPHA_SUMMARY_BASE_URL: "" }), []);
  calls = [];
  assert.equal((await requestAiSummary({ prompt: "Test", env: google })).provider.id, "gemini");
  assert.equal(calls[0].url, google.ALPHA_SUMMARY_BASE_URL + "chat/completions");
  assert.ok(!("reasoning_effort" in calls[0].body));
  const successfulFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    calls.push({ url });
    return Response.json([{ error: { message: "Quota exceeded", code: 429 } }], { status: 429 });
  };
  await assert.rejects(requestAiSummary({ prompt: "Test", env: google }), /Quota exceeded/);
  await assert.rejects(requestAiSummary({ prompt: "Test", env: google }), /temporarily blocked/);
  assert.equal(calls.length, 2, "free-tier quota must not trigger a paid fallback");
  globalThis.fetch = successfulFetch;

  // Shared-provider requests keep their existing parameters.
  resetAiProviderCircuitBreakers();
  calls = [];
  await requestAiSummary({ prompt: "Summarize supplied messages", env: shared });
  assert.equal(calls[0].body.temperature, 0.2);
  assert.equal("reasoning_effort" in calls[0].body, false);
} finally {
  globalThis.fetch = originalFetch;
  resetAiProviderCircuitBreakers();
}
