import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { claimSummaryRefresh, endSummaryRefresh, holdSummaryRefresh, renewSummaryRefresh, SUMMARY_REFRESH_GAP_MS } from "./summary-refresh-lease.ts";
import { getAlphaSummaryForDisplay, getOrCreateAlphaSummary } from "./alpha-summary.ts";
import { prewarmAlphaSummaryCaches } from "./alpha-summary-prewarm.ts";
import { openTelegramPipelineDb, upsertTelegramPipelineChannel, upsertTelegramPipelineMessage } from "./telegram-pipeline-store.ts";
import { openXPipelineDb } from "./x-pipeline-store.ts";

// Web slots and the prewarm worker are separate processes: this file starts itself again as one of them.
const role = process.argv[2];
if (role) {
  const extra = role === "force" ? { force: true } : {};
  const snapshot = role === "display"
    ? await new Promise((resolve, reject) => {
      let task;
      getAlphaSummaryForDisplay({ env: process.env, schedule: (run) => { task = run; } })
        .then(async (value) => { await task?.(); resolve(value); }, reject);
    })
    : role === "prewarm" ? (await prewarmAlphaSummaryCaches({ env: process.env, scopes: ["12h"] }))[0]
    : await getOrCreateAlphaSummary({ env: process.env, ...extra });
  console.log(JSON.stringify({ status: snapshot.status, headline: snapshot.summary?.headline, refreshing: snapshot.refreshing }));
  process.exit(0);
}

const directory = mkdtempSync(join(tmpdir(), "summary-lease-"));
let calls = 0;
let delayMs = 0;
let onCall = () => {};
const server = http.createServer((request, response) => {
  calls += 1;
  const headline = `call ${calls}`;
  request.resume();
  onCall();
  setTimeout(() => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ headline, stocks: [], crypto: [],
      events: [{ title: "Release", change: "Announced", whyTrack: "Observable", evidenceType: "reported",
        watch: ["Results"], invalidate: ["Withdrawn"], sourceIds: ["telegram:100:1"] }] }) } }] }));
  }, delayMs).unref();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const env = {
  AI_SUMMARY_API_KEY: "fixture-key", AI_SUMMARY_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AI_SUMMARY_MODEL: "fixture-model",
  SIGNAL_SUMMARY_DB: join(directory, "summaries.sqlite"),
  TELEGRAM_PIPELINE_DB: join(directory, "telegram.sqlite"),
  X_PIPELINE_DB: join(directory, "x.sqlite"),
};
const children = new Set();
const start = (name) => {
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", "--experimental-transform-types", fileURLToPath(import.meta.url), name],
    { env: { PATH: process.env.PATH, HOME: directory, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  children.add(child);
  let out = "";
  child.stdout.on("data", (data) => { out += data; });
  child.result = new Promise((resolve) => child.on("close", () => { children.delete(child); resolve(out.trim() ? JSON.parse(out.trim().split("\n").at(-1)) : null); }));
  return child;
};
const sql = (query, ...values) => {
  const db = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  db.exec("pragma busy_timeout = 5000");
  try { return db.prepare(query).run(...values); } finally { db.close(); }
};
let messageId = 0;
const addMessage = () => {
  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  messageId += 1;
  upsertTelegramPipelineMessage({ channelRef: "r", channelTitle: "Research", channelUsername: "research", channelId: "100",
    channelLink: "https://t.me/research", channelAvatar: null, messageId, messageUrl: `https://t.me/research/${messageId}`,
    text: `Project ${messageId} announces a protocol release with documented testing milestones.`,
    createdAt: new Date(Date.now() - 30 * 60_000).toISOString(), views: 0, forwards: 0, origin: "realtime", media: null }, telegram);
  telegram.close();
};
/** The stored summary is `minutes` old, there is new input, and the last run is long over. */
const due = (minutes) => {
  addMessage();
  sql("update alpha_summary_cache set generated_at = ?", new Date(Date.now() - minutes * 60_000).toISOString());
  sql("delete from alpha_summary_refresh_leases");
};
const nextCall = () => new Promise((resolve) => { onCall = () => { onCall = () => {}; resolve(); }; });
const warn = console.warn;

try {
  { // The table itself.
    const a = new DatabaseSync(join(directory, "lease.sqlite"));
    const b = new DatabaseSync(join(directory, "lease.sqlite"));
    a.exec("pragma journal_mode = wal");
    const now = Date.now();
    const first = claimSummaryRefresh(a, "k", { now, gap: true });
    assert.equal(first.state, "claimed");
    assert.equal(claimSummaryRefresh(b, "k", { now, gap: true }).state, "running");
    assert.equal(claimSummaryRefresh(b, "other", { now, gap: true }).state, "claimed");
    endSummaryRefresh(b, "k", "somebody else");
    assert.equal(claimSummaryRefresh(b, "k", { now, gap: true }).state, "running", "only the owner ends a lease");
    endSummaryRefresh(a, "k", first.owner);
    assert.equal(claimSummaryRefresh(b, "k", { now: now + SUMMARY_REFRESH_GAP_MS - 1, gap: true }).state, "recent");
    const second = claimSummaryRefresh(b, "k", { now: now + SUMMARY_REFRESH_GAP_MS, gap: true });
    assert.equal(second.state, "claimed");
    const forced = claimSummaryRefresh(a, "k", { now, gap: true, force: true });
    assert.equal(forced.state, "claimed", "force takes a running lease");
    assert.equal(renewSummaryRefresh(b, "k", second.owner), false);
    assert.equal(renewSummaryRefresh(a, "k", forced.owner), true);
    // Killed process: nobody renews, the lease runs out.
    a.prepare("update alpha_summary_refresh_leases set expires_at = ?").run(Date.now() - 1);
    assert.equal(claimSummaryRefresh(b, "k", { now, gap: false }).state, "claimed");
    // A generation of ten minutes keeps its lease all the way and gives it back at the end, also when it fails.
    mock.timers.enable({ apis: ["setInterval", "Date"], now });
    try {
      const long = claimSummaryRefresh(a, "long", { now, gap: false });
      let fail;
      const run = holdSummaryRefresh(a, "long", long.owner, () => new Promise((_, reject) => { fail = reject; }));
      for (let i = 0; i < 60; i += 1) {
        mock.timers.tick(10_000);
        assert.equal(claimSummaryRefresh(b, "long", { now: Date.now(), gap: false }).state, "running");
      }
      fail(new Error("fixture"));
      await assert.rejects(run, /fixture/);
      assert.equal(claimSummaryRefresh(b, "long", { now: Date.now(), gap: false }).state, "claimed");
    } finally { mock.timers.reset(); }
    // Locked database: no exception and no long wait.
    b.prepare("update alpha_summary_refresh_leases set expires_at = 0, started_at = 0").run();
    b.exec("begin immediate");
    console.warn = () => {};
    const waited = performance.now();
    assert.equal(claimSummaryRefresh(a, "k", { now, gap: true }).state, "unavailable");
    assert.ok(performance.now() - waited < 2000);
    console.warn = warn;
    b.exec("rollback");
    a.close(); b.close();
  }

  const telegram = openTelegramPipelineDb(env.TELEGRAM_PIPELINE_DB);
  upsertTelegramPipelineChannel({ ref: "r", title: "Research", username: "research", channelId: "100", link: "https://t.me/research", avatar: null, avatarUpdatedAt: null }, telegram);
  telegram.close();
  addMessage();
  openXPipelineDb(env.X_PIPELINE_DB).close();

  // Nothing stored: both slots and the worker have to wait, and share one call.
  delayMs = 2500;
  const cold = await Promise.all(["display", "display", "prewarm"].map((name) => start(name).result));
  assert.equal(calls, 1);
  assert.deepEqual(cold.map((result) => ["generated", "cached"].includes(result.status)), [true, true, true]);

  // Due: pages answer with the stored version, one process generates.
  due(200);
  const warm = await Promise.all(["display", "display", "prewarm"].map((name) => start(name).result));
  assert.equal(calls, 2);
  for (const page of warm.slice(0, 2)) assert.ok(page.headline === "call 1" || page.headline === "call 2");

  // The worker is generating: a page shows the stored version, says so, and starts nothing.
  due(200);
  let reached = nextCall();
  let worker = start("prewarm");
  await reached;
  const during = await getAlphaSummaryForDisplay({ env, schedule: () => assert.fail("already running elsewhere") });
  assert.equal(during.summary.headline, "call 2");
  assert.equal(during.refreshing, true);
  // force still generates directly.
  assert.equal((await start("force").result).headline, "call 4");
  await worker.result;
  assert.equal(calls, 4);

  // Restart inside the gap with a summary that is never fresh (written by a fallback model): no new call.
  addMessage();
  sql("update alpha_summary_cache set model = 'fallback-model'");
  for (const name of ["display", "prewarm"]) await start(name).result;
  const quiet = await getAlphaSummaryForDisplay({ env, schedule: () => assert.fail("inside the gap") });
  assert.equal(calls, 4);
  assert.equal(quiet.refreshing, undefined, "nothing is under way, so the page need not look again");
  sql("update alpha_summary_refresh_leases set started_at = started_at - ?", SUMMARY_REFRESH_GAP_MS);
  await start("display").result;
  assert.equal(calls, 5, "after the gap one more call");

  // The generating process is killed: its lease runs out and somebody else takes over.
  due(400); // too old to show, so a reader has to wait
  delayMs = 60_000;
  reached = nextCall();
  worker = start("prewarm");
  await reached;
  worker.kill("SIGKILL");
  await worker.result;
  delayMs = 0;
  const reader = getOrCreateAlphaSummary({ env });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(calls, 6, "the lease of the killed process still counts");
  sql("update alpha_summary_refresh_leases set expires_at = ?", Date.now() - 1);
  assert.equal((await reader).summary.headline, "call 7");

  // Building the index meets a write lock: the read works, and the next open builds it.
  sql("drop index alpha_summary_cache_updated_at_idx");
  const lock = new DatabaseSync(env.SIGNAL_SUMMARY_DB);
  const indexed = () => Boolean(lock.prepare("select 1 from sqlite_master where name = 'alpha_summary_cache_updated_at_idx'").get());
  lock.exec("begin immediate");
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  const locked = await getAlphaSummaryForDisplay({ env, schedule: () => assert.fail("fresh") });
  assert.equal(locked.summary.headline, "call 7");
  assert.match(warnings.join(), /index not built yet database is locked/i);
  assert.equal(indexed(), false);
  // Due while locked: still the stored version, no model call.
  lock.exec("rollback");
  due(200);
  lock.exec("begin immediate");
  const lockedDue = await getAlphaSummaryForDisplay({ env, schedule: () => assert.fail("no lease, no generation") });
  assert.equal(lockedDue.summary.headline, "call 7");
  assert.equal(calls, 7);
  lock.exec("rollback");
  console.warn = warn;
  await getAlphaSummaryForDisplay({ env, schedule: () => {} });
  assert.equal(indexed(), true, "the next open after the lock builds the index");
  lock.close();
} finally {
  console.warn = warn;
  for (const child of children) child.kill("SIGKILL");
  server.closeAllConnections();
  server.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log("ok - summary refresh lease");
