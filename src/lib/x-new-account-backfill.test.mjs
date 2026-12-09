import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerHooks } from "node:module";

test("concurrent saves backfill only new authors, respect the REST cap and isolate upstream failures", async t => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "x-account-backfill-"));
  process.chdir(dir);
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(".signal-hub");
  writeFileSync(".signal-hub/runtime-config.json", JSON.stringify({ twitterAccounts: ["@Existing"] }));
  process.env.TWITTER_TOKEN = "fixture";
  process.env.TWITTER_CONNECTOR_ENABLED = "false";
  process.env.X_PIPELINE_DB = ":memory:";
  process.env.MONITOR985_ENABLED = "false";
  const afterResponse = [];
  globalThis.afterSettingsResponse = callback => afterResponse.push(callback);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const fixtures = {
        "next/server": "export const NextResponse = Response; export const after = globalThis.afterSettingsResponse;",
        "@/lib/telegram-channels": "export function reloadTelegramChannels() {}",
        "@/lib/settings-configuration": "export function getSettingsConfigurationStatus() { return {}; }",
      };
      if (Object.hasOwn(fixtures, specifier)) {
        return { url: "data:text/javascript," + encodeURIComponent(fixtures[specifier]), shortCircuit: true };
      }
      if (specifier.startsWith("@/lib/")) {
        return nextResolve(new URL("./" + specifier.slice(6) + ".ts", import.meta.url).href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.afterSettingsResponse; });
  const { POST } = await import("../app/api/settings/route.ts");
  const { loadRuntimeConfig } = await import("./runtime-config.ts");
  const { getXPipelineDb, getXPipelineSnapshot } = await import("./x-pipeline-store.ts");
  const { get6551TwitterUserTweets } = await import("./6551-twitter.ts");
  const requests = [];
  const times = [];
  let clock = Date.now();
  const realTimeout = globalThis.setTimeout;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    clock += delay;
    return realTimeout(callback, 0, ...args);
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/open/twitter_user_tweets");
    const { username, maxResults, product } = JSON.parse(init.body);
    requests.push(username);
    times.push(Date.now());
    assert.equal(maxResults, 20);
    assert.equal(product, "Latest");
    if (username === "fails") return new Response("", { status: 500 });
    if (username === "limited") return new Response("", { status: 429, headers: { "retry-after": "120" } });
    const items = Array.from({ length: 21 }, (_, i) => ({
      id: String((username === "New" ? 1000 : 2000) + i), text: "Test.", createdAt: "2026-12-01T12:00:00Z", userScreenName: username,
    }));
    items[1] = items[0];
    items[2].userScreenName = "someone_else";
    return Response.json({ data: items });
  });
  const save = async body => {
    const response = await POST(new Request("http://local/api/settings", { method: "POST", body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
  };
  await Promise.all([
    save({ action: "twitter.batchAdd", usernames: ["existing", "@New"] }),
    save({ action: "twitter.add", username: "NEW" }),
  ]);
  await save({ action: "twitter.add", username: "@new" });
  assert.equal(afterResponse.length, 1);
  assert.deepEqual(requests, []);
  await afterResponse.shift()();
  const db = getXPipelineDb();
  const counts = db.prepare("select username, first_source, count(*) as n from x_feed group by username, first_source").all();
  assert.deepEqual(counts.map(r => [r.username, r.first_source, r.n]), [["New", "6551", 18]]);
  assert.equal(getXPipelineSnapshot(20, db).feed.length, 18);
  await save({ action: "twitter.add", username: "fails" });
  await save({ action: "twitter.batchAdd", usernames: ["limited", "cooldown"] });
  await Promise.all(afterResponse.map(run => run()));
  assert.deepEqual(requests, ["New", "fails", "limited", "cooldown"]);
  assert.ok(times[3] - times[2] >= 120_000);
  assert.ok(times[2] - times[1] >= 1000);
  assert.deepEqual((await loadRuntimeConfig()).twitterAccounts.slice(-3).map(r => r.ref), ["fails", "limited", "cooldown"]);
  await assert.rejects(get6551TwitterUserTweets("Existing", 20), /停用/);
});
