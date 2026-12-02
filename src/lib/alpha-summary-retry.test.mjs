import assert from "node:assert/strict";
import * as summaries from "./alpha-summary.ts";

assert.equal(typeof summaries.requestAiSummary, "function", "summary requests need a bounded malformed-output retry");
const originalFetch = globalThis.fetch;
const env = { AI_SUMMARY_API_KEY: "test", AI_SUMMARY_BASE_URL: "https://summary.test/v1", AI_SUMMARY_MODEL: "test", AI_SUMMARY_TRANSIENT_RETRY_DELAY_MS: "0" };
const valid = JSON.stringify({ headline: "result", stocks: [{ target: "NVDA", opinions: [{ author: "author", view: "view" }] }], crypto: [] });
const legacy = JSON.stringify({ headline: "legacy", authors: [{ name: "author", sourceCount: 1, coreView: "NVDA view", alpha: [], watch: ["NVDA"] }], consensus: [], risks: [], watchlist: ["NVDA"] });
let calls = [];
let mode = "recover";
globalThis.fetch = async (_url, init) => {
  calls.push(JSON.parse(init.body));
  if (mode === "http") return Response.json({ error: { message: "HTTP 503" } }, { status: 503 });
  if (mode === "http-once" && calls.length === 1) {
    return Response.json({ error: { message: "The server had an error while processing your request. Sorry about that!" } }, { status: 500 });
  }
  if (mode === "http-once") return Response.json({ choices: [{ message: { content: valid } }] });
  if (mode === "http-then-broken") {
    if (calls.length === 1) return Response.json({ error: { message: "upstream overloaded" } }, { status: 502 });
    return Response.json({ choices: [{ message: { content: calls.length === 2 ? '{"headline": broken' : valid } }] });
  }
  if (mode === "bad-request") return Response.json({ error: { message: "invalid request" } }, { status: 400 });
  if (mode === "quota-5xx") return Response.json({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } }, { status: 503 });
  const content = (mode === "recover" || mode === "legacy") && calls.length === 2
    ? valid
    : mode === "legacy" ? legacy : '{"headline": broken';
  return Response.json({ choices: [{ message: { content } }] });
};
try {
  const result = await summaries.requestAiSummary({ prompt: "Summarize supplied messages", env });
  assert.equal(result.summary.headline, "result");
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages.at(-1).content, /JSON/);
  mode = "legacy";
  calls = [];
  const recoveredLegacy = await summaries.requestAiSummary({ prompt: "test", env });
  assert.deepEqual(recoveredLegacy.summary.stocks, [{ target: "NVDA", opinions: [{ author: "author", view: "view" }] }]);
  assert.deepEqual(recoveredLegacy.summary.crypto, []);
  assert.equal(calls.length, 2, "legacy author-only responses must be retried using the target schema");
  mode = "broken";
  calls = [];
  await assert.rejects(summaries.requestAiSummary({ prompt: "test", env }));
  assert.equal(calls.length, 2, "bad output must not loop indefinitely");
  mode = "http-once";
  calls = [];
  const afterServerError = await summaries.requestAiSummary({ prompt: "test", env });
  assert.equal(afterServerError.summary.headline, "result", "one provider 5xx is retried with the same request");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].messages, calls[0].messages, "the retry resends the original request, not a JSON repair");
  mode = "http-then-broken";
  calls = [];
  const afterBoth = await summaries.requestAiSummary({ prompt: "test", env });
  assert.equal(afterBoth.summary.headline, "result", "the 5xx retry does not use up the JSON-repair attempt");
  assert.equal(calls.length, 3);
  mode = "http";
  calls = [];
  await assert.rejects(summaries.requestAiSummary({ prompt: "test", env }), /HTTP 503/);
  assert.equal(calls.length, 2, "a persistent 5xx is retried exactly once");
  mode = "bad-request";
  calls = [];
  await assert.rejects(summaries.requestAiSummary({ prompt: "test", env }), /HTTP 400/);
  assert.equal(calls.length, 1, "client errors are not retried");
  mode = "http";
  calls = [];
  await assert.rejects(summaries.requestAiSummary({ prompt: "test", env: { ...env, AI_SUMMARY_TIMEOUT_MS: "20000" } }), /HTTP 503/);
  assert.equal(calls.length, 1, "no retry when too little of the generation deadline is left");
  mode = "quota-5xx";
  calls = [];
  await assert.rejects(summaries.requestAiSummary({ prompt: "test", env }), /quota/);
  assert.equal(calls.length, 1, "quota errors go to provider fallback, not a same-provider retry");
  // Last: a quota error blocks this provider for the rest of the process.
} finally {
  globalThis.fetch = originalFetch;
}
console.log("ok - bounded summary JSON retry");
