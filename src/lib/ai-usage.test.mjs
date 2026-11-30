import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recordAiProviderAttempt, readAiUsageSummary } from "./ai-usage.ts";
import { aiChatResponseError, runWithAiProviderFallback } from "./ai-provider-fallback.ts";

const dir = mkdtempSync(join(tmpdir(), "ai-usage-"));
const env = { SIGNAL_HUB_RUNTIME_DIR: dir };
const nowMs = Date.parse("2026-10-30T02:00:00.000Z");
const previousRuntimeDir = process.env.SIGNAL_HUB_RUNTIME_DIR;
try {
  const legacy = new DatabaseSync(join(dir, "ai-usage.sqlite"));
  legacy.exec("CREATE TABLE ai_usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, day TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, ok INTEGER NOT NULL)");
  legacy.prepare("INSERT INTO ai_usage_events(at_ms,day,provider_id,model,ok) VALUES (?,?,?,?,?)")
    .run(nowMs, "2026-10-30", "minimax", "MiniMax-M3", 1);
  legacy.close();
  const old = readAiUsageSummary(env, nowMs);
  assert.equal(old.totals.totalTokens, null);
  assert.equal(old.totals.avgDurationMs, null);
  recordAiProviderAttempt({ providerId: "minimax", model: "MiniMax-M3", ok: false, atMs: nowMs, env,
    usage: { prompt_tokens: 8, completion_tokens: 0 }, durationMs: 100 });
  recordAiProviderAttempt({ providerId: "minimax", model: "MiniMax-M3", ok: true, atMs: nowMs - 10 * 24 * 60 * 60 * 1000, env });
  const summary = readAiUsageSummary(env, nowMs);
  assert.equal(summary.windowDays, 7);
  assert.equal(summary.totals.calls, 1);
  assert.equal(summary.totals.errors, 1);
  for (const group of [summary.totals, summary.byProvider[0], summary.byDay[0]]) {
    assert.equal(group.inputTokens, 8);
    assert.equal(group.outputTokens, 0);
    assert.equal(group.totalTokens, 8);
    assert.equal(group.avgDurationMs, 100);
    assert.equal(group.tokenSamples, 1);
  }
  assert.equal(summary.byProvider[0].providerId, "minimax");
  assert.equal(summary.byProvider[0].model, "MiniMax-M3");
  assert.equal(JSON.stringify(summary).includes("sk-"), false);

  const isolated = { SIGNAL_HUB_RUNTIME_DIR: join(dir, "fallback") };
  process.env.SIGNAL_HUB_RUNTIME_DIR = isolated.SIGNAL_HUB_RUNTIME_DIR;
  await runWithAiProviderFallback({
    providers: ["primary", "secondary"].map(id => ({ id, baseUrl: "https://mock.invalid", apiKey: "secret-key", model: "mock" })),
    now: nowMs,
    request: async (provider) => {
      if (provider.id === "primary") {
        throw aiChatResponseError({ error: "quota exceeded", usage: { total_tokens: 3 } }, 429, "mock");
      }
      aiChatResponseError({ usage: { prompt_tokens: 3, completion_tokens: 1 } }, 200, "mock");
      aiChatResponseError({ usage: { prompt_tokens: 4, completion_tokens: 2 } }, 200, "mock");
      return "ok";
    },
  });
  const after = readAiUsageSummary(isolated, nowMs);
  assert.equal(after.totals.calls, 1);
  assert.equal(after.totals.errors, 1);
  assert.equal(after.totals.totalTokens, 13);
  assert.equal(after.byProvider.find(row => row.providerId === "primary").totalTokens, 3);
  assert.equal(after.byProvider.find(row => row.providerId === "secondary").totalTokens, 10);
  assert.ok(after.byProvider.every(row => Number.isFinite(row.avgDurationMs) && row.avgDurationMs >= 0));
  assert.equal(JSON.stringify(after).includes("secret-key"), false);
  await Promise.all(["left", "right"].map((id, index) => runWithAiProviderFallback({
    providers: [{ id, baseUrl: "https://mock.invalid", apiKey: "", model: "mock" }],
    now: nowMs,
    request: async () => {
      await Promise.resolve();
      aiChatResponseError({ usage: { total_tokens: index } }, 200, "mock");
    },
  })));
  const concurrent = readAiUsageSummary(isolated, nowMs);
  assert.equal(concurrent.byProvider.find(row => row.providerId === "left").totalTokens, 0);
  assert.equal(concurrent.byProvider.find(row => row.providerId === "right").totalTokens, 1);
} finally {
  if (previousRuntimeDir === undefined) delete process.env.SIGNAL_HUB_RUNTIME_DIR;
  else process.env.SIGNAL_HUB_RUNTIME_DIR = previousRuntimeDir;
  rmSync(dir, { recursive: true, force: true });
}

console.log("ok - ai usage summary");
