// PM #98 洛杉矶顶香港：备用名单解析、顶班阶段（加量 / 退回）与每轮作者挑选。纯函数，不碰文件系统和网络。
//
// - 备用名单（用户名 + 用户 ID）只写在 root 持有的 cycle.json 的 `backup` 里；香港只回答要不要顶班，不能指定作者。
// - 阶段：1 = 低用量（先读重点作者，再用剩余请求读自己的作者，整轮 ≤40 次请求）；2 = 全量（≤40 位、≤80 次）。
//   第 1 阶段一轮正常 → 下一轮升到 2；限流或任何异常 → 退回 1（限流本身照旧停到 bridge 给的到期时间）。
// - 交还：香港明确回答「不需要」即结束（香港只在自己连续成功 2 轮后才这么答）。查询失败或回答无效只影响本轮
//   （本轮只读自己的作者），顶班阶段保留；超过 2 小时没有再收到「需要」才作废，下次重新从第 1 阶段开始。
// - 全量阶段按活跃度分两档：6 小时内读到过新帖的作者每轮读，其余隔一轮读；没读过的先读。重点作者排在最前。
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import type { LaTakeoverReason, LaTakeoverResult } from "./x-reader-la-push.ts";

export const LA_BACKUP = {
  rampMaxRequests: 40,
  fullMaxRequests: 80,
  fullMaxAuthors: 40,
  /** 备用名单上限（香港现在 42 位）；与自己的作者合计不超过 100（香港状态校验的上限）。 */
  maxBackupAuthors: 60,
  maxPriority: 10,
  /** 超过这么久没再收到「需要」，顶班阶段作废。 */
  episodeExpiryMs: 2 * 3600_000,
  /** 6 小时内读到过新帖算发帖多，每轮读；否则隔一轮读。 */
  activeWithinMs: 6 * 3600_000,
  /** 顶班作者的窗口最早从本次顶班开始前 2 小时算起，不去补香港自己能回补的更早时段。 */
  lookbackBeforeEpisodeMs: 2 * 3600_000,
} as const;

export type LaBackupAuthor = { username: string; userId: string };
export type LaBackupConfig = { enabled: boolean; authors: LaBackupAuthor[]; priority: string[] };
export type LaBackupEpisode = { since: string; level: 1 | 2; lastNeededAt: string; reason: LaTakeoverReason };
export type LaBackupState = {
  episode: LaBackupEpisode | null;
  lastQuery: { at: string; result: LaTakeoverResult["result"]; reason: string } | null;
  /** 每位作者：最近读到的帖子时间、最近一次完整检查时间（用于两档活跃度）。 */
  activity: Record<string, { latestTweetAt: string | null; lastCheckAt: string | null }>;
};
export const emptyLaBackupState = (): LaBackupState => ({ episode: null, lastQuery: null, activity: {} });

function fail(): never { throw new Error("configuration_invalid"); }

/** cycle.json 的 `backup`：缺省为 null（与没有这项功能时完全一致）。名单不能与自己的作者重叠。 */
export function parseLaBackupConfig(raw: unknown, own: { username: string; userId: string }[]): LaBackupConfig | null {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail();
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some(key => !["enabled", "authors", "priority"].includes(key))) fail();
  if (r.enabled !== undefined && typeof r.enabled !== "boolean") fail();
  if (!Array.isArray(r.authors ?? []) || !Array.isArray(r.priority ?? [])) fail();
  const ownNames = new Set(own.map(a => a.username));
  const ownIds = new Set(own.map(a => a.userId));
  const names = new Set<string>();
  const ids = new Set<string>();
  const authors = ((r.authors ?? []) as unknown[]).map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail();
    const a = item as Record<string, unknown>;
    const username = normalizeXOwnedUsername(a.username);
    const userId = a.userId;
    if (!username || typeof userId !== "string" || !/^[1-9]\d{0,19}$/.test(userId) || Object.keys(a).some(k => k !== "username" && k !== "userId")) fail();
    if (names.has(username) || ids.has(userId) || ownNames.has(username) || ownIds.has(userId)) fail();
    names.add(username); ids.add(userId);
    return { username, userId };
  });
  if (authors.length > LA_BACKUP.maxBackupAuthors || authors.length + own.length > 100) fail();
  const priority = ((r.priority ?? []) as unknown[]).map(name => {
    const username = normalizeXOwnedUsername(name);
    if (!username || !names.has(username)) fail();
    return username;
  });
  if (priority.length > LA_BACKUP.maxPriority || new Set(priority).size !== priority.length) fail();
  const enabled = r.enabled === true;
  if (enabled && !authors.length) fail();
  return { enabled, authors, priority };
}

/** 按本轮查询结果更新顶班阶段，返回本轮是否顶班。 */
export function applyLaTakeoverAnswer(state: LaBackupState, answer: LaTakeoverResult, nowMs: number): { cover: boolean; level: 1 | 2 | 0; ended: boolean; started: boolean } {
  const at = new Date(nowMs).toISOString();
  state.lastQuery = { at, result: answer.result, reason: answer.reason };
  const ep = state.episode;
  if (answer.result === "needed") {
    if (!ep) {
      state.episode = { since: at, level: 1, lastNeededAt: at, reason: answer.reason as LaTakeoverReason };
      return { cover: true, level: 1, ended: false, started: true };
    }
    ep.lastNeededAt = at;
    ep.reason = answer.reason as LaTakeoverReason;
    return { cover: true, level: ep.level, ended: false, started: false };
  }
  if (answer.result === "not_needed") {
    state.episode = null;
    return { cover: false, level: 0, ended: !!ep, started: false };
  }
  // 查询失败或回答无效：本轮按「不需要」处理；顶班阶段先保留，超过 2 小时没再收到「需要」才作废。
  if (ep && nowMs - Date.parse(ep.lastNeededAt) > LA_BACKUP.episodeExpiryMs) {
    state.episode = null;
    return { cover: false, level: 0, ended: true, started: false };
  }
  return { cover: false, level: 0, ended: false, started: false };
}

/** 一轮顶班读完后调整阶段：正常 → 升到 2；限流或异常 → 退回 1。 */
export function settleLaBackupLevel(state: LaBackupState, outcome: "ok" | "rate_limited" | "failed") {
  if (!state.episode) return;
  state.episode.level = outcome === "ok" ? 2 : 1;
}

/** 记录读到的作者活跃度（只记顶班轮里读过的作者）。 */
export function recordLaBackupActivity(state: LaBackupState, coverage: { username: string; complete: boolean; throughAt: string }[],
  tweets: { account: { username: string }; feedItem: Record<string, unknown> }[]) {
  for (const c of coverage) {
    const entry = state.activity[c.username] ?? { latestTweetAt: null, lastCheckAt: null };
    if (c.complete) entry.lastCheckAt = c.throughAt;
    for (const t of tweets) {
      if (t.account.username !== c.username) continue;
      const created = String(t.feedItem.createdAt ?? "");
      if (Number.isFinite(Date.parse(created)) && (!entry.latestTweetAt || Date.parse(created) > Date.parse(entry.latestTweetAt))) entry.latestTweetAt = created;
    }
    state.activity[c.username] = entry;
  }
}

type PlanAuthor = { username: string; userId: string; fromAt: string; throughAt: string };
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * 顶班轮的作者与窗口。
 * - 自己的作者窗口与平时一样（上次上界减 15 分钟，首轮回看 initialLookbackMs，最远 24 小时）。
 * - 顶班作者窗口从上次上界减 15 分钟起，但不早于本次顶班开始前 2 小时，最远 24 小时。
 */
export function planLaBackupRound(input: {
  own: LaBackupAuthor[]; ownPerRound: number; backup: LaBackupConfig; state: LaBackupState; checkpoints: Record<string, { throughAt: string }>;
  level: 1 | 2; nowMs: number; intervalMs: number; initialLookbackMs: number; overlapMs: number; maxLookbackMs: number;
}): { accounts: PlanAuthor[]; maxRequests: number; backupNames: string[] } {
  const { nowMs, checkpoints } = input;
  const throughAt = iso(nowMs);
  const episodeSince = Date.parse(input.state.episode?.since ?? "") || nowMs;
  const backupSet = new Set(input.backup.authors.map(a => a.username));
  const window = (author: LaBackupAuthor): PlanAuthor => {
    const last = Date.parse(checkpoints[author.username]?.throughAt ?? "");
    const isBackup = backupSet.has(author.username);
    const floor = isBackup ? episodeSince - LA_BACKUP.lookbackBeforeEpisodeMs : -Infinity;
    const wanted = Number.isFinite(last) ? Math.max(last - input.overlapMs, floor) : isBackup ? floor : nowMs - input.initialLookbackMs;
    const from = Math.max(wanted, nowMs - input.maxLookbackMs);
    return { username: author.username, userId: author.userId, fromAt: iso(Math.min(from, nowMs - 60_000)), throughAt };
  };
  const byCheckpoint = (a: LaBackupAuthor, b: LaBackupAuthor) =>
    (checkpoints[a.username]?.throughAt ?? "").localeCompare(checkpoints[b.username]?.throughAt ?? "") || a.username.localeCompare(b.username);
  const priority = input.backup.priority.map(name => input.backup.authors.find(a => a.username === name)!).filter(Boolean);
  const ownRound = [...input.own].sort(byCheckpoint).slice(0, input.ownPerRound);

  if (input.level === 1) {
    // 低用量档也守 40 位硬上限（重点作者在前），不依赖当前名单人数。
    const chosen = [...priority, ...ownRound].slice(0, LA_BACKUP.fullMaxAuthors);
    return { accounts: chosen.map(window), maxRequests: LA_BACKUP.rampMaxRequests, backupNames: chosen.filter(a => backupSet.has(a.username)).map(a => a.username) };
  }
  // 全量：发帖多的每轮读，少的隔一轮读（上一轮刚完整读过就跳过），没读过的先读；重点作者排最前，其余按检查点从旧到新。
  const due = (author: LaBackupAuthor) => {
    const a = input.state.activity[author.username];
    if (!a?.lastCheckAt) return true;
    const latest = Date.parse(a.latestTweetAt ?? "");
    if (Number.isFinite(latest) && nowMs - latest < LA_BACKUP.activeWithinMs) return true;
    return nowMs - Date.parse(a.lastCheckAt) >= 1.5 * input.intervalMs;
  };
  const prioritySet = new Set(priority.map(a => a.username));
  const rest = [...input.backup.authors.filter(a => !prioritySet.has(a.username)), ...input.own].filter(due).sort(byCheckpoint);
  const ordered = [...priority.filter(due), ...rest].slice(0, LA_BACKUP.fullMaxAuthors);
  return { accounts: ordered.map(window), maxRequests: LA_BACKUP.fullMaxRequests, backupNames: ordered.filter(a => backupSet.has(a.username)).map(a => a.username) };
}
