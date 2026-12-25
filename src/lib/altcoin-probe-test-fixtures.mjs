// Offline DEMO transfers and the real case worker, with a private outbox and simulated RPC / model responses.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProbeStore, readProbeSnapshot, runAltcoinProbeCycle } from "./altcoin-probe-worker.ts";
import { openMarketSignalsStore } from "./market-signals.ts";

const chain = "ethereum";
const baseMs = Date.UTC(2026, 11, 12);
const { rows } = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const hots = (exchange, inferred) =>
  rows.filter(r => r[0] === chain && r[2] === exchange && r[4] === "exchange_hot" && r[5].endsWith(":eoa") === inferred).map(r => r[1]);
const [real, real2] = hots("OKX", false); // OKX hot wallets labelled on Ethereum
const [infer] = hots("OKX", true); // OKX hot wallet known only by cross-chain inference
const [iby] = hots("Bybit", true);
const hot = "0xf89d7b9c864f589bbf53a82105107622b35eaa40"; // Bybit: Hot Wallet (Etherscan)
const dep = "0x5cbd15d48ac85035f57736dffd3f279f923d267d"; // ByBit Deposit (Etherscan)
const ws = "0x7e65bb7ae3e7bf4fc08fbf9ecf06816cb1882320"; // 2/3 WalletSimple multisig
const binance = "0x690c3eebf6ee237f00fc96f9766282f096c191cc"; // Binance 151
const addr = (i) => "0x" + i.toString(16).padStart(40, "0");
const hash = (i) => "0x" + BigInt(i).toString(16).padStart(64, "0");
const hex = (i) => "0x" + i.toString(16);
const u = addr(100), v = addr(101), token = addr(5500);
const tr = (from, to, i, amount) => ({
  chain, from, to, amount, tx: hash(100000 + i), blockNumber: 100000 + i, blockHash: hash(100000 + i), transactionIndex: 7,
  logIndex: i, rawAmount: String(BigInt(amount) * 10n ** 18n), decimals: 18, atMs: baseMs + i * 12000,
});
export { addr, baseMs, binance, chain, dep, hot, iby, infer, real, real2, token, tr, u, v, ws };

async function runRound(dir, nowMs, { txs, safes = [], ownersUnavailable = false, price = 1, model, prepare }, rewritesHistory = false) {
  const env = { MARKET_SIGNALS_DB: join(dir, "signals.sqlite"), ALTCOIN_PROBE_PUSH: "1", ALTCOIN_PROBE_RPC_MIN_INTERVAL_MS: "0" };
  // A round that changes blocks an earlier round already read (no chain does that beyond a reorg) reads the whole
  // window, as the worker did before it kept read blocks (PM #95 base-route); every other round reads incrementally.
  if (rewritesHistory) env.ALTCOIN_PROBE_INCREMENTAL = "0";
  if (model) Object.assign(env, { AI_SUMMARY_BASE_URL: "https://example.invalid", AI_SUMMARY_API_KEY: "fixture" });
  const safeCalls = [], prompts = [];
  const header = (b) => ({ number: hex(b), timestamp: hex(baseMs / 1000 + 12 * (b - 100000)), hash: hash(b) });
  const topic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const fetchImpl = async (url, request = {}) => {
    if (url.includes("/ticker/24hr") || url.includes("/futures/data/")) return Response.json([]);
    if (url.includes("/klines")) return Response.json([[baseMs, "0", "0", "0", String(price)]]);
    if (url.includes("hyperliquid")) return Response.json({});
    const p = JSON.parse(request.body);
    if (url.includes("/chat/completions")) {
      prompts.push(p.messages.at(-1).content);
      return Response.json({ choices: [{ message: { content: JSON.stringify(model) } }] });
    }
    if (Array.isArray(p)) return Response.json(p.map(b => ({ id: b.id, result: header(Number(b.params[0])) })));
    const ok = (result) => Response.json({ id: p.id, result });
    if (p.method === "eth_blockNumber") return ok(hex(100000 + (nowMs - baseMs) / 12000));
    if (p.method === "eth_getBlockByNumber") return ok(header(Number(p.params[0])));
    if (p.method === "eth_getTransactionCount") return ok("0x0");
    if (p.method === "eth_getLogs") {
      const f = p.params[0];
      return ok(txs.filter(t => t.blockNumber >= Number(f.fromBlock) && t.blockNumber <= Number(f.toBlock)).map(t => ({
        blockNumber: hex(t.blockNumber), blockHash: t.blockHash, transactionHash: t.tx, transactionIndex: hex(t.transactionIndex),
        logIndex: hex(t.logIndex), data: hash(t.rawAmount), topics: [topic, hash(t.from), hash(t.to)],
      })));
    }
    if (p.method === "eth_call") {
      const [{ to, data }] = p.params;
      if (data === "0x313ce567") return ok(hex(18));
      if (data === "0x18160ddd") return ok(hash(10n ** 27n));
      if (data === "0xe75235b8" || data === "0xa0e67e2b") {
        safeCalls.push([to, data === "0xe75235b8" ? "threshold" : "owners"]);
        if (data === "0xa0e67e2b" && ownersUnavailable) return new Response(null, { status: 503 });
        if (safes.includes(to)) return ok(data === "0xe75235b8" ? hash(2)
          : "0x" + [32, 3, 11011, 11012, 11013].map(x => hash(x).slice(2)).join(""));
      }
      return ok("0x");
    }
    throw new Error("unknown mock " + p.method);
  };
  const store = openProbeStore(join(dir, "probe.sqlite"));
  try {
    prepare?.(store.db, nowMs);
    store.open({ id: "DEMO-" + baseMs, symbol: "DEMO", perp: "DEMOUSDT", trigger: "exit", openedAtMs: baseMs });
    store.saveContracts("DEMO", [{ chain, address: token }], baseMs);
    const run = await runAltcoinProbeCycle({ env, fetchImpl, nowMs, store });
    assert.deepEqual(run.errors, []);
    const card = readProbeSnapshot(nowMs, store).cases[0] ?? null;
    const signals = openMarketSignalsStore(env.MARKET_SIGNALS_DB);
    try {
      const events = signals.readAfter(0, 20).map(r => r.event);
      return { card, events, queued: run.pushed, safeCalls, prompts };
    } finally { signals.close(); }
  } finally { store.close(); }
}

// Reopen the same SQLite files each minute to test persisted cards and deduplication across restarts.
export async function cycles(rounds) {
  const dir = mkdtempSync(join(tmpdir(), "probe-cycle-"));
  const previousLabelDb = process.env.PROBE_LABEL_DB;
  process.env.PROBE_LABEL_DB = ":memory:";
  try {
    const results = [];
    const key = (t) => `${t.blockNumber}:${t.logIndex}`;
    const known = new Map();
    let rewritten = false;
    for (const [i, round] of rounds.entries()) {
      const nowMs = baseMs + 3600_000 + i * 60_000;
      const head = 100000 + (nowMs - baseMs) / 12000;
      const current = new Map(round.txs.map(t => [key(t), JSON.stringify(t)]));
      // Once a round changes, drops or adds a log in a block the previous round read outside the smallest reorg
      // overlap (64 blocks, Ethereum; Base and BSC re-read more), the fake chain is no longer a chain.
      rewritten ||= [...known].some(([k, v]) => Number(k.split(":")[0]) <= head - 64 - 5 && current.get(k) !== v) ||
        [...current].some(([k]) => i > 0 && !known.has(k) && Number(k.split(":")[0]) <= head - 64 - 5);
      for (const [k, v] of current) known.set(k, v);
      const result = await runRound(dir, nowMs, round, rewritten);
      assert.equal(result.events.length, (results.at(-1)?.events.length ?? 0) + result.queued);
      results.push(result);
    }
    return results;
  } finally {
    if (previousLabelDb === undefined) delete process.env.PROBE_LABEL_DB;
    else process.env.PROBE_LABEL_DB = previousLabelDb;
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function cycle(txs, options) {
  return (await cycles([{ txs, ...options }]))[0];
}
