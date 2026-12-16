import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { probeSafe } from "./altcoin-probe-safe.ts";
import { describeScanError, openProbeStore, readProbeSnapshot } from "./altcoin-probe-worker.ts";
import { applyOnchainIngest, openOnchainDb, readOnchainSnapshot } from "./onchain-scan-ingest.ts";
import { ONCHAIN_PUSH_VERSION } from "./onchain-scan-types.ts";
import { ScanRpc } from "./onchain-scan-rpc.ts";
import { safeMessage } from "./onchain-scan-runner.ts";
import { redactRpcError, rpcSecrets } from "./rpc-error.ts";
import { openWatchCoinStore } from "./watch-coin-store.ts";
import { getWatchCoinData } from "./watch-coin-view.ts";
import { runWatchCoinCycle } from "./watch-coin-worker.ts";

const ankr = "https://rpc.ankr.com/bsc/AnkrKey_Z-91";
const blockpi = "https://bsc.blockpi.network/v1/rpc/BlockPi-Key_29";
const drpc = "https://lb.drpc.org/ogrpc?network=bsc&dkey=dRpc_7#secret";
const env = { HOME: "/nonexistent", WATCH_COIN_BSC_RPC: ankr + "," + blockpi, PROBE_ETH_RPC: drpc, ONCHAIN_SCAN_BASE_RPC: "short_9" };

test("market opportunity worker redacts thrown errors and completed-cycle arrays in JSON logs", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "rpc-logs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const worker = new URL("../../scripts/market-opportunity-worker.mjs", import.meta.url);
  const stubs = {
    "market-alerts-config.ts": "export const getMarketAlertsConfig = () => ({ enabled: true });",
    "market-alerts-store.ts": "export function getMarketAlertsStore() {} export function closeMarketAlertsStore() {}",
    "market-opportunity-config.ts": "export const isMarketLegacyAiEnabled = () => true;",
    "market-opportunity-worker.ts": "export function runMarketOpportunityScan() {}",
    "market-alert-brief-worker.ts": "export const runMarketBriefCheck = () => ({ error: process.env.PROBE_ETH_RPC });",
    "market-alert-brief-types.ts": "export const MARKET_BRIEF_INTERVAL_MS = 1;",
    "market-signals-worker.ts": "export const runMarketSignalsCycle = () => ({ errors: ['short_9'] });",
    "watch-coin-worker.ts": "export const runWatchCoinCycles = () => [{ errors: [process.env.WATCH_COIN_BSC_RPC] }];",
    "altcoin-probe-worker.ts": "export function runAltcoinProbeCycle() { throw new Error('failed ' + process.env.PROBE_ETH_RPC); }",
    "rpc-local-meter.ts": "export function startRpcLocalMeter() {} export function stopRpcLocalMeter() {}",
  };
  const code = `
    import { registerHooks } from "node:module";
    const stubs = ${JSON.stringify(stubs)};
    registerHooks({ resolve(specifier, context, next) {
      const source = stubs[specifier.split("/").at(-1)];
      if (source) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
      return next(specifier, context);
    } });
    await import(${JSON.stringify(worker.href)});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", code, "--", "--once"],
    { cwd, env, timeout: 15_000, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  const logs = Object.fromEntries(child.stdout.trim().split("\n").map(line => {
    const row = JSON.parse(line);
    return [row.event, row];
  }));
  assert.deepEqual(logs["watch.coin.done"].errors, ["https://rpc.ankr.com,https://bsc.blockpi.network"]);
  assert.deepEqual(logs["market.signals.done"].errors, ["***"]);
  assert.equal(logs["market.brief.done"].error, "https://lb.drpc.org");
  assert.equal(logs["altcoin.probe.error"].error, "failed https://lb.drpc.org");
  assert.doesNotMatch(child.stdout + child.stderr, /short_9|dRpc_7|AnkrKey|BlockPi-Key/);
});

test("URLs keep only the protocol and host, including configured URLs and userinfo", () => {
  const secrets = rpcSecrets(env);
  for (const url of [ankr, blockpi, drpc, "http://login:p%40ss@host.test:8545/s?q=2", "ws://host.test/socket", "WSS://user:pw@host.test/path", "https://a'b:c@host.test/p'wd"]) {
    const clean = redactRpcError(new Error("failed at " + url + " retry"), secrets);
    assert.equal(clean, "failed at " + new URL(url).origin + " retry");
    assert.equal(redactRpcError(clean, secrets), clean);
  }
  assert.equal(redactRpcError(env.WATCH_COIN_BSC_RPC, secrets), "https://rpc.ankr.com,https://bsc.blockpi.network");
  assert.equal(redactRpcError("https://very-long-and-useful-diagnostic-host.example/api", secrets), "https://very-long-and-useful-diagnostic-host.example");
});

test("standalone keys from all RPC families, files, and long non-hex tokens are removed", (t) => {
  const HOME = mkdtempSync(join(tmpdir(), "rpc-keys-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const dir = join(HOME, ".config", "signal-hub");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "drpc-key"), "dFile_9\n");
  writeFileSync(join(dir, "alchemy-key"), "aFile-92\r\n");
  const keys = ["AnkrKey_Z-91", "BlockPi-Key_29", "dRpc_7", "short_9", "dFile_9", "aFile-92", "Unknown_Mixed-LongToken123456789"];
  assert.equal(safeMessage(keys.join(" "), { ...env, HOME }), keys.map(() => "***").join(" "));
  assert.equal(redactRpcError("dkey=abc /v2/abc", []), "dkey=*** /v2/***");
});

test("transport and JSON-RPC errors are sanitized after fallback, before truncation", async () => {
  const calls = [];
  const reader = new ChainReader("bsc", [ankr, blockpi], async url => {
    calls.push(url);
    throw new Error("connection refused: " + url);
  });
  await assert.rejects(reader.latest(), { message: "connection refused: https://bsc.blockpi.network" });
  assert.deepEqual(calls, [ankr, blockpi]);
  const fetcher = async () => Response.json({ error: { code: 429, message: "rate limit at " + drpc + " for dRpc_7" } });
  await assert.rejects(new ChainReader("bsc", [drpc], fetcher).latest(), { message: "rate limit at https://lb.drpc.org for ***" });
  await assert.rejects(probeSafe("bsc", "0x" + "1".repeat(40), { rpcUrls: { bsc: drpc }, fetcher }),
    { message: "Safe RPC error: rate limit at https://lb.drpc.org for ***" });
  const scanner = new ScanRpc("bsc", drpc, fetcher, { reserve() {}, failure() {} });
  await assert.rejects(scanner.latest(), { kind: "rate_limit", message: "bsc eth_blockNumber rpc 429: rate limit at https://lb.drpc.org for ***" });
  const reason = describeScanError("CT", "HTTP 429 " + ankr + " " + "x ".repeat(74) + "short_9", env);
  assert.match(reason, /节点限流.*https:\/\/rpc\.ankr\.com /);
  assert.doesNotMatch(reason, /AnkrKey|short_/);
});

test("scan status is sanitized on ingestion and when reading an older stored payload", (t) => {
  const db = openOnchainDb(":memory:");
  t.after(() => db.close());
  const status = { chains: [{ host: ankr, lastError: "failed " + blockpi }], coverage: [drpc], usage: { breaker: { reason: ankr } } };
  const body = JSON.stringify({ v: ONCHAIN_PUSH_VERSION, batchId: "test-123", generatedAtMs: 1000, events: [], profiles: [], status });
  assert.equal(applyOnchainIngest(db, body, 1000).status, 200);
  const stored = JSON.parse(db.prepare("SELECT json FROM onchain_scan_status WHERE k='status'").get().json);
  assert.deepEqual(stored.chains, [{ host: "rpc.ankr.com", lastError: "failed https://bsc.blockpi.network" }]);
  assert.deepEqual(stored.coverage, ["https://lb.drpc.org"]);
  assert.equal(stored.usage.breaker.reason, "https://rpc.ankr.com");
  db.prepare("UPDATE onchain_scan_status SET json=? WHERE k='status'").run(JSON.stringify(status));
  assert.deepEqual(readOnchainSnapshot(db, 1000).status, stored);
});

test("watch cycle and SQLite contain only sanitized error details, including legacy page reads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...env, WATCH_COIN_DB: join(dir, "watch.sqlite") };
  const store = openWatchCoinStore(config.WATCH_COIN_DB);
  t.after(() => store.close());
  const fetchImpl = async (_url, init) => init?.body
    ? Response.json({ error: { message: "invalid access to " + blockpi + " short_9" } })
    : new Response(null, { status: 503 });
  const result = await runWatchCoinCycle({ env: config, store, fetchImpl, pushSink() {} });
  const message = "eth_blockNumber: invalid access to https://bsc.blockpi.network ***";
  assert.ok(result.errors.includes("chain: " + message), JSON.stringify(result.errors));
  assert.equal(store.readSnapshot("BTW", "chain").error, message);
  assert.doesNotMatch(JSON.stringify(result.errors), /BlockPi-Key|short_9/);
  store.markSnapshotError("BTW", "chain", "failed " + ankr, Date.now());
  assert.equal(getWatchCoinData(config).chain.error, "failed https://rpc.ankr.com");
  const probe = openProbeStore(":memory:");
  t.after(() => probe.close());
  probe.setMeta("errors", JSON.stringify(["bad " + drpc]));
  assert.deepEqual(readProbeSnapshot(Date.now(), probe).errors, ["bad https://lb.drpc.org"]);
});
