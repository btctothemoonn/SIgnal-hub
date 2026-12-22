// Replay real blocks through the independent scanner on public nodes (no key needed) and print what it found.
//   node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-replay.mjs \
//     --chain base --from 70300000 --to 70345000 --price O=0.836 [--record out.json] [--db /tmp/replay.sqlite]
// --record writes every attempt of the run in order, failures included (HTTP 429, JSON-RPC errors, network errors):
// the acceptance test serves each request's outcomes back in the same order, so the offline run takes the same path.
// The node is the chain's public node unless ONCHAIN_SCAN_<CHAIN>_RPC is set; Alchemy is not used here. Transient
// failures are retried by the scanner's own client (ONCHAIN_SCAN_RPC_ATTEMPTS=5 here), so every attempt is metered.
// A custom ONCHAIN_SCAN_<CHAIN>_RPC that is not a known free public node is treated as paid: every request is also
// reserved in the production budget (the worker's DB, real UTC day and month), so a replay cannot pass the caps.
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_SPECS, isFreeRpc, scanBudget } from "../src/lib/onchain-scan-config.ts";
import { RpcMeter } from "../src/lib/onchain-scan-meter.ts";
import { replayRange } from "../src/lib/onchain-scan-replay.ts";
import { openScanStore } from "../src/lib/onchain-scan-store.ts";
import { contractsOn } from "../src/lib/onchain-scan-config.ts";
import { batches, contractClusters } from "../src/lib/onchain-scan-detect.ts";
import { loadScanEnv } from "./onchain-scan-env.mjs";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const chain = arg("chain");
if (!CHAIN_SPECS[chain]) throw new Error("--chain bsc|ethereum|base");
const prices = Object.fromEntries((process.argv.flatMap((a, i) => process.argv[i - 1] === "--price" ? [a] : [])).map((p) => { const [s, v] = p.split("="); return [s, Number(v)]; }));
const key = chain === "ethereum" ? "ETH" : chain.toUpperCase();
// RPC_POOL_MODE=off: the replay reads exactly the node named here, never the shared RPC pool (PM #95 R1).
const env = { ...process.env, RPC_POOL_MODE: "off", ALCHEMY_API_KEY: "", ONCHAIN_SCAN_ALCHEMY_KEY_FILE: "/nonexistent", ONCHAIN_SCAN_RPC_ATTEMPTS: "5",
  [`ONCHAIN_SCAN_${key}_RPC`]: process.env[`ONCHAIN_SCAN_${key}_RPC`] || CHAIN_SPECS[chain].publicUrl };
const recorded = [];
let attempts = 0;
const fetchImpl = async (url, init) => {
  attempts++;
  let res, text;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    text = await res.text();
  } catch (error) {
    recorded.push({ body: init?.body ?? null, error: error?.name === "TimeoutError" ? "timeout" : "network" });
    throw error;
  }
  recorded.push({ body: init?.body ?? null, status: res.status, response: text });
  return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
};
const store = openScanStore(arg("db") ?? ":memory:");
// A custom node may be paid: then every request also passes the production budget (worker's DB, real clock).
let prodStore = null, budget;
if (!isFreeRpc(env[`ONCHAIN_SCAN_${key}_RPC`])) {
  const prodEnv = { ...process.env };
  loadScanEnv(prodEnv);
  prodStore = openScanStore(undefined, prodEnv);
  budget = new RpcMeter(prodStore, scanBudget(prodEnv), Date.now);
  console.error(`custom node: requests are billed to the production budget in ${prodStore.path}`);
}
const labelDb = new DatabaseSync(":memory:");
const t0 = Date.now();
const out = await replayRange({ chain, fromBlock: Number(arg("from")), toBlock: Number(arg("to")), prices, store, labelDb, fetchImpl, env, budget });
console.log(JSON.stringify({ chain, steps: out.steps, startUtc: new Date(out.startMs).toISOString(), endUtc: new Date(out.endMs).toISOString(), wallMs: Date.now() - t0,
  logs: store.logCount(chain), httpAttempts: attempts, usage: out.usage }));
for (const c of contractsOn(chain)) {
  for (const b of batches(store, chain, c.address)) {
    const x = b.summary;
    console.log("BATCH", c.symbol, JSON.stringify({ id: b.id, status: b.status, source: b.source, origin: b.originTx && { exchange: b.originExchange, tx: b.originTx, amount: b.originAmount },
      recipients: x?.recipients, legs: x?.legs, distributed: x?.distributed, remaining: x?.remaining, fresh: x?.freshRecipients, growth: x?.growth.map((g) => g.recipients).join("→"),
      span: x?.firstLegMs && x?.lastLegMs ? `${new Date(x.firstLegMs).toISOString()} → ${new Date(x.lastLegMs).toISOString()}` : null, followUps: x?.followUps }));
  }
  for (const cl of contractClusters(store, chain, c.address, store.chainNow(chain))) {
    console.log("MULTISIG", c.symbol, JSON.stringify({ id: cl.id, owners: cl.owners.length, signerSource: cl.signerSource, safes: cl.safes.map((s) => [s.address, s.threshold, Math.round(s.withdrawn), s.balance === null ? null : Math.round(s.balance)]),
      byExchange: cl.byExchange.map((x) => [x.exchange, Math.round(x.amount), x.transfers]), total: Math.round(cl.total), firstUtc: new Date(cl.firstMs).toISOString(), lastUtc: new Date(cl.lastMs).toISOString() }));
  }
  const w = store.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS a FROM withdrawal WHERE chain=? AND contract=?").get(chain, c.address);
  console.log("WITHDRAWALS", c.symbol, w.n, Math.round(w.a));
}
const q = store.db.prepare("SELECT status, COUNT(*) AS n FROM safe_queue GROUP BY status").all();
console.log("SAFE_QUEUE", JSON.stringify(q), "SIGNERS", JSON.stringify(store.db.prepare("SELECT source, COUNT(*) AS n FROM safe_signers GROUP BY source").all()));
if (arg("record")) writeFileSync(arg("record"), JSON.stringify(recorded));
store.close();
prodStore?.close();
