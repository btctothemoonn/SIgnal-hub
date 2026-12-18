import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getSystemHealthSnapshot } from "./system-health.ts";
import { readX6551State, summarizeX6551 } from "./x-6551-health.ts";
import { closeXPipelineDb, getXPipelineDb, setXPipelineHealth } from "./x-pipeline-store.ts";

const now = new Date();
const ago = ms => new Date(now.getTime() - ms).toISOString();
const minute = 60_000;
const secret = "test-secret-6551";
const failure = {
  disconnectedSince: ago(1000), lastFailureAt: ago(500),
  lastSubscribedAt: ago(25 * minute), lastReceivedAt: ago(24 * minute),
  httpStatus: 429, closeCode: 1006,
};

test("6551 outage thresholds survive live fallback, repeated retries, and subscription until data", async t => {
  const dir = mkdtempSync(join(tmpdir(), "x-6551-health-"));
  t.after(() => {
    closeXPipelineDb();
    rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    SIGNAL_HUB_RUNTIME_DIR: dir, X_PIPELINE_DB: join(dir, "x.sqlite"),
    MONITOR985_ENABLED: "true", TWITTER_TOKEN: secret,
  });
  const read = async (enabled = true) => {
    const { items } = await getSystemHealthSnapshot({ env: { SIGNAL_HUB_RUNTIME_DIR: dir, X_6551_WS_ENABLED: String(enabled) }, now });
    const x = items.find(item => item.id === "x");
    const realtime = items.find(item => item.id === "x-6551-wss");
    assert.ok(!JSON.stringify({ x, realtime }).includes(secret));
    return { x, realtime };
  };
  function save(status, detail) {
    setXPipelineHealth({ scope: "6551-wss", status, detail: JSON.stringify(detail) });
  }
  setXPipelineHealth({ scope: "collector", status: "live", detail: "985" });
  assert.equal((await read()).realtime.status, "warning");
  for (const [age, expected] of [[3 * minute, "unknown"], [3 * minute + 1, "warning"],
    [15 * minute, "warning"], [15 * minute + 1, "error"]]) {
    save("connecting", { ...failure, disconnectedSince: ago(age) });
    const { x, realtime } = await read();
    assert.equal(realtime.label, "X 6551 实时通道");
    assert.equal(realtime.status, expected);
    assert.match(realtime.detail, /HTTP 429.*1006/);
    assert.doesNotMatch(realtime.detail, /令牌/);
    assert.equal(x.status, "ok");
    assert.match(x.detail, /6551 断线，正由自有读者\/985 补采/);
  }
  for (const httpStatus of [401, 403]) {
    save("closed", { ...failure, httpStatus });
    const { realtime } = await read();
    assert.equal(realtime.status, "error");
    assert.match(realtime.detail, new RegExp("HTTP " + httpStatus + ".*令牌或套餐可能失效"));
  }
  const disabled = await read(false);
  assert.equal(disabled.realtime, undefined);
  assert.doesNotMatch(disabled.x.detail, /6551/);

  setXPipelineHealth({ scope: "collector", status: "error", detail: "985 offline" });
  assert.match((await read()).x.detail, /985 offline.*暂无近期补采记录/);
  getXPipelineDb().prepare("insert into x_feed_observations values ('1', 'owned-reader', 'Alice', ?, ?, 1)").run(ago(200), ago(200));
  assert.match((await read()).x.detail, /985 offline.*正由自有读者\/985 补采/);
  const resumed = { ...failure, httpStatus: 401, lastSubscribedAt: ago(100) };
  save("subscribed", resumed);
  assert.equal((await read()).realtime.status, "error");
  save("live", { ...resumed, disconnectedSince: null, lastReceivedAt: ago(10) });
  const { x, realtime } = await read();
  assert.equal(realtime.status, "ok");
  assert.doesNotMatch(realtime.detail, /401|令牌/);
  assert.doesNotMatch(x.detail, /6551/);
});

test("legacy detail and untrusted strings never surface, stale heartbeat escalates independently", () => {
  const url = "wss://example.org/?token=" + secret;
  const row = { status: "closed", updatedAt: ago(4 * minute), detail: url };
  assert.equal(summarizeX6551(row, now).status, "warning");
  row.detail = JSON.stringify({ ...failure, lastSubscribedAt: url, httpStatus: url, closeCode: url, reason: url });
  assert.ok(!JSON.stringify(readX6551State(row)).includes(secret));
  assert.ok(!JSON.stringify(summarizeX6551(row, now)).includes(secret));
  row.status = "live";
  row.detail = JSON.stringify({ ...failure, disconnectedSince: null });
  assert.equal(summarizeX6551(row, now).status, "error");
});
