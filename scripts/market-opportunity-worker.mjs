import { getMarketAlertsConfig } from "../src/lib/market-alerts-config.ts";
import { getMarketAlertsStore, closeMarketAlertsStore } from "../src/lib/market-alerts-store.ts";
import { isMarketLegacyAiEnabled } from "../src/lib/market-opportunity-config.ts";
import { runMarketOpportunityScan } from "../src/lib/market-opportunity-worker.ts";
import { runMarketBriefCheck } from "../src/lib/market-alert-brief-worker.ts";
import { MARKET_BRIEF_INTERVAL_MS } from "../src/lib/market-alert-brief-types.ts";
import { runMarketSignalsCycle } from "../src/lib/market-signals-worker.ts";
import { runWatchCoinCycles } from "../src/lib/watch-coin-worker.ts";
import { runAltcoinProbeCycle } from "../src/lib/altcoin-probe-worker.ts";
import { redactRpcError } from "../src/lib/rpc-error.ts";
import { startRpcLocalMeter, stopRpcLocalMeter } from "../src/lib/rpc-local-meter.ts";
import {
  installWorkerShutdown,
  loadWorkerEnv,
  logWorker,
  nextWorkerDelay,
  waitFor,
} from "./market-alerts-worker-runtime.mjs";

await loadWorkerEnv();
const controller = new AbortController();
installWorkerShutdown(controller, "market.opportunity");
const once = process.argv.includes("--once");
const config = getMarketAlertsConfig(process.env);

function safeError(error) {
  return redactRpcError(error).slice(0, 500);
}

if (!config.enabled) {
  logWorker("market.opportunity.disabled");
  process.exit(0);
}

// RPC usage of watch-coin and altcoin-probe (docs/rpc-usage.md): counted in memory, written once a minute off the event
// loop, and drained (at most 2 s) when the loops below stop.
startRpcLocalMeter(process.env);

// Independent async loop: summarization must not delay the market scan cadence.
const briefTask = isMarketLegacyAiEnabled() ? (async () => {
  do {
    let nextCheckAt = Date.now() + MARKET_BRIEF_INTERVAL_MS;
    try {
      const result = await runMarketBriefCheck({ signal: controller.signal });
      nextCheckAt = result.nextCheckAt ?? nextCheckAt;
      logWorker("market.brief.done", result.error ? { ...result, error: safeError(result.error) } : result);
    } catch (error) {
      logWorker("market.brief.error", { error: safeError(error) });
    }
    if (!once) await waitFor(Math.max(1000, nextCheckAt - Date.now()), controller.signal);
  } while (!once && !controller.signal.aborted);
})() : null;

// Rule-based signals (positioning watches, run lifecycle, outcome tracking) on their own cadence.
const SIGNALS_INTERVAL_MS = 5 * 60_000;
const signalsTask = (async () => {
  do {
    const startedAt = Date.now();
    try {
      const result = await runMarketSignalsCycle({ context: {} });
      logWorker("market.signals.done", {
        durationMs: Date.now() - startedAt,
        ...result,
        errors: result.errors.slice(0, 5).map(safeError),
        errorCount: result.errors.length,
      });
    } catch (error) {
      logWorker("market.signals.error", { error: safeError(error) });
    }
    if (!once) await waitFor(nextWorkerDelay(SIGNALS_INTERVAL_MS, startedAt), controller.signal);
  } while (!once && !controller.signal.aborted);
})();

// 重点监控币 (/watch): market, Bithumb, on-chain transfers and balances. Its own loop, so a slow RPC never delays
// the signals cycle. The free BSC node keeps ~1.5 days of logs, so this must keep running every five minutes.
const WATCH_COIN_INTERVAL_MS = 5 * 60_000;
const watchCoinTask = (async () => {
  do {
    const startedAt = Date.now();
    try {
      // One line per coin (WATCH_COINS), each failing on its own inside the cycle.
      for (const result of await runWatchCoinCycles()) {
        logWorker("watch.coin.done", { ...result, errors: result.errors.slice(0, 5).map(safeError) });
      }
    } catch (error) {
      logWorker("watch.coin.error", { error: safeError(error) });
    }
    if (!once) await waitFor(nextWorkerDelay(WATCH_COIN_INTERVAL_MS, startedAt), controller.signal);
  } while (!once && !controller.signal.aborted);
})();

// 山寨尽调 (/alerts): on-chain due diligence for coins the runner board flags. Own loop: RPC reads can be slow.
const ALTCOIN_PROBE_INTERVAL_MS = 15 * 60_000;
const altcoinProbeTask = (async () => {
  do {
    const startedAt = Date.now();
    try {
      const result = await runAltcoinProbeCycle();
      logWorker("altcoin.probe.done", { ...result, durationMs: Date.now() - startedAt, errors: result.errors.slice(0, 5).map(safeError) });
    } catch (error) {
      logWorker("altcoin.probe.error", { error: safeError(error) });
    }
    if (!once) await waitFor(nextWorkerDelay(ALTCOIN_PROBE_INTERVAL_MS, startedAt), controller.signal);
  } while (!once && !controller.signal.aborted);
})();

do {
  const cycleStartedAt = Date.now();
  try {
    logWorker("market.opportunity.start", { reason: once ? "once" : "interval" });
    const result = await runMarketOpportunityScan({ store: getMarketAlertsStore(), mode: isMarketLegacyAiEnabled() ? "legacy" : "push-only" });
    logWorker("market.opportunity.done", {
      durationMs: Date.now() - cycleStartedAt,
      ...result,
    });
  } catch (error) {
    logWorker("market.opportunity.error", { error: safeError(error) });
    if (once) process.exitCode = 1;
  }
  if (!once && !controller.signal.aborted) {
    await waitFor(nextWorkerDelay(60_000, cycleStartedAt), controller.signal);
  }
} while (!once && !controller.signal.aborted);
await briefTask;
await signalsTask;
await watchCoinTask;
await altcoinProbeTask;
await stopRpcLocalMeter();
closeMarketAlertsStore();
