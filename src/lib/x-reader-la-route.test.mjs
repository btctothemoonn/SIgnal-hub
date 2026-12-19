// 真实路由、真实代理与完整健康快照：临时运行目录、临时 X 采集库、临时凭据目录。不请求 X，不碰生产路径。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { LA_HEADERS, signLaPush } from "./x-reader-la-push.ts";

const root = mkdtempSync(join(tmpdir(), "la-route-"));
const dbPath = join(root, "x-pipeline.sqlite");
const creds = join(root, "creds");
mkdirSync(creds);
const SECRET = "k".repeat(48);
writeFileSync(join(creds, "x-reader-la-push-key"), `${SECRET}\n`);
process.env.SIGNAL_HUB_RUNTIME_DIR = join(root, "runtime");
process.env.X_PIPELINE_DB = dbPath;
delete process.env.X_READER_LA_INGEST_ENABLED;
delete process.env.CREDENTIALS_DIRECTORY;
const { POST, GET } = await import("../app/api/x-reader-la/ingest/route.ts");
const { proxy } = await import("../proxy.ts");
const { getSystemHealthSnapshot } = await import("./system-health.ts");
const { closeXPipelineDb } = await import("./x-pipeline-store.ts");
test.after(() => { closeXPipelineDb(); rmSync(root, { recursive: true, force: true }); });

const URL_ = "https://hub.example/api/x-reader-la/ingest";
function request(body, ts = Date.now(), nonce = Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32)) {
  return new Request(URL_, { method: "POST", body, headers: { "content-type": "application/json", [LA_HEADERS.timestamp]: String(ts), [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: signLaPush(SECRET, ts, nonce, body) } });
}
const heartbeat = () => JSON.stringify({ kind: "x-reader-la", version: 1, node: "la-1", batchId: "00000000-0000-4000-8000-000000000001", runId: null,
  generatedAt: new Date().toISOString(), accounts: [], tweets: [],
  status: { lastReadAt: null, lastReason: null, requests: null, pause: null, outboxDepth: 0, intervalMs: 1_800_000, authors: ["alpha"] } });
const laCard = async env => (await getSystemHealthSnapshot({ env: { ...process.env, ...env } })).items.find(item => item.id === "x-reader-la");

test("真实路由：关闭 503、错签 401、签名正确的坏包 400，三者都不建库；开启后合法心跳 200 才建库", async () => {
  assert.equal((await POST(request(heartbeat()))).status, 503);
  process.env.X_READER_LA_INGEST_ENABLED = "true";
  assert.equal((await POST(request(heartbeat()))).status, 503, "只有开关、没有凭据仍是 503");
  process.env.CREDENTIALS_DIRECTORY = creds;
  const tampered = request(heartbeat());
  const bad = new Request(URL_, { method: "POST", body: heartbeat().replace("alpha", "beta"), headers: tampered.headers });
  assert.equal((await POST(bad)).status, 401);
  assert.equal((await POST(request("{"))).status, 400);
  assert.equal((await POST(request(JSON.stringify({ ...JSON.parse(heartbeat()), extra: 1 })))).status, 400);
  assert.equal(existsSync(dbPath), false, "拒收的请求不开库、不建表");
  assert.equal((await GET()).status, 405);
  const ok = await POST(request(heartbeat()));
  assert.equal(ok.status, 200);
  assert.equal(existsSync(dbPath), true);
});

test("真实健康快照：无开关/只有开关/只有凭据都没有洛杉矶卡片；两者齐全才出现", async () => {
  const saved = { flag: process.env.X_READER_LA_INGEST_ENABLED, dir: process.env.CREDENTIALS_DIRECTORY };
  delete process.env.X_READER_LA_INGEST_ENABLED; delete process.env.CREDENTIALS_DIRECTORY;
  assert.equal(await laCard({}), undefined);
  assert.equal(await laCard({ X_READER_LA_INGEST_ENABLED: "true" }), undefined);
  assert.equal(await laCard({ CREDENTIALS_DIRECTORY: creds }), undefined);
  assert.equal(await laCard({ X_READER_LA_INGEST_ENABLED: "true", X_READER_LA_PUSH_SECRET: SECRET }), undefined, "环境变量里的密钥不算");
  const card = await laCard({ X_READER_LA_INGEST_ENABLED: "true", CREDENTIALS_DIRECTORY: creds });
  assert.ok(card);
  assert.equal(card.label, "X 洛杉矶采集");
  process.env.X_READER_LA_INGEST_ENABLED = saved.flag; process.env.CREDENTIALS_DIRECTORY = saved.dir;
});

test("真实代理：只放行精确路径，尾斜杠、子路径、点号、相似后缀和前缀都要登录；链上路径不变", () => {
  const pass = path => proxy(new NextRequest(`https://hub.example${path}`, { method: "POST" })).headers.get("x-middleware-next") === "1";
  assert.equal(pass("/api/x-reader-la/ingest"), true);
  assert.equal(pass("/api/onchain-scan/ingest"), true);
  for (const path of ["/api/x-reader-la/ingest/", "/api/x-reader-la/ingest/x", "/api/x-reader-la/ingest.json", "/api/x-reader-la/ingestx", "/api/x-reader-la", "/api/x-reader-la/"]) {
    const response = proxy(new NextRequest(`https://hub.example${path}`, { method: "POST" }));
    assert.equal(response.status, 401, path);
  }
});
