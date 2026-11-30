import assert from 'node:assert/strict';
import { getBinanceHoldingSnapshot, resetBinanceHoldingRuntimeHints } from './binance-holdings.ts';
const env={BINANCE_API_KEY:'fixture',BINANCE_API_SECRET:'fixture'};
for(const risk of [{},[{symbol:'BTCUSDT',positionAmt:'invalid'}]]) {
 resetBinanceHoldingRuntimeHints();
 await assert.rejects(getBinanceHoldingSnapshot({env,strictFutures:true,fetcher:async url=>{
  const path=new URL(url).pathname;
  return Response.json(path.endsWith('/time')?{serverTime:Date.now()}:path.endsWith('positionRisk')?risk:path.includes('ticker')?[]:{balances:[],positions:[]});
 }}),/invalid_futures_positions/);
}
console.log('ok - malformed futures snapshots cannot close monitored positions');
