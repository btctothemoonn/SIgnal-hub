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
//   到期时间必须在第一次看到它时的 6 小时以内（误设成明天就一直无效），太远的设置在健康页提示，过期自动失效。
// - 本表记录过期（开关关过、首轮还没记录）时，以自有读者自己的表（x_owned_reader_state / x_owned_reader_control）为准。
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
  /** PM #100：重启等待的宽限到「排定的下一轮开始 + 5 分钟」为止（一轮最多 180 秒）。 */
  restartRoundSlackMs: 5 * 60_000,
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

/**
 * 演练是否生效：到期时间必须在「第一次看到这个到期时间」起 6 小时以内。第一次看到时就超过 6 小时（例如误设成明天），
 * 这个值永远无效，不会等到剩 6 小时时自动生效。firstSeenMs 由香港收查询时落盘（drill-seen:<到期时间>），没记录时按此刻算。
 */
export function drillState(config: MutualBackupConfig, nowMs: number, firstSeenMs: number | null = null): "off" | "active" | "too_far" | "invalid" | "expired" {
  if (config.drillInvalid) return "invalid";
  if (!config.drillUntil) return "off";
  const untilMs = Date.parse(config.drillUntil);
  if (untilMs - Math.min(firstSeenMs ?? nowMs, nowMs) > XMB.drillMaxMs) return "too_far";
  return untilMs - nowMs <= 0 ? "expired" : "active";
}
const drillSeenKey = (until: string) => `drill-seen:${until}`;
/** 这个演练到期时间第一次被看到的时刻；record=true 时没有就记下此刻。 */
export function drillFirstSeen(db: DatabaseSync, config: MutualBackupConfig, nowMs: number, record: boolean): number | null {
  if (!config.drillUntil || config.drillInvalid) return null;
  const row = getRow<{ at: string }>(db, drillSeenKey(config.drillUntil));
  if (row && Number.isFinite(Date.parse(row.at))) return Date.parse(row.at);
  if (!record) return null;
  putRow(db, drillSeenKey(config.drillUntil), { at: isoAt(nowMs) }, nowMs);
  return nowMs;
}

// ── 存储：一张键值表，worker 与 Web 都写，单行短事务 ──
export function ensureMutualBackupTable(db: DatabaseSync) {
  db.exec("create table if not exists x_mutual_backup_state (key text primary key, value_json text not null, updated_at text not null)");
}
function tableExists(db: DatabaseSync) {
  return !!db.prepare("select 1 from sqlite_master where type='table' and name='x_mutual_backup_state'").get();
}
function getRow<T>(db: DatabaseSync, key: string): T | null {
  return getRowAt<T>(db, key)?.value ?? null;
}
function getRowAt<T>(db: DatabaseSync, key: string): { value: T; updatedAt: string } | null {
  if (!tableExists(db)) return null;
  const row = db.prepare("select value_json, updated_at from x_mutual_backup_state where key=?").get(key) as { value_json: string; updated_at: string } | undefined;
  if (!row) return null;
  try { return { value: JSON.parse(row.value_json) as T, updatedAt: row.updated_at }; } catch { return null; }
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

/**
 * 自有读者一轮的结果 → 成功 / 限流 / 无限期停采 / 其他失败；跳过的轮次（上一轮还在跑）返回 null。
 * 「未完成」的一轮只要有作者读完就算成功；一位都没读完（0/N）不算。
 */
export type HkRoundResult = { status: string; reason: string | null; nextRetryAt: string | null; attempted?: number; completed?: number; unavailable?: number };
export function classifyHkRound(result: HkRoundResult): HkRoundKind | null {
  if (result.status === "skipped") return null;
  if (result.status === "incomplete" && (result.attempted ?? 0) > 0 && (result.completed ?? 0) + (result.unavailable ?? 0) === 0) return "fail";
  if (result.status === "live" || result.status === "incomplete") return "ok";
  if (result.status === "paused" && (result.reason === null || OK_PAUSES.has(result.reason))) return "ok";
  if (result.status === "paused" && result.nextRetryAt === null) return "stopped";
  if (RL_REASONS.has(result.reason ?? "")) return "rate_limit";
  return "fail";
}

/**
 * 香港自有读者本身（main 的表，开关关闭时也照常更新）留下的证据：最近一次有作者读完的时间、是否无限期停采。
 * 用来发现本表的记录过期（开关关过一段时间、首轮还没记录、启动前已经 403）。
 */
export type HkEvidence = { lastSuccessMs: number | null; stoppedSince: string | null; stoppedReason: string | null; rateLimited: boolean; restartWaitUntil?: number | null };
export function readHkEvidence(db: DatabaseSync): HkEvidence {
  const has = (name: string) => !!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name);
  let lastSuccessMs: number | null = null;
  if (has("x_owned_reader_state")) {
    const row = db.prepare("select max(last_successful_check_at) as at from x_owned_reader_state").get() as { at: string | null } | undefined;
    const ms = Date.parse(row?.at ?? "");
    lastSuccessMs = Number.isFinite(ms) ? ms : null;
  }
  let stoppedSince: string | null = null, stoppedReason: string | null = null, rateLimited = false;
  if (has("x_owned_reader_control")) {
    const c = db.prepare("select reason, next_retry_at, updated_at from x_owned_reader_control where id=1 and paused=1").get() as { reason: string | null; next_retry_at: string | null; updated_at: string } | undefined;
    if (c && !c.next_retry_at) { stoppedSince = c.updated_at; stoppedReason = c.reason; }
    else if (c && RL_REASONS.has(c.reason ?? "")) rateLimited = true;
  }
  return { lastSuccessMs, stoppedSince, stoppedReason, rateLimited, restartWaitUntil: restartWaitUntil(db, lastSuccessMs, stoppedSince) };
}
const NO_EVIDENCE: HkEvidence = { lastSuccessMs: null, stoppedSince: null, stoppedReason: null, rateLimited: false };

/**
 * PM #100：worker 重启后不重跑被打断的那一轮，而是等到原定的下一轮（香港间隔 30 分钟），上次成功到下一轮跑完可能接近
 * 60 分钟。只对一次有效的重启等待给宽限，到「排定的下一轮开始 + 5 分钟」为止：被打断时上次成功不到 45 分钟、没有无限期
 * 停采、下一轮排在被打断那一轮开始后一个间隔内、被打断之后还没有任何一轮跑完。下一轮失败、又被打断（上次成功已超过 45
 * 分钟）或 worker 到点没跑完，宽限都随之失效。
 */
function restartWaitUntil(db: DatabaseSync, lastSuccessMs: number | null, stoppedSince: string | null): number | null {
  if (stoppedSince || lastSuccessMs === null) return null;
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='x_owned_reader_schedule'").get()) return null;
  const columns = new Set(db.prepare("pragma table_info(x_owned_reader_schedule)").all().map(row => String(row.name)));
  if (!columns.has("interval_ms")) return null;
  const row = db.prepare("select interrupted_at, last_finished_at, next_start_at, interval_ms from x_owned_reader_schedule where id=1").get() as
    { interrupted_at: string | null; last_finished_at: string | null; next_start_at: string | null; interval_ms: number | null } | undefined;
  const interrupted = Date.parse(row?.interrupted_at ?? ""), next = Date.parse(row?.next_start_at ?? ""), interval = Number(row?.interval_ms);
  if (!Number.isFinite(interrupted) || !Number.isFinite(next) || !(interval > 0)) return null;
  if (Date.parse(row?.last_finished_at ?? "") >= interrupted) return null;
  if (interrupted - lastSuccessMs >= XMB.hkNoSuccessMs) return null;
  if (next <= interrupted || next > interrupted + interval + 60_000) return null;
  return next + XMB.restartRoundSlackMs;
}

/**
 * 本表记录是否已过期：香港读者在本表最后一轮之后又成功读了很久（超过一个间隔加 15 分钟），说明这期间没在记录
 * （开关关过）。正在跑的那一轮读完的作者不会超出这个余量，所以不会被误判。
 */
function hkRowStale(row: HkSelfState, ev: HkEvidence) {
  return ev.lastSuccessMs !== null && ev.lastSuccessMs > Date.parse(row.lastRoundAt ?? row.armedAt) + row.intervalMs + XMB.workerSilentSlackMs;
}

const inRestartWait = (ev: HkEvidence | null, nowMs: number) => typeof ev?.restartWaitUntil === "number" && nowMs < ev.restartWaitUntil;

/** 只看 main 的表：无限期停采就需要；最近一次成功超过 45 分钟（限流冷却中再多给一个间隔）也需要。 */
function needFromEvidence(ev: HkEvidence, nowMs: number, intervalMs: number) {
  if (ev.stoppedSince) return { needed: true, reason: "stopped" as const, since: ev.stoppedSince };
  if (ev.lastSuccessMs === null || inRestartWait(ev, nowMs)) return { needed: false, reason: "none" as const, since: null };
  const since = ev.lastSuccessMs + XMB.hkNoSuccessMs;
  return nowMs >= since + (ev.rateLimited ? intervalMs : 0) ? { needed: true, reason: "no_success" as const, since: isoAt(since) } : { needed: false, reason: "none" as const, since: null };
}

/**
 * 现算：此刻香港要不要洛杉矶顶班（不含演练）。ev 为 main 表里的证据：本表没有记录或已过期时以它为准；
 * 否则成功时间取两者较晚的。开始时间（since）= 最近成功 + 45 分钟，不随限流宽限变化，通知按它去重。
 */
export function evaluateHkNeed(row: HkSelfState | null, nowMs: number, ev: HkEvidence | null = null, intervalMs = 30 * 60_000): { needed: boolean; reason: "none" | "no_success" | "stopped"; since: string | null } {
  if (!row) return ev ? needFromEvidence(ev, nowMs, intervalMs) : { needed: false, reason: "none", since: null };
  if (ev && hkRowStale(row, ev)) return needFromEvidence(ev, nowMs, row.intervalMs);
  if (row.need) return { needed: true, reason: row.need.reason, since: row.need.since };
  if (inRestartWait(ev, nowMs)) return { needed: false, reason: "none", since: null };
  const base = Math.max(Date.parse(row.lastSuccessAt ?? row.armedAt), ev?.lastSuccessMs ?? -Infinity);
  const lastRound = Date.parse(row.lastRoundAt ?? row.armedAt);
  const workerSilent = nowMs - lastRound > row.intervalMs + XMB.workerSilentSlackMs;
  const grace = !workerSilent && row.rlFailures > 0 && !row.otherFailure ? row.intervalMs : 0;
  const since = base + XMB.hkNoSuccessMs;
  return nowMs >= since + grace ? { needed: true, reason: "no_success", since: isoAt(since) } : { needed: false, reason: "none", since: null };
}

export function readHkSelf(db: DatabaseSync) { return getRow<HkSelfState>(db, "hk"); }
/** Web 侧（回答查询、健康页、两边都停）用的现算：本表 + main 表证据。 */
export function currentHkNeed(db: DatabaseSync, nowMs: number) { return evaluateHkNeed(readHkSelf(db), nowMs, readHkEvidence(db)); }

/**
 * worker 每轮结束时调用（只在开关打开时）。返回本轮引起的变化：开始需要（started）或交还（ended）。
 * 交还要求开始需要之后连续成功 2 轮。
 */
export function recordHkRound(db: DatabaseSync, input: { result: HkRoundResult; startedMs: number; endedMs: number; intervalMs: number; evidence?: HkEvidence }) {
  const kind = classifyHkRound(input.result);
  const prev = readHkSelf(db);
  if (!kind) return { kind, started: null as HkNeed | null, ended: null as HkNeed | null, state: prev };
  // 本轮开始前的 main 证据（不含本轮）：没有记录，或本表最后一轮之后香港还成功读过（开关关过、记录失败），就从证据重锚，
  // 旧的「需要」和计数都作废。证据里的最近成功仍参与下面「开始前是否已断 45 分钟」的判断。
  const ev = input.evidence ?? NO_EVIDENCE;
  const reanchor = !prev || (ev.lastSuccessMs !== null && ev.lastSuccessMs > Date.parse(prev.lastRoundAt ?? prev.armedAt) + 1000);
  const row: HkSelfState = !reanchor ? prev! : { armedAt: isoAt(input.startedMs), intervalMs: input.intervalMs, lastRoundAt: null, lastKind: null, lastReason: null,
    lastSuccessAt: ev.lastSuccessMs !== null ? isoAt(ev.lastSuccessMs) : null, consecutiveOk: 0, rlFailures: 0, otherFailure: false, need: null };
  row.intervalMs = input.intervalMs;
  let started: HkNeed | null = null;
  let ended: HkNeed | null = null;
  if (kind === "ok") {
    // 本轮开始前是否已经断了 45 分钟（例如 worker 停了一阵）：断过就从这一轮起重新数 2 轮。
    // 只带重启等待宽限（PM #100），不带其它证据，其余判断与原来相同。
    const before = evaluateHkNeed(row, input.startedMs, { ...NO_EVIDENCE, restartWaitUntil: ev.restartWaitUntil ?? null });
    if (!row.need && before.needed) { row.need = { since: before.since!, reason: "no_success" }; started = row.need; row.consecutiveOk = 1; }
    else row.consecutiveOk = row.lastKind === "ok" ? row.consecutiveOk + 1 : 1;
    if (row.need && row.consecutiveOk >= XMB.handbackRounds) { ended = row.need; row.need = null; }
    row.lastSuccessAt = isoAt(input.endedMs);
    row.rlFailures = 0; row.otherFailure = false;
  } else {
    row.consecutiveOk = 0;
    if (kind === "rate_limit") row.rlFailures++; else row.otherFailure = true;
    if (kind === "stopped") {
      // 已经因为 45 分钟没成功而需要（Web 已按那个开始时间回答过）时沿用原开始时间，避免重复「开始」通知。
      const already = evaluateHkNeed(row, input.endedMs);
      if (!row.need) { row.need = { since: already.needed ? already.since! : isoAt(input.endedMs), reason: "stopped" }; started = row.need; }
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
export type LaQueryRecord = { at: string; report: LaTakeoverReport; answer: { needed: boolean; reason: LaTakeoverReason }; episode: string | null; episodeReason?: LaTakeoverReason | null };
const laQueryKey = (node: string) => `la-query:${node}`;
export function readLaQuery(db: DatabaseSync, node: string) { return getRow<LaQueryRecord>(db, laQueryKey(node)); }

/** 香港此刻对查询的回答（演练优先）。 */
export function answerFor(db: DatabaseSync, config: MutualBackupConfig, nowMs: number, recordDrill = false): { needed: boolean; reason: LaTakeoverReason; since: string | null } {
  if (drillState(config, nowMs, drillFirstSeen(db, config, nowMs, recordDrill)) === "active") return { needed: true, reason: "drill", since: `drill:${config.drillUntil}` };
  const need = currentHkNeed(db, nowMs);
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
  // 95 分钟以上没观察过（开关关过，或洛杉矶长时间没推）：旧记录作废，从这一条重新数，
  // 免得拿关闭前的「最近成功」把正常的洛杉矶判成停采。
  const prevAt = getRowAt<LaObservation>(db, laObsKey(node));
  const fresh = prevAt && nowMs - Date.parse(prevAt.updatedAt) < XMB.laSilentMs ? prevAt.value : null;
  const row: LaObservation = fresh ?? { armedAt: isoAt(nowMs), lastReadAtSeen: null, rounds: [], lastSuccessAt: null };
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
export type HkCoversLa = { since: string; reason: "la_silent" | "la_stopped" | "la_no_success"; authors: string[]; lookbackFrom?: string };
/** 顶班回看起点：洛杉矶最后正常的时刻往前 2 小时，最远不超过开始顶班前 4 小时（不用 48 小时的首轮回看）。 */
export const LA_COVER_LOOKBACK_MS = 2 * 3600_000;
export const LA_COVER_MAX_LOOKBACK_MS = 4 * 3600_000;
export function laCoverLookbackFrom(cover: HkCoversLa) {
  return cover.lookbackFrom ?? isoAt(Date.parse(cover.since) - LA_COVER_LOOKBACK_MS);
}
const hkCoversKey = (node: string) => `hk-covers-la:${node}`;
export function readHkCoversLa(db: DatabaseSync, node: string) { return getRow<HkCoversLa>(db, hkCoversKey(node)); }

function readLaStatusRow(db: DatabaseSync, node: string): { status: LaStatus; receivedAt: string } | null {
  const has = db.prepare("select 1 from sqlite_master where type='table' and name='x_reader_la_status'").get();
  if (!has) return null;
  const row = db.prepare("select status_json, received_at from x_reader_la_status where node=?").get(node) as { status_json: string; received_at: string } | undefined;
  if (!row) return null;
  try { return { status: JSON.parse(row.status_json) as LaStatus, receivedAt: row.received_at }; } catch { return null; }
}

/**
 * 洛杉矶此刻是否停采：多久没收到状态、是否自报无限期停采、多久没有成功的一轮。
 * 「多久没有成功」只在观察记录跟得上状态时才看（同一事务写入，允许 2 分钟乱序）：开关关过时状态照收、观察没记，
 * 旧观察不能压过刚收到的状态。lastGoodMs = 估计洛杉矶最后正常的时刻（顶班回看起点用）。
 */
export function evaluateLaDown(db: DatabaseSync, node: string, nowMs: number): { down: boolean; reason: HkCoversLa["reason"] | null; authors: string[]; seen: boolean; lastGoodMs: number | null } {
  const st = readLaStatusRow(db, node);
  if (!st) return { down: false, reason: null, authors: [], seen: false, lastGoodMs: null };
  const obsAt = getRowAt<LaObservation>(db, laObsKey(node));
  const receivedMs = Date.parse(st.receivedAt);
  const obs = obsAt && Date.parse(obsAt.updatedAt) >= receivedMs - 2 * 60_000 ? obsAt.value : null;
  const authors = st.status.authors ?? [];
  const lastGoodMs = obs?.lastSuccessAt ? Date.parse(obs.lastSuccessAt) : receivedMs;
  if (nowMs - receivedMs >= XMB.laSilentMs) return { down: true, reason: "la_silent", authors, seen: true, lastGoodMs: Math.min(lastGoodMs, receivedMs) };
  if (st.status.pause && st.status.pause.nextRetryAt === null) return { down: true, reason: "la_stopped", authors, seen: true, lastGoodMs };
  if (obs) {
    const base = Date.parse(obs.lastSuccessAt ?? obs.armedAt);
    if (Number.isFinite(base) && nowMs - base >= XMB.laSilentMs) return { down: true, reason: "la_no_success", authors, seen: true, lastGoodMs: base };
  }
  return { down: false, reason: null, authors, seen: true, lastGoodMs };
}

/**
 * worker 每轮开始时调用：决定本轮是否并入洛杉矶的作者。
 * ownedAllowlist = 香港自有读者名单（含 985 迁移），configured = 香港已关注且启用的作者。
 */
export function decideHkCoversLa(db: DatabaseSync, input: { node: string; nowMs: number; ownedAllowlist: readonly string[]; configured: readonly string[] }) {
  const prevAt = getRowAt<HkCoversLa>(db, hkCoversKey(input.node));
  const la = evaluateLaDown(db, input.node, input.nowMs);
  // worker 每轮都会刷新这一行；95 分钟以上没刷新（开关关过）且洛杉矶现在没停，就直接交还，不再沿用旧的顶班。
  const prevStale = !!prevAt && input.nowMs - Date.parse(prevAt.updatedAt) >= XMB.laSilentMs && !la.down;
  const prev = prevAt?.value ?? null;
  const owned = new Set(input.ownedAllowlist.map(normalizeXOwnedUsername));
  const configured = new Set(input.configured.map(normalizeXOwnedUsername).filter(Boolean));
  const pick = (names: readonly string[]) => [...new Set(names.map(normalizeXOwnedUsername))].filter(n => n && !owned.has(n) && configured.has(n));
  let started: HkCoversLa | null = null;
  let ended: HkCoversLa | null = null;
  let active = prev;
  if (prev && prevStale) {
    ended = prev; active = null;
    db.prepare("delete from x_mutual_backup_state where key=?").run(hkCoversKey(input.node));
  } else if (!prev && la.down) {
    const lookbackMs = Math.max((la.lastGoodMs ?? input.nowMs) - LA_COVER_LOOKBACK_MS, input.nowMs - LA_COVER_MAX_LOOKBACK_MS);
    active = { since: isoAt(input.nowMs), reason: la.reason!, authors: pick(la.authors), lookbackFrom: isoAt(Math.min(lookbackMs, input.nowMs - 60_000)) };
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
  const hk = currentHkNeed(db, nowMs);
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
  return { hk, answer, query, covers, both, drill: drillState(config, nowMs, drillFirstSeen(db, config, nowMs, false)), drillUntil: config.drillUntil };
}
