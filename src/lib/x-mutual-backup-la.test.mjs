// PM #98 洛杉矶顶香港：离线模拟。不请求 X、不用会话：bridge 是按 v1 协议吐事件的假进程，香港是同进程的
// handleLaIngest + handleLaTakeover + 内存 SQLite，时钟是模拟时钟。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initXPipelineDb, upsertXPipelineAccount } from "./x-pipeline-store.ts";
import { emptyLaState, laCycleDoneFields, parseLaCycleConfig, runLaCycle } from "./x-reader-la-cycle.ts";
import { createLaFileStore } from "./x-reader-la-store.ts";
import { handleLaIngest, parseLaPayload } from "./x-reader-la-ingest.ts";
import { handleLaTakeover } from "./x-reader-la-takeover.ts";
import { LA_HEADERS, laTakeoverUrl, queryLaTakeover, signLaPush, signLaTakeoverAnswer, signLaTakeoverQuery } from "./x-reader-la-push.ts";
import { LA_BACKUP, parseLaBackupConfig } from "./x-reader-la-backup.ts";
import { mutualBackupConfig, readLaQuery, readMutualBackupView, recordHkRound } from "./x-mutual-backup.ts";
import { summarizeMutualBackup } from "./system-health.ts";

const SECRET = "s".repeat(40);
const PUSH = "https://hk.example/api/x-reader-la/ingest";
const HK_ENV = { X_READER_LA_INGEST_ENABLED: "true", CREDENTIALS_DIRECTORY: "/run/credentials/signal-hub-web.service", X_MUTUAL_BACKUP_ENABLED: "true" };
const T0 = Math.floor((Date.now() - 20 * 3600_000) / 1000) * 1000;
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const OWN = Array.from({ length: 10 }, (_, i) => ({ username: `la${i}`, userId: String(100 + i) }));
const HK_AUTHORS = Array.from({ length: 42 }, (_, i) => ({ username: `hk${i}`, userId: String(1000 + i) }));
const PRIORITY = HK_AUTHORS.slice(0, 10).map(a => a.username);
function config(over = {}) {
  return parseLaCycleConfig({ enabled: true, pushUrl: PUSH, authors: OWN, sessionDbPath: "/var/lib/xreader-la/accounts.db",
    cooldownFilePath: "/var/lib/xreader-la/cooldown.json", backup: { enabled: true, authors: HK_AUTHORS, priority: PRIORITY }, ...over });
}

function memoryStore() {
  let state = emptyLaState();
  const queue = [];
  return {
    queue, get state() { return state; }, set state(v) { state = v; },
    load() { return structuredClone(state); }, save(s) { state = structuredClone(s); },
    list() { return queue.map(x => ({ ...x })); }, enqueue(id, body) { queue.push({ id, body }); },
    remove(id) { const i = queue.findIndex(x => x.id === id); if (i >= 0) queue.splice(i, 1); },
    quarantine(id) { const i = queue.findIndex(x => x.id === id); if (i >= 0) queue.splice(i, 1); },
    usage() { return { outboxBatches: queue.length, outboxBytes: queue.reduce((n, x) => n + x.body.length, 0), quarantineBatches: 0, quarantineBytes: 0, tmpBytes: 0 }; },
  };
}

let seq = 5000;
function tweet(username, userId, createdMs) {
  const id = String(1_910_000_000_000_000_000n + BigInt(seq++));
  return { type: "tweet", account: { username, userId }, feedItem: { id, text: `fixture ${id}`, username, displayName: username, createdAt: iso(createdMs),
    profileUrl: `https://x.com/${username}`, tweetUrl: `https://x.com/${username}/status/${id}`, userAvatar: "", hashtags: [], likes: 0, retweets: 0, replies: 0,
    quotes: 0, views: 0, media: [], quotedTweet: null, origin: "watch", contentComplete: true, contentSource: "owned-reader", queryLabel: "owned-reader / full" },
    evidence: { entryId: `tweet-${id}`, entryType: "TimelineTimelineItem", selection: "standalone", tweetId: id, userId, pinned: false } };
}
const complete = (a, accepted) => ({ type: "account_complete", username: a.username, userId: a.userId, throughAt: a.throughAt, checkedAt: a.throughAt,
  complete: true, pages: 1, accepted, quarantined: 0, reason: null, coverageKind: "posts-and-quotes", replyCoverageComplete: false, replyReason: "reply_focal_unverified" });
const DOCTOR_OK = [{ type: "doctor", protocolVersion: 1, sdkVersion: "0.20.1", sessionAvailable: true, coolingDown: false, nextRetryAt: null }, { type: "cycle_complete", requests: 0 }];
const allComplete = task => [...task.accounts.flatMap(a => [tweet(a.username, a.userId, Date.parse(a.throughAt) - 30_000), complete(a, 1)]),
  { type: "cycle_complete", requests: Math.min(task.maxRequests, task.accounts.length) }];

/** 同进程的香港：收件和查询两个接口共用一个库；takeoverFailures 可注入查询故障。 */
function hongKong({ clock, env = HK_ENV, takeoverMode = [] }) {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  for (const a of [...OWN, ...HK_AUTHORS]) upsertXPipelineAccount({ username: a.username, name: a.username, note: `note-${a.username}`, tags: ["keep"] }, db);
  const opened = { ingest: 0, takeover: 0 };
  const notified = [];
  const queries = [];
  let captured = null;
  const fetchImpl = async (url, init) => {
    const request = new Request(url, { method: init.method, body: init.body, headers: init.headers });
    const out = await handleLaIngest(request, { env, nowMs: clock, readSecret: () => SECRET, openDb: () => { opened.ingest++; return db; } });
    return { status: out.status, json: async () => out.body };
  };
  const takeoverFetch = async (url, init) => {
    queries.push(JSON.parse(init.body));
    const mode = takeoverMode.shift();
    if (mode === "network") throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
    if (mode === "timeout") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    if (mode === "old_hk") return { status: 401, headers: new Headers(), text: async () => JSON.stringify({ error: "unauthorized" }) };
    if (mode === "replay" && captured) return { status: 200, headers: new Headers({ [LA_HEADERS.signature]: captured.sig }), text: async () => captured.body };
    const request = new Request(url, { method: init.method, body: init.body, headers: init.headers });
    const out = await handleLaTakeover(request, { env, nowMs: clock, readSecret: () => SECRET, openDb: () => { opened.takeover++; return db; }, notify: e => { notified.push(e); } });
    let body = out.body;
    let sig = out.headers[LA_HEADERS.signature] ?? null;
    if (out.status === 200) captured = { body, sig };
    if (mode === "forged") { const a = JSON.parse(body); a.needed = !a.needed; a.reason = a.needed ? "stopped" : "none"; body = JSON.stringify(a); sig = signLaTakeoverAnswer("x".repeat(40), init.headers[LA_HEADERS.nonce], body); }
    if (mode === "tampered") body = body.replace(/"needed":(true|false)/, (_, v) => `"needed":${v === "true" ? "false" : "true"}`);
    if (mode === "stale") { const a = JSON.parse(body); a.answeredAt = new Date(clock() - 10 * MIN).toISOString(); body = JSON.stringify(a); sig = signLaTakeoverAnswer(SECRET, init.headers[LA_HEADERS.nonce], body); }
    return { status: out.status, headers: new Headers(sig ? { [LA_HEADERS.signature]: sig } : {}), text: async () => body };
  };
  /** 让香港进入「需要顶班」：自有读者一轮因 403 无限期停采。 */
  const hkStops = nowMs => recordHkRound(db, { result: { status: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, startedMs: nowMs - MIN, endedMs: nowMs, intervalMs: 30 * MIN });
  const hkOk = nowMs => recordHkRound(db, { result: { status: "live", reason: null, nextRetryAt: null }, startedMs: nowMs - MIN, endedMs: nowMs, intervalMs: 30 * MIN });
  return { db, fetchImpl, takeoverFetch, opened, notified, queries, hkStops, hkOk };
}

function harness({ read = allComplete, cfg, hkEnv, takeoverMode, store: given } = {}) {
  let now = T0;
  const clock = () => now;
  const store = given ?? memoryStore();
  const tasks = [];
  const bridge = async (task, onEvent) => {
    tasks.push(structuredClone(task));
    const events = task.mode === "doctor" ? DOCTOR_OK : await read(task);
    for (const e of events) await onEvent({ version: 1, runId: task.runId, ...e });
  };
  const hk = hongKong({ clock, env: hkEnv, takeoverMode });
  let ids = 0;
  const c = cfg ?? config();
  const run = (storeOverride) => runLaCycle({ config: c, store: storeOverride ?? store, secret: SECRET, bridge, fetchImpl: hk.fetchImpl, takeoverFetch: hk.takeoverFetch, clock,
    sleep: async () => {}, newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}` });
  return { store, hk, tasks, reads: () => tasks.filter(t => t.mode !== "doctor"), run, advance: ms => { now += ms; }, now: () => now };
}

// ───────────── 开关关闭 = main ─────────────

test("关闭：cycle.json 没有 backup 或 backup.enabled=false 时不查询香港，任务、状态和结果与 main 一致", async () => {
  for (const cfg of [config({ backup: undefined }), config({ backup: { enabled: false, authors: HK_AUTHORS, priority: PRIORITY } })]) {
    const t = harness({ cfg });
    t.hk.hkStops(t.now());
    const r = await t.run();
    assert.equal(t.hk.queries.length, 0, "不发查询");
    assert.equal(r.backup, undefined);
    assert.equal(t.store.state.backup, undefined, "状态里不出现新键");
    assert.equal(t.reads()[0].maxRequests, 30);
    assert.deepEqual(t.reads()[0].accounts.map(a => a.username), OWN.map(a => a.username));
    assert.equal(r.status, "read");
  }
});

test("配置：备用名单与自己的作者重叠、重点作者不在名单里、超过上限、开启却没有名单都拒绝", () => {
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: [OWN[0]], priority: [] }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: [{ username: "x1", userId: OWN[0].userId }] }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: HK_AUTHORS, priority: ["nobody"] }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: [] }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: HK_AUTHORS, priority: HK_AUTHORS.slice(0, 11).map(a => a.username) }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: HK_AUTHORS, extra: 1 }, OWN), /configuration_invalid/);
  assert.throws(() => parseLaBackupConfig({ enabled: true, authors: Array.from({ length: 61 }, (_, i) => ({ username: `z${i}`, userId: String(9000 + i) })) }, OWN), /configuration_invalid/);
  assert.equal(parseLaBackupConfig(undefined, OWN), null);
  assert.deepEqual(parseLaBackupConfig({ enabled: false }, OWN), { enabled: false, authors: [], priority: [] });
});

// ───────────── 开始、加量、交还 ─────────────

test("开始 → 第一轮低用量（重点作者 + 自己的作者，≤40 次）→ 正常后全量（≤40 位、80 次）→ 香港连续成功 2 轮后交还", async () => {
  const t = harness();
  t.hk.hkStops(t.now());
  const r1 = await t.run();
  assert.equal(r1.backup.query, "needed");
  assert.equal(r1.backup.reason, "stopped");
  assert.equal(r1.backup.level, 1);
  assert.equal(r1.backup.started, true);
  const first = t.reads()[0];
  assert.equal(first.maxRequests, LA_BACKUP.rampMaxRequests);
  assert.deepEqual(first.accounts.slice(0, 10).map(a => a.username), PRIORITY, "先读 10 位重点作者");
  assert.deepEqual(first.accounts.slice(10).map(a => a.username).sort(), OWN.map(a => a.username).sort(), "再读自己的作者");
  // 顶班作者的窗口不早于顶班开始前 2 小时。
  assert.equal(first.accounts[0].fromAt, iso(t.now() - 2 * 3600_000));
  // 推到香港：香港作者的推文入库（已关注且启用），备注和标签不动，来源记为洛杉矶。
  const row = t.hk.db.prepare("select first_source, query_label from x_feed where username='hk0'").get();
  assert.equal(row.query_label, "owned-reader / la");
  const acct = t.hk.db.prepare("select note, tags_json from x_accounts where username_key='hk0'").get();
  assert.equal(acct.note, "note-hk0");
  assert.equal(acct.tags_json, JSON.stringify(["keep"]));
  assert.equal(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:la-start")).length, 1, "开始通知一次");

  t.advance(30 * MIN);
  const r2 = await t.run();
  assert.equal(r2.backup.level, 2);
  const second = t.reads()[1];
  assert.equal(second.maxRequests, LA_BACKUP.fullMaxRequests);
  assert.equal(second.accounts.length, 40, "最多 40 位");
  assert.deepEqual(second.accounts.slice(0, 10).map(a => a.username), PRIORITY, "重点作者仍在最前");
  assert.equal(new Set(second.accounts.map(a => a.username)).size, 40);

  // 第三轮：上一轮读过、6 小时内有新帖的每轮读；没读过的先读 → 52 位在两轮内都读到。
  t.advance(30 * MIN);
  await t.run();
  const seen = new Set([...t.reads()[1].accounts, ...t.reads()[2].accounts].map(a => a.username));
  assert.equal(seen.size, 52, "全部作者在两轮内至少读一次");

  // 香港恢复：成功 1 轮还不交还，连续 2 轮才交还。
  t.hk.hkOk(t.now() + MIN);
  t.advance(30 * MIN);
  const r4 = await t.run();
  assert.equal(r4.backup.query, "needed", "只成功 1 轮不算");
  t.hk.hkOk(t.now() + MIN);
  t.advance(30 * MIN);
  const r5 = await t.run();
  assert.equal(r5.backup.query, "not_needed");
  assert.equal(r5.backup.ended, true);
  assert.equal(t.reads().at(-1).maxRequests, 30, "交还后回到平时用量");
  assert.deepEqual(t.reads().at(-1).accounts.map(a => a.username).sort(), OWN.map(a => a.username).sort());
  assert.equal(t.store.state.backup.episode, null);
  assert.equal(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:la-end")).length, 1, "结束通知一次");
  // 再问几次也不会重复通知。
  t.hk.hkOk(t.now() + MIN);
  t.advance(30 * MIN); await t.run();
  assert.deepEqual(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:la-")).map(e => e.id.split(":")[2]), ["la-start", "la-end"]);
});

test("限流：全量时被限流 → 保留已校验结果、停到 bridge 给的到期时间 → 之后先退回低用量，正常再加", async () => {
  let limit = false;
  const read = task => {
    if (!limit) return allComplete(task);
    const a = task.accounts[0];
    return [tweet(a.username, a.userId, Date.parse(a.throughAt) - 30_000), complete(a, 1),
      { type: "paused", reason: "rate_limited", nextRetryAt: new Date(Date.parse(a.throughAt) + 20 * MIN).toISOString() }, { type: "cycle_complete", requests: 12 }];
  };
  const t = harness({ read });
  t.hk.hkStops(t.now());
  await t.run();
  t.advance(30 * MIN);
  await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 80);
  limit = true;
  t.advance(30 * MIN);
  const r = await t.run();
  assert.equal(r.reason, "rate_limited");
  assert.equal(t.store.state.backup.episode.level, 1, "退回低用量");
  assert.ok(t.store.state.pause?.nextRetryAt, "限流按 bridge 到期时间暂停");
  limit = false;
  t.advance(15 * MIN);
  const paused = await t.run();
  assert.equal(paused.status, "paused", "限流期间不读");
  t.advance(30 * MIN);
  await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 40, "限流结束后先用低用量");
  t.advance(30 * MIN);
  await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 80, "正常后再加");
});

test("403 / 登录挑战：立即停、不重试、不清冷却；之后的查询向香港报告洛杉矶已停，香港也停时两边都停只通知一次", async () => {
  let blocked = false;
  const read = task => blocked ? [{ type: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, { type: "cycle_complete", requests: 1 }] : allComplete(task);
  const t = harness({ read });
  t.hk.hkStops(t.now());
  await t.run();
  blocked = true;
  t.advance(30 * MIN);
  const r = await t.run();
  assert.equal(r.status, "read_failed");
  assert.deepEqual(t.store.state.pause && { reason: t.store.state.pause.reason, nextRetryAt: t.store.state.pause.nextRetryAt }, { reason: "login_or_access_challenge", nextRetryAt: null });
  const readsBefore = t.reads().length;
  for (let i = 0; i < 3; i++) { t.advance(30 * MIN); const p = await t.run(); assert.equal(p.status, "paused"); }
  assert.equal(t.reads().length, readsBefore, "停采后不再读、不重试");
  assert.equal(t.store.state.pause.nextRetryAt, null, "不清冷却");
  assert.equal(t.hk.queries.at(-1).la.stopped, true, "查询里报告洛杉矶已停");
  assert.equal(readLaQuery(t.hk.db, "la-1").report.stopped, true);
  assert.equal(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:both")).length, 1, "两边都停只通知一次");
});

test("抖动：顶班中查询失败一轮只读自己的作者、阶段保留；再收到「需要」直接回到全量；2 小时没再收到「需要」才作废", async () => {
  const t = harness({ takeoverMode: [undefined, undefined, "network"] });
  t.hk.hkStops(t.now());
  await t.run();
  t.advance(30 * MIN); await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 80);
  t.advance(30 * MIN);
  const failed = await t.run();
  assert.equal(failed.backup.query, "failed");
  assert.equal(t.reads().at(-1).maxRequests, 30, "查询失败按不需要处理，照常读自己的");
  assert.deepEqual(t.reads().at(-1).accounts.map(a => a.username).sort(), OWN.map(a => a.username).sort());
  assert.equal(t.store.state.backup.episode.level, 2, "阶段保留");
  t.advance(30 * MIN);
  await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 80, "不重新爬坡");
  // 连续失败超过 2 小时：作废。
  const t2 = harness({ takeoverMode: [undefined, "network", "network", "network", "network", "network"] });
  t2.hk.hkStops(t2.now());
  await t2.run();
  for (let i = 0; i < 5; i++) { t2.advance(30 * MIN); await t2.run(); }
  assert.equal(t2.store.state.backup.episode, null);
});

test("查询被伪造、改写、重放、过期或超时：一律按「不需要」处理", async () => {
  for (const mode of ["forged", "tampered", "replay", "stale", "timeout", "network"]) {
    const t = harness({ takeoverMode: [undefined, mode] });
    t.hk.hkOk(t.now());           // 第一轮：香港正常，回答「不需要」（被截获）
    await t.run();
    t.hk.hkStops(t.now() + MIN);  // 第二轮香港其实需要；被篡改/重放的回答必须被识破
    t.advance(30 * MIN);
    const r = await t.run();
    assert.equal(r.backup.cover, false, mode);
    assert.ok(["failed", "invalid"].includes(r.backup.query), `${mode}: ${r.backup.query}`);
    assert.equal(t.reads().at(-1).maxRequests, 30, mode);
  }
});

test("香港收查询：关闭时 503 且不开库；错签、用推送签名冒充、重放 nonce、过期时间戳、错节点、多余字段都拒收", async () => {
  let now = T0;
  const clock = () => now;
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  let opened = 0;
  const call = async (env, { body, ts = String(now), nonce = "a".repeat(32), sign = signLaTakeoverQuery, secret = SECRET } = {}) => {
    const text = body ?? JSON.stringify({ kind: "x-reader-la-takeover-query", version: 1, node: "la-1", queryId: "00000000-0000-4000-8000-000000000001", sentAt: new Date(now).toISOString(),
      la: { covering: false, level: 0, since: null, stopped: false, pauseReason: null, lastReadAt: null, lastReason: null } });
    const headers = { [LA_HEADERS.timestamp]: ts, [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: sign(secret, ts, nonce, text) };
    return handleLaTakeover(new Request("https://hk.example/api/x-reader-la/takeover", { method: "POST", body: text, headers }),
      { env, nowMs: clock, readSecret: () => SECRET, openDb: () => { opened++; return db; } });
  };
  for (const env of [{}, { ...HK_ENV, X_MUTUAL_BACKUP_ENABLED: "false" }, { X_MUTUAL_BACKUP_ENABLED: "true" }, { ...HK_ENV, CREDENTIALS_DIRECTORY: undefined }]) {
    assert.equal((await call(env)).status, 503);
  }
  assert.equal((await call(HK_ENV, { secret: "w".repeat(40) })).status, 401);
  assert.equal((await call(HK_ENV, { sign: signLaPush })).status, 401, "推送签名不能当查询签名用");
  assert.equal((await call(HK_ENV, { ts: String(now - 10 * MIN) })).status, 401);
  assert.equal(opened, 0, "拒收不开库");
  assert.equal((await call(HK_ENV, { body: JSON.stringify({ kind: "x-reader-la-takeover-query" }) })).status, 400);
  assert.equal(opened, 0);
  const ok = await call(HK_ENV, { nonce: "b".repeat(32) });
  assert.equal(ok.status, 200);
  assert.equal((await call(HK_ENV, { nonce: "b".repeat(32) })).status, 401, "nonce 重放");
  const answer = JSON.parse(ok.body);
  assert.deepEqual(Object.keys(answer).sort(), ["answeredAt", "kind", "needed", "node", "queryId", "reason", "version"], "只回答要不要和原因类别");
  assert.equal(answer.needed, false);
  const wrongNode = JSON.stringify({ kind: "x-reader-la-takeover-query", version: 1, node: "la-2", queryId: "00000000-0000-4000-8000-000000000002", sentAt: new Date(now).toISOString(),
    la: { covering: false, level: 0, since: null, stopped: false, pauseReason: null, lastReadAt: null, lastReason: null } });
  assert.equal((await call(HK_ENV, { body: wrongNode, nonce: "c".repeat(32) })).status, 400);
  now += MIN;
});

test("演练：香港照常，但回答「需要」（原因 drill）；到期自动失效；超过 6 小时的到期时间不生效", async () => {
  const until = new Date(T0 + 50 * MIN).toISOString();
  const t = harness({ hkEnv: { ...HK_ENV, X_MUTUAL_BACKUP_DRILL_UNTIL: until } });
  t.hk.hkOk(t.now());
  const r1 = await t.run();
  assert.equal(r1.backup.reason, "drill");
  assert.equal(r1.backup.cover, true);
  t.advance(30 * MIN); t.hk.hkOk(t.now()); await t.run();
  assert.equal(t.reads().at(-1).maxRequests, 80, "演练里也能加量到 80 次");
  t.advance(30 * MIN); t.hk.hkOk(t.now());
  const r3 = await t.run();
  assert.equal(r3.backup.query, "not_needed", "到期自动失效");
  assert.equal(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:la-start")).length, 1);
  assert.equal(t.hk.notified.filter(e => e.id.startsWith("ops:xmb:la-end")).length, 1);
  const far = harness({ hkEnv: { ...HK_ENV, X_MUTUAL_BACKUP_DRILL_UNTIL: new Date(T0 + 7 * 3600_000).toISOString() } });
  far.hk.hkOk(far.now());
  assert.equal((await far.run()).backup.query, "not_needed", "太远的演练不生效");
});

test("新旧版本混用：新洛杉矶 + 旧香港（查询路径要登录）或香港开关关闭，只读自己的作者；顶班批次的状态格式不变，旧版香港也能收", async () => {
  const old = harness({ takeoverMode: ["old_hk", "old_hk"] });
  const r = await old.run();
  assert.equal(r.backup.query, "failed");
  assert.equal(r.status, "read");
  assert.equal(old.reads()[0].maxRequests, 30);
  assert.equal(r.push.delivered, 1, "推送照常");

  const off = harness({ hkEnv: { ...HK_ENV, X_MUTUAL_BACKUP_ENABLED: "false" } });
  off.hk.hkStops(off.now());
  const r2 = await off.run();
  assert.equal(r2.backup.reason, "http_503");
  assert.equal(off.reads()[0].maxRequests, 30);

  // 顶班轮的批次：状态的字段集合不变（只多列了本轮读的香港作者），旧版香港的严格解析照收。
  const t = harness();
  t.hk.hkStops(t.now());
  const seen = [];
  const original = t.hk.fetchImpl;
  t.hk.fetchImpl = async (url, init) => { seen.push(init.body); return original(url, init); };
  const run = () => runLaCycle({ config: config(), store: t.store, secret: SECRET, bridge: async (task, onEvent) => {
    const events = task.mode === "doctor" ? DOCTOR_OK : allComplete(task);
    for (const e of events) await onEvent({ version: 1, runId: task.runId, ...e });
  }, fetchImpl: t.hk.fetchImpl, takeoverFetch: t.hk.takeoverFetch, clock: () => t.now(), sleep: async () => {} });
  await run();
  const batch = seen.map(b => JSON.parse(b)).find(p => p.accounts.length);
  assert.deepEqual(Object.keys(batch.status).sort(), ["authors", "intervalMs", "lastReadAt", "lastReason", "outboxDepth", "pause", "requests"]);
  assert.ok(batch.status.authors.includes("hk0"));
  assert.equal(parseLaPayload(JSON.stringify(batch), "la-1", t.now()).ok, true);
  // 旧洛杉矶（cycle.json 没有 backup）+ 新香港（开关打开）：收件照旧。
  const legacy = harness({ cfg: config({ backup: undefined }) });
  const r3 = await legacy.run();
  assert.equal(r3.push.delivered, 1);
  assert.equal(legacy.hk.queries.length, 0);
});

test("重启：顶班阶段和活跃度存在本机状态文件里，换一个进程（重新打开文件存储）后接着全量", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xmb-la-"));
  try {
    const t = harness({ store: createLaFileStore(dir) });
    t.hk.hkStops(t.now());
    await t.run(createLaFileStore(dir, t.now));
    t.advance(30 * MIN);
    const r = await t.run(createLaFileStore(dir, t.now));
    assert.equal(r.backup.level, 2, "重启后不丢阶段，直接全量");
    assert.equal(t.reads().at(-1).maxRequests, 80);
    const saved = createLaFileStore(dir).load();
    assert.equal(saved.backup.episode.level, 2);
    assert.ok(Object.keys(saved.backup.activity).length >= 20);
    assert.ok(saved.checkpoints.hk0, "顶班作者的检查点也落盘");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("查询地址由推送地址推出：同一 https 源、固定路径", () => {
  assert.equal(laTakeoverUrl(PUSH), "https://hk.example/api/x-reader-la/takeover");
  assert.equal(laTakeoverUrl("http://hk.example/api/x-reader-la/ingest"), null);
  assert.equal(laTakeoverUrl("https://hk.example/other"), null);
});

test("查询回答只认本次查询：换 queryId 或 node 的合法签名回答也不收", async () => {
  const body = JSON.stringify({ kind: "x-reader-la-takeover-answer", version: 1, node: "la-1", queryId: "00000000-0000-4000-8000-00000000abcd",
    answeredAt: new Date(T0).toISOString(), needed: true, reason: "stopped" });
  const result = await queryLaTakeover({ url: "https://hk.example/api/x-reader-la/takeover", secret: SECRET, node: "la-1",
    report: { covering: false, level: 0, since: null, stopped: false, pauseReason: null, lastReadAt: null, lastReason: null }, clock: () => T0,
    newId: () => "00000000-0000-4000-8000-000000000001",
    fetchImpl: async (_url, init) => ({ status: 200, headers: new Headers({ [LA_HEADERS.signature]: signLaTakeoverAnswer(SECRET, init.headers[LA_HEADERS.nonce], body) }), text: async () => body }) });
  assert.deepEqual(result, { result: "invalid", reason: "bad_answer" });
});

// ───────────── 复审第 1 轮 ─────────────

test("建议：洛杉矶顶班中自己遇到 403 停采后，向香港报告不再顶班；健康页只说两边都停，不再说洛杉矶在替香港", async () => {
  let blocked = false;
  const read = task => blocked ? [{ type: "paused", reason: "login_or_access_challenge", nextRetryAt: null }, { type: "cycle_complete", requests: 1 }] : allComplete(task);
  const t = harness({ read });
  t.hk.hkStops(t.now());
  await t.run();
  t.advance(30 * MIN); await t.run();
  assert.equal(readLaQuery(t.hk.db, "la-1").report.covering, true, "正在顶班时如实报告");
  blocked = true;
  t.advance(30 * MIN); await t.run();
  t.advance(30 * MIN); await t.run();
  const q = readLaQuery(t.hk.db, "la-1");
  assert.equal(q.report.stopped, true);
  assert.equal(q.report.covering, false, "停采后不报告在顶班");
  const item = summarizeMutualBackup(readMutualBackupView(t.hk.db, mutualBackupConfig(HK_ENV), t.now()), new Date(t.now()));
  assert.match(item.detail, /两边都停/);
  assert.doesNotMatch(item.detail, /洛杉矶正在替香港/);
  assert.equal(item.meta.laCovering, false);
});

test("建议 1：香港持续故障期间（45 分钟没成功后又转成 403），洛杉矶的查询不收到「已恢复」也不重复「开始」；恢复后各一次", async () => {
  const t = harness();
  t.hk.hkOk(t.now());
  t.advance(50 * MIN); await t.run();                     // worker 停了 50 分钟：需要（no_success）
  t.hk.hkStops(t.now() + 5 * MIN);                         // worker 回来第一轮就 403
  t.advance(30 * MIN); await t.run();
  t.advance(30 * MIN); await t.run();
  const ids = () => t.hk.notified.map(e => e.id.split(":")[2]);
  assert.deepEqual(ids().filter(k => k === "la-start"), ["la-start"], "只有一次「开始」");
  assert.deepEqual(ids().filter(k => k === "la-end"), [], "故障中没有「已恢复」");
  t.hk.hkOk(t.now() + MIN); t.hk.hkOk(t.now() + 2 * MIN);
  t.advance(30 * MIN); await t.run();
  assert.deepEqual(ids().filter(k => k === "la-end"), ["la-end"], "连续成功 2 轮后结束一次");
});

test("建议 4：第 1 档也守 40 位硬上限（自己每轮 40 位 + 重点 10 位时只排 40 位，重点在前）", async () => {
  const own = Array.from({ length: 40 }, (_, i) => ({ username: `own${i}`, userId: String(3000 + i) }));
  const cfg = parseLaCycleConfig({ enabled: true, pushUrl: PUSH, authors: own, maxAuthorsPerRound: 40, sessionDbPath: "/var/lib/xreader-la/accounts.db",
    cooldownFilePath: "/var/lib/xreader-la/cooldown.json", backup: { enabled: true, authors: HK_AUTHORS, priority: PRIORITY } });
  const t = harness({ cfg });
  t.hk.hkStops(t.now());
  const r = await t.run();
  const task = t.reads()[0];
  assert.equal(r.backup.level, 1);
  assert.equal(task.accounts.length, 40);
  assert.deepEqual(task.accounts.slice(0, 10).map(a => a.username), PRIORITY);
  assert.equal(task.maxRequests, LA_BACKUP.rampMaxRequests);
});

test("建议：查询回应流式限长，超过 4 KiB 就停读、按无效处理", async () => {
  let pulled = 0;
  const big = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024)); if (pulled > 1000) controller.close(); } });
  const fetchImpl = async () => new Response(big, { status: 200, headers: { [LA_HEADERS.signature]: "a".repeat(64) } });
  const r = await queryLaTakeover({ url: laTakeoverUrl(PUSH), secret: SECRET, node: "la-1", report: { covering: false, level: 0, since: null, stopped: false, pauseReason: null, lastReadAt: null, lastReason: null }, fetchImpl, clock: () => T0 });
  assert.deepEqual(r, { result: "invalid", reason: "answer_too_large" });
  assert.ok(pulled < 10, `只读到超限为止（读了 ${pulled} 块）`);
  const declared = async () => new Response("x", { status: 200, headers: { "content-length": "999999" } });
  assert.equal((await queryLaTakeover({ url: laTakeoverUrl(PUSH), secret: SECRET, node: "la-1", report: { covering: false, level: 0, since: null, stopped: false, pauseReason: null, lastReadAt: null, lastReason: null }, fetchImpl: declared, clock: () => T0 })).reason, "answer_too_large");
});

test("必须修 4：la.cycle.done 日志带 backup 字段；cycle.json 没开顶班时字段与 main 完全一致", async () => {
  const on = harness();
  on.hk.hkStops(on.now());
  const fields = laCycleDoneFields(await on.run());
  assert.deepEqual(Object.keys(fields.backup).sort(), ["authors", "cover", "ended", "level", "query", "reason", "started"]);
  assert.equal(fields.backup.query, "needed"); assert.equal(fields.backup.level, 1);
  const off = harness({ cfg: config({ backup: undefined }) });
  const plain = laCycleDoneFields(await off.run());
  assert.deepEqual(Object.keys(plain), ["status", "reason", "requests", "tweets", "completed", "incomplete", "queued", "oversizeDropped", "missing", "push"], "与 main 的字段和顺序一致");
});

