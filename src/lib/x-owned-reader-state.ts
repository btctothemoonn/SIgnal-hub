import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { getXPipelineDb } from "./x-pipeline-store.ts";
import { findKnownHistoryGap, getXOwnedReaderConfig, normalizeXOwnedUsername, selectXOwnedReaderAccounts, X_OWNED_STRUCTURAL_RETRY_MS, type XOwnedReaderConfig, type XOwnedReaderEnv } from "./x-owned-reader-config.ts";
import { get985Promotions, get985AuditSnapshot } from "./x-985-audit.ts";
import { xOwnedReaderCheckRounds, xOwnedReaderStaleAfterForRounds } from "./x-owned-reader-activity.ts";
import { detect985ForTakeover, get985FailoverStatus } from './x-985-failover.ts';
import { readHkCoversLa } from './x-mutual-backup.ts';
import { isUnavailableReason, safeXOwnedReason, type UnavailableReason } from "./x-owned-reader-reasons.ts";
import { readXOwnedReaderSchedule } from "./x-owned-reader-schedule.ts";
export { isUnavailableReason, safeXOwnedReason, X_OWNED_SAFE_REASONS } from "./x-owned-reader-reasons.ts";

type Row = Record<string, unknown>;
export type XOwnedReaderAccountState = {
  username: string;
  bootstrapFromAt: string | null;
  pendingThroughAt: string | null;
  coveredThroughAt: string | null;
  historyGapFromAt: string | null;
  historyGapThroughAt: string | null;
  unavailableReason: UnavailableReason | null;
  unavailableSinceAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessfulCheckAt: string | null;
  lastIngestedAt: string | null;
  userId: string | null;
  status: string;
  reason: string | null;
  nextRetryAt: string | null;
  incompleteCount: number;
  lastIncompleteReason: string | null;
  coverageKind: string | null;
  replyCoverageComplete: boolean | null;
  replyReason: string | null;
  subscriberContentExcluded: number;
  subscriberExcludedTweetIds: string[];
};

export const X_OWNED_STRUCTURAL_REASONS = new Set(["unknown_conversation_module", "timeline_structure_unrecognized"]);
export const X_OWNED_RATE_LIMIT_LIKE_REASONS = new Set(["rate_limited", "session_cooldown", "rate_budget_soft_cooldown", "request_budget_reached", "cycle_deadline_reached"]);
const COOLDOWN_FILE_REASONS = new Set(["session_cooldown", "rate_limited", "login_or_access_challenge", "network_error_paused", "unexpected_api_response", "unexpected_redirect", "unexpected_cross_origin_redirect", "unexpected_request_destination", "redirect_limit_reached", "cooldown_write_failed"]);
function text(value: unknown): string | null { return typeof value === "string" && value ? value : null; }
function excludedTweetIds(value:unknown):string[] {
  if(typeof value!=="string" || value.length>24000)return [];
  try {
    const ids:unknown=JSON.parse(value);
    return Array.isArray(ids) && ids.length<=1000 && ids.every(id=>typeof id==="string" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id)<=BigInt("18446744073709551615")) && new Set(ids).size===ids.length ? ids : [];
  } catch {return [];}
}
function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}
export function getEffectiveXOwnedReaderConfig(config:XOwnedReaderConfig,db:DatabaseSync):XOwnedReaderConfig {
  return {...config,allowlist:[...new Set([...config.allowlist,...get985Promotions(db)])]};
}
function routeReason(key:string,owned:boolean,db:DatabaseSync) {
  return owned ? get985Promotions(db).includes(key) ? "confirmed_985_missing" : key === "fffffiyes_yu" ? "approved_trial_985_unmonitored" : "approved_trial_985_unverified" : "primary_985";
}

export function initXOwnedReaderStateDb(db: DatabaseSync = getXPipelineDb()) {
  db.exec(`
    create table if not exists x_owned_reader_state (
      username_key text primary key, username text not null, user_id text,
      bootstrap_from_at text, pending_through_at text, covered_through_at text,
      history_gap_from_at text, history_gap_through_at text, unavailable_since_at text, unavailable_reason text,
      last_attempt_at text, last_successful_check_at text, last_ingested_at text,
      status text not null default 'starting', reason text, next_retry_at text,
      incomplete_count integer not null default 0, last_incomplete_reason text, coverage_kind text, reply_coverage_complete integer,
      reply_reason text, subscriber_content_excluded integer not null default 0,
      subscriber_excluded_tweet_ids_json text not null default '[]', updated_at text not null
    );
    create table if not exists x_owned_reader_control (
      id integer primary key check(id=1), paused integer not null default 0,
      reason text, next_retry_at text, updated_at text not null
    );
    create table if not exists x_owned_reader_routes (
      username_key text primary key, username text not null, route text not null,
      reason text not null, evidence text not null, evidence_at text, updated_at text not null
    );
  `);
  const columns = new Set(db.prepare("pragma table_info(x_owned_reader_state)").all().map(row => String(row.name)));
  for (const [name, type] of [["coverage_kind","text"],["reply_coverage_complete","integer"],["reply_reason","text"],["last_incomplete_reason","text"],["subscriber_content_excluded","integer not null default 0"],["subscriber_excluded_tweet_ids_json","text not null default '[]'"],["history_gap_from_at","text"],["history_gap_through_at","text"],["unavailable_since_at","text"],["unavailable_reason","text"]]) {
    if (!columns.has(name)) db.exec(`alter table x_owned_reader_state add column ${name} ${type}`);
  }
}

export function getXOwnedReaderAccountState(username: string, db: DatabaseSync = getXPipelineDb()): XOwnedReaderAccountState | null {
  if (!tableExists(db, "x_owned_reader_state")) return null;
  const row = db.prepare("select * from x_owned_reader_state where username_key=?").get(normalizeXOwnedUsername(username)) as Row | undefined;
  if (!row) return null;
  const subscriberExcludedTweetIds=excludedTweetIds(row.subscriber_excluded_tweet_ids_json);
  const subscriberContentExcluded=Number(row.subscriber_content_excluded || 0);
  const validExclusions=Number.isSafeInteger(subscriberContentExcluded) && subscriberContentExcluded===subscriberExcludedTweetIds.length;
  return {
    unavailableSinceAt: text(row.unavailable_since_at),
    unavailableReason: isUnavailableReason(row.unavailable_reason) ? row.unavailable_reason : null,
    username: String(row.username), userId: text(row.user_id), bootstrapFromAt: text(row.bootstrap_from_at), pendingThroughAt: text(row.pending_through_at), coveredThroughAt: text(row.covered_through_at), historyGapFromAt: text(row.history_gap_from_at), historyGapThroughAt: text(row.history_gap_through_at), lastAttemptAt: text(row.last_attempt_at), lastSuccessfulCheckAt: text(row.last_successful_check_at), lastIngestedAt: text(row.last_ingested_at), status: String(row.status), reason: row.reason ? safeXOwnedReason(row.reason) : null, nextRetryAt: text(row.next_retry_at), incompleteCount: Number(row.incomplete_count || 0), lastIncompleteReason: row.last_incomplete_reason ? safeXOwnedReason(row.last_incomplete_reason) : null, coverageKind: row.coverage_kind === "posts-and-quotes" ? "posts-and-quotes" : null, replyCoverageComplete: row.reply_coverage_complete === 1 ? true : row.reply_coverage_complete === 0 ? false : null, replyReason: row.reply_reason ? safeXOwnedReason(row.reply_reason) : null,subscriberContentExcluded:validExclusions ? subscriberContentExcluded : 0,subscriberExcludedTweetIds:validExclusions ? subscriberExcludedTweetIds : [] };
}

export function getXOwnedReaderPause(db: DatabaseSync = getXPipelineDb()) {
  if (!tableExists(db, "x_owned_reader_control")) return null;
  const row = db.prepare("select * from x_owned_reader_control where id=1 and paused=1").get() as Row | undefined;
  if (!row) return null;
  const nextRetryAt=text(row.next_retry_at);
  return {reason:safeXOwnedReason(row.reason),nextRetryAt:nextRetryAt && Number.isFinite(Date.parse(nextRetryAt)) ? nextRetryAt : null};
}

export function pauseXOwnedReader(reason: string, nextRetryAt: string | null, db: DatabaseSync, nowMs: number) {
  db.prepare(`insert into x_owned_reader_control(id,paused,reason,next_retry_at,updated_at) values(1,1,?,?,?) on conflict(id) do update set paused=1,reason=excluded.reason,next_retry_at=excluded.next_retry_at,updated_at=excluded.updated_at`).run(safeXOwnedReason(reason), nextRetryAt, new Date(nowMs).toISOString());
}

export type OwnedReaderCooldown = { reason: string; until: number | null; nextRetryAt: string | null };

export function readOwnedReaderCooldown(filePath: string, nowMs = Date.now()): OwnedReaderCooldown | null {
  if (!filePath) return null;
  let raw: string;
  try {
    if (!existsSync(filePath)) return null;
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { reason: "invalid_cooldown", until: null, nextRetryAt: null };
  }
  try {
    const state: unknown = JSON.parse(raw);
    if (!state || typeof state !== "object" || Array.isArray(state)) return { reason: "invalid_cooldown", until: null, nextRetryAt: null };
    const record = state as Record<string, unknown>;
    const rawReason = record.reason;
    let reason = typeof rawReason === "string" && rawReason ? rawReason : "session_cooldown";
    if (!COOLDOWN_FILE_REASONS.has(reason)) reason = "invalid_cooldown";
    if (!("until" in record) || record.until == null) {
      if (typeof rawReason === "string" && rawReason) return { reason, until: null, nextRetryAt: null };
      return { reason: "invalid_cooldown", until: null, nextRetryAt: null };
    }
    const until = record.until;
    if (typeof until !== "number" || !Number.isFinite(until)) return { reason: "invalid_cooldown", until: null, nextRetryAt: null };
    if (until * 1000 <= nowMs) return null;
    return { reason, until, nextRetryAt: new Date(until * 1000).toISOString() };
  } catch {
    return { reason: "invalid_cooldown", until: null, nextRetryAt: null };
  }
}

export function isStructuralOwnedFailure(state: { reason: string | null } | null | undefined) {
  return Boolean(state?.reason && (state.reason === "structural_isolated" || X_OWNED_STRUCTURAL_REASONS.has(state.reason)));
}

export function shouldIsolateOwnedReaderAccount(state: XOwnedReaderAccountState | null, config: Pick<XOwnedReaderConfig, "structuralIsolateAfter">, nowMs: number) {
  if (!state) return false;
  const isolateAfter = config.structuralIsolateAfter ?? 5;
  const reason = state.lastIncompleteReason || state.reason;
  if (reason !== "structural_isolated" && !X_OWNED_STRUCTURAL_REASONS.has(reason || "") && state.reason !== "structural_isolated") return false;
  if (state.incompleteCount < isolateAfter) return false;
  if (state.nextRetryAt && Date.parse(state.nextRetryAt) <= nowMs) return false;
  return true;
}

export const X_OWNED_DELETED_EVIDENCE_LIMIT = 200;
/** Tweet IDs our pipeline recorded as DELETE events for this author around the scan window. */
export function recordedDeletedTweetIds(usernameKey: string, fromAt: string, throughAt: string, db: DatabaseSync): string[] {
  if (!tableExists(db, "x_feed")) return [];
  const from = new Date(Date.parse(fromAt) - 24 * 60 * 60_000).toISOString();
  const through = new Date(Date.parse(throughAt) + 24 * 60 * 60_000).toISOString();
  const rows = db.prepare("select id from x_feed where account_username_key=? and event_type='DELETE' and created_at>=? and created_at<=? order by created_at desc limit ?")
    .all(usernameKey, from, through, X_OWNED_DELETED_EVIDENCE_LIMIT) as Row[];
  return [...new Set(rows.map(row => String(row.id)).filter(id => /^[1-9]\d{0,19}$/.test(id)))];
}
function withDeletedEvidence<T extends {username:string;fromAt:string;throughAt:string}>(account: T, db: DatabaseSync): T & {deletedTweetIds?:string[]} {
  const deletedTweetIds = recordedDeletedTweetIds(account.username, account.fromAt, account.throughAt, db);
  return deletedTweetIds.length ? { ...account, deletedTweetIds } : account;
}

export function prepareXOwnedReaderAccounts(usernames: readonly string[], config: XOwnedReaderConfig, db: DatabaseSync, nowMs: number) {
  initXOwnedReaderStateDb(db);
  const nowAt = new Date(nowMs).toISOString();
  const horizon = nowMs - 48 * 60 * 60_000;
  const horizonAt = new Date(horizon).toISOString();
  const retryMs = config.structuralRetryMs ?? X_OWNED_STRUCTURAL_RETRY_MS;
  return selectXOwnedReaderAccounts(usernames, config).flatMap((username) => {
    const key = normalizeXOwnedUsername(username);
    const existing = getXOwnedReaderAccountState(key, db);
    const retry = existing?.reason === "account_unavailable";
    if (retry && Date.parse(existing.nextRetryAt || "") > nowMs) return [];
    const checkedThrough = existing?.coveredThroughAt || existing?.bootstrapFromAt || horizonAt;
    const throughAt = existing?.pendingThroughAt || nowAt;
    const gapEndMs = existing?.historyGapThroughAt ? Date.parse(existing.historyGapThroughAt) : -Infinity;
    const checkedThroughMs = Date.parse(checkedThrough);
    const expiredWindow = Date.parse(throughAt) <= horizon ||
      Boolean(existing?.coveredThroughAt && checkedThroughMs < horizon && checkedThroughMs >= gapEndMs);
    if (retry) {
      // Recovery must include the time since the failed check, not just its frozen window.
      // A recheck may never run if the round uses up its budget. Do not stamp an attempt yet.
      const fromMs = Math.max(horizon, gapEndMs, checkedThroughMs - (existing.coveredThroughAt ? 15 * 60_000 : 0));
      return [withDeletedEvidence({
        username:key, ...(existing.userId ? {userId:existing.userId} : {}),
        fromAt:new Date(fromMs).toISOString(), throughAt:nowAt, purpose:"retry" as const,
      }, db)];
    }
    if (existing && !expiredWindow && shouldIsolateOwnedReaderAccount(existing, config, nowMs)) {
      const parsedRetry = existing.nextRetryAt ? Date.parse(existing.nextRetryAt) : Number.NaN;
      const nextRetryAt = Number.isFinite(parsedRetry) && parsedRetry > nowMs ? existing.nextRetryAt : new Date(nowMs + retryMs).toISOString();
      db.prepare("update x_owned_reader_state set status='incomplete', reason='structural_isolated', next_retry_at=?, updated_at=? where username_key=?").run(nextRetryAt, nowAt, key);
      return [];
    }
    db.prepare(`insert into x_owned_reader_state(username_key,username,bootstrap_from_at,pending_through_at,last_attempt_at,status,reason,updated_at) values(?,?,?,?,?,'connecting','in_progress',?) on conflict(username_key) do update set last_attempt_at=excluded.last_attempt_at, status='connecting',reason='in_progress',updated_at=excluded.updated_at`).run(key,key,horizonAt,nowAt,nowAt,nowAt);
    // Old abandoned windows are not proof of coverage. Preserve the gap even
    // after a new, bounded window succeeds.
    if (expiredWindow) {
      db.prepare("update x_owned_reader_state set pending_through_at=?, history_gap_from_at=coalesce(history_gap_from_at,?), history_gap_through_at=?, incomplete_count=0, last_incomplete_reason=null, next_retry_at=null where username_key=?")
        .run(nowAt, checkedThrough, horizonAt, key);
      return [withDeletedEvidence({username:key, ...(existing?.userId ? {userId:existing.userId} : {}), fromAt:horizonAt, throughAt:nowAt}, db)];
    }
    db.prepare("update x_owned_reader_state set pending_through_at=? where username_key=?").run(throughAt,key);
    const fromAt = new Date(Math.max(gapEndMs, checkedThroughMs - (existing?.coveredThroughAt ? 15 * 60_000 : 0))).toISOString();
    return [withDeletedEvidence({ username:key, ...(existing?.userId ? {userId:existing.userId} : {}), fromAt, throughAt }, db)];
  });
}

/** Newest 985 observation per author in one scan, for callers that check every author. */
function monitorObservations(db: DatabaseSync): Map<string, string | null> {
  if (!tableExists(db,"x_feed_observations")) return new Map();
  const rows = db.prepare("select lower(author_username) as author, max(last_seen_at) as seen_at from x_feed_observations where source='monitor985' group by lower(author_username)").all() as Row[];
  return new Map(rows.map(row => [String(row.author), text(row.seen_at)]));
}
function monitorEvidence(username: string, db: DatabaseSync, observations?: Map<string, string | null>) {
  let evidenceAt: string | null = null;
  if (observations) evidenceAt = observations.get(username) ?? null;
  else if (tableExists(db,"x_feed_observations")) {
    const row = db.prepare("select max(last_seen_at) as seen_at from x_feed_observations where lower(author_username)=? and source='monitor985'").get(username) as Row | undefined;
    evidenceAt = text(row?.seen_at);
  }
  if (!evidenceAt && tableExists(db,"x_feed")) {
    const row = db.prepare("select max(updated_at) as seen_at from x_feed where account_username_key=? and (lower(query_label) like '%985%' or lower(event_type) like '%985%')").get(username) as Row | undefined;
    evidenceAt = text(row?.seen_at);
  }
  return { evidence: evidenceAt ? "covered" : username === "fffffiyes_yu" ? "unmonitored" : "unverified", evidenceAt: evidenceAt || (username === "fffffiyes_yu" ? "2026-10-04T01:38:00.000Z" : null) };
}

export function recordXOwnedReaderRoutes(usernames: readonly string[], config: XOwnedReaderConfig, db: DatabaseSync, nowMs: number) {
  const owned = new Set(selectXOwnedReaderAccounts(usernames,getEffectiveXOwnedReaderConfig(config,db)).map(normalizeXOwnedUsername));
  for (const username of usernames) {
    const key=normalizeXOwnedUsername(username); if (!key) continue;
    const route=owned.has(key) ? "owned-reader" : "monitor985";
    const evidence=monitorEvidence(key,db);
    db.prepare(`insert into x_owned_reader_routes(username_key,username,route,reason,evidence,evidence_at,updated_at) values(?,?,?,?,?,?,?) on conflict(username_key) do update set username=excluded.username,route=excluded.route,reason=excluded.reason,evidence=excluded.evidence,evidence_at=excluded.evidence_at,updated_at=excluded.updated_at`).run(key,username,route,routeReason(key,route==='owned-reader',db),evidence.evidence,evidence.evidenceAt,new Date(nowMs).toISOString());
  }
}

export function getXAccountCoverageSnapshot(usernames: readonly string[], db: DatabaseSync = getXPipelineDb(), env: XOwnedReaderEnv = process.env, nowMs = Date.now()) {
  const config=getEffectiveXOwnedReaderConfig(getXOwnedReaderConfig(env),db);
  const owned=new Set(selectXOwnedReaderAccounts(usernames,config).map(normalizeXOwnedUsername));
  const failover={...get985FailoverStatus(db,nowMs,detect985ForTakeover(config,db)),enabled:config.enabled && config.failoverEnabled};
  failover.active=failover.active && failover.enabled;
  const seen=new Set<string>();
  const pause=getXOwnedReaderPause(db);
  const pauseActive=Boolean(pause && (!pause.nextRetryAt || Date.parse(pause.nextRetryAt)>nowMs));
  // PM #98 (X_MUTUAL_BACKUP_ENABLED only): LA's authors temporarily read by Hong Kong while LA is down.
  const mutual=config.mutualBackup && config.enabled;
  const laCover=mutual ? readHkCoversLa(db,config.laNode) : null;
  const laCoverSet=new Set(laCover?.authors ?? []);
  // PM #100: a restart that cut a round off waits for the saved schedule instead of re-running it. Until the next
  // round finishes (at most two intervals), authors that were still fresh when the round was cut off get one interval
  // of slack, like a cooldown. Authors already overdue at the cut-off get none. restartGrace marks the slack so deploy
  // readiness never counts it as a fresh check.
  const schedule=readXOwnedReaderSchedule(db);
  const interruptedMs=Date.parse(schedule?.interruptedAt || "");
  const restartWait=Number.isFinite(interruptedMs) && !(Date.parse(schedule?.lastFinishedAt || "")>=interruptedMs) && nowMs<interruptedMs+2*config.intervalMs;
  const observations=monitorObservations(db);
  // inserted_at is written once with a new row, so the author's highest rowid holds the newest one. The account index
  // answers max(rowid) without reading that author's whole history (over 100 MB of scattered pages across all authors).
  const lastIngested=tableExists(db,"x_feed") ? db.prepare("select inserted_at from x_feed where rowid=(select max(rowid) from x_feed where account_username_key=?)") : null;
  const accounts=usernames.flatMap((username) => {
    const key=normalizeXOwnedUsername(username); if (!key || seen.has(key)) return []; seen.add(key);
    const route=owned.has(key) ? "owned-reader" : "monitor985";
    const evidence=monitorEvidence(key,db,observations);
    const state=getXOwnedReaderAccountState(key,db);
    const knownGap = findKnownHistoryGap(key, state?.historyGapFromAt, state?.historyGapThroughAt);
    const checkedMs=state?.lastSuccessfulCheckAt ? Date.parse(state.lastSuccessfulCheckAt) : NaN;
    const throughMs=state?.coveredThroughAt ? Date.parse(state.coveredThroughAt) : NaN;
    const invalidTimestamp=Boolean((state?.lastSuccessfulCheckAt && (!Number.isFinite(checkedMs) || checkedMs>nowMs+60_000)) ||
      (state?.coveredThroughAt && (!Number.isFinite(throughMs) || throughMs>nowMs+60_000)));
    const checkAgeMs=Number.isFinite(checkedMs) && !invalidTimestamp ? Math.max(0,nowMs-checkedMs) : null;
    const coverageAgeMs=Number.isFinite(throughMs) && !invalidTimestamp ? Math.max(0,nowMs-throughMs) : null;
    const freshnessAgeMs=Math.max(checkAgeMs ?? Infinity,coverageAgeMs ?? 0);
    const checkRounds=route === "owned-reader" && config.activityTiers ? xOwnedReaderCheckRounds(key,db,nowMs,mutual) : 1;
    const staleAfterMs=xOwnedReaderStaleAfterForRounds(config.staleAfterMs,config.intervalMs,checkRounds);
    const unavailable=state?.reason === "account_unavailable";
    const baseStale=route === "owned-reader" && !unavailable && freshnessAgeMs>staleAfterMs;
    const rateLimitPause=Boolean(pauseActive && pause && X_OWNED_RATE_LIMIT_LIKE_REASONS.has(pause.reason));
    const cooling=route === "owned-reader" && !unavailable && rateLimitPause && checkAgeMs !== null;
    const freshAtCutOff=restartWait && checkAgeMs !== null && Math.max(interruptedMs-checkedMs,Number.isFinite(throughMs) ? interruptedMs-throughMs : 0)<=staleAfterMs;
    const stale=baseStale && (!(cooling || freshAtCutOff) || freshnessAgeMs>staleAfterMs+config.intervalMs);
    const restartGrace=baseStale && !stale && !cooling;
    const structuralIncomplete=route === "owned-reader" && isStructuralOwnedFailure(state);
    const structuralIsolated=Boolean(structuralIncomplete && shouldIsolateOwnedReaderAccount(state, config, nowMs));
    const paused=route === "owned-reader" && (!config.enabled || (pauseActive && !(unavailable && rateLimitPause)));
    let lastIngestedAt=state?.lastIngestedAt || null;
    if (!lastIngestedAt && lastIngested) lastIngestedAt=text((lastIngested.get(key) as Row|undefined)?.inserted_at);
    return [{username,route,unavailable,
      historyGapAcknowledged: Boolean(knownGap),
      historyGapAcknowledgedOn: knownGap?.acknowledgedOn ?? null,
      historyGapAcknowledgmentReason: knownGap?.reason ?? null,
      unavailableReason:state?.unavailableReason ?? null, unavailableSinceAt:state?.unavailableSinceAt ?? null,
      temporaryCollector:route==='monitor985' && (failover.active || laCoverSet.has(key)) ? 'owned-reader' : null,routeReason:routeReason(key,route==='owned-reader',db),audit:get985AuditSnapshot(key,db),...evidence,checkRounds,bootstrapFromAt:state?.bootstrapFromAt || null,pendingThroughAt:state?.pendingThroughAt || null,coveredThroughAt:state?.coveredThroughAt || null,historyGapFromAt:state?.historyGapFromAt ?? null,historyGapThroughAt:state?.historyGapThroughAt ?? null,lastAttemptAt:state?.lastAttemptAt || null,lastSuccessfulCheckAt:state?.lastSuccessfulCheckAt || null,lastIngestedAt,checkAgeMs,stale,cooling,...(restartGrace ? {restartGrace:true} : {}),structuralIncomplete,structuralIsolated,status:paused ? "paused" : invalidTimestamp ? "error" : state?.status || (route === "owned-reader" ? "starting" : "primary"),reason:paused ? config.enabled ? pause?.reason || "session_cooldown" : "disabled" : invalidTimestamp ? "invalid_check_timestamp" : state?.reason || (route === "owned-reader" ? "never_checked" : null),nextRetryAt:pauseActive && !unavailable ? pause?.nextRetryAt || null : state?.nextRetryAt || null,lastIncompleteReason:state?.lastIncompleteReason ?? null,incompleteCount:state?.incompleteCount || 0,coverageKind:state?.coverageKind || null,replyCoverageComplete:state?.replyCoverageComplete ?? null,replyReason:state?.replyReason || null,subscriberContentExcluded:state?.subscriberContentExcluded || 0,subscriberExcludedTweetIds:state?.subscriberExcludedTweetIds || []}];
  });
  return {generatedAt:new Date(nowMs).toISOString(),enabled:config.enabled,trial:true,failover,schedule:schedule ? {...schedule,intervalMs:config.intervalMs} : null,...(mutual ? {laCover:laCover ? {active:true,since:laCover.since,reason:laCover.reason,authors:laCover.authors} : {active:false}} : {}),counts:{total:accounts.length,monitor985:accounts.filter(a=>a.route === "monitor985").length,ownedReader:accounts.filter(a=>a.route === "owned-reader").length,unavailable:accounts.filter(a=>a.route === "owned-reader" && a.unavailable).length,covered:accounts.filter(a=>!a.unavailable && a.evidence === "covered").length,unmonitored:accounts.filter(a=>a.evidence === "unmonitored").length,unverified:accounts.filter(a=>a.evidence === "unverified").length,stale:accounts.filter(a=>a.stale).length,cooling:accounts.filter(a=>a.cooling).length,incomplete:accounts.filter(a=>a.route === "owned-reader" && a.status === "incomplete" && !a.structuralIncomplete).length,structuralIncomplete:accounts.filter(a=>a.structuralIncomplete).length,paused:accounts.filter(a=>a.route === "owned-reader" && a.status === "paused").length,replyIncomplete:accounts.filter(a=>a.route === "owned-reader" && !a.unavailable && a.replyCoverageComplete===false).length},accounts};
}
