import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainReader } from "./altcoin-probe-chain.ts";
import { probeSafe } from "./altcoin-probe-safe.ts";
import { describeScanError, openProbeStore, readProbeSnapshot } from "./altcoin-probe-worker.ts";
import { applyOnchainIngest, openOnchainDb, readOnchainSnapshot } from "./onchain-scan-ingest.ts";
import { ONCHAIN_PUSH_VERSION } from "./onchain-scan-types.ts";
import { RpcError, ScanRpc } from "./onchain-scan-rpc.ts";
import { readerFor, safeMessage } from "./onchain-scan-runner.ts";
import { redactRpcError, redactedRpcException, rpcSecrets } from "./rpc-error.ts";
import { openWatchCoinStore } from "./watch-coin-store.ts";
import { getWatchCoinData } from "./watch-coin-view.ts";
import { runWatchCoinCycle } from "./watch-coin-worker.ts";

const ankr = "https://rpc.ankr.com/bsc/AnkrKey_Z-91";
const blockpi = "https://bsc.blockpi.network/v1/rpc/BlockPi-Key_29";
const drpc = "https://lb.drpc.org/ogrpc?network=bsc&dkey=dRpc_7#secret";
const errorKey = "q7Tn5vLp92Xa4Hs8Qb6Cz3WrError";
const exceptionToken = "Z9hD7mLf06Rk3Dy5Jc4Bu1QsException";
const env = {
  HOME: "/nonexistent", WATCH_COIN_BSC_RPC: ankr + "," + blockpi, PROBE_ETH_RPC: drpc, ONCHAIN_SCAN_BASE_RPC: "short_9",
  PROBE_BSC_RPC: "https://rpc.example.com/v1/" + errorKey + "/ws",
};

test("a known wrapped key is masked before punctuation or a trailing QuickNode slash", () => {
  const dotted = "https://rpc.ankr.com/bsc/MySecret.\nPartTwo123: HTTP 429";
  assert.doesNotMatch(redactRpcError(dotted, ["MySecret.PartTwo123"]), /MySecret|PartTwo123/);
  for (const [url, ending, expected] of [
    ["https://rpc.ankr.com/bsc/MySecretPartTwo123", ": HTTP 429", ": HTTP 429"],
    ["https://rpc.ankr.com/bsc/MySecretPartTwo123", ". Request failed", ". Request failed"],
    ["https://node.quiknode.pro/MySecretPartTwo123/", "/: HTTP 429", ": HTTP 429"],
  ]) {
    const config = { HOME: env.HOME, WATCH_COIN_BSC_RPC: url };
    for (const newline of ["\n", "\r\n  "]) {
      const input = url.split("PartTwo123")[0] + newline + "PartTwo123" + ending;
      assert.equal(redactRpcError(input, rpcSecrets(config)), new URL(url).origin + newline + "***" + expected);
      if (ending.includes("429")) assert.match(describeScanError("CT", input, config), /节点限流[\s\S]*: HTTP 429/);
    }
  }
});

test("only the hex digits of single and double percent escapes are case insensitive", () => {
  const config = { HOME: env.HOME, DRPC_KEY: "KeyWith123+Secret", ALCHEMY_API_KEY: "Ab+C/De" };
  const secrets = rpcSecrets(config);
  for (const encoded of ["KeyWith123%2BSecret", "KeyWith123%2bSecret", "KeyWith123%252BSecret", "KeyWith123%252bSecret",
    "Ab%2BC%2FDe", "Ab%2bC%2fDe", "Ab%2bC%2FDe", "Ab%252BC%252FDe", "Ab%252bC%252fDe", "Ab%252BC%252fDe"]) {
    assert.equal(redactRpcError("bad " + encoded + " " + encoded, secrets), "bad *** ***");
    assert.equal(safeMessage(encoded, config), "***");
  }
  const other = "keyWith123%252bSecret Ab%2bc%2FDe %3a";
  assert.equal(redactRpcError(other, secrets), other);
});

test("path credentials ending in Error are extracted even when the name is trusted in diagnostics", () => {
  for (const key of [errorKey, "TransactionNotFoundError"]) {
    const secrets = rpcSecrets({ ...env, PROBE_BSC_RPC: "https://rpc.example.com/v1/" + key + "/ws" });
    assert.ok(secrets.includes(key));
    assert.equal(redactRpcError("invalid " + key, secrets), "invalid ***");
  }
});

test("unknown long tokens get no exemption for an Error or Exception suffix", () => {
  for (const token of [errorKey, exceptionToken, "RpcTransportDisconnectedException", "Http2ConnectionAbortedError",
    "TransactionNotFoundErrorExtra", "transactionNotFoundError"]) {
    assert.equal(redactRpcError("invalid " + token, []), "invalid ***");
  }
});

test("exact diagnostic names survive unless configured as credentials", () => {
  for (const name of ["TransactionNotFoundError", "TimeoutError", "AbortError", "TypeError", "RangeError", "SyntaxError",
    "FetchError", "RpcError", "TrackedHoldingUpstreamError", "MarketAlertDeliveryError"]) {
    const original = Object.assign(new Error("bad " + ankr), { name });
    const clean = redactedRpcException(original, env, [ankr]);
    assert.equal(clean.name, name);
    assert.equal(clean.message, "bad https://rpc.ankr.com");
    assert.equal(redactRpcError(name + ": retry", []), name + ": retry");
    assert.equal(redactRpcError(name, [name]), "***");
  }
});

test("newlines start independent RPC URLs and diagnostics, including the probe rate limit marker", () => {
  const first = "https://rpc.ankr.com/bsc/K";
  const origin = "https://rpc.ankr.com";
  assert.equal(redactRpcError(first + "nown\nsuffix", ["Knownsuffix"]), origin + "\n***");
  for (const newline of ["\n", "\r\n  "]) {
    for (const diagnostic of ["ERR_HTTP2_SESSION_CLOSED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "0x742d35Cc6634C0532925a3b844Bc454e4438f44e", "0x" + "aB91".repeat(16),
      "21653487", "Request failed", "HTTP 429", "block 21653487 not found"]) {
      assert.equal(redactRpcError(first + newline + diagnostic, []), origin + newline + diagnostic);
    }
    for (const second of ["rpc.ankr.com/bsc/KeyTwo", "https://rpc.ankr.com/bsc/KeyTwo", "wss://lb.drpc.org/?dkey=KeyTwo"]) {
      assert.equal(redactRpcError(first + newline + second, []), origin + newline + second.split(/\/(?:bsc|\?)/)[0]);
    }
    assert.match(describeScanError("CT", first + newline + "HTTP 429", env), /节点限流[\s\S]*HTTP 429/);
    assert.doesNotMatch(redactRpcError(first + "MySecret" + newline + "PartTwo123 failed", []), /MySecret|PartTwo123/);
  }
});

test("encoded shells and assignments are recognized up to two layers without decoding URL userinfo", () => {
  const key = "KeyWith123+Secret";
  const twice = value => encodeURIComponent(encodeURIComponent(value));
  const secrets = rpcSecrets({ HOME: env.HOME, DRPC_KEY: key });
  for (const value of [key, encodeURIComponent(key), twice(key)]) {
    assert.ok(secrets.includes(value));
    assert.equal(redactRpcError("error " + value, secrets), "error ***");
  }
  assert.equal(redactRpcError("dkey%253DKeyWith123%252BSecret", secrets), "dkey%253D***");
  assert.equal(redactRpcError("dkey%253dUnconfigured", []), "dkey%253d***");
  assert.equal(redactRpcError("https%253A%252F%252Frpc.ankr.com%252Fbsc%252FSecretSeg123", []), "https://rpc.ankr.com");
  for (const url of ["https://a%2Fb:p%3F%40ss@rpc.ankr.com/bsc/SecretSeg123", "wss://a%23b:p%2Fss@lb.drpc.org/?dkey=SecretSeg123"]) {
    for (const value of [url, encodeURIComponent(url), twice(url)]) {
      assert.equal(redactRpcError(value, []), new URL(url).origin);
    }
  }
});

const standalone = ["deadbeef".repeat(4), "12345678".repeat(3), "aBcDeFgH".repeat(4)];
test("standalone long hex, decimal and mixed-case tokens are masked before truncation", () => {
  for (const token of [...standalone, "12345678".repeat(4), "A".repeat(12) + "b".repeat(12)]) {
    assert.equal(redactRpcError(token, []), "***");
    assert.equal(redactRpcError(".".repeat(495) + token, []).slice(0, 500), ".".repeat(495) + "***");
  }
  const diagnostic = "Request failed at block 21934567 ERR_HTTP2_SESSION_CLOSED 0x" + "deadbeef".repeat(8);
  assert.equal(redactRpcError(diagnostic, []), diagnostic);
});

test("QuickNode bare hosts and the first non-public path segment are protected", () => {
  const host = "steady-node.ethereum.quiknode.pro";
  const path = "/mainnet/public/plaincredential/ws";
  const keys = rpcSecrets({ HOME: env.HOME, PROBE_ETH_RPC: "https://" + host + path });
  assert.equal(redactRpcError(host + path, []), host);
  assert.ok(rpcSecrets({ HOME: env.HOME }, [host + path]).includes("plaincredential"));
  assert.equal(redactRpcError("mainnet public plaincredential ws", keys), "mainnet public *** ws");
});

test("independent secret sources survive broken environment getters and enumeration", () => {
  const broken = { HOME: env.HOME, DRPC_KEY: "OtherSecret", PROBE_ETH_RPC: "https://node.test/v2/AnotherSecret" };
  const fail = () => { throw new Error("unavailable"); };
  Object.defineProperty(broken, "ALCHEMY_API_KEY", { get: fail });
  Object.defineProperty(broken, "WATCH_COIN_BASE_RPC", { get: fail, enumerable: true });
  const explicit = ["https://rpc.ankr.com/eth/ExplicitSecret"];
  const secrets = rpcSecrets(broken, explicit);
  assert.equal(redactRpcError("ExplicitSecret OtherSecret AnotherSecret", secrets), "*** *** ***");
  assert.ok(rpcSecrets(broken, new Proxy([], { get: fail })).includes("OtherSecret"));
  assert.equal(redactRpcError("ExplicitSecret OtherSecret", rpcSecrets(new Proxy(broken, { ownKeys: fail }), explicit)), "*** ***");
});

test("unknown token fallback preserves chain identifiers, system codes and ordinary words", () => {
  const diagnostics = [
    "tx 0x" + "abcdef01".repeat(8) + " reverted",
    "contract 0x742d35Cc6634C0532925a3b844Bc454e4438f44e failed",
    "ERR_HTTP2_SESSION_CLOSED UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "abcdefghijklmnopqrstuvwxyz".slice(0, 12).repeat(3),
  ].join(" ");
  assert.equal(redactRpcError(diagnostics, []), diagnostics);
  for (const token of ["mqKu2HY7_cLA8938iFbvRWMvJF", "b94381af870d8d284ca19efd", "YtRpsvUmJINhAzjeQmlGLxBw"]) {
    assert.equal(redactRpcError("bad " + token, []), "bad ***");
  }
  const configured = "0x" + "aa".repeat(32);
  assert.equal(redactRpcError(configured, [configured]), "***");
});

test("known credentials exclude short userinfo and public route labels, and cover inner path keys", () => {
  const keys = rpcSecrets({ HOME: env.HOME, DRPC_KEY: "abc",
    WATCH_COIN_BASE_RPC: "https://a:b@1rpc.io/bnb,https://rpc.example/api",
    PROBE_BSC_RPC: "https://rpc.example.com/mainnet/testnet/api/jsonrpc/public/ws/wss,https://rpc.example.com/v1/SecretSeg123/ws",
    ONCHAIN_SCAN_ETH_RPC: "https://rpc.ankr.com/eth/plainword/ws",
  }, ["https://bsc.blockpi.network/v1/rpc/anotherkey/ws", "https://rpc.test/v2/morekeys/eth", "https://rpc.test/v3/thirdkey/eth"]);
  assert.ok(keys.every(k => k.length >= 6));
  const publicText = "swap bnb on bsc failed api mainnet testnet jsonrpc public ws wss abc";
  assert.equal(redactRpcError(publicText, [...keys, "a", "b", "bnb"]), publicText);
  assert.equal(redactRpcError("SecretSeg123 plainword anotherkey morekeys thirdkey", keys), "*** *** *** *** ***");
  const key = "abc+def/:@";
  const encoded = encodeURIComponent(key);
  assert.equal(redactRpcError(key + " " + encoded, rpcSecrets({ DRPC_API_KEY: key })), "*** ***");
});

test("encoded, escaped, scheme-less and line-wrapped RPC URLs keep the host only", () => {
  const values = [
    "https://rpc.ankr.com/bsc/SecretK", "https://bsc.blockpi.network/v1/rpc/SecretK",
    "https://eth-mainnet.g.alchemy.com/v2/SecretK", "https://lb.drpc.org/ogrpc?network=bsc&dkey=SecretK",
    "https://bsc-rpc.publicnode.com/path/SecretK", "wss://lb.drpc.org/eth?key=SecretK",
  ];
  for (const url of values) {
    const { host, origin } = new URL(url);
    for (const variant of [encodeURIComponent(url), url.replaceAll("/", "\\/"), url.replaceAll("/", "\\u002f")]) {
      assert.equal(redactRpcError("bad " + variant, []), "bad " + origin);
    }
    assert.equal(redactRpcError(url.split("://")[1], []), host);
  }
  for (const value of ["%3Fnetwork%3Dbsc%26dkey%3DSecretK", "dkey=SecretK", "dkey\\u003dSecretK",
    "dkey%3dSecretK", "/v1/rpc/SecretK", "/v3/SecretK"]) {
    assert.doesNotMatch(redactRpcError(value, []), /SecretK/);
  }
  for (const newline of ["\n", "\r\n  "]) {
    const clean = redactRpcError("https://rpc.ankr.com/bsc/MySecret" + newline + "PartTwo123 failed", []);
    assert.match(clean, /rpc\.ankr\.com/);
    assert.doesNotMatch(clean, /MySecret|PartTwo123/);
    assert.match(clean, / failed$/);
  }
});

test("URL redaction preserves enclosing punctuation and IPv6 brackets", () => {
  for (const [open, close] of [["(", ")"], ["'", "'"], ["[", "]"], ["{", "}"], ["('", "'),"]]) {
    assert.equal(redactRpcError(open + ankr + close + " end", []), open + "https://rpc.ankr.com" + close + " end");
  }
  assert.equal(redactRpcError("http://[::1]", []), "http://[::1]");
  assert.equal(redactRpcError("[http://[::1]:8080/path]", []), "[http://[::1]:8080]");
});

test("failed conversions and secret discovery never expose the original error or escape the boundary", () => {
  const fail = () => { throw new Error("SecretK"); };
  for (const error of [Object.create(null), { toString: fail }, Object.defineProperty(new Error(), "message", { get: fail })]) {
    assert.equal(redactRpcError(error), "[redaction failed]");
  }
  assert.equal(redactRpcError("SecretK", new Proxy([], { get: fail })), "[redaction failed]");
  const broken = Object.defineProperty({ DRPC_KEY: "SecretK" }, "HOME", { get: fail });
  assert.equal(redactRpcError("failed SecretK", rpcSecrets(broken)), "failed ***");
  assert.doesNotThrow(() => rpcSecrets(new Proxy({}, { get: fail })));
});

test("unavailable home directory still allows configured keys and typed scanner errors", async (t) => {
  const mock = t.mock.method(os, "homedir", () => { throw new Error("no home"); });
  syncBuiltinESMExports();
  try {
    const injected = { DRPC_KEY: "InjectedKey", PROBE_ETH_RPC: ankr };
    assert.equal(redactRpcError("InjectedKey AnkrKey_Z-91", rpcSecrets(injected)), "*** ***");
    const fetcher = async () => Response.json({ error: { code: 429, message: "limit InjectedKey" } });
    assert.equal(safeMessage("limit InjectedKey", injected), "limit ***");
    const scanner = new ScanRpc("bsc", ankr, fetcher, { reserve() {}, failure() {} }, { env: injected });
    await assert.rejects(scanner.latest(), error => error instanceof RpcError && error.transient &&
      error.kind === "rate_limit" && error.message.endsWith("limit ***"));
    assert.ok(mock.mock.callCount() >= 2);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("explicit env reaches RPC readers, preserves exception names and scanner retry classification", async () => {
  const injected = { HOME: env.HOME, DRPC_KEY: "InjectedKey", ONCHAIN_SCAN_BSC_RPC: "https://node.test" };
  for (const name of ["TimeoutError", "AbortError"]) {
    const fetcher = async () => { throw new DOMException("failed InjectedKey", name); };
    const expected = { name, message: "failed ***" };
    await assert.rejects(new ChainReader("bsc", [ankr], fetcher, 200, undefined, injected).latest(), expected);
    await assert.rejects(probeSafe("bsc", "0x" + "1".repeat(40), { fetcher, env: injected }), expected);
  }
  let attempts = 0;
  const fetcher = async () => Response.json({ error: { code: 429, message: "limit InjectedKey" } });
  const meter = { reserve() { attempts++; }, failure() {} };
  const { reader } = readerFor("bsc", { ...injected, ONCHAIN_SCAN_RPC_ATTEMPTS: "2", ONCHAIN_SCAN_RPC_BACKOFF_MS: "0" }, fetcher, meter);
  await assert.rejects(reader.latest(), { kind: "rate_limit", transient: true, message: "bsc eth_blockNumber rpc 429: limit ***" });
  assert.equal(attempts, 2);
  const error = Object.defineProperty({ code: 429 }, "message", { get() { throw new Error("InjectedKey"); } });
  const badReply = async () => ({ ok: true, json: async () => ({ error }) });
  await assert.rejects(new ScanRpc("bsc", ankr, badReply, meter).latest(), error =>
    error instanceof RpcError && error.kind === "rate_limit" && error.message.endsWith("[redaction failed]"));
});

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
    "market-signals-worker.ts": `export const runMarketSignalsCycle = () => ({ errors: ['short_9', ...${JSON.stringify(standalone)}.map(t => '.'.repeat(495) + t)] });`,
    "watch-coin-worker.ts": `export const runWatchCoinCycles = () => [{ errors: [process.env.WATCH_COIN_BSC_RPC,
      "invalid ${errorKey}", "invalid ${exceptionToken}", "TransactionNotFoundError"] }];`,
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
  assert.deepEqual(logs["watch.coin.done"].errors, [
    "https://rpc.ankr.com,https://bsc.blockpi.network", "invalid ***", "invalid ***", "TransactionNotFoundError",
  ]);
  assert.deepEqual(logs["market.signals.done"].errors, ["***", ...standalone.map(() => ".".repeat(495) + "***")]);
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
    ? Response.json({ error: { message: `invalid ${errorKey} ${exceptionToken} at ${blockpi} short_9` } })
    : new Response(null, { status: 503 });
  const result = await runWatchCoinCycle({ env: config, store, fetchImpl, pushSink() {} });
  const message = "eth_blockNumber: invalid *** *** at https://bsc.blockpi.network ***";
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
