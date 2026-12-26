// Runs the real worker process against a local stand-in for 985.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./monitor985-worker.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "signal-hub-985-"));
mkdirSync(join(dir, ".signal-hub"));
writeFileSync(join(dir, ".signal-hub", "runtime-config.json"), JSON.stringify({ twitterAccounts: [{ ref: "alice", tags: [] }] }));
const dbPath = join(dir, "x.sqlite");

let rest = [], translations = 0, restMode = "ok";
const streams = new Set();
const server = createServer((request, response) => {
  if (request.url.startsWith("/api/twitter-live-events")) {
    if (restMode === "hang") return;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ events: rest }));
  } else if (request.url.startsWith("/api/events-stream")) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: ready\ndata: {}\n\n");
    streams.add(response); response.on("close", () => streams.delete(response));
  } else { translations += 1; /* never answers: a stuck translation service */ }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const children = new Set();
function start(extra = {}) {
  const logs = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", worker], { cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, X_PIPELINE_DB: dbPath, SIGNAL_HUB_RUNTIME_DIR: join(dir, ".signal-hub"), MONITOR985_ENABLED: "true", X_985_DETECT_ENABLED: "true",
      MONITOR985_BASE_URL: base, MONITOR985_RECONNECT_MS: "200", MONITOR985_CATCHUP_INTERVAL_MS: "600", AI_TRANSLATION_BASE_URL: `${base}/v1`, AI_TRANSLATION_API_KEY: "test", ...extra } });
  children.add(child);
  child.stdout.on("data", chunk => logs.push(...String(chunk).split("\n").filter(Boolean)));
  child.stderr.on("data", chunk => logs.push(String(chunk)));
  const exited = new Promise(resolve => child.on("exit", code => { children.delete(child); resolve(code); }));
  return { child, logs, exited };
}
async function until(check, what, logs) {
  for (let i = 0; i < 150; i += 1) {
    try { const value = check(); if (value) return value; } catch { /* not there yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`${what}\n${logs.slice(-15).join("\n")}`);
}
const read = (sql, ...args) => { const db = new DatabaseSync(dbPath, { readOnly: true }); try { return db.prepare(sql).get(...args); } finally { db.close(); } };
const detect = key => JSON.parse(read("select value_json from x_985_detect where key=?", key).value_json);
const event = (n, user = "alice") => ({ eventType: "NEW_TWEET", twAccount: user, createdAt: new Date().toISOString(),
  content: { id: String((BigInt(Date.now()) - 1288834974657n << 22n) + BigInt(n)), userScreenName: user, text: `A long enough English post number ${n} for a translation`, createdAt: new Date().toISOString() } });
const send = item => { for (const stream of streams) stream.write(`event: twitter\ndata: ${JSON.stringify({ event: item })}\n\n`); };
const inFeed = item => read("select 1 from x_feed where id=?", item.content.id);

try {
  const first = start();
  await until(() => streams.size === 1 && detect("stream").connectedSinceAt, "connects", first.logs);
  const posts = [event(1), event(2), event(3)];
  for (const post of posts) send(post);
  send(event(4, "stranger"));
  await until(() => posts.every(inFeed), "stores from the stream", first.logs);
  await until(() => translations > 0, "asks the translation service that never answers", first.logs);
  assert.equal(detect("sse").newPosts, 3);
  // A bad message does not cost the connection.
  for (const stream of streams) stream.write("event: twitter\ndata: {broken\n\n");
  const late = event(5); rest = [late, posts[0]];
  await until(() => inFeed(late), "stores from REST", first.logs);
  assert.equal(detect("rest").newPosts, 1); assert.equal(streams.size, 1);
  // Upstream closes the stream: it comes back by itself, also while REST hangs.
  restMode = "hang"; for (const stream of streams) stream.end();
  await until(() => first.logs.some(line => line.includes("monitor985_sse_ended")) && streams.size === 1, "reconnects", first.logs);
  const again = event(6); send(again);
  await until(() => inFeed(again), "reads after the reconnect", first.logs);

  first.child.kill("SIGKILL"); await first.exited;
  assert.ok(detect("stream").connectedSinceAt, "a killed process leaves its last state behind");
  const killedAt = detect("stream").at;
  restMode = "ok";
  const second = start();
  await until(() => second.logs.some(line => line.includes("monitor985_worker_started")) && streams.size === 1 && detect("stream").connectedSinceAt > killedAt, "restarts", second.logs);
  assert.equal(detect("stream").incident, null, "a quick restart is not an outage");
  assert.equal(detect("stream").downs.at(-1)[0], killedAt, "the gap starts at the last sign of life");
  assert.ok(detect("stream").host.boot, "the host clock is recorded");

  // The database refuses posts. They outlive a SIGTERM and a SIGKILL, and 985 never sends them again.
  const change = sql => { const db = new DatabaseSync(dbPath); try { db.exec("pragma busy_timeout=5000"); db.exec(sql); } finally { db.close(); } };
  const kept = join(dir, "monitor985-unstored.jsonl");
  rest = [];
  change("create trigger refuse before insert on x_feed begin select raise(fail,'test'); end");
  const refused = [event(20), event(21)];
  send(refused[0]); await until(() => existsSync(kept), "keeps a refused post", second.logs);
  second.child.kill("SIGTERM"); assert.equal(await second.exited, 0);
  assert.equal(detect("stream").connectedSinceAt, null);
  assert.equal(detect("queue").unstored, 1); assert.ok(!inFeed(refused[0]));
  await until(() => streams.size === 0, "stream closes", second.logs);
  const third = start();
  await until(() => streams.size === 1, "third process connects", third.logs);
  send(refused[1]); await until(() => third.logs.some(line => line.includes("monitor985_store_failed") && line.includes(refused[1].content.id)), "refuses again", third.logs);
  third.child.kill("SIGKILL"); await third.exited;
  change("drop trigger refuse");
  await until(() => streams.size === 0, "stream closes", third.logs);
  const fourth = start();
  await until(() => refused.every(inFeed), "writes both by itself", fourth.logs);
  assert.ok(!existsSync(kept)); assert.equal(read("select text from x_feed where id=?", refused[0].content.id).text, refused[0].content.text);
  assert.ok(read("select 1 from x_985_pending where tweet_id=?", refused[0].content.id), "its translation is still to do");
  // Another process holds the database for seven seconds, and the stream breaks meanwhile.
  await until(() => streams.size === 1 && detect("stream").connectedSinceAt, "fourth process connects", fourth.logs);
  const holder = new DatabaseSync(dbPath); holder.exec("pragma busy_timeout=5000"); holder.exec("begin immediate");
  const locked = [event(30), event(31)];
  send(locked[0]); for (const stream of streams) stream.end();
  await until(() => streams.size === 0, "stream breaks", fourth.logs);
  await until(() => streams.size === 1, "comes back while locked", fourth.logs);
  send(locked[1]);
  await new Promise(resolve => setTimeout(resolve, 7000)); holder.exec("rollback"); holder.close();
  await until(() => locked.every(inFeed), "writes what came in while locked", fourth.logs);
  await until(() => read("select connected_since_at at from x_985_stream").at, "the previous version's table catches up", fourth.logs);
  assert.equal(detect("queue").lost.length, 0);
  fourth.child.kill("SIGTERM"); assert.equal(await fourth.exited, 0);

  // Switch off: the previous code runs and does not touch the new table.
  const before = detect("stream").at;
  await until(() => streams.size === 0, "stream closes", fourth.logs);
  const off = start({ X_985_DETECT_ENABLED: "false", TWITTER_TRANSLATE_ENABLED: "false" });
  await until(() => streams.size === 1, "previous mode connects", off.logs);
  const plain = event(7); send(plain);
  await until(() => inFeed(plain), "previous mode stores", off.logs);
  assert.equal(detect("stream").at, before);
  off.child.kill("SIGTERM"); await off.exited;
  console.log("ok - 985 worker with detection: store first, reconnect, kill, restart, refused posts, switch off");
} finally {
  for (const child of children) child.kill("SIGKILL");
  server.closeAllConnections(); server.close();
  rmSync(dir, { recursive: true, force: true });
}
