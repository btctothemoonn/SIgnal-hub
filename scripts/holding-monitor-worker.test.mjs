import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const worker=readFileSync(new URL('./holding-monitor-worker.mjs',import.meta.url),'utf8');
const deploy=readFileSync(new URL('./deploy-vps.sh',import.meta.url),'utf8');
assert.match(worker,/getBinanceHoldingSnapshot\(\{strictFutures:true\}\)/);
assert.match(worker,/warnings\.some\(w=>w.scope==='futures'\)/);
assert.match(worker,/account!==fingerprint/);
assert.match(worker,/monitor\.fail/);
assert.match(worker,/signal\.chartInterval==='5m'\?closedFive:closedOne/);
assert.match(worker,/occurredAt:new Date\(Number\(candle\[6\]\)\)/);
assert.match(worker,/scanSignal\.throwIfAborted\(\)/);
assert.doesNotMatch(worker,/placeOrder|createOrder|BINANCE_TRADE/);
// A single failing EquationNews channel (newsStatus.error) must not degrade holding.
assert.match(worker,/holdingNewsSourceError\(newsStatus,now\)/);
assert.doesNotMatch(worker,/!newsStatus\.connected \|\| newsStatus\.error/);
assert.match(deploy,/signal-hub-holding-monitor/);
assert.match(deploy,/holding-monitor-worker\.mjs/);
// Holding risk (docs/holding-risk.md): trail/board observations join the scan; beta stats refresh after it.
assert.match(worker,/observations:\[\.\.\.collectHoldingObservations\(enriched,events,\[\.\.\.items\.values\(\)\]\),\.\.\.riskObservations\]/);
assert.match(worker,/settings\[`\$\{p\.symbol\}:\$\{p\.side\}`\]\?\?HOLDING_RISK_RULES\.trailPct/);
assert.ok(worker.indexOf('fetchHoldingRiskSeries(client')>worker.indexOf('monitor.applyScan('),'kline fetches never delay an alert');
assert.match(worker,/failed\.includes\(benchmarkOf\(symbol\)\)/,'missing benchmark closes keep the previous stats');
assert.match(worker,/RISK_STATS_RETRY_MS/);
// PM #108: errors are caught per position, the liquidation price does not depend on them, and a locked database cannot stop the loop.
assert.match(worker,/catch \{riskFailed\+\+;readings\.set\(peakKey\(p\),\{failed:true,liquidationPrice\}\);\}/);
assert.match(worker,/riskAlerts,accountMode:holdings\.accountMode/);
assert.match(worker,/try \{monitor\.fail\([^)]*Date\.now\(\),riskAlerts\);\} catch/);
// A clock set back during the scan must not stretch the pause; peaks are read once per scan, within the shared cooldown.
assert.match(worker,/Math\.min\(60000,Math\.max\(1000,60000-\(Date\.now\(\)-started\)\)\)/);
assert.match(worker,/\{\.\.\.options,limit:market\}/);
assert.match(worker,/readPeaks\(holdings,\{force:true,only:opened\}\)/);
assert.equal(worker.match(/readPeaks\(holdings/g).length,3);
console.log('ok - holding worker uses Holding credentials, rejects partial snapshots and deploys independently; risk joins the scan');
