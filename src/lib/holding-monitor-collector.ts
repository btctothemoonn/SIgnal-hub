import type { HoldingMonitorObservation, HoldingMonitorPositionInput } from './holding-monitor-store.ts';

type MarketEvent = {id:string;symbol:string;type:string;side:'LONG'|'SHORT'|null;level:number;occurredAt:string;changePct:number|null;reasons:string[]};
type News = {id:string;title:string;publishedAt:number;score:number;sourceName:string;coins:Array<{symbol:string}>};
const number = (v:unknown):number|null => v===null || v===undefined || v==='' || !Number.isFinite(Number(v))?null:Number(v);
const underlyingAssets:Record<string,string>={'1000PEPEUSDT':'PEPE','1000BONKUSDT':'BONK','1000SHIBUSDT':'SHIB','1000FLOKIUSDT':'FLOKI','1000SATSUSDT':'SATS','1000LUNCUSDT':'LUNC','1000XECUSDT':'XEC'};
export function holdingNewsAsset(symbol:string) {return underlyingAssets[symbol]??symbol.replace(/USDT$/,'');}

type OiCache = {at:number; rows:Record<string,unknown>[]};
function validOiTime(rows:OiCache["rows"], nowMs:number) {
  const metrics=readHoldingMetrics(null,rows,nowMs);
  return metrics.metricsAt ? Date.parse(metrics.metricsAt) : -Infinity;
}

// Binance can still be publishing a five-minute bucket when we fetch it.
// A successful HTTP request does not extend the sample's ten-minute lifetime.
export function holdingOiDue(cached:OiCache|undefined,nowMs:number) {
  if(!cached) return true;
  const elapsed=nowMs-cached.at;
  return elapsed>=300_000 || (elapsed>=60_000 && nowMs-validOiTime(cached.rows,nowMs)>=480_000);
}

export function selectHoldingOi(cached:OiCache|undefined,rows:OiCache["rows"],nowMs:number):OiCache {
  const prior=cached?validOiTime(cached.rows,nowMs):-Infinity;
  const next=validOiTime(rows,nowMs);
  return {at:nowMs, rows:next>prior?rows:cached && Number.isFinite(prior)?cached.rows:[]};
}

export function readHoldingMetrics(premium:Record<string,unknown>|null,oi:Record<string,unknown>[],nowMs:number) {
  const fundingAt=number(premium?.time);
  const rows=[...oi].sort((a,b)=>Number(a.timestamp)-Number(b.timestamp));
  const latest=rows.at(-1);const prior=rows.at(-4);
  const oiAt=number(latest?.timestamp);const priorAt=number(prior?.timestamp);
  const current=number(latest?.sumOpenInterestValue);const previous=number(prior?.sumOpenInterestValue);
  const fundingRate=fundingAt && fundingAt<=nowMs+1000 && nowMs-fundingAt<=180000?number(premium?.lastFundingRate):null;
  const oiChangePct=oiAt && priorAt && oiAt<=nowMs && nowMs-oiAt<=600000 && Math.abs(oiAt-priorAt-900000)<1000 && current!==null && previous!==null && previous>0?(current/previous-1)*100:null;
  return {fundingRate,oiChangePct,metricsAt:fundingRate!==null||oiChangePct!==null?new Date(Math.min(...[fundingRate!==null?fundingAt:null,oiChangePct!==null?oiAt:null].filter((v):v is number=>v!==null))).toISOString():null};
}

// A 1m bounce inside a larger drop fires as LONG while the window change is still
// negative; calling that 快速上涨 next to "-6.52%" reads as a contradiction.
function priceMoveTitle(side:string|null,changePct:number|null) {
  if(side==='LONG') return changePct!==null && changePct<0?'急跌后反弹':'快速上涨';
  return changePct!==null && changePct>0?'急涨后回落':'快速下跌';
}

export function collectHoldingObservations(positions:HoldingMonitorPositionInput[],events:MarketEvent[],news:News[]):HoldingMonitorObservation[] {
  const symbols=new Set(positions.map(p=>p.symbol));
  const observations:HoldingMonitorObservation[]=[];
  for(const event of events) {
    if(!symbols.has(event.symbol)) continue;
    const adverse=positions.some(p=>p.symbol===event.symbol && p.side!==event.side);
    const squeeze=event.type==='short_squeeze';
    observations.push({id:'market:'+event.id,symbol:event.symbol,kind:squeeze?'squeeze':'price',direction:event.side??undefined,title:squeeze?'轧空异动':priceMoveTitle(event.side,event.changePct),body:[event.changePct!==null?`触发涨跌 ${event.changePct.toFixed(2)}%`:null,...event.reasons.slice(0,2)].filter(Boolean).join('；'),occurredAt:event.occurredAt,important:adverse || event.level>=2 || squeeze});
  }
  for(const item of news) for(const symbol of symbols) {
    // Exact provider tags only: no substring matching of short ticker symbols.
    const base=holdingNewsAsset(symbol);
    if(!item.coins.some(c=>[base,symbol].includes(c.symbol.toUpperCase().replace(/^\$/,'')))) continue;
    observations.push({id:'news:'+item.id,symbol,kind:'news',title:'相关新闻',body:`${item.sourceName}：${item.title}`.slice(0,320),occurredAt:new Date(item.publishedAt).toISOString(),important:item.score>=80});
  }
  return observations;
}
