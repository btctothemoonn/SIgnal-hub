import assert from 'node:assert/strict';
import { createBinanceFuturesClient } from './market-alerts-binance.ts';
const controller=new AbortController();
let requests=0;
const client=createBinanceFuturesClient({}, {
 signal:controller.signal,
 fetch:async()=>{requests++;return new Response('[]');},
 rateLimitStore:{reserveBinanceRequestSlot:()=>0,getBinanceRequestDelay:()=>3600000,deferBinanceRequests:()=>{}},
});
const pending=client.getPremiumIndex();
setTimeout(()=>controller.abort(new Error('scan deadline')),20);
await assert.rejects(pending,/abort|deadline/i);
assert.equal(requests,0);
await assert.rejects(client.getPremiumIndex(),/abort|deadline/i);
console.log('ok - scan cancellation interrupts shared cooldown without a Binance request');
