// Acceptance: the push endpoint refuses anything without a valid signature, and stores only into new tables.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server.js";
import { signPush } from "../../../../lib/onchain-scan-ingest.ts";
import { proxy } from "../../../../proxy.ts";

const dir = mkdtempSync(join(tmpdir(), "onchain-ingest-route-"));
process.env.SIGNAL_HUB_RUNTIME_DIR = dir;
process.env.ADMIN_PASSWORD = "test-password";
process.env.ADMIN_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
const SECRET = "s".repeat(40);
const URL = "https://hub.example/api/onchain-scan/ingest";

const payload = (generatedAtMs, batchId = `orca-${generatedAtMs}-abcd1234`) => JSON.stringify({
  v: 1, batchId, generatedAtMs, events: [{
    id: "base:0xo:0xtx:0", kind: "dispersal", symbol: "O", chain: "base", contract: "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2",
    firstSeenMs: generatedAtMs - 1000, updatedMs: generatedAtMs, headline: "0x4bd5…43ea 从 Bitget 提出 951.8 万枚后，分发给 500 个地址共 250 万枚",
    facts: { recipients: 500, distributed: 2_500_000, exchange: "Bitget", remaining: null },
  }],
  profiles: [{ symbol: "O", chain: "base", contract: "0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2", address: "0x4bd58fac158194365759192cb66033ca9ba243ea",
    label: null, reasons: ["分发源"], sinceMs: 1, lastActiveMs: 2, dormantWake: false, dormantSinceMs: null, balance: 7018245.8, net7d: 7018245.8,
    in90d: 9518245.8, out90d: 2500000, cexIn90d: 9518245.8, cexOut90d: 0, transfers90d: 501, activeDays: 1 }],
  status: { generatedAtMs, chains: [], coverage: [], usage: { day: "2026-12-14", cu: 1, capCu: 2, usd: 0, headerCalls: 0, headerCap: 1, breaker: null, byChain: {} } },
});

const post = (body, headers = {}) => new NextRequest(URL, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
const signed = (body, ts = Date.now(), secret = SECRET) => ({ "x-onchain-timestamp": String(ts), "x-onchain-signature": signPush(secret, ts, body) });

try {
  // The proxy lets only this path through without the login cookie; the route itself decides.
  const passed = proxy(new NextRequest(URL, { method: "POST" }));
  assert.equal(passed.headers.get("x-middleware-next"), "1");
  const otherApi = proxy(new NextRequest("https://hub.example/api/onchain-scan/other", { method: "POST" }));
  assert.equal(otherApi.status, 401, "only the exact ingest path bypasses the cookie");

  const route = await import("./route.ts");
  const body = payload(Date.now());

  // Secret not configured: the endpoint is off.
  delete process.env.ONCHAIN_SCAN_PUSH_SECRET;
  assert.equal((await route.POST(post(body, signed(body)))).status, 503);

  process.env.ONCHAIN_SCAN_PUSH_SECRET = SECRET;
  // No signature, wrong secret, tampered body, stale timestamp: all 401, nothing written.
  assert.equal((await route.POST(post(body))).status, 401);
  assert.equal((await route.POST(post(body, signed(body, Date.now(), "x".repeat(40))))).status, 401);
  assert.equal((await route.POST(post(body.replace("500", "501"), signed(body)))).status, 401);
  assert.equal((await route.POST(post(body, signed(body, Date.now() - 10 * 60_000)))).status, 401);
  assert.equal(existsSync(join(dir, "market-alerts", "altcoin-probe.sqlite")), false, "refused pushes never open the database");

  // Valid push: stored; the same batch again is a no-op; an older snapshot is recorded but not applied.
  const ok = await route.POST(post(body, signed(body)));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ok, true);
  const again = await (await route.POST(post(body, signed(body)))).json();
  assert.equal(again.duplicate, true);
  const older = payload(Date.now() - 60_000, "orca-older-ffff0000");
  assert.equal((await (await route.POST(post(older, signed(older)))).json()).stale, true);

  const db = new DatabaseSync(join(dir, "market-alerts", "altcoin-probe.sqlite"));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tables.filter((t) => t.startsWith("onchain_scan_")), ["onchain_scan_batches", "onchain_scan_events", "onchain_scan_profiles", "onchain_scan_status"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM onchain_scan_events").get().n, 1);
  db.close();

  // Oversized body and GET are refused.
  assert.equal((await route.POST(post("x".repeat(2 * 1024 * 1024 + 1), signed("x")))).status, 413);
  assert.equal(route.GET().status, 405);
  console.log("onchain-scan ingest route: auth and storage checks passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
