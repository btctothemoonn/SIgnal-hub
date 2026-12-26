// PM #98 复审第 1 轮 必须修 1、2：香港顶洛杉矶走真实 Python bridge 核心（validate_task、scan_cycle、RequestGate 计数与
// 80 次预算、bridge 的暂停规则），只模拟 X 的回应（scripts/x-mutual-backup-bridge-sim.test.py）。不请求 X。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initXPipelineDb, upsertXPipelineAccount } from "./x-pipeline-store.ts";
import { getXOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { getXOwnedReaderPause, initXOwnedReaderStateDb } from "./x-owned-reader-state.ts";
import { runXOwnedReaderCycle } from "./x-owned-reader-cycle.ts";
import { record985StreamState } from "./x-985-audit.ts";
import { ensureLaTables } from "./x-reader-la-ingest.ts";
import { readHkCoversLa } from "./x-mutual-backup.ts";
import { create985Monitor } from "./x-985-outage.ts";

const MIN = 60_000;
const INTERVAL = 30 * MIN;
const BASE = Math.floor((Date.now() - 30 * 3600_000) / MIN) * MIN;
const at = m => BASE + m * MIN;
const iso = ms => new Date(ms).toISOString();
const HARNESS = new URL("../../scripts/x-mutual-backup-bridge-sim.test.py", import.meta.url).pathname;

function setup({ owned, la, other985 = [], audit = false, busy = [], detect = false }) {
  const dir = mkdtempSync(join(tmpdir(), "xmb-bridge-"));
  const db = new DatabaseSync(":memory:");
  initXPipelineDb(db);
  initXOwnedReaderStateDb(db);
  for (const name of [...owned, ...la, ...other985]) upsertXPipelineAccount({ username: name, name, tags: [] }, db);
  // 香港自己的作者早已读过（生产里都有用户 ID 和检查点）。
  for (const name of owned) {
    db.prepare(`insert into x_owned_reader_state(username_key,username,user_id,bootstrap_from_at,covered_through_at,last_successful_check_at,status,updated_at)
      values(?,?,?,?,?,?,'complete',?)`).run(name, name, userId(name), iso(at(-48 * 60)), iso(at(-30)), iso(at(-30)), iso(at(-30)));
  }
  const env = { MONITOR985_ENABLED: "true", X_OWNED_READER_ENABLED: "true", X_OWNED_READER_USERNAMES: owned.join(","), X_OWNED_READER_INTERVAL_MS: String(INTERVAL),
    X_OWNED_READER_SESSION_DB: join(dir, "session.db"), X_OWNED_READER_COOLDOWN_FILE: join(dir, "cooldown.json"), X_MUTUAL_BACKUP_ENABLED: "true",
    ...(audit ? { X_985_AUDIT_ENABLED: "true" } : {}), ...(detect ? { X_985_DETECT_ENABLED: "true" } : {}) };
  const config = getXOwnedReaderConfig(env);
  const rounds = [];
  const bridgeRunner = async (task, _config, onEvent) => {
    const logPath = join(dir, `log-${rounds.length}.json`);
    const run = spawnSync("python3", ["-I", "-B", HARNESS, JSON.stringify({ busy, logPath })], { input: JSON.stringify(task), encoding: "utf8", maxBuffer: 32 << 20 });
    assert.equal(run.status, 0, run.stderr);
    const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    rounds.push({ task, events, log: JSON.parse(readFileSync(logPath, "utf8")) });
    for (const event of events) await onEvent(event);
  };
  const cycle = m => runXOwnedReaderCycle({ accounts: [...owned, ...la, ...other985], config, db, nowMs: at(m), clock: () => at(m), hostClock: () => ({ boot: "one", ms: at(m) }), bridgeRunner,
    auditEvidenceProvider: async () => ({ healthy: true, monitored: [...la, ...other985], tweetIds: [] }) });
  return { db, dir, rounds, cycle, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
function userId(name) {
  // 与模拟器一致：sha256 前 8 位十六进制 + 10^12。
  const hex = spawnSync("python3", ["-I", "-c", `import hashlib,sys;print(int(hashlib.sha256(sys.argv[1].lower().encode()).hexdigest()[:8],16))`, name], { encoding: "utf8" }).stdout.trim();
  return String(10 ** 12 + Number(hex));
}
function laSilent(db, la, receivedMs) {
  ensureLaTables(db);
  const status = { lastReadAt: null, lastReason: null, requests: 10, pause: null, outboxDepth: 0, intervalMs: INTERVAL, authors: la };
  db.prepare("insert or replace into x_reader_la_status (node,status_json,generated_at,received_at) values ('la-1',?,?,?)").run(JSON.stringify(status), iso(receivedMs), iso(receivedMs));
}
function connect985(db, m) {
  // 985 推流在线超过 10 分钟（对账只在推流稳定后做），心跳间隔 < 3 分钟。
  record985StreamState("connected", db, at(m - 15));
  for (let k = m - 13; k < m; k += 2) record985StreamState("heartbeat", db, at(k));
  record985StreamState("heartbeat", db, at(m) - 30_000);
}
const range = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const laOps = (round, la) => round.log.filter(([name]) => la.includes(name.toLowerCase()));

test("必须修 1：洛杉矶作者用独立 purpose，在真实 bridge 里排在香港主帖、回复、985 对账之后，只读主帖、每人最多 2 页；香港常规剩约 21 次时两轮内读完 10 位", async () => {
  const owned = range("own", 29), la = range("la", 10), other985 = ["m1"];
  const t = setup({ owned, la, other985, audit: true, busy: ["la3", "la7"] });
  try {
    laSilent(t.db, la, at(-96));
    const counts = [];
    for (const m of [0, 30]) {
      connect985(t.db, m);
      const r = await t.cycle(m);
      const round = t.rounds.at(-1);
      assert.equal(r.status, "live", `第 ${counts.length + 1} 轮香港不能被判暂停：${r.reason}`);
      assert.equal(getXOwnedReaderPause(t.db), null, "预算用在洛杉矶作者上也不能写香港暂停");
      assert.equal(round.events.filter(e => e.type === "paused").length, 0);
      const cover = round.task.accounts.filter(a => la.includes(a.username));
      assert.ok(cover.every(a => a.purpose === "cover"), "洛杉矶作者带 purpose=cover");
      // 顺序：洛杉矶作者的请求全部在香港和 985 对账的请求之后。
      const firstLa = round.log.findIndex(([name]) => la.includes(name.toLowerCase()));
      const lastOther = round.log.map(([name]) => !la.includes(name.toLowerCase())).lastIndexOf(true);
      if (firstLa >= 0) assert.ok(firstLa > lastOther, "洛杉矶作者排在最后");
      assert.ok(laOps(round, la).every(([, op]) => op === "UserByScreenName" || op === "UserTweets"), "洛杉矶作者只读主帖");
      for (const name of la) assert.ok(laOps(round, la).filter(([n, op]) => n === name && op === "UserTweets").length <= 2, "每人最多 2 页");
      assert.equal(round.log.length, round.events.at(-1).requests, "日志与 bridge 计数一致");
      const own = round.log.length - laOps(round, la).length;
      counts.push({ round: counts.length + 1, total: round.log.length, own, cover: laOps(round, la).length, laCompleted: r.laCoverCompleted, laIncomplete: r.laCoverIncomplete });
    }
    // 首轮回看：洛杉矶最后正常时刻（-96 分钟）往前 2 小时，不是 48 小时。
    const first = t.rounds[0].task.accounts.find(a => a.username === "la0");
    assert.equal(first.fromAt, iso(at(-96 - 120)));
    const done = new Set(t.db.prepare(`select username_key from x_owned_reader_state where username_key like 'la%' and status='complete'`).all().map(r => r.username_key));
    assert.deepEqual([...done].sort(), [...la].sort(), "两轮内 10 位都读完");
    console.log("PM98 实测请求数（香港 29 位 + 985 对账 1 位 + 洛杉矶 10 位，其中 2 位要翻 2 页）：" + JSON.stringify(counts));
    assert.ok(counts[0].own >= 59 && counts[0].own <= 61, "香港常规约 59 次（29 位主帖+回复，985 对账 1 位）");
  } finally { t.cleanup(); }
});

test("必须修 1：香港自己的作者把预算用到只剩几次时，洛杉矶作者读不完也不会让香港被判暂停（顺延下一轮）", async () => {
  const owned = range("own", 38), la = range("la", 2);
  const t = setup({ owned, la, busy: la });
  try {
    laSilent(t.db, la, at(-96));
    const r = await t.cycle(0);
    const round = t.rounds[0];
    assert.equal(round.log.length, 80, "预算用满");
    assert.equal(round.events.at(-1).reason, "request_budget_reached");
    assert.equal(round.events.filter(e => e.type === "paused").length, 0, "bridge 不发暂停");
    assert.equal(r.status, "live");
    assert.equal(r.completed, 38, "香港自己的作者全部读完");
    assert.equal(round.log.filter(([name, op]) => owned.includes(name) && op === "UserTweetsAndReplies").length, 38, "香港自己的回复一个不少（洛杉矶作者不插队）");
    assert.equal(getXOwnedReaderPause(t.db), null);
    assert.ok(r.laCoverIncomplete >= 1, "洛杉矶作者顺延");
    assert.ok(readHkCoversLa(t.db, "la-1"), "顶班仍在进行");
  } finally { t.cleanup(); }
});

test("必须修 2：X_985_AUDIT_ENABLED=true 且 985 对账候选里有洛杉矶作者时，任务不重复、真实 validate_task 通过、整轮照常", async () => {
  // 香港自有之外的作者只有洛杉矶的：修复前 985 对账必然抽到洛杉矶作者，与顶班重复。
  const owned = range("own", 3), la = range("la", 3);
  const t = setup({ owned, la, audit: true });
  try {
    laSilent(t.db, la, at(-96));
    connect985(t.db, 0);
    const r = await t.cycle(0);
    const round = t.rounds[0];
    assert.notDeepEqual(round.log[0]?.[0], "invalid_task", "真实 validate_task 不拒收");
    const names = round.task.accounts.map(a => a.username);
    assert.equal(new Set(names).size, names.length, "没有重复作者");
    assert.equal(r.status, "live", String(r.reason));
    assert.equal(r.completed, 3);
    assert.equal(r.laCoverCompleted, 3);
    assert.ok(round.task.accounts.filter(a => a.purpose === "audit").every(a => !la.includes(a.username)), "985 对账不再抽顶班中的洛杉矶作者");
  } finally { t.cleanup(); }
});

test("必须修 2：985 对账照常抽其他 985 作者，与顶班并存", async () => {
  const owned = range("own", 3), la = range("la", 3), other985 = ["m1"];
  const t = setup({ owned, la, other985, audit: true });
  try {
    laSilent(t.db, la, at(-96));
    connect985(t.db, 0);
    const r = await t.cycle(0);
    const round = t.rounds[0];
    assert.deepEqual(round.task.accounts.filter(a => a.purpose === "audit").map(a => a.username), ["m1"]);
    assert.equal(r.auditAttempted, 1);
    assert.equal(r.status, "live");
    assert.equal(r.laCoverCompleted, 3);
  } finally { t.cleanup(); }
});

// PM #107：打开 985 断线判断后，香港正在替洛杉矶的那一轮，接管门槛、人数和请求余额与关开关时逐项一致。
for (const n of [29, 36, 38]) for (const [phase, minutes] of [["985 刚断 4 分钟", 4], ["断了 30 分钟", 30], ["重连 5 分钟的观察期", -5]]) {
  test(`PM #107：香港 ${n} 位、${phase}，替洛杉矶的一轮不受判断开关影响`, async () => {
    const owned = range("own", n), la = range("la", 10), other985 = range("m", 4);
    const seen = [];
    for (const detect of [false, true]) {
      const t = setup({ owned, la, other985, detect });
      try {
        laSilent(t.db, la, at(-96));
        let now = at(-60);
        const d = create985Monitor(t.db, { clock: () => ({ boot: "one", ms: now }) });
        const both = state => { record985StreamState(state, t.db, now); d[{ heartbeat: "bytes", connected: "ready", disconnected: "lost" }[state]](); };
        const down = minutes > 0 ? -minutes : -20, up = minutes > 0 ? Infinity : minutes;
        both("connected");
        for (let m = -59; m <= 0; m += 1) { now = at(m); if (m === down) both("disconnected"); else if (m === up) both("connected"); else if (m < down || m > up) both("heartbeat"); d.tick(); }
        const r = await t.cycle(0), round = t.rounds[0];
        const count = purpose => round.task.accounts.filter(a => (a.purpose ?? "own") === purpose).length;
        seen.push({ status: r.status, accounts: round.task.accounts.map(a => [a.username, a.purpose ?? null]), log: round.log, cover: r.laCoverCompleted, takeover: r.failoverAttempted, active: r.failoverActive, own: count("own"), requests: r.requests });
      } finally { t.cleanup(); }
    }
    // After half an hour the previous rule takes over as well, and always did use up places.
    if (minutes !== 30) assert.ok(seen[0].cover > 0 && seen[0].takeover === 0);
    assert.deepEqual(seen[1], seen[0]);
  });
}

test("PM #107：洛杉矶正常时，985 断 4 分钟就能在原定轮次接管，人数仍是 4 位", async () => {
  const owned = range("own", 5), la = range("la", 3), other985 = range("m", 2);
  const t = setup({ owned, la, other985, detect: true });
  try {
    laSilent(t.db, la, at(-10));
    let now = at(-30);
    const d = create985Monitor(t.db, { clock: () => ({ boot: "one", ms: now }) });
    record985StreamState("connected", t.db, now); d.ready();
    for (let m = -29; m <= 0; m += 1) { now = at(m); if (m === -4) { record985StreamState("disconnected", t.db, now); d.lost(); } else if (m < -4) { record985StreamState("heartbeat", t.db, now); d.bytes(); } d.tick(); }
    const r = await t.cycle(0);
    assert.equal(r.laCoverActive, false); assert.equal(r.failoverActive, true); assert.equal(r.failoverAttempted, 4);
  } finally { t.cleanup(); }
});
