// PM #98 香港与洛杉矶 X 采集互相顶班：香港侧状态、对洛杉矶查询的回答、香港顶洛杉矶的判定与一次性通知。
//
// 开关：香港 `.env.local` 的 X_MUTUAL_BACKUP_ENABLED=true（Web 与自有读者 worker 都读它），默认关。关闭时：
// 查询接口回 503 且不开库，worker 不写任何新表、不并入洛杉矶作者，活跃度分档、覆盖和健康页与 main 完全一致。
//
// 香港要不要洛杉矶顶班（Web 回答查询时现算 + worker 每轮结束时落盘）：
// - 「成功的一轮」= 自有读者本轮跑完（live/incomplete，或只是用完预算/时限）。限流、无限期停采和其他异常都不算。
// - 需要：登录挑战、403、会话不可用这类无限期停采立刻需要；或者 45 分钟没有成功的一轮。期间只有限流时多给一个
//   调度间隔（短暂限流不触发）；worker 本身没在跑（超过一个间隔加 15 分钟没有任何一轮）时不给宽限。
// - 交还：开始需要之后，香港连续成功 2 轮才回答「不需要」（只成功 1 轮不算，避免来回切换）。状态存在 SQLite，重启不丢。
// - 演练：X_MUTUAL_BACKUP_DRILL_UNTIL=<UTC 时间>，到期前对查询回答「需要」（原因 drill），香港照常采集；
//   只认 6 小时以内的到期时间，太远的设置不生效并在健康页提示，过期自动失效。
//
// 香港要不要顶洛杉矶（worker 每轮开始时判定）：超过 95 分钟没收到洛杉矶的状态、洛杉矶自报无限期停采，或 95 分钟
// 没有成功的一轮 → 把洛杉矶的作者（它自报名单里不属于香港自有读者的、且在香港已关注且启用的）并入本轮。
// 洛杉矶连续 2 轮成功（看它推来的状态）后交还。
import type { DatabaseSync } from "node:sqlite";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import type { PushEvent } from "./important-push-types.ts";
import type { LaStatus, LaTakeoverReason, LaTakeoverReport } from "./x-reader-la-push.ts";

export const XMB = {
  hkNoSuccessMs: 45 * 60_000,
  /** worker 超过「一个间隔 + 15 分钟」没有任何一轮，视为没在跑，不给限流宽限。 */
  workerSilentSlackMs: 15 * 60_000,
  laSilentMs: 95 * 60_000,
  handbackRounds: 2,
  drillMaxMs: 6 * 3600_000,
  /** 香港顶洛杉矶时，一轮总作者数上限（香港自己的作者永远在前，不会被挤掉）。 */
  maxAuthorsPerRound: 40,
  /** 洛杉矶最近查询在这么久以内才算「洛杉矶在线」。 */
  laQueryFreshMs: 95 * 60_000,
} as const;

type Env = Record<string, string | undefined>;
const flag = (v: string | undefined) => ["1", "true", "yes", "on"].includes(v?.trim().toLowerCase() ?? "");

export function mutualBackupConfig(env: Env = process.env) {
  const enabled = flag(env.X_MUTUAL_BACKUP_ENABLED);
  const raw = env.X_MUTUAL_BACKUP_DRILL_UNTIL?.trim() || "";
  const until = raw && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/.test(raw) && Number.isFinite(Date.parse(raw)) ? new Date(Date.parse(raw)).toISOString() : null;
  return {
    enabled,
    node: env.X_READER_LA_NODE?.trim() || "la-1",
    drillUntil: until,
    drillInvalid: !!raw && !until,
  };
}
export type MutualBackupConfig = ReturnType<typeof mutualBackupConfig>;

/** 演练是否生效：到期时间在未来 6 小时以内。 */
export function drillState(config: MutualBackupConfig, nowMs: number): "off" | "active" | "too_far" | "invalid" | "expired" {
  if (config.drillInvalid) return "invalid";
  if (!config.drillUntil) return "off";
  const left = Date.parse(config.drillUntil) - nowMs;
  if (left <= 0) return "expired";
  return left <= XMB.drillMaxMs ? "active" : "too_far";
}

// ── 存储：一张键值表，worker 与 Web 都写，单行短事务 ──
export function ensureMutualBackupTable(db: DatabaseSync) {
  db.exec("create table if not exists x_mutual_backup_state (key text primary key, value_json text not null, updated_at text not null)");
}
function tableExists(db: DatabaseSync) {
  return !!db.prepare("select 1 from sqlite_master where type='table' and name='x_mutual_backup_state'").get();
}
function getRow<T>(db: DatabaseSync, key: string): T | null {
  if (!tableExists(db)) return null;
  const row = db.prepare("select value_json from x_mutual_backup_state where key=?").get(key) as { value_json: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(row.value_json) as T; } catch { return null; }
}
function putRow(db: DatabaseSync, key: string, value: unknown, nowMs: number) {
  ensureMutualBackupTable(db);
  db.prepare("insert into x_mutual_backup_state(key,value_json,updated_at) values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
    .run(key, JSON.stringify(value), new Date(nowMs).toISOString());
}
const isoAt = (ms: number) => new Date(ms).toISOString();

// ── 香港自身 ──
export type HkRoundKind = "ok" | "rate_limit" | "stopped" | "fail";
export type HkNeed = { since: string; reason: "no_success" | "stopped" };
export type HkSelfState = {
  armedAt: string; intervalMs: number;
  lastRoundAt: string | null; lastKind: HkRoundKind | null; lastReason: string | null;
  lastSuccessAt: string | null; consecutiveOk: number;
  /** 上次成功以来：限流失败次数、是否出现过限流以外的失败。 */
  rlFailures: number; otherFailure: boolean;
  need: HkNeed | null;
};
const OK_PAUSES = new Set(["request_budget_reached", "cycle_deadline_reached", "rate_budget_soft_cooldown", "structural_isolated"]);
const RL_REASONS = new Set(["rate_limited", "session_cooldown"]);

/** 自有读者一轮的结果 → 成功 / 限流 / 无限期停采 / 其他失败；跳过的轮次（上一轮还在跑）返回 null。 */
export function classifyHkRound(result: { status: string; reason: string | null; nextRetryAt: string | null }): HkRoundKind | null {
  if (result.status === "skipped") return null;
  if (result.status === "live" || result.status === "incomplete") return "ok";
  if (result.status === "paused" && (result.reason === null || OK_PAUSES.has(result.reason))) return "ok";
  if (result.status === "paused" && result.nextRetryAt === null) return "stopped";
  if (RL_REASONS.has(result.reason ?? "")) return "rate_limit";
  return "fail";
}

/** 现算：此刻香港要不要洛杉矶顶班（不含演练）。 */
export function evaluateHkNeed(row: HkSelfState | null, nowMs: number): { needed: boolean; reason: "none" | "no_success" | "stopped"; since: string | null } {
  if (!row) return { needed: false, reason: "none", since: null };
  if (row.need) return { needed: true, reason: row.need.reason, since: row.need.since };
  const base = Date.parse(row.lastSuccessAt ?? row.armedAt);
  const lastRound = Date.parse(row.lastRoundAt ?? row.armedAt);
  const workerSilent = nowMs - lastRound > row.intervalMs + XMB.workerSilentSlackMs;
  const grace = !workerSilent && row.rlFailures > 0 && !row.otherFailure ? row.intervalMs : 0;
  const due = base + XMB.hkNoSuccessMs + grace;
  return nowMs >= due ? { needed: true, reason: "no_success", since: isoAt(due) } : { needed: false, reason: "none", since: null };
}

export function readHkSelf(db: DatabaseSync) { return getRow<HkSelfState>(db, "hk"); }

/**
 * worker 每轮结束时调用（只在开关打开时）。返回本轮引起的变化：开始需要（started）或交还（ended）。
 * 交还要求开始需要之后连续成功 2 轮。
 */
export function recordHkRound(db: DatabaseSync, input: { result: { status: string; reason: string | null; nextRetryAt: string | null }; startedMs: number; endedMs: number; intervalMs: number }) {
  const kind = classifyHkRound(input.result);
  const prev = readHkSelf(db);
  if (!kind) return { kind, started: null as HkNeed | null, ended: null as HkNeed | null, state: prev };
  const row: HkSelfState = prev ?? { armedAt: isoAt(input.startedMs), intervalMs: input.intervalMs, lastRoundAt: null, lastKind: null, lastReason: null,
    lastSuccessAt: null, consecutiveOk: 0, rlFailures: 0, otherFailure: false, need: null };
  row.intervalMs = input.intervalMs;
  let started: HkNeed | null = null;
  let ended: HkNeed | null = null;
  if (kind === "ok") {
    // 本轮开始前是否已经断了 45 分钟（例如 worker 停了一阵）：断过就从这一轮起重新数 2 轮。
    const before = evaluateHkNeed(row, input.startedMs);
    if (!row.need && before.needed) { row.need = { since: before.since!, reason: "no_success" }; started = row.need; row.consecutiveOk = 1; }
    else row.consecutiveOk = row.lastKind === "ok" ? row.consecutiveOk + 1 : 1;
    if (row.need && row.consecutiveOk >= XMB.handbackRounds) { ended = row.need; row.need = null; }
    row.lastSuccessAt = isoAt(input.endedMs);
    row.rlFailures = 0; row.otherFailure = false;
  } else {
    row.consecutiveOk = 0;
    if (kind === "rate_limit") row.rlFailures++; else row.otherFailure = true;
    if (kind === "stopped") {
      if (!row.need) { row.need = { since: isoAt(input.endedMs), reason: "stopped" }; started = row.need; }
      else row.need.reason = "stopped";
    } else if (!row.need) {
      row.lastRoundAt = isoAt(input.endedMs);
      const now = evaluateHkNeed(row, input.endedMs);
      if (now.needed) { row.need = { since: now.since!, reason: "no_success" }; started = row.need; }
    }
  }
  row.lastRoundAt = isoAt(input.endedMs);
  row.lastKind = kind;
  row.lastReason = input.result.reason;
  putRow(db, "hk", row, input.endedMs);
  return { kind, started, ended, state: row };
}

// ── 洛杉矶查询与回答 ──
export type LaQueryRecord = { at: string; report: LaTakeoverReport; answer: { needed: boolean; reason: LaTakeoverReason }; episode: string | null };
const laQueryKey = (node: string) => `la-query:${node}`;
export function readLaQuery(db: DatabaseSync, node: string) { return getRow<LaQueryRecord>(db, laQueryKey(node)); }

/** 香港此刻对查询的回答（演练优先）。 */
export function answerFor(db: DatabaseSync, config: MutualBackupConfig, nowMs: number): { needed: boolean; reason: LaTakeoverReason; since: string | null } {
  if (drillState(config, nowMs) === "active") return { needed: true, reason: "drill", since: `drill:${config.drillUntil}` };
  const need = evaluateHkNeed(readHkSelf(db), nowMs);
  return need.needed ? { needed: true, reason: need.reason, since: need.since } : { needed: false, reason: "none", since: null };
}

// ── 洛杉矶状态观察（收件入库时，在同一事务里，只在开关打开时） ──
export type LaObservation = {
  armedAt: string;
  lastReadAtSeen: string | null;
  /** 最近几轮：按洛杉矶 lastReadAt 区分读取轮；receivedAt 用香港时钟。 */
  rounds: { key: string; receivedAt: string; ok: boolean }[];
  lastSuccessAt: string | null;
};
const LA_OK_REASONS = new Set([null, "request_budget_reached", "cycle_deadline_reached", "account_missing_completion", "page_limit_reached"]);
const laObsKey = (node: string) => `la-obs:${node}`;
export function readLaObservation(db: DatabaseSync, node: string) { return getRow<LaObservation>(db, laObsKey(node)); }

/**
 * 每个通过校验、且比已存状态新的洛杉矶状态都记一下（只用于判断洛杉矶是否停采、是否连续成功 2 轮）。
 * 洛杉矶一轮里：批次带的状态 generatedAt 等于本轮 lastReadAt，原因还是上一轮的；本轮最后的心跳 generatedAt 更晚、
 * 原因才是本轮的。所以读取轮先登记为「未确认」，以心跳为准；没有读取的轮次（暂停中）按心跳记一次失败。
 */
export function observeLaStatus(db: DatabaseSync, node: string, status: LaStatus, generatedAt: string, nowMs: number) {
  const row: LaObservation = readLaObservation(db, node) ?? { armedAt: isoAt(nowMs), lastReadAtSeen: null, rounds: [], lastSuccessAt: null };
  const pauseStopped = !!status.pause && status.pause.nextRetryAt === null;
  const ok = !pauseStopped && LA_OK_REASONS.has(status.lastReason as never);
  const gen = Date.parse(generatedAt);
  const readMs = Date.parse(status.lastReadAt ?? "");
  const sameRound = Number.isFinite(readMs) && gen >= readMs && gen - readMs < 10 * 60_000;
  if (sameRound) {
    const key = `read:${status.lastReadAt}`;
    let entry = row.rounds.find(r => r.key === key);
    if (!entry) { entry = { key, receivedAt: isoAt(nowMs), ok: false }; row.rounds.push(entry); }
    row.lastReadAtSeen = status.lastReadAt;
    if (gen > readMs) {
      entry.ok = ok;
      if (ok && (!row.lastSuccessAt || Date.parse(row.lastSuccessAt) < Date.parse(entry.receivedAt))) row.lastSuccessAt = entry.receivedAt;
    }
  } else if (!ok && status.lastReason !== "not_due") {
    const key = `idle:${generatedAt}`;
    if (!row.rounds.some(r => r.key === key)) row.rounds.push({ key, receivedAt: isoAt(nowMs), ok: false });
  }
  row.rounds = row.rounds.slice(-8);
  putRow(db, laObsKey(node), row, nowMs);
}

// ── 香港顶洛杉矶（worker 每轮开始时） ──
export type HkCoversLa = { since: string; reason: "la_silent" | "la_stopped" | "la_no_success"; authors: string[] };
const hkCoversKey = (node: string) => `hk-covers-la:${node}`;
export function readHkCoversLa(db: DatabaseSync, node: string) { return getRow<HkCoversLa>(db, hkCoversKey(node)); }

function readLaStatusRow(db: DatabaseSync, node: string): { status: LaStatus; receivedAt: string } | null {
  const has = db.prepare("select 1 from sqlite_master where type='table' and name='x_reader_la_status'").get();
  if (!has) return null;
  const row = db.prepare("select status_json, received_at from x_reader_la_status where node=?").get(node) as { status_json: string; received_at: string } | undefined;
  if (!row) return null;
  try { return { status: JSON.parse(row.status_json) as LaStatus, receivedAt: row.received_at }; } catch { return null; }
}

/** 洛杉矶此刻是否停采：多久没收到状态、是否自报无限期停采、多久没有成功的一轮。 */
export function evaluateLaDown(db: DatabaseSync, node: string, nowMs: number): { down: boolean; reason: HkCoversLa["reason"] | null; authors: string[]; seen: boolean } {
  const st = readLaStatusRow(db, node);
  if (!st) return { down: false, reason: null, authors: [], seen: false };
  const obs = readLaObservation(db, node);
  const authors = st.status.authors ?? [];
  if (nowMs - Date.parse(st.receivedAt) >= XMB.laSilentMs) return { down: true, reason: "la_silent", authors, seen: true };
  if (st.status.pause && st.status.pause.nextRetryAt === null) return { down: true, reason: "la_stopped", authors, seen: true };
  const base = Date.parse(obs?.lastSuccessAt ?? obs?.armedAt ?? st.receivedAt);
  if (Number.isFinite(base) && nowMs - base >= XMB.laSilentMs) return { down: true, reason: "la_no_success", authors, seen: true };
  return { down: false, reason: null, authors, seen: true };
}

/**
 * worker 每轮开始时调用：决定本轮是否并入洛杉矶的作者。
 * ownedAllowlist = 香港自有读者名单（含 985 迁移），configured = 香港已关注且启用的作者。
 */
export function decideHkCoversLa(db: DatabaseSync, input: { node: string; nowMs: number; ownedAllowlist: readonly string[]; configured: readonly string[] }) {
  const prev = readHkCoversLa(db, input.node);
  const la = evaluateLaDown(db, input.node, input.nowMs);
  const owned = new Set(input.ownedAllowlist.map(normalizeXOwnedUsername));
  const configured = new Set(input.configured.map(normalizeXOwnedUsername).filter(Boolean));
  const pick = (names: readonly string[]) => [...new Set(names.map(normalizeXOwnedUsername))].filter(n => n && !owned.has(n) && configured.has(n));
  let started: HkCoversLa | null = null;
  let ended: HkCoversLa | null = null;
  let active = prev;
  if (!prev && la.down) {
    active = { since: isoAt(input.nowMs), reason: la.reason!, authors: pick(la.authors) };
    if (!active.authors.length) active = null;
    else { started = active; putRow(db, hkCoversKey(input.node), active, input.nowMs); }
  } else if (prev) {
    const obs = readLaObservation(db, input.node);
    const after = (obs?.rounds ?? []).filter(r => Date.parse(r.receivedAt) > Date.parse(prev.since));
    const lastTwo = after.slice(-XMB.handbackRounds);
    if (!la.down && lastTwo.length === XMB.handbackRounds && lastTwo.every(r => r.ok)) {
      ended = prev; active = null;
      db.prepare("delete from x_mutual_backup_state where key=?").run(hkCoversKey(input.node));
    } else {
      // 名单按洛杉矶最新自报刷新（仍只取香港已关注且启用、且不属于香港自有读者的）。
      const authors = pick(la.authors);
      active = { ...prev, authors: authors.length ? authors : prev.authors, reason: la.down && la.reason ? la.reason : prev.reason };
      putRow(db, hkCoversKey(input.node), active, input.nowMs);
    }
  }
  return { active, started, ended, la };
}

// ── 两边都停 ──
export function bothStopped(db: DatabaseSync, config: MutualBackupConfig, nowMs: number) {
  const hk = evaluateHkNeed(readHkSelf(db), nowMs);
  if (!hk.needed) return null;
  const q = readLaQuery(db, config.node);
  // 洛杉矶最近还在查询：以它的自报为准（还活着、没停就不算两边都停）；否则看它推来的状态。
  const fresh = !!q && nowMs - Date.parse(q.at) < XMB.laQueryFreshMs;
  const la = evaluateLaDown(db, config.node, nowMs);
  const laDown = fresh ? q!.report.stopped : la.seen && la.down;
  return laDown ? { hkSince: hk.since!, hkReason: hk.reason, laReason: fresh ? "la_stopped" : la.reason } : null;
}

// ── 通知：开始、结束、两边都停各一次（确定性事件 ID，香港推送队列按 ID 去重；另记已发标记） ──
export type MutualBackupNotice = { kind: "la-start" | "la-end" | "hk-start" | "hk-end" | "both"; key: string; title: string; body: string };
export type Notify = (event: PushEvent) => void | Promise<void>;

export function noticeEvent(n: MutualBackupNotice, nowMs: number): PushEvent {
  const id = `ops:xmb:${n.kind}:${n.key}`.slice(0, 160);
  const at = isoAt(nowMs);
  return { id, episodeId: id, source: "ops", stage: "ops_health", priority: 0, title: n.title, body: n.body, target: "/settings",
    occurredAt: at, sourcePublishedAt: at, expiresAt: isoAt(nowMs + 60 * 60_000), ruleVersion: "xmb-v1", evidence: [] };
}

/** 没发过才发；发送失败不记标记（下次再试，推送队列按 ID 去重不会重复）。 */
export async function sendNotice(db: DatabaseSync, notice: MutualBackupNotice, nowMs: number, notify?: Notify) {
  const key = `notice:${notice.kind}:${notice.key}`;
  if (getRow(db, key)) return false;
  if (!notify) return false;
  try { await notify(noticeEvent(notice, nowMs)); } catch { return false; }
  putRow(db, key, { at: isoAt(nowMs) }, nowMs);
  return true;
}

const REASON_TEXT: Record<string, string> = {
  no_success: "45 分钟没有成功的一轮", stopped: "登录或 403 停采", drill: "演练",
  la_silent: "95 分钟没收到洛杉矶状态", la_stopped: "洛杉矶报告停采", la_no_success: "洛杉矶 95 分钟没有成功的一轮",
};
export const mutualBackupReasonText = (reason: string | null | undefined) => REASON_TEXT[reason ?? ""] ?? (reason || "");

export const notices = {
  laStart: (since: string, reason: string): MutualBackupNotice => ({ kind: "la-start", key: since, title: reason === "drill" ? "X 顶班演练：洛杉矶开始替香港采集" : "X 顶班：洛杉矶开始替香港采集",
    body: `香港${mutualBackupReasonText(reason)}，洛杉矶先读重点作者，正常后加到每轮 40 位、80 次请求` }),
  laEnd: (since: string, reason: string): MutualBackupNotice => ({ kind: "la-end", key: since, title: reason === "drill" ? "X 顶班演练结束" : "X 顶班结束：香港已恢复",
    body: reason === "drill" ? "演练到期，洛杉矶交还香港作者" : "香港连续成功 2 轮，洛杉矶交还香港作者；香港照旧回补最近 48 小时" }),
  hkStart: (since: string, reason: string, count: number): MutualBackupNotice => ({ kind: "hk-start", key: since, title: "X 顶班：香港开始替洛杉矶采集",
    body: `${mutualBackupReasonText(reason)}，香港把洛杉矶的 ${count} 位作者并入轮换（每轮仍不超过 40 位、80 次请求）` }),
  hkEnd: (since: string): MutualBackupNotice => ({ kind: "hk-end", key: since, title: "X 顶班结束：洛杉矶已恢复", body: "洛杉矶连续成功 2 轮，香港交还洛杉矶的作者" }),
  both: (hkSince: string, hkReason: string, laReason: string | null): MutualBackupNotice => ({ kind: "both", key: hkSince, title: "X 采集：香港和洛杉矶都停了",
    body: `香港${mutualBackupReasonText(hkReason)}，${mutualBackupReasonText(laReason) || "洛杉矶也停采"}；现在只剩 985，需要运维处理（不会自动换号）` }),
};

// ── 健康页 ──
export function readMutualBackupView(db: DatabaseSync, config: MutualBackupConfig, nowMs: number) {
  const hk = readHkSelf(db);
  const answer = answerFor(db, config, nowMs);
  const query = readLaQuery(db, config.node);
  const covers = readHkCoversLa(db, config.node);
  const both = bothStopped(db, config, nowMs);
  return { hk, answer, query, covers, both, drill: drillState(config, nowMs), drillUntil: config.drillUntil };
}
