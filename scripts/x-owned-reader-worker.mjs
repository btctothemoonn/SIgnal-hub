import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getXOwnedReaderConfig } from "../src/lib/x-owned-reader-config.ts";
import { runXOwnedReaderCycle } from "../src/lib/x-owned-reader-cycle.ts";
import { runOwnedReaderBridge } from "../src/lib/x-owned-reader-protocol.ts";
import { getXOwnedReaderPause, readOwnedReaderCooldown, safeXOwnedReason } from "../src/lib/x-owned-reader-state.ts";
import { classifyHkRound } from "../src/lib/x-mutual-backup.ts";
import { getXPipelineConfiguredAccounts } from "../src/lib/x-pipeline-accounts.ts";
import { loadRuntimeConfig } from "../src/lib/runtime-config.ts";
import { backfillMissingXTranslations } from "../src/lib/x-translation-backfill.ts";
import { getXPipelineDb } from "../src/lib/x-pipeline-store.ts";
import { recordXOwnedReaderNextStart, recordXOwnedReaderRoundEnd, recordXOwnedReaderRoundStart, restoreXOwnedReaderSchedule } from "../src/lib/x-owned-reader-schedule.ts";

function log(event,data={}) { console.log(JSON.stringify({at:new Date().toISOString(),event,...data})); }
async function loadEnvFile(path) {
  try {
    const source=await readFile(path,"utf8");
    for(const line of source.split(/\r?\n/)) {
      const value=line.trim(); if(!value || value.startsWith("#"))continue;
      const separator=value.indexOf("=");if(separator<1)continue;
      const key=value.slice(0,separator).trim();
      if(!process.env[key])process.env[key]=value.slice(separator+1).trim().replace(/^["']|["']$/g,"");
    }
  } catch { /* A service may supply its environment without local env files. */ }
}

// lastStartedAt: the previous round's start restored after a restart (PM #100); null runs at once.
// runCycle receives the round's start time. onStart/onFinish persist the schedule; they must not throw.
export function createXOwnedReaderScheduler({intervalMs=300000,now=Date.now,runCycle,cooldownJitterMs=1000,lastStartedAt:restoredStartedAt=null,onStart,onFinish}) {
  let lastStartedAt=restoredStartedAt;let inFlight=false;let cooldownUntil=null;
  const jitter=Math.max(0,cooldownJitterMs);
  const nextStartAt=()=>{
    if(lastStartedAt===null) return null;
    const intervalAt=lastStartedAt+intervalMs;
    return cooldownUntil===null ? intervalAt : Math.max(intervalAt, cooldownUntil);
  };
  const waitReason=()=>{
    const startAt=nextStartAt();
    if(startAt===null || now()>=startAt) return "due";
    if(cooldownUntil!==null && now()<cooldownUntil && cooldownUntil>=lastStartedAt+intervalMs) return "waiting_cooldown";
    return "not_due";
  };
  return {
    delayUntilNextStart() {const startAt=nextStartAt(); return startAt===null ? 0 : Math.max(0,startAt-now());},
    waitReason,
    async run() {
      if(inFlight)return {status:"skipped",reason:"in_progress"};
      const startAt=nextStartAt();
      if(startAt!==null && now()<startAt) return {status:"skipped",reason:waitReason()==="waiting_cooldown" ? "waiting_cooldown" : "not_due"};
      inFlight=true;lastStartedAt=now();onStart?.(lastStartedAt);
      let finished=null;
      try {
        const result=await runCycle(lastStartedAt);
        const retry=result?.status==="paused" && result.nextRetryAt ? Date.parse(result.nextRetryAt) : Number.NaN;
        cooldownUntil=Number.isFinite(retry) ? retry+jitter : null;
        finished=result ?? null;
        return result;
      } finally {inFlight=false;onFinish?.(now(),finished);}
    },
  };
}

export async function runXOwnedReaderDoctor(config=getXOwnedReaderConfig(),bridgeRunner=runOwnedReaderBridge) {
  const summary={ok:false,protocolVersion:1,sdkVersion:null,sessionAvailable:false,coolingDown:false,nextRetryAt:null,reason:null};
  if(!config.sessionDbPath || !config.cooldownFilePath)return {...summary,reason:"configuration_missing"};
  let checked=false;
  const task={version:1,mode:"doctor",runId:randomUUID(),sessionDbPath:config.sessionDbPath,cooldownFilePath:config.cooldownFilePath,maxRequests:0,deadlineMs:Math.min(config.deadlineMs,10000),minIntervalMs:config.minIntervalMs,maxPages:0,accounts:[]};
  try {
    await bridgeRunner(task,config,event=>{
      if(event.type === "doctor") {
        if(checked)throw new Error("protocol_invalid");checked=true;
        summary.sdkVersion=event.sdkVersion;summary.sessionAvailable=event.sessionAvailable;summary.coolingDown=event.coolingDown;summary.nextRetryAt=event.nextRetryAt;
      } else if(event.type === "error" || event.type === "paused") summary.reason=safeXOwnedReason(event.reason,"bridge_failed");
    });
    summary.ok=checked && summary.sdkVersion === "0.20.1" && summary.sessionAvailable;
    if(!summary.ok && !summary.reason)summary.reason=!checked ? "bridge_missing_completion" : summary.sdkVersion!=="0.20.1" ? "sdk_unavailable" : "session_unavailable";
  } catch(error) {summary.reason=safeXOwnedReason(error instanceof Error ? error.message : null,"bridge_failed");}
  return summary;
}

// PM #98: one-time mutual-backup notices go into the existing ops push queue (deduplicated by event ID).
async function mutualBackupNotify(event) {
  const { openOpsPushOutbox } = await import("../src/lib/ops-watchdog-push.ts");
  const outbox=openOpsPushOutbox();
  try { outbox.appendEvent(event); } finally { outbox.close(); }
}

async function main() {
  await loadEnvFile(resolve(process.cwd(),".env.local"));await loadEnvFile(resolve(process.cwd(),".env"));
  const config=getXOwnedReaderConfig();
  if(process.argv.includes("--doctor")) {
    const summary=await runXOwnedReaderDoctor(config);console.log(JSON.stringify(summary));if(!summary.ok)process.exitCode=1;return;
  }
  const once=process.argv.includes("--once");let translationInFlight=false;
  // PM #100: only the long-running service keeps a saved schedule; --once and a disabled reader run at once as before.
  const daemon=!once && config.enabled;
  let scheduleDb=null;let restored=null;
  const persist=(write)=>{if(!scheduleDb)return;try {write(scheduleDb);} catch {log("x_owned_reader_schedule_write_failed",{reason:"schedule_write_failed"});}};
  if(daemon) {
    try {
      scheduleDb=getXPipelineDb();restored=restoreXOwnedReaderSchedule(scheduleDb,Date.now(),config.intervalMs);
      // An indefinite stop (403, login challenge) is reported by a round that returns before any request, so run it
      // at once as before: PM #98 then asks LA to take over without waiting for the schedule.
      const pause=getXOwnedReaderPause(scheduleDb);const cooldown=config.cooldownFilePath ? readOwnedReaderCooldown(config.cooldownFilePath) : null;
      const stopped=Boolean((pause && !pause.nextRetryAt) || (cooldown && !cooldown.nextRetryAt));
      log("x_owned_reader_schedule_restored",{source:restored.source,lastStartedAt:restored.lastStartedAt===null ? null : new Date(restored.lastStartedAt).toISOString(),interruptedAt:restored.interruptedAt,stopped});
      if(stopped) restored={...restored,lastStartedAt:null};
    } catch {log("x_owned_reader_schedule_restore_failed",{reason:"schedule_unavailable"});}
  }
  const scheduler=createXOwnedReaderScheduler({intervalMs:config.intervalMs,lastStartedAt:restored?.lastStartedAt ?? null,
    onStart:startedMs=>persist(db=>recordXOwnedReaderRoundStart(db,startedMs)),onFinish:(endedMs,result)=>persist(db=>recordXOwnedReaderRoundEnd(db,endedMs,result?.status ?? "error",result ? classifyHkRound(result) : "fail")),runCycle:async(startedMs)=>{
    const accounts=getXPipelineConfiguredAccounts(await loadRuntimeConfig());
    // The round's start doubles as each author's attempt time, so a restart reads the same start from both places.
    const result=await runXOwnedReaderCycle({accounts,config,...(Number.isFinite(startedMs) ? {nowMs:startedMs} : {}),...(config.mutualBackup ? {notify:mutualBackupNotify} : {})});
    log("x_owned_reader_cycle",result);
    if(result.ingested>0 && !translationInFlight) {
      translationInFlight=true;
      void backfillMissingXTranslations({limit:5}).catch(()=>log("x_owned_reader_translation_failed",{reason:"translation_failed"})).finally(()=>{translationInFlight=false;});
    }
    return result;
  }});
  if(!daemon) {const result=await scheduler.run();if(result.status==="error")process.exitCode=1;return;}
  const schedule=()=>{
    const delayMs=scheduler.delayUntilNextStart();
    const reason=scheduler.waitReason();
    persist(db=>recordXOwnedReaderNextStart(db,Date.now()+delayMs));
    if(reason!=="due") log("x_owned_reader_schedule",{delayMs,reason});
    setTimeout(()=>{void scheduler.run().then(result=>{if(result?.status==="skipped") log("x_owned_reader_cycle",{status:result.status,reason:result.reason});}).catch(()=>log("x_owned_reader_worker_failed",{reason:"bridge_failed"})).finally(schedule);},delayMs);
  };
  schedule();
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error=>{log("x_owned_reader_worker_failed",{reason:safeXOwnedReason(error instanceof Error ? error.message : null,"bridge_failed")});process.exitCode=1;});
}
