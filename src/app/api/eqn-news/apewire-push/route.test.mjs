import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server.js";
const dir = mkdtempSync(join(tmpdir(), "apewire-api-"));
process.env.EQN_NEWS_DB = join(dir, "news.sqlite");
process.env.ADMIN_PASSWORD = "test-password";
process.env.ADMIN_SESSION_SECRET = "s".repeat(64);
process.env.SIGNAL_HUB_PUBLIC_ORIGIN = "https://hub.example";
delete process.env.APEWIRE_NEWS_PUSH;
const { proxy } = await import("../../../../proxy.ts");
const { GET, PUT } = await import("./route.ts");
const { GET: detail } = await import("../[id]/route.ts");
const { createAdminSessionToken } = await import("../../../../lib/admin-auth.ts");
const { getEqnNewsStore } = await import("../../../../lib/eqn-news-store.ts");
const { normalizeApeWireMessage } = await import("../../../../lib/apewire-news.ts");
try {
  assert.equal(proxy(new NextRequest("https://hub.example/api/eqn-news/apewire-push")).status, 401, "behind login");
  const cookie = `signal_hub_admin=${createAdminSessionToken()}`;
  const url = "https://hub.example/api/eqn-news/apewire-push";
  assert.equal((await GET(new Request(url))).status, 401);
  const initial = await (await GET(new Request(url, { headers: { cookie } }))).json();
  assert.deepEqual([initial.enabled, initial.envEnabled, initial.effective], [true, true, true], "on by default");
  const put = (body, headers = {}) => PUT(new Request(url, { method: "PUT", body: JSON.stringify(body), headers: { cookie, origin: "https://hub.example", "sec-fetch-site": "same-origin", ...headers } }));
  assert.equal((await put({ enabled: false }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await put({ enabled: "no" })).status, 400);
  const off = await (await put({ enabled: false })).json();
  assert.deepEqual([off.enabled, off.effective], [false, false]);
  assert.equal(getEqnNewsStore().getState("apewirePushEnabled"), false);
  assert.equal((await (await put({ enabled: true })).json()).enabled, true);
  process.env.APEWIRE_NEWS_PUSH = "0";
  assert.deepEqual(Object.values(await (await GET(new Request(url, { headers: { cookie } }))).json()).slice(0, 3), [true, false, false]);
  delete process.env.APEWIRE_NEWS_PUSH;

  // Detail allow-list accepts ape:<channel>:<post> and still rejects anything else.
  const item = normalizeApeWireMessage({ channelId: "2123456789", username: "apewirenewsCN", messageId: 645, text: "美光与苹果扩大合作 - GNW\n\n$MU $AAPL\n\n@apewirenews", date: Date.now() });
  getEqnNewsStore().upsert(item);
  const read = (id) => detail(new Request(`https://hub.example/api/eqn-news/${encodeURIComponent(id)}?venue=binance&coin=BAD`), { params: Promise.resolve({ id }) });
  const ok = await detail(new Request("https://hub.example/api/eqn-news/x?coin=ZZZ"), { params: Promise.resolve({ id: item.id }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).item.url, "https://t.me/apewirenewsCN/645");
  assert.equal((await read(item.id)).status, 200, "unassociated coin still returns the detail");
  for (const bad of ["ape:abc:1", "ape:1", "ape:1:2:3", "ape:1:x", "apex:1:2"]) assert.equal((await read(bad)).status, 400, bad);
  assert.equal((await detail(new Request("https://hub.example/x"), { params: Promise.resolve({ id: "ape:1:2" }) })).status, 404);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("apewire push api passed");
