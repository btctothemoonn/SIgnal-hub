import { sharedSocketFactory } from "./market-stream-share.mjs";
import { getMarketAlertsConfig } from "../src/lib/market-alerts-config.ts";
import { startVolatilityWebSocketWorker } from "../src/lib/market-alerts-binance.ts";
import { createMarketAlertDeliverer } from "../src/lib/market-alerts-delivery.ts";
import { writeMarketAlertKlineChart } from "../src/lib/market-alerts-chart.ts";
import {
  installWorkerShutdown,
  loadWorkerEnv,
  logWorker,
  waitFor,
} from "./market-alerts-worker-runtime.mjs";

await loadWorkerEnv();
const controller = new AbortController();
installWorkerShutdown(controller, "market.volatility_ws");
const once = process.argv.includes("--once");
const config = getMarketAlertsConfig(process.env);
const deliverAlert = createMarketAlertDeliverer({ env: process.env });

if (!config.enabled) {
  logWorker("market.volatility_ws.disabled");
  process.exit(0);
}

const path = process.env.MARKET_VOLATILITY_SHARED_SOCKET;
const createWebSocket = !once && path ? sharedSocketFactory(path) : undefined;
let failures = 0;
do {
  try {
    logWorker("market.volatility_ws.start", { once });
    const result = await startVolatilityWebSocketWorker({
      createWebSocket,
      config,
      deliverAlert,
      writeChart: writeMarketAlertKlineChart,
      once,
      signal: controller.signal,
    });
    logWorker("market.volatility_ws.done", result);
    failures = 0;
  } catch (error) {
    failures += 1;
    logWorker("market.volatility_ws.error", {
      error: error instanceof Error ? error.message : String(error),
    });
    if (once) process.exitCode = 1;
  }
  if (!once && !controller.signal.aborted) {
    await waitFor(Math.min(60_000, 3_000 * 2 ** Math.max(0, Math.min(failures - 1, 5))), controller.signal);
  }
} while (!once && !controller.signal.aborted);
