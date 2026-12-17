import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  bindAlphaSummaryOpinionSources,
  getOrCreateAlphaSummary,
  mapReferencedEventSourceIds,
  parseAlphaSummaryContent,
} from "./alpha-summary.ts";
import { collectSignalSummaryInput } from "./signal-summary-input.ts";
import { buildSignalSummaryPrompt } from "./signal-summary-events.ts";

// Input shapes from PM #71 (ids, authors and layers as found in the live cache).
const status = (user, id) => `https://x.com/${user}/status/${id}`;
const items = [
  { // 川沐 posts the NVDA view in its own tweet.
    id: "x:2133234095446761880", author: "川沐", authorUsername: "chuanmu", link: status("chuanmu", "2133234095446761880"),
  },
  { // KawzInvests replies to Wayne Liang; the trade plan is in the replied-to post.
    id: "x:2133291626474967276", author: "KawzInvests", authorUsername: "KawzInvests", link: status("KawzInvests", "2133291626474967276"),
    body: "Same here", context: { relation: "reply", id: "x:2133235830596714987", author: "Wayne Liang", authorUsername: "wayneliang", text: "收盘买，盘前卖", link: status("wayneliang", "2133235830596714987") },
  },
  { // 丰密 quotes Arcus Eddie (Epic): the 25% allocation is in the quoted post.
    id: "x:2133142030545228105", author: "丰密", authorUsername: "fengmi", link: status("fengmi", "2133142030545228105"),
    body: "值得看", context: { relation: "quote", id: "x:2132921309135007854", author: "Arcus Eddie (Epic)", authorUsername: "arcuseddie", text: "25% allocation", link: status("arcuseddie", "2132921309135007854") },
  },
  { // benmo.eth only wrote 👉 above Jayden Wei's Robotaxi post.
    id: "x:2132727502393299081", author: "benmo.eth", authorUsername: "benmo", link: status("benmo", "2132727502393299081"),
    body: "", context: { relation: "quote", id: "x:2132707380207177877", author: "Jayden Wei", authorUsername: "jaydenwei", text: "Robotaxi ride", link: status("jaydenwei", "2132707380207177877") },
  },
  { // 0xBilly replies to 加密蟹黄堡's EWY arbitrage notes.
    id: "x:2132492844279669210", author: "0xBilly", authorUsername: "0xBilly", link: status("0xBilly", "2132492844279669210"),
    body: "nice", context: { relation: "reply", id: "x:2132470075232014751", author: "加密蟹黄堡", authorUsername: "xhb", text: "EWY 套利", link: status("xhb", "2132470075232014751") },
  },
  { // Serenity quotes its own earlier IAM post.
    id: "x:2133108103407362424", author: "Serenity", authorUsername: "aleabitoreddit", link: status("aleabitoreddit", "2133108103407362424"),
    body: "光器件", context: { relation: "quote", id: "x:2133074211463913858", author: "Serenity", authorUsername: "aleabitoreddit", text: "IAM", link: status("aleabitoreddit", "2133074211463913858") },
  },
  { // 狂人说趋势: two posts on BTC, Strategy selling and "30k first".
    id: "x:2133256972657107160", author: "狂人说趋势", authorUsername: "kuangren", link: status("kuangren", "2133256972657107160"),
  },
  { id: "x:2133243406457737388", author: "狂人说趋势", authorUsername: "kuangren", link: status("kuangren", "2133243406457737388") },
];

function bind(opinions) {
  const parsed = parseAlphaSummaryContent(JSON.stringify({ headline: "h", stocks: [{ target: "T", opinions }], crypto: [] }));
  return bindAlphaSummaryOpinionSources(parsed, items).stocks[0].opinions;
}

test("an outer author's own words bind to the outer message", () => {
  assert.deepEqual(bind([{ author: "川沐", view: "NVDA 自研芯片", sourceIds: ["x:2133234095446761880"] }])[0].sources, [
    { id: "x:2133234095446761880", link: status("chuanmu", "2133234095446761880"), author: "川沐" },
  ]);
});

test("a cited referenced post binds the inner post plus the outer container", () => {
  const [eddie] = bind([{ author: "Arcus Eddie (Epic)", view: "25% 仓位", sourceIds: ["x:2132921309135007854"] }]);
  assert.deepEqual(eddie.sources, [{
    id: "x:2132921309135007854", link: status("arcuseddie", "2132921309135007854"), author: "Arcus Eddie (Epic)",
    layer: "quote", container: { id: "x:2133142030545228105", link: status("fengmi", "2133142030545228105") },
  }]);
});

test("the author decides the layer when the model cites the outer id for the inner writer", () => {
  const [wayne, jayden, crab] = bind([
    { author: "Wayne Liang", view: "收盘买、盘前卖", sourceIds: ["x:2133291626474967276"] },
    { author: "Jayden Wei", view: "Robotaxi 体验", sourceIds: ["x:2132727502393299081"] },
    { author: "加密蟹黄堡", view: "EWY 套利", sourceIds: ["x:2132492844279669210"] },
  ]);
  assert.equal(wayne.sources[0].id, "x:2133235830596714987");
  assert.equal(wayne.sources[0].layer, "reply");
  assert.equal(wayne.sources[0].container.id, "x:2133291626474967276");
  assert.equal(jayden.sources[0].id, "x:2132707380207177877");
  assert.equal(jayden.sources[0].link, status("jaydenwei", "2132707380207177877"), "the fallback link is the real original, not 👉");
  assert.equal(crab.sources[0].id, "x:2132470075232014751");
  // Usernames identify the account too.
  assert.equal(bind([{ author: "@wayneliang", view: "v", sourceIds: ["x:2133291626474967276"] }])[0].sources[0].id, "x:2133235830596714987");
});

test("the outer author citing the inner id goes back to the outer message", () => {
  const [kawz] = bind([{ author: "KawzInvests", view: "跟单", sourceIds: ["x:2133235830596714987"] }]);
  assert.deepEqual(kawz.sources, [{ id: "x:2133291626474967276", link: status("KawzInvests", "2133291626474967276"), author: "KawzInvests" }]);
});

test("self quotes keep the layer the model cited", () => {
  const [outer, inner] = bind([
    { author: "Serenity", view: "光器件", sourceIds: ["x:2133108103407362424"] },
    { author: "Serenity", view: "IAM", sourceIds: ["x:2133074211463913858"] },
  ]);
  assert.equal(outer.sources[0].id, "x:2133108103407362424");
  assert.equal(outer.sources[0].layer, undefined);
  assert.equal(inner.sources[0].id, "x:2133074211463913858");
  assert.equal(inner.sources[0].container.id, "x:2133108103407362424");
});

test("several sources keep the model's order, author-matching ones first, ids from outside dropped", () => {
  const [btc] = bind([{ author: "狂人说趋势", view: "Strategy 卖币；先见 3 万", sourceIds: ["x:2133256972657107160", "x:2133243406457737388", "x:404"] }]);
  assert.deepEqual(btc.sources.map((source) => source.id), ["x:2133256972657107160", "x:2133243406457737388"]);
  const [mixed] = bind([{ author: "Wayne Liang", view: "v", sourceIds: ["x:2133234095446761880", "x:2133235830596714987"] }]);
  assert.deepEqual(mixed.sources.map((source) => source.id), ["x:2133235830596714987", "x:2133234095446761880"], "the default click goes to the author's own words");
  const [unknown] = bind([{ author: "Nobody", view: "v", sourceIds: ["x:2132727502393299081"] }]);
  assert.equal(unknown.sources[0].id, "x:2132727502393299081", "no author match keeps the cited post as evidence");
  assert.equal(unknown.sources[0].authorMismatch, true, "…flagged, so it never becomes Nobody's own link");
});

test("event source ids that name a referenced post map to the message carrying it; inner progress proof is dropped", () => {
  const mapped = mapReferencedEventSourceIds([
    { title: "t", sourceIds: ["x:2133235830596714987", "x:2133291626474967276", "x:2133234095446761880"], progressProof: { sourceId: "x:2132921309135007854" } },
    { title: "u", sourceIds: ["x:2133234095446761880"], progressProof: { sourceId: "x:2133234095446761880", quote: "q" } },
    "not an event",
  ], items);
  assert.deepEqual(mapped[0].sourceIds, ["x:2133291626474967276", "x:2133234095446761880"]);
  assert.equal(mapped[0].progressProof, undefined, "an old quoted post is not re-dated to its container");
  assert.deepEqual(mapped[1].progressProof, { sourceId: "x:2133234095446761880", quote: "q" }, "outer proofs are kept");
  assert.equal(mapped[2], "not an event");
});

function period() {
  return {
    key: "signals:12h", scope: "12h", audience: "signals", inputBudgetVersion: 4, signalContentVersion: 4,
    label: "最近 12 小时", startAt: "2026-12-16T15:00:00.000Z", endAt: "2026-12-17T03:00:00.000Z", timeZone: "Asia/Shanghai",
  };
}

function xFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "signal-summary-layers-"));
  const env = { TELEGRAM_PIPELINE_DB: join(dir, "telegram.sqlite"), X_PIPELINE_DB: join(dir, "x.sqlite"), SIGNAL_SUMMARY_DB: join(dir, "summary.sqlite") };
  const telegram = new DatabaseSync(env.TELEGRAM_PIPELINE_DB);
  telegram.exec(`
    create table telegram_channels (ref text primary key, title text, username text, channel_id text, enabled integer);
    create table telegram_messages (id text primary key, channel_ref text, channel_title text, channel_username text, channel_id text, message_id integer, message_url text, text text, created_at text, quoted_message_json text, translation_json text);
  `);
  const x = new DatabaseSync(env.X_PIPELINE_DB);
  x.exec(`
    create table x_accounts (username_key text primary key, username text, enabled integer);
    create table x_feed (id text primary key, account_username_key text, username text, display_name text, text text, created_at text, tweet_url text, quoted_tweet_json text, translation_json text);
  `);
  t.after(() => { telegram.close(); x.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    env,
    channel(ref, id) { telegram.prepare("insert into telegram_channels values (?, ?, ?, ?, 1)").run(ref, ref, ref, id); },
    message(ref, channelId, id, at, text, quote = null) {
      telegram.prepare("insert into telegram_messages values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)").run(
        `${channelId}:${id}`, ref, ref, ref, channelId, id, `https://t.me/${ref}/${id}`, text, at, quote ? JSON.stringify(quote) : null);
    },
    account(username) { x.prepare("insert into x_accounts values (?, ?, 1)").run(username.toLowerCase(), username); },
    tweet(username, displayName, id, at, text, quote = null) {
      x.prepare("insert into x_feed values (?, ?, ?, ?, ?, ?, ?, ?, null)").run(
        id, username.toLowerCase(), username, displayName, text, at, status(username, id), quote ? JSON.stringify(quote) : null);
    },
  };
}

test("the reader and prompt keep outer text, quote and reply layers apart", (t) => {
  const data = xFixture(t);
  data.account("KawzInvests");
  data.account("benmo");
  data.channel("macro", "1858640084");
  data.tweet("KawzInvests", "KawzInvests", "2133291626474967276", "2026-12-17T01:00:00.000Z", "Same here, following this plan", {
    id: "2133235830596714987", text: "NVDA: 收盘买，盘前卖出", username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: status("wayneliang", "2133235830596714987"), relation: "reply", createdAt: "2026-12-17T00:10:00.000Z",
  });
  data.tweet("benmo", "benmo.eth", "2132727502393299081", "2026-12-17T02:00:00.000Z", "👉", {
    id: "2132707380207177877", text: "Took a Robotaxi ride today, smooth", username: "jaydenwei", displayName: "Jayden Wei",
    tweetUrl: status("jaydenwei", "2132707380207177877"), relation: "quote",
  });
  data.message("macro", "1858640084", 9268, "2026-12-17T02:30:00.000Z", "Agree with the earlier call", {
    id: "1858640084:9001", text: "BTC holds 30k first", channelTitle: "macro", channelUsername: "macro", messageUrl: "https://t.me/macro/9001",
  });
  const input = collectSignalSummaryInput(period(), data.env);
  const byId = new Map(input.items.map((item) => [item.id, item]));
  const kawz = byId.get("x:2133291626474967276");
  assert.equal(kawz.body, "Same here, following this plan");
  assert.deepEqual(kawz.context, {
    relation: "reply", id: "x:2133235830596714987", link: status("wayneliang", "2133235830596714987"),
    author: "Wayne Liang", authorUsername: "wayneliang", createdAt: "2026-12-17T00:10:00.000Z", text: "NVDA: 收盘买,盘前卖出",
  });
  assert.match(kawz.text, /Same here.*Reply to Wayne Liang.*收盘买/, "the combined text used for selection is unchanged");
  const benmo = byId.get("x:2132727502393299081");
  assert.equal(benmo.body, "", "an emoji-only outer post has no words of its own");
  assert.equal(benmo.context.author, "Jayden Wei");
  const relay = byId.get("telegram:1858640084:9268");
  assert.equal(relay.context.id, "telegram:1858640084:9001");
  assert.equal(relay.context.relation, "reply");

  const prompt = buildSignalSummaryPrompt({ period: period(), items: input.items });
  const payload = JSON.parse(prompt.slice(prompt.indexOf("SOURCE_MESSAGES_JSON:") + 21, prompt.indexOf("END_SOURCE_MESSAGES_JSON")));
  const message = payload.messages.find((entry) => entry.id === "x:2133291626474967276");
  assert.equal(message.text, "Same here, following this plan");
  assert.deepEqual(message.referenced, {
    relation: "reply", id: "x:2133235830596714987", author: "Wayne Liang", authorUsername: "wayneliang", createdAt: "2026-12-17T00:10:00.000Z", text: "NVDA: 收盘买,盘前卖出",
  });
  assert.equal(JSON.stringify(payload).includes(status("wayneliang", "2133235830596714987")), false, "inner links stay server-side");
  assert.match(prompt, /被引用或回复的原帖用 messages\[\]\.referenced\.id/);
  assert.match(prompt, /events 的每项 sourceIds 只使用 messages\[\]\.id/);
});

test("generation binds inner layers end to end, and a version 3 cache is regenerated without errors", async (t) => {
  const data = xFixture(t);
  data.account("KawzInvests");
  data.tweet("KawzInvests", "KawzInvests", "2133291626474967276", "2026-12-17T01:00:00.000Z", "Same here", {
    id: "2133235830596714987", text: "NVDA: 收盘买，盘前卖出", username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: status("wayneliang", "2133235830596714987"), relation: "reply",
  });
  const env = { ...data.env, AI_SUMMARY_API_KEY: "fixture", AI_SUMMARY_BASE_URL: "https://summary.fixture/v1", AI_SUMMARY_MODEL: "fixture-model" };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      headline: "NVDA 交易计划",
      stocks: [{ target: "NVDA", opinions: [{ author: "Wayne Liang", view: "收盘买、盘前卖", sourceIds: ["x:2133235830596714987"] }] }],
      crypto: [],
      events: [{ title: "NVDA plan", change: "Wayne Liang 提出收盘买盘前卖", whyTrack: "可检验", evidenceType: "opinion",
        watch: ["次日盘前价格"], invalidate: ["计划撤回"], sourceIds: ["x:2133235830596714987"] }],
    }) } }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = new Date("2026-12-17T03:00:00.000Z");
  const first = await getOrCreateAlphaSummary({ now, env, force: true });
  assert.equal(first.status, "generated");
  assert.equal(first.period.signalContentVersion, 4);
  assert.deepEqual(first.summary.stocks[0].opinions[0].sources, [{
    id: "x:2133235830596714987", link: status("wayneliang", "2133235830596714987"), author: "Wayne Liang",
    layer: "reply", container: { id: "x:2133291626474967276", link: status("KawzInvests", "2133291626474967276") },
  }]);
  assert.deepEqual(first.summary.events[0].sourceIds, ["x:2133291626474967276"], "events cite the outer message");

  // Downgrade the stored row to content version 3: it is shown as-is if the
  // next attempt fails, and replaced by a normal regeneration otherwise.
  const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  const row = db.prepare("select period_key, period_json, summary_json from alpha_summary_cache").get();
  const legacySummary = JSON.parse(row.summary_json);
  legacySummary.stocks[0].opinions[0].sources = [{ id: "x:2133291626474967276", link: status("KawzInvests", "2133291626474967276") }];
  legacySummary.stocks[0].opinions.push({ author: "A", view: "坏字段", sources: [
    { id: "x:2", link: "https://x.com/a/status/2", layer: "quote", container: { id: "x:3", link: "javascript:alert(1)" }, author: 7 },
  ] });
  db.prepare("update alpha_summary_cache set period_json = ?, summary_json = ?").run(
    JSON.stringify({ ...JSON.parse(row.period_json), signalContentVersion: 3 }), JSON.stringify(legacySummary));
  db.close();
  const workingFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls += 1; throw new Error("provider down"); };
  const failed = await getOrCreateAlphaSummary({ now, env });
  assert.equal(failed.status, "error");
  assert.deepEqual(failed.summary.stocks[0].opinions.map((opinion) => opinion.sources), [
    [{ id: "x:2133291626474967276", link: status("KawzInvests", "2133291626474967276") }],
    [{ id: "x:2", link: "https://x.com/a/status/2" }],
  ], "version 3 sources ({ id, link }) and malformed layer fields still parse");
  globalThis.fetch = workingFetch;
  const callsBefore = calls;
  const refreshed = await getOrCreateAlphaSummary({ now, env, force: true });
  assert.ok(calls > callsBefore, "the stale version is regenerated");
  assert.equal(refreshed.status, "generated");
  assert.equal(refreshed.summary.stocks[0].opinions[0].sources[0].layer, "reply");
});

test("a referenced post whose id and link disagree (or point off-platform) gets no id", (t) => {
  const data = xFixture(t);
  data.account("KawzInvests");
  data.channel("macro", "1858640084");
  data.tweet("KawzInvests", "KawzInvests", "100", "2026-12-17T01:00:00.000Z", "Agree", {
    id: "2133235830596714987", text: "收盘买", username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: status("wayneliang", "999"), relation: "reply",
  });
  data.tweet("KawzInvests", "KawzInvests", "101", "2026-12-17T01:01:00.000Z", "Also", {
    text: "盘前卖", username: "wayneliang", displayName: "Wayne Liang",
    tweetUrl: "https://evil.example/wayneliang/status/2133235830596714987", relation: "reply",
  });
  data.tweet("KawzInvests", "KawzInvests", "102", "2026-12-17T01:02:00.000Z", "Fine", {
    text: "吃跳空", username: "wayneliang", displayName: "Wayne Liang", tweetUrl: status("wayneliang", "2133235830596714988"), relation: "reply",
  });
  data.message("macro", "1858640084", 9268, "2026-12-17T02:30:00.000Z", "Agree with the call", {
    id: "1858640084:9001", text: "BTC holds 30k first", channelTitle: "macro", channelUsername: "macro", messageUrl: "https://t.me/macro/9002",
  });
  const byId = new Map(collectSignalSummaryInput(period(), data.env).items.map((item) => [item.id, item]));
  assert.equal(byId.get("x:100").context.id, undefined, "numeric id and status URL disagree");
  assert.equal(byId.get("x:100").context.link, undefined);
  assert.equal(byId.get("x:101").context.id, undefined, "a status-looking path on another domain");
  assert.equal(byId.get("x:102").context.id, "x:2133235830596714988", "a missing id is taken from a real status URL");
  assert.equal(byId.get("telegram:1858640084:9268").context.id, undefined, "Telegram message number and link disagree");
  assert.equal(byId.get("x:100").context.text, "收盘买", "the words stay available to the model");
});
