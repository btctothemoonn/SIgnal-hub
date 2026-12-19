// 洛杉矶 X 读取器：定时采集 + 签名推送 + 香港入库的离线模拟。不请求 X，不用真实会话：bridge 是按 v1 协议
// 吐事件的假进程，香港是同进程的 handleLaIngest + 内存 SQLite。
import assert from "node:assert/strict";
import * as realFs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

const SECRET = "s".repeat(40);
const URL_ = "https://hk.example/api/x-reader-la/ingest";
const HK_ENV = { X_READER_LA_INGEST_ENABLED: "true", CREDENTIALS_DIRECTORY: "/run/credentials/signal-hub-web.service" };
const KEY = () => SECRET;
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
  const calls = { load: 0, save: 0, list: 0, usage: 0 };
  return {
    calls, queue, quarantined,
    get state() { return state; },
    load() { calls.load++; return structuredClone(state); },
    save(s) { calls.save++; state = structuredClone(s); },
    list() { calls.list++; return queue.map(x => ({ ...x })); },
    enqueue(id, body) { queue.push({ id, body }); },
    remove(id) { const i = queue.findIndex(x => x.id === id); if (i >= 0) queue.splice(i, 1); },
    quarantine(id, reason) { const i = queue.findIndex(x => x.id === id); if (i >= 0) quarantined.push({ ...queue.splice(i, 1)[0], reason }); },
    usage() {
      calls.usage++;
      const bytes = list => list.reduce((n, x) => n + Buffer.byteLength(x.body), 0);
      return { outboxBatches: queue.length, outboxBytes: bytes(queue), quarantineBatches: quarantined.length, quarantineBytes: bytes(quarantined), tmpBytes: 0 };
    },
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
  const items = Array.from({ length: n }, (_, i) => tweet(a.username, a.userId, Date.parse(a.throughAt) - (i + 1) * 10_000));
  return [...items, complete(a, n)];
}).concat([{ type: "cycle_complete", requests: task.accounts.length }]);

/** 同进程的香港：handleLaIngest + 内存库；可注入故障。 */
function hongKong({ env = HK_ENV, clock, failures = [], readSecret = KEY } = {}) {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  for (const a of AUTHORS) upsertXPipelineAccount({ username: a.username, name: a.username, tags: [] }, db);
  const log = [];
  const opened = { n: 0 };
  const fetchImpl = async (url, init) => {
    log.push({ url, init });
    const failure = failures.shift();
    if (failure === "network") throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
    if (typeof failure === "number") return { status: failure, json: async () => ({ ok: false, error: "upstream" }) };
    const request = new Request(url, { method: init.method, body: init.body, headers: init.headers });
    const out = await handleLaIngest(request, { env, nowMs: clock, readSecret, openDb: () => { opened.n++; return db; } });
    return { status: out.status, json: async () => out.body };
  };
  return { db, fetchImpl, log, opened };
}
const feedRows = db => db.prepare("select id, username, first_source, inserted_at, query_label from x_feed order by id").all();

function harness({ read, doctorEvents, hk = {}, cfg = {}, store: givenStore } = {}) {
  let now = T0;
  const clock = () => now;
  const store = givenStore ?? memoryStore();
  const fb = fakeBridge({ doctorEvents, read: read ?? allComplete() });
  const h = hongKong({ clock, ...hk });
  const sleeps = [];
  let ids = 0;
  const run = () => runLaCycle({ config: config(cfg), store, secret: SECRET, bridge: fb.bridge, fetchImpl: h.fetchImpl, clock,
    sleep: async ms => { sleeps.push(ms); }, newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}` });
  return { store, fb, hk: h, sleeps, run, advance: ms => { now += ms; }, now: () => now };
}

// ───────────── 采集侧 ─────────────

// ───────────── 采集侧 ─────────────

test("采集·正常一轮：doctor 不联网 → 限额 read → 落盘 → 推送入库，检查点前进", async () => {
  const t = harness({ read: allComplete(2) });
  const r = await t.run();
  assert.equal(r.status, "read");
  assert.equal(r.reason, null);
  assert.equal(r.tweets, 6);
  assert.deepEqual(r.completedAuthors.sort(), ["alpha", "beta", "gamma"]);
  assert.equal(r.push.delivered, 1);
  assert.equal(r.push.heartbeat, "sent");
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
  assert.equal(t.store.state.inFlight, null);
  assert.equal(t.store.state.lastRunAt, new Date(T0).toISOString(), "精确到毫秒保存起点");
  const rows = feedRows(t.hk.db);
  assert.equal(rows.length, 6);
  assert.ok(rows.every(row => row.first_source === "owned-reader" && row.query_label === "owned-reader / la"));
  const obs = t.hk.db.prepare("select distinct source from x_feed_observations").all().map(x => x.source);
  assert.deepEqual(obs, ["owned-reader-la"]);
  const health = readLaHealth(t.hk.db, "la-1", t.now());
  assert.equal(health.tweets24h, 6);
  assert.equal(health.status.pause, null);
  assert.equal(summarizeLaReader(health, new Date(t.now())).status, "ok");

  t.advance(30 * MIN);
  await t.run();
  assert.equal(t.fb.reads()[1].accounts[0].fromAt, iso(T0 - 15 * MIN), "窗口 = 上次上界 - 15 分钟重叠");
});

test("调度：严格 ≥900 秒，870 秒和 899.999 秒都不读，900 秒才读", async () => {
  const t = harness();
  await t.run();
  for (const ms of [870_000, 899_999]) {
    const r = await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: t.hk.fetchImpl, clock: () => T0 + ms, sleep: async () => {} });
    assert.equal(r.status, "not_due", String(ms));
  }
  assert.equal(t.fb.reads().length, 1);
  const r = await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: t.hk.fetchImpl, clock: () => T0 + 900_000, sleep: async () => {} });
  assert.equal(r.status, "read");
  assert.equal(t.fb.reads().length, 2);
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
  assert.equal((await t.run()).status, "paused");
  assert.equal(t.fb.tasks.length, 2, "暂停期间不调 bridge（只有第一轮的 doctor+read）");
  assert.equal(readLaHealth(t.hk.db, "la-1", t.now()).status.pause.reason, "bridge_timeout");
});

test("采集·bridge 未知异常序列：先完成一位作者，再 paused(network_error_paused,+5m)+error → 整轮作废、停 1 小时、不推送", async () => {
  const t = harness({ read: task => {
    const [a] = task.accounts;
    return [tweet(a.username, a.userId, T0 - MIN), complete(a, 1),
      { type: "paused", reason: "network_error_paused", nextRetryAt: iso(T0 + 5 * MIN) },
      { type: "error", reason: "library_or_network_error" }, { type: "cycle_complete", requests: 2 }];
  } });
  const r = await t.run();
  assert.equal(r.status, "read_failed");
  assert.equal(r.reason, "network_error_paused");
  assert.equal(r.queued, 0);
  assert.deepEqual(t.store.state.checkpoints, {});
  assert.equal(t.store.state.pause.nextRetryAt, iso(T0 + 60 * MIN), "至少 1 小时，不按 5 分钟提前恢复");
  assert.equal(feedRows(t.hk.db).length, 0);
  // 已有更长的冷却（bridge 报 3 小时）时保留更长者
  const longer = harness({ read: () => [{ type: "paused", reason: "network_error_paused", nextRetryAt: iso(T0 + 180 * MIN) },
    { type: "error", reason: "library_or_network_error" }, { type: "cycle_complete", requests: 1 }] });
  await longer.run();
  assert.equal(longer.store.state.pause.nextRetryAt, iso(T0 + 180 * MIN));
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
  assert.deepEqual([t.store.state.pause.reason, t.store.state.pause.nextRetryAt], ["rate_limited", retryAt]);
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

test("采集·认证失败：整轮作废、无限期停住，等运维清除；几天后仍不读", async () => {
  const t = harness({ read: task => [tweet(task.accounts[0].username, task.accounts[0].userId, T0 - MIN),
    { type: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, { type: "cycle_complete", requests: 1 }] });
  const r = await t.run();
  assert.equal(r.reason, "login_or_access_challenge");
  assert.equal(r.status, "read_failed");
  assert.equal(feedRows(t.hk.db).length, 0);
  assert.equal(t.store.state.pause.nextRetryAt, null);
  for (let i = 0; i < 3; i++) { t.advance(24 * 3600_000); assert.equal((await t.run()).reason, "login_or_access_challenge"); }
  assert.equal(t.fb.reads().length, 1);
  const item = summarizeLaReader(readLaHealth(t.hk.db, "la-1", t.now()), new Date(t.now()));
  assert.equal(item.status, "error");
  assert.match(item.detail, /已停：login_or_access_challenge/);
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
});

test("采集·协议错误或缺终止事件：整轮作废", async () => {
  for (const events of [
    () => [tweet("zeta", "99", T0 - MIN), { type: "cycle_complete", requests: 1 }],
    task => [tweet(task.accounts[0].username, task.accounts[0].userId, T0 - MIN)],
  ]) {
    const t = harness({ read: events });
    const r = await t.run();
    assert.equal(r.status, "read_failed");
    assert.equal(r.queued, 0);
    assert.deepEqual(t.store.state.checkpoints, {});
    assert.equal(feedRows(t.hk.db).length, 0);
  }
});

test("采集·上一轮读取中被杀：起点已落盘，下一轮按未知异常停到起点 +1 小时，不读但推送", async () => {
  const t = harness({ read: task => {
    assert.ok(t.store.state.inFlight, "读 X 之前已把 inFlight 落盘");
    return allComplete()(task);
  } });
  await t.run();
  t.store.save({ ...t.store.state, inFlight: { startedAt: new Date(T0).toISOString() } }); // 模拟上一轮死在读取中
  t.advance(20 * MIN);
  const r = await t.run();
  assert.deepEqual([r.status, r.reason], ["paused", "round_interrupted"]);
  assert.equal(t.store.state.pause.nextRetryAt, iso(T0 + 60 * MIN));
  assert.equal(t.store.state.inFlight, null);
  assert.equal(t.fb.reads().length, 1);
  assert.equal(r.push.heartbeat, "sent");
});

test("采集·长期缺口：回看不超过 24 小时并标 gap", () => {
  const state = emptyLaState();
  state.checkpoints.alpha = { throughAt: iso(T0 - 3 * 24 * 3600_000) };
  const [alpha] = planLaRound(config({ authors: [AUTHORS[0]] }), state, T0);
  assert.equal(alpha.fromAt, iso(T0 - 24 * 3600_000));
  assert.equal(alpha.gap, true);
});

// ───────────── 落盘 ─────────────

function faultyFs(plan) {
  const calls = { write: 0 };
  return { calls, fs: { ...realFs,
    writeSync(fd, buf, off = 0, len = buf.length - off) {
      calls.write++;
      if (plan.write) return plan.write(fd, buf, off, len, calls.write);
      return realFs.writeSync(fd, buf, off, len);
    },
    fsyncSync(fd) { if (plan.fsync?.()) throw Object.assign(new Error("EIO"), { code: "EIO" }); return realFs.fsyncSync(fd); },
  } };
}
async function fileHarness(plan, read = allComplete(1)) {
  const dir = mkdtempSync(join(tmpdir(), "la-cycle-"));
  const { fs, calls } = faultyFs(plan);
  const store = createLaFileStore(dir, () => T0, fs);
  const t = harness({ store, read, hk: { failures: [503] } });
  return { t, dir, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("落盘·短写：每次只写 10 字节也会写满；写满前检查点不动", async () => {
  const h = await fileHarness({ write: (fd, buf, off, len) => realFs.writeSync(fd, buf, off, Math.min(10, len)) });
  try {
    const r = await h.t.run();
    assert.equal(r.status, "read");
    const [item] = h.t.store.list();
    assert.equal(JSON.parse(item.body).tweets.length, 3, "队列文件完整");
    assert.equal(Object.keys(h.t.store.load().checkpoints).length, 3);
  } finally { h.cleanup(); }
});

test("落盘·写 0 字节、磁盘满、fsync 失败：本轮作废、检查点不动、停 1 小时、不留临时文件", async () => {
  for (const plan of [
    { write: () => 0 },
    { write: (fd, buf, off, len, n) => { if (n >= 1) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return len; } },
    { fsync: (() => { let n = 0; return () => ++n === 2; })() }, // 第 1 次是 inFlight 状态，第 2 次是批次文件
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "la-cycle-"));
    try {
      const ok = createLaFileStore(dir, () => T0);
      const { fs } = faultyFs(plan);
      const store = createLaFileStore(dir, () => T0, fs);
      // inFlight 落盘必须成功，才能测到批次写入；写 0/ENOSPC 计划让状态也写不进时改用正常 store 保存状态。
      const mixed = { ...store, save: s => ok.save(s), load: () => ok.load(), usage: () => ok.usage(), list: () => ok.list() };
      const t = harness({ store: mixed });
      const r = await t.run();
      assert.deepEqual([r.status, r.reason], ["read_failed", "outbox_write_failed"], JSON.stringify(Object.keys(plan)));
      const state = ok.load();
      assert.deepEqual(state.checkpoints, {});
      assert.equal(state.pause.reason, "outbox_write_failed");
      assert.equal(state.pause.nextRetryAt, iso(T0 + 60 * MIN));
      assert.equal(ok.usage().tmpBytes, 0);
      assert.equal(readdirSync(join(dir, "outbox")).filter(n => n.endsWith(".tmp")).length, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("落盘·入队后、保存检查点前中断：重启后批次还在且照常推送，检查点未提前、下一轮按中断处理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "la-cycle-"));
  try {
    const real = createLaFileStore(dir, () => T0);
    let saves = 0;
    const crashing = { ...real, save: s => { if (++saves === 2) throw new Error("killed"); real.save(s); } };
    const t = harness({ store: crashing });
    await assert.rejects(t.run(), /killed/);
    const restarted = createLaFileStore(dir, () => T0 + 20 * MIN);
    assert.equal(restarted.list().length, 1, "批次已持久化");
    assert.deepEqual(restarted.load().checkpoints, {}, "检查点没有越过未保存的状态");
    assert.ok(restarted.load().inFlight);
    const h2 = hongKong({ clock: () => T0 + 20 * MIN });
    const r = await runLaCycle({ config: config(), store: restarted, secret: SECRET, bridge: t.fb.bridge, fetchImpl: h2.fetchImpl, clock: () => T0 + 20 * MIN, sleep: async () => {} });
    assert.deepEqual([r.status, r.reason, r.push.delivered], ["paused", "round_interrupted", 1]);
    assert.equal(feedRows(h2.db).length, 3);
    assert.equal(restarted.list().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("落盘·推送前已保存：第一次发请求时检查点已持久化且 inFlight 已清", async () => {
  const t = harness();
  let seen = null;
  const fetchImpl = async (url, init) => { seen ??= structuredClone(t.store.state); return t.hk.fetchImpl(url, init); };
  await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl, clock: () => T0, sleep: async () => {} });
  assert.equal(Object.keys(seen.checkpoints).length, 3);
  assert.equal(seen.inFlight, null);
});

test("落盘·容量：47 批积压时本轮要 2 批 → 整轮放不下，不入队、不推进；隔离区到水位停读并告警", async () => {
  const t = harness({ read: allComplete(140), hk: { failures: Array(60).fill(503) } }); // 420 条 → 2 批
  for (let i = 0; i < 47; i++) t.store.enqueue(`00000000-0000-4000-8000-${String(500 + i).padStart(12, "0")}`, "{}");
  const r = await t.run();
  assert.deepEqual([r.status, r.reason, r.queued], ["read_failed", "outbox_full", 0]);
  assert.equal(t.store.queue.length, 47);
  assert.deepEqual(t.store.state.checkpoints, {});

  const q = harness();
  for (let i = 0; i < LA_CYCLE_DEFAULTS.quarantineMaxBatches; i++) q.store.quarantined.push({ id: String(i), body: "{}", reason: "batch_expired" });
  const w = await q.run();
  assert.deepEqual([w.status, w.reason], ["paused", "disk_watermark"]);
  assert.equal(q.fb.tasks.length, 0, "到水位不读 X");
  const card = summarizeLaReader(readLaHealth(q.hk.db, "la-1", q.now()), new Date(q.now()));
  assert.equal(card.status, "warning");
  assert.match(card.detail, /本地存储告警：disk_watermark/);
});

test("落盘·文件存储：按入队顺序、隔离区带原因计入用量、临时文件计入水位、坏 id 拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "la-store-"));
  try {
    let t = T0;
    const store = createLaFileStore(dir, () => t++);
    assert.deepEqual(store.load(), emptyLaState());
    store.enqueue("00000000-0000-4000-8000-000000000002", "bb");
    store.enqueue("00000000-0000-4000-8000-000000000001", "a");
    assert.deepEqual(store.list().map(x => x.body), ["bb", "a"]);
    store.quarantine("00000000-0000-4000-8000-000000000002", "batch_expired");
    assert.equal(store.usage().quarantineBatches, 1);
    assert.ok(store.usage().quarantineBytes >= 2 + "batch_expired\n".length);
    realFs.writeFileSync(join(dir, "outbox", "stale.json.tmp"), "xxxx");
    assert.equal(store.usage().tmpBytes, 4);
    store.remove("00000000-0000-4000-8000-000000000001");
    assert.deepEqual(store.list(), []);
    store.save({ ...emptyLaState(), lastRunAt: iso(T0) });
    assert.equal(store.load().lastRunAt, iso(T0));
    assert.throws(() => store.enqueue("../../etc/passwd", "x"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────────── 推送侧 ─────────────

test("推送·失败重试：5xx/网络错误后成功；三次都失败则留在队列，下一轮先送旧批次；送完后待推数刷新为 0", async () => {
  const t = harness({ hk: { failures: [502, "network"] } });
  const r = await t.run();
  assert.equal(r.push.delivered, 1);
  assert.deepEqual(t.sleeps, LA_LIMITS.pushBackoffMs);
  const batchCalls = t.hk.log.slice(0, 3);
  assert.equal(new Set(batchCalls.map(x => x.init.headers[LA_HEADERS.nonce])).size, 3, "每次重试换 nonce");
  assert.equal(new Set(batchCalls.map(x => x.init.body)).size, 1, "正文不变");

  const u = harness({ hk: { failures: [500, 500, 500] } });
  const first = await u.run();
  assert.equal(first.push.stoppedBy, "http_500");
  assert.equal(u.store.queue.length, 1);
  assert.equal(u.hk.log.length, 3, "同一批至多 3 次；停止后不发心跳");
  u.advance(30 * MIN);
  const second = await u.run();
  assert.equal(second.push.delivered, 2, "旧批次 + 本轮新批次");
  assert.equal(u.store.queue.length, 0);
  const batches = u.hk.db.prepare("select generated_at from x_reader_la_inbox where tweets > 0 order by received_at, rowid").all();
  assert.deepEqual(batches.map(b => b.generated_at), [iso(T0), iso(T0 + 30 * MIN)], "按入队先后送达");
  const view = readLaHealth(u.hk.db, "la-1", u.now());
  assert.equal(view.status.outboxDepth, 0, "心跳刷新了待推数");
  assert.doesNotMatch(summarizeLaReader(view, new Date(u.now())).detail, /待推/);

  const v = harness({ hk: { failures: [503] } });
  const disabled = await v.run();
  assert.deepEqual([disabled.push.stoppedBy, v.hk.log.length, v.store.queue.length], ["upstream", 1, 1], "香港关闭（503）不重试，留队");
});

test("推送·重复推送：同 batchId 同正文回 duplicate，不重复入库；同号异文 409", async () => {
  const h = hongKong({ clock: () => T0 });
  const [batch] = oneBatch([tweet("alpha", "7", T0 - MIN)]).batches;
  const body = JSON.stringify(batch);
  const first = await post(h, body, T0);
  assert.deepEqual([first.status, first.body.applied], [200, 1]);
  const again = await post(h, body, T0);
  assert.deepEqual([again.status, again.body.duplicate, again.body.applied], [200, true, 1]);
  assert.equal(feedRows(h.db).length, 1);
  assert.equal(h.db.prepare("select count(*) n from x_reader_la_inbox").get().n, 1);
  const changed = JSON.stringify({ ...batch, status: { ...batch.status, outboxDepth: 9 } });
  assert.equal((await post(h, changed, T0)).status, 409);
});

test("推送·签名错误：香港 401 拒收且不开库，洛杉矶保留批次并停止本轮推送；篡改正文同样 401", async () => {
  const t = harness({ hk: { readSecret: () => "x".repeat(40) } });
  const r = await t.run();
  assert.equal(r.push.stoppedBy, "bad signature");
  assert.equal(t.store.queue.length, 1);
  assert.equal(t.hk.log.length, 1, "401 不重试");
  assert.equal(t.hk.opened.n, 0);
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(heartbeat());
  const out = await handleLaIngest(new Request(URL_, { method: "POST", body: body.replace("la-1", "la-2"), headers: signed(body, T0) }), { env: HK_ENV, readSecret: KEY, nowMs: () => T0, openDb: () => { throw new Error("opened"); } });
  assert.deepEqual([out.status, out.body.error], [401, "bad signature"]);
  assert.equal(h.opened.n, 0);
});

test("推送·过期、重放、读体过慢：都 401；批次超 48 小时 400 并被洛杉矶隔离", async () => {
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(heartbeat());
  const stale = await post(h, body, T0, { ts: T0 - 6 * MIN });
  assert.deepEqual([stale.status, stale.body.error], [401, "stale timestamp"]);
  const headers = signed(body, T0);
  const once = await handleLaIngest(new Request(URL_, { method: "POST", body, headers }), { env: HK_ENV, readSecret: KEY, nowMs: () => T0, openDb: () => h.db });
  assert.equal(once.status, 200);
  const replay = await handleLaIngest(new Request(URL_, { method: "POST", body, headers }), { env: HK_ENV, readSecret: KEY, nowMs: () => T0 + MIN, openDb: () => h.db });
  assert.deepEqual([replay.status, replay.body.error], [401, "replayed nonce"]);
  // 读头时 T，读完正文时 T+6 分钟
  let clockCalls = 0;
  let opened = 0;
  const slow = await handleLaIngest(new Request(URL_, { method: "POST", body, headers: signed(body, T0) }),
    { env: HK_ENV, readSecret: KEY, nowMs: () => (clockCalls++ === 0 ? T0 : T0 + 6 * MIN), openDb: () => { opened++; return h.db; } });
  assert.deepEqual([slow.status, slow.body.error, opened], [401, "stale timestamp", 0]);

  const t = harness();
  t.store.enqueue("00000000-0000-4000-8000-0000000000aa", JSON.stringify(heartbeat({ generatedAt: iso(T0 - 49 * 3600_000), batchId: "00000000-0000-4000-8000-0000000000aa" })));
  const r = await t.run();
  assert.equal(r.push.quarantined, 1);
  assert.deepEqual(t.store.quarantined.map(q => q.reason), ["batch_expired"]);
  assert.equal(r.push.delivered, 1, "隔离后继续送本轮批次");
});

test("推送·原始字节验签：签名覆盖的无效 UTF-8 正文 400，不开库", async () => {
  const bytes = Buffer.concat([Buffer.from('{"kind":"x-reader-la","x":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]);
  const nonce = "c".repeat(32);
  const headers = { "content-type": "application/json", [LA_HEADERS.timestamp]: String(T0), [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: signLaPush(SECRET, T0, nonce, bytes) };
  let opened = 0;
  const out = await handleLaIngest(new Request(URL_, { method: "POST", body: bytes, headers }), { env: HK_ENV, readSecret: KEY, nowMs: () => T0, openDb: () => { opened++; } });
  assert.deepEqual([out.status, out.body.error, opened], [400, "invalid utf-8", 0]);
});

test("推送·超大包：声明超限或流式超限都 413 且不读库；构包按上限拆分，单条超限丢弃计数", async () => {
  let opened = 0;
  const big = "x".repeat(LA_LIMITS.maxBytes + 1);
  const headers = signed(big, T0);
  const declared = await handleLaIngest(new Request(URL_, { method: "POST", body: big, headers: { ...headers, "content-length": String(big.length) } }),
    { env: HK_ENV, readSecret: KEY, nowMs: () => T0, openDb: () => { opened++; } });
  assert.equal(declared.status, 413);
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(300_000)); c.close(); } });
  const streamed = await handleLaIngest(new Request(URL_, { method: "POST", body: stream, headers, duplex: "half" }), { env: HK_ENV, readSecret: KEY, nowMs: () => T0, openDb: () => { opened++; } });
  assert.equal(streamed.status, 413);
  assert.equal(opened, 0);

  const accounts = AUTHORS.map(a => ({ ...a, fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }));
  const tweets = AUTHORS.flatMap(a => Array.from({ length: 4 }, () => strip(tweet(a.username, a.userId, T0 - MIN, { text: "y".repeat(100_000) }))));
  tweets.push(strip(tweet("beta", "8", T0 - MIN, { text: "z".repeat(150_000) })));
  const built = buildLaBatches({ node: "la-1", runId: RUN, generatedAt: iso(T0), accounts, tweets, status: status(), maxBytes: 450_000 });
  assert.ok(built.batches.length >= 3);
  assert.ok(built.batches.every(b => Buffer.byteLength(JSON.stringify(b)) <= 450_000));
  assert.equal(built.batches.reduce((n, b) => n + b.tweets.length, 0), 13);
  for (const b of built.batches) {
    const covered = new Set(b.accounts.map(a => a.username));
    assert.ok(b.tweets.every(tw => covered.has(tw.account.username)), "每批都带自身推文作者的窗口");
  }
  const tiny = buildLaBatches({ node: "la-1", runId: RUN, generatedAt: iso(T0), accounts: accounts.slice(0, 1),
    tweets: [strip(tweet("alpha", "7", T0 - MIN, { text: "q".repeat(5000) })), strip(tweet("alpha", "7", T0 - MIN))], status: status(), maxBytes: 4000 });
  assert.equal(tiny.oversizeDropped, 1);
  assert.equal(tiny.batches.reduce((n, b) => n + b.tweets.length, 0), 1);
});

// ───────────── 香港侧 ─────────────

test("香港·不可用：网络错误按 3 次重试后留队；积压满后停读但继续推送最旧批次", async () => {
  const t = harness({ hk: { failures: ["network", "network", "network"] } });
  const r = await t.run();
  assert.equal(r.push.stoppedBy, "push_network_error");
  assert.equal(t.store.queue.length, 1);
  assert.equal(t.store.state.lastPush.result, "push_network_error");
  // 已有 1 批，再补 47 批，恰好 48 批
  for (let i = 0; i < LA_CYCLE_DEFAULTS.outboxMaxBatches - 1; i++) t.store.enqueue(`00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}`, JSON.stringify(heartbeat({ batchId: `00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}` })));
  assert.equal(t.store.queue.length, LA_CYCLE_DEFAULTS.outboxMaxBatches);
  const failing = hongKong({ clock: () => t.now(), failures: Array(10).fill("network") });
  t.advance(30 * MIN);
  const full = await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: failing.fetchImpl, clock: t.now, sleep: async () => {} });
  assert.deepEqual([full.status, full.reason], ["paused", "outbox_full"]);
  assert.equal(t.fb.reads().length, 1, "积压满时不读 X");
  assert.equal(failing.log.length, 3, "仍尝试推送最旧批次");
});

const fill = (store, n) => { for (let i = 0; i < n; i++) store.enqueue(`00000000-0000-4000-8000-${String(700 + i).padStart(12, "0")}`, JSON.stringify(heartbeat({ batchId: `00000000-0000-4000-8000-${String(700 + i).padStart(12, "0")}` }))); };

test("满队列·47+1：本轮 1 批恰好填满到 48 批，照常读取、入队、推进检查点", async () => {
  const t = harness({ hk: { failures: Array(10).fill(503) } });
  fill(t.store, LA_CYCLE_DEFAULTS.outboxMaxBatches - 1);
  const r = await t.run();
  assert.deepEqual([r.status, r.queued], ["read", 1]);
  assert.equal(t.store.queue.length, LA_CYCLE_DEFAULTS.outboxMaxBatches);
  assert.equal(Object.keys(t.store.state.checkpoints).length, 3);
});

test("满队列·48+0 与满载连续两轮：不启动 doctor/bridge，每轮仍投递最旧批次", async () => {
  const t = harness({ hk: { failures: Array(10).fill(503) } });
  fill(t.store, LA_CYCLE_DEFAULTS.outboxMaxBatches);
  for (let round = 1; round <= 2; round++) {
    const before = t.hk.log.length;
    const r = await t.run();
    assert.deepEqual([r.status, r.reason], ["paused", "outbox_full"], `第 ${round} 轮`);
    assert.equal(t.fb.tasks.length, 0, "doctor 与 read 都没启动");
    assert.equal(t.hk.log.length, before + 1, "尝试投递最旧批次");
    assert.equal(JSON.parse(t.hk.log.at(-1).init.body).batchId, "00000000-0000-4000-8000-000000000700");
    assert.equal(t.store.queue.length, LA_CYCLE_DEFAULTS.outboxMaxBatches);
    t.advance(30 * MIN);
  }
  // 香港恢复后送完积压，下一轮恢复读取
  const ok = hongKong({ clock: t.now });
  const drained = await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: ok.fetchImpl, clock: t.now, sleep: async () => {} });
  assert.equal(drained.push.delivered, LA_CYCLE_DEFAULTS.outboxMaxBatches);
  assert.equal(t.fb.tasks.length, 0, "这一轮读前仍是满的，不读");
  t.advance(30 * MIN);
  await runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: t.fb.bridge, fetchImpl: ok.fetchImpl, clock: t.now, sleep: async () => {} });
  assert.equal(t.fb.reads().length, 1);
});

test("满队列·字节边界：待推恰好 16 MiB 或总计恰好 32 MiB 都停读并投递；差 1 字节才读", async () => {
  const MiB = 1024 * 1024;
  const cases = [
    [{ outboxBatches: 1, outboxBytes: 16 * MiB, quarantineBatches: 0, quarantineBytes: 0, tmpBytes: 0 }, "outbox_full"],
    [{ outboxBatches: 1, outboxBytes: 1 * MiB, quarantineBatches: 3, quarantineBytes: 31 * MiB - 10, tmpBytes: 10 }, "disk_watermark"],
    [{ outboxBatches: 1, outboxBytes: 16 * MiB - 1, quarantineBatches: 0, quarantineBytes: 0, tmpBytes: 0 }, null],
    [{ outboxBatches: 1, outboxBytes: 1 * MiB, quarantineBatches: 3, quarantineBytes: 31 * MiB - 11, tmpBytes: 10 }, null],
  ];
  for (const [usage, reason] of cases) {
    const t = harness({ hk: { failures: Array(10).fill(503) } });
    fill(t.store, 1);
    t.store.usage = () => ({ ...usage });
    const r = await t.run();
    if (reason) {
      assert.deepEqual([r.status, r.reason, t.fb.tasks.length], ["paused", reason, 0], JSON.stringify(usage));
      assert.equal(t.hk.log.length, 1, "仍投递旧批次");
    } else {
      assert.equal(t.fb.reads().length, 1, `差 1 字节应读取 ${JSON.stringify(usage)}`);
    }
  }
});

test("香港·去重两种顺序：985 先到 / 洛杉矶先到，都只留一行，首采来源与首次入库时间不变，观测齐全", async () => {
  // 顺序一：985 和香港自有读者先入库，洛杉矶后到
  const h = hongKong({ clock: () => T0 });
  const a = tweet("alpha", "7", T0 - 10 * MIN);
  const b = tweet("beta", "8", T0 - 9 * MIN);
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "alpha", displayName: "ALPHA", createdAt: a.feedItem.createdAt, profileUrl: a.feedItem.profileUrl, remark: "",
    feedItem: { ...a.feedItem, queryLabel: "985monitor / watch", contentSource: undefined, contentComplete: undefined } }, h.db);
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "beta", displayName: "BETA", createdAt: b.feedItem.createdAt, profileUrl: b.feedItem.profileUrl, remark: "owned-reader", feedItem: b.feedItem }, h.db);
  const before = Object.fromEntries(feedRows(h.db).map(r => [r.id, r]));
  const out = await post(h, JSON.stringify(oneBatch([a, b], { at: T0 + MIN }).batches[0]), T0 + MIN);
  assert.deepEqual([out.status, out.body.applied], [200, 2]);
  for (const row of feedRows(h.db)) assert.deepEqual([row.first_source, row.inserted_at], [before[row.id].first_source, before[row.id].inserted_at]);
  assert.equal(before[a.feedItem.id].first_source, "monitor985");
  assert.deepEqual(observations(h.db, a.feedItem.id), ["monitor985", "owned-reader-la"]);
  assert.deepEqual(observations(h.db, b.feedItem.id), ["owned-reader", "owned-reader-la"]);

  // 顺序二：洛杉矶先到，985 和自有读者后到
  const g = hongKong({ clock: () => T0 });
  const c = tweet("alpha", "7", T0 - 8 * MIN);
  await post(g, JSON.stringify(oneBatch([c]).batches[0]), T0);
  const [first] = feedRows(g.db);
  assert.equal(first.first_source, "owned-reader");
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "alpha", displayName: "ALPHA", createdAt: c.feedItem.createdAt, profileUrl: c.feedItem.profileUrl, remark: "",
    feedItem: { ...c.feedItem, queryLabel: "985monitor / watch", contentSource: undefined, contentComplete: undefined } }, g.db);
  upsertXPipelineRealtimeUpdate({ eventType: "NEW_TWEET", account: "alpha", displayName: "ALPHA", createdAt: c.feedItem.createdAt, profileUrl: c.feedItem.profileUrl, remark: "owned-reader", feedItem: c.feedItem }, g.db);
  const [after] = feedRows(g.db);
  assert.equal(feedRows(g.db).length, 1);
  assert.deepEqual([after.first_source, after.inserted_at], [first.first_source, first.inserted_at]);
  assert.deepEqual(observations(g.db, c.feedItem.id), ["monitor985", "owned-reader", "owned-reader-la"]);
});

test("香港·归属：已有推文属于别的作者时不改写，计入冲突；作者备注与标签保留；未关注/停用跳过且不被启用或新增", async () => {
  const h = hongKong({ clock: () => T0 });
  h.db.prepare("update x_accounts set note = 'curated', tags_json = '[\"important\"]' where username_key = 'alpha'").run();
  const shared = tweet("alpha", "7", T0 - 5 * MIN);
  await post(h, JSON.stringify(oneBatch([shared]).batches[0]), T0);
  const stolen = { ...shared, account: { username: "beta", userId: "8" }, feedItem: { ...shared.feedItem, username: "beta", displayName: "BETA", profileUrl: "https://x.com/beta", tweetUrl: `https://x.com/beta/status/${shared.feedItem.id}` },
    evidence: { ...shared.evidence, userId: "8" } };
  const out = await post(h, JSON.stringify(oneBatch([stolen], { at: T0 + MIN }).batches[0]), T0 + MIN);
  assert.deepEqual([out.status, out.body.applied, out.body.conflicts], [200, 0, 1]);
  assert.equal(feedRows(h.db)[0].username, "alpha", "原帖归属不变");
  assert.equal(readLaHealth(h.db, "la-1", T0 + MIN).conflicts24h, 1);
  const alpha = h.db.prepare("select note, tags_json, enabled from x_accounts where username_key = 'alpha'").get();
  assert.deepEqual([alpha.note, alpha.tags_json, alpha.enabled], ["curated", '["important"]', 1], "不再 upsert 账号");

  h.db.prepare("update x_accounts set enabled = 0 where username_key = 'gamma'").run();
  const skip = await post(h, JSON.stringify(oneBatch([tweet("gamma", "9", T0 - MIN), tweet("delta", "10", T0 - MIN)], { at: T0 + 2 * MIN, authors: ["gamma", "delta"] }).batches[0]), T0 + 2 * MIN);
  assert.deepEqual([skip.body.applied, skip.body.skipped], [0, 2]);
  assert.equal(h.db.prepare("select enabled from x_accounts where username_key='gamma'").get().enabled, 0);
  assert.equal(h.db.prepare("select count(*) n from x_accounts where username_key='delta'").get().n, 0);
});

test("香港·格式错误只拒收且不开库：未知字段、嵌套多余字段、错节点、计划外作者、窗口外、自报名单不一致都 400", async () => {
  const h = hongKong({ clock: () => T0 });
  const base = oneBatch([tweet("alpha", "7", T0 - MIN)]).batches[0];
  const withMedia = oneBatch([tweet("alpha", "7", T0 - MIN, { media: [{ kind: "image", mimeType: "image/jpeg", label: "x", previewUrl: "https://pbs.twimg.com/a.jpg", width: 1, height: 1, privatePath: "/var/lib/xreader-la/accounts.db" }] })]).batches[0];
  const quote = { id: "1900000000000000001", text: "q", createdAt: iso(T0 - 2 * MIN), username: "beta", displayName: "B", profileUrl: "https://x.com/beta", userAvatar: "",
    tweetUrl: "https://x.com/beta/status/1900000000000000001", media: [], translation: null, relation: "quote", secret: "x" };
  const withQuote = oneBatch([tweet("alpha", "7", T0 - MIN, { quotedTweet: quote })]).batches[0];
  const withEvidence = structuredClone(base); withEvidence.tweets[0].evidence.cookie = "x";
  const cases = {
    unknownField: { ...base, extra: 1 },
    nestedMedia: withMedia,
    nestedQuote: withQuote,
    nestedEvidence: withEvidence,
    wrongNode: { ...base, node: "la-2" },
    unplannedAuthor: { ...base, tweets: [strip(tweet("beta", "8", T0 - MIN))] },
    outsideWindow: { ...base, tweets: [strip(tweet("alpha", "7", T0 - 2 * 3600_000))] },
    authorsMismatch: { ...base, status: { ...base.status, authors: [] } },
    privateStatus: { ...base, status: { ...base.status, sessionDbPath: "/var/lib/xreader-la/accounts.db" } },
  };
  for (const [name, payload] of Object.entries(cases)) {
    const out = await post(h, JSON.stringify(payload), T0);
    assert.equal(out.status, 400, name);
  }
  assert.equal((await post(h, "{", T0)).body.error, "invalid json");
  assert.equal(h.opened.n, 0, "坏包一律不开库");
  assert.deepEqual(h.db.prepare("select name from sqlite_master where name like 'x_reader_la%'").all(), []);
  assert.equal(feedRows(h.db).length, 0);
  // 合法的 playbackUrl 与引用被重建后写入，只含已验证字段
  const okQuote = { ...quote }; delete okQuote.secret;
  const good = oneBatch([tweet("alpha", "7", T0 - MIN, { quotedTweet: okQuote,
    media: [{ kind: "video", mimeType: "video/mp4", label: "v", previewUrl: "https://pbs.twimg.com/v.jpg", width: null, height: null, playbackUrl: "https://video.twimg.com/v.mp4" }] })]).batches[0];
  assert.equal((await post(h, JSON.stringify(good), T0)).status, 200);
  const row = h.db.prepare("select media_json, quoted_tweet_json from x_feed").get();
  assert.deepEqual(Object.keys(JSON.parse(row.media_json)[0]).sort(), ["height", "kind", "label", "mimeType", "playbackUrl", "previewUrl", "width"]);
});

test("香港·嵌套字段值：媒体 kind 为数组、证据 sourceEntryId 为对象等签名正确的坏值都 400，开库 0 次", async () => {
  const h = hongKong({ clock: () => T0 });
  const image = { kind: "image", mimeType: "image/jpeg", label: "x", previewUrl: "https://pbs.twimg.com/a.jpg", width: 1, height: 1 };
  const withMedia = media => oneBatch([tweet("alpha", "7", T0 - MIN, { media })]).batches[0];
  const quoteBase = { id: "1900000000000000001", text: "q", createdAt: iso(T0 - 2 * MIN), username: "beta", displayName: "B", profileUrl: "https://x.com/beta", userAvatar: "",
    tweetUrl: "https://x.com/beta/status/1900000000000000001", media: [], translation: null, relation: "quote" };
  const withEvidence = patch => { const b = structuredClone(oneBatch([tweet("alpha", "7", T0 - MIN)]).batches[0]); Object.assign(b.tweets[0].evidence, patch); return b; };
  const withFeed = patch => { const b = structuredClone(oneBatch([tweet("alpha", "7", T0 - MIN)]).batches[0]); Object.assign(b.tweets[0].feedItem, patch); return b; };
  const cases = {
    kindArray: withMedia([{ ...image, kind: ["image"] }]),
    kindUnknown: withMedia([{ ...image, kind: "audio" }]),
    widthString: withMedia([{ ...image, width: "1" }]),
    playbackHttp: withMedia([{ ...image, playbackUrl: "http://video.twimg.com/v.mp4" }]),
    quoteMediaKindArray: oneBatch([tweet("alpha", "7", T0 - MIN, { quotedTweet: { ...quoteBase, media: [{ ...image, kind: ["image"] }] } })]).batches[0],
    quoteRelation: oneBatch([tweet("alpha", "7", T0 - MIN, { quotedTweet: { ...quoteBase, relation: ["quote"] } })]).batches[0],
    sourceEntryIdObject: withEvidence({ requestKind: "TweetDetail", requestedTweetId: undefined, sourceEntryId: { a: 1 } }),
    sourceEntryIdWithoutDetail: withEvidence({ sourceEntryId: "tweet-1" }),
    requestKindOther: withEvidence({ requestKind: "UserTweets" }),
    requestedOtherTweet: withEvidence({ requestKind: "TweetDetail", requestedTweetId: "1900000000000000002" }),
    entryTypeNumber: withEvidence({ entryType: 1 }),
    pinnedString: withEvidence({ pinned: "false" }),
    entryIdLong: withEvidence({ entryId: "e".repeat(257) }),
    eventTypeArray: withFeed({ eventType: ["NEW_TWEET"] }),
    hashtagNumber: withFeed({ hashtags: [1] }),
  };
  for (const [name, payload] of Object.entries(cases)) {
    const body = JSON.stringify(payload);
    const out = await post(h, body, T0);
    assert.deepEqual([out.status, out.body.error], [400, "bad tweet"], name);
  }
  assert.equal(h.opened.n, 0, "坏值一律不开库");
  assert.equal(feedRows(h.db).length, 0);
  // 合法的 TweetDetail 证据（带 sourceEntryId）照常接收
  const detail = withEvidence({ selection: "focal", requestKind: "TweetDetail", sourceEntryId: "conversationthread-1" });
  detail.tweets[0].evidence.requestedTweetId = detail.tweets[0].feedItem.id;
  assert.equal((await post(h, JSON.stringify(detail), T0)).status, 200);
});

test("香港·写入失败整体回滚，回 500，之后可重送", async () => {
  const h = hongKong({ clock: () => T0 });
  const body = JSON.stringify(oneBatch([tweet("alpha", "7", T0 - MIN)]).batches[0]);
  ensureLaTables(h.db);
  h.db.exec("create trigger boom before insert on x_reader_la_inbox begin select raise(abort, 'disk'); end;");
  assert.equal((await post(h, body, T0)).status, 500);
  assert.equal(feedRows(h.db).length, 0, "推文写入随事务回滚");
  h.db.exec("drop trigger boom");
  assert.equal((await post(h, body, T0)).body.applied, 1);
});

// ───────────── 开关关闭 = 与现在一致 ─────────────

test("关闭·洛杉矶：enabled=false（缺省）时不读状态、不跑 bridge、不联网；缺密钥与缺配置可区分", async () => {
  assert.equal(parseLaCycleConfig({}).enabled, false);
  const store = memoryStore();
  let calls = 0;
  const r = await runLaCycle({ config: parseLaCycleConfig({ authors: AUTHORS, pushUrl: URL_ }), store, secret: SECRET,
    bridge: async () => { calls++; }, fetchImpl: async () => { calls++; }, clock: () => T0 });
  assert.equal(r.status, "disabled");
  assert.equal(calls, 0);
  assert.deepEqual(store.calls, { load: 0, save: 0, list: 0, usage: 0 });
  const s = harness();
  const missing = await runLaCycle({ config: config(), store: s.store, secret: "short", bridge: s.fb.bridge, fetchImpl: s.hk.fetchImpl, clock: () => T0 });
  assert.deepEqual([missing.reason, missing.missing], ["configuration_missing", ["push_key"]]);
  assert.equal(s.fb.tasks.length, 0);
  assert.equal(s.store.state.pause, null, "补齐密钥后下一轮自动恢复");
  const u = harness();
  const noUrl = await runLaCycle({ config: config({ pushUrl: "" }), store: u.store, secret: SECRET, bridge: u.fb.bridge, fetchImpl: u.hk.fetchImpl, clock: () => T0 });
  assert.deepEqual(noUrl.missing, ["push_url"]);
});

test("关闭·样例配置可直接解析且为关闭", () => {
  const sample = parseLaCycleConfig(JSON.parse(readFileSync(new URL("../../deploy/x-reader-la/cycle.example.json", import.meta.url), "utf8")));
  assert.equal(sample.enabled, false);
  assert.equal(sample.pushUrl, "");
  assert.equal(sample.sessionDbPath, "/var/lib/xreader-la/accounts.db");
});

test("关闭·香港：开关、凭据目录、密钥文件任一缺失或密钥过短都 503 且不开库；环境变量里的密钥不被使用", async () => {
  const body = JSON.stringify(heartbeat());
  const cases = [
    [{}, KEY],
    [{ X_READER_LA_PUSH_SECRET: SECRET }, KEY],
    [{ X_READER_LA_INGEST_ENABLED: "true", X_READER_LA_PUSH_SECRET: SECRET }, KEY],
    [{ X_READER_LA_INGEST_ENABLED: "true", CREDENTIALS_DIRECTORY: "/run/c" }, () => { throw new Error("ENOENT"); }],
    [{ X_READER_LA_INGEST_ENABLED: "true", CREDENTIALS_DIRECTORY: "/run/c" }, () => "short"],
    [{ CREDENTIALS_DIRECTORY: "/run/c" }, KEY],
  ];
  for (const [env, readSecret] of cases) {
    let opened = 0;
    const out = await handleLaIngest(new Request(URL_, { method: "POST", body, headers: signed(body, T0) }), { env, readSecret, nowMs: () => T0, openDb: () => { opened++; } });
    assert.deepEqual([out.status, out.body.error, opened], [503, "ingest disabled", 0], JSON.stringify(env));
    assert.equal(laIngestConfig(env, readSecret).enabled, false);
  }
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  assert.deepEqual(db.prepare("select name from sqlite_master where name like 'x_reader_la%'").all(), []);
  assert.equal(readLaHealth(db, "la-1", T0).receivedAt, null);
  assert.equal(laIngestConfig({ ...HK_ENV, X_READER_LA_PUSH_SECRET: "z".repeat(40) }, KEY).envSecretPresent, true);
});

test("健康页：冷却中黄、积压黄、重叠提示、无作者心跳不绿、共享环境密钥告警、超时 stale", () => {
  const view = { node: "la-1", receivedAt: iso(T0), batches24h: 4, tweets24h: 12, skipped24h: 1, conflicts24h: 0,
    status: { ...status(), pause: { reason: "rate_limited", nextRetryAt: iso(T0 + 20 * MIN), since: iso(T0) }, outboxDepth: 2, authors: ["alpha", "hzzzz666"] } };
  const item = summarizeLaReader(view, new Date(T0 + 5 * MIN), ["hzzzz666"]);
  assert.equal(item.status, "warning");
  assert.match(item.detail, /冷却中（rate_limited）/);
  assert.match(item.detail, /待推 2/);
  assert.match(item.detail, /重叠 1 位/);
  assert.match(item.detail, /未关注跳过 1/);
  const fresh = { ...view, status: { ...status(), authors: ["alpha"] } };
  assert.equal(summarizeLaReader(fresh, new Date(T0 + 5 * MIN), ["hzzzz666"]).status, "ok");
  const noAuthors = summarizeLaReader({ ...view, status: { ...status(), authors: [] } }, new Date(T0 + 5 * MIN));
  assert.equal(noAuthors.status, "warning");
  assert.match(noAuthors.detail, /未配置作者/);
  assert.equal(summarizeLaReader(fresh, new Date(T0 + 5 * MIN), [], true).status, "warning");
  assert.equal(summarizeLaReader(fresh, new Date(T0 + 2 * 3600_000)).stale, true);
});

test("配置：未知字段、越界预算、非 https 或别的路径、私有目录外的会话路径都拒绝", () => {
  for (const bad of [{ extra: 1 }, { maxRequests: 81 }, { maxPages: 6 }, { intervalMs: 60_000 }, { pushUrl: "http://hk.example/api/x-reader-la/ingest" },
    { pushUrl: "https://hk.example/api/onchain-scan/ingest" }, { pushUrl: "https://<香港站点域名>/api/x-reader-la/ingest" }, { sessionDbPath: "/home/orca/accounts.db" },
    { authors: [{ username: "a", userId: "1" }, { username: "A", userId: "2" }] }]) {
    assert.throws(() => parseLaCycleConfig(bad), /configuration_invalid/, JSON.stringify(bad));
  }
});

test("applyLaIngest 也能直接用：坏包不建表；状态行不被旧批次覆盖", () => {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  assert.equal(applyLaIngest(db, { body: "{", nonce: "d".repeat(32), node: "la-1", nowMs: T0 }).status, 400);
  assert.deepEqual(db.prepare("select name from sqlite_master where name like 'x_reader_la%'").all(), []);
  const newer = JSON.stringify(heartbeat({ generatedAt: iso(T0), batchId: "00000000-0000-4000-8000-000000000101", status: { ...status(), outboxDepth: 0 } }));
  const older = JSON.stringify(heartbeat({ generatedAt: iso(T0 - 10 * MIN), batchId: "00000000-0000-4000-8000-000000000102", status: { ...status(), outboxDepth: 7 } }));
  assert.equal(applyLaIngest(db, { body: newer, nonce: "a".repeat(32), node: "la-1", nowMs: T0 }).status, 200);
  assert.equal(applyLaIngest(db, { body: older, nonce: "b".repeat(32), node: "la-1", nowMs: T0 }).status, 200);
  assert.equal(readLaHealth(db, "la-1", T0).status.outboxDepth, 0);
});

// ───────────── helpers ─────────────
const RUN = "11111111-1111-4111-8111-111111111111";
function status() {
  return { lastReadAt: iso(T0), lastReason: null, requests: 3, pause: null, outboxDepth: 0, intervalMs: 1_800_000, authors: ["alpha", "beta", "gamma"] };
}
function heartbeat(over = {}) {
  return { kind: "x-reader-la", version: 1, node: "la-1", batchId: "00000000-0000-4000-8000-000000000099", runId: null, generatedAt: iso(T0), accounts: [], tweets: [], status: status(), ...over };
}
function strip(event) { return { account: event.account, feedItem: event.feedItem, evidence: event.evidence }; }
let batchSeq = 0;
/** 给定推文事件，按各自作者生成窗口 [T0-1h, T0] 的一批。 */
function oneBatch(events, { at = T0, authors } = {}) {
  const names = [...new Set(events.map(e => e.account.username))];
  const accounts = names.map(username => ({ username, userId: events.find(e => e.account.username === username).account.userId, fromAt: iso(T0 - 3600_000), throughAt: iso(T0), complete: true, replyCoverageComplete: false }));
  return buildLaBatches({ node: "la-1", runId: RUN, generatedAt: iso(at), accounts, tweets: events.map(strip),
    status: { ...status(), authors: authors ?? [...new Set([...status().authors, ...names])] },
    newId: () => `00000000-0000-4000-9000-${String(++batchSeq).padStart(12, "0")}` });
}
const observations = (db, id) => db.prepare("select source from x_feed_observations where tweet_id = ? order by source").all(id).map(r => r.source);
let nonceSeq = 0;
function signed(body, ts, nonce = (++nonceSeq).toString(16).padStart(32, "0")) {
  return { "content-type": "application/json", [LA_HEADERS.timestamp]: String(ts), [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: signLaPush(SECRET, ts, nonce, body) };
}
async function post(h, body, nowMs, { ts = nowMs } = {}) {
  return handleLaIngest(new Request(URL_, { method: "POST", body, headers: signed(body, ts) }),
    { env: HK_ENV, readSecret: KEY, nowMs: () => nowMs, openDb: () => { h.opened.n++; return h.db; } });
}
