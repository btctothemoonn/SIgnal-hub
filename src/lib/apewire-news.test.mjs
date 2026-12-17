import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apewireChannelRef, apewireItemId, normalizeApeWireMessage, splitApeWireText } from "./apewire-news.ts";
import {
  APEWIRE_PUSH_BURST_LIMIT, APEWIRE_PUSH_FRESH_MS, APEWIRE_PUSH_SETTING_KEY,
  apewirePushHasQueued, enqueueApeWirePush, flushApeWirePush, ingestApeWireMessage, revalidateApeWirePush, writeApeWireStatus,
} from "./apewire-news-push.ts";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { getEqnNewsDetail } from "./eqn-news-detail.ts";
import { reconcileEqnNewsPush } from "./eqn-news-push.ts";
import { openEqnNewsStore } from "./eqn-news-store.ts";
import { apewireHealthItem } from "./system-health.ts";
import { createNewsPushSource } from "./web-push-worker.ts";
import { pushWakeDir } from "./web-push-wake.ts";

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
const ingest = (message, at = now, extra = {}) => ingestApeWireMessage(store, message, { now: at, path: pushPath, env, origin: "realtime", ...extra });
const flush = (at) => flushApeWirePush(store, { now: at, path: pushPath, env });
const apeEvents = () => outbox().filter(event => event.stage === "apewire_news");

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
  const first = ingest(post(630, sample), now + 2_000);
  assert.deepEqual(first, { stored: true, id: item.id, decision: "sent" });
  assert.ok(existsSync(join(pushWakeDir(env), "news")), "the Web Push worker is woken right after the commit");
  assert.equal(ingest(post(630, sample), now + 3_000).stored, false, "the same post is idempotent");
  const edited = ingest(post(630, `${sample}\n更正：已撤回`), now + 4_000);
  assert.equal(edited.stored, true, "an edit updates the stored text");
  assert.equal(edited.decision, "sent", "the stored decision is returned, not a new push");
  assert.ok(store.get(item.id).original.includes("已撤回"));
  assert.equal(store.get(item.id).receivedAt, now + 2_000, "first arrival time is kept");
  assert.equal(apeEvents().length, 1);
  assert.deepEqual({ ...apeEvents()[0], ruleVersion: undefined }, {
    id: item.id, episodeId: item.id, source: "news", stage: "apewire_news", priority: 1,
    title: "ApeWire · NVDA", body: "英伟达向美国SEC提交10-Q文件 - RTRS", target: `/news?story=${encodeURIComponent(item.id)}`,
    occurredAt: new Date(now).toISOString(), sourcePublishedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + APEWIRE_PUSH_FRESH_MS).toISOString(), ruleVersion: undefined, evidence: [item.id],
  });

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

  // [blocker 4] Snapshots (start-up, periodic catch-up, re-read after unblocking) never push, even a 30 s old post,
  // and the silent decision is durable: a later live sighting of the same post (difference replay) stays silent.
  const h = ingest(post(560, "*启动快照里的新帖 $ETH", now - 30_000), now, { origin: "history" });
  assert.deepEqual([h.stored, h.decision], [true, "history"]);
  assert.equal(ingest(post(560, "*启动快照里的新帖 $ETH", now - 30_000), now + 1000).decision, "history", "difference replay after the snapshot");
  assert.equal(ingest(post(500, "*旧闻", now - APEWIRE_PUSH_FRESH_MS - 1), now).decision, "stale", "live but older than 5 minutes");
  assert.equal(ingest(post(501, "*刚好 5 分钟", now - APEWIRE_PUSH_FRESH_MS), now).decision, "stale", "strictly within 5 minutes");
  store.setBlockedSources(["apewire"]);
  assert.deepEqual(ingest(post(570, "*屏蔽期间的快讯", now), now).decision, null, "a blocked source is not stored or decided");
  store.setBlockedSources([]);
  assert.equal(ingest(post(570, "*屏蔽期间的快讯", now), now + 10_000, { origin: "history" }).decision, "history", "unblocked catch-up stays silent");
  assert.equal(apeEvents().length, 1);

  // [blocker 4] The 5-minute limit holds at delivery too: the event expires then and revalidation fails after it.
  const single = apeEvents()[0];
  assert.equal(revalidateApeWirePush(store, single, now + APEWIRE_PUSH_FRESH_MS - 1, env), true);
  assert.equal(revalidateApeWirePush(store, { ...single, expiresAt: new Date(now + 10 * 60_000).toISOString() }, now + 6 * 60_000, env), false,
    "an old event with a longer expiry still fails at 6 minutes");

  // [blocker 5] Clock skew: a post stamped ahead of our clock never produces an event in the push store's future.
  const ahead = ingest(post(580, "*时间略超前 $SOL", now + 30_000), now);
  assert.equal(ahead.decision, "sent");
  assert.ok(Date.parse(apeEvents().at(-1).occurredAt) <= now, "occurredAt is clamped to the enqueue time");
  assert.equal(ingest(post(581, "*时间远超前", now + 5 * 60_000), now).decision, "invalid_time");

  // Bursts: at most BURST_LIMIT notifications in any rolling minute; the rest wait for a free slot and go out merged.
  assert.equal(APEWIRE_PUSH_BURST_LIMIT, 3);
  const t0 = now + 10 * 60_000;
  // Exactly four posts: three singles, the fourth waits until a slot frees (never four notifications in a minute).
  const four = [801, 802, 803, 804].map((id, index) => ingest(post(id, `*快讯 ${id} $BTC`, t0 + index * 1000), t0 + index * 1000));
  assert.deepEqual(four.map(r => r.decision), ["sent", "sent", "sent", "queued"]);
  assert.equal(flush(t0 + 30_000), null, "no slot yet");
  assert.equal(flush(t0 + 59_999), null);
  const late = flush(t0 + 60_000);
  assert.equal(late.id, `ape:${channelId}:804`, "one waiting post goes out as itself once a slot frees");
  const sendTimes = [t0, t0 + 1000, t0 + 2000, t0 + 60_000];
  for (const start of sendTimes) assert.ok(sendTimes.filter(time => time >= start && time < start + 60_000).length <= 3, "never more than 3 in a rolling minute");
  // A sustained burst: the waiting posts are merged into one notification per free slot.
  const t1 = t0 + 10 * 60_000;
  const burst = [901, 902, 903, 904, 905, 906].map((id, index) => ingest(post(id, `*快讯 ${id} $BTC`, t1 + index * 1000), t1 + index * 1000));
  assert.deepEqual(burst.map(r => r.decision), ["sent", "sent", "sent", "queued", "queued", "queued"]);
  const merged = flush(t1 + 60_000);
  assert.equal(merged.id, `ape-digest:ape:${channelId}:904`);
  assert.equal(merged.title, "ApeWire · 3 条快讯 · BTC");
  assert.equal(merged.body, "快讯 904 $BTC；快讯 905 $BTC；快讯 906 $BTC");
  assert.equal(merged.target, "/news?source=apewire");
  assert.equal(merged.expiresAt, new Date(t1 + 3000 + APEWIRE_PUSH_FRESH_MS).toISOString(), "a merged push expires with its oldest post");
  assert.equal(flush(t1 + 120_000), null, "merged posts are not pushed again");
  assert.equal(ingest(post(905, "*快讯 905 $BTC", t1 + 4000), t1 + 50_000).decision, "merged");
  assert.equal(revalidateApeWirePush(store, merged, t1 + 61_000, env), true, "a merged push revalidates against its posts");

  // [blocker 4] After downtime, queued posts older than 5 minutes are dropped, not merged late.
  const t2 = t1 + 60 * 60_000;
  for (const id of [1001, 1002, 1003, 1004, 1005]) ingest(post(id, `*快讯 ${id}`, t2), t2);
  assert.equal(flush(t2 + 6 * 60_000), null);
  assert.equal(enqueueApeWirePush(store, `ape:${channelId}:1004`, { now: t2 + 6 * 60_000, path: pushPath, env }).decision, "expired");
  assert.equal(apewirePushHasQueued({ path: pushPath }), false, "nothing waits after the drop");

  // Idle checks are read-only: a writer holding the brief DB does not stall them.
  const locker = new DatabaseSync(pushPath);
  locker.exec("BEGIN IMMEDIATE");
  try {
    const started = Date.now();
    assert.equal(flushApeWirePush(store, { now: t2 + 7 * 60_000, path: pushPath, env, busyTimeoutMs: 200 }), null);
    assert.ok(Date.now() - started < 150, "no write lock is taken when nothing is queued");
  } finally { locker.exec("ROLLBACK"); locker.close(); }

  // Settings switch and env switch.
  store.setState(APEWIRE_PUSH_SETTING_KEY, false);
  const t3 = t2 + 60 * 60_000;
  assert.equal(ingest(post(1100, "*开关关闭时的快讯", t3), t3).decision, "disabled");
  const fresh = apeEvents().find(event => event.id === `ape:${channelId}:1001`);
  assert.equal(revalidateApeWirePush(store, fresh, t2 + 1000, env), false, "switching off cancels pending deliveries");
  store.setState(APEWIRE_PUSH_SETTING_KEY, true);
  assert.equal(ingest(post(1100, "*开关关闭时的快讯", t3), t3 + 1000).decision, "disabled", "turning back on does not push what arrived while off");
  assert.equal(revalidateApeWirePush(store, fresh, t2 + 1000, env), true);
  assert.equal(revalidateApeWirePush(store, fresh, t2 + 1000, { ...env, APEWIRE_NEWS_PUSH: "0" }), false);
  assert.equal(ingest(post(1101, "*环境关闭", t3 + 5000), t3 + 5000, { env: { ...env, APEWIRE_NEWS_PUSH: "0" } }).decision, "disabled");
  store.setBlockedSources(["apewire"]);
  assert.equal(revalidateApeWirePush(store, fresh, t2 + 1000, env), false, "blocked source");
  store.setBlockedSources([]);

  // Web Push reads the news outbox as soon as it moves (not only on its 60 s cadence).
  const source = createNewsPushSource({ ...env, DAILY_BRIEF_DB: pushPath });
  const db = new DatabaseSync(pushPath);
  const max = Number(db.prepare("SELECT MAX(sequence) AS s FROM important_push_outbox").get().s);
  db.close();
  assert.equal(source.latestSequence(), max);
  assert.equal(createNewsPushSource({ DAILY_BRIEF_DB: join(dir, "missing.sqlite") }).latestSequence(), 0);
  assert.equal(source.revalidate(fresh, t2 + 1000), true, "stage apewire_news revalidates in the Web Push worker");

  // Health: read, store and push are separate; a later success in one part never hides another part's error.
  const healthEnv = { EQN_NEWS_DB: join(dir, "eqn-news", "news.sqlite") };
  const at = (ms) => new Date(ms);
  const health = (ms) => apewireHealthItem(healthEnv, at(ms));
  assert.equal(apewireHealthItem({ EQN_NEWS_DB: join(dir, "none.sqlite") }, at(now)).status, "warning", "waiting for the first read");
  writeApeWireStatus(store, { channel: "apewirenewsCN", syncIntervalMs: 300_000, joined: true, read: null, ingest: null, push: null }, now);
  assert.equal(health(now + 60_000).status, "ok");
  writeApeWireStatus(store, { channel: "apewirenewsCN", joined: false, read: null }, now);
  assert.deepEqual([health(now).status, health(now).detail.startsWith("未关注")], ["warning", true]);
  writeApeWireStatus(store, { channel: "apewirenewsCN", joined: true, ingest: "入库失败：database is locked" }, now);
  writeApeWireStatus(store, { channel: "apewirenewsCN", read: null }, now + 1000);
  assert.equal(health(now + 1000).status, "error", "a later successful read does not clear the ingest error");
  assert.match(health(now + 1000).detail, /入库：入库失败/);
  writeApeWireStatus(store, { channel: "apewirenewsCN", ingest: null, push: "合并推送失败：disk I/O error" }, now + 2000);
  assert.deepEqual([health(now + 2000).status, /推送：/.test(health(now + 2000).detail), /入库/.test(health(now + 2000).detail)], ["error", true, false]);
  writeApeWireStatus(store, { channel: "apewirenewsCN", push: null, read: "Telegram 采集器停止：TELEGRAM_SESSION 无效，请重新登录" }, now);
  assert.match(health(now).detail, /会话|SESSION/);
  writeApeWireStatus(store, { channel: "apewirenewsCN", read: null }, now);
  assert.equal(health(now + 14 * 60_000).status, "ok");
  assert.equal(health(now + 16 * 60_000).status, "error", "heartbeat stale after three missed 5-minute passes (min 15 min)");
  writeApeWireStatus(store, { channel: "apewirenewsCN", syncIntervalMs: 20 * 60_000 }, now);
  assert.equal(health(now + 50 * 60_000).status, "ok", "stale threshold follows the configured catch-up interval");
  assert.equal(health(now + 61 * 60_000).status, "error");

  // Split: the homepage AI summary and signal store never read the news store.
  for (const file of ["signal-summary-input.ts", "alpha-summary.ts", "telegram-pipeline-store.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(`./${file}`, import.meta.url), "utf8"), /apewire|eqn-news-store/i, `${file} stays off the news store`);
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("apewire news passed");
