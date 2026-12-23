// PM #100 round 2: the 12-22 release order at Hong Kong's real 30-minute interval still passes the tightened gate.
// A real worker process runs one round with a simulated bridge (no X), is restarted like a deploy, and the gate reads
// the real coverage snapshot. Cases: last round live, last round only hit the request budget (36 of 37 read, as on
// 12-23 06:22 UTC), one long-unavailable author, first deploy from the old code, and a stop left at restart.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getXOwnedReaderConfig } from "../src/lib/x-owned-reader-config.ts";
import { runXOwnedReaderCycle } from "../src/lib/x-owned-reader-cycle.ts";
import { initXPipelineDb } from "../src/lib/x-pipeline-store.ts";
import { getXAccountCoverageSnapshot } from "../src/lib/x-owned-reader-state.ts";
import { evaluateOwnedReaderReadiness } from "./owned-reader-readiness.mjs";

const INTERVAL = 1_800_000;
const NAMES = Array.from({ length: 37 }, (_, index) => `author${String(index + 1).padStart(2, "0")}`);
const script = resolve("scripts/x-owned-reader-worker.mjs");
const directory = await mkdtemp(join(tmpdir(), "owned-release30-test-"));
const bridgeLog = join(directory, "bridge-calls.log");
const bridge = join(directory, "bridge.mjs");
// Simulated bridge: answers the task like the real one would, without any network access.
await writeFile(bridge, `import { appendFileSync } from "node:fs";
let input = ""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(bridgeLog)}, "call\\n");
  const task = JSON.parse(input); const mode = process.env.FAKE_BRIDGE_MODE || "live";
  const emit = event => console.log(JSON.stringify({ version: 1, runId: task.runId, ...event }));
  const accounts = task.accounts; const done = mode === "budget" ? accounts.slice(0, -1) : accounts;
  for (const [index, account] of done.entries()) {
    const userId = String(1000 + Number(account.username.replace(/\\D/g, "")));
    const common = { type: "account_complete", username: account.username, userId, throughAt: account.throughAt, checkedAt: new Date().toISOString(), quarantined: 0, coverageKind: "posts-and-quotes", subscriberContentExcluded: 0, subscriberExcludedTweetIds: [] };
    if (mode === "unavailable" && index === 0) emit({ ...common, complete: false, reason: "account_unavailable", unavailableReason: "suspended", pages: 1, accepted: 0, replyCoverageComplete: false, replyReason: "account_unavailable" });
    else emit({ ...common, complete: true, reason: null, pages: 1, accepted: 0, replyCoverageComplete: true, replyReason: null });
  }
  if (mode === "budget") emit({ type: "paused", reason: "request_budget_reached", nextRetryAt: null });
  emit({ type: "cycle_complete", requests: done.length + (mode === "budget" ? 1 : 0) });
});
`);
const bridgeCalls = async () => { try { return (await readFile(bridgeLog, "utf8")).split("\n").filter(Boolean).length; } catch { return 0; } };
const env = (dbPath, mode = "live") => ({
  ...process.env, FAKE_BRIDGE_MODE: mode,
  X_OWNED_READER_ENABLED: "true", X_OWNED_READER_INTERVAL_MS: String(INTERVAL), X_OWNED_READER_ACTIVITY_TIERS: "true",
  X_OWNED_READER_PYTHON: process.execPath, X_OWNED_READER_BRIDGE_PATH: bridge,
  X_OWNED_READER_SESSION_DB: join(directory, "session.db"), X_OWNED_READER_COOLDOWN_FILE: join(directory, "cooldown.json"),
  X_OWNED_READER_USERNAMES: NAMES.join(","), TWITTER_WATCH_USERNAMES: NAMES.join(","), X_985_AUDIT_ENABLED: "false", X_985_FAILOVER_ENABLED: "false",
  X_MUTUAL_BACKUP_ENABLED: "false", MONITOR985_ENABLED: "false", X_PIPELINE_DB: dbPath, SIGNAL_HUB_RUNTIME_DIR: join(directory, "runtime"),
});
function runWorker(dbPath, mode, until, timeoutMs = 15000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", script], { cwd: directory, env: env(dbPath, mode), stdio: ["ignore", "pipe", "pipe"] });
    const events = []; let buffer = ""; let finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(timer); child.kill("SIGTERM"); };
    const timer = setTimeout(finish, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk; let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try { events.push(JSON.parse(line)); } catch { /* not a log line */ }
        if (until(events)) finish();
      }
    });
    child.on("error", reject);
    child.on("close", () => { clearTimeout(timer); resolvePromise(events); });
  });
}
const cycles = events => events.filter(event => event.event === "x_owned_reader_cycle" && event.status !== "skipped");
const scheduled = events => events.some(event => event.event === "x_owned_reader_schedule");
const roundThenScheduled = events => cycles(events).length > 0 && scheduled(events);

// Deploy: restart the worker, then evaluate the gate the way scripts/check-deployment.mjs does.
async function deploy(dbPath, mode) {
  await new Promise(done => setTimeout(done, 20));
  const activatedAt = new Date().toISOString();
  const before = await bridgeCalls();
  const events = await runWorker(dbPath, mode, scheduled);
  assert.equal(cycles(events).length, 0, "the restart does not start a round");
  assert.equal(await bridgeCalls(), before, "the restart sends no request");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const snapshot = getXAccountCoverageSnapshot(NAMES, db, env(dbPath));
  db.close();
  return { events, readiness: evaluateOwnedReaderReadiness(snapshot, activatedAt) };
}

try {
  // 1. Last round live: scheduled_wait, and the saved record (not the author attempts) is what the restart reads.
  {
    const dbPath = join(directory, "live.sqlite");
    const first = await runWorker(dbPath, "live", roundThenScheduled);
    assert.equal(cycles(first)[0].status, "live");
    assert.equal(cycles(first)[0].completed, 37);
    const { events, readiness } = await deploy(dbPath, "live");
    assert.deepEqual([readiness.ready, readiness.reason], [true, "scheduled_wait"], JSON.stringify(readiness));
    assert.equal(events.find(event => event.event === "x_owned_reader_schedule_restored").source, "saved", "a normal restart reads the saved start");
  }
  // 2. Last round only used up its request budget (36 of 37): the gate still passes (budget pause or scheduled wait).
  {
    const dbPath = join(directory, "budget.sqlite");
    const first = await runWorker(dbPath, "budget", roundThenScheduled);
    assert.deepEqual([cycles(first)[0].status, cycles(first)[0].reason, cycles(first)[0].completed], ["paused", "request_budget_reached", 36]);
    const { readiness } = await deploy(dbPath, "budget");
    assert.equal(readiness.ready, true, JSON.stringify(readiness));
    assert.equal(readiness.fatal, false);
  }
  // 3. One author long unavailable: left out of the sample, the rest pass.
  {
    const dbPath = join(directory, "unavailable.sqlite");
    const first = await runWorker(dbPath, "unavailable", roundThenScheduled);
    assert.deepEqual([cycles(first)[0].completed, cycles(first)[0].unavailable], [36, 1]);
    const { readiness } = await deploy(dbPath, "unavailable");
    assert.deepEqual([readiness.ready, readiness.reason], [true, "scheduled_wait"], JSON.stringify(readiness));
    assert.ok(readiness.warnings.includes("unavailable:author01"));
  }
  // 4. First deploy from the old code: no schedule table yet; the last round is read from the author attempts and health row.
  {
    const dbPath = join(directory, "old-code.sqlite");
    const db = new DatabaseSync(dbPath); initXPipelineDb(db);
    const config = getXOwnedReaderConfig(env(dbPath));
    const startedMs = Date.now() - 2.5 * 60_000;
    const result = await runXOwnedReaderCycle({ accounts: NAMES, config, db, nowMs: startedMs, auditEvidenceProvider: async () => ({ healthy: false, monitored: [], tweetIds: [] }), bridgeRunner: async (task, _config, onEvent) => {
      for (const account of task.accounts) await onEvent({ version: 1, runId: task.runId, type: "account_complete", username: account.username, userId: String(1000 + Number(account.username.replace(/\D/g, ""))), complete: true, throughAt: account.throughAt, checkedAt: new Date().toISOString(), pages: 1, accepted: 0, quarantined: 0, reason: null, coverageKind: "posts-and-quotes", replyCoverageComplete: true, replyReason: null, subscriberContentExcluded: 0, subscriberExcludedTweetIds: [] });
      await onEvent({ version: 1, runId: task.runId, type: "cycle_complete", requests: task.accounts.length });
    } });
    assert.equal(result.status, "live");
    assert.equal(db.prepare("select 1 from sqlite_master where name='x_owned_reader_schedule'").get(), undefined);
    db.close();
    const { events, readiness } = await deploy(dbPath, "live");
    assert.equal(events.find(event => event.event === "x_owned_reader_schedule_restored").source, "derived");
    assert.deepEqual([readiness.ready, readiness.reason], [true, "scheduled_wait"], JSON.stringify(readiness));
  }
  // 5. A login challenge (403) was recorded before the restart: run the no-request paused round at once, as before.
  {
    const dbPath = join(directory, "stopped.sqlite");
    await runWorker(dbPath, "live", roundThenScheduled);
    const db = new DatabaseSync(dbPath);
    db.prepare("insert into x_owned_reader_control(id,paused,reason,next_retry_at,updated_at) values(1,1,'login_or_access_challenge',null,?) on conflict(id) do update set paused=1,reason=excluded.reason,next_retry_at=null").run(new Date().toISOString());
    db.close();
    const before = await bridgeCalls();
    const events = await runWorker(dbPath, "live", events => cycles(events).length > 0);
    assert.deepEqual([cycles(events)[0]?.status, cycles(events)[0]?.reason], ["paused", "login_or_access_challenge"], "the stop is reported right after the restart");
    assert.equal(await bridgeCalls(), before, "and still without a request");
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
console.log("Owned reader release (30 min): live, request-budget and unavailable-author releases pass the gate; first deploy from old code passes; a stop at restart is reported at once without requests.");
