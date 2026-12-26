import { createHash } from 'node:crypto';
import { getBinanceConfig, getBinanceHoldingSnapshot, resetBinanceHoldingRuntimeHints } from '../src/lib/binance-holdings.ts';
import { openHoldingMonitorStore } from '../src/lib/holding-monitor-store.ts';
import { collectHoldingObservations, readHoldingMetrics, holdingNewsAsset, holdingOiDue, selectHoldingOi } from '../src/lib/holding-monitor-collector.ts';
import { openMarketAlertsStore } from '../src/lib/market-alerts-store.ts';
import { openEqnNewsStore } from '../src/lib/eqn-news-store.ts';
import { createBinanceFuturesClient, buildVolatilityInputFromKlines } from '../src/lib/market-alerts-binance.ts';
import { evaluateRestVolatilitySignal } from '../src/lib/market-alerts-core.ts';
import { getMarketAlertsConfig } from '../src/lib/market-alerts-config.ts';
import { getMarketAlertWorkerView } from '../src/lib/market-alerts-health.ts';
import { holdingNewsSourceError } from '../src/lib/holding-news-health.ts';
import { getCachedBinancePositionPeakTrackings, isTrustedPeak } from '../src/lib/binance-position-drawdown.ts';
import { HOLDING_RISK_RULES, buildHoldingRiskStats, holdingRiskObservations, positionRisk } from '../src/lib/holding-risk.ts';
import { holdingRiskAlertsEnabled } from '../src/lib/holding-risk-alerts.ts';
import { fetchHoldingRiskSeries, holdingBenchmarkOf, readHoldingSignalContext } from '../src/lib/holding-risk-sources.ts';
import { loadWorkerEnv, installWorkerShutdown, waitFor, logWorker } from './market-alerts-worker-runtime.mjs';

await loadWorkerEnv();
const controller=new AbortController();installWorkerShutdown(controller,'holding.monitor');
const once=process.argv.includes('--once');
const monitor=openHoldingMonitorStore();const market=openMarketAlertsStore();const news=openEqnNewsStore();
const metricCache=new Map();
let premiumCache=[];let premiumsAt=0;
let previousAccount=null;
// Beta/correlation inputs change slowly: refresh hourly, or at once when the held symbols change; after a
// failed kline fetch, retry in 10 minutes.
const RISK_STATS_MS=3600000,RISK_STATS_RETRY_MS=600000;
// PM #108: liquidation distance, lost risk data, position changes and repeated crossings (docs/holding-risk.md).
const riskAlerts=holdingRiskAlertsEnabled();
const PEAK_WAIT_MS=10000;
let peakKeys=new Set();
const peakKey=p=>`${p.symbol}:${p.side}`;
// The refresh goes on in the background; a slow price history must not hold up the scan.
async function refreshPeaks(holdings) {
 let timer;
 try {return await Promise.race([getCachedBinancePositionPeakTrackings(holdings,{force:true}),new Promise(done=>{timer=setTimeout(done,PEAK_WAIT_MS,null);})]);}
 catch {return null;} finally {clearTimeout(timer);}
}
let riskStatsKey='';let riskStatsDueAt=0;
const fingerprint=config=>createHash('sha256').update(config.apiKey+'|'+config.futuresBaseUrl+'|'+config.portfolioBaseUrl).digest('hex');
try {
 do {
  const started=Date.now();
  const scanSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(120000)]);
  const client=createBinanceFuturesClient({requestTimeoutMs:8000},{rateLimitStore:market,signal:scanSignal});
  try {
   const account=fingerprint(await getBinanceConfig());
   if(account!==previousAccount) {resetBinanceHoldingRuntimeHints();metricCache.clear();premiumCache=[];premiumsAt=0;previousAccount=account;}
   // Never use a cached or partially failed account response to infer a close.
   const holdings=await getBinanceHoldingSnapshot({strictFutures:true});
   if(account!==fingerprint(await getBinanceConfig())) throw new Error('account_changed');
   if(holdings.warnings.some(w=>w.scope==='futures')) throw new Error('partial_futures_snapshot');
   const positions=holdings.futuresPositions;
   const symbols=[...new Set(positions.map(p=>p.symbol))];
   const privateEvents=[];
   let sourceError=null;
   let oiFetchErrors=0;
   // Price scan gaps stop holding alerts, so only they may raise a system notification.
   let priceScanFailed=false;
   if(symbols.length && Date.now()-premiumsAt>60000) {
    try {premiumCache=await client.getPremiumIndex();premiumsAt=Date.now();} catch {sourceError='资金费率暂不可用';}
   }
   for(const symbol of symbols) {
    scanSignal.throwIfAborted();
    if(Date.now()-started>120000) throw new Error('scan_deadline');
    const cached=metricCache.get(symbol);
    if(holdingOiDue(cached,Date.now())) {
     try {
      const rows=await client.getOpenInterestHistory(symbol);
      metricCache.set(symbol,selectHoldingOi(cached,rows,Date.now()));
     } catch {
      oiFetchErrors++;
      metricCache.set(symbol,selectHoldingOi(cached,[],Date.now()));
      sourceError ??= '部分 OI 数据暂不可用';
     }
    }
    try {
     const [one,five]=await Promise.all([client.getKlines(symbol,'1m',40),client.getKlines(symbol,'5m',40)]);
     const checkedAt=Date.now();
     const closedOne=one.filter(row=>Number(row[6])<=checkedAt);
     const closedFive=five.filter(row=>Number(row[6])<=checkedAt);
     if(checkedAt-Number(closedOne.at(-1)?.[6])>120000 || checkedAt-Number(closedFive.at(-1)?.[6])>360000) throw new Error('stale_klines');
     const signal=evaluateRestVolatilitySignal(buildVolatilityInputFromKlines({symbol,oneMinuteKlines:closedOne,fiveMinuteKlines:closedFive,ticker:undefined,nowMs:checkedAt}),getMarketAlertsConfig().volatilityRules);
     if(signal) {
      const candle=(signal.chartInterval==='5m'?closedFive:closedOne).at(-1);
      privateEvents.push({id:`holding:${symbol}:${signal.side}:${signal.chartInterval}:${candle[0]}`,symbol,type:'volatility',side:signal.side,level:signal.level,occurredAt:new Date(Number(candle[6])).toISOString(),changePct:signal.changePct,reasons:[signal.statusText]});
     }
    } catch {sourceError='部分持仓价格扫描暂不可用';priceScanFailed=true;}
   }
   for(const symbol of metricCache.keys()) if(!symbols.includes(symbol)) metricCache.delete(symbol);
   const now=Date.now();const since=new Date(now-600000).toISOString();
   const events=[...privateEvents];const items=new Map();
   for(const symbol of symbols) {
    events.push(...market.getMarketAlertsSnapshot({symbol,from:since,limit:200}).events);
    const feed=news.feed({coin:holdingNewsAsset(symbol),limit:200});
    for(const item of feed.items) if(item.publishedAt>=now-600000) items.set(item.id,item);
   }
   // The EQN enable flag belongs to its own service; use its persisted heartbeat here.
   const newsStatus=news.status(now,true);
   // A single failing upstream channel is not an outage; see holding-news-health.ts.
   const newsError=holdingNewsSourceError(newsStatus,now);
   if(symbols.length && newsError) sourceError ??= newsError;
   const squeezeHealth=market.getMarketAlertsSnapshot({limit:1}).health.squeeze;
   if(symbols.length && !getMarketAlertWorkerView(squeezeHealth,now).online) sourceError ??= '轧空扫描延迟或离线';
   const enriched=positions.map(p=>({...p,...readHoldingMetrics(premiumCache.find(v=>v.symbol===p.symbol)??null,metricCache.get(p.symbol)?.rows??[],now)}));
   // Trail lines (holding-risk.ts): best price since open from the shared peak tracking, per-position trail %.
   const riskObservations=[];let riskContext=null;
   const readings=new Map();let riskFailed=0;
   let trackings=symbols.length?await getCachedBinancePositionPeakTrackings(holdings).catch(()=>[]):[];
   const trackingOf=p=>trackings.find(t=>t.symbol===p.symbol && t.side===p.side);
   // A position opened since the last refresh is not in the cached list: read its peak now, so one that is already in danger is reported at once.
   if(positions.some(p=>!trackingOf(p) && !peakKeys.has(peakKey(p)))) trackings=(await refreshPeaks(holdings))??trackings;
   peakKeys=new Set(positions.map(peakKey));
   let settings=null;
   try {settings=monitor.readRiskSettings();} catch {logWorker('holding.monitor.risk_settings_failed');}
   try {riskContext=readHoldingSignalContext();} catch {logWorker('holding.monitor.risk_context_failed');}
   const equity=holdings.summary.futuresMarginBalance;
   const observedAt=new Date(started).toISOString();
   // One position at a time: a calculation error must not silence the others.
   for(const p of positions) {
    const liquidationPrice=p.liquidationPrice;
    try {
     if(!settings) throw new Error('risk_settings_unavailable');
     const tracking=trackingOf(p),peakTrusted=Boolean(tracking) && isTrustedPeak(tracking);
     const input={...p,favorablePrice:tracking?.favorablePrice??null,peakTrusted};
     const risk=positionRisk(input,settings[`${p.symbol}:${p.side}`]??HOLDING_RISK_RULES.trailPct,equity);
     const observe=context=>holdingRiskObservations({positions:[{...input,risk}],runner:context?.runner??[],equities:context?.equities??[],observedAt});
     // A malformed board row must not take the trail line down with it.
     try {riskObservations.push(...observe(riskContext));} catch {logWorker('holding.monitor.risk_context_failed');riskObservations.push(...observe(null));}
     readings.set(peakKey(p),{liquidationPrice,trailPct:risk.trailPct,trailPrice:risk.trailPrice,trailRoomPct:risk.trailRoomPct,favorablePrice:input.favorablePrice,peakTrusted});
    } catch {riskFailed++;readings.set(peakKey(p),{failed:true,liquidationPrice});}
   }
   if(riskFailed) logWorker('holding.monitor.risk_failed',{positions:riskFailed});
   if(enriched.some(p=>p.fundingRate===null || p.oiChangePct===null)) sourceError ??= '部分行情数据暂不可用';
   if(account!==fingerprint(await getBinanceConfig())) throw new Error('account_changed');
   scanSignal.throwIfAborted();
   if(!controller.signal.aborted) monitor.applyScan({account,observedAt:new Date(started).toISOString(),positions:enriched.map(p=>({...p,risk:readings.get(peakKey(p))})),riskAlerts,accountMode:holdings.accountMode,observations:[...collectHoldingObservations(enriched,events,[...items.values()]),...riskObservations],nowMs:now,sourceError:priceScanFailed?'部分持仓价格扫描暂不可用':sourceError,sourceCritical:priceScanFailed});
   logWorker('holding.monitor.cycle',{positions:positions.length,status:sourceError?'degraded':'live',
    sourceError,oiFetchErrors,oiMissing:enriched.filter(p=>p.oiChangePct===null).length,
    fundingMissing:enriched.filter(p=>p.fundingRate===null).length,priceScanFailed});
   // After the scan, so the kline fetches never delay an alert.
   if(!controller.signal.aborted && positions.some(p=>{const t=trackingOf(p);return !t || !isTrustedPeak(t);})) await refreshPeaks(holdings);
   const riskKey=symbols.slice().sort().join(',');
   if(riskContext && symbols.length && (riskKey!==riskStatsKey || Date.now()>=riskStatsDueAt) && !controller.signal.aborted) {
    try {
     const benchmarkOf=holdingBenchmarkOf(riskContext);
     const statsAt=Date.now();
     const {series,failed}=await fetchHoldingRiskSeries(client,symbols,benchmarkOf,statsAt);
     // Without the benchmark closes every beta would read as missing: keep the previous stats instead.
     if(!symbols.some(symbol=>failed.includes(benchmarkOf(symbol)))) monitor.writeRiskStats(buildHoldingRiskStats({symbols,series,benchmarkOf,nowMs:statsAt}),statsAt);
     riskStatsKey=riskKey;riskStatsDueAt=statsAt+(failed.length?RISK_STATS_RETRY_MS:RISK_STATS_MS);
     logWorker('holding.monitor.risk_stats',{symbols:symbols.length,failed:failed.length});
    } catch {logWorker('holding.monitor.risk_stats_failed');}
   }
  } catch {
   // A locked database fails here too: keep running, the next scan catches up.
   try {monitor.fail('持仓读取失败，已保留上次持仓',Date.now(),riskAlerts);} catch {logWorker('holding.monitor.state_write_failed');}
   logWorker('holding.monitor.failed');
   if(once) process.exitCode=1;
  }
  if(!once && !controller.signal.aborted) await waitFor(Math.max(1000,60000-(Date.now()-started)),controller.signal);
 } while(!once && !controller.signal.aborted);
} finally {monitor.close();market.close();news.close();}
