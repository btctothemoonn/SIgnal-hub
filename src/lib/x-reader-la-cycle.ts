// 洛杉矶 X 读取器：一轮定时采集（root 持有的 systemd timer 以 xreader-la 身份调起，默认关闭）。
//
// 一轮 = 开关检查 → 间隔检查 → 暂停/待推积压检查 → 无网络 doctor → 限额 read → 写入本地待推队列 → 签名推送。
// - 不重试读取、不换号：doctor 或 read 遇冷却、认证挑战、会话不可用即写入暂停并停在原地；冷却到期前、
//   认证类暂停在运维清除前，后续轮次都不读 X，只尝试把已有待推批次送出并上报状态。
// - 推送失败不会触发重读：批次先落盘到待推队列，再推送；香港不可用时留到下一轮。
// - 读取结果与香港自有读者一致：经 v1 校验的推文都上送（按推文 ID 在香港去重），只有 complete=true 的作者
//   推进本地检查点。只有预算用完和限流可保留本轮已校验结果；超时、中断、协议错误、缺少终止事件、bridge 报
//   未知异常或认证类停止时整轮作废，不推进任何检查点、不入队。
// - 落盘：整轮批次先全部写满并 fsync（文件与目录）成功，才推进检查点；队列、隔离区与临时文件合计到水位即停读。
// 本模块不碰文件系统：状态、队列、bridge 和网络都由调用方注入（入口 scripts/x-reader-la-cycle.mjs）。
import { randomUUID } from "node:crypto";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { validateXOwnedReaderEvent, type XOwnedReaderTask, type XOwnedReaderEvent } from "./x-owned-reader-protocol.ts";
import { safeXOwnedReason } from "./x-owned-reader-reasons.ts";
import { buildLaBatches, deliverLaBody, laSecret, laTakeoverUrl, queryLaTakeover, type LaCoverage, type LaPause, type LaPayload, type LaPushOutcome, type LaStatus, type LaTakeoverReport, type LaTweet } from "./x-reader-la-push.ts";
import { applyLaTakeoverAnswer, emptyLaBackupState, parseLaBackupConfig, planLaBackupRound, recordLaBackupActivity, settleLaBackupLevel, type LaBackupConfig, type LaBackupState } from "./x-reader-la-backup.ts";

export const LA_CYCLE_DEFAULTS = {
  intervalMs: 30 * 60_000,
  /** 定时器之外的硬下限：两轮读取至少相隔 15 分钟。 */
  minIntervalMs: 15 * 60_000,
  maxRequests: 30,
  maxPages: 3,
  maxAuthorsPerRound: 10,
  initialLookbackMs: 2 * 3600_000,
  overlapMs: 15 * 60_000,
  /** 单个作者回看的最远距离；超过即接受缺口（记 gap），不跨 24 小时回补。 */
  maxLookbackMs: 24 * 3600_000,
  deadlineMs: 180_000,
  doctorDeadlineMs: 10_000,
  /** 超时、中断、未知错误后的保守停顿：不是可重试信号，至少等一小时。 */
  unknownStopMs: 60 * 60_000,
  outboxMaxBatches: 48,
  outboxMaxBytes: 16 * 1024 * 1024,
  /** 本地磁盘水位：待推 + 隔离 + 临时文件合计；隔离批次数另设上限。到水位即停读并上报。 */
  storageMaxBytes: 32 * 1024 * 1024,
  quarantineMaxBatches: 96,
} as const;

const HARD = { maxRequests: 80, maxPages: 5, deadlineMs: 180_000, authors: 40 } as const;
/** 运维清除前一直停着的原因：认证挑战、会话或 SDK 异常。 */
const MANUAL_REASONS = new Set(["login_or_access_challenge", "session_unavailable", "sdk_unavailable"]);
const BUDGET_REASONS = new Set(["request_budget_reached", "cycle_deadline_reached"]);
/** 可保留本轮已校验结果的暂停：只有限流（到期由 bridge 给出）。其余暂停与 error 事件一律整轮作废。 */
const KEEP_PARTIAL_PAUSES = new Set(["rate_limited"]);
/** 本模块自己产生、香港状态校验也接受的原因码（不在读者协议原因表里）。 */
export const LA_LOCAL_REASONS = ["outbox_full", "disk_watermark", "outbox_write_failed", "round_interrupted", "no_authors", "not_due"] as const;

export type LaAuthor = { username: string; userId: string };
export type LaCycleConfig = {
  enabled: boolean; node: string; pushUrl: string; authors: LaAuthor[];
  intervalMs: number; maxRequests: number; maxPages: number; maxAuthorsPerRound: number;
  initialLookbackMs: number; sessionDbPath: string; cooldownFilePath: string;
  /** PM #98 顶香港的备用名单与开关；cycle.json 没有 `backup` 时为 null，行为与没有这项功能时完全一致。 */
  backup: LaBackupConfig | null;
};

function fail(): never { throw new Error("configuration_invalid"); }

/** 严格解析 root 持有的 /etc/x-reader-la-cycle/cycle.json。缺省 enabled=false；未知字段、越界值一律拒绝。 */
export function parseLaCycleConfig(raw: unknown): LaCycleConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail();
  const r = raw as Record<string, unknown>;
  const allowed = new Set(["enabled", "node", "pushUrl", "authors", "intervalMs", "maxRequests", "maxPages", "maxAuthorsPerRound", "initialLookbackMs", "sessionDbPath", "cooldownFilePath", "backup"]);
  if (Object.keys(r).some(key => !allowed.has(key))) fail();
  const int = (value: unknown, fallback: number, min: number, max: number) => {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) fail();
    return Number(value);
  };
  if (r.enabled !== undefined && typeof r.enabled !== "boolean") fail();
  const node = r.node === undefined ? "la-1" : r.node;
  if (typeof node !== "string" || !/^[a-z0-9-]{1,32}$/.test(node)) fail();
  const pushUrl = typeof r.pushUrl === "string" ? r.pushUrl : "";
  if (pushUrl) {
    const url = URL.parse(pushUrl);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/api/x-reader-la/ingest") fail();
  }
  if (!Array.isArray(r.authors ?? [])) fail();
  const names = new Set<string>();
  const ids = new Set<string>();
  const authors = ((r.authors ?? []) as unknown[]).map(item => {
    const a = (item ?? {}) as Record<string, unknown>;
    const username = normalizeXOwnedUsername(a.username);
    const userId = a.userId;
    if (!username || typeof userId !== "string" || !/^[1-9]\d{0,19}$/.test(userId) || names.has(username) || ids.has(userId) || Object.keys(a).some(k => k !== "username" && k !== "userId")) fail();
    names.add(username); ids.add(userId);
    return { username, userId };
  });
  if (authors.length > HARD.authors) fail();
  const path = (value: unknown) => {
    if (value === undefined) return "";
    if (typeof value !== "string" || !value.startsWith("/var/lib/xreader-la/") || value.includes("..")) fail();
    return value;
  };
  return {
    enabled: r.enabled === true, node, pushUrl, authors,
    intervalMs: int(r.intervalMs, LA_CYCLE_DEFAULTS.intervalMs, LA_CYCLE_DEFAULTS.minIntervalMs, 24 * 3600_000),
    maxRequests: int(r.maxRequests, LA_CYCLE_DEFAULTS.maxRequests, 1, HARD.maxRequests),
    maxPages: int(r.maxPages, LA_CYCLE_DEFAULTS.maxPages, 1, HARD.maxPages),
    maxAuthorsPerRound: int(r.maxAuthorsPerRound, LA_CYCLE_DEFAULTS.maxAuthorsPerRound, 1, HARD.authors),
    initialLookbackMs: int(r.initialLookbackMs, LA_CYCLE_DEFAULTS.initialLookbackMs, 60_000, LA_CYCLE_DEFAULTS.maxLookbackMs),
    sessionDbPath: path(r.sessionDbPath), cooldownFilePath: path(r.cooldownFilePath),
    backup: parseLaBackupConfig(r.backup, authors),
  };
}

export type LaState = {
  checkpoints: Record<string, { throughAt: string }>;
  pause: LaPause | null;
  lastRunAt: string | null;
  lastReadAt: string | null;
  lastReason: string | null;
  lastRequests: number | null;
  lastPush: { at: string; result: string; status: number | null; delivered: number; pending: number } | null;
  /** 读取开始前落盘；正常结束清空。下一轮看到它说明上一轮在读取中被中断。 */
  inFlight: { startedAt: string } | null;
  /** PM #98 顶班状态；只在 cycle.json 打开 backup 后才出现，旧版读到这个键也只是原样保留。 */
  backup?: LaBackupState;
};
export const emptyLaState = (): LaState => ({ checkpoints: {}, pause: null, lastRunAt: null, lastReadAt: null, lastReason: null, lastRequests: null, lastPush: null, inFlight: null });
export type LaStoreUsage = { outboxBatches: number; outboxBytes: number; quarantineBatches: number; quarantineBytes: number; tmpBytes: number };

/** 待推队列与状态的持久化（入口用文件实现，测试用内存实现）。list() 按入队先后返回。 */
export interface LaStore {
  load(): LaState;
  save(state: LaState): void;
  list(): { id: string; body: string }[];
  enqueue(id: string, body: string): void;
  remove(id: string): void;
  quarantine(id: string, reason: string): void;
  usage(): LaStoreUsage;
}

export type LaBridge = (task: XOwnedReaderTask, onEvent: (event: XOwnedReaderEvent) => void | Promise<void>) => Promise<void>;
type FetchLike = Parameters<typeof deliverLaBody>[0]["fetchImpl"];

export type LaCycleResult = {
  status: "disabled" | "not_due" | "paused" | "read" | "read_failed" | "no_authors";
  reason: string | null;
  requests: number | null;
  tweets: number;
  completedAuthors: string[];
  incompleteAuthors: string[];
  queued: number;
  oversizeDropped: number;
  /** configuration_missing 时缺哪几项（只在本机日志里，不上送）：push_key / push_url / session_paths。 */
  missing?: string[];
  push: { delivered: number; quarantined: number; pending: number; stoppedBy: string | null; heartbeat: string | null };
  /** 只在 backup.enabled 时出现：本轮查询结果、是否顶班、阶段、顶班作者数。 */
  backup?: { query: string; reason: string; cover: boolean; level: 0 | 1 | 2; authors: number; started: boolean; ended: boolean };
};

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isoMs = (ms: number) => new Date(ms).toISOString();
const activePause = (pause: LaPause | null, now: number) =>
  !!pause && (pause.nextRetryAt === null || !(Date.parse(pause.nextRetryAt) <= now));
const laterOf = (a: string | null, b: string | null) => a === null || b === null ? null : Date.parse(a) >= Date.parse(b) ? a : b;

/** 按检查点最旧优先挑本轮作者，并给每人一个 [上次上界-重叠, 现在] 的窗口（最远 24 小时）。 */
export function planLaRound(config: LaCycleConfig, state: LaState, nowMs: number) {
  const throughAt = iso(nowMs);
  const ordered = [...config.authors].sort((a, b) =>
    (state.checkpoints[a.username]?.throughAt ?? "").localeCompare(state.checkpoints[b.username]?.throughAt ?? ""));
  return ordered.slice(0, config.maxAuthorsPerRound).map(author => {
    const last = Date.parse(state.checkpoints[author.username]?.throughAt ?? "");
    const wanted = Number.isFinite(last) ? last - LA_CYCLE_DEFAULTS.overlapMs : nowMs - config.initialLookbackMs;
    const from = Math.max(wanted, nowMs - LA_CYCLE_DEFAULTS.maxLookbackMs);
    return { ...author, fromAt: iso(Math.min(from, nowMs - 60_000)), throughAt, gap: wanted < from };
  });
}

/** 读前：达到任一阈值（48 批、待推 16 MiB、总计 32 MiB、隔离 96 批）就停读，不启动 doctor/bridge，只投递旧批次。 */
export function storageAtLimit(u: LaStoreUsage) {
  if (u.outboxBatches >= LA_CYCLE_DEFAULTS.outboxMaxBatches || u.outboxBytes >= LA_CYCLE_DEFAULTS.outboxMaxBytes) return "outbox_full";
  if (u.quarantineBatches >= LA_CYCLE_DEFAULTS.quarantineMaxBatches ||
    u.outboxBytes + u.quarantineBytes + u.tmpBytes >= LA_CYCLE_DEFAULTS.storageMaxBytes) return "disk_watermark";
  return null;
}

/** 装箱后：本轮新批次加进来是否超出上限；允许恰好填满。 */
function storageOverflow(u: LaStoreUsage, extraBatches: number, extraBytes: number) {
  if (u.outboxBatches + extraBatches > LA_CYCLE_DEFAULTS.outboxMaxBatches || u.outboxBytes + extraBytes > LA_CYCLE_DEFAULTS.outboxMaxBytes) return "outbox_full";
  if (u.outboxBytes + u.quarantineBytes + u.tmpBytes + extraBytes > LA_CYCLE_DEFAULTS.storageMaxBytes) return "disk_watermark";
  return null;
}

export async function runLaCycle(input: {
  config: LaCycleConfig; store: LaStore; secret: string | null | undefined; bridge: LaBridge; fetchImpl: FetchLike;
  clock?: () => number; sleep?: (ms: number) => Promise<void>; newId?: () => string;
  /** 顶班查询用的 fetch（需要读回应头与原始正文）；缺省为全局 fetch。 */
  takeoverFetch?: Parameters<typeof queryLaTakeover>[0]["fetchImpl"];
}): Promise<LaCycleResult> {
  const { config, store } = input;
  const clock = input.clock ?? Date.now;
  const result: LaCycleResult = { status: "disabled", reason: null, requests: null, tweets: 0, completedAuthors: [], incompleteAuthors: [], queued: 0, oversizeDropped: 0,
    push: { delivered: 0, quarantined: 0, pending: 0, stoppedBy: null, heartbeat: null } };
  // 关闭时什么都不碰：不读状态、不跑 bridge、不联网。
  if (!config.enabled) return result;
  const nowMs = clock();
  const state = { ...emptyLaState(), ...store.load() };
  // 严格 ≥ 15 分钟（按精确到毫秒的上一轮起点），不留余量。
  if (state.lastRunAt && nowMs - Date.parse(state.lastRunAt) < LA_CYCLE_DEFAULTS.minIntervalMs) {
    return { ...result, status: "not_due", reason: "not_due" };
  }
  /** 新暂停与已有暂停取更长者（无期限 > 更晚到期 > 更早到期）。 */
  const pauseFor = (reason: string, nextRetryAt: string | null) => {
    const next = MANUAL_REASONS.has(reason) ? null : nextRetryAt;
    if (state.pause && activePause(state.pause, nowMs) && laterOf(state.pause.nextRetryAt, next) === state.pause.nextRetryAt) return;
    state.pause = { reason, nextRetryAt: next, since: iso(nowMs) };
  };
  if (state.inFlight) {
    // 上一轮在读取中被杀（超时、断电、OOM）：按未知异常处理，从它的起点算停一小时。
    const started = Date.parse(state.inFlight.startedAt);
    pauseFor("round_interrupted", iso((Number.isFinite(started) ? started : nowMs) + LA_CYCLE_DEFAULTS.unknownStopMs));
    state.inFlight = null;
  }
  state.lastRunAt = isoMs(nowMs);
  if (state.pause && !activePause(state.pause, nowMs)) state.pause = null;
  const secret = laSecret(input.secret);
  const full = storageAtLimit(store.usage());

  // PM #98：每轮读之前问一次香港要不要顶班（暂停或积压时也问，好让香港知道洛杉矶还活着、是否停采）。
  let cover: { level: 1 | 2 } | null = null;
  const backupOn = !!config.backup?.enabled;
  const takeoverUrl = backupOn && secret && config.pushUrl ? laTakeoverUrl(config.pushUrl) : null;
  if (backupOn) {
    const b = state.backup = { ...emptyLaBackupState(), ...state.backup };
    const answer = takeoverUrl
      ? await queryLaTakeover({ url: takeoverUrl, secret: secret!, node: config.node, report: laTakeoverReport(state, nowMs), fetchImpl: input.takeoverFetch ?? fetchForTakeover, clock })
      : { result: "failed" as const, reason: "configuration_missing" };
    const decided = applyLaTakeoverAnswer(b, answer, nowMs);
    if (decided.cover) cover = { level: decided.level as 1 | 2 };
    result.backup = { query: answer.result, reason: answer.reason, cover: decided.cover, level: decided.level, authors: 0, started: decided.started, ended: decided.ended };
  }

  let runId: string | null = null;
  if (activePause(state.pause, nowMs)) {
    result.status = "paused"; result.reason = state.pause!.reason;
  } else if (full) {
    // 积压或磁盘到水位：停读，只推送已有批次，避免丢数据或写满磁盘。
    result.status = "paused"; result.reason = full;
  } else if (!secret || !config.pushUrl || !config.sessionDbPath || !config.cooldownFilePath) {
    // 每轮重新检查，补齐配置或密钥后下一轮自动恢复；不写持久暂停。日志里区分缺密钥还是缺配置。
    result.status = "paused"; result.reason = "configuration_missing";
    result.missing = [!secret ? "push_key" : "", !config.pushUrl ? "push_url" : "", !config.sessionDbPath || !config.cooldownFilePath ? "session_paths" : ""].filter(Boolean);
  } else if (!config.authors.length) {
    result.status = "no_authors"; result.reason = "no_authors";
  } else {
    state.inFlight = { startedAt: isoMs(nowMs) };
    store.save(state);
    const backupPlan = cover && config.backup ? planLaBackupRound({
      own: config.authors, ownPerRound: config.maxAuthorsPerRound, backup: config.backup, state: state.backup!, checkpoints: state.checkpoints,
      level: cover.level, nowMs, intervalMs: config.intervalMs, initialLookbackMs: config.initialLookbackMs,
      overlapMs: LA_CYCLE_DEFAULTS.overlapMs, maxLookbackMs: LA_CYCLE_DEFAULTS.maxLookbackMs,
    }) : null;
    if (backupPlan && result.backup) result.backup.authors = backupPlan.backupNames.length;
    const read = await readRound(config, state, nowMs, input.bridge, clock, backupPlan ?? undefined);
    result.requests = read.requests;
    result.reason = read.reason;
    runId = read.runId;
    if (read.pause) pauseFor(read.pause.reason, read.pause.nextRetryAt);
    if (read.doctorPassed) state.lastReadAt = iso(nowMs);
    state.lastRequests = read.requests;
    result.status = read.discard ? "read_failed" : "read";
    if (backupPlan && state.backup) {
      // 一轮正常 → 下一轮升到全量；限流或任何异常 → 退回低用量（限流照旧停到 bridge 给的到期时间）。
      const limited = read.pause?.reason === "rate_limited" || read.reason === "session_cooldown";
      settleLaBackupLevel(state.backup, read.discard || read.pause ? (limited ? "rate_limited" : "failed") : "ok");
      if (!read.discard) recordLaBackupActivity(state.backup, read.coverage, read.tweets);
    }
    if (!read.discard && read.coverage.length) {
      const before = store.usage();
      const built = buildLaBatches({ node: config.node, runId, generatedAt: iso(nowMs), accounts: read.coverage, tweets: read.tweets,
        status: statusOf(state, config, before.outboxBatches, backupPlan?.backupNames), newId: input.newId });
      const bodies = built.batches.map(batch => ({ id: batch.batchId, body: JSON.stringify(batch) }));
      const overflow = storageOverflow(before, bodies.length, bodies.reduce((n, b) => n + Buffer.byteLength(b.body), 0));
      let saved = 0;
      let writeFailed = false;
      if (!overflow) {
        for (const b of bodies) {
          try { store.enqueue(b.id, b.body); saved++; } catch { writeFailed = true; break; }
        }
      }
      if (overflow || writeFailed) {
        // 整轮放不下或写盘失败：不推进任何检查点（下次重读，香港按推文 ID 去重），已写入的批次照常推送。
        result.status = "read_failed";
        result.reason = overflow ?? "outbox_write_failed";
        if (writeFailed) pauseFor("outbox_write_failed", iso(nowMs + LA_CYCLE_DEFAULTS.unknownStopMs));
        result.queued = saved;
      } else {
        result.queued = saved;
        result.oversizeDropped = built.oversizeDropped;
        result.tweets = read.tweets.length;
        for (const c of read.coverage) {
          if (c.complete) { state.checkpoints[c.username] = { throughAt: c.throughAt }; result.completedAuthors.push(c.username); }
          else result.incompleteAuthors.push(c.username);
        }
      }
    }
    state.inFlight = null;
  }
  state.lastReason = result.reason;
  // 推送前保存：检查点只在全部批次落盘之后才写进 state。
  store.save(state);

  if (secret && config.pushUrl) {
    const pushed = await pushOutbox({ store, secret, url: config.pushUrl, fetchImpl: input.fetchImpl, clock, sleep: input.sleep });
    result.push = { ...pushed, heartbeat: null };
    if (!pushed.stoppedBy) {
      // 每轮推送后发一次最新状态（不入队、不重试）：送完积压后待推数立即刷新，冷却与最后一轮时间可见。
      const generatedAt = isoMs(Math.max(clock(), nowMs + 1));
      const beat: LaPayload = { kind: "x-reader-la", version: 1, node: config.node, batchId: (input.newId ?? randomUUID)(), runId: null,
        generatedAt, accounts: [], tweets: [], status: statusOf(state, config, store.usage().outboxBatches) };
      const sent = await deliverLaBody({ url: config.pushUrl, secret, body: JSON.stringify(beat), fetchImpl: input.fetchImpl, clock, sleep: input.sleep, attempts: 1 });
      result.push.heartbeat = sent.outcome.kind === "accepted" ? "sent" : sent.outcome.reason;
    }
    state.lastPush = { at: iso(clock()), result: result.push.stoppedBy ?? result.push.heartbeat ?? "ok", status: null, delivered: result.push.delivered, pending: result.push.pending };
    store.save(state);
  }
  return result;
}

/** extraAuthors：顶班轮读到的香港作者（香港要求批次里的每个作者都在自报名单里；状态格式不变，旧版香港也能收）。 */
function statusOf(state: LaState, config: LaCycleConfig, outboxDepth: number, extraAuthors: string[] = []): LaStatus {
  return { lastReadAt: state.lastReadAt, lastReason: state.lastReason, requests: state.lastRequests, pause: state.pause,
    outboxDepth, intervalMs: config.intervalMs, authors: [...config.authors.map(a => a.username), ...extraAuthors] };
}

/** 随查询上报香港的自身状态：上一轮是否在顶班、阶段，以及自己是否无限期停采。 */
/**
 * 定时入口 la.cycle.done 日志的字段：阶段、原因码与计数，不含正文、凭据和私有路径。
 * backup 只在 cycle.json 开了顶班时出现（查询结果、原因、档位、读了几位备用作者、开始/结束）；关闭时与 main 一致。
 */
export function laCycleDoneFields(result: LaCycleResult) {
  return {
    status: result.status, reason: result.reason, requests: result.requests, tweets: result.tweets,
    completed: result.completedAuthors.length, incomplete: result.incompleteAuthors.length, queued: result.queued,
    oversizeDropped: result.oversizeDropped, missing: result.missing, push: result.push,
    ...(result.backup ? { backup: result.backup } : {}),
  };
}

function laTakeoverReport(state: LaState, nowMs: number): LaTakeoverReport {
  const ep = state.backup?.episode ?? null;
  const pause = state.pause && activePause(state.pause, nowMs) ? state.pause : null;
  const stopped = !!pause && pause.nextRetryAt === null;
  // 自己已经无限期停采（403、登录挑战）就不算在顶班，健康页不再显示「洛杉矶正在替香港」。
  const covering = !!ep && state.backup?.lastQuery?.result === "needed" && !stopped;
  return { covering, level: covering ? ep!.level : 0, since: covering ? ep!.since : null, stopped,
    pauseReason: pause?.reason ?? null, lastReadAt: state.lastReadAt, lastReason: state.lastReason };
}

const fetchForTakeover: Parameters<typeof queryLaTakeover>[0]["fetchImpl"] = (url, init) => fetch(url, init);

async function pushOutbox(input: { store: LaStore; secret: string; url: string; fetchImpl: FetchLike; clock: () => number; sleep?: (ms: number) => Promise<void> }) {
  let delivered = 0;
  let quarantined = 0;
  let stoppedBy: string | null = null;
  for (const item of input.store.list()) {
    const { outcome }: { outcome: LaPushOutcome } = await deliverLaBody({ url: input.url, secret: input.secret, body: item.body, fetchImpl: input.fetchImpl, clock: input.clock, sleep: input.sleep });
    if (outcome.kind === "accepted") { input.store.remove(item.id); delivered++; continue; }
    if (outcome.kind === "permanent") { input.store.quarantine(item.id, outcome.reason); quarantined++; continue; }
    stoppedBy = outcome.reason;
    break;
  }
  return { delivered, quarantined, pending: input.store.list().length, stoppedBy };
}

type ReadOutcome = {
  runId: string | null; requests: number | null; reason: string | null; discard: boolean; doctorPassed: boolean;
  pause: { reason: string; nextRetryAt: string | null } | null; coverage: LaCoverage[]; tweets: LaTweet[];
};

async function readRound(config: LaCycleConfig, state: LaState, nowMs: number, bridge: LaBridge, clock: () => number,
  override?: { accounts: { username: string; userId: string; fromAt: string; throughAt: string }[]; maxRequests: number }): Promise<ReadOutcome> {
  const out: ReadOutcome = { runId: null, requests: null, reason: null, discard: true, doctorPassed: false, pause: null, coverage: [], tweets: [] };
  const later = (ms: number) => iso(Math.max(nowMs, clock()) + ms);
  const base = { version: 1 as const, sessionDbPath: config.sessionDbPath, cooldownFilePath: config.cooldownFilePath, minIntervalMs: 2000 };

  // 1) doctor：不联网，只看协议、SDK、会话与冷却。
  const doctorTask: XOwnedReaderTask = { ...base, runId: randomUUID(), mode: "doctor", maxRequests: 0, deadlineMs: LA_CYCLE_DEFAULTS.doctorDeadlineMs, maxPages: 0, accounts: [] };
  let doctor: XOwnedReaderEvent | null = null;
  let doctorEnded = false;
  let doctorStop: { reason: string; nextRetryAt: string | null } | null = null;
  try {
    await bridge(doctorTask, raw => {
      const event = validateXOwnedReaderEvent(raw, doctorTask);
      if (doctorEnded) throw new Error("protocol_invalid");
      if (event.type === "doctor") { if (doctor) throw new Error("protocol_invalid"); doctor = event; }
      else if (event.type === "paused") doctorStop ??= { reason: String(event.reason), nextRetryAt: (event.nextRetryAt as string | null) ?? null };
      else if (event.type === "error") doctorStop ??= { reason: String(event.reason), nextRetryAt: null };
      else if (event.type === "cycle_complete") { if (event.requests !== 0) throw new Error("protocol_invalid"); doctorEnded = true; }
      else throw new Error("protocol_invalid");
    });
  } catch (error) {
    out.reason = safeXOwnedReason((error as Error)?.message, "bridge_failed");
    out.pause = { reason: out.reason, nextRetryAt: later(LA_CYCLE_DEFAULTS.unknownStopMs) };
    return out;
  }
  const d = doctor as XOwnedReaderEvent | null;
  if (doctorStop || !doctorEnded || !d) {
    const stop = doctorStop ?? { reason: "bridge_missing_completion", nextRetryAt: null };
    out.reason = safeXOwnedReason(stop.reason, "bridge_failed");
    out.pause = { reason: out.reason, nextRetryAt: stop.nextRetryAt ?? later(LA_CYCLE_DEFAULTS.unknownStopMs) };
    return out;
  }
  if (d.sdkVersion !== "0.20.1") { out.reason = "sdk_unavailable"; out.pause = { reason: out.reason, nextRetryAt: null }; return out; }
  if (!d.sessionAvailable) { out.reason = "session_unavailable"; out.pause = { reason: out.reason, nextRetryAt: null }; return out; }
  if (d.coolingDown || d.nextRetryAt !== null) {
    out.reason = "session_cooldown";
    out.pause = { reason: out.reason, nextRetryAt: (d.nextRetryAt as string | null) ?? later(LA_CYCLE_DEFAULTS.unknownStopMs) };
    return out;
  }
  out.doctorPassed = true;

  // 2) read：本轮作者与窗口，单轮请求预算。
  const plan = override?.accounts ?? planLaRound(config, state, nowMs);
  const task: XOwnedReaderTask = { ...base, runId: randomUUID(), maxRequests: override?.maxRequests ?? config.maxRequests, deadlineMs: LA_CYCLE_DEFAULTS.deadlineMs, maxPages: config.maxPages,
    accounts: plan.map(({ username, userId, fromAt, throughAt }) => ({ username, userId, fromAt, throughAt })) };
  out.runId = task.runId;
  const tweets = new Map<string, LaTweet>();
  const done = new Map<string, LaCoverage>();
  let ended = false;
  let paused: { reason: string; nextRetryAt: string | null } | null = null;
  let errored: string | null = null;
  try {
    await bridge(task, raw => {
      const event = validateXOwnedReaderEvent(raw, task);
      if (ended) throw new Error("protocol_invalid");
      if (event.type === "cycle_complete") { ended = true; out.requests = typeof event.requests === "number" ? event.requests : null; return; }
      if (event.type === "paused") { paused ??= { reason: String(event.reason), nextRetryAt: (event.nextRetryAt as string | null) ?? null }; return; }
      if (event.type === "error") { errored ??= String(event.reason); return; }
      if (event.type === "tweet") {
        const { username, userId } = event.account!;
        if (done.has(username)) throw new Error("protocol_invalid");
        const prior = tweets.get(event.feedItem!.id);
        if (prior && prior.account.username !== username) throw new Error("protocol_invalid");
        tweets.set(event.feedItem!.id, { account: { username, userId }, feedItem: { ...event.feedItem! } as Record<string, unknown>, evidence: { ...(event.evidence as Record<string, unknown>) } });
        return;
      }
      if (event.type === "account_complete") {
        const username = String(event.username);
        if (done.has(username)) throw new Error("protocol_invalid");
        const accepted = [...tweets.values()].filter(t => t.account.username === username).length;
        if (event.accepted !== accepted) throw new Error("protocol_invalid");
        const planned = task.accounts.find(a => a.username === username)!;
        done.set(username, { username, userId: String(event.userId ?? planned.userId), fromAt: planned.fromAt, throughAt: planned.throughAt,
          complete: event.complete === true, replyCoverageComplete: event.replyCoverageComplete === true });
        return;
      }
      throw new Error("protocol_invalid");
    });
  } catch (error) {
    out.reason = safeXOwnedReason((error as Error)?.message, "bridge_failed");
    out.pause = { reason: out.reason, nextRetryAt: later(LA_CYCLE_DEFAULTS.unknownStopMs) };
    return out;
  }
  if (!ended) {
    out.reason = "bridge_missing_completion";
    out.pause = { reason: out.reason, nextRetryAt: later(LA_CYCLE_DEFAULTS.unknownStopMs) };
    return out;
  }
  const p = paused as { reason: string; nextRetryAt: string | null } | null;
  const unknownStop = (reason: string, nextRetryAt: string | null) => {
    out.reason = safeXOwnedReason(reason, "bridge_failed");
    const hour = later(LA_CYCLE_DEFAULTS.unknownStopMs);
    out.pause = { reason: out.reason, nextRetryAt: MANUAL_REASONS.has(out.reason) ? null : laterOf(hour, nextRetryAt ?? hour) };
    return out;
  };
  // error 事件、认证类和其他未知暂停：整轮作废（不推进检查点、不推送），至少停一小时，保留更长的冷却。
  if (errored) return unknownStop(p && !BUDGET_REASONS.has(p.reason) && !KEEP_PARTIAL_PAUSES.has(p.reason) ? p.reason : errored, p?.nextRetryAt ?? null);
  if (p && !BUDGET_REASONS.has(p.reason) && !KEEP_PARTIAL_PAUSES.has(p.reason)) return unknownStop(p.reason, p.nextRetryAt);
  if (p && KEEP_PARTIAL_PAUSES.has(p.reason)) {
    // 限流：已校验推文保留，按 bridge 给的到期时间停（bridge 自己也写冷却文件）。
    out.reason = p.reason;
    out.pause = { reason: p.reason, nextRetryAt: p.nextRetryAt ?? later(LA_CYCLE_DEFAULTS.unknownStopMs) };
  } else if (p) {
    out.reason = p.reason;
  }
  // 推文都上送（与香港自有读者一致）；未收到 account_complete 的作者也记一条未完成覆盖，香港据此校验窗口。
  for (const account of task.accounts) {
    if (!done.has(account.username) && [...tweets.values()].some(t => t.account.username === account.username)) {
      done.set(account.username, { username: account.username, userId: account.userId!, fromAt: account.fromAt, throughAt: account.throughAt, complete: false, replyCoverageComplete: false });
    }
  }
  if (!out.reason && done.size < task.accounts.length) out.reason = "account_missing_completion";
  out.coverage = [...done.values()];
  out.tweets = [...tweets.values()];
  out.discard = false;
  return out;
}
