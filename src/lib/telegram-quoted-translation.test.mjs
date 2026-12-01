import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../components/unified-news-panel.tsx", import.meta.url), "utf8");
const functionSource = source.slice(source.indexOf("function toUnifiedTelegramItems("), source.indexOf("function isTruthUsername("));
const quality = await readFile(new URL("./translation-quality.ts", import.meta.url), "utf8");
const policy = await readFile(new URL("./telegram-translation-policy.ts", import.meta.url), "utf8");
const runtime = ts.transpileModule(
  `${quality.replace(/export /g, "")}\n${policy.replace(/export /g, "")}\n${functionSource}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText;
const convert = new Function("telegramOriginalAction", `${runtime}\nreturn toUnifiedTelegramItems;`)(
  (item) => ({ link: item.messageUrl || item.channelLink || "#", linkLabel: "原文" }),
);
const translation = { provider: "mymemory", text: "现在需要等待市场价格下跌之后，再重新开始买入。", sourceLanguage: "en", targetLanguage: "zh-CN" };
const message = {
  id: "1:2", channelTitle: "AU", channelUsername: "au_call", channelRef: "@au_call",
  text: "A new message", translation: null,
  quotedMessage: { id: "1:1", text: "Now wait for the price to drop before buying again.", translation },
};
assert.deepEqual(convert({ channels: [], feed: [message] })[0].quotedTweet.translation, translation);
assert.equal(convert({ channels: [], feed: [{ ...message, quotedMessage: { ...message.quotedMessage, translation: null } }] })[0].quotedTweet.translation, null);
assert.equal(convert({ channels: [], feed: [{ ...message, channelUsername: "bwetradfi", channelRef: "@bwetradfi" }] })[0].quotedTweet.translation, null);
assert.equal(convert({ channels: [], feed: [{ ...message, channelUsername: "BWEnews", channelRef: "@BWEnews" }] })[0].quotedTweet.translation, null);
assert.equal(convert({ channels: [], feed: [{ ...message, channelUsername: "EquationNews", channelRef: "@EquationNews" }] })[0].quotedTweet.translation, null);
assert.equal(convert({ channels: [], feed: [{ ...message, quotedMessage: { ...message.quotedMessage, translation: { ...translation, text: message.quotedMessage.text } } }] })[0].quotedTweet.translation, null);

const worker = await readFile(new URL("../../scripts/telegram-pipeline-worker.mjs", import.meta.url), "utf8");
const workerFunction = worker.slice(worker.indexOf("async function toTranslatedMessageInput("), worker.indexOf("async function backfillMissingTranslations("));
const calls = [];
const policyRuntime = ts.transpileModule(policy, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const policyModule = { exports: {} };
new Function("exports", "module", policyRuntime)(policyModule.exports, policyModule);
const makeBuild = (channel) => new Function("resolveQuotedMessage", "toMessageInput", "translateTelegramText", "shouldSkipTelegramChannelTranslation", `${workerFunction}\nreturn toTranslatedMessageInput;`)(
  async () => ({ ...message.quotedMessage, translation: null }),
  (_message, _channel, _origin, _media, quote) => ({ text: message.text, quotedMessage: quote, ...channel }),
  async (text) => { calls.push(text); return translation; },
  policyModule.exports.shouldSkipTelegramChannelTranslation,
);
const result = await makeBuild({ channelUsername: "au_call", channelRef: "@au_call", channelTitle: "AU" })(null, null, {}, {}, "live", null);
assert.deepEqual(result.quotedMessage.translation, translation);
assert.deepEqual(calls, [message.quotedMessage.text, message.text]);
// Ingest honours the no-translate list too: EquationNews posts are never sent to the provider.
calls.length = 0;
const skipped = await makeBuild({ channelUsername: "EquationNews", channelRef: "@EquationNews", channelTitle: "EquationNews" })(null, null, {}, {}, "live", null);
assert.equal(skipped.translation, null);
assert.deepEqual(calls, [], "no-translate channels make no translation requests at ingest");
// Ingest skips bilingual posts (Chinese line + English original) before any provider call.
const { hasBuiltInChineseVersion } = await import("./translation-quality.ts");
const translateSource = worker.slice(worker.indexOf("async function translateTelegramText("), worker.indexOf("function channelKey("));
const providerCalls = [];
const realTranslateTelegramText = new Function("hasBuiltInChineseVersion", "translateText", "isTelegramTranslationEnabled", "getTelegramTranslationTarget",
  `${translateSource}\nreturn translateTelegramText;`)(
  hasBuiltInChineseVersion, async (text) => { providerCalls.push(text); return translation; }, () => true, () => "zh-CN",
);
assert.equal(await realTranslateTelegramText("USD1脱锚幅度进一步扩大至6%，价格跌至0.94美元\n\nUSD1 DEPEG WIDENS TO 6%, PRICE FALLS TO $0.94"), null);
assert.deepEqual(providerCalls, [], "bilingual posts make no translation requests at ingest");
assert.deepEqual(await realTranslateTelegramText("Now wait for the price to drop before buying again."), translation);
assert.equal(providerCalls.length, 1, "English posts are still translated");
const backfillSource = worker.slice(worker.indexOf("let translationBackfillOffset"), worker.indexOf("async function createClient("));
const queue = [
  { id: "fail-1", text: "failed text one" },
  { id: "fail-2", text: "failed text two" },
  { id: "quote", text: message.quotedMessage.text, kind: "quoted" },
];
const writes = [];
const backfill = new Function("translationBackfillLimit", "listTelegramPipelineTranslationCandidates", "translateTelegramText", "setTelegramPipelineQuotedTranslation", "setTelegramPipelineMessageTranslation", "log", "isTranslationDeferred", "getTelegramTranslationTarget", `${backfillSource}\nreturn backfillMissingTranslations;`)(
  () => 1,
  (limit, _db, offset = 0) => queue.slice(offset, offset + limit),
  async (text) => text === message.quotedMessage.text ? translation : null,
  (...args) => { writes.push(args); queue.splice(2, 1); },
  () => assert.fail("quote backfill must not update the parent body"),
  () => {},
  () => false,
  () => "zh-CN",
);
await Promise.all([backfill(), backfill()]);
await backfill();
await backfill();
assert.deepEqual(writes, [["quote", message.quotedMessage.text, translation]], "failed newest rows and concurrent calls must not starve historical quote backfill");

// Texts in per-text failure backoff are skipped without calling the translator.
const deferredCalls = [];
const deferredLogs = [];
const deferredBackfill = new Function("translationBackfillLimit", "listTelegramPipelineTranslationCandidates", "translateTelegramText", "setTelegramPipelineQuotedTranslation", "setTelegramPipelineMessageTranslation", "log", "isTranslationDeferred", "getTelegramTranslationTarget", `${backfillSource}\nreturn backfillMissingTranslations;`)(
  () => 10,
  (limit, _db, offset = 0) => [{ id: "hopeless", text: "hopeless text" }, { id: "fresh", text: "fresh text" }].slice(offset, offset + limit),
  async (text) => { deferredCalls.push(text); return null; },
  () => assert.fail("nothing is translated"),
  () => assert.fail("nothing is translated"),
  (event, fields) => deferredLogs.push([event, fields]),
  (text) => text === "hopeless text",
  () => "zh-CN",
);
await deferredBackfill();
assert.deepEqual(deferredCalls, ["fresh text"], "deferred text makes no provider request");
assert.deepEqual(deferredLogs, [["telegram_translation_backfilled", { checked: 2, translated: 0, failed: 1, deferred: 1 }]]);
console.log("ok - Telegram quote translation survives collection and UI mapping with quality/channel rules");
