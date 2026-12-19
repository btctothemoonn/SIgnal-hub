// 洛杉矶 X 读取器：一轮定时采集（root 持有的 systemd timer 以 xreader-la 身份调起，默认关闭）。
//
// 一轮 = 开关检查 → 间隔检查 → 暂停/待推积压检查 → 无网络 doctor → 限额 read → 写入本地待推队列 → 签名推送。
// - 不重试读取、不换号：doctor 或 read 遇冷却、认证挑战、会话不可用即写入暂停并停在原地；冷却到期前、
//   认证类暂停在运维清除前，后续轮次都不读 X，只尝试把已有待推批次送出并上报状态。
// - 推送失败不会触发重读：批次先落盘到待推队列，再推送；香港不可用时留到下一轮。
// - 读取结果与香港自有读者一致：经 v1 校验的推文都上送（按推文 ID 在香港去重），只有 complete=true 的作者
//   推进本地检查点。超时、中断、协议错误、缺少终止事件时整轮作废，不推进任何检查点。
// 本模块不碰文件系统：状态、队列、bridge 和网络都由调用方注入（入口 scripts/x-reader-la-cycle.mjs）。
import { randomUUID } from "node:crypto";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { validateXOwnedReaderEvent, type XOwnedReaderTask, type XOwnedReaderEvent } from "./x-owned-reader-protocol.ts";
import { safeXOwnedReason } from "./x-owned-reader-reasons.ts";
import { buildLaBatches, deliverLaBody, laSecret, type LaCoverage, type LaPause, type LaPayload, type LaPushOutcome, type LaStatus, type LaTweet } from "./x-reader-la-push.ts";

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
} as const;

const HARD = { maxRequests: 80, maxPages: 5, deadlineMs: 180_000, authors: 40 } as const;
/** 运维清除前一直停着的原因：认证挑战、会话或 SDK 异常。 */
const MANUAL_REASONS = new Set(["login_or_access_challenge", "session_unavailable", "sdk_unavailable", "configuration_missing"]);
const BUDGET_REASONS = new Set(["request_budget_reached", "cycle_deadline_reached"]);

export type LaAuthor = { username: string; userId: string };
export type LaCycleConfig = {
  enabled: boolean; node: string; pushUrl: string; authors: LaAuthor[];
  intervalMs: number; maxRequests: number; maxPages: number; maxAuthorsPerRound: number;
  initialLookbackMs: number; sessionDbPath: string; cooldownFilePath: string;
};

function fail(): never { throw new Error("configuration_invalid"); }

/** 严格解析 root 持有的 /etc/x-reader-la-cycle/cycle.json。缺省 enabled=false；未知字段、越界值一律拒绝。 */
export function parseLaCycleConfig(raw: unknown): LaCycleConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail();
  const r = raw as Record<string, unknown>;
  const allowed = new Set(["enabled", "node", "pushUrl", "authors", "intervalMs", "maxRequests", "maxPages", "maxAuthorsPerRound", "initialLookbackMs", "sessionDbPath", "cooldownFilePath"]);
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
};
export const emptyLaState = (): LaState => ({ checkpoints: {}, pause: null, lastRunAt: null, lastReadAt: null, lastReason: null, lastRequests: null, lastPush: null });

/** 待推队列与状态的持久化（入口用文件实现，测试用内存实现）。list() 按入队先后返回。 */
export interface LaStore {
  load(): LaState;
  save(state: LaState): void;
  list(): { id: string; body: string }[];
  enqueue(id: string, body: string): void;
  remove(id: string): void;
  quarantine(id: string, reason: string): void;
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
  push: { delivered: number; quarantined: number; pending: number; stoppedBy: string | null; heartbeat: string | null };
};

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const activePause = (pause: LaPause | null, now: number) =>
  !!pause && (pause.nextRetryAt === null || !(Date.parse(pause.nextRetryAt) <= now));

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

export async function runLaCycle(input: {
  config: LaCycleConfig; store: LaStore; secret: string | null | undefined; bridge: LaBridge; fetchImpl: FetchLike;
  clock?: () => number; sleep?: (ms: number) => Promise<void>; newId?: () => string;
}): Promise<LaCycleResult> {
  const { config, store } = input;
  const clock = input.clock ?? Date.now;
  const result: LaCycleResult = { status: "disabled", reason: null, requests: null, tweets: 0, completedAuthors: [], incompleteAuthors: [], queued: 0, oversizeDropped: 0,
    push: { delivered: 0, quarantined: 0, pending: 0, stoppedBy: null, heartbeat: null } };
  // 关闭时什么都不碰：不读状态、不跑 bridge、不联网。
  if (!config.enabled) return result;
  const nowMs = clock();
  const state = store.load();
  if (state.lastRunAt && nowMs - Date.parse(state.lastRunAt) < LA_CYCLE_DEFAULTS.minIntervalMs - 30_000) {
    return { ...result, status: "not_due", reason: "not_due" };
  }
  state.lastRunAt = iso(nowMs);
  const secret = laSecret(input.secret);
  const queue = store.list();
  const outboxFull = queue.length >= LA_CYCLE_DEFAULTS.outboxMaxBatches ||
    queue.reduce((sum, item) => sum + Buffer.byteLength(item.body), 0) >= LA_CYCLE_DEFAULTS.outboxMaxBytes;

  const pauseFor = (reason: string, nextRetryAt: string | null) => {
    state.pause = { reason, nextRetryAt: MANUAL_REASONS.has(reason) ? null : nextRetryAt, since: iso(nowMs) };
  };
  if (state.pause && !activePause(state.pause, nowMs)) state.pause = null;

  let coverage: LaCoverage[] = [];
  let tweets: LaTweet[] = [];
  let runId: string | null = null;
  if (activePause(state.pause, nowMs)) {
    result.status = "paused"; result.reason = state.pause!.reason;
  } else if (outboxFull) {
    // 积压满了说明香港长期收不到：停读，先把旧批次送出去，避免丢数据或无限堆积。
    result.status = "paused"; result.reason = "outbox_full";
  } else if (!secret || !config.pushUrl || !config.sessionDbPath || !config.cooldownFilePath) {
    result.status = "paused"; result.reason = "configuration_missing";
    pauseFor("configuration_missing", null);
  } else if (!config.authors.length) {
    result.status = "no_authors"; result.reason = "no_authors";
  } else {
    const read = await readRound(config, state, nowMs, input.bridge, clock);
    result.requests = read.requests;
    result.reason = read.reason;
    runId = read.runId;
    if (read.pause) pauseFor(read.pause.reason, read.pause.nextRetryAt);
    if (read.discard) {
      result.status = "read_failed";
    } else {
      result.status = "read";
      coverage = read.coverage;
      tweets = read.tweets;
      result.tweets = tweets.length;
      for (const c of coverage) {
        if (c.complete) { state.checkpoints[c.username] = { throughAt: c.throughAt }; result.completedAuthors.push(c.username); }
        else result.incompleteAuthors.push(c.username);
      }
    }
    if (read.doctorPassed) { state.lastReadAt = iso(nowMs); }
    state.lastRequests = read.requests;
  }
  state.lastReason = result.reason;

  const status = (): LaStatus => ({
    lastReadAt: state.lastReadAt, lastReason: state.lastReason, requests: state.lastRequests, pause: state.pause,
    outboxDepth: store.list().length, intervalMs: config.intervalMs, authors: config.authors.map(a => a.username),
  });
  if (coverage.length) {
    const built = buildLaBatches({ node: config.node, runId, generatedAt: iso(nowMs), accounts: coverage, tweets, status: { ...status(), outboxDepth: queue.length }, newId: input.newId });
    result.oversizeDropped = built.oversizeDropped;
    // 先落盘再推进检查点：崩在中间最多重读一次，香港按推文 ID 去重。
    for (const batch of built.batches) store.enqueue(batch.batchId, JSON.stringify(batch));
    result.queued = built.batches.length;
  }
  store.save(state);

  if (secret && config.pushUrl) {
    const pushed = await pushOutbox({ store, secret, url: config.pushUrl, fetchImpl: input.fetchImpl, clock, sleep: input.sleep });
    result.push = { ...pushed, heartbeat: null };
    if (!pushed.stoppedBy && pushed.pending === 0 && result.queued === 0) {
      // 没有新批次时发一次状态心跳（不入队、不重试），让香港健康页看到冷却与最后一轮时间。
      const beat: LaPayload = { kind: "x-reader-la", version: 1, node: config.node, batchId: (input.newId ?? randomUUID)(), runId: null,
        generatedAt: iso(nowMs), accounts: [], tweets: [], status: status() };
      const sent = await deliverLaBody({ url: config.pushUrl, secret, body: JSON.stringify(beat), fetchImpl: input.fetchImpl, clock, sleep: input.sleep, attempts: 1 });
      result.push.heartbeat = sent.outcome.kind === "accepted" ? "sent" : sent.outcome.reason;
      if (sent.outcome.kind === "accepted") result.push.delivered++;
    }
    state.lastPush = { at: iso(clock()), result: result.push.stoppedBy ?? result.push.heartbeat ?? "ok", status: null, delivered: result.push.delivered, pending: result.push.pending };
    store.save(state);
  }
  return result;
}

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

async function readRound(config: LaCycleConfig, state: LaState, nowMs: number, bridge: LaBridge, clock: () => number): Promise<ReadOutcome> {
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
  const plan = planLaRound(config, state, nowMs);
  const task: XOwnedReaderTask = { ...base, runId: randomUUID(), maxRequests: config.maxRequests, deadlineMs: LA_CYCLE_DEFAULTS.deadlineMs, maxPages: config.maxPages,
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
  if (p && !BUDGET_REASONS.has(p.reason)) {
    out.reason = safeXOwnedReason(p.reason, "bridge_failed");
    // 限流按 bridge 给的到期时间（bridge 自己也写冷却文件）；认证挑战没有到期，等运维清除。
    out.pause = { reason: out.reason, nextRetryAt: p.nextRetryAt ?? (MANUAL_REASONS.has(out.reason) ? null : later(LA_CYCLE_DEFAULTS.unknownStopMs)) };
  } else if (errored) {
    out.reason = safeXOwnedReason(errored, "bridge_failed");
    out.pause = { reason: out.reason, nextRetryAt: later(LA_CYCLE_DEFAULTS.unknownStopMs) };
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
