
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const cwd = mkdtempSync(join(tmpdir(), "x-6551-worker-"));
const dbPath = join(cwd, "test.sqlite");
const token = "test-only-token";
const id = "2123456789012345678";
const worker = fileURLToPath(new URL("./x-pipeline-worker.mjs", import.meta.url));
const preload = join(cwd, "socket.mjs");
const fixture = async ({ id, token }) => {
  globalThis.fetch = async (_url, init) => {
    const db = new DatabaseSync(process.env.X_PIPELINE_DB, { readOnly: true });
    try {
      assert.equal(db.prepare("select text from x_feed where id=?").get(id).text, "Test post.");
    } finally {
      db.close();
    }
    const input = JSON.parse(init.body).messages.at(-1).content;
    const content = input.includes("Quoted market news") ? "这是被引用的市场新闻。" : "这是一条测试帖子。";
    return Response.json({ choices: [{ message: { content } }] });
  };
  const realSetInterval = globalThis.setInterval;
  // Give the loopback client time to process pong and persist health under CI load.
  // Keep the final 150 ms observation window inside one heartbeat period.
  globalThis.setInterval = (fn, ms) => realSetInterval(fn, ms === 20_000 ? 250 : ms);

  // Keep the real ws client, only replace TLS transport with loopback HTTP.
  const { default: https } = await import("node:https");
  const { default: http } = await import("node:http");
  const { createRequire } = await import("node:module");
  const { WebSocketServer } = createRequire(process.argv[1])("ws");
  const server = http.createServer();
  const sockets = new WebSocketServer({ noServer: true });
  https.request = options => http.request({ ...options, createConnection: undefined });
  function state() {
    const db = new DatabaseSync(process.env.X_PIPELINE_DB, { readOnly: true });
    try {
      const row = db.prepare("select * from x_health where scope='6551-wss'").get();
      assert.ok(!row.detail.includes(token));
      return { status: row.status, ...JSON.parse(row.detail) };
    } finally {
      db.close();
    }
  }
  let attempt = 0;
  let disconnectedSince;
  server.on("upgrade", (request, stream, head) => {
    assert.equal(new URL(request.url, "http://localhost").searchParams.get("token"), token);
    const current = state();
    assert.equal(current.status, "connecting");
    if (++attempt === 1) {
      disconnectedSince = current.disconnectedSince;
      stream.end("HTTP/1.1 401 " + token + "\r\nConnection: close\r\n\r\n" + request.url);
      return;
    }
    if (attempt === 2) {
      assert.equal(current.httpStatus, 401);
      assert.equal(current.closeCode, 1006);
      assert.equal(current.disconnectedSince, disconnectedSince);
    } else {
      assert.equal(current.closeCode, 4003);
      assert.equal(current.httpStatus, null);
      assert.ok(current.lastReceivedAt);
    }
    sockets.handleUpgrade(request, stream, head, socket => {
      let pings = 0;
      socket.on("message", raw => {
        if (raw.toString() === "ping") {
          if (++pings === 1 && attempt === 2) {
            assert.equal(state().status, "subscribed");
            assert.equal(state().disconnectedSince, disconnectedSince);
          }
          socket.send("pong");
          if (pings === 2) {
            assert.equal(state().status, "live");
            assert.equal(state().disconnectedSince, null);
            if (attempt === 2) socket.close(4003, token);
            else setTimeout(() => process.exit(0), 150);
          }
          return;
        }
        assert.deepEqual(JSON.parse(raw.toString()), { jsonrpc: "2.0", id: 1, method: "twitter.subscribe" });
        socket.send(JSON.stringify({ id: 1, result: { success: true } }));
        if (attempt === 2) return;
        for (const [tweetId, account] of [[id, "Alice"], [id, "Alice"], ["2123456789012345679", "Untracked"]]) {
          socket.send(JSON.stringify({ method: "twitter.event", params: {
            twAccount: account,
            eventType: "NEW_TWEET",
            content: { id: tweetId, text: "Test post.", createdAt: "2026-11-18T02:00:00Z",
              quotedTweet: { id: "2123456789012345600", text: "Quoted market news.", userScreenName: "Bob", createdAt: "2026-11-18T01:00:00Z" } },
          } }));
        }
      });
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.TWITTER_WS_URL = "wss://127.0.0.1:" + server.address().port + "/open/twitter_wss";
};

try {
  mkdirSync(join(cwd, ".signal-hub"));
  writeFileSync(join(cwd, ".signal-hub", "runtime-config.json"), JSON.stringify({ twitterAccounts: ["Alice"] }));
  writeFileSync(preload, 'import assert from "node:assert/strict";\nimport { DatabaseSync } from "node:sqlite";\nawait (' + fixture.toString() + ')(' + JSON.stringify({ id, token }) + ');\n');
  const result = spawnSync(process.execPath, [
    "--experimental-transform-types", "--import", pathToFileURL(preload).href, worker,
  ], {
    cwd, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, TWITTER_TOKEN: token, TWITTER_CONNECTOR_ENABLED: "false",
      X_6551_WS_ENABLED: "true", X_PIPELINE_DB: dbPath, TWITTER_WATCH_USERNAMES: "",
      SIGNAL_HUB_RUNTIME_DIR: join(cwd, ".signal-hub"), TWITTER_TRANSLATE_ENABLED: "true", AI_TRANSLATION_API_KEY: "test-translation",
      TWITTER_WS_URL: "wss://127.0.0.1" },
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal((result.stdout.match(/"event":"x_6551_subscribed"/g) || []).length, 2);
  assert.match(result.stdout, /"code":1006,"httpStatus":401/);
  assert.doesNotMatch(result.stdout + result.stderr, /test-only-token|wss:\/\//);
  const db = new DatabaseSync(dbPath);
  try {
    const saved = db.prepare("select translation_json, quoted_tweet_json from x_feed where id=?").get(id);
    assert.equal(JSON.parse(saved.translation_json)?.text, "这是一条测试帖子。");
    assert.equal(JSON.parse(saved.quoted_tweet_json)?.translation?.text, "这是被引用的市场新闻。");
    assert.deepEqual(db.prepare("select id, first_source from x_feed").all().map(row => ({ ...row })), [{ id, first_source: "6551" }]);
    const row = db.prepare("select * from x_health where scope = '6551-wss'").get();
    assert.equal(row.status, "live");
    assert.doesNotMatch(row.detail, /test-only-token|wss:\/\//);
    const state = JSON.parse(row.detail);
    assert.equal(state.disconnectedSince, null);
    assert.ok(state.lastReceivedAt >= state.lastSubscribedAt);
    assert.ok(state.lastSubscribedAt > state.lastFailureAt);
  } finally {
    db.close();
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

console.log("ok - WSS subscribe, heartbeat, reconnect, allowlist and deduplicated writes");
