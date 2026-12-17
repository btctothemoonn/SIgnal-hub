import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apewireChannelRef, apewireItemId, normalizeApeWireMessage, splitApeWireText, APEWIRE_STATUS_KEY } from "./apewire-news.ts";
import {
  APEWIRE_PUSH_BURST_LIMIT, APEWIRE_PUSH_FRESH_MS, APEWIRE_PUSH_MERGE_WAIT_MS, APEWIRE_PUSH_SETTING_KEY, APEWIRE_PUSH_TTL_MS,
  enqueueApeWirePush, flushApeWirePush, ingestApeWireMessage, revalidateApeWirePush, writeApeWireStatus,
} from "./apewire-news-push.ts";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { getEqnNewsDetail } from "./eqn-news-detail.ts";
import { reconcileEqnNewsPush } from "./eqn-news-push.ts";
import { openEqnNewsStore } from "./eqn-news-store.ts";
import { apewireHealthItem } from "./system-health.ts";
import { createNewsPushSource } from "./web-push-worker.ts";

const dir = mkdtempSync(join(tmpdir(), "apewire-"));
const env = { SIGNAL_HUB_RUNTIME_DIR: dir };
const pushPath = join(dir, "daily-investment-brief.sqlite");
const store = openEqnNewsStore(join(dir, "eqn-news", "news.sqlite"));
const channelId = "2123456789";
const now = Date.parse("2026-12-17T12:00:00Z");
const post = (messageId, text, date = now) => ({ channelId, username: "apewirenewsCN", messageId, text, date });
const outbox = () => {
  const db = new DatabaseSync(pushPath);
  try { return db.prepare("SELECT event_json FROM important_push_outbox ORDER BY sequence").all().map(row => JSON.parse(String(row.event_json))); }
  finally { db.close(); }
};
const ingest = (message, at = now, extra = {}) => ingestApeWireMessage(store, message, { now: at, path: pushPath, env, ...extra });

try {
  // Normalization: ID, link, headline, footer, coin recognition.
  const sample = "*英伟达向美国SEC提交10-Q文件 - RTRS\n\n$NVDA\n\n@apewirenews";
  assert.deepEqual(splitApeWireText(sample), { title: "英伟达向美国SEC提交10-Q文件 - RTRS", original: "*英伟达向美国SEC提交10-Q文件 - RTRS\n$NVDA" });
  const item = normalizeApeWireMessage(post(630, sample), now + 900);
  assert.equal(item.id, `ape:${channelId}:630`);
  assert.equal(apewireItemId(`-100${channelId}`, 630), item.id, "the -100 peer prefix is not part of the ID");
  assert.equal(item.url, "https://t.me/apewirenewsCN/630");
  assert.equal(item.source, "apewire");
  assert.equal(item.sourceName, "ApeWire");
  assert.deepEqual(item.coins.map(coin => coin.symbol), ["NVDA"]);
  assert.equal(item.receivedAt, now + 900);
  assert.equal(normalizeApeWireMessage(post(631, "@apewirenews")), null, "a footer-only post has no headline");
  assert.equal(normalizeApeWireMessage({ ...post(1, "x"), channelId: "abc" }), null);
  assert.deepEqual(normalizeApeWireMessage(post(646, "独家：SpaceX正与博通联合自研AI芯片 - RTRS\n\n$SPCX $AVGO $TSM\n\n@apewirenews")).coins.map(c => c.symbol), ["SPCX", "AVGO", "TSM"]);
  assert.equal(apewireChannelRef({}), "apewirenewsCN");
  assert.equal(apewireChannelRef({ APEWIRE_CHANNEL: "https://t.me/apewirenewsCN" }), "apewirenewsCN");
  assert.equal(apewireChannelRef({ APEWIRE_CHANNEL: "bad channel!" }), "apewirenewsCN");

  // Realtime ingestion: stored once, pushed once; a re-read or an edit never pushes again.
  writeApeWireStatus(store, { channel: "apewirenewsCN", readable: true, joined: true }, now);
  const first = ingest(post(630, sample), now + 2_000);
  assert.deepEqual(first, { stored: true, id: item.id, decision: "sent" });
  assert.equal(ingest(post(630, sample), now + 3_000).stored, false, "the same post is idempotent");
  const edited = ingest(post(630, `${sample}\n更正：已撤回`), now + 4_000);
  assert.equal(edited.stored, true, "an edit updates the stored text");
  assert.equal(edited.decision, "sent", "the stored decision is returned, not a new push");
  assert.ok(store.get(item.id).original.includes("已撤回"));
  assert.equal(store.get(item.id).receivedAt, now + 2_000, "first arrival time is kept");
  let events = outbox();
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], ruleVersion: undefined }, {
    id: item.id, episodeId: item.id, source: "news", stage: "apewire_news", priority: 1,
    title: "ApeWire · NVDA", body: "英伟达向美国SEC提交10-Q文件 - RTRS", target: `/news?story=${encodeURIComponent(item.id)}`,
    occurredAt: new Date(now).toISOString(), sourcePublishedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + APEWIRE_PUSH_TTL_MS).toISOString(), ruleVersion: undefined, evidence: [item.id],
  });
  assert.equal(store.getState(APEWIRE_STATUS_KEY).lastMessageId, 630);

  // The news page: own source, search, coin filter and detail by ape: ID.
  store.upsert(normalizeEqnNews({ no: 9001, time: now, zh: "英伟达向SEC提交10-Q文件", source: "bwenews", coins: ["NVDA"] }, "mcp", now));
  assert.deepEqual(store.feed({ source: "apewire" }).items.map(row => row.id), [item.id]);
  assert.deepEqual(store.feed({ source: "APEWIRE" }).items.map(row => row.id), [item.id], "source filter ignores case");
  assert.deepEqual(store.feed({ coin: "NVDA" }).items.map(row => row.id).sort(), ["9001", item.id].sort(), "no cross-source grouping: both rows show");
  assert.ok(store.feed({ q: "已撤回" }).items.some(row => row.id === item.id));
  assert.ok(store.sources().some(source => source.source === "apewire" && source.name === "ApeWire"));
  const detail = await getEqnNewsDetail(item.id, { store, now: now + 60_000, market: { resolve: async () => null } });
  assert.equal(detail.item.id, item.id);
  assert.deepEqual(detail.reactions.map(r => r.minutes), [1, 5, 15, 60]);

  // EquationNews push rule never picks up ApeWire rows (they have their own rule) and stays unchanged.
  store.upsert({ ...normalizeApeWireMessage(post(700, "Binance will list FOO $FOO"), now), score: 100 });
  reconcileEqnNewsPush(store, now + 1000, pushPath);
  assert.ok(!outbox().some(event => event.stage === "eqn_news" && event.evidence.some(id => id.startsWith("ape:"))));

  // Start-up / catch-up: history is stored but never pushed.
  const old = ingest(post(500, "*旧闻：美联储维持利率不变", now - APEWIRE_PUSH_FRESH_MS - 1), now);
  assert.deepEqual([old.stored, old.decision], [true, "stale"]);
  assert.equal(ingest(post(500, "*旧闻：美联储维持利率不变", now - APEWIRE_PUSH_FRESH_MS - 1), now + 1).decision, "stale");
  assert.equal(outbox().filter(event => event.stage === "apewire_news").length, 1);

  // Bursts: BURST_LIMIT singles a minute, then one merged push for the rest.
  const t0 = now + 10 * 60_000;
  const burst = [801, 802, 803, 804, 805].map((id, index) => ingest(post(id, `*快讯 ${id} $BTC`, t0 + index * 1000), t0 + index * 1000));
  assert.equal(APEWIRE_PUSH_BURST_LIMIT, 3);
  assert.deepEqual(burst.map(r => r.decision), ["sent", "sent", "sent", "queued", "queued"]);
  assert.equal(flushApeWirePush(store, { now: t0 + 3_000 + APEWIRE_PUSH_MERGE_WAIT_MS - 1, path: pushPath, env }), null, "held until the merge wait passes");
  const merged = flushApeWirePush(store, { now: t0 + 3_000 + APEWIRE_PUSH_MERGE_WAIT_MS, path: pushPath, env });
  assert.equal(merged.id, `ape-digest:ape:${channelId}:804`);
  assert.equal(merged.title, "ApeWire · 2 条快讯 · BTC");
  assert.equal(merged.body, "快讯 804 $BTC；快讯 805 $BTC");
  assert.equal(merged.target, "/news?source=apewire");
  assert.deepEqual(merged.evidence, [804, 805].map(id => `ape:${channelId}:${id}`));
  assert.equal(flushApeWirePush(store, { now: t0 + 120_000, path: pushPath, env }), null, "merged posts are not pushed again");
  assert.equal(ingest(post(804, "*快讯 804 $BTC", t0 + 3000), t0 + 50_000).decision, "merged");

  // Settings switch and env switch.
  store.setState(APEWIRE_PUSH_SETTING_KEY, false);
  const t1 = now + 30 * 60_000;
  assert.equal(ingest(post(900, "*开关关闭时的快讯", t1), t1).decision, "disabled");
  assert.equal(revalidateApeWirePush(store, outbox().find(event => event.id === item.id), now + 5_000, env), false, "switching off cancels pending deliveries");
  store.setState(APEWIRE_PUSH_SETTING_KEY, true);
  assert.equal(ingest(post(900, "*开关关闭时的快讯", t1), t1 + 1000).decision, "disabled", "turning back on does not push what arrived while off");
  assert.equal(revalidateApeWirePush(store, outbox().find(event => event.id === item.id), now + 5_000, env), true);
  assert.equal(revalidateApeWirePush(store, outbox().find(event => event.id === item.id), now + APEWIRE_PUSH_TTL_MS, env), false, "expired");
  assert.equal(revalidateApeWirePush(store, outbox().find(event => event.id === item.id), now + 5_000, { ...env, APEWIRE_NEWS_PUSH: "0" }), false);
  assert.equal(ingest(post(901, "*环境关闭", t1 + 5000), t1 + 5000, { env: { ...env, APEWIRE_NEWS_PUSH: "0" } }).decision, "disabled");
  assert.equal(revalidateApeWirePush(store, merged, t0 + 40_000, env), true, "a merged push revalidates against its posts");
  store.setBlockedSources(["apewire"]);
  assert.equal(revalidateApeWirePush(store, outbox().find(event => event.id === item.id), now + 5_000, env), false, "blocked source");
  store.setBlockedSources([]);

  // A queued post that ages out before the flush is dropped, not pushed late.
  const t2 = now + 60 * 60_000;
  for (const id of [1001, 1002, 1003, 1004]) ingest(post(id, `*快讯 ${id}`, t2), t2);
  assert.equal(flushApeWirePush(store, { now: t2 + APEWIRE_PUSH_TTL_MS, path: pushPath, env }), null);
  assert.equal(enqueueApeWirePush(store, `ape:${channelId}:1004`, { now: t2 + APEWIRE_PUSH_TTL_MS, path: pushPath, env }).decision, "expired");

  // Web Push reads the news outbox as soon as it moves (not only on its 60 s cadence).
  const source = createNewsPushSource({ ...env, DAILY_BRIEF_DB: pushPath });
  const db = new DatabaseSync(pushPath);
  const max = Number(db.prepare("SELECT MAX(sequence) AS s FROM important_push_outbox").get().s);
  db.close();
  assert.equal(source.latestSequence(), max);
  assert.equal(createNewsPushSource({ DAILY_BRIEF_DB: join(dir, "missing.sqlite") }).latestSequence(), 0);
  assert.equal(source.revalidate(outbox().find(event => event.id === item.id), now + 5_000), true, "stage apewire_news revalidates in the Web Push worker");

  // Health: reader status is visible, never silent.
  const healthEnv = { EQN_NEWS_DB: join(dir, "eqn-news", "news.sqlite") };
  const at = (ms) => new Date(ms);
  writeApeWireStatus(store, { channel: "apewirenewsCN", readable: true, joined: true, error: null }, now);
  assert.equal(apewireHealthItem(healthEnv, at(now + 60_000)).status, "ok");
  writeApeWireStatus(store, { channel: "apewirenewsCN", readable: true, joined: false, error: "未关注 @apewirenewsCN：收不到实时更新，只能靠轮询补漏" }, now);
  assert.deepEqual([apewireHealthItem(healthEnv, at(now)).status, apewireHealthItem(healthEnv, at(now)).detail.startsWith("未关注")], ["warning", true]);
  writeApeWireStatus(store, { channel: "apewirenewsCN", readable: false, error: "Telegram 采集器停止：TELEGRAM_SESSION 无效，请重新登录" }, now);
  assert.equal(apewireHealthItem(healthEnv, at(now)).status, "error");
  assert.match(apewireHealthItem(healthEnv, at(now)).detail, /会话|SESSION/);
  writeApeWireStatus(store, { channel: "apewirenewsCN", readable: true, joined: true, error: null }, now);
  assert.equal(apewireHealthItem(healthEnv, at(now + 16 * 60_000)).status, "error", "heartbeat stale");
  assert.equal(apewireHealthItem({ EQN_NEWS_DB: join(dir, "none.sqlite") }, at(now)).status, "warning");

  // Split: the signal pipeline and AI summary never see ApeWire.
  const worker = readFileSync(new URL("../../scripts/telegram-pipeline-worker.mjs", import.meta.url), "utf8");
  assert.match(worker, /const seen = new Set\(apewireNewsEnabled\(\) \? \[channelKey\(apewireChannelRef\(\)\)\] : \[\]\);/, "configured signal channels exclude ApeWire");
  assert.match(worker, /if \(apewire\?\.matches\(message\)\) \{ apewire\.ingest\(message, "realtime"\); return; \}/, "realtime ApeWire posts return before the signal pipeline");
  for (const file of ["signal-summary-input.ts", "alpha-summary.ts", "telegram-pipeline-store.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(`./${file}`, import.meta.url), "utf8"), /apewire|eqn-news-store/i, `${file} stays off the news store`);
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("apewire news passed");
