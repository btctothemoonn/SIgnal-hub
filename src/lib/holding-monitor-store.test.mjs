import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHoldingMonitorStore, readHoldingMonitorHealth } from './holding-monitor-store.ts';
const store = openHoldingMonitorStore(':memory:');
const now = Date.parse('2026-11-30T12:00:00Z');
const position = {symbol:'BTCUSDT',side:'LONG',amount:1,markPrice:90000};
const scan = (t,positions=[position],observations=[],account='account-a') => store.applyScan({account,observedAt:new Date(t).toISOString(),positions,observations,nowMs:t});
const event = (t,id='event1') => ({id,symbol:'BTCUSDT',kind:'price',direction:'SHORT',title:'暴跌',body:'25m -8%',occurredAt:new Date(t).toISOString(),important:true});
try {
 scan(now,[position],[event(now-1000)]);
 assert.equal(store.snapshot(now).positions.length,1);
 assert.equal(store.readAfter(0,100).length,0,'initial historical alerts suppressed');
 scan(now+60000,[position],[event(now+30000)]);
 const first=store.readAfter(0,100)[0].event;
 assert.equal(first.source,'holding');
 assert.equal(store.revalidate(first,now+60000),true);
 scan(now+120000,[position],[event(now+30000),event(now+90000,'event2')]);
 assert.equal(store.readAfter(0,100).length,1,'dedup and cooldown');
 scan(now+180000,[]);
 assert.equal(store.snapshot(now+180000).positions.length,1);
 assert.equal(store.revalidate(first,now+180000),false,'pending close blocks delivery');
 store.fail('holding_fetch_failed',now+200000);
 scan(now+240000,[]);
 assert.equal(store.snapshot(now+240000).positions.length,1,'error resets confirmation');
 scan(now+300000,[]);
 assert.equal(store.snapshot(now+300000).positions.length,0);
 scan(now+360000,[position,{...position,side:'SHORT',amount:-1}]);
 assert.equal(store.snapshot(now+360000).positions.length,2,'hedge sides independent');
 scan(now+420000,[position],[event(now+410000,'event3')],'account-b');
 assert.equal(store.readAfter(0,100).length,1,'account switch establishes new baseline');
 assert.equal(store.revalidate(first,now+420000),false);
 assert.equal(store.snapshot(now+700000).status,'stale');
 store.fail('holding_fetch_failed',now+710000);
 store.fail('holding_fetch_failed',now+770000);
 store.fail('holding_fetch_failed',now+830000);
 const outage=store.readAfter(0,100).filter(x=>x.event.stage==='holding_health');
 assert.equal(outage.length,1);
 store.fail('holding_fetch_failed',now+890000);
 assert.equal(store.readAfter(0,100).filter(x=>x.event.stage==='holding_health').length,1);
 scan(now+950000,[position]);
 assert.equal(store.revalidate(outage[0].event,now+950000),false);
 assert.throws(()=>scan(now+960000,[{...position,markPrice:NaN}]),/invalid/);
 console.log('ok - holding monitor lifecycle, hedge sides, failures, dedup, cooldown and stale delivery');
} finally {store.close();}
const directory=mkdtempSync(join(tmpdir(),'holding-monitor-'));
let durable=openHoldingMonitorStore(join(directory,'monitor.sqlite'));
try {
 const update=(t,sourceError=null)=>durable.applyScan({account:'a',positions:[position],observedAt:new Date(t).toISOString(),observations:[event(t-1000,'durable')],nowMs:t,sourceError,sourceCritical:Boolean(sourceError)});
 update(now);update(now+60000);
 durable.close();durable=openHoldingMonitorStore(join(directory,'monitor.sqlite'));
 update(now+120000);
 assert.equal(durable.readAfter(0,100).length,1,'restart retains deduplication');
 for(const t of [180000,240000,300000]) update(now+t,'部分持仓价格扫描暂不可用');
 const failure=durable.readAfter(0,100).find(x=>x.event.stage==='holding_health');
 assert.ok(failure,'source outage must notify after three scans');
 assert.equal(durable.revalidate(failure.event,now+300000),true);
 update(now+360000);
 assert.equal(durable.revalidate(failure.event,now+360000),false);
 const healthEvents=()=>durable.readAfter(0,100).filter(x=>x.event.stage==='holding_health');
 // Flapping: one healthy scan between failures keeps the same outage, no second push.
 for(const t of [420000,480000,540000]) update(now+t,'部分持仓价格扫描暂不可用');
 assert.equal(healthEvents().length,1,'a single healthy scan must not reopen the outage');
 // Three consecutive healthy scans clear it; a later outage notifies again.
 for(const t of [600000,660000,720000]) update(now+t);
 for(const t of [780000,840000,900000]) update(now+t,'部分持仓价格扫描暂不可用');
 assert.equal(healthEvents().length,1,'a second outage inside the cooldown stays on the page only');
 assert.ok(durable.snapshot(now+900000).events.some(e=>e.kind==='health'),'suppressed outage is still recorded');
 const later=now+900000+2*60*60_000;
 for(const t of [0,60000,120000]) update(later+t);
 for(const t of [180000,240000,300000]) update(later+t,'部分持仓价格扫描暂不可用');
 assert.equal(healthEvents().length,2,'after the cooldown a new outage notifies again');
} finally {durable.close();rmSync(directory,{recursive:true,force:true});}

{
 // Non-critical gaps (funding/OI/news) never page; a later critical gap in the same outage does.
 const s2=openHoldingMonitorStore(':memory:');
 try {
  const up=(t,sourceError=null,sourceCritical=false)=>s2.applyScan({account:'a',positions:[position],observedAt:new Date(t).toISOString(),observations:[],nowMs:t,sourceError,sourceCritical});
  const health=()=>s2.readAfter(0,100).filter(x=>x.event.stage==='holding_health');
  for(let i=0;i<10;i++) up(now+i*60000,'部分行情数据暂不可用');
  assert.equal(health().length,0,'missing funding/OI must not raise a system notification');
  assert.equal(s2.snapshot(now+540000).error,'部分行情数据暂不可用','the gap stays visible on the page');
  for(let i=10;i<13;i++) up(now+i*60000,'部分持仓价格扫描暂不可用',true);
  assert.equal(health().length,1,'a sustained price-scan gap inside an open outage notifies once');
  assert.equal(s2.revalidate(health()[0].event,now+12*60000),true);
  up(now+13*60000,'部分行情数据暂不可用');
  assert.equal(s2.revalidate(health()[0].event,now+13*60000),false,'drops once the critical gap ends');
 } finally {s2.close();}
}
{
 // Cooldown is per direction: a favourable move must not swallow the adverse one.
 const s3=openHoldingMonitorStore(':memory:');
 try {
  const ev=(t,id,direction)=>({id,symbol:'BTCUSDT',kind:'price',direction,title:'x',body:'y',occurredAt:new Date(t).toISOString(),important:true});
  const up=(t,obs)=>s3.applyScan({account:'a',positions:[position],observedAt:new Date(t).toISOString(),observations:obs,nowMs:t});
  up(now,[]);
  up(now+60000,[ev(now+30000,'up','LONG')]);
  up(now+120000,[ev(now+90000,'down','SHORT')]);
  up(now+180000,[ev(now+150000,'down2','SHORT')]);
  assert.deepEqual(s3.readAfter(0,100).map(x=>x.event.id.split(':').at(-1)),['up','down'],'adverse move after a favourable one still notifies; same direction stays cooled down');
 } finally {s3.close();}
}
{
 // Holding risk: a side-scoped observation reaches only that side; priority overrides the default.
 const s4=openHoldingMonitorStore(':memory:');
 try {
  const short={...position,side:'SHORT',amount:-1};
  const up=(t,obs)=>s4.applyScan({account:'a',positions:[position,short],observedAt:new Date(t).toISOString(),observations:obs,nowMs:t});
  up(now,[]);
  up(now+60000,[{id:'risk:trail-breach:x',symbol:'BTCUSDT',side:'LONG',kind:'trail_breach',priority:0,title:'跌破离场线',body:'离场线 75',occurredAt:new Date(now+60000).toISOString(),important:true}]);
  const pushed=s4.readAfter(0,100).map(x=>x.event);
  assert.equal(pushed.length,1,'the short position does not get the long position\'s trail line');
  assert.deepEqual([pushed[0].priority,pushed[0].evidence[0]],[0,'BTCUSDT:LONG']);
  assert.doesNotMatch(pushed[0].body,/相反/,'no direction: not called adverse');
  assert.equal(s4.snapshot(now+60000).events.filter(e=>e.kind==='trail_breach').length,1);

  assert.deepEqual(s4.readRiskSettings(),{});
  s4.setRiskTrail('BTCUSDT:LONG',18,now);
  s4.setRiskTrail('ETHUSDT:SHORT',30,now);
  s4.setRiskTrail('ETHUSDT:SHORT',null,now);
  assert.deepEqual(s4.readRiskSettings(),{'BTCUSDT:LONG':18});
  assert.equal(s4.readRiskStats(),null);
  s4.writeRiskStats({pairs:[]},now);
  assert.deepEqual(s4.readRiskStats(),{computedAt:now,stats:{pairs:[]}});
 } finally {s4.close();}
}
{
 // The system-health check (and so the ops watchdog) must agree with the store on what is critical.
 const dir=mkdtempSync(join(tmpdir(),'holding-health-'));const path=join(dir,'monitor.sqlite');
 const s5=openHoldingMonitorStore(path);
 try {
  const up=(t,sourceError=null,sourceCritical=false)=>s5.applyScan({account:'a',positions:[position],observedAt:new Date(t).toISOString(),observations:[],nowMs:t,sourceError,sourceCritical});
  up(now,'部分行情数据暂不可用');
  assert.deepEqual([readHoldingMonitorHealth(path,now).status,readHoldingMonitorHealth(path,now).critical],['error',false],'funding/OI gap is shown but not critical');
  up(now+60000,'部分持仓价格扫描暂不可用',true);
  assert.equal(readHoldingMonitorHealth(path,now+60000).critical,true,'a price-scan gap is critical');
  s5.fail('持仓读取失败，已保留上次持仓',now+120000);
  assert.equal(readHoldingMonitorHealth(path,now+120000).critical,true,'a failed read is critical');
  up(now+180000);
  assert.deepEqual([readHoldingMonitorHealth(path,now+180000).status,readHoldingMonitorHealth(path,now+180000).critical],['live',false]);
 } finally {s5.close();rmSync(dir,{recursive:true,force:true});}
}
console.log('ok - holding health only pages for price-scan gaps, with cooldown; alert cooldown per direction; risk observations by side');
