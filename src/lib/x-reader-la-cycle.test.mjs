// 洛杉矶 X 读取器：定时采集 + 签名推送 + 香港入库的离线模拟。不请求 X，不用真实会话：bridge 是按 v1 协议
// 吐事件的假进程，香港是同进程的 handleLaIngest + 内存 SQLite。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initXPipelineDb, upsertXPipelineAccount, upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";
import { emptyLaState, LA_CYCLE_DEFAULTS, parseLaCycleConfig, planLaRound, runLaCycle } from "./x-reader-la-cycle.ts";
import { createLaFileStore } from "./x-reader-la-store.ts";
import { applyLaIngest, ensureLaTables, handleLaIngest, laIngestConfig, readLaHealth } from "./x-reader-la-ingest.ts";
import { buildLaBatches, LA_HEADERS, LA_LIMITS, signLaPush } from "./x-reader-la-push.ts";
import { summarizeLaReader } from "./system-health.ts";
import { SIGNED_INGEST_PATHS } from "../proxy.ts";

const SECRET = "s".repeat(40);
const URL_ = "https://hk.example/api/x-reader-la/ingest";
const HK_ENV = { X_READER_LA_INGEST_ENABLED: "true", X_READER_LA_PUSH_SECRET: SECRET };
// 读者协议要求 checkedAt 不晚于真实时间 +60s，所以模拟时钟放在 6 小时前，逐轮前进。
const T0 = Math.floor((Date.now() - 6 * 3600_000) / 1000) * 1000;
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const MIN = 60_000;

const AUTHORS = [{ username: "alpha", userId: "7" }, { username: "beta", userId: "8" }, { username: "gamma", userId: "9" }];
function config(over = {}) {
  return parseLaCycleConfig({ enabled: true, pushUrl: URL_, authors: AUTHORS, sessionDbPath: "/var/lib/xreader-la/accounts.db",
    cooldownFilePath: "/var/lib/xreader-la/cooldown.json", ...over });
}

function memoryStore() {
  let state = emptyLaState();
  const queue = [];
  const quarantined = [];
  const calls = { load: 0, save: 0, list: 0 };
  return {
    calls, queue, quarantined,
    get state() { return state; },
    load() { calls.load++; return structuredClone(state); },
    save(s) { calls.save++; state = structuredClone(s); },
    list() { calls.list++; return queue.map(x => ({ ...x })); },
    enqueue(id, body) { queue.push({ id, body }); },
    remove(id) { const i = queue.findIndex(x => x.id === id); if (i >= 0) queue.splice(i, 1); },
    quarantine(id, reason) { const i = queue.findIndex(x => x.id === id); if (i >= 0) quarantined.push({ ...queue.splice(i, 1)[0], reason }); },
  };
}

let seq = 1000;
function tweet(username, userId, createdMs, extra = {}) {
  const id = String(1_900_000_000_000_000_000n + BigInt(seq++));
  return {
    type: "tweet", account: { username, userId },
    feedItem: {
      id, text: `fixture ${id}`, username, displayName: username.toUpperCase(), createdAt: iso(createdMs),
      profileUrl: `https://x.com/${username}`, tweetUrl: `https://x.com/${username}/status/${id}`, userAvatar: "",
      hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null,
      origin: "watch", contentComplete: true, contentSource: "owned-reader", queryLabel: "owned-reader / full", ...extra,
    },
    evidence: { entryId: `tweet-${id}`, entryType: "TimelineTimelineItem", selection: "standalone", tweetId: id, userId, pinned: false },
  };
}
const complete = (account, accepted, over = {}) => ({
  type: "account_complete", username: account.username, userId: account.userId, throughAt: account.throughAt, checkedAt: account.throughAt,
  complete: true, pages: 1, accepted, quarantined: 0, reason: null, coverageKind: "posts-and-quotes",
  replyCoverageComplete: false, replyReason: "reply_focal_unverified", ...over,
});
const DOCTOR_OK = [{ type: "doctor", protocolVersion: 1, sdkVersion: "0.20.1", sessionAvailable: true, coolingDown: false, nextRetryAt: null },
  { type: "cycle_complete", requests: 0 }];

/** 假 bridge：doctor 用 doctorEvents；read 交给 read(task) 生成事件或抛错。记录每个任务。 */
function fakeBridge({ doctorEvents = DOCTOR_OK, read }) {
  const tasks = [];
  const bridge = async (task, onEvent) => {
    tasks.push(structuredClone(task));
    const events = task.mode === "doctor" ? doctorEvents : await read(task);
    for (const e of events) await onEvent({ version: 1, runId: task.runId, ...e });
  };
  return { bridge, tasks, reads: () => tasks.filter(t => t.mode !== "doctor") };
}
/** 每位作者读到 n 条并完整结束。 */
const allComplete = (n = 1) => task => task.accounts.flatMap(a => {
  const items = Array.from({ length: n }, (_, i) => tweet(a.username, a.userId, Date.parse(a.throughAt) - (i + 1) * MIN));
  return [...items, complete(a, n)];
}).concat([{ type: "cycle_complete", requests: task.accounts.length }]);

/** 同进程的香港：handleLaIngest + 内存库；可注入故障。 */
function hongKong({ env = HK_ENV, clock, failures = [] } = {}) {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  for (const a of AUTHORS) upsertXPipelineAccount({ username: a.username, name: a.username, tags: [] }, db);
  const log = [];
  const fetchImpl = async (url, init) => {
    log.push({ url, init });
    const failure = failures.shift();
    if (failure === "network") throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
    if (typeof failure === "number") return { status: failure, json: async () => ({ ok: false, error: "upstream" }) };
    const request = new Request(url, { method: init.method, body: init.body, headers: init.headers });
    const out = await handleLaIngest(request, { env, nowMs: clock, openDb: () => db });
    return { status: out.status, json: async () => out.body };
  };
  return { db, fetchImpl, log };
}
const feedRows = db => db.prepare("select id, username, first_source, inserted_at, query_label from x_feed order by id").all();

function harness({ read, doctorEvents, hk = {}, cfg = {} } = {}) {
  let now = T0;
  const clock = () => now;
  const store = memoryStore();
  const fb = fakeBridge({ doctorEvents, read: read ?? allComplete() });
  const h = hongKong({ clock, ...hk });
  const sleeps = [];
  let ids = 0;
  const run = () => runLaCycle({ config: config(cfg), store, secret: SECRET, bridge: fb.bridge, fetchImpl: h.fetchImpl, clock,
    sleep: async ms => { sleeps.push(ms); }, newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}` });
  return { store, fb, hk: h, sleeps, run, advance: ms => { now += ms; }, now: () => now };
}

// ───────────── 采集侧 ─────────────

test("采集·正常一轮：doctor 不联网 → 限额 read → 落盘 → 推送入库，检查点前进", async () => {
  const t = harness({ read: allComplete(2) });
  const r = await t.run();
  assert.equal(r.status, "read");
  assert.equal(r.reason, null);
  assert.equal(r.tweets, 6);
  assert.deepEqual(r.completedAuthors.sort(), ["alpha", "beta", "gamma"]);
  assert.equal(r.push.delivered, 1);
  assert.equal(t.store.queue.length, 0);
  const [doctor, read] = t.fb.tasks;
  assert.equal(doctor.mode, "doctor");
  assert.equal(doctor.maxRequests, 0);
  assert.equal(read.maxRequests, 30, "每轮请求预算");
  assert.equal(read.maxPages, 3);
  assert.equal(read.deadlineMs, 180_000);
  assert.equal(read.minIntervalMs, 2000);
  assert.equal(read.sessionDbPath, "/var/lib/xreader-la/accounts.db");
  assert.equal(read.accounts[0].fromAt, iso(T0 - 2 * 3600_000), "首轮回看 2 小时");
  for (const a of AUTHORS) assert.equal(t.store.state.checkpoints[a.username].throughAt, iso(T0));
  const rows = feedRows(t.hk.db);
  assert.equal(rows.length, 6);
  assert.ok(rows.every(row => row.first_source === "owned-reader" && row.query_label === "owned-reader / la"));
  const obs = t.hk.db.prepare("select distinct source from x_feed_observations").all().map(x => x.source);
  assert.deepEqual(obs, ["owned-reader-la"]);
  const health = readLaHealth(t.hk.db, "la-1", t.now());
  assert.equal(health.tweets24h, 6);
  assert.equal(health.status.pause, null);

  // 下一轮：间隔未到不读；到点后窗口 = 上次上界 - 15 分钟重叠
  t.advance(5 * MIN);
  assert.equal((await t.run()).status, "not_due");
  assert.equal(t.fb.reads().length, 1);
  t.advance(25 * MIN);
  await t.run();
  assert.equal(t.fb.reads()[1].accounts[0].fromAt, iso(T0 - 15 * MIN));
});

test("采集·超时：整轮作废、不推进检查点、不入队，保守停一小时且期间不读 X", async () => {
  const t = harness({ read: () => { throw new Error("bridge_timeout"); } });
  const r = await t.run();
  assert.equal(r.status, "read_failed");
  assert.equal(r.reason, "bridge_timeout");
  assert.equal(r.queued, 0);
  assert.deepEqual(t.store.state.checkpoints, {});
  assert.equal(t.store.state.pause.reason, "bridge_timeout");
  assert.equal(t.store.state.pause.nextRetryAt, iso(T0 + LA_CYCLE_DEFAULTS.unknownStopMs));
  assert.equal(r.push.heartbeat, "sent", "停着也上报状态给香港");
  t.advance(30 * MIN);
  const again = await t.run();
  assert.equal(again.status, "paused");
  assert.equal(t.fb.tasks.length, 2, "暂停期间不调 bridge（只有第一轮的 doctor+read）");
  assert.equal(readLaHealth(t.hk.db, "la-1", t.now()).status.pause.reason, "bridge_timeout");
});

test("采集·限流冷却：按 bridge 给的到期时间停在原地，已校验推文照常上送，到期后才再读", async () => {
  const retryAt = iso(T0 + 50 * MIN);
  const t = harness({ read: task => {
    const [a] = task.accounts;
    return [tweet(a.username, a.userId, T0 - 5 * MIN), complete(a, 1),
      { type: "paused", reason: "rate_limited", nextRetryAt: retryAt }, { type: "cycle_complete", requests: 4 }];
  } });
  const r = await t.run();
  assert.equal(r.reason, "rate_limited");
  assert.deepEqual(t.store.state.pause && [t.store.state.pause.reason, t.store.state.pause.nextRetryAt], ["rate_limited", retryAt]);
  assert.deepEqual(r.completedAuthors, ["alpha"]);
  assert.deepEqual(Object.keys(t.store.state.checkpoints), ["alpha"]);
  assert.equal(feedRows(t.hk.db).length, 1);
  t.advance(30 * MIN);
  assert.equal((await t.run()).status, "paused");
  assert.equal(t.fb.reads().length, 1, "冷却中不读、不换号");
  t.advance(25 * MIN);
  await t.run();
  assert.equal(t.fb.reads().length, 2, "到期后恢复");
  assert.equal(t.fb.reads()[1].sessionDbPath, t.fb.reads()[0].sessionDbPath, "同一会话，不换号");
});

test("采集·doctor 报冷却：不发 read 任务", async () => {
  const t = harness({ doctorEvents: [{ type: "doctor", protocolVersion: 1, sdkVersion: "0.20.1", sessionAvailable: true, coolingDown: true, nextRetryAt: iso(T0 + 40 * MIN) },
    { type: "cycle_complete", requests: 0 }] });
  const r = await t.run();
  assert.equal(r.reason, "session_cooldown");
  assert.equal(t.fb.reads().length, 0);
  assert.equal(t.store.state.pause.nextRetryAt, iso(T0 + 40 * MIN));
  assert.equal(t.store.state.lastReadAt, null);
});

test("采集·认证失败：无限期停住，等运维清除；几天后仍不读", async () => {
  const t = harness({ read: () => [{ type: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, { type: "cycle_complete", requests: 1 }] });
  const r = await t.run();
  assert.equal(r.reason, "login_or_access_challenge");
  assert.equal(t.store.state.pause.nextRetryAt, null);
  for (let i = 0; i < 3; i++) { t.advance(24 * 3600_000); assert.equal((await t.run()).reason, "login_or_access_challenge"); }
  assert.equal(t.fb.reads().length, 1);
  const item = summarizeLaReader(readLaHealth(t.hk.db, "la-1", t.now()), new Date(t.now()));
  assert.equal(item.status, "error");
  assert.match(item.detail, /已停：login_or_access_challenge/);
  // 会话不可用同样要人工处理
  const s = harness({ doctorEvents: [{ type: "doctor", protocolVersion: 1, sdkVersion: "0.20.1", sessionAvailable: false, coolingDown: false, nextRetryAt: null }, { type: "cycle_complete", requests: 0 }] });
  await s.run();
  assert.deepEqual([s.store.state.pause.reason, s.store.state.pause.nextRetryAt], ["session_unavailable", null]);
});

test("采集·只读到部分作者：完整的推进，未完成的不推进且下轮优先", async () => {
  const t = harness({ read: task => {
    const [a, b] = task.accounts;
    return [tweet(a.username, a.userId, T0 - MIN), complete(a, 1),
      tweet(b.username, b.userId, T0 - 2 * MIN), complete(b, 1, { complete: false, reason: "request_budget_reached" }),
      { type: "paused", reason: "request_budget_reached", nextRetryAt: null }, { type: "cycle_complete", requests: 30 }];
  } });
  const r = await t.run();
  assert.equal(r.status, "read");
  assert.equal(r.reason, "request_budget_reached");
  assert.deepEqual(r.completedAuthors, ["alpha"]);
  assert.deepEqual(r.incompleteAuthors, ["beta"]);
  assert.equal(t.store.state.pause, null, "预算用完不是冷却");
  assert.deepEqual(Object.keys(t.store.state.checkpoints), ["alpha"]);
  assert.equal(feedRows(t.hk.db).length, 2, "已校验推文都入库");
  const inbox = t.hk.db.prepare("select coverage_json from x_reader_la_inbox where tweets > 0").get();
  assert.deepEqual(JSON.parse(inbox.coverage_json).map(c => [c.username, c.complete]), [["alpha", true], ["beta", false]]);
  const next = planLaRound(config(), t.store.state, T0 + 30 * MIN);
  assert.deepEqual(next.map(a => a.username), ["beta", "gamma", "alpha"]);
  assert.equal(next[0].fromAt, iso(T0 + 30 * MIN - 2 * 3600_000), "未完成作者仍按首轮回看");
});

test("采集·协议错误或缺终止事件：整轮作废", async () => {
  for (const events of [
    () => [tweet("zeta", "99", T0 - MIN), { type: "cycle_complete", requests: 1 }], // 计划外作者
    task => [tweet(task.accounts[0].username, task.accounts[0].userId, T0 - MIN)],       // 无 cycle_complete
  ]) {
    const t = harness({ read: events });
    const r = await t.run();
    assert.equal(r.status, "read_failed");
    assert.equal(r.queued, 0);
    assert.deepEqual(t.store.state.checkpoints, {});
    assert.equal(feedRows(t.hk.db).length, 0);
  }
});

test("采集·长期缺口：回看不超过 24 小时并标 gap", () => {
  const state = emptyLaState();
  state.checkpoints.alpha = { throughAt: iso(T0 - 3 * 24 * 3600_000) };
  const [alpha] = planLaRound(config({ authors: [AUTHORS[0]] }), state, T0);
  assert.equal(alpha.fromAt, iso(T0 - 24 * 3600_000));
  assert.equal(alpha.gap, true);
});

// ───────────── 推送侧 ─────────────

test("推送·失败重试：5xx 两次后成功；三次都失败则留在队列，下一轮先送旧批次，不因推送失败重读 X", async () => {
  const t = harness({ hk: { failures: [502, "network"] } });
  const r = await t.run();
  assert.equal(r.push.delivered, 1);
  assert.deepEqual(t.sleeps, LA_LIMITS.pushBackoffMs);
  const nonces = t.hk.log.map(x => x.init.headers[LA_HEADERS.nonce]);
  assert.equal(new Set(nonces).size, 3, "每次重试换 nonce");
  assert.equal(new Set(t.hk.log.map(x => x.init.body)).size, 1, "正文不变");

  const u = harness({ hk: { failures: [500, 500, 500] } });
  const first = await u.run();
  assert.equal(first.push.stoppedBy, "http_500");
  assert.equal(u.store.queue.length, 1);
  assert.equal(u.fb.reads().length, 1);
  u.advance(30 * MIN);
  const second = await u.run();
  assert.equal(second.push.delivered, 2, "旧批次 + 本轮新批次");
  assert.equal(u.store.queue.length, 0);
  const batches = u.hk.db.prepare("select generated_at from x_reader_la_inbox where tweets > 0 order by received_at, rowid").all();
  assert.deepEqual(batches.map(b => b.generated_at), [iso(T0), iso(T0 + 30 * MIN)], "按入队先后送达");

  assert.equal(u.hk.log.length, 3 + 2, "第一轮至多 3 次，第二轮各 1 次");
  const v = harness({ hk: { failures: [503] } });
  const disabled = await v.run();
  assert.deepEqual([disabled.push.stoppedBy, v.hk.log.length, v.store.queue.length], ["upstream", 1, 1], "香港关闭（503）不重试，留队");
});

test("推送·重复推送：同 batchId 同正文回 duplicate，不重复入库；同号异文 409", async () => {
  let now = T0;
  const h = hongKong({ clock: () => now });
  const [batch] = buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0), status: status(),
    accounts: [{ username: "alpha", userId: "7", fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }],
    tweets: [strip(tweet("alpha", "7", T0 - MIN))] }).batches;
  const body = JSON.stringify(batch);
  const first = await post(h, body, now);
  assert.equal(first.status, 200);
  assert.equal(first.body.applied, 1);
  const again = await post(h, body, now);
  assert.deepEqual([again.status, again.body.duplicate, again.body.applied], [200, true, 1]);
  assert.equal(feedRows(h.db).length, 1);
  assert.equal(h.db.prepare("select count(*) n from x_reader_la_inbox").get().n, 1);
  const changed = JSON.stringify({ ...batch, status: { ...batch.status, outboxDepth: 9 } });
  assert.equal((await post(h, changed, now)).status, 409);
});

test("推送·签名错误：香港 401 拒收，洛杉矶保留批次并停止本轮推送", async () => {
  const t = harness({ hk: { env: { ...HK_ENV, X_READER_LA_PUSH_SECRET: "x".repeat(40) } } });
  const r = await t.run();
  assert.equal(r.push.stoppedBy, "bad signature");
  assert.equal(t.store.queue.length, 1);
  assert.equal(t.hk.log.length, 1, "401 不重试");
  assert.equal(feedRows(t.hk.db).length, 0);
  // 篡改正文同样 401
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(heartbeat());
  const headers = signed(body, T0);
  const out = await handleLaIngest(new Request(URL_, { method: "POST", body: body.replace("la-1", "la-2"), headers }), { env: HK_ENV, nowMs: () => T0, openDb: () => h.db });
  assert.deepEqual([out.status, out.body.error], [401, "bad signature"]);
});

test("推送·过期或重放：时间戳偏差超 5 分钟、同 nonce 重放均 401；批次超 48 小时 400 并被洛杉矶隔离", async () => {
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(heartbeat());
  const stale = await post(h, body, T0, { ts: T0 - 6 * MIN });
  assert.deepEqual([stale.status, stale.body.error], [401, "stale timestamp"]);
  const headers = signed(body, T0);
  const once = await handleLaIngest(new Request(URL_, { method: "POST", body, headers }), { env: HK_ENV, nowMs: () => T0, openDb: () => h.db });
  assert.equal(once.status, 200);
  const replay = await handleLaIngest(new Request(URL_, { method: "POST", body, headers }), { env: HK_ENV, nowMs: () => T0 + MIN, openDb: () => h.db });
  assert.deepEqual([replay.status, replay.body.error], [401, "replayed nonce"]);

  const t = harness();
  t.store.enqueue("00000000-0000-4000-8000-0000000000aa", JSON.stringify(heartbeat({ generatedAt: iso(T0 - 49 * 3600_000), batchId: "00000000-0000-4000-8000-0000000000aa" })));
  const r = await t.run();
  assert.equal(r.push.quarantined, 1);
  assert.deepEqual(t.store.quarantined.map(q => q.reason), ["batch_expired"]);
  assert.equal(r.push.delivered, 1, "隔离后继续送本轮批次");
});

test("推送·超大包：声明超限或流式超限都 413 且不读库；构包按上限拆分，单条超限丢弃计数", async () => {
  let opened = 0;
  const big = "x".repeat(LA_LIMITS.maxBytes + 1);
  const headers = signed(big, T0);
  const declared = await handleLaIngest(new Request(URL_, { method: "POST", body: big, headers: { ...headers, "content-length": String(big.length) } }),
    { env: HK_ENV, nowMs: () => T0, openDb: () => { opened++; } });
  assert.equal(declared.status, 413);
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(300_000)); c.close(); } });
  const streamed = await handleLaIngest(new Request(URL_, { method: "POST", body: stream, headers, duplex: "half" }), { env: HK_ENV, nowMs: () => T0, openDb: () => { opened++; } });
  assert.equal(streamed.status, 413);
  assert.equal(opened, 0);

  const accounts = AUTHORS.map(a => ({ ...a, fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }));
  const tweets = AUTHORS.flatMap(a => Array.from({ length: 4 }, () => strip(tweet(a.username, a.userId, T0 - MIN, { text: "y".repeat(100_000) }))));
  tweets.push(strip(tweet("beta", "8", T0 - MIN, { text: "z".repeat(150_000) })));
  const built = buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0), accounts, tweets, status: status(), maxBytes: 450_000 });
  assert.ok(built.batches.length >= 3);
  assert.ok(built.batches.every(b => Buffer.byteLength(JSON.stringify(b)) <= 450_000));
  assert.equal(built.batches.reduce((n, b) => n + b.tweets.length, 0), 13);
  for (const b of built.batches) {
    const covered = new Set(b.accounts.map(a => a.username));
    assert.ok(b.tweets.every(tw => covered.has(tw.account.username)), "每批都带自身推文作者的窗口，香港可独立校验");
  }
  assert.deepEqual([...new Set(built.batches.flatMap(b => b.accounts.map(a => a.username)))].sort(), ["alpha", "beta", "gamma"]);
  const tiny = buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0), accounts: accounts.slice(0, 1),
    tweets: [strip(tweet("alpha", "7", T0 - MIN, { text: "q".repeat(5000) })), strip(tweet("alpha", "7", T0 - MIN))], status: status(), maxBytes: 4000 });
  assert.equal(tiny.oversizeDropped, 1);
  assert.equal(tiny.batches.reduce((n, b) => n + b.tweets.length, 0), 1);
});

// ───────────── 香港侧 ─────────────

test("香港·不可用：网络错误按 3 次重试后留队；积压到上限就停读但继续推送", async () => {
  const t = harness({ hk: { failures: ["network", "network", "network"] } });
  const r = await t.run();
  assert.equal(r.push.stoppedBy, "push_network_error");
  assert.equal(t.store.queue.length, 1);
  assert.equal(t.store.state.lastPush.result, "push_network_error");
  for (let i = 0; i < LA_CYCLE_DEFAULTS.outboxMaxBatches; i++) t.store.enqueue(`00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}`, JSON.stringify(heartbeat({ batchId: `00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}` })));
  t.hk.log.length = 0;
  const failing = hongKong({ clock: () => t.now(), failures: Array(10).fill("network") });
  t.advance(30 * MIN);
  const full = await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: failing.fetchImpl, clock: t.now, sleep: async () => {} });
  assert.deepEqual([full.status, full.reason], ["paused", "outbox_full"]);
  assert.equal(t.fb.reads().length, 1, "积压满时不读 X");
  assert.equal(failing.log.length, 3, "仍尝试推送最旧批次");
});

test("香港·与现有来源去重：同一推文只留一行，保留首采来源与首次入库时间，观测记 owned-reader-la；未关注/停用作者跳过且不被启用", async () => {
  const h = hongKong({ clock: () => T0 });
  const shared = tweet("alpha", "7", T0 - 10 * MIN);
  const from985 = { ...shared.feedItem, queryLabel: "985monitor / watch", contentSource: undefined, contentComplete: undefined };
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "alpha", displayName: "ALPHA", createdAt: from985.createdAt, profileUrl: from985.profileUrl, remark: "", feedItem: from985 }, h.db);
  const ownedHk = tweet("beta", "8", T0 - 9 * MIN);
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "beta", displayName: "BETA", createdAt: ownedHk.feedItem.createdAt, profileUrl: ownedHk.feedItem.profileUrl, remark: "owned-reader", feedItem: ownedHk.feedItem }, h.db);
  const before = Object.fromEntries(feedRows(h.db).map(r => [r.id, r]));
  h.db.prepare("update x_accounts set enabled = 0 where username_key = 'gamma'").run();
  const accounts = [["alpha", "7"], ["beta", "8"], ["gamma", "9"], ["delta", "10"]].map(([username, userId]) => ({ username, userId, fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }));
  const [batch] = buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0 + MIN), status: status(), accounts,
    tweets: [strip(shared), strip(ownedHk), strip(tweet("gamma", "9", T0 - MIN)), strip(tweet("delta", "10", T0 - MIN))] }).batches;
  const out = await post(h, JSON.stringify(batch), T0 + MIN);
  assert.deepEqual([out.status, out.body.applied, out.body.skipped], [200, 2, 2]);
  const rows = feedRows(h.db);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.first_source, before[row.id].first_source);
    assert.equal(row.inserted_at, before[row.id].inserted_at);
  }
  assert.equal(before[shared.feedItem.id].first_source, "monitor985");
  const obs = h.db.prepare("select tweet_id, source from x_feed_observations order by tweet_id, source").all().map(r => `${r.tweet_id === shared.feedItem.id ? "985帖" : "自有帖"}:${r.source}`);
  assert.deepEqual(obs, ["985帖:monitor985", "985帖:owned-reader-la", "自有帖:owned-reader", "自有帖:owned-reader-la"]);
  assert.equal(h.db.prepare("select enabled from x_accounts where username_key='gamma'").get().enabled, 0, "不重新启用");
  assert.equal(h.db.prepare("select count(*) n from x_accounts where username_key='delta'").get().n, 0, "不新增作者");
});

test("香港·格式错误只拒收：未知字段、错节点、计划外作者、窗口外推文都 400，库内不变", async () => {
  const h = hongKong({ clock: () => T0 });
  const accounts = [{ username: "alpha", userId: "7", fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }];
  const good = buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0), status: status(), accounts, tweets: [strip(tweet("alpha", "7", T0 - MIN))] }).batches[0];
  const cases = {
    unknownField: { ...good, extra: 1 },
    wrongNode: { ...good, node: "la-2" },
    unplannedAuthor: { ...good, tweets: [strip(tweet("beta", "8", T0 - MIN))] },
    outsideWindow: { ...good, tweets: [strip(tweet("alpha", "7", T0 - 2 * 3600_000))] },
    privatePath: { ...good, status: { ...good.status, sessionDbPath: "/var/lib/xreader-la/accounts.db" } },
  };
  for (const [name, payload] of Object.entries(cases)) {
    const out = await post(h, JSON.stringify(payload), T0);
    assert.equal(out.status, 400, name);
  }
  assert.equal(feedRows(h.db).length, 0);
  assert.deepEqual(h.db.prepare("select name from sqlite_master where name like 'x_reader_la%'").all(), [], "拒收的请求连表都不建");
  const notJson = await post(h, "{", T0);
  assert.deepEqual([notJson.status, notJson.body.error], [400, "invalid json"]);
});

test("香港·写入失败整体回滚，回 500，洛杉矶留队下轮重送", async () => {
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(buildLaBatches({ node: "la-1", runId: "11111111-1111-4111-8111-111111111111", generatedAt: iso(T0), status: status(),
    accounts: [{ username: "alpha", userId: "7", fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }],
    tweets: [strip(tweet("alpha", "7", T0 - MIN))] }).batches[0]);
  ensureLaTables(h.db); // 先建表才能挂触发器
  h.db.exec("create trigger boom before insert on x_reader_la_inbox begin select raise(abort, 'disk'); end;");
  const out = await post(h, body, T0);
  assert.equal(out.status, 500);
  assert.equal(feedRows(h.db).length, 0, "推文写入随事务回滚");
  h.db.exec("drop trigger boom");
  assert.equal((await post(h, body, T0)).body.applied, 1);
});

// ───────────── 开关关闭 = 与现在一致 ─────────────

test("关闭·洛杉矶：enabled=false（缺省）时不读状态、不跑 bridge、不联网", async () => {
  assert.equal(parseLaCycleConfig({}).enabled, false);
  const store = memoryStore();
  let calls = 0;
  const r = await runLaCycle({ config: parseLaCycleConfig({ authors: AUTHORS, pushUrl: URL_ }), store, secret: SECRET,
    bridge: async () => { calls++; }, fetchImpl: async () => { calls++; }, clock: () => T0 });
  assert.equal(r.status, "disabled");
  assert.equal(calls, 0);
  assert.deepEqual(store.calls, { load: 0, save: 0, list: 0 });
  // 开了但缺密钥：停住、不读 X
  const s = harness();
  const missing = await runLaCycle({ config: config(), store: s.store, secret: "short", bridge: s.fb.bridge, fetchImpl: s.hk.fetchImpl, clock: () => T0 });
  assert.equal(missing.reason, "configuration_missing");
  assert.equal(s.fb.tasks.length, 0);
  assert.equal(s.store.state.pause, null, "补齐密钥后下一轮自动恢复");
});

test("关闭·香港：开关或密钥缺失回 503，不读正文、不打开库、不建表；健康页不出现", async () => {
  const body = JSON.stringify(heartbeat());
  for (const env of [{}, { X_READER_LA_PUSH_SECRET: SECRET }, { X_READER_LA_INGEST_ENABLED: "true" }, { X_READER_LA_INGEST_ENABLED: "true", X_READER_LA_PUSH_SECRET: "short" }]) {
    let opened = 0;
    const out = await handleLaIngest(new Request(URL_, { method: "POST", body, headers: signed(body, T0) }), { env, nowMs: () => T0, openDb: () => { opened++; } });
    assert.deepEqual([out.status, out.body.error, opened], [503, "ingest disabled", 0]);
    assert.equal(laIngestConfig(env).enabled, false);
  }
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  const tables = db.prepare("select name from sqlite_master where name like 'x_reader_la%'").all();
  assert.deepEqual(tables, []);
  assert.equal(readLaHealth(db, "la-1", T0).receivedAt, null);
  const pending = summarizeLaReader(readLaHealth(db, "la-1", T0), new Date(T0));
  assert.equal(pending.status, "warning");
});

test("关闭·代理白名单只多一条精确路径，前缀或子路径仍要登录", () => {
  assert.deepEqual([...SIGNED_INGEST_PATHS].sort(), ["/api/onchain-scan/ingest", "/api/x-reader-la/ingest"]);
  assert.equal(SIGNED_INGEST_PATHS.has("/api/x-reader-la/ingest/"), false);
  assert.equal(SIGNED_INGEST_PATHS.has("/api/x-reader-la"), false);
});

test("健康页：冷却中黄、积压黄、重叠作者提示、超时未推送 stale", () => {
  const view = { node: "la-1", receivedAt: iso(T0), batches24h: 4, tweets24h: 12, skipped24h: 1,
    status: { ...status(), pause: { reason: "rate_limited", nextRetryAt: iso(T0 + 20 * MIN), since: iso(T0) }, outboxDepth: 2, authors: ["alpha", "hzzzz666"] } };
  const item = summarizeLaReader(view, new Date(T0 + 5 * MIN), ["hzzzz666"]);
  assert.equal(item.status, "warning");
  assert.match(item.detail, /冷却中（rate_limited）/);
  assert.match(item.detail, /待推 2/);
  assert.match(item.detail, /重叠 1 位/);
  assert.match(item.detail, /未关注跳过 1/);
  const fresh = summarizeLaReader({ ...view, status: { ...status(), authors: ["alpha"] } }, new Date(T0 + 5 * MIN), ["hzzzz666"]);
  assert.equal(fresh.status, "ok");
  const old = summarizeLaReader({ ...view, status: { ...status(), authors: ["alpha"] } }, new Date(T0 + 2 * 3600_000));
  assert.equal(old.stale, true);
});

test("文件存储：原子写、按入队顺序、隔离区带原因、坏 id 拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "la-store-"));
  try {
    let t = T0;
    const store = createLaFileStore(dir, () => t++);
    assert.deepEqual(store.load(), emptyLaState());
    store.enqueue("00000000-0000-4000-8000-000000000002", "b");
    store.enqueue("00000000-0000-4000-8000-000000000001", "a");
    assert.deepEqual(store.list().map(x => x.body), ["b", "a"]);
    store.quarantine("00000000-0000-4000-8000-000000000002", "batch_expired");
    store.remove("00000000-0000-4000-8000-000000000001");
    assert.deepEqual(store.list(), []);
    assert.equal(readdirSync(join(dir, "quarantine")).length, 2);
    store.save({ ...emptyLaState(), lastRunAt: iso(T0) });
    assert.equal(store.load().lastRunAt, iso(T0));
    assert.throws(() => store.enqueue("../../etc/passwd", "x"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("配置：未知字段、越界预算、非 https 或别的路径、私有目录外的会话路径都拒绝", () => {
  for (const bad of [{ extra: 1 }, { maxRequests: 81 }, { maxPages: 6 }, { intervalMs: 60_000 }, { pushUrl: "http://hk.example/api/x-reader-la/ingest" },
    { pushUrl: "https://hk.example/api/onchain-scan/ingest" }, { sessionDbPath: "/home/orca/accounts.db" }, { authors: [{ username: "a", userId: "1" }, { username: "A", userId: "2" }] }]) {
    assert.throws(() => parseLaCycleConfig(bad), /configuration_invalid/, JSON.stringify(bad));
  }
});

test("applyLaIngest 也能直接用（状态行不被旧批次覆盖）", () => {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  const newer = JSON.stringify(heartbeat({ generatedAt: iso(T0), batchId: "00000000-0000-4000-8000-000000000101", status: { ...status(), outboxDepth: 0 } }));
  const older = JSON.stringify(heartbeat({ generatedAt: iso(T0 - 10 * MIN), batchId: "00000000-0000-4000-8000-000000000102", status: { ...status(), outboxDepth: 7 } }));
  assert.equal(applyLaIngest(db, { body: newer, nonce: "a".repeat(32), node: "la-1", nowMs: T0 }).status, 200);
  assert.equal(applyLaIngest(db, { body: older, nonce: "b".repeat(32), node: "la-1", nowMs: T0 }).status, 200);
  assert.equal(readLaHealth(db, "la-1", T0).status.outboxDepth, 0);
});

// ───────────── helpers ─────────────
function status() {
  return { lastReadAt: iso(T0), lastReason: null, requests: 3, pause: null, outboxDepth: 0, intervalMs: 1_800_000, authors: ["alpha", "beta", "gamma"] };
}
function heartbeat(over = {}) {
  return { kind: "x-reader-la", version: 1, node: "la-1", batchId: "00000000-0000-4000-8000-000000000099", runId: null, generatedAt: iso(T0), accounts: [], tweets: [], status: status(), ...over };
}
function strip(event) { return { account: event.account, feedItem: event.feedItem, evidence: event.evidence }; }
let nonceSeq = 0;
function signed(body, ts, nonce = (++nonceSeq).toString(16).padStart(32, "0")) {
  return { "content-type": "application/json", [LA_HEADERS.timestamp]: String(ts), [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: signLaPush(SECRET, ts, nonce, body) };
}
async function post(h, body, nowMs, { ts = nowMs } = {}) {
  return handleLaIngest(new Request(URL_, { method: "POST", body, headers: signed(body, ts) }), { env: HK_ENV, nowMs: () => nowMs, openDb: () => h.db });
}
