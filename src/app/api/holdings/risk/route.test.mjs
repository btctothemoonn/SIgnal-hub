import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server.js";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../../../../lib/admin-auth.ts";
import { openMarketSignalsStore } from "../../../../lib/market-signals.ts";
import { openHoldingMonitorStore } from "../../../../lib/holding-monitor-store.ts";
import { proxy } from "../../../../proxy.ts";

const dir = mkdtempSync(join(tmpdir(), "holding-risk-route-"));
process.env.ADMIN_PASSWORD = "test-password";
process.env.ADMIN_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
process.env.SIGNAL_HUB_RUNTIME_DIR = dir;
process.env.MARKET_SIGNALS_DB = join(dir, "signals.sqlite");
try {
  const signals = openMarketSignalsStore(process.env.MARKET_SIGNALS_DB);
  signals.writeRunnerSnapshot({ hourMs: 0, computedAt: new Date(0).toISOString(), universe: 1, checks: [], coins: [
    { symbol: "EXUSDT", stage: "exit", strength: "strong", triggeredAt: 0, price: 1 },
    { symbol: "RUNUSDT", stage: "running", trail: 0.75, price: 1 },
  ] });
  signals.close();
  const monitor = openHoldingMonitorStore(join(dir, "holding-monitor.sqlite"));
  monitor.writeRiskStats({ computedAt: "x", windowHours: 720, symbols: { EXUSDT: { benchmark: "BTCUSDT", beta: 2, correlation: 0.8, returns: 700 } }, pairs: [] }, 1);
  monitor.close();

  const route = await import("./route.ts");
  const token = createAdminSessionToken(process.env);
  const get = (auth = true) => new NextRequest("https://hub.example/api/holdings/risk", { headers: auth ? { cookie: `${ADMIN_SESSION_COOKIE}=${token}` } : {} });
  const post = (body, auth = true) => new NextRequest("https://hub.example/api/holdings/risk", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...(auth ? { cookie: `${ADMIN_SESSION_COOKIE}=${token}` } : {}) },
  });

  assert.equal(proxy(get(false)).status, 401);
  assert.equal((await route.GET(get(false))).status, 401);
  assert.equal((await route.POST(post({ symbol: "EXUSDT", side: "LONG", trailPct: 30 }, false))).status, 401);

  const response = await route.GET(get());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  const { risk } = await response.json();
  assert.equal(risk.rules.trailPct, 25);
  assert.deepEqual(risk.settings, {});
  assert.equal(risk.stats.symbols.EXUSDT.beta, 2);
  assert.deepEqual(risk.runner, [{ symbol: "EXUSDT", stage: "exit", strength: "strong" }, { symbol: "RUNUSDT", stage: "running", trail: 0.75 }]);
  assert.deepEqual(risk.equities, []);

  const saved = await (await route.POST(post({ symbol: "exusdt", side: "LONG", trailPct: 18.26 }))).json();
  assert.deepEqual(saved.risk.settings, { "EXUSDT:LONG": 18.3 });
  assert.deepEqual((await (await route.POST(post({ symbol: "EXUSDT", side: "LONG", trailPct: 500 }))).json()).risk.settings, { "EXUSDT:LONG": 90 }, "clamped");
  const cleared = await (await route.POST(post({ symbol: "EXUSDT", side: "LONG", trailPct: null }))).json();
  assert.deepEqual(cleared.risk.settings, {}, "null restores the default");
  for (const bad of [{ symbol: "EX USDT", side: "LONG", trailPct: 20 }, { symbol: "EXUSDT", side: "BOTH", trailPct: 20 }, { symbol: "EXUSDT", side: "LONG", trailPct: "abc" }, { symbol: "EXUSDT", side: "LONG" }]) {
    assert.equal((await route.POST(post(bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await route.POST(post("{not json"))).status, 400);
  assert.equal(route.dynamic, "force-dynamic");
  console.log("ok - holding risk route reads stats and saves per-position trail %");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
