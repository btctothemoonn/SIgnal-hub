import { randomUUID } from 'node:crypto';
import { openOpsPushOutbox } from '../src/lib/ops-watchdog-push.ts';
import { getWebPushConfig } from '../src/lib/web-push-config.ts';
import { openWebPushStore } from '../src/lib/web-push-store.ts';
import { openMarketAlertsStore } from '../src/lib/market-alerts-store.ts';
import { createWebPushSender } from '../src/lib/web-push-sender.ts';
import { openHynixPremiumPushStore } from '../src/lib/hynix-premium-push.ts';
import { openMarketSignalsStore } from '../src/lib/market-signals.ts';
import { createHoldingPushSource, createHynixPushSource, createMarketPushSource, createNewsPushSource, createSignalsPushSource, runWebPushCycle } from '../src/lib/web-push-worker.ts';
import { loadWorkerEnv, installWorkerShutdown, waitFor, nextWorkerDelay, logWorker } from './market-alerts-worker-runtime.mjs';
import { createPushWaker } from '../src/lib/web-push-wake.ts';
await loadWorkerEnv();
const controller = new AbortController(); installWorkerShutdown(controller, 'web.push');
const once = process.argv.includes('--once'); const owner = randomUUID();
const config = getWebPushConfig(); const pushStore = openWebPushStore();
let market;
let hynix;
let signals;
let holding;
let ops;
let waker;
try {
  if (!config.enabled || !config.configured) {
    pushStore.setWorkerHealth({ status: config.enabled ? 'error' : 'disabled', updatedAt: new Date().toISOString(), errorCode: config.enabled ? config.errorCode : null, counts: pushStore.readDeliveryCounts() });
    logWorker(config.enabled ? 'web.push.not_configured' : 'web.push.disabled');
    if (!once) while (!controller.signal.aborted) { await waitFor(10000, controller.signal); pushStore.setWorkerHealth({ status: config.enabled ? 'error' : 'disabled', updatedAt: new Date().toISOString(), errorCode: config.enabled ? config.errorCode : null, counts: pushStore.readDeliveryCounts() }); }
  } else {
    market = openMarketAlertsStore();
    hynix = openHynixPremiumPushStore();
    signals = openMarketSignalsStore();
    const { openHoldingMonitorStore } = await import('../src/lib/holding-monitor-store.ts');
    holding = openHoldingMonitorStore();
    ops = openOpsPushOutbox();
    const marketSource = createMarketPushSource(market, signals), newsSource = createNewsPushSource(), hynixSource = createHynixPushSource(hynix), signalsSource = createSignalsPushSource(signals), holdingSource = createHoldingPushSource(holding); const sender = createWebPushSender(config);
    let nextNewsAt = 0;
    // ApeWire (Telegram collector) touches the wake directory after committing an outbox event: deliver at once.
    waker = once ? null : createPushWaker(controller.signal);
    do {
      const nowMs = Date.now();
      try {
        // ApeWire flashes land in the news outbox in real time; read it as soon as it moves.
        const readNews = nowMs >= nextNewsAt || newsSource.latestSequence() > pushStore.readSourceCursor('news'); if (readNews) nextNewsAt = nowMs + 60000;
        const counts = await runWebPushCycle({ pushStore, marketSource, newsSource, hynixSource, signalsSource, holdingSource, opsSource: ops, sender, nowMs, now: Date.now, owner, readNews, signal: controller.signal });
        if (counts.marketSent || counts.newsSent || counts.hynixSent || counts.signalsSent || counts.holdingSent || counts.opsSent || counts.failed) logWorker('web.push.cycle', counts);
      } catch {
        pushStore.setWorkerHealth({ status: 'error', updatedAt: new Date().toISOString(), errorCode: 'push_cycle_failed', counts: pushStore.readDeliveryCounts() }); logWorker('web.push.cycle_failed'); if (once) process.exitCode = 1;
      }
      if (!once && !controller.signal.aborted) await waker.wait(nextWorkerDelay(5000, nowMs));
    } while (!once && !controller.signal.aborted);
  }
} finally { waker?.close(); market?.close(); hynix?.close(); signals?.close(); holding?.close(); ops?.close(); pushStore.close(); }
