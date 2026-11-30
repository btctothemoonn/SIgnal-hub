import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHoldingMonitorStore } from './holding-monitor-store.ts';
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
 const update=(t,sourceError=null)=>durable.applyScan({account:'a',positions:[position],observedAt:new Date(t).toISOString(),observations:[event(t-1000,'durable')],nowMs:t,sourceError});
 update(now);update(now+60000);
 durable.close();durable=openHoldingMonitorStore(join(directory,'monitor.sqlite'));
 update(now+120000);
 assert.equal(durable.readAfter(0,100).length,1,'restart retains deduplication');
 for(const t of [180000,240000,300000]) update(now+t,'新闻离线');
 const failure=durable.readAfter(0,100).find(x=>x.event.stage==='holding_health');
 assert.ok(failure,'source outage must notify after three scans');
 assert.equal(durable.revalidate(failure.event,now+300000),true);
 update(now+360000);
 assert.equal(durable.revalidate(failure.event,now+360000),false);
 const healthEvents=()=>durable.readAfter(0,100).filter(x=>x.event.stage==='holding_health');
 // Flapping: one healthy scan between failures keeps the same outage, no second push.
 for(const t of [420000,480000,540000]) update(now+t,'新闻离线');
 assert.equal(healthEvents().length,1,'a single healthy scan must not reopen the outage');
 // Three consecutive healthy scans clear it; a later outage notifies again.
 for(const t of [600000,660000,720000]) update(now+t);
 for(const t of [780000,840000,900000]) update(now+t,'新闻离线');
 assert.equal(healthEvents().length,2,'a recovered source notifies again on the next outage');
} finally {durable.close();rmSync(directory,{recursive:true,force:true});}
