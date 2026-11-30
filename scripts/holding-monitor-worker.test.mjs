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
console.log('ok - holding worker uses Holding credentials, rejects partial snapshots and deploys independently');
