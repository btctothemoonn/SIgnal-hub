// 独立链上扫描 worker — runs on the Orca compute node only (never on the HK VPS).
// Loop: every 30 s check which chains are due (BSC/ETH 15 min, Base 3 min by default), scan, detect, track sub-wallets,
// push a signed snapshot to the VPS. Settings: ~/.config/signal-hub/onchain-scan.env (or ONCHAIN_SCAN_ENV_FILE).
// One scanner per database: a second instance (e.g. a manual --once next to the service) exits without scanning.
//   node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-worker.mjs [--once] [--no-push]
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { createLabelLookup, openProbeLabelDb } from "../src/lib/altcoin-probe-labels.ts";
import { SCAN_CHAINS, scanDataDir, scanRpc } from "../src/lib/onchain-scan-config.ts";
import { runOnchainScanTick, safeMessage } from "../src/lib/onchain-scan-runner.ts";
import { openScanStore } from "../src/lib/onchain-scan-store.ts";
import { loadScanEnv } from "./onchain-scan-env.mjs";
import { installWorkerShutdown, logWorker, waitFor } from "./market-alerts-worker-runtime.mjs";

process.umask(0o077);
loadScanEnv();
const once = process.argv.includes("--once");
const push = !process.argv.includes("--no-push");
const controller = new AbortController();
installWorkerShutdown(controller, "onchain.scan");
const store = openScanStore();
const LOCK_STALE_MS = 15 * 60_000;
const holder = () => ({ owner, pid: process.pid, host: hostname(), atMs: Date.now() });
const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const alive = (h) => {
  if (h.host !== hostname()) return true;
  try { process.kill(h.pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
};
const lock = store.acquireLock(holder(), LOCK_STALE_MS, alive);
if (!lock.ok) {
  logWorker("onchain.scan.locked", { holder: { pid: lock.holder.pid, host: lock.holder.host, atMs: lock.holder.atMs } });
  store.close();
  process.exit(1);
}
// Labels: the curated exchange list ships with the code; an optional copy of the VPS label DB can sit next to the store.
const labelDb = openProbeLabelDb(process.env.ONCHAIN_SCAN_LABEL_DB?.trim() || join(scanDataDir(process.env), "probe-labels.sqlite"));
createLabelLookup(labelDb);
// Node mode per chain (public / alchemy / custom), re-read every tick: an Alchemy key file that appears later is used
// from the next tick on, without a restart. A change is logged on its own line.
const rpcModes = () => Object.fromEntries(SCAN_CHAINS.map((c) => [c, scanRpc(c, process.env).mode]));
let modes = rpcModes();
logWorker("onchain.scan.start", { db: store.path, once, push, rpc: modes });
// The lease is renewed every minute, also during a long tick; if another process took the lock, stop at once.
const lease = setInterval(() => {
  if (!store.refreshLock(owner, Date.now())) {
    logWorker("onchain.scan.lock_lost", {});
    clearInterval(lease);
    controller.abort();
    process.exit(1);
  }
}, 60_000);
lease.unref();
try {
  do {
    if (!store.refreshLock(owner, Date.now())) { logWorker("onchain.scan.lock_lost", {}); process.exitCode = 1; break; }
    const now = rpcModes();
    if (JSON.stringify(now) !== JSON.stringify(modes)) { logWorker("onchain.scan.rpc_mode", { from: modes, to: now }); modes = now; }
    try {
      const summary = await runOnchainScanTick({ env: process.env, fetchImpl: fetch, store, labelDb, push, force: once });
      const scanned = summary.chains.filter((c) => c.scanned || c.error);
      if (scanned.length || summary.push || summary.subwallets) {
        logWorker("onchain.scan.tick", {
          chains: scanned.map((c) => ({ chain: c.chain, logs: c.result?.logs, added: c.result?.added, from: c.result?.fromBlock, to: c.result?.toBlock, behind: c.result?.behind,
            withdrawals: c.withdrawals, batches: c.batches, clusters: c.clusters, safes: c.safes, waitingForPrice: c.waitingForPrice, error: c.error })),
          rpc: modes, prices: summary.prices, subwallets: summary.subwallets, push: summary.push,
          usage: { day: summary.usage.day, cu: summary.usage.cu, cap: summary.usage.capCu, month: summary.usage.monthCu, usd: Number(summary.usage.usd.toFixed(4)), headers: summary.usage.headerCalls, breaker: summary.usage.breaker },
        });
      }
    } catch (error) {
      logWorker("onchain.scan.error", { error: safeMessage(error, process.env) });
      if (once) process.exitCode = 1;
    }
    if (!once) await waitFor(30_000, controller.signal);
  } while (!once && !controller.signal.aborted);
} finally {
  clearInterval(lease);
  store.releaseLock(owner);
  labelDb.close();
  store.close();
}
