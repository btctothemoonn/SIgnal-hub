import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalAccountReader } from "./monitor985-local-accounts.mjs";

test("detects atomic additions, removals and tags, skipping unrelated writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "monitor985-accounts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "runtime-config.json");
  const changes = [];
  const refresh = createLocalAccountReader(path, accounts => {
    changes.push(accounts.map(({ username, tags }) => [username, tags]));
  }, { TWITTER_WATCH_USERNAMES: "env" });
  const replace = config => {
    writeFileSync(path + ".tmp", JSON.stringify(config));
    renameSync(path + ".tmp", path);
    refresh();
  };
  refresh();
  replace({ twitterAccounts: ["@Alice", "ALICE"] });
  replace({ twitterAccounts: ["@Alice", "ALICE"], telegramChannels: ["other"] });
  replace({ twitterAccounts: [{ ref: "Alice", tags: ["news"] }, "Bob"] });
  writeFileSync(path, "{bad");
  assert.throws(refresh);
  replace({ twitterAccounts: [] });
  refresh();
  assert.deepEqual(changes, [
    [["env", []]], [["Alice", []], ["env", []]],
    [["Alice", ["news"]], ["Bob", []], ["env", []]], [["env", []]],
  ]);
});

test("a running worker uses the changed list for REST and the same SSE connection", { timeout: 20_000 }, async t => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { mkdirSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { setTimeout: delay } = await import("node:timers/promises");
  const dir = mkdtempSync(join(tmpdir(), "monitor985-worker-"));
  mkdirSync(join(dir, ".signal-hub"));
  const path = join(dir, ".signal-hub", "runtime-config.json");
  writeFileSync(path, JSON.stringify({ twitterAccounts: ["old"] }));
  let stream;
  let connections = 0;
  let watchRequests = 0;
  let restEvents = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/api/events-stream")) {
      connections++;
      stream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ready\ndata: {}\n\n");
    } else {
      if (req.url.startsWith("/api/watch-config")) watchRequests++;
      res.end(JSON.stringify({ events: restEvents }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [
    "--experimental-transform-types", fileURLToPath(new URL("./monitor985-worker.mjs", import.meta.url)),
  ], { cwd: dir, env: {
    ...process.env, MONITOR985_ENABLED: "true", MONITOR985_AUTH_COOKIE: "fixture", MONITOR985_FILTER_MODE: "configured",
    MONITOR985_BASE_URL: `http://127.0.0.1:${server.address().port}`, MONITOR985_CATCHUP_INTERVAL_MS: "80",
    TWITTER_TRANSLATE_ENABLED: "false", TWITTER_WATCH_USERNAMES: "", X_PIPELINE_DB: join(dir, "feed.sqlite"),
  } });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    stream?.end();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  async function waitFor(check) {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      if (child.exitCode !== null) break;
      await delay(20);
    }
    assert.fail(output.slice(-2000));
  }
  const event = (account, id) => ({
    twAccount: account, eventType: "NEW_TWEET",
    content: { id, text: "Testing.", userScreenName: account, createdAt: "2026-12-01T00:00:00Z" },
  });
  await waitFor(() => stream);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "feed.sqlite"));
  t.after(() => db.close());
  const saved = id => db.prepare("select id from x_feed where id = ?").get(id);
  writeFileSync(path + ".tmp", JSON.stringify({ twitterAccounts: ["new"] }));
  renameSync(path + ".tmp", path);
  restEvents = [event("new", "1001")];
  await waitFor(() => saved("1001"));
  stream.write("event: twitter\ndata: " + JSON.stringify({ event: event("old", "1002") }) + "\n\n");
  stream.write("event: twitter\ndata: " + JSON.stringify({ event: event("new", "1003") }) + "\n\n");
  await waitFor(() => saved("1003"));
  assert.equal(saved("1002"), undefined);
  assert.equal(watchRequests, 1);
  assert.equal(connections, 1);
});
