import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../../../../lib/admin-auth.ts";
import { proxy } from "../../../../proxy.ts";

process.env.ADMIN_PASSWORD = "test-password";
process.env.ADMIN_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
let closed = 0;
let opened = 0;
let fail = false;
globalThis.__monitorStore = () => {
  opened++;
  return { snapshot() {
    if (fail) throw new Error("private database path");
    return { status: "live", positions: [], events: Array.from({ length: 40 }, (_, i) => ({ id: String(i), occurredAt: new Date(i * 1000).toISOString() })) };
  }, close() { closed++; } };
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith("/holding-monitor-store.ts")) return { url: "data:text/javascript,export const openHoldingMonitorStore = () => globalThis.__monitorStore();", shortCircuit: true };
  return next(specifier, context);
} });
try {
  const route = await import("./route.ts");
  const request = (token) => new NextRequest("https://hub.example/api/holdings/monitor", { headers: token ? { cookie: `${ADMIN_SESSION_COOKIE}=${token}` } : {} });
  assert.equal(proxy(request()).status, 401);
  const denied = await route.GET(request());
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("cache-control"), /no-store/);
  assert.equal(opened, 0);
  const token = createAdminSessionToken(process.env);
  assert.equal(proxy(request(token)).headers.get("x-middleware-next"), "1");
  const response = await route.GET(request(token));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  const data = await response.json();
  assert.equal(data.snapshot.events.length, 30);
  assert.equal(data.snapshot.events[0].id, "39");
  assert.equal(closed, 1);
  fail = true;
  const failed = await route.GET(request(token));
  assert.equal(failed.status, 503);
  assert.match(failed.headers.get("cache-control"), /no-store/);
  assert.doesNotMatch(await failed.text(), /private database/);
  assert.equal(closed, 2);
  assert.equal(route.POST, undefined);
  assert.equal(route.dynamic, "force-dynamic");
} finally {
  hooks.deregister();
  delete globalThis.__monitorStore;
}
console.log("holding monitor route: auth, proxy, bounded cache, closure and errors passed");
