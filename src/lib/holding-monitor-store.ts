import { captureArchiveChanges } from "./backtest-archive.ts";
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getRuntimeDataPath } from './runtime-storage.ts';
import type { PushEvent, SequencedPushEvent } from './important-push-types.ts';

type Side = 'LONG' | 'SHORT';
export type HoldingMonitorPositionInput = {symbol:string;side:Side;amount:number;markPrice:number;fundingRate?:number|null;oiChangePct?:number|null;metricsAt?:string|null};
// side: only the position on that side receives it (holding-risk.ts trail lines); priority overrides the adverse/favourable default.
export type HoldingMonitorObservation = {id:string;symbol:string;kind:string;side?:Side;direction?:Side;priority?:0|1;title:string;body:string;occurredAt:string;important:boolean};
type Position = {key:string;symbol:string;side:Side;openedAt:string;markPrice:number;fundingRate:number|null;oiChangePct:number|null;metricsAt:string|null;missing:number;epoch:string};
type State = {account:string|null;updatedAt:string|null;lastSuccessAt:string|null;error:string|null;failures:number;sourceFailures?:number;criticalSourceFailures?:number;healthyScans?:number;outage:string|null;outageNotified?:boolean;lastHealthPushAt?:number|null;positions:Position[]};
const freshMs = 180_000;
const ttlMs = 600_000;
const cooldownMs = 30 * 60_000;
const HEALTHY_SCANS_TO_CLEAR_OUTAGE = 3;
// Health notifications are about the monitor itself, not the market. A source that
// flaps for hours must not page the user every time it recovers and breaks again.
export const HOLDING_HEALTH_PUSH_COOLDOWN_MS = 2 * 60 * 60_000;
const emptyState = ():State => ({account:null,updatedAt:null,lastSuccessAt:null,error:null,failures:0,outage:null,positions:[]});
const finite = (value:unknown):value is number => typeof value === 'number' && Number.isFinite(value);

function summarizeHoldingState(state: Pick<State, 'updatedAt' | 'lastSuccessAt' | 'error' | 'failures' | 'criticalSourceFailures'>, nowMs: number) {
  const stale = !state.lastSuccessAt || nowMs - Date.parse(state.lastSuccessAt) > freshMs;
  const status = state.error ? 'error' : !state.updatedAt ? 'waiting' : stale ? 'stale' : 'live';
  // Only a failed read or a price-scan gap stops holding alerts (see applyScan). Missing
  // funding/OI figures or a delayed news feed are shown on the page but are not an outage.
  const critical = Boolean(state.error) && (state.failures > 0 || (state.criticalSourceFailures ?? 0) > 0);
  return { status, stale, critical, updatedAt: state.updatedAt, lastSuccessAt: state.lastSuccessAt, error: state.error } as const;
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

export function openHoldingMonitorStore(path = getRuntimeDataPath(process.env,'holding-monitor.sqlite')) {
  if(path!==':memory:') mkdirSync(dirname(path),{recursive:true});
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000;
    CREATE TABLE IF NOT EXISTS holding_monitor_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_monitor_events(id TEXT PRIMARY KEY,position_key TEXT,epoch TEXT,kind TEXT NOT NULL,at INTEGER NOT NULL,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS holding_monitor_events_time ON holding_monitor_events(at);
    CREATE TABLE IF NOT EXISTS holding_monitor_outbox(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_monitor_cooldowns(key TEXT PRIMARY KEY,at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_risk_settings(position_key TEXT PRIMARY KEY,trail_pct REAL NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS holding_risk_stats(id INTEGER PRIMARY KEY CHECK(id=1),computed_at INTEGER NOT NULL,json TEXT NOT NULL);`);
  captureArchiveChanges(db, ["holding_monitor_cooldowns"]);
  function read():State {const row=db.prepare('SELECT json FROM holding_monitor_state WHERE id=1').get();return row?JSON.parse(String(row.json)):emptyState();}
  function save(state:State) {db.prepare('INSERT OR REPLACE INTO holding_monitor_state VALUES(1,?)').run(JSON.stringify(state));}
  function transaction<T>(fn:()=>T):T {db.exec('BEGIN IMMEDIATE');try {const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
  function append(event:PushEvent) {db.prepare('INSERT OR IGNORE INTO holding_monitor_outbox(id,json) VALUES(?,?)').run(event.id,JSON.stringify(event));}
  function record(id:string,position:Position|null,kind:string,title:string,body:string,at:number,important:boolean) {
    return db.prepare('INSERT OR IGNORE INTO holding_monitor_events VALUES(?,?,?,?,?,?)').run(id,position?.key??null,position?.epoch??null,kind,at,JSON.stringify({id,symbol:position?.symbol??null,side:position?.side??null,kind,title,body,occurredAt:new Date(at).toISOString(),important})).changes>0;
  }
  function openOutage(state:State,title:string,body:string,nowMs:number,notify:boolean) {
    state.outage=randomUUID();state.outageNotified=false;
    record('holding:health:'+state.outage,null,'health',title,body,nowMs,notify);
    if(notify) notifyOutage(state,title,body,nowMs);
  }
  function notifyOutage(state:State,title:string,body:string,nowMs:number) {
    if(!state.outage || state.outageNotified) return;
    state.outageNotified=true;
    if(state.lastHealthPushAt && nowMs-state.lastHealthPushAt<HOLDING_HEALTH_PUSH_COOLDOWN_MS) return;
    state.lastHealthPushAt=nowMs;
    const id='holding:health:'+state.outage;
    const at=new Date(nowMs).toISOString();
    append({id,source:'holding',stage:'holding_health',episodeId:id,priority:0,title,body,target:'/holding',occurredAt:at,sourcePublishedAt:at,expiresAt:new Date(nowMs+ttlMs).toISOString(),ruleVersion:'holding-v2',evidence:[state.outage]});
  }
  function fail(error:string,nowMs=Date.now()) {
    transaction(()=>{
      const state=read(); state.failures++;state.updatedAt=new Date(nowMs).toISOString();state.error=error;
      state.positions=state.positions.map(p=>({...p,missing:0}));
      const title='持仓监控暂时中断',body='连续读取失败，保留原持仓；行情提醒暂停，请打开 Holding 检查。';
      if(state.failures>=3) {if(!state.outage) openOutage(state,title,body,nowMs,true); else notifyOutage(state,title,body,nowMs);}
      save(state);
    });
  }
  function applyScan(input:{account:string;observedAt:string;positions:HoldingMonitorPositionInput[];observations:HoldingMonitorObservation[];nowMs:number;sourceError?:string|null;sourceCritical?:boolean}) {
    const {nowMs}=input; const sampleAt=Date.parse(input.observedAt);
    if(!input.account || !Number.isFinite(sampleAt) || sampleAt>nowMs+1000 || nowMs-sampleAt>freshMs || input.positions.some(p=>!p.symbol || !['LONG','SHORT'].includes(p.side) || !finite(p.amount) || !finite(p.markPrice) || p.markPrice<=0)) throw new Error('invalid_holding_snapshot');
    transaction(()=>{
      let state=read();
      const switched=state.account!==input.account;
      if(switched) {
        state=emptyState();state.account=input.account;
        db.exec('DELETE FROM holding_monitor_events; DELETE FROM holding_monitor_cooldowns;');
      }
      if(state.lastSuccessAt && sampleAt<=Date.parse(state.lastSuccessAt)) return;
      const previous=new Map(state.positions.map(p=>[p.key,p]));
      const next:Position[]=[];
      const keys=new Set<string>();
      for(const raw of input.positions.filter(p=>p.amount!==0)) {
        const key=`${raw.symbol}:${raw.side}`;
        if(keys.has(key)) throw new Error('invalid_duplicate_position');
        keys.add(key);
        const old=previous.get(key);
        const position:Position={key,symbol:raw.symbol,side:raw.side,openedAt:old?.openedAt??input.observedAt,markPrice:raw.markPrice,fundingRate:finite(raw.fundingRate)?raw.fundingRate:null,oiChangePct:finite(raw.oiChangePct)?raw.oiChangePct:null,metricsAt:raw.metricsAt??null,missing:0,epoch:old?.epoch??randomUUID()};
        next.push(position);
        if(!old) record('holding:open:'+position.epoch,position,'opened','开始监控',`${raw.symbol} ${raw.side==='LONG'?'多仓':'空仓'}已加入监控`,nowMs,false);
      }
      for(const old of previous.values()) if(!keys.has(old.key)) {
        if(old.missing<1) next.push({...old,missing:old.missing+1});
        else record('holding:close:'+old.epoch,old,'closed','停止监控','连续两次成功读取确认持仓已平',nowMs,false);
      }
      state.positions=next;state.lastSuccessAt=input.observedAt;state.updatedAt=new Date(nowMs).toISOString();state.error=input.sourceError??null;state.failures=0;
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
          if(position.missing || position.symbol!==observation.symbol || (observation.side && observation.side!==position.side) || at<=Date.parse(position.openedAt)) continue;
          const id=`holding:${position.epoch}:${observation.id}`;
          const adverse=observation.direction && observation.direction!==position.side;
          const title=`${position.symbol} · ${position.side==='LONG'?'多仓':'空仓'} · ${observation.title}`.slice(0,120);
          const body=`${adverse?'与持仓方向相反。':''}${observation.body}`.slice(0,320);
          if(!record(id,position,observation.kind,title,body,at,observation.important)) continue;
          if(!observation.important) continue;
          // Per direction: a favourable move must not silence the adverse one that follows.
          const cooldownKey=`${position.epoch}:${observation.kind}:${observation.direction??''}`;
          const last=Number(db.prepare('SELECT at FROM holding_monitor_cooldowns WHERE key=?').get(cooldownKey)?.at??0);
          if(last && nowMs-last<cooldownMs) continue;
          append({id,source:'holding',stage:'holding_alert',episodeId:id,priority:observation.priority??(adverse?0:1),title,body,target:'/holding',occurredAt:new Date(nowMs).toISOString(),sourcePublishedAt:observation.occurredAt,expiresAt:new Date(at+ttlMs).toISOString(),ruleVersion:'holding-v1',evidence:[position.key,position.epoch]});
          db.prepare('INSERT OR REPLACE INTO holding_monitor_cooldowns VALUES(?,?)').run(cooldownKey,nowMs);
        }
      }
      save(state);
      const cutoff=nowMs-15*86400000;
      db.prepare('DELETE FROM holding_monitor_events WHERE at<?').run(cutoff);
      db.prepare("DELETE FROM holding_monitor_outbox WHERE json_extract(json,'$.expiresAt')<?").run(new Date(cutoff).toISOString());
      db.prepare('DELETE FROM holding_monitor_cooldowns WHERE at<?').run(cutoff);
    });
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
      return {status,updatedAt,lastSuccessAt,error,positions:state.positions.map(({epoch,missing,...p})=>{void epoch;return {...p,pendingClose:missing>0};}),events:db.prepare('SELECT json FROM holding_monitor_events ORDER BY at DESC,id DESC LIMIT 30').all().map(r=>JSON.parse(String(r.json)))};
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
