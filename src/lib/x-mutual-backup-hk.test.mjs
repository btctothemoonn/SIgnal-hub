// PM #98 香港侧：要不要洛杉矶顶班的状态机、香港顶洛杉矶（真实自有读者轮次 + 假 bridge）、985 同时断线、
// 活跃度分档不受顶班推文影响、两边都停、重启不丢状态。不请求 X，时钟为模拟时钟。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initXPipelineDb, upsertXPipelineAccount, upsertXPipelineFeedOnly } from "./x-pipeline-store.ts";
import { getXOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb, pauseXOwnedReader } from "./x-owned-reader-state.ts";
import { runXOwnedReaderCycle } from "./x-owned-reader-cycle.ts";
import { xOwnedReaderCheckRounds } from "./x-owned-reader-activity.ts";
import { record985StreamState } from "./x-985-audit.ts";
import { ensureLaTables } from "./x-reader-la-ingest.ts";
import { classifyHkRound, evaluateHkNeed, mutualBackupConfig, observeLaStatus, readHkCoversLa, readHkSelf, readMutualBackupView, recordHkRound } from "./x-mutual-backup.ts";
import { summarizeMutualBackup } from "./system-health.ts";

const MIN = 60_000;
const INTERVAL = 30 * MIN;
// 读者协议要求 checkedAt 不晚于真实时间 +60s，所以模拟时钟放在过去。
const BASE = Math.floor((Date.now() - 30 * 3600_000) / 60_000) * 60_000;
const at = m => BASE + m * MIN;
const okRound = { status: "live", reason: null, nextRetryAt: null };
const rlRound = { status: "paused", reason: "rate_limited", nextRetryAt: new Date(BASE).toISOString() };
const stopRound = { status: "paused", reason: "login_or_access_challenge", nextRetryAt: null };
const failRound = { status: "error", reason: "bridge_failed", nextRetryAt: null };
const record = (db, result, m) => recordHkRound(db, { result, startedMs: at(m) - 2 * MIN, endedMs: at(m), intervalMs: INTERVAL });

// ───────────── 香港要不要顶班 ─────────────

test("分类：成功、只是用完预算/时限、软冷却都算成功；限流；无限期停采；其他失败；跳过不记", () => {
  assert.equal(classifyHkRound(okRound), "ok");
  assert.equal(classifyHkRound({ status: "incomplete", reason: "account_missing_completion", nextRetryAt: null }), "ok");
  assert.equal(classifyHkRound({ status: "paused", reason: "request_budget_reached", nextRetryAt: "2026-01-01T00:00:00Z" }), "ok");
  assert.equal(classifyHkRound({ status: "paused", reason: "rate_budget_soft_cooldown", nextRetryAt: "2026-01-01T00:00:00Z" }), "ok");
  assert.equal(classifyHkRound(rlRound), "rate_limit");
  assert.equal(classifyHkRound(stopRound), "stopped");
  assert.equal(classifyHkRound({ status: "paused", reason: "session_unavailable", nextRetryAt: null }), "stopped");
  assert.equal(classifyHkRound(failRound), "fail");
  assert.equal(classifyHkRound({ status: "skipped", reason: "in_progress", nextRetryAt: null }), null);
});

test("短暂限流不触发；持续限流超过 45 分钟加一个间隔才触发；其他失败 45 分钟触发；403 立即触发", () => {
  const db = new DatabaseSync(":memory:");
  record(db, okRound, 0);
  record(db, rlRound, 30);
  assert.equal(evaluateHkNeed(readHkSelf(db), at(46)).needed, false, "一轮限流，45 分钟时不触发");
  assert.equal(evaluateHkNeed(readHkSelf(db), at(59)).needed, false);
  record(db, okRound, 61);
  assert.equal(readHkSelf(db).need, null, "下一轮成功，始终没触发");

  const sustained = new DatabaseSync(":memory:");
  record(sustained, okRound, 0); record(sustained, rlRound, 30); record(sustained, rlRound, 60);
  assert.equal(evaluateHkNeed(readHkSelf(sustained), at(74)).needed, false);
  assert.equal(evaluateHkNeed(readHkSelf(sustained), at(75)).needed, true, "持续限流 45+30 分钟触发");

  const failing = new DatabaseSync(":memory:");
  record(failing, okRound, 0); record(failing, failRound, 30);
  assert.equal(evaluateHkNeed(readHkSelf(failing), at(44)).needed, false);
  assert.deepEqual(evaluateHkNeed(readHkSelf(failing), at(45)), { needed: true, reason: "no_success", since: new Date(at(45)).toISOString() });

  const blocked = new DatabaseSync(":memory:");
  record(blocked, okRound, 0);
  const r = record(blocked, stopRound, 30);
  assert.equal(r.started.reason, "stopped");
  assert.equal(evaluateHkNeed(readHkSelf(blocked), at(31)).needed, true, "403 立即需要");

  const silent = new DatabaseSync(":memory:");
  record(silent, okRound, 0); record(silent, rlRound, 30);
  assert.equal(evaluateHkNeed(readHkSelf(silent), at(76)).needed, true, "worker 不跑了：不再给限流宽限");
});

test("交还：连续成功 2 轮才结束，成功 1 轮再失败不算；worker 停了很久后的第一轮成功也要再等一轮", () => {
  const db = new DatabaseSync(":memory:");
  record(db, okRound, 0);
  record(db, stopRound, 30);
  record(db, okRound, 60);
  assert.ok(readHkSelf(db).need, "只成功 1 轮不交还");
  record(db, failRound, 90);
  record(db, okRound, 120);
  assert.ok(readHkSelf(db).need, "中间失败一轮重新数");
  const r = record(db, okRound, 150);
  assert.equal(r.ended.reason, "stopped");
  assert.equal(readHkSelf(db).need, null);
  assert.equal(evaluateHkNeed(readHkSelf(db), at(151)).needed, false);

  const gap = new DatabaseSync(":memory:");
  for (let m = 0; m <= 90; m += 30) record(gap, okRound, m);
  assert.equal(readHkSelf(gap).consecutiveOk, 4);
  const back = record(gap, okRound, 300);
  assert.equal(back.started.reason, "no_success", "停了 3 个多小时：补记一次需要");
  assert.ok(readHkSelf(gap).need, "这一轮只算第 1 轮");
  assert.ok(record(gap, okRound, 330).ended);
});

test("重启：状态存在 SQLite，换一个连接（进程重启）后照样延续", () => {
  const dir = mkdtempSync(join(tmpdir(), "xmb-hk-"));
  try {
    const path = join(dir, "x.sqlite");
    const a = new DatabaseSync(path);
    record(a, okRound, 0); record(a, stopRound, 30); record(a, okRound, 60);
    a.close();
    const b = new DatabaseSync(path);
    assert.ok(readHkSelf(b).need);
    assert.ok(record(b, okRound, 90).ended, "重启后第二轮成功即交还");
    b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────────── 香港顶洛杉矶（真实自有读者轮次） ─────────────

const OWNED = ["own1", "own2", "own3"];
const LA = ["la0", "la1", "la2"];
const OTHER985 = ["m1", "m2", "m3", "m4", "m5"];
function setup({ mutual = true, extraEnv = {}, owned = OWNED } = {}) {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  initXOwnedReaderStateDb(db);
  for (const name of [...owned, ...LA, ...OTHER985, "laoff"]) upsertXPipelineAccount({ username: name, name, note: `note-${name}`, tags: ["keep"] }, db);
  db.prepare("update x_accounts set enabled=0 where username_key='laoff'").run();
  const env = { MONITOR985_ENABLED: "true", X_OWNED_READER_ENABLED: "true", X_OWNED_READER_USERNAMES: owned.join(","), X_OWNED_READER_INTERVAL_MS: String(INTERVAL),
    X_OWNED_READER_SESSION_DB: "/private/session.db", X_OWNED_READER_COOLDOWN_FILE: "/private/absent.json", ...(mutual ? { X_MUTUAL_BACKUP_ENABLED: "true" } : {}), ...extraEnv };
  const config = getXOwnedReaderConfig(env);
  const configured = [...owned, ...LA, ...OTHER985];  // laoff 已停用：不在已关注且启用的名单里
  const tasks = [];
  const notified = [];
  let seq = 0;
  const bridge = async (task, _config, emit) => {
    tasks.push(task);
    for (const a of task.accounts) {
      const id = String(2_100_000_000_000_000_000n + BigInt(++seq));
      await emit({ version: 1, runId: task.runId, type: "tweet", account: { username: a.username, userId: String(500 + LA.indexOf(a.username) + 10) },
        feedItem: { id, username: a.username, displayName: a.username, text: "post", createdAt: a.throughAt, profileUrl: `https://x.com/${a.username}`, userAvatar: "",
          tweetUrl: `https://x.com/${a.username}/status/${id}`, hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null,
          origin: "watch", queryLabel: "owned-reader / full", translation: null, contentSource: "owned-reader", contentComplete: true },
        evidence: { tweetId: id, userId: String(500 + LA.indexOf(a.username) + 10), entryId: `tweet-${id}`, entryType: "TimelineTimelineItem", selection: "standalone", pinned: false } });
      await emit({ version: 1, runId: task.runId, type: "account_complete", username: a.username, userId: String(500 + LA.indexOf(a.username) + 10), complete: true,
        throughAt: a.throughAt, checkedAt: a.throughAt, pages: 1, accepted: 1, quarantined: 0, reason: null, coverageKind: "posts-and-quotes",
        replyCoverageComplete: false, replyReason: "reply_page_budget_unavailable" });
    }
    await emit({ version: 1, runId: task.runId, type: "cycle_complete", requests: task.accounts.length });
  };
  const cycle = (m, opts = {}) => runXOwnedReaderCycle({ accounts: configured, config, db, nowMs: at(m), clock: () => at(m), bridgeRunner: bridge,
    auditEvidenceProvider: async () => ({ healthy: false, monitored: [], tweetIds: [] }), notify: e => { notified.push(e); }, ...opts });
  return { db, env, config, tasks, notified, cycle };
}
const laStatus = (over = {}) => ({ lastReadAt: null, lastReason: null, requests: 10, pause: null, outboxDepth: 0, intervalMs: INTERVAL, authors: [...LA, "laoff", "own1"], ...over });
function writeLaStatus(db, status, generatedMs, receivedMs) {
  ensureLaTables(db);
  db.prepare("insert or replace into x_reader_la_status (node,status_json,generated_at,received_at) values ('la-1',?,?,?)")
    .run(JSON.stringify(status), new Date(generatedMs).toISOString(), new Date(receivedMs).toISOString());
}
/** 洛杉矶一轮成功：批次（带上一轮原因）+ 心跳（本轮原因），都经收件观察记录。 */
function laRound(db, m, reason = null) {
  const readAt = new Date(at(m)).toISOString().replace(/\.\d{3}Z$/, "Z");
  const batch = laStatus({ lastReadAt: readAt, lastReason: "rate_limited" });
  writeLaStatus(db, batch, at(m), at(m) + 1000);
  observeLaStatus(db, "la-1", batch, readAt, at(m) + 1000);
  const beat = laStatus({ lastReadAt: readAt, lastReason: reason });
  writeLaStatus(db, beat, at(m) + 60_000, at(m) + 61_000);
  observeLaStatus(db, "la-1", beat, new Date(at(m) + 60_000).toISOString(), at(m) + 61_000);
}

test("开关关闭：洛杉矶停了也不并入它的作者，结果、任务、表与 main 一致", async () => {
  const t = setup({ mutual: false });
  writeLaStatus(t.db, laStatus(), at(-200), at(-200));
  const r = await t.cycle(0);
  assert.deepEqual(t.tasks[0].accounts.map(a => a.username), OWNED);
  assert.equal("laCoverActive" in r, false);
  assert.equal(t.db.prepare("select count(*) n from sqlite_master where name='x_mutual_backup_state'").get().n, 0, "不建新表");
  assert.equal(getXAccountCoverageSnapshot([...OWNED, ...LA], t.db, t.env, at(0)).laCover, undefined);
});

test("洛杉矶 95 分钟没状态 → 香港把它的作者并入本轮（只取已关注且启用、不属于香港的）；推文只写推文与观测；覆盖与 readiness 不变；交还", async () => {
  const t = setup();
  writeLaStatus(t.db, laStatus(), at(-96), at(-96));
  const r = await t.cycle(0);
  assert.equal(r.laCoverActive, true);
  assert.deepEqual(t.tasks[0].accounts.map(a => a.username), [...OWNED, ...LA], "香港自己的作者在前");
  assert.ok(t.tasks[0].accounts.every(a => !a.purpose), "按正式作者读：主帖在回复之前");
  assert.equal(r.laCoverAttempted, 3); assert.equal(r.laCoverCompleted, 3);
  assert.equal(r.completed, 3, "香港自己的完成数不被洛杉矶作者抬高");
  assert.equal(t.db.prepare("select note from x_accounts where username_key='la0'").get().note, "note-la0", "备注不被改写");
  assert.equal(t.db.prepare("select tags_json from x_accounts where username_key='la0'").get().tags_json, JSON.stringify(["keep"]));
  const snap = getXAccountCoverageSnapshot([...OWNED, ...LA], t.db, t.env, at(1));
  assert.equal(snap.accounts.find(a => a.username === "la0").route, "monitor985");
  assert.equal(snap.accounts.find(a => a.username === "la0").temporaryCollector, "owned-reader");
  assert.equal(snap.counts.ownedReader, 3, "readiness 只看香港自己的作者");
  assert.equal(snap.laCover.active, true);
  assert.equal(t.notified.filter(e => e.id.startsWith("ops:xmb:hk-start")).length, 1);
  await t.cycle(30);
  assert.equal(t.notified.filter(e => e.id.startsWith("ops:xmb:hk-start")).length, 1, "不重复通知");
  // 洛杉矶恢复：只成功 1 轮不交还，连续 2 轮才交还。
  laRound(t.db, 40);
  await t.cycle(60);
  assert.ok(readHkCoversLa(t.db, "la-1"), "1 轮不算");
  laRound(t.db, 70);
  const r3 = await t.cycle(90);
  assert.equal(r3.laCoverActive, false);
  assert.equal(readHkCoversLa(t.db, "la-1"), null);
  assert.deepEqual(t.tasks.at(-1).accounts.map(a => a.username).filter(n => LA.includes(n)), [], "交还后不再读洛杉矶作者");
  assert.equal(t.notified.filter(e => e.id.startsWith("ops:xmb:hk-end")).length, 1);
});

test("洛杉矶自报无限期停采 → 立即顶；批次里带的旧原因不算成功，以心跳为准", async () => {
  const t = setup();
  laRound(t.db, -10);
  writeLaStatus(t.db, laStatus({ pause: { reason: "login_or_access_challenge", nextRetryAt: null, since: new Date(at(-5)).toISOString() }, lastReason: "login_or_access_challenge" }), at(-5), at(-5));
  const r = await t.cycle(0);
  assert.equal(r.laCoverActive, true);
  assert.equal(readHkCoversLa(t.db, "la-1").reason, "la_stopped");
  // 心跳说本轮被限流：不算成功。
  laRound(t.db, 20, "rate_limited");
  laRound(t.db, 50);
  await t.cycle(60);
  assert.ok(readHkCoversLa(t.db, "la-1"), "限流那轮不算，只有 1 轮成功");
});

test("总量上限 40 位：香港自己的作者永远在前不被挤掉，洛杉矶作者只用剩下的名额", async () => {
  const owned = Array.from({ length: 39 }, (_, i) => `own${i}`);
  const t = setup({ owned });
  writeLaStatus(t.db, laStatus(), at(-96), at(-96));
  await t.cycle(0);
  const names = t.tasks[0].accounts.map(a => a.username);
  assert.equal(names.length, 40);
  assert.deepEqual(names.slice(0, 39), owned);
  assert.equal(names.filter(n => LA.includes(n)).length, 1);
  assert.equal(t.tasks[0].maxRequests, 80, "请求预算不变");
});

test("985 同时断线：985 临时接管照常（每轮 ≤4 位），但不再排洛杉矶的作者，任务里没有重复作者", async () => {
  const t = setup();
  writeLaStatus(t.db, laStatus(), at(-96), at(-96));
  record985StreamState("disconnected", t.db, at(-30));
  const r = await t.cycle(0);
  const task = t.tasks[0];
  const failover = task.accounts.filter(a => a.purpose === "failover").map(a => a.username);
  assert.equal(r.failoverActive, true);
  assert.equal(failover.length, 4);
  assert.ok(failover.every(n => OTHER985.includes(n)), "985 接管只排其他 985 作者");
  assert.deepEqual(task.accounts.filter(a => !a.purpose).map(a => a.username), [...OWNED, ...LA]);
  const names = task.accounts.map(a => a.username);
  const lastFailover = Math.max(...failover.map(n => names.indexOf(n)));
  assert.ok(LA.every(n => names.indexOf(n) > lastFailover), "洛杉矶作者排在 985 接管之后，只用剩余预算");
  assert.equal(new Set(task.accounts.map(a => a.username)).size, task.accounts.length, "无重复");
  assert.ok(task.accounts.length <= 40);
});

test("活跃度分档：洛杉矶顶班时只有洛杉矶读到的帖子不改变香港作者的分档；开关关闭时与 main 一致", () => {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  upsertXPipelineAccount({ username: "own1", name: "own1", tags: [] }, db);
  const now = at(0);
  for (let i = 0; i < 25; i++) {
    const id = String(2_200_000_000_000_000_000n + BigInt(i));
    upsertXPipelineFeedOnly({ eventType: "NEW_TWEET", account: "own1", displayName: "own1", createdAt: new Date(now - (8 + i) * 3600_000).toISOString(), profileUrl: "https://x.com/own1", remark: "owned-reader",
      feedItem: { id, text: "la", createdAt: new Date(now - (8 + i) * 3600_000).toISOString(), username: "own1", displayName: "own1", profileUrl: "https://x.com/own1", userAvatar: "",
        tweetUrl: `https://x.com/own1/status/${id}`, hashtags: [], likes: 0, retweets: 0, replies: 0, quotes: 0, views: 0, media: [], quotedTweet: null, origin: "watch",
        queryLabel: "owned-reader / la", translation: null, contentSource: "owned-reader", contentComplete: true } }, db);
  }
  assert.equal(xOwnedReaderCheckRounds("own1", db, now, false), 1, "关闭时：照旧计入（与 main 一致）");
  assert.equal(xOwnedReaderCheckRounds("own1", db, now, true), 3, "打开时：只有洛杉矶读到的不算");
});

test("两边都停：香港 403 停采、洛杉矶也 95 分钟没状态 → 只通知一次；健康页红色并说明", async () => {
  const t = setup();
  writeLaStatus(t.db, laStatus(), at(-200), at(-200));
  pauseXOwnedReader("login_or_access_challenge", null, t.db, at(-1));
  for (const m of [0, 30, 60]) await t.cycle(m);
  assert.equal(t.notified.filter(e => e.id.startsWith("ops:xmb:both")).length, 1);
  assert.equal(t.notified.filter(e => e.id.startsWith("ops:xmb:hk-start")).length, 0, "香港自己也停了，不会去顶洛杉矶");
  const item = summarizeMutualBackup(readMutualBackupView(t.db, mutualBackupConfig(t.env), at(61)), new Date(at(61)));
  assert.equal(item.status, "error");
  assert.match(item.detail, /两边都停/);
  assert.equal(readHkSelf(t.db).need.reason, "stopped");
});

test("健康页：关闭时没有这一项；香港需要时显示洛杉矶在替香港；演练与太远的演练时间有提示", () => {
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  record(db, okRound, 0);
  const normal = summarizeMutualBackup(readMutualBackupView(db, mutualBackupConfig({ X_MUTUAL_BACKUP_ENABLED: "true" }), at(1)), new Date(at(1)));
  assert.equal(normal.status, "ok");
  assert.match(normal.detail, /两边正常/);
  const drill = summarizeMutualBackup(readMutualBackupView(db, mutualBackupConfig({ X_MUTUAL_BACKUP_ENABLED: "true", X_MUTUAL_BACKUP_DRILL_UNTIL: new Date(at(60)).toISOString() }), at(1)), new Date(at(1)));
  assert.match(drill.detail, /演练：洛杉矶正在替香港/);
  const far = summarizeMutualBackup(readMutualBackupView(db, mutualBackupConfig({ X_MUTUAL_BACKUP_ENABLED: "true", X_MUTUAL_BACKUP_DRILL_UNTIL: new Date(at(600)).toISOString() }), at(1)), new Date(at(1)));
  assert.match(far.detail, /超过 6 小时/);
  record(db, stopRound, 30);
  const needed = summarizeMutualBackup(readMutualBackupView(db, mutualBackupConfig({ X_MUTUAL_BACKUP_ENABLED: "true" }), at(31)), new Date(at(31)));
  assert.equal(needed.status, "warning");
  assert.match(needed.detail, /洛杉矶正在替香港/);
});

test("香港自有读者被 403 停采时，本轮记成「需要顶班」（通过真实轮次）", async () => {
  const t = setup();
  pauseXOwnedReader("login_or_access_challenge", null, t.db, at(-1));
  const r = await t.cycle(0);
  assert.equal(r.status, "paused");
  assert.deepEqual(readHkSelf(t.db).need, { since: new Date(at(0)).toISOString(), reason: "stopped" });
});
