import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { resolveEqnAsset } from "./eqn-news-market.ts";
import { reconcileEqnNewsPush, EQN_PUSH_TTL_MS } from "./eqn-news-push.ts";
import { eqnNewsEnabled, openEqnNewsStore } from "./eqn-news-store.ts";
import { getDailyBriefDbPath } from "./daily-investment-brief.ts";
import { createNewsPushSource, runWebPushCycle } from "./web-push-worker.ts";
import { openWebPushStore } from "./web-push-store.ts";
import { runEqnNewsWorker } from "./eqn-news-worker.ts";
import { parseNewsMarketSymbol } from "./news-terminal-client.ts";

const dir = mkdtempSync(join(tmpdir(), "eqn-outbox-"));
// systemd units share runtime storage, not the producer's EQN_NEWS_ENABLED flag.
const env = { SIGNAL_HUB_RUNTIME_DIR: dir };
const producerEnv = { ...env, EQN_NEWS_ENABLED: "true" };
const briefDb = getDailyBriefDbPath(producerEnv);
const store = openEqnNewsStore(join(dir, "eqn-news", "news.sqlite"));
const now = Date.now();
const row = { time: now, title: "Listing 龙虾", source: "binance", coins: ["龙虾"], body: "Listing 龙虾" };
const save = (value, origin = "mcp") => store.upsert(normalizeEqnNews(value, origin, now));
const source = createNewsPushSource(env);
const flush = () => reconcileEqnNewsPush({
  ...store,
  feed() { throw new Error("push must not page through UI feed"); },
  aliasesFor() { throw new Error("push should reuse aliases already loaded by store.get"); },
}, now, briefDb);
try {
  save({ ...row, no: 1, title: "ordinary", body: "ordinary" });
  save({ ...row, no: 2, time: now - EQN_PUSH_TTL_MS });
  save({ ...row, no: 3, time: now + 60_000 });
  save({ ...row, no: 4, title: "Listing unsupported ticker", body: "unsupported", coins: ["BAD.SYMBOL"] });
  save({ ...row, no: 5, source: "okx" });
  store.setBlockedSources(["OKX"]);
  const ws = normalizeEqnNews(row, "ws", now);
  store.upsert(ws);
  assert.deepEqual(store.recentPushCandidateIds(now - EQN_PUSH_TTL_MS, now, 80).sort(), ["4", ws.id].sort(),
    "SQL prefilters time, score and blocked sources; URL symbol validation is a later step");
  const db = new DatabaseSync(briefDb);
  try {
    source.getBaseline();
    db.exec("CREATE TRIGGER fail_eqn BEFORE INSERT ON important_push_outbox BEGIN SELECT RAISE(ABORT,'offline'); END");
    const retry = await runEqnNewsWorker({ enabled: eqnNewsEnabled(producerEnv), once: true, channels: [], store, client: {}, pushDbPath: briefDb });
    assert.match(retry.error, /push/i);
    assert.equal(source.readAfter(0, 10).length, 0);
    db.exec("DROP TRIGGER fail_eqn");
    await runEqnNewsWorker({ enabled: eqnNewsEnabled(producerEnv), once: true, channels: [], store, client: {}, pushDbPath: briefDb });
  } finally { db.close(); }
  const rows = source.readAfter(0, 10);
  assert.equal(rows.length, 1, "only the qualifying, fresh, unblocked story is recoverable after restart");
  const event = rows[0].event;
  assert.equal(event.target, "/news?symbol=" + encodeURIComponent("龙虾"));
  assert.equal(parseNewsMarketSymbol(new URL(event.target, "https://local.test").searchParams.get("symbol")), "龙虾");
  assert.equal(source.revalidate(event, now), true);
  assert.equal(createNewsPushSource({ ...env, EQN_NEWS_ENABLED: "false" }).revalidate(event, now), true,
    "a consumer-local setting cannot veto an enabled producer's durable record");
  assert.equal(source.revalidate(event, now + EQN_PUSH_TTL_MS), false);
  save({ ...row, no: 42, title: "译文：币安上线龙虾" });
  assert.equal(store.get(ws.id).id, "42");
  flush();
  assert.equal(source.readAfter(0, 10).length, 1, "WS/MCP promotion does not enqueue twice");
  assert.equal(source.revalidate(event, now), true);
  store.setBlockedSources(["binance", "okx"]);
  assert.equal(source.revalidate(event, now), false, "block applied after fanout suppresses delivery");
  save({ ...row, no: 77, title: "SOL listing", source: "upbit", coins: ["BAD.SYMBOL", "SOLUSDT"] });
  flush();
  const pairEvent = source.readAfter(rows[0].sequence, 10)[0].event;
  assert.equal(pairEvent.target, "/news?symbol=SOL");
  const symbol = parseNewsMarketSymbol(new URL(pairEvent.target, "https://local.test").searchParams.get("symbol"));
  const metadata = [{ baseAsset: "SOL", quoteAsset: "USDT", marginAsset: "USDT", symbol: "SOLUSDT", status: "TRADING", contractType: "PERPETUAL" }];
  assert.equal(resolveEqnAsset(symbol, "binance", metadata).pair, "SOLUSDT");
  assert.equal(resolveEqnAsset(symbol, "binance", []), null, "missing market never falls through to BTC");
  const pushStore = openWebPushStore(join(dir, "push.sqlite"));
  try {
    const ec = createECDH("prime256v1"); ec.generateKeys();
    pushStore.enrollDevice({ subscription: { endpoint: "https://fcm.googleapis.com/offline", keys: {
      p256dh: ec.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url"),
    } }, device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString("base64url") },
    baseline: { sources: { market: 0, news: rows[0].sequence }, marketEpisodes: [], enabledAt: new Date(now - 1).toISOString() }, nowMs: now - 1 });
    const sent = [];
    const cycle = time => runWebPushCycle({ pushStore, marketSource: { readAfter: () => [] }, newsSource: source,
      sender: { send: async (_, event) => { sent.push(event.id); return { kind: sent.length === 1 ? "retry" : "accepted" }; } },
      now: () => time, nowMs: time, owner: "offline-test", random: () => 0 });
    await cycle(now);
    assert.equal(pushStore.readDeliveryCounts().retry, 1);
    await cycle(now + 5000);
    await cycle(now + 6000);
    assert.deepEqual(sent, [pairEvent.id, pairEvent.id]);
    assert.equal(pushStore.readDeliveryCounts().sent, 1);
  } finally { pushStore.close(); }
} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
console.log("EQN worker, shared news outbox, recovery and delivery revalidation passed");
