import { captureArchiveChanges } from "./backtest-archive.ts";
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getRuntimeDataPath } from './runtime-storage.ts';
import type { PushEvent, SequencedPushEvent } from './important-push-types.ts';
import { HOLDING_PUSH_URGENCY, HOLDING_QUEUE_TTL_MS, activeIssues, advanceRiskRow, flushGone, issueLabel, markGone, mergeAlerts, newRiskRow, positionLabel, prepareHoldingAlert, riskErrorText, rowFinished, settleRowClock, stormOpen,
  type HoldingRiskReading, type HoldingRiskRow, type PushPreparation, type RiskAlert } from './holding-risk-alerts.ts';

type Side = 'LONG' | 'SHORT';
export type HoldingMonitorPositionInput = {symbol:string;side:Side;amount:number;markPrice:number;fundingRate?:number|null;oiChangePct?:number|null;metricsAt?:string|null;risk?:HoldingRiskReading};
// side: only the position on that side receives it (holding-risk.ts trail lines); priority overrides the adverse/favourable default.
export type HoldingMonitorObservation = {id:string;symbol:string;kind:string;side?:Side;direction?:Side;priority?:0|1;title:string;body:string;occurredAt:string;important:boolean;trail?:{mark:number;line:number}};
type Position = {key:string;symbol:string;side:Side;openedAt:string;markPrice:number;fundingRate:number|null;oiChangePct:number|null;metricsAt:string|null;missing:number;epoch:string};
type State = {account:string|null;updatedAt:string|null;lastSuccessAt:string|null;error:string|null;failures:number;sourceFailures?:number;criticalSourceFailures?:number;healthyScans?:number;outage:string|null;outageNotified?:boolean;lastHealthPushAt?:number|null;positions:Position[];
  // Holding risk alerts (holding-risk-alerts.ts). Older releases carry these fields along without reading them.
  riskError?:string|null;accountMode?:string|null;readNotified?:boolean;readOkScans?:number;readPushes?:number[]};
const freshMs = 180_000;
const ttlMs = 600_000;
const cooldownMs = 30 * 60_000;
const HEALTHY_SCANS_TO_CLEAR_OUTAGE = 3;
// Health notifications are about the monitor itself, not the market. A source that
// flaps for hours must not page the user every time it recovers and breaks again.
export const HOLDING_HEALTH_PUSH_COOLDOWN_MS = 2 * 60 * 60_000;
const emptyState = ():State => ({account:null,updatedAt:null,lastSuccessAt:null,error:null,failures:0,outage:null,positions:[]});
// Read outages are what stops every alert, so a second one inside two hours still notifies; from the third on they are spaced.
const READ_OUTAGE_WINDOW_MS = 2 * 60 * 60_000;
const READ_OUTAGE_SPACING_MS = 30 * 60_000;
/** A stored time this far ahead means the clock was set back, not that the scan is out of order. */
const CLOCK_BACK_MS = 60_000;
const finite = (value:unknown):value is number => typeof value === 'number' && Number.isFinite(value);

function summarizeHoldingState(state: Pick<State, 'updatedAt' | 'lastSuccessAt' | 'error' | 'failures' | 'criticalSourceFailures' | 'riskError'>, nowMs: number) {
  const stale = !state.lastSuccessAt || !isFresh(state.lastSuccessAt, nowMs);
  // A trail line that cannot be computed is not "monitoring normally", even while the account is readable.
  const error = [state.error, state.riskError].filter(Boolean).join('；') || null;
  const status = error ? 'error' : !state.updatedAt ? 'waiting' : stale ? 'stale' : 'live';
  // Only a failed read or a price-scan gap stops holding alerts (see applyScan). Missing
  // funding/OI figures or a delayed news feed are shown on the page but are not an outage.
  const critical = Boolean(state.error) && (state.failures > 0 || (state.criticalSourceFailures ?? 0) > 0);
  return { status, stale, critical, updatedAt: state.updatedAt, lastSuccessAt: state.lastSuccessAt, error } as const;
}

function isFresh(at: string, nowMs: number) {
  const age = nowMs - Date.parse(at);
  return age <= freshMs && age >= -CLOCK_BACK_MS;
}

export function readHoldingMonitorHealth(path: string, nowMs: number) {
  if (!existsSync(path)) return summarizeHoldingState(emptyState(), nowMs);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT json FROM holding_monitor_state WHERE id=1').get();
    return summarizeHoldingState(row ? JSON.parse(String(row.json)) : emptyState(), nowMs);
  } finally {
    db.close();
  }
}

export function openHoldingMonitorStore(path = getRuntimeDataPath(process.env,'holding-monitor.sqlite'), {busyTimeoutMs=10000}:{busyTimeoutMs?:number} = {}) {
  if(path!==':memory:') mkdirSync(dirname(path),{recursive:true});
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=${busyTimeoutMs};
    CREATE TABLE IF NOT EXISTS holding_monitor_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_monitor_events(id TEXT PRIMARY KEY,position_key TEXT,epoch TEXT,kind TEXT NOT NULL,at INTEGER NOT NULL,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS holding_monitor_events_time ON holding_monitor_events(at);
    CREATE TABLE IF NOT EXISTS holding_monitor_outbox(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_monitor_cooldowns(key TEXT PRIMARY KEY,at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_risk_settings(position_key TEXT PRIMARY KEY,trail_pct REAL NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_risk_stats(id INTEGER PRIMARY KEY CHECK(id=1),computed_at INTEGER NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_risk_alert_rows(position_key TEXT PRIMARY KEY,json TEXT NOT NULL);`);
  captureArchiveChanges(db, ["holding_monitor_cooldowns"]);
  function read():State {const row=db.prepare('SELECT json FROM holding_monitor_state WHERE id=1').get();return row?JSON.parse(String(row.json)):emptyState();}
  function save(state:State) {db.prepare('INSERT OR REPLACE INTO holding_monitor_state VALUES(1,?)').run(JSON.stringify(state));}
  function transaction<T>(fn:()=>T):T {db.exec('BEGIN IMMEDIATE');try {const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
  function append(event:PushEvent) {db.prepare('INSERT OR IGNORE INTO holding_monitor_outbox(id,json) VALUES(?,?)').run(event.id,JSON.stringify(event));}
  function readRows():Map<string,HoldingRiskRow> {
    const rows=new Map<string,HoldingRiskRow>();
    for(const record of db.prepare('SELECT position_key,json FROM holding_risk_alert_rows').all()) {
      // A damaged row restarts that position's state; it must not stop every scan.
      try {rows.set(String(record.position_key),settleRowClock(JSON.parse(String(record.json)),Number.MAX_SAFE_INTEGER));} catch {continue;}
    }
    return rows;
  }
  const inOutbox=(id:string)=>Boolean(db.prepare('SELECT 1 FROM holding_monitor_outbox WHERE id=?').get(id));
  const recorded=(id:string)=>Boolean(db.prepare('SELECT 1 FROM holding_monitor_events WHERE id=?').get(id));
  function lastPushAt(key:string,nowMs:number) {
    const at=Number(db.prepare('SELECT at FROM holding_monitor_cooldowns WHERE key=?').get(key)?.at??0);
    return at>nowMs+CLOCK_BACK_MS?0:at;
  }
  function record(id:string,position:Position|null,kind:string,title:string,body:string,at:number,important:boolean) {
    return db.prepare('INSERT OR IGNORE INTO holding_monitor_events VALUES(?,?,?,?,?,?)').run(id,position?.key??null,position?.epoch??null,kind,at,JSON.stringify({id,symbol:position?.symbol??null,side:position?.side??null,kind,title,body,occurredAt:new Date(at).toISOString(),important})).changes>0;
  }
  function openOutage(state:State,title:string,body:string,nowMs:number,notify:boolean,important=notify) {
    state.outage=randomUUID();state.outageNotified=false;
    record('holding:health:'+state.outage,null,'health',title,body,nowMs,important);
    if(notify) notifyOutage(state,title,body,nowMs);
  }
  function notifyOutage(state:State,title:string,body:string,nowMs:number) {
    if(!state.outage || state.outageNotified) return;
    state.outageNotified=true;
    if(state.lastHealthPushAt && state.lastHealthPushAt<=nowMs && nowMs-state.lastHealthPushAt<HOLDING_HEALTH_PUSH_COOLDOWN_MS) return;
    pushOutage(state,'holding:health:'+state.outage,title,body,nowMs);
  }
  function pushOutage(state:State,id:string,title:string,body:string,nowMs:number,urgency?:number) {
    state.lastHealthPushAt=nowMs;
    const at=new Date(nowMs).toISOString();
    append({id,source:'holding',stage:'holding_health',episodeId:id,priority:0,title,body,target:'/holding',occurredAt:at,sourcePublishedAt:at,expiresAt:new Date(nowMs+ttlMs).toISOString(),ruleVersion:'holding-v2',evidence:[state.outage!],...(urgency===undefined?{}:{urgency})});
  }
  /** Three failed reads in a row: independent of any price-source outage that was already reported. */
  function notifyReadOutage(state:State,title:string,body:string,nowMs:number) {
    if(!state.outage) openOutage(state,title,body,nowMs,false,true);
    if(state.readNotified) return;
    const pushes=(state.readPushes??[]).map(at=>Math.min(at,nowMs)).filter(at=>nowMs-at<READ_OUTAGE_WINDOW_MS);
    if(pushes.length>=2 && nowMs-Math.max(...pushes)<READ_OUTAGE_SPACING_MS) return;
    const id=`holding:health:${state.outage}:${randomUUID().slice(0,8)}`;
    if(state.outageNotified || pushes.length) record(id,null,'health',title,body,nowMs,true);
    pushOutage(state,id,title,body,nowMs,HOLDING_PUSH_URGENCY.health);
    state.outageNotified=true;state.readNotified=true;state.readPushes=[...pushes,nowMs];
  }
  function fail(error:string,nowMs=Date.now(),riskAlerts=false) {
    transaction(()=>{
      const state=read(); state.failures++;state.updatedAt=new Date(nowMs).toISOString();state.error=error;
      state.positions=state.positions.map(p=>({...p,missing:0}));
      const title='持仓监控暂时中断',body='连续读取失败，保留原持仓；行情提醒暂停，请打开 Holding 检查。';
      state.readOkScans=0;
      if(state.failures>=3 && riskAlerts) notifyReadOutage(state,title,body,nowMs);
      else if(state.failures>=3) {if(!state.outage) openOutage(state,title,body,nowMs,true); else notifyOutage(state,title,body,nowMs);}
      save(state);
    });
  }
  function applyScan(input:{account:string;observedAt:string;positions:HoldingMonitorPositionInput[];observations:HoldingMonitorObservation[];nowMs:number;sourceError?:string|null;sourceCritical?:boolean;riskAlerts?:boolean;accountMode?:string|null}) {
    const {nowMs}=input; const sampleAt=Date.parse(input.observedAt);
    if(!input.account || !Number.isFinite(sampleAt) || sampleAt>nowMs+1000 || nowMs-sampleAt>freshMs || input.positions.some(p=>!p.symbol || !['LONG','SHORT'].includes(p.side) || !finite(p.amount) || !finite(p.markPrice) || p.markPrice<=0)) throw new Error('invalid_holding_snapshot');
    transaction(()=>{
      let state=read();
      const switched=state.account!==input.account;
      if(switched) {
        state=emptyState();state.account=input.account;
        db.exec('DELETE FROM holding_monitor_events; DELETE FROM holding_monitor_cooldowns; DELETE FROM holding_risk_alert_rows;');
      }
      if(state.lastSuccessAt && sampleAt<=Date.parse(state.lastSuccessAt) && Date.parse(state.lastSuccessAt)-nowMs<CLOCK_BACK_MS) return;
      const riskAlerts=input.riskAlerts===true;
      const rows=riskAlerts?new Map([...readRows()].map(([key,row])=>[key,settleRowClock(row,nowMs)])):new Map<string,HoldingRiskRow>();
      const alerts:RiskAlert[]=[];
      // The other account interface may answer with an empty list for a moment: such a scan confirms no close.
      const modeChanged=riskAlerts && Boolean(state.accountMode) && Boolean(input.accountMode) && state.accountMode!==input.accountMode;
      state.accountMode=input.accountMode??state.accountMode??null;
      const previous=new Map(state.positions.map(p=>[p.key,p]));
      const next:Position[]=[];
      const keys=new Set<string>();
      for(const raw of input.positions.filter(p=>p.amount!==0)) {
        const key=`${raw.symbol}:${raw.side}`;
        if(keys.has(key)) throw new Error('invalid_duplicate_position');
        keys.add(key);
        const old=previous.get(key);
        const position:Position={key,symbol:raw.symbol,side:raw.side,openedAt:old && Date.parse(old.openedAt)<=nowMs?old.openedAt:old?new Date(sampleAt-ttlMs).toISOString():input.observedAt,markPrice:raw.markPrice,fundingRate:finite(raw.fundingRate)?raw.fundingRate:null,oiChangePct:finite(raw.oiChangePct)?raw.oiChangePct:null,metricsAt:raw.metricsAt??null,missing:0,epoch:old?.epoch??randomUUID()};
        next.push(position);
        if(!old) record('holding:open:'+position.epoch,position,'opened','开始监控',`${raw.symbol} ${raw.side==='LONG'?'多仓':'空仓'}已加入监控`,nowMs,false);
        if(riskAlerts) {
          const before=rows.get(key);
          const row=before?.epoch===position.epoch?before:newRiskRow({...position,amount:raw.amount},nowMs,before);
          rows.set(key,row);
          const result=advanceRiskRow(row,{amount:raw.amount,markPrice:raw.markPrice,reading:raw.risk??{failed:true}},nowMs);
          alerts.push(...result.alerts);
          for(const reason of result.recovered) record(`holding:${position.epoch}:recovered:${reason}:${nowMs}`,position,'risk_recovered',`${positionLabel(position)} · ${issueLabel(reason).replace('暂不可用','已恢复')}`,'恢复正常监控',nowMs,false);
          for(const note of result.notes) record(`holding:${position.epoch}:note:${nowMs}`,position,'risk_note',`${positionLabel(position)} · ${note.title}`,note.body,nowMs,false);
        }
      }
      for(const old of previous.values()) if(!keys.has(old.key)) {
        if(modeChanged) next.push({...old,missing:0});
        else if(old.missing<1) next.push({...old,missing:old.missing+1});
        else {const row=rows.get(old.key);if(row?.epoch===old.epoch) markGone(row,nowMs); record('holding:close:'+old.epoch,old,'closed','停止监控','连续两次成功读取确认持仓已平',nowMs,false);}
      }
      state.positions=next;state.lastSuccessAt=input.observedAt;state.updatedAt=new Date(nowMs).toISOString();state.error=input.sourceError??null;state.failures=0;
      state.readOkScans=(state.readOkScans??0)+1;
      if(state.readOkScans>=HEALTHY_SCANS_TO_CLEAR_OUTAGE) state.readNotified=false;
      state.sourceFailures=input.sourceError?(state.sourceFailures??0)+1:0;
      // Only a gap that stops price alerts is worth a system notification. Missing
      // funding/OI figures or a delayed news feed stay visible on the page only.
      const critical=Boolean(input.sourceError && input.sourceCritical);
      state.criticalSourceFailures=critical?(state.criticalSourceFailures??0)+1:0;
      // Clear an outage only after consecutive healthy scans, so a flapping source
      // does not open a new outage (and send another push) every few minutes.
      state.healthyScans=input.sourceError?0:(state.healthyScans??0)+1;
      if(state.healthyScans>=HEALTHY_SCANS_TO_CLEAR_OUTAGE) {state.outage=null;state.outageNotified=false;}
      const notifySource=critical && state.criticalSourceFailures>=3;
      const sourceTitle='持仓监控数据不完整',sourceBody=`${input.sourceError}，请打开 Holding 查看。`;
      if(state.sourceFailures>=3 && !state.outage) openOutage(state,sourceTitle,sourceBody,nowMs,notifySource);
      else if(notifySource) notifyOutage(state,sourceTitle,sourceBody,nowMs);
      for(const observation of input.observations) {
        const at=Date.parse(observation.occurredAt);
        if(!Number.isFinite(at) || at>nowMs || nowMs-at>ttlMs) continue;
        for(const position of next) {
          if(position.missing || position.symbol!==observation.symbol || (observation.side && observation.side!==position.side) || at<=Date.parse(position.openedAt) && !(riskAlerts && observation.trail)) continue;
          const id=`holding:${position.epoch}:${observation.id}`;
          const adverse=observation.direction && observation.direction!==position.side;
          const title=`${position.symbol} · ${position.side==='LONG'?'多仓':'空仓'} · ${observation.title}`.slice(0,120);
          const body=`${adverse?'与持仓方向相反。':''}${observation.body}`.slice(0,320);
          const row=rows.get(position.key);
          if(row && observation.trail) {trailAlert(row,position,observation,id,title,body,at,nowMs);continue;}
          if(!record(id,position,observation.kind,title,body,at,observation.important)) continue;
          if(!observation.important) continue;
          // Per direction: a favourable move must not silence the adverse one that follows.
          const cooldownKey=`${position.epoch}:${observation.kind}:${observation.direction??''}`;
          const last=lastPushAt(cooldownKey,nowMs);
          if(last && nowMs-last<cooldownMs) continue;
          append({id,source:'holding',stage:'holding_alert',episodeId:id,priority:observation.priority??(adverse?0:1),title,body,target:'/holding',occurredAt:new Date(nowMs).toISOString(),sourcePublishedAt:observation.occurredAt,expiresAt:new Date(at+ttlMs).toISOString(),ruleVersion:'holding-v1',evidence:[position.key,position.epoch]});
          db.prepare('INSERT OR REPLACE INTO holding_monitor_cooldowns VALUES(?,?)').run(cooldownKey,nowMs);
        }
      }
      if(riskAlerts) {
        const held=new Map(input.positions.filter(p=>p.amount!==0).map(p=>[`${p.symbol}:${p.side}`,p]));
        const known=new Set(next.map(p=>p.key));
        for(const [key,row] of rows) {
          const gone=flushGone(row,held,nowMs);
          if(gone) alerts.push(gone);
          if(!known.has(key) && rowFinished(row,nowMs)) rows.delete(key);
        }
        for(const alert of mergeAlerts(alerts)) appendRiskAlert(alert,nowMs);
        state.riskError=riskErrorText([...rows.values()].filter(row=>known.has(row.key)));
        db.exec('DELETE FROM holding_risk_alert_rows');
        const insert=db.prepare('INSERT INTO holding_risk_alert_rows VALUES(?,?)');
        for(const [key,row] of rows) insert.run(key,JSON.stringify(row));
      } else {
        // Switched off: forget, so switching on again starts from what is true then.
        state.riskError=null;
        db.exec('DELETE FROM holding_risk_alert_rows');
      }
      save(state);
      const cutoff=nowMs-15*86400000;
      db.prepare('DELETE FROM holding_monitor_events WHERE at<?').run(cutoff);
      db.prepare("DELETE FROM holding_monitor_outbox WHERE json_extract(json,'$.expiresAt')<?").run(new Date(cutoff).toISOString());
      db.prepare('DELETE FROM holding_monitor_cooldowns WHERE at<?').run(cutoff);
    });
  }
  function appendRiskAlert(alert:RiskAlert,nowMs:number) {
    const {row,meta}=alert,single=meta.items.length===1;
    const id=`holding:${row.epoch}:${meta.kind}:${randomUUID()}`;
    const title=(single?`${positionLabel(row)} · ${alert.title}`:alert.title).slice(0,120),body=alert.body.slice(0,320),at=new Date(nowMs).toISOString();
    record(id,single?row as unknown as Position:null,`risk_${meta.kind}`,title,body,nowMs,true);
    append({id,source:'holding',stage:'holding_alert',episodeId:id,priority:0,title,body,target:'/holding',occurredAt:at,sourcePublishedAt:at,
      expiresAt:new Date(nowMs+alert.ttlMs).toISOString(),ruleVersion:'holding-v3',evidence:[row.key,row.epoch],urgency:alert.urgency,holding:meta});
  }
  /**
   * Trail-line events with the switch on. As before a peak gives one "near" and one "crossed" event, but a
   * crossing after the price was back on the safe side is a new event, and an event held back by the
   * cooldown is delivered later if it is still true (recorded, but not in the outbox).
   */
  function trailAlert(row:HoldingRiskRow,position:Position,observation:HoldingMonitorObservation,baseId:string,title:string,body:string,at:number,nowMs:number) {
    const breach=observation.kind==='trail_breach';
    let id=baseId,free=false;
    if(breach) {
      if(row.armed) row.breach={id:recorded(baseId)?`${baseId}:again:${randomUUID().slice(0,8)}`:baseId,rearmed:true};
      else if(!row.breach || row.breach.id.split(':again:')[0]!==baseId) row.breach={id:baseId,rearmed:false};
      row.armed=false;id=row.breach.id;
      free=row.breach.rearmed && stormOpen(row.breachPushes,nowMs);
    }
    const again=id!==baseId;
    record(id,position,observation.kind,again?title.replace(observation.title,'再次'+observation.title):title,body,at,observation.important);
    if(!observation.important || inOutbox(id)) return;
    const cooldownKey=`${position.epoch}:${observation.kind}:`,last=lastPushAt(cooldownKey,nowMs);
    if(!free && last && nowMs-last<cooldownMs) return;
    append({id,source:'holding',stage:'holding_alert',episodeId:id,priority:0,title:again?title.replace(observation.title,'再次'+observation.title):title,body,target:'/holding',occurredAt:new Date(nowMs).toISOString(),sourcePublishedAt:observation.occurredAt,
      expiresAt:new Date(nowMs+HOLDING_QUEUE_TTL_MS).toISOString(),ruleVersion:'holding-v3',evidence:[position.key,position.epoch],urgency:breach?HOLDING_PUSH_URGENCY.breach:HOLDING_PUSH_URGENCY.near,
      holding:{kind:breach?'trail_breach':'trail_near',at:nowMs,...observation.trail,items:[{key:position.key,epoch:position.epoch}]}});
    db.prepare('INSERT OR REPLACE INTO holding_monitor_cooldowns VALUES(?,?)').run(cooldownKey,nowMs);
    if(breach) row.breachPushes=[...row.breachPushes.filter(time=>nowMs-time<cooldownMs),nowMs];
  }
  return {
    applyScan,fail,
    /** Per-position trail % overrides, keyed `SYMBOL:SIDE`; they outlive the position so a re-open keeps them. */
    readRiskSettings():Record<string,number> {return Object.fromEntries(db.prepare('SELECT position_key,trail_pct FROM holding_risk_settings').all().map(r=>[String(r.position_key),Number(r.trail_pct)]));},
    setRiskTrail(key:string,trailPct:number|null,nowMs=Date.now()) {
      if(trailPct===null) db.prepare('DELETE FROM holding_risk_settings WHERE position_key=?').run(key);
      else db.prepare('INSERT OR REPLACE INTO holding_risk_settings VALUES(?,?,?)').run(key,trailPct,nowMs);
    },
    writeRiskStats(stats:object,nowMs:number) {db.prepare('INSERT OR REPLACE INTO holding_risk_stats VALUES(1,?,?)').run(nowMs,JSON.stringify(stats));},
    readRiskStats():{computedAt:number;stats:unknown}|null {const row=db.prepare('SELECT computed_at,json FROM holding_risk_stats WHERE id=1').get();return row?{computedAt:Number(row.computed_at),stats:JSON.parse(String(row.json))}:null;},
    snapshot(nowMs=Date.now()) {
      const state=read();
      const { status, updatedAt, lastSuccessAt, error } = summarizeHoldingState(state, nowMs);
      const rows=readRows();
      return {status,updatedAt,lastSuccessAt,error,positions:state.positions.map(({epoch,missing,...p})=>{
        const row=rows.get(p.key);
        return {...p,pendingClose:missing>0,risk:row?.epoch===epoch?{liquidationPrice:row.liq,liquidationRoomPct:row.liqRoom,liquidationProvided:row.liqHad,issues:activeIssues(row).map(issueLabel)}:null};
      }),events:db.prepare('SELECT json FROM holding_monitor_events ORDER BY at DESC,id DESC LIMIT 30').all().map(r=>JSON.parse(String(r.json)))};
    },
    readAfter(sequence:number,limit:number):SequencedPushEvent[] {return db.prepare('SELECT sequence,json FROM holding_monitor_outbox WHERE sequence>? ORDER BY sequence LIMIT ?').all(sequence,Math.max(1,Math.min(1000,limit))).map(r=>({sequence:Number(r.sequence),event:JSON.parse(String(r.json))}));},
    getBaseline() {return {lastSequence:Number(db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='holding_monitor_outbox'),0) AS seq").get()?.seq??0)};},
    revalidate(event:PushEvent,nowMs:number) {
      if(event.source!=='holding' || Date.parse(event.expiresAt)<=nowMs) return false;
      const state=read();
      if(event.stage==='holding_health') return state.outage===event.evidence[0] && (state.failures>=3 || (state.criticalSourceFailures??0)>=3);
      if(state.failures || !state.lastSuccessAt || nowMs-Date.parse(state.lastSuccessAt)>freshMs) return false;
      return state.positions.some(p=>!p.missing && p.key===event.evidence[0] && p.epoch===event.evidence[1]);
    },
    /** Right before sending: what is true now (holding-risk-alerts.ts). A locked or unreadable database means "try again". */
    prepare(event:PushEvent,nowMs:number):PushPreparation {
      if(event.source!=='holding' || Date.parse(event.expiresAt)<=nowMs) return {action:'expire',reason:'event_expired'};
      try {
        const state=read();
        if(event.stage==='holding_health') {
          const {urgency,...payload}=event;void urgency;
          return state.outage===event.evidence[0] && (state.failures>=3 || (state.criticalSourceFailures??0)>=3)?{action:'send',event:payload}:{action:'expire',reason:'source_no_longer_qualified'};
        }
        const rows=readRows(),scannedAt=Date.parse(state.updatedAt??'');
        return prepareHoldingAlert(event,{rows,queued:inOutbox,readable:!state.failures && Boolean(state.lastSuccessAt) && isFresh(state.lastSuccessAt!,nowMs),
          // A scan that switched the account interface keeps a position it did not see without counting it as missing.
          positions:new Map(state.positions.map(p=>[p.key,{epoch:p.epoch,pending:p.missing>0 || (rows.get(p.key)?.at??scannedAt)<scannedAt}]))},nowMs);
      } catch {return {action:'retry',reason:'holding_state_unavailable'};}
    },
    close:()=>db.close(),
  };
}

export function readHoldingMonitoredSymbols() {
  const path=getRuntimeDataPath(process.env,'holding-monitor.sqlite');
  if(!existsSync(path)) return [] as string[];
  let db:DatabaseSync|undefined;
  try {
    db=new DatabaseSync(path,{readOnly:true});
    const row=db.prepare('SELECT json FROM holding_monitor_state WHERE id=1').get();
    const state:State=row?JSON.parse(String(row.json)):emptyState();
    // A read failure must not remove a real position from market collection.
    return [...new Set(state.positions.map(p=>p.symbol))];
  } catch {return [] as string[];} finally {db?.close();}
}
