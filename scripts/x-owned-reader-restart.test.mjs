// PM #100: a restarted owned-reader worker keeps the previous start-to-start schedule.
// Everything is simulated: the "bridge" is a local Node script that only records that it ran.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initXPipelineDb, setXPipelineHealth } from "../src/lib/x-pipeline-store.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb } from "../src/lib/x-owned-reader-state.ts";
import { evaluateOwnedReaderReadiness } from "./owned-reader-readiness.mjs";
import { createXOwnedReaderScheduler } from "./x-owned-reader-worker.mjs";

const INTERVAL = 960000;

// Scheduler unit: a restored start delays the first round; persistence hooks see every start and finish.
{
  let now = 1_000_000; const starts = []; const finishes = [];
  const scheduler = createXOwnedReaderScheduler({ intervalMs: INTERVAL, now: () => now, lastStartedAt: now - 60_000,
    onStart: at => starts.push(at), onFinish: (at, result) => finishes.push([at, result]), runCycle: async startedMs => { starts.push(["cycle", startedMs]); throw new Error("boom"); } });
  assert.equal(scheduler.delayUntilNextStart(), INTERVAL - 60_000);
  assert.equal(scheduler.waitReason(), "not_due");
  assert.equal((await scheduler.run()).reason, "not_due");
  assert.deepEqual(starts, [], "a skipped run records nothing");
  now += INTERVAL;
  await assert.rejects(scheduler.run());
  assert.deepEqual(starts, [now, ["cycle", now]], "the round receives its own start time");
  assert.deepEqual(finishes, [[now, null]], "a round that throws is recorded as finished without a result");
  assert.equal(scheduler.delayUntilNextStart(), INTERVAL);
}
const script = resolve("scripts/x-owned-reader-worker.mjs");
const directory = await mkdtemp(join(tmpdir(), "owned-restart-test-"));
const bridgeLog = join(directory, "bridge-calls.log");
const bridge = join(directory, "bridge.mjs");
// Counts bridge launches (each launch is where real X requests would happen) and fails without output.
await writeFile(bridge, `import { appendFileSync } from "node:fs";appendFileSync(${JSON.stringify(bridgeLog)},"call\\n");process.exit(3);`);

async function bridgeCalls() {
  try { return (await readFile(bridgeLog, "utf8")).split("\n").filter(Boolean).length; } catch { return 0; }
}

function env(dbPath) {
  return {
    ...process.env,
    X_OWNED_READER_ENABLED: "true", X_OWNED_READER_INTERVAL_MS: String(INTERVAL), X_OWNED_READER_ACTIVITY_TIERS: "true",
    X_OWNED_READER_PYTHON: process.execPath, X_OWNED_READER_BRIDGE_PATH: bridge,
    X_OWNED_READER_SESSION_DB: join(directory, "session.db"), X_OWNED_READER_COOLDOWN_FILE: join(directory, "cooldown.json"),
    X_OWNED_READER_USERNAMES: "alice", TWITTER_WATCH_USERNAMES: "alice", X_985_AUDIT_ENABLED: "false", X_985_FAILOVER_ENABLED: "false", X_MUTUAL_BACKUP_ENABLED: "false",
    MONITOR985_ENABLED: "false", X_PIPELINE_DB: dbPath, SIGNAL_HUB_RUNTIME_DIR: join(directory, "runtime"),
  };
}

// Runs the worker until `until(events)` holds or the time runs out, then stops it.
function runWorker(dbPath, args = [], { until = () => false, timeoutMs = 4000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", script, ...args], { cwd: directory, env: env(dbPath), stdio: ["ignore", "pipe", "pipe"] });
    const events = []; let buffer = ""; let stderr = ""; let finished = false;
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
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => { clearTimeout(timer); resolvePromise({ events, code, stderr }); });
  });
}
const cycleRan = events => events.some(event => event.event === "x_owned_reader_cycle" && event.status !== "skipped");
const waiting = events => events.find(event => event.event === "x_owned_reader_schedule");

function seedState(dbPath, lastAttemptAt, status = "complete") {
  const db = new DatabaseSync(dbPath); initXPipelineDb(db); initXOwnedReaderStateDb(db);
  db.prepare("insert into x_owned_reader_state(username_key,username,last_attempt_at,last_successful_check_at,status,updated_at) values('alice','alice',?,?,?,?)")
    .run(lastAttemptAt, lastAttemptAt, status, lastAttemptAt);
  db.close();
}

try {
  // 1. Restart two minutes after the previous round started (the 12-22 rate-limit case): wait, do not read.
  {
    const dbPath = join(directory, "recent.sqlite");
    seedState(dbPath, new Date(Date.now() - 2 * 60_000).toISOString());
    const before = await bridgeCalls();
    const run = await runWorker(dbPath, [], { until: events => cycleRan(events) || Boolean(waiting(events)) });
    assert.equal(cycleRan(run.events), false, "a restart inside the interval must not start a round");
    assert.equal(await bridgeCalls(), before, "no bridge launch, so no X request");
    const wait = waiting(run.events);
    assert.ok(wait, "the worker logs that it waits for the next scheduled start");
    assert.equal(wait.reason, "not_due");
    assert.ok(wait.delayMs > INTERVAL - 2 * 60_000 - 10_000 && wait.delayMs <= INTERVAL - 2 * 60_000 + 1000, `waits until the old start plus the interval (${wait.delayMs})`);
  }

  // 2. A round cut off by the restart (authors left "connecting") still counts as started.
  {
    const dbPath = join(directory, "interrupted.sqlite");
    seedState(dbPath, new Date(Date.now() - 30_000).toISOString(), "connecting");
    const before = await bridgeCalls();
    const run = await runWorker(dbPath, [], { until: events => cycleRan(events) || Boolean(waiting(events)) });
    assert.equal(cycleRan(run.events), false, "an interrupted round is not re-run right away");
    assert.equal(await bridgeCalls(), before);
  }

  // 3. The previous start is older than the interval: run at once, as before.
  {
    const dbPath = join(directory, "overdue.sqlite");
    seedState(dbPath, new Date(Date.now() - INTERVAL - 60_000).toISOString());
    const run = await runWorker(dbPath, [], { until: cycleRan });
    assert.equal(cycleRan(run.events), true, "an overdue schedule starts immediately");
  }

  // 4. First install (empty database): run at once; then a crash-restart loop must not re-run immediately.
  {
    const dbPath = join(directory, "fresh.sqlite");
    const first = await runWorker(dbPath, [], { until: cycleRan });
    assert.equal(cycleRan(first.events), true, "a first install with no state runs at once");
    const calls = await bridgeCalls();
    for (let restart = 0; restart < 2; restart++) {
      const again = await runWorker(dbPath, [], { until: events => cycleRan(events) || Boolean(waiting(events)) });
      assert.equal(cycleRan(again.events), false, `restart ${restart + 1} after a crash waits for the schedule`);
    }
    assert.equal(await bridgeCalls(), calls, "repeated restarts add no bridge launches");
  }

  // 5. A previous start recorded in the future (clock moved back or bad data): wait one interval, never forever.
  {
    const dbPath = join(directory, "future.sqlite");
    seedState(dbPath, new Date(Date.now() + 24 * 60 * 60_000).toISOString());
    const run = await runWorker(dbPath, [], { until: events => cycleRan(events) || Boolean(waiting(events)) });
    assert.equal(cycleRan(run.events), false, "a future start does not trigger an immediate round");
    const wait = waiting(run.events);
    assert.ok(wait && wait.delayMs <= INTERVAL + 1000 && wait.delayMs >= INTERVAL - 10_000, `waits at most one interval (${wait?.delayMs})`);
  }

  // 6. --once is unchanged: it runs one round immediately even inside the interval, then exits.
  {
    const dbPath = join(directory, "once.sqlite");
    seedState(dbPath, new Date(Date.now() - 60_000).toISOString());
    const run = await runWorker(dbPath, ["--once"], { timeoutMs: 15000 });
    assert.equal(cycleRan(run.events), true, "--once ignores the saved schedule");
    assert.equal(run.events.filter(event => event.event === "x_owned_reader_cycle").length, 1, "--once runs exactly one round");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(db.prepare("select 1 from sqlite_master where name='x_owned_reader_schedule'").get(), undefined, "--once keeps no schedule");
    db.close();
  }

  // 7. Deploy readiness reads the restarted worker's wait through the real coverage snapshot.
  {
    const dbPath = join(directory, "deploy.sqlite");
    seedState(dbPath, new Date(Date.now() - 3 * 60_000).toISOString());
    // Every round writes its result to the owned-reader health row; the restore reads the last one from there.
    const seeded = new DatabaseSync(dbPath); setXPipelineHealth({ scope: "owned-reader", status: "live", detail: "1/1 posts-and-quotes checks complete; 0 feed items committed" }, seeded); seeded.close();
    const activatedAt = new Date(Date.now() - 1000).toISOString();
    const run = await runWorker(dbPath, [], { until: events => cycleRan(events) || Boolean(waiting(events)) });
    assert.equal(cycleRan(run.events), false);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const snapshot = getXAccountCoverageSnapshot(["alice"], db, env(dbPath));
    db.close();
    assert.equal(snapshot.accounts[0].route, "owned-reader");
    assert.ok(Date.parse(snapshot.schedule.processStartedAt) >= Date.parse(activatedAt));
    assert.ok(Date.parse(snapshot.schedule.nextStartAt) > Date.now());
    const readiness = evaluateOwnedReaderReadiness(snapshot, activatedAt);
    assert.equal(readiness.reason, "scheduled_wait", JSON.stringify(readiness));
    assert.equal(readiness.ready, true);
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
console.log("Owned worker restart: resumes the saved schedule, interrupted rounds count, first install and overdue run at once, crash loops and future timestamps wait at most one interval, --once unchanged.");
