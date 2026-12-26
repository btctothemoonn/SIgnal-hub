import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getXPipelineDb, setXPipelineHealth, upsertXPipelineFeedOnly, upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";
import { normalizeXOwnedUsername, selectXOwnedReaderAccounts, X_OWNED_SOFT_COOLDOWN_REQUEST_RATIO, X_OWNED_STRUCTURAL_ISOLATE_AFTER, X_OWNED_STRUCTURAL_RETRY_MS, xOwnedReaderSoftCooldownMs, type XOwnedReaderConfig } from "./x-owned-reader-config.ts";
import { getXOwnedReaderAccountState, getXOwnedReaderPause, initXOwnedReaderStateDb, pauseXOwnedReader, prepareXOwnedReaderAccounts, readOwnedReaderCooldown, recordXOwnedReaderRoutes, safeXOwnedReason, X_OWNED_STRUCTURAL_REASONS, getEffectiveXOwnedReaderConfig } from "./x-owned-reader-state.ts";
import { runOwnedReaderBridge, validateXOwnedReaderEvent, type XOwnedReaderTask, type XOwnedReaderTaskAccount, type XOwnedReaderEvent } from "./x-owned-reader-protocol.ts";
import { isXOwnedReaderCheckDue, xOwnedReaderCheckRounds, xOwnedReaderSpreadQuietChecks } from "./x-owned-reader-activity.ts";
import { prepare985AuditAccounts, complete985Audit, fetch985AuditEvidence, get985AuditLiveSince, record985PostRecheckAttempt, sync985ConfiguredAuthors, sync985AuthorMonitoringEvidence, type X985AuditEvidence } from "./x-985-audit.ts";
import type { TwitterFeedItem } from "./6551-twitter.ts";
import { get985FailoverStatus, select985FailoverAccounts } from './x-985-failover.ts';
import type { HostTime } from './x-985-outage.ts';
import { bothStopped, decideHkCoversLa, laCoverLookbackFrom, notices, readHkEvidence, recordHkRound, sendNotice, XMB, type HkCoversLa, type HkEvidence, type HkRoundResult, type Notify } from './x-mutual-backup.ts';

let inFlight=false;
// PM #100: activity tiers apply from the first round of a process. Tiers come from SQLite (posts and last
// successful checks), so a restart keeps them; deploy readiness leaves deferred quiet authors out of its sample.
type BridgeRunner=(task:XOwnedReaderTask,config:XOwnedReaderConfig,onEvent:(event:XOwnedReaderEvent)=>unknown|Promise<unknown>)=>Promise<void>;
type CycleOptions={accounts:readonly (string|{username:string})[];config:XOwnedReaderConfig;db?:DatabaseSync;nowMs?:number;clock?:()=>number;bridgeRunner?:BridgeRunner;auditEvidenceProvider?:()=>Promise<X985AuditEvidence>;notify?:Notify;hostClock?:()=>HostTime};
type LaCoverCounts={laCoverActive:boolean;laCoverAttempted:number;laCoverCompleted:number;laCoverIncomplete:number};

export async function runXOwnedReaderCycle({accounts,config,db=getXPipelineDb(),nowMs=Date.now(),clock=Date.now,bridgeRunner=runOwnedReaderBridge,auditEvidenceProvider=fetch985AuditEvidence,notify,hostClock}:CycleOptions) {
  const result={status:"live",runId:randomUUID(),attempted:0,completed:0,incomplete:0,unavailable:0,deferredUnavailable:0,ingested:0,requests:null as number|null,deferredQuiet:0,failoverActive:false,failoverAttempted:0,failoverCompleted:0,failoverIncomplete:0,auditAttempted:0,auditCompleted:0,auditIncomplete:0,promotedUsernames:[] as string[],reason:null as string|null,nextRetryAt:null as string|null} as {status:string;runId:string;attempted:number;completed:number;incomplete:number;unavailable:number;deferredUnavailable:number;ingested:number;requests:number|null;deferredQuiet:number;failoverActive:boolean;failoverAttempted:number;failoverCompleted:number;failoverIncomplete:number;auditAttempted:number;auditCompleted:number;auditIncomplete:number;promotedUsernames:string[];reason:string|null;nextRetryAt:string|null} & Partial<LaCoverCounts>;
  // PM #98 (X_MUTUAL_BACKUP_ENABLED only): LA's authors join this round while LA is down. Without the flag nothing below changes.
  const mutual=config.mutualBackup && config.enabled;
  if(mutual) Object.assign(result,{laCoverActive:false,laCoverAttempted:0,laCoverCompleted:0,laCoverIncomplete:0});
  const laCoverNames=new Set<string>();const laCoverPending=new Set<string>();
  let laCover:{active:HkCoversLa|null;started:HkCoversLa|null;ended:HkCoversLa|null}={active:null,started:null,ended:null};
  let hkEvidence:HkEvidence|undefined;
  if(inFlight) return {...result,status:"skipped",reason:"in_progress"};
  inFlight=true;
  const pending=new Set<string>();const done=new Set<string>();const identities=new Map<string,string>();let cycleComplete=false;let globalPaused=false;let task:XOwnedReaderTask;
  const auditItems=new Map<string,TwitterFeedItem[]>();const auditPending=new Set<string>();let auditEvidence:X985AuditEvidence={healthy:false,monitored:[],tweetIds:[]};
  const failoverPending=new Set<string>();const failoverNames=new Set<string>();
  try {
    initXOwnedReaderStateDb(db);
    // PM #98: the reader's own record before this round touches it (re-anchors stale mutual-backup state).
    if(mutual) hkEvidence=readHkEvidence(db);
    config=getEffectiveXOwnedReaderConfig(config,db);
    const usernames=accounts.map(account=>typeof account === "string" ? account : account.username);
    const failover=get985FailoverStatus(db,nowMs,config.detect985,hostClock);
    result.failoverActive=config.enabled && config.failoverEnabled && failover.active;
    if(config.auditEnabled)sync985ConfiguredAuthors(usernames,db,nowMs);
    recordXOwnedReaderRoutes(usernames,config,db,nowMs);
    const pause=getXOwnedReaderPause(db);
    if(!config.enabled || (pause && (!pause.nextRetryAt || Date.parse(pause.nextRetryAt)>nowMs))) {
      result.status="paused";result.reason=config.enabled ? pause!.reason : "disabled";result.nextRetryAt=pause?.nextRetryAt || null;
      setXPipelineHealth({scope:"owned-reader",status:"paused",detail:result.reason},db);return result;
    }
    if(!config.sessionDbPath || !config.cooldownFilePath) {
      result.status="error";result.reason="configuration_missing";setXPipelineHealth({scope:"owned-reader",status:"error",detail:"configuration_missing"},db);return result;
    }
    if(pause) db.prepare("update x_owned_reader_control set paused=0 where id=1").run();
    const cooldown=readOwnedReaderCooldown(config.cooldownFilePath,nowMs);
    if(cooldown) {
      if(cooldown.nextRetryAt) pauseXOwnedReader(cooldown.reason,cooldown.nextRetryAt,db,nowMs);
      result.status="paused";result.reason=safeXOwnedReason(cooldown.reason);result.nextRetryAt=cooldown.nextRetryAt;
      setXPipelineHealth({scope:"owned-reader",status:"paused",detail:result.reason},db);return result;
    }
    const ordered=[...usernames].sort((a,b)=>String(getXOwnedReaderAccountState(a,db)?.lastSuccessfulCheckAt || '').localeCompare(String(getXOwnedReaderAccountState(b,db)?.lastSuccessfulCheckAt || '')));
    const owned=selectXOwnedReaderAccounts(ordered,config);
    const available=owned.filter(name => {
      const state=getXOwnedReaderAccountState(name,db);
      return state?.reason!=="account_unavailable" || !(Date.parse(state.nextRetryAt || "")>nowMs);
    });
    result.deferredUnavailable=owned.length-available.length;
    const rounds=new Map(owned.map(name=>{const key=normalizeXOwnedUsername(name);return [key,config.activityTiers ? xOwnedReaderCheckRounds(key,db,nowMs,mutual) : 1] as const;}));
    const dueFlags=available.map(name=>{const key=normalizeXOwnedUsername(name);const state=getXOwnedReaderAccountState(key,db);return {name,key,rounds:rounds.get(key) ?? 1,due:isXOwnedReaderCheckDue(state,rounds.get(key) ?? 1,config.intervalMs,nowMs),checkedMs:Date.parse(state?.lastSuccessfulCheckAt || "")};});
    const early=xOwnedReaderSpreadQuietChecks(dueFlags,config.intervalMs,nowMs);
    const due=dueFlags.filter(item=>item.due || early.has(item.key)).map(item=>item.name);
    result.deferredQuiet=available.length-due.length;
    let laCoverDue:string[]=[];
    if(mutual) {
      laCover=decideHkCoversLa(db,{node:config.laNode,nowMs,ownedAllowlist:config.allowlist,configured:usernames});
      result.laCoverActive=!!laCover.active;
      // PM #107: an earlier 985 takeover would use up places and requests LA's authors get today, so the previous rule decides.
      if(laCover.active && config.detect985) result.failoverActive=config.enabled && config.failoverEnabled && get985FailoverStatus(db,nowMs).active;
      // Same activity tiers as Hong Kong's own authors; the least recently checked go first.
      laCoverDue=(laCover.active?.authors ?? []).filter(key=>{
        const state=getXOwnedReaderAccountState(key,db);
        if(state?.reason==="account_unavailable" && Date.parse(state.nextRetryAt || "")>nowMs) return false;
        return isXOwnedReaderCheckDue(state,config.activityTiers ? xOwnedReaderCheckRounds(key,db,nowMs) : 1,config.intervalMs,nowMs);
      }).sort((a,b)=>String(getXOwnedReaderAccountState(a,db)?.lastSuccessfulCheckAt || '').localeCompare(String(getXOwnedReaderAccountState(b,db)?.lastSuccessfulCheckAt || '')) || a.localeCompare(b));
    }
    const prepared=prepareXOwnedReaderAccounts(due,config,db,nowMs);
    const queryAccounts=prepared.filter(account=>!("purpose" in account));
    const retries=prepared.filter(account=>"purpose" in account);
    result.attempted=queryAccounts.length;
    queryAccounts.forEach(account=>pending.add(account.username));
    if(!prepared.length && !result.failoverActive && !laCoverDue.length) {
      if(!due.length && owned.length) {
        result.reason=result.deferredUnavailable ? "account_unavailable" : "quiet_authors_not_due";
        setXPipelineHealth({scope:"owned-reader",status:"live",detail:`no checks due; ${result.deferredQuiet} quiet authors deferred`},db);return result;
      }
      const isolated=selectXOwnedReaderAccounts(ordered,config).length>0;
      result.status="paused";result.reason=isolated ? "structural_isolated" : null;
      setXPipelineHealth({scope:"owned-reader",status:"paused",detail:isolated ? "structural_isolated" : "no configured owned-reader accounts"},db);return result;
    }
    const liveAuditSince=config.auditEnabled ? get985AuditLiveSince(db,nowMs) : null;
    // LA's authors are read through the LA cover below, so neither the 985 audit nor the 985 takeover schedules them
    // too (the bridge rejects a task that names an author twice). Empty unless X_MUTUAL_BACKUP_ENABLED.
    const laCoverAll=new Set(laCover.active?.authors ?? []);
    let auditAccounts=liveAuditSince!==null ? prepare985AuditAccounts(laCoverAll.size ? usernames.filter(name=>!laCoverAll.has(normalizeXOwnedUsername(name))) : usernames,config.allowlist,db,nowMs,1,config.intervalMs,liveAuditSince) : [];
    const has985Primary=config.auditEnabled && usernames.some(name=>!config.allowlist.includes(normalizeXOwnedUsername(name)));
    if(has985Primary) {
      auditEvidence=await auditEvidenceProvider();
      sync985AuthorMonitoringEvidence(auditEvidence,db,nowMs);
      if(!auditEvidence.healthy) {
        for(const account of auditAccounts)complete985Audit({username:account.username,complete:false,reason:'upstream_evidence_unavailable'},[],auditEvidence,db,nowMs);
        auditAccounts=[];
      } else {
        const monitored=new Set(auditEvidence.monitored);
        queryAccounts.sort((a,b)=>Number(monitored.has(a.username))-Number(monitored.has(b.username)));
      }
    }
    result.auditAttempted=auditAccounts.length;auditAccounts.forEach(account=>{auditPending.add(account.username);auditItems.set(account.username,[]);});
    const fallbackNames=result.failoverActive ? select985FailoverAccounts(usernames.filter(name=>!laCoverAll.has(normalizeXOwnedUsername(name))),config.allowlist,db,nowMs) : [];
    const fallbackAccounts=prepareXOwnedReaderAccounts(fallbackNames,{...config,allowlist:fallbackNames},db,nowMs)
      .map(account=>({...account,purpose:'failover' as const}));
    result.failoverAttempted=fallbackAccounts.length;
    fallbackAccounts.forEach(account=>{failoverNames.add(account.username);failoverPending.add(account.username);});
    // At most 40 authors per round in total. LA's authors run under purpose 'cover': the bridge reads them after
    // everything main schedules (own posts and replies, audit, 985 takeover, retries), posts only, at most 2 pages,
    // and never counts them as required owned authors, so running out of budget on them cannot pause Hong Kong.
    const scheduled=new Set([...queryAccounts,...auditAccounts,...fallbackAccounts,...retries].map(account=>normalizeXOwnedUsername(account.username)));
    const laSlots=Math.max(0,XMB.maxAuthorsPerRound-scheduled.size);
    const laChosen=laCoverDue.filter(name=>!scheduled.has(name)).slice(0,laSlots);
    const laCoverAccounts=laChosen.length ? laCoverTaskAccounts(prepareXOwnedReaderAccounts(laChosen,{...config,allowlist:laChosen},db,nowMs),laCover.active!,db,nowMs) : [];
    laCoverAccounts.forEach(account=>{laCoverNames.add(account.username);laCoverPending.add(account.username);});
    if(mutual) result.laCoverAttempted=laCoverAccounts.length;
    if(!prepared.length && !auditAccounts.length && !fallbackAccounts.length && !laCoverAccounts.length) {result.reason='quiet_authors_not_due';return result;}
    task={version:1,runId:result.runId,sessionDbPath:config.sessionDbPath,cooldownFilePath:config.cooldownFilePath,maxRequests:config.maxRequests,deadlineMs:config.deadlineMs,minIntervalMs:config.minIntervalMs,maxPages:config.maxPages,accounts:[...queryAccounts,...auditAccounts,...fallbackAccounts,...retries,...laCoverAccounts]};
    setXPipelineHealth({scope:"owned-reader",status:"connecting",detail:`checking ${queryAccounts.length} trial accounts`},db);
    await bridgeRunner(task,config,async(raw)=>{
      const event=validateXOwnedReaderEvent(raw,task);
      if(cycleComplete || (globalPaused && event.type!=="cycle_complete" && event.type!=="error")) throw new Error("protocol_invalid");
      if(event.type==="cycle_complete") {cycleComplete=true;result.requests=typeof event.requests==='number'?event.requests:null;return;}
      if(event.type==="paused") {
        globalPaused=true;result.status="paused";result.reason=safeXOwnedReason(event.reason);
        const temporaryBudgetPause=["request_budget_reached","cycle_deadline_reached"].includes(result.reason);
        result.nextRetryAt=event.nextRetryAt as string|null;
        if(temporaryBudgetPause && !result.nextRetryAt) result.nextRetryAt=new Date(nowMs+config.intervalMs).toISOString();
        pauseXOwnedReader(result.reason,result.nextRetryAt,db,nowMs);return;
      }
      if(event.type==="error") {result.status="error";result.reason=safeXOwnedReason(event.reason,"bridge_failed");return;}
      if(event.type==="tweet") {
        const username=event.account!.username;const userId=event.account!.userId;
        if(done.has(username) || (identities.has(username) && identities.get(username)!==userId)) throw new Error("protocol_invalid");
        identities.set(username,userId);
        const item=event.feedItem!;
        if(auditItems.has(username)) {auditItems.get(username)!.push(item);return;}
        if(laCoverNames.has(username)) {
          // LA's authors: tweets and observations only; their note, tags and name stay as configured.
          db.exec("savepoint owned_reader_feed");
          try {upsertXPipelineFeedOnly({eventType:item.eventType || (item.quotedTweet?.relation === "reply" ? "NEW_TWEET_REPLY" : item.quotedTweet ? "NEW_TWEET_QUOTE" : "NEW_TWEET"),account:username,displayName:item.displayName,createdAt:item.createdAt,profileUrl:item.profileUrl,remark:"owned-reader",feedItem:item},db);db.prepare("update x_owned_reader_state set last_ingested_at=? where username_key=?").run(new Date(nowMs).toISOString(),username);db.exec("release owned_reader_feed");result.ingested++;}catch{db.exec("rollback to owned_reader_feed");db.exec("release owned_reader_feed");throw new Error("feed_write_failed");}
          return;
        }
        if((rounds.get(username) ?? 1)>1) item.lowFrequencyCollectedAt=new Date(Math.max(nowMs,clock())).toISOString();
        db.exec("savepoint owned_reader_feed");
        try {upsertXPipelineRealtimeUpdate({eventType:item.eventType || (item.quotedTweet?.relation === "reply" ? "NEW_TWEET_REPLY" : item.quotedTweet ? "NEW_TWEET_QUOTE" : "NEW_TWEET"),account:username,displayName:item.displayName,createdAt:item.createdAt,profileUrl:item.profileUrl,remark:"owned-reader",feedItem:item},db);db.prepare("update x_owned_reader_state set last_ingested_at=? where username_key=?").run(new Date(nowMs).toISOString(),username);db.exec("release owned_reader_feed");result.ingested++;}catch{db.exec("rollback to owned_reader_feed");db.exec("release owned_reader_feed");throw new Error("feed_write_failed");}
        return;
      }
      if(event.type!=="account_complete") throw new Error("protocol_invalid");
      const username=normalizeXOwnedUsername(event.username);
      if(done.has(username) || (identities.has(username) && identities.get(username)!==event.userId)) throw new Error("protocol_invalid");
      if(auditItems.has(username)) {
        const items=auditItems.get(username)!;
        let audited: ReturnType<typeof complete985Audit>;
        let recovered=0;
        db.exec("savepoint owned_reader_audit");
        try {
          const checkedAt=Math.max(nowMs,clock());
          audited=complete985Audit(event,items,auditEvidence,db,checkedAt,liveAuditSince!);
          if(event.complete || (typeof event.pages==='number' && event.pages>0))record985PostRecheckAttempt(username,db,nowMs,checkedAt);
          if(event.complete) {
            const lookup = db.prepare("select first_source, content_source, content_complete from x_feed where id=?");
            for (const item of items) {
              const existing = lookup.get(item.id);
              const cameFrom6551 = existing?.first_source === "6551" || existing?.content_source === "6551";
              if (existing && (!cameFrom6551 || existing.content_complete === 1)) continue;
              upsertXPipelineRealtimeUpdate({eventType:item.eventType || (item.quotedTweet ? "NEW_TWEET_QUOTE" : "NEW_TWEET"),account:username,displayName:item.displayName,createdAt:item.createdAt,profileUrl:item.profileUrl,remark:"owned-reader",feedItem:item},db);
              if (!existing) recovered++;
            }
          }
          if(audited.promotedIds.length) recordXOwnedReaderRoutes(usernames,config,db,nowMs);
          db.exec("release owned_reader_audit");
        } catch {
          db.exec("rollback to owned_reader_audit; release owned_reader_audit");
          throw new Error("feed_write_failed");
        }
        result.ingested+=recovered;
        if(audited.promotedIds.length) result.promotedUsernames.push(username);
        done.add(username);auditPending.delete(username);
        if(event.complete && audited.status!=='unavailable')result.auditCompleted++;else result.auditIncomplete++;
        return;
      }
      const state=getXOwnedReaderAccountState(username,db)!;
      const unavailable=event.reason==="account_unavailable";
      if(state.reason==="account_unavailable") {
        // Only a recheck that actually ran can move the pending window or record a gap.
        const retry=task.accounts.find(account=>account.username===username)!;
        const previous=state.coveredThroughAt || state.bootstrapFromAt!;
        const expired=Date.parse(previous)<Date.parse(retry.fromAt);
        db.prepare(`update x_owned_reader_state set last_attempt_at=?,pending_through_at=?,
          history_gap_from_at=case when ? then coalesce(history_gap_from_at,?) else history_gap_from_at end,
          history_gap_through_at=case when ? then ? else history_gap_through_at end where username_key=?`)
          .run(new Date(nowMs).toISOString(),retry.throughAt,Number(expired),previous,Number(expired),retry.fromAt,username);
        if(!failoverNames.has(username) && !laCoverNames.has(username)) result.attempted++;
      }
      if(unavailable) {
        const retryAt=new Date(Date.parse(String(event.checkedAt))+config.unavailableRetryMs).toISOString();
        db.prepare(`update x_owned_reader_state set user_id=coalesce(?,user_id),status='unavailable',reason='account_unavailable',
          unavailable_since_at=coalesce(unavailable_since_at,?),unavailable_reason=?,next_retry_at=?,
          incomplete_count=0,last_incomplete_reason=null,reply_coverage_complete=null,reply_reason=null,updated_at=?
          where username_key=?`).run(typeof event.userId==="string" ? event.userId : null, String(event.checkedAt),
            String(event.unavailableReason),retryAt,new Date(nowMs).toISOString(),username);
        done.add(username);
        if(failoverNames.has(username)) {failoverPending.delete(username);result.failoverIncomplete++;}
        else if(laCoverNames.has(username)) {laCoverPending.delete(username);result.laCoverIncomplete!++;}
        else {pending.delete(username);result.unavailable++;}
        return;
      }
      const incompleteCount=event.complete ? 0 : state.lastIncompleteReason===event.reason ? state.incompleteCount+1 : 1;
      const eventReason=safeXOwnedReason(event.reason);
      const isolate=!event.complete && X_OWNED_STRUCTURAL_REASONS.has(eventReason) && incompleteCount>=(config.structuralIsolateAfter || X_OWNED_STRUCTURAL_ISOLATE_AFTER);
      const reason=event.complete ? null : isolate ? "structural_isolated" : incompleteCount>=3 && ["page_limit_reached","request_budget_reached","cycle_deadline_reached"].includes(String(event.reason)) ? "backlog_limit_repeated" : eventReason;
      const nextRetryAt=isolate ? new Date(nowMs+(config.structuralRetryMs || X_OWNED_STRUCTURAL_RETRY_MS)).toISOString() : null;
      db.prepare(`update x_owned_reader_state set user_id=?,unavailable_since_at=null,unavailable_reason=null,status=?,reason=?,next_retry_at=?,incomplete_count=?,last_incomplete_reason=?,coverage_kind=?,reply_coverage_complete=?,reply_reason=?,subscriber_content_excluded=?,subscriber_excluded_tweet_ids_json=?,covered_through_at=case when ?=1 then ? else covered_through_at end,last_successful_check_at=case when ?=1 then ? else last_successful_check_at end,pending_through_at=case when ?=1 then null else pending_through_at end,updated_at=? where username_key=?`).run(String(event.userId),event.complete ? "complete" : "incomplete",reason,nextRetryAt,incompleteCount,event.complete ? null : eventReason,"posts-and-quotes",event.replyCoverageComplete ? 1 : 0,event.replyReason as string|null,Number(event.subscriberContentExcluded),JSON.stringify(event.subscriberExcludedTweetIds),event.complete ? 1 : 0,String(event.throughAt),event.complete ? 1 : 0,String(event.checkedAt),event.complete ? 1 : 0,new Date(nowMs).toISOString(),username);
      done.add(username);
      if(failoverNames.has(username)) {
        failoverPending.delete(username);if(event.complete)result.failoverCompleted++;else result.failoverIncomplete++;
      } else if(laCoverNames.has(username)) {
        laCoverPending.delete(username);if(event.complete)result.laCoverCompleted!++;else result.laCoverIncomplete!++;
      } else {pending.delete(username);if(event.complete)result.completed++;else result.incomplete++;}
    });
    if(!cycleComplete) throw new Error("bridge_missing_completion");
    if(pending.size && !globalPaused) {result.incomplete+=pending.size;if(result.status!=="error")result.status="incomplete";result.reason ||= "account_missing_completion";}
    if(result.incomplete && result.status==="live")result.status="incomplete";
    const softMs=xOwnedReaderSoftCooldownMs(config);
    if(softMs && !globalPaused && (result.status==="live" || result.status==="incomplete") && typeof result.requests==="number" && result.requests>=config.maxRequests*X_OWNED_SOFT_COOLDOWN_REQUEST_RATIO) {
      const endMs=Math.max(nowMs,clock());
      result.status="paused";result.reason="rate_budget_soft_cooldown";result.nextRetryAt=new Date(endMs+softMs).toISOString();
      pauseXOwnedReader(result.reason,result.nextRetryAt,db,endMs);
    }
  } catch(error) {result.status="error";result.reason=safeXOwnedReason(error instanceof Error ? error.message : null,"bridge_failed");}
  finally {
    inFlight=false;
    for(const username of failoverPending) {
      db.prepare("update x_owned_reader_state set status='incomplete',reason=?,next_retry_at=?,updated_at=? where username_key=?")
        .run(result.reason || 'request_budget_reached',result.nextRetryAt,new Date(nowMs).toISOString(),username);
      result.failoverIncomplete++;
    }
    setXPipelineHealth({scope:'985-failover',status:result.failoverActive ? result.status==='paused' ? 'paused' : result.status==='error' ? 'error' : 'live' : 'closed',
      detail:result.failoverActive ? `985 临时接管：本轮完成 ${result.failoverCompleted}/${result.failoverAttempted} 位，未完成 ${result.failoverIncomplete} 位` : '985 临时接管待命'},db);
    for(const username of laCoverPending) {
      db.prepare("update x_owned_reader_state set status='incomplete',reason=?,next_retry_at=?,updated_at=? where username_key=?")
        .run(result.reason || 'request_budget_reached',result.nextRetryAt,new Date(nowMs).toISOString(),username);
      result.laCoverIncomplete!++;
    }
    for(const username of auditPending) {
      complete985Audit({username,complete:false,reason:result.reason || "account_missing_completion"},[],auditEvidence,db,nowMs);result.auditIncomplete++;
    }
    const status=result.status === "paused" ? "paused" : result.status === "error" || result.status === "incomplete" ? "error" : "live";
    for(const username of pending) db.prepare("update x_owned_reader_state set status=?,reason=?,next_retry_at=?,updated_at=? where username_key=?").run(result.status === "paused" ? "paused" : "incomplete",result.reason || "account_missing_completion",result.nextRetryAt,new Date(nowMs).toISOString(),username);
    setXPipelineHealth({scope:"owned-reader",status,detail:result.reason || `${result.completed}/${result.attempted} posts-and-quotes checks complete; ${result.ingested} feed items committed`},db);
    if(mutual) await recordMutualBackupRound(db,config,result,laCover,nowMs,Math.max(nowMs,clock()),notify,hkEvidence);
  }
  return result;
}

// PM #98: LA's authors only look back to shortly before LA stopped (not the 48-hour bootstrap), posts only.
// A pending window that ends before that point is replaced by a fresh one ending now.
function laCoverTaskAccounts(prepared:XOwnedReaderTaskAccount[],cover:HkCoversLa,db:DatabaseSync,nowMs:number):XOwnedReaderTaskAccount[] {
  const floorMs=Date.parse(laCoverLookbackFrom(cover));
  const nowAt=new Date(nowMs).toISOString();
  return prepared.map(account=>{
    let throughAt=account.throughAt;
    if(Date.parse(throughAt)<=floorMs) {
      throughAt=nowAt;
      db.prepare("update x_owned_reader_state set pending_through_at=? where username_key=?").run(nowAt,normalizeXOwnedUsername(account.username));
    }
    const fromAt=new Date(Math.max(Date.parse(account.fromAt),floorMs)).toISOString();
    return {...account,fromAt,throughAt,purpose:'cover' as const};
  });
}

// PM #98: record whether this Hong Kong round succeeded (drives the answer LA gets), and send the
// one-time notices for Hong Kong covering LA and for both sides being stopped. Never fails the round.
async function recordMutualBackupRound(db:DatabaseSync,config:XOwnedReaderConfig,result:HkRoundResult,
  laCover:{active:HkCoversLa|null;started:HkCoversLa|null;ended:HkCoversLa|null},startedMs:number,endedMs:number,notify?:Notify,evidence?:HkEvidence) {
  try {
    recordHkRound(db,{result,startedMs,endedMs,intervalMs:config.intervalMs,evidence});
    // Every round while covering: sendNotice is idempotent, so a failed write of the start notice is retried.
    const covering=laCover.started ?? laCover.active;
    if(covering) await sendNotice(db,notices.hkStart(covering.since,covering.reason,covering.authors.length),endedMs,notify);
    if(laCover.ended && db.prepare("select 1 from x_mutual_backup_state where key=?").get(`notice:hk-start:${laCover.ended.since}`))
      await sendNotice(db,notices.hkEnd(laCover.ended.since),endedMs,notify);
    const both=bothStopped(db,{enabled:true,node:config.laNode,drillUntil:null,drillInvalid:false},endedMs);
    if(both) await sendNotice(db,notices.both(both.hkSince,both.hkReason,both.laReason),endedMs,notify);
  } catch { /* the mutual-backup record must never break collection */ }
}
