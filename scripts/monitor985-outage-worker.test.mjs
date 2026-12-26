// PM #107: runs the real worker process against a local stand-in for 985.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./monitor985-worker.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "signal-hub-985-"));
mkdirSync(join(dir, ".signal-hub"));
writeFileSync(join(dir, ".signal-hub", "runtime-config.json"), JSON.stringify({ twitterAccounts: [{ ref: "alice", tags: [] }] }));
const dbPath = join(dir, "x.sqlite"), offPath = join(dir, "off.sqlite");

let rest = [], restMode = "ok", streamMode = "ok", opened = 0, restCount = 0, restActive = 0, restMost = 0;
const streams = new Set();
const server = createServer((request, response) => {
  if (request.url.startsWith("/api/twitter-live-events")) {
    if (restMode === "hang") return;
    restCount += 1; restActive += 1; restMost = Math.max(restMost, restActive);
    // The page is what 985 had when it was asked.
    const page = JSON.stringify({ events: rest });
    setTimeout(() => { restActive -= 1; response.setHeader("content-type", "application/json"); response.end(page); }, restMode === "slow" ? 1500 : 0);
  } else {
    if (streamMode === "hang") return;
    opened += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: ready\ndata: {}\n\n");
    streams.add(response); response.on("close", () => streams.delete(response));
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

const children = new Set();
function start(extra = {}) {
  const logs = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", worker], { cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, SIGNAL_HUB_RUNTIME_DIR: dir, X_PIPELINE_DB: dbPath, MONITOR985_ENABLED: "true", X_985_DETECT_ENABLED: "true", TWITTER_TRANSLATE_ENABLED: "false",
      MONITOR985_BASE_URL: `http://127.0.0.1:${server.address().port}`, MONITOR985_RECONNECT_MS: "200", MONITOR985_CATCHUP_INTERVAL_MS: "600000", ...extra } });
  children.add(child);
  child.stdout.on("data", chunk => logs.push(...String(chunk).split("\n").filter(Boolean)));
  child.stderr.on("data", chunk => logs.push(String(chunk)));
  const exited = new Promise(resolve => child.on("exit", code => { children.delete(child); resolve(code); }));
  return { child, logs, exited };
}
async function until(check, what, { logs }) {
  for (let i = 0; i < 200; i += 1) {
    try { const value = check(); if (value) return value; } catch { /* not there yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`${what}\n${logs.slice(-15).join("\n")}`);
}
const read = (sql, args = [], path = dbPath) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
const state = () => JSON.parse(read("select detail from x_health where scope='985-outage'")[0].detail);
const event = n => ({ eventType: "NEW_TWEET", twAccount: "alice", createdAt: new Date().toISOString(),
  content: { id: String((BigInt(Date.now()) - 1288834974657n << 22n) + BigInt(n)), userScreenName: "alice", text: `Post number ${n}`, createdAt: new Date().toISOString() } });
const send = item => { for (const stream of streams) stream.write(`event: twitter\ndata: ${JSON.stringify({ event: item })}\n\n`); };
const inFeed = (item, path) => read("select 1 from x_feed where id=?", [item.content.id], path).length;
const connected = () => streams.size === 1 && state().upSince !== null && state().downFrom === null;

try {
  const first = start();
  await until(connected, "connects", first);
  const post = event(1); send(post);
  await until(() => inFeed(post), "stores from the stream", first);
  // A message that cannot be used costs neither the connection nor the next post; the page is fetched again.
  const late = event(2); rest = [late];
  for (const stream of streams) stream.write("event: twitter\ndata: {broken\n\n");
  await until(() => inFeed(late), "fetches the page after a failed message", first);
  assert.equal(opened, 1);
  // 985 closes the stream while its page hangs: the connection does not wait for the page.
  restMode = "hang"; for (const stream of streams) stream.end();
  await until(() => opened === 2 && connected(), "reconnects", first);
  const again = event(3); send(again); await until(() => inFeed(again), "reads on", first);

  first.child.kill("SIGKILL"); await first.exited;
  assert.notEqual(state().upSince, null, "a killed process leaves its last state behind");
  restMode = "ok"; rest = [];
  const second = start();
  await until(() => opened === 3 && connected() && state().downs.length > 0, "restarts", second);
  assert.equal(state().outage, null, "a quick restart is no outage");

  // Another process holds the database for 12 s, and the stream breaks meanwhile. (Each refused write waits 5 s, as before.)
  const { upSince } = state(), legacySince = read("select connected_since_at at from x_985_stream")[0].at;
  const holder = new DatabaseSync(dbPath); holder.exec("pragma busy_timeout=5000; begin immediate");
  const locked = [event(10), event(11)]; rest = locked;
  send(locked[0]); for (const stream of streams) stream.end();
  await new Promise(resolve => setTimeout(resolve, 12_000)); holder.exec("rollback"); holder.close();
  await until(() => opened === 4 && streams.size === 1, "comes back", second);
  send(locked[1]);
  await until(() => locked.every(item => inFeed(item)), "gets what came while locked", second);
  await until(() => connected() && state().upSince > upSince, "its own record catches up", second);
  await until(() => read("select connected_since_at at from x_985_stream")[0].at > legacySince && read("select unavailable_since_at at from x_985_failover_control")[0].at === null, "so do the previous version's tables", second);
  assert.equal(opened, 4, "the lock did not cost a connection");
  assert.ok(second.logs.filter(line => line.includes("monitor985_state_write_failed")).length === 1, "one log line, not one per write");
  second.child.kill("SIGTERM"); assert.equal(await second.exited, 0);
  assert.equal(state().upSince, null);

  // A post is refused while an older page is still being fetched: that page cannot hold it, so another follows, one at a time.
  const change = sql => { const db = new DatabaseSync(dbPath); try { db.exec("pragma busy_timeout=5000"); db.exec(sql); } finally { db.close(); } };
  const refuse = message => change(`create trigger refuse before insert on x_feed begin select raise(fail,'${message}'); end`);
  await until(() => streams.size === 0, "stream closes", second);
  restMode = "slow"; rest = []; restMost = 0; restCount = 0;
  const third = start();
  await until(() => restActive === 1 && connected(), "connects while the page is on its way", third);
  refuse("test");
  const missed = event(30); send(missed); rest = [missed];
  await until(() => third.logs.some(line => line.includes("monitor985_event_failed")), "is refused", third); change("drop trigger refuse");
  await until(() => inFeed(missed), "asks again after the page", third);
  assert.deepEqual([restMost, restCount], [1, 2]);
  // The page's own posts are refused because the database is locked: one more try later, and only one.
  restMode = "ok"; restCount = 0;
  refuse("database is locked"); const later = event(31); rest = [later]; send(later);
  await until(() => third.logs.some(line => line.includes("monitor985_catchup_failed")), "the page fails too", third); change("drop trigger refuse");
  await until(() => inFeed(later), "tries once more", third); assert.equal(restCount, 2);
  refuse("database is locked"); rest = [event(32)]; send(rest[0]);
  await new Promise(resolve => setTimeout(resolve, 3000)); assert.equal(restCount, 4, "no endless retries"); change("drop trigger refuse");

  // Killed while an outage is being watched, and again seconds after the restart: still the same outage.
  third.child.kill("SIGKILL"); await third.exited; streamMode = "hang";
  const told = { ...state(), outage: { id: "told", downMs: 720_000 } };
  change(`update x_health set detail='${JSON.stringify(told)}' where scope='985-outage'`);
  for (let i = 0; i < 2; i += 1) {
    const saved = state().ms, again = start();
    await until(() => state().ms > saved && again.logs.some(line => line.includes("monitor985_worker_started")), "restarts", again);
    again.child.kill("SIGKILL"); await again.exited;
    assert.equal(state().outage.id, "told"); assert.equal(state().outage.unseen, undefined, `restart ${i + 1}`);
  }
  streamMode = "ok";

  // Switch off, on the same database and on a new one: the previous code, and nothing of this is written.
  const before = JSON.stringify(state());
  for (const path of [dbPath, offPath]) {
    await until(() => streams.size === 0, "stream closes", second);
    const off = start({ X_985_DETECT_ENABLED: "false", X_PIPELINE_DB: path });
    await until(() => streams.size === 1 && read("select connected_since_at at from x_985_stream", [], path)[0].at, "previous mode connects", off);
    const plain = event(20); send(plain); await until(() => inFeed(plain, path), "previous mode stores", off);
    off.child.kill("SIGTERM"); assert.equal(await off.exited, 0);
  }
  assert.equal(JSON.stringify(state()), before);
  assert.deepEqual(read("select scope from x_health", [], offPath).map(row => row.scope), ["collector"]);
  const tables = path => read("select name from sqlite_master order by name", [], path).map(row => row.name);
  assert.deepEqual(tables(dbPath), tables(offPath), "no table more with the switch on");
  console.log("ok - 985 worker with outage detection: reconnect, kill, restart, locked database, switch off");
} finally {
  for (const child of children) child.kill("SIGKILL");
  server.closeAllConnections(); server.close();
  rmSync(dir, { recursive: true, force: true });
}
