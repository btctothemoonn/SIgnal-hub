import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

const telegramStoreSource = await readFile(
  new URL("./telegram-pipeline-store.ts", import.meta.url),
  "utf8",
);

assert.match(
  telegramStoreSource,
  /TELEGRAM_SNAPSHOT_FEED_FETCH_LIMIT\s*=\s*10000/,
);
assert.match(
  telegramStoreSource,
  /order by telegram_messages\.created_at desc,\s*telegram_messages\.message_id desc\s+limit \?/s,
);

async function transpileToTemp() {
  const dir = await mkdtemp(join(tmpdir(), "telegram-pipeline-store-test-"));
  const runtimeStorageSource = await readFile(
    new URL("./runtime-storage.ts", import.meta.url),
    "utf8",
  );
  const configSource = (
    await readFile(new URL("./telegram-pipeline-config.ts", import.meta.url), "utf8")
  ).replace('from "./runtime-storage.ts"', 'from "./runtime-storage.mjs"');
  const xSourceChannelSource = await readFile(
    new URL("./telegram-x-source-channels.ts", import.meta.url),
    "utf8",
  );
  const translationPolicySource = await readFile(
    new URL("./telegram-translation-policy.ts", import.meta.url),
    "utf8",
  );
  const storeSource = (
    telegramStoreSource
  ).replace(
    'from "./telegram-pipeline-config.ts"',
    'from "./telegram-pipeline-config.mjs"',
  ).replace(
    'from "./telegram-translation-policy.ts"',
    'from "./telegram-translation-policy.mjs"',
  ).replace(
    'from "./telegram-x-source-channels.ts"',
    'from "./telegram-x-source-channels.mjs"',
  ).replace(
    'from "./translation-quality.ts"',
    'from "./translation-quality.mjs"',
  );

  const compilerOptions = {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    verbatimModuleSyntax: false,
  };
  await writeFile(join(dir, "translation-quality.mjs"), ts.transpileModule(
    await readFile(new URL("./translation-quality.ts", import.meta.url), "utf8"),
    { compilerOptions },
  ).outputText);
  await writeFile(
    join(dir, "runtime-storage.mjs"),
    ts.transpileModule(runtimeStorageSource, { compilerOptions }).outputText,
    "utf8",
  );
  await writeFile(
    join(dir, "telegram-pipeline-config.mjs"),
    ts.transpileModule(configSource, { compilerOptions }).outputText,
    "utf8",
  );
  await writeFile(
    join(dir, "telegram-x-source-channels.mjs"),
    ts.transpileModule(xSourceChannelSource, { compilerOptions }).outputText,
    "utf8",
  );
  await writeFile(
    join(dir, "telegram-translation-policy.mjs"),
    ts.transpileModule(translationPolicySource, { compilerOptions }).outputText,
    "utf8",
  );
  await writeFile(
    join(dir, "telegram-pipeline-store.mjs"),
    ts.transpileModule(storeSource, { compilerOptions }).outputText,
    "utf8",
  );
  return import(`file:///${join(dir, "telegram-pipeline-store.mjs").replace(/\\/g, "/")}`);
}

const {
  openTelegramPipelineDb,
  disableTelegramPipelineChannelsExcept,
  upsertTelegramPipelineChannel,
  upsertTelegramPipelineMessage,
  getTelegramPipelineMessageMediaPreview,
  getTelegramPipelineSnapshot,
  listTelegramPipelineTranslationCandidates,
  setTelegramPipelineQuotedTranslation,
  setTelegramPipelineHealth,
  setTelegramPipelineMessageTranslation,
} = await transpileToTemp();

const db = openTelegramPipelineDb(":memory:");
upsertTelegramPipelineChannel(
  {
    ref: "au_call",
    title: "AU Trading",
    username: "au_call",
    channelId: "2955560057",
    link: "https://t.me/au_call",
    avatar: null,
    avatarUpdatedAt: null,
    tags: ["alpha"],
  },
  db,
);
upsertTelegramPipelineChannel(
  {
    ref: "AU_CALL",
    title: "AU Trading Updated",
    username: "au_call",
    channelId: "2955560057",
    link: "https://t.me/au_call",
    avatar: null,
    avatarUpdatedAt: null,
    tags: ["alpha"],
  },
  db,
);
upsertTelegramPipelineChannel(
  {
    ref: "old_cache_channel",
    title: "Old Cache",
    username: "old_cache_channel",
    channelId: "999",
    link: "https://t.me/old_cache_channel",
    avatar: null,
    avatarUpdatedAt: null,
    tags: [],
  },
  db,
);
disableTelegramPipelineChannelsExcept(["AU_CALL"], db);
upsertTelegramPipelineMessage(
  {
    channelRef: "au_call",
    channelTitle: "AU Trading",
    channelUsername: "au_call",
    channelId: "2955560057",
    channelLink: "https://t.me/au_call",
    channelAvatar: null,
    messageId: 123,
    messageUrl: "https://t.me/au_call/123",
    text: "hello",
    createdAt: "2026-04-28T00:00:00.000Z",
    views: 10,
    forwards: 1,
    origin: "history",
    media: {
      kind: "image",
      mimeType: "image/jpeg",
      previewUrl: "/api/telegram/media/2955560057/123.jpg",
      label: "图片预览",
      width: null,
      height: null,
    },
    translation: {
      provider: "mymemory",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      text: "你好",
    },
    quotedMessage: {
      id: "2955560057:122",
      text: "Don't forget our VW insider info.",
      createdAt: "2026-04-27T23:55:00.000Z",
      channelTitle: "AU Trading",
      channelUsername: "au_call",
      messageUrl: "https://t.me/au_call/122",
      media: null,
    },
    raw: { id: 123 },
  },
  db,
);
upsertTelegramPipelineChannel(
  {
    ref: "AU_CALL",
    title: "AU Trading Updated",
    username: "au_call",
    channelId: "2955560057",
    link: "https://t.me/au_call",
    avatar: "/api/telegram/media/avatars/2955560057.jpg",
    avatarUpdatedAt: "2026-04-28T00:00:00.000Z",
    tags: ["alpha"],
  },
  db,
);
upsertTelegramPipelineChannel(
  {
    ref: "BWETradfi",
    title: "BWETradFi | 方程式财经（传统金融新闻）",
    username: "BWETradfi",
    channelId: "888",
    link: "https://t.me/BWETradfi",
    avatar: null,
    avatarUpdatedAt: null,
    tags: ["macro"],
  },
  db,
);
upsertTelegramPipelineMessage(
  {
    channelRef: "BWETradfi",
    channelTitle: "BWETradFi | 方程式财经（传统金融新闻）",
    channelUsername: "BWETradfi",
    channelId: "888",
    channelLink: "https://t.me/BWETradfi",
    channelAvatar: null,
    messageId: 1,
    messageUrl: "https://t.me/BWETradfi/1",
    text: "Tradfin: *APPLE HAS BEEN TESTING INTEGRATIONS WITH GOOGLE AND ANTHROPIC",
    createdAt: "2026-04-27T23:50:00.000Z",
    views: 0,
    forwards: 0,
    origin: "realtime",
    media: null,
    translation: null,
    raw: { id: 1 },
  },
  db,
);
upsertTelegramPipelineMessage(
  {
    channelRef: "au_call",
    channelTitle: "AU Trading",
    channelUsername: "au_call",
    channelId: "2955560057",
    channelLink: "https://t.me/au_call",
    channelAvatar: null,
    messageId: 124,
    messageUrl: "https://t.me/au_call/124",
    text: "newer rolling-window message",
    createdAt: "2026-04-28T01:00:00.000Z",
    views: 0,
    forwards: 0,
    origin: "history",
    media: null,
    translation: null,
    raw: { id: 124 },
  },
  db,
);

const snapshot = getTelegramPipelineSnapshot(100, db);
assert.equal(snapshot.channels.length, 2);
assert.equal(snapshot.channels[0].title, "AU Trading Updated");
const auMessage = snapshot.feed.find((message) => message.id === "2955560057:123");
const bweMessage = snapshot.feed.find((message) => message.id === "888:1");
assert.ok(auMessage);
assert.ok(bweMessage);
assert.equal(auMessage.channelAvatar, "/api/telegram/media/avatars/2955560057.jpg");
assert.equal(snapshot.feed.length, 3);
assert.equal(auMessage.media?.previewUrl, "/api/telegram/media/2955560057/123.jpg");
assert.equal(auMessage.quotedMessage?.text, "Don't forget our VW insider info.");
assert.equal(auMessage.quotedMessage?.messageUrl, "https://t.me/au_call/122");
assert.equal(auMessage.translation?.text, "你好");
const rangeSnapshot = getTelegramPipelineSnapshot(100, db, {
  since: "2026-04-28T00:30:00.000Z",
});
assert.deepEqual(
  rangeSnapshot.feed.map((message) => message.text),
  ["newer rolling-window message"],
);
assert.equal(
  getTelegramPipelineMessageMediaPreview("2955560057", 123, db)?.previewUrl,
  "/api/telegram/media/2955560057/123.jpg",
);
assert.deepEqual(listTelegramPipelineTranslationCandidates(10, db), [
  { id: "2955560057:124", text: "newer rolling-window message" },
  { id: "2955560057:123", text: "Don't forget our VW insider info.", kind: "quoted" },
]);
const quotedTranslation = {
  provider: "mymemory", sourceLanguage: "en", targetLanguage: "zh-CN",
  text: "别忘了我们的内部消息。",
};
db.prepare("update telegram_messages set text = ? where id = ?")
  .run("这是一条无需翻译的中文消息", "2955560057:124");
assert.deepEqual(listTelegramPipelineTranslationCandidates(1, db), [
  { id: "2955560057:123", text: "Don't forget our VW insider info.", kind: "quoted" },
], "untranslatable newer messages must not starve historical quote backfill");
assert.deepEqual(listTelegramPipelineTranslationCandidates(1, db, 1), [], "backfill cursor can advance past failed candidates");
// Bilingual posts (@mmsnews style) already carry a Chinese version.
db.prepare("update telegram_messages set text = ? where id = ?")
  .run("USD1脱锚幅度进一步扩大至6%，价格跌至0.94美元\n\nUSD1 DEPEG WIDENS TO 6%, PRICE FALLS TO $0.94", "2955560057:124");
assert.deepEqual(listTelegramPipelineTranslationCandidates(10, db).map((c) => c.id), ["2955560057:123"],
  "bilingual Telegram posts are not translation candidates");
db.prepare("update telegram_messages set text = ? where id = ?")
  .run("newer rolling-window message", "2955560057:124");
setTelegramPipelineQuotedTranslation("2955560057:123", "stale quote", quotedTranslation, db);
assert.equal(getTelegramPipelineSnapshot(100, db).feed.find((m) => m.id === "2955560057:123")?.quotedMessage?.translation, null);
setTelegramPipelineQuotedTranslation("2955560057:123", "Don't forget our VW insider info.", quotedTranslation, db);
assert.deepEqual(getTelegramPipelineSnapshot(100, db).feed.find((m) => m.id === "2955560057:123")?.quotedMessage?.translation, quotedTranslation);
assert.deepEqual(listTelegramPipelineTranslationCandidates(10, db), [
  { id: "2955560057:124", text: "newer rolling-window message" },
]);
setTelegramPipelineMessageTranslation("2955560057:123", {
  provider: "mymemory",
  sourceLanguage: "en",
  targetLanguage: "zh-CN",
  text: "更新翻译",
}, db);
setTelegramPipelineMessageTranslation("2955560057:123", quotedTranslation, db, "stale body");
assert.equal(
  getTelegramPipelineSnapshot(100, db).feed.find((message) => message.id === "2955560057:123")
    ?.translation?.text,
  "更新翻译",
);
setTelegramPipelineHealth(
  {
    scope: "collector",
    status: "live",
    detail: "collector heartbeat",
  },
  db,
);
db.prepare("update telegram_health set updated_at = ? where scope = 'collector'")
  .run("2026-04-28T00:00:00.000Z");
const staleSnapshot = getTelegramPipelineSnapshot(100, db);
assert.equal(staleSnapshot.status, "error");
assert.equal(staleSnapshot.isConnected, false);
assert.match(staleSnapshot.errors[0] ?? "", /heartbeat/i);
console.log("ok - telegram pipeline store builds dashboard snapshots");
db.prepare("update telegram_messages set updated_at = ?").run("2026-09-05T00:00:00.000Z");
db.prepare("update telegram_messages set updated_at = ? where id = ?").run("2026-09-05T01:00:00.000Z", "2955560057:123");
assert.deepEqual(getTelegramPipelineSnapshot(100, db, { updatedSince: "2026-09-05T00:30:00.000Z" }).feed.map((item) => item.id), ["2955560057:123"],
  "incremental snapshots include late edits without resending unchanged Telegram messages");
db.prepare("update telegram_health set updated_at = ?").run(new Date().toISOString());
assert.equal(getTelegramPipelineSnapshot(100, db, { updatedSince: "2099-01-01T00:00:00.000Z" }).status, "live",
  "an empty incremental batch must not downgrade a healthy collector");

const stored = getTelegramPipelineSnapshot(100, db).feed.find((m) => m.id === "2955560057:123");
const reingested = { ...stored, messageId: 123, origin: "history", raw: {}, translation: null,
  quotedMessage: { ...stored.quotedMessage, translation: null } };
upsertTelegramPipelineMessage(reingested, db);
assert.deepEqual(getTelegramPipelineSnapshot(100, db).feed.find((m) => m.id === stored.id).quotedMessage.translation, quotedTranslation,
  "a provider failure during repeat ingestion preserves a translation of the same quote");
upsertTelegramPipelineMessage({ ...reingested, text: "Edited body text", quotedMessage: { ...reingested.quotedMessage, text: "Edited quoted text" } }, db);
const edited = getTelegramPipelineSnapshot(100, db).feed.find((m) => m.id === stored.id);
assert.equal(edited.translation, null, "a changed body must not retain an old translation");
assert.equal(edited.quotedMessage.translation, null, "a changed quote must not retain an old translation");
