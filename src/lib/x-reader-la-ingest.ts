// 香港：洛杉矶 X 读取器签名推送的收件与入库（默认关闭）。
//
// 开关：Web 槽位的 systemd drop-in 设 X_READER_LA_INGEST_ENABLED=true，并用 LoadCredential 把密钥文件交给这两个
// Web 进程（$CREDENTIALS_DIRECTORY/x-reader-la-push-key，≥32 字符）。密钥不放共享 .env.local，环境变量里的
// X_READER_LA_PUSH_SECRET 一律不用。缺任一项接口回 503，不读正文、不打开数据库、不建表 —— 与未接入时完全一致。
// 检查顺序（拒收的请求不开库）：开关/密钥 → 签名头齐全且时间戳在 ±5 分钟内 → 声明长度 ≤1 MiB → 流式读原始字节
// 硬上限 1 MiB → 对原始字节验 HMAC → 读完正文后按当前时间再核一次 ±5 分钟 → 严格 UTF-8 解码 → JSON 与字段白名单、
// 嵌套对象只从已验证字段重建（纯函数，不开库）→ 开库 → 事务内：nonce 未用过 → batchId 幂等 → 已有推文作者核对 → 入库。
// 入库：只写推文与观测（不新增、不启用、不改写作者行），只写已关注且启用的作者；同一推文 ID 已属于别的作者时
// 该条不写、计入冲突。按 x_feed.id 与自有读者、985 合并，保留首次入库时间与首采来源，观测来源记为 owned-reader-la。
// 不推进香港自有读者的覆盖/检查点，不影响 readiness。
// 收件表 x_reader_la_inbox、nonce 表与状态行在第一次通过全部校验的推送时建立（CREATE IF NOT EXISTS，不改已有表）。
// 回退：先去掉 Web 槽位 drop-in 并重启/切换 Web，确认接口 503、健康卡片消失，再撤密钥；需要时一个事务里
// DROP 三张 x_reader_la_* 表（docs/x-reader-la-design.md）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TwitterFeedItem, TwitterMediaItem, TwitterQuotedTweet } from "./6551-twitter.ts";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { validateXOwnedReaderEvent, type XOwnedReaderTask } from "./x-owned-reader-protocol.ts";
import { safeXOwnedReason } from "./x-owned-reader-reasons.ts";
import { upsertXPipelineFeedOnly } from "./x-pipeline-store.ts";
import { LA_LOCAL_REASONS } from "./x-reader-la-cycle.ts";
import { mutualBackupConfig, observeLaStatus } from "./x-mutual-backup.ts";
import { LA_HEADERS, LA_LIMITS, laSecret, sha256Hex, verifyLaSignature, type LaPayload, type LaStatus } from "./x-reader-la-push.ts";

export { LA_HEADERS };
export const LA_QUERY_LABEL = "owned-reader / la";
export const LA_TABLES = ["x_reader_la_inbox", "x_reader_la_nonces", "x_reader_la_status"] as const;
export const LA_CREDENTIAL_NAME = "x-reader-la-push-key";
const INBOX_RETENTION_MS = 14 * 24 * 3600_000;

type Env = Record<string, string | undefined>;
/**
 * 开关在环境里，密钥只从 systemd 凭据目录读（只有装了 drop-in 的两个 Web 槽位有）。
 * envSecretPresent：有人把密钥放进了环境（例如共享 .env.local），健康页会提示移除；代码不会使用它。
 */
export function laIngestConfig(env: Env = process.env, readSecret: (path: string) => string = path => readFileSync(path, "utf8")) {
  const flag = ["1", "true", "yes", "on"].includes(env.X_READER_LA_INGEST_ENABLED?.trim().toLowerCase() ?? "");
  let secret: string | null = null;
  if (flag && env.CREDENTIALS_DIRECTORY?.startsWith("/")) {
    try { secret = laSecret(readSecret(join(env.CREDENTIALS_DIRECTORY, LA_CREDENTIAL_NAME))); } catch { secret = null; }
  }
  const node = env.X_READER_LA_NODE?.trim() || "la-1";
  return { enabled: flag && !!secret, flag, secret, node, envSecretPresent: !!env.X_READER_LA_PUSH_SECRET };
}

export type LaCheck = { ok: true } | { ok: false; status: 401 | 413 | 503; reason: string };

export function precheckLaPush(input: { enabled: boolean; secret: string | null; timestamp: string | null; nonce: string | null; signature: string | null; contentLength: string | null; nowMs: number }): LaCheck {
  if (!input.enabled || !input.secret) return { ok: false, status: 503, reason: "ingest disabled" };
  if (!input.signature || !/^v1=[0-9a-f]{64}$/.test(input.signature.trim()) || !input.timestamp || !/^\d{12,14}$/.test(input.timestamp) ||
    !input.nonce || !/^[0-9a-f]{32}$/.test(input.nonce)) return { ok: false, status: 401, reason: "missing signature" };
  if (Math.abs(input.nowMs - Number(input.timestamp)) > LA_LIMITS.maxSkewMs) return { ok: false, status: 401, reason: "stale timestamp" };
  if (input.contentLength !== null && (!/^\d+$/.test(input.contentLength) || Number(input.contentLength) > LA_LIMITS.maxBytes)) return { ok: false, status: 413, reason: "too large" };
  return { ok: true };
}

export function ensureLaTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS x_reader_la_inbox (batch_id TEXT PRIMARY KEY, node TEXT NOT NULL, digest TEXT NOT NULL, run_id TEXT,
      generated_at TEXT NOT NULL, received_at TEXT NOT NULL, bytes INTEGER NOT NULL, tweets INTEGER NOT NULL, applied INTEGER NOT NULL,
      skipped INTEGER NOT NULL, conflicts INTEGER NOT NULL, conflict_ids_json TEXT NOT NULL, coverage_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS x_reader_la_inbox_received ON x_reader_la_inbox(received_at);
    CREATE TABLE IF NOT EXISTS x_reader_la_nonces (nonce TEXT PRIMARY KEY, seen_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS x_reader_la_status (node TEXT PRIMARY KEY, status_json TEXT NOT NULL, generated_at TEXT NOT NULL, received_at TEXT NOT NULL);`);
}

const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isIso = (v: unknown): v is string => typeof v === "string" && utc.test(v) && Number.isFinite(Date.parse(v));
const isId = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v) && BigInt(v) <= BigInt("18446744073709551615");
const exactKeys = (v: unknown, keys: string[], optional: string[] = []) => !!v && typeof v === "object" && !Array.isArray(v) &&
  keys.every(k => Object.hasOwn(v as object, k)) && Object.keys(v).every(k => keys.includes(k) || optional.includes(k));
const smallInt = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
const localReasons = new Set<string>(LA_LOCAL_REASONS);
const knownReason = (v: unknown) => typeof v === "string" && (safeXOwnedReason(v, "") === v || localReasons.has(v));
const httpsUrl = (v: unknown) => typeof v === "string" && v.length <= 4096 && URL.parse(v)?.protocol === "https:";

function statusProblem(s: unknown): string | null {
  if (!exactKeys(s, ["lastReadAt", "lastReason", "requests", "pause", "outboxDepth", "intervalMs", "authors"])) return "bad status";
  const st = s as LaStatus;
  if (!(st.lastReadAt === null || isIso(st.lastReadAt))) return "bad status";
  if (!(st.lastReason === null || knownReason(st.lastReason))) return "bad status";
  if (!(st.requests === null || smallInt(st.requests)) || !smallInt(st.outboxDepth) || !smallInt(st.intervalMs)) return "bad status";
  if (!Array.isArray(st.authors) || st.authors.length > 100 || st.authors.some(a => normalizeXOwnedUsername(a) !== a) || new Set(st.authors).size !== st.authors.length) return "bad status";
  if (st.pause !== null) {
    if (!exactKeys(st.pause, ["reason", "nextRetryAt", "since"])) return "bad status";
    if (!knownReason(st.pause.reason) || !(st.pause.nextRetryAt === null || isIso(st.pause.nextRetryAt)) || !isIso(st.pause.since)) return "bad status";
  }
  return null;
}

// ── LA 入口专用的字段值校验（只在这里收紧，不改香港自有读者共用的 v1 校验器） ──
const str = (v: unknown, max: number, min = 0): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const dim = (v: unknown) => v === null || (Number.isSafeInteger(v) && Number(v) >= 0);
const MEDIA_KINDS = new Set(["image", "video", "gif"]);
const EVENT_TYPES = new Set(["NEW_TWEET", "NEW_TWEET_REPLY", "NEW_TWEET_QUOTE", "tweet", "reply", "quote"]);

/** 媒体项：kind 必须是枚举字符串（不接受数组等会被字符串化的值），URL 必须是 https，尺寸为 null 或非负整数。 */
function mediaProblem(list: unknown): boolean {
  if (!Array.isArray(list) || list.length > 20) return true;
  return list.some(m => !exactKeys(m, ["kind", "mimeType", "label", "previewUrl", "width", "height"], ["playbackUrl"]) ||
    typeof m.kind !== "string" || !MEDIA_KINDS.has(m.kind) || !str(m.mimeType, 128, 1) || !str(m.label, 4096) || !httpsUrl(m.previewUrl) ||
    !dim(m.width) || !dim(m.height) || (m.playbackUrl !== undefined && !httpsUrl(m.playbackUrl)));
}

function quoteProblem(q: unknown): boolean {
  if (q === null) return false;
  if (!exactKeys(q, ["id", "text", "createdAt", "username", "displayName", "profileUrl", "userAvatar", "tweetUrl", "media"],
    ["translation", "relation", "contentSource", "contentComplete", "contentVersion"])) return true;
  const r = q as Record<string, unknown>;
  return !isId(r.id) || !str(r.text, 200_000) || !isIso(r.createdAt) || typeof r.username !== "string" || !normalizeXOwnedUsername(r.username) ||
    !str(r.displayName, 1024) || !str(r.profileUrl, 4096, 1) || !str(r.userAvatar, 4096) || !str(r.tweetUrl, 4096, 1) || mediaProblem(r.media) ||
    !(r.translation === undefined || r.translation === null) ||
    !(r.relation === undefined || r.relation === "quote" || r.relation === "reply") ||
    !(r.contentSource === undefined || r.contentSource === "owned-reader") ||
    !(r.contentComplete === undefined || typeof r.contentComplete === "boolean") ||
    !(r.contentVersion === undefined || str(r.contentVersion, 64, 1));
}

/** 证据：枚举、类型、长度与关联约束（TweetDetail 才有 requestedTweetId/sourceEntryId，且必须指向本条）。 */
function evidenceProblem(e: Record<string, unknown>, tweetId: unknown, userId: unknown): boolean {
  if (!str(e.entryId, 256, 1) || (e.entryType !== "TimelineTimelineItem" && e.entryType !== "TimelineTimelineModule") ||
    (e.selection !== "standalone" && e.selection !== "focal") || typeof e.tweetId !== "string" || e.tweetId !== tweetId ||
    typeof e.userId !== "string" || e.userId !== userId || typeof e.pinned !== "boolean") return true;
  const detail = e.requestKind !== undefined;
  if (detail && (e.requestKind !== "TweetDetail" || typeof e.requestedTweetId !== "string" || e.requestedTweetId !== tweetId)) return true;
  if (!detail && (e.requestedTweetId !== undefined || e.sourceEntryId !== undefined)) return true;
  return e.sourceEntryId !== undefined && !str(e.sourceEntryId, 256, 1);
}

/** 推文各字段的值类型（键名白名单已在调用前检查）。 */
function tweetValueProblem(t: { account: Record<string, unknown>; feedItem: Record<string, unknown>; evidence: Record<string, unknown> }): boolean {
  const f = t.feedItem;
  if (typeof t.account.username !== "string" || typeof t.account.userId !== "string") return true;
  if (!isId(f.id) || !str(f.text, 200_000) || !isIso(f.createdAt) || typeof f.username !== "string" || !str(f.displayName, 1024) ||
    !str(f.profileUrl, 4096, 1) || !str(f.userAvatar, 4096) || !str(f.tweetUrl, 4096, 1) ||
    !Array.isArray(f.hashtags) || f.hashtags.length > 100 || f.hashtags.some(h => !str(h, 280)) ||
    [f.likes, f.retweets, f.replies, f.quotes, f.views].some(n => !Number.isSafeInteger(n) || Number(n) < 0) ||
    mediaProblem(f.media) || quoteProblem(f.quotedTweet) ||
    f.origin !== "watch" || f.queryLabel !== "owned-reader / full" || f.contentSource !== "owned-reader" || f.contentComplete !== true ||
    !(f.translation === undefined || f.translation === null) ||
    !(f.eventType === undefined || (typeof f.eventType === "string" && EVENT_TYPES.has(f.eventType))) ||
    !(f.contentVersion === undefined || str(f.contentVersion, 64, 1)) ||
    !(f.userId === undefined || (typeof f.userId === "string" && f.userId === t.account.userId))) return true;
  return evidenceProblem(t.evidence, f.id, t.account.userId);
}

/** 媒体项只保留读者协议校验过的字段（值已由 mediaProblem 检查）。 */
function rebuildMedia(list: unknown): TwitterMediaItem[] {
  return (list as Record<string, unknown>[]).map(m => ({
    kind: m.kind as TwitterMediaItem["kind"], mimeType: m.mimeType as string, label: m.label as string, previewUrl: m.previewUrl as string,
    width: m.width as number | null, height: m.height as number | null, ...(m.playbackUrl === undefined ? {} : { playbackUrl: m.playbackUrl as string }),
  }));
}

function rebuildQuote(q: unknown): TwitterQuotedTweet | null {
  if (q === null) return null;
  const quoteKeys = ["id", "text", "createdAt", "username", "displayName", "profileUrl", "userAvatar", "tweetUrl", "media"];
  if (!exactKeys(q, quoteKeys, ["translation", "relation", "contentSource", "contentComplete", "contentVersion"])) throw new Error("bad quote");
  const r = q as Record<string, unknown>;
  if (r.translation !== undefined && r.translation !== null) throw new Error("bad quote");
  return {
    id: String(r.id), text: String(r.text), createdAt: String(r.createdAt), username: String(r.username), displayName: String(r.displayName),
    profileUrl: String(r.profileUrl), userAvatar: String(r.userAvatar), tweetUrl: String(r.tweetUrl), media: rebuildMedia(r.media), translation: null,
    ...(r.relation === undefined ? {} : { relation: r.relation as "quote" | "reply" }),
    ...(r.contentSource === undefined ? {} : { contentSource: String(r.contentSource) }),
    ...(r.contentComplete === undefined ? {} : { contentComplete: r.contentComplete as boolean }),
    ...(r.contentVersion === undefined ? {} : { contentVersion: String(r.contentVersion) }),
  };
}

const FEED_KEYS = ["id", "text", "createdAt", "username", "displayName", "profileUrl", "userAvatar", "tweetUrl", "hashtags", "likes", "retweets", "replies",
  "quotes", "views", "media", "quotedTweet", "origin", "queryLabel", "contentSource", "contentComplete"];
const FEED_OPTIONAL = ["translation", "eventType", "contentVersion", "userId"];
const EVIDENCE_KEYS = ["entryId", "entryType", "selection", "tweetId", "userId", "pinned"];
const EVIDENCE_OPTIONAL = ["requestKind", "requestedTweetId", "sourceEntryId"];

export type LaParsed = { payload: LaPayload; feed: { username: string; item: TwitterFeedItem }[] };

/**
 * 纯函数（不开库）：结构白名单，逐条推文复用自有读者 v1 校验器，再从已验证字段重建 feedItem 与嵌套对象（media、
 * quotedTweet），任何未知字段整批拒收。窗口作者必须与自报名单一致、推文作者必须在本批窗口内。
 */
export function parseLaPayload(body: string, expectedNode: string, nowMs: number): { ok: true; value: LaParsed } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(body); } catch { return { ok: false, error: "invalid json" }; }
  if (!exactKeys(raw, ["kind", "version", "node", "batchId", "runId", "generatedAt", "accounts", "tweets", "status"])) return { ok: false, error: "bad payload" };
  const p = raw as LaPayload;
  if (p.kind !== "x-reader-la" || p.version !== 1) return { ok: false, error: "bad payload" };
  if (p.node !== expectedNode) return { ok: false, error: "unknown node" };
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (typeof p.batchId !== "string" || !uuid.test(p.batchId) || !(p.runId === null || (typeof p.runId === "string" && uuid.test(p.runId)))) return { ok: false, error: "bad payload" };
  if (!isIso(p.generatedAt) || Date.parse(p.generatedAt) > nowMs + LA_LIMITS.maxSkewMs) return { ok: false, error: "bad payload" };
  if (Date.parse(p.generatedAt) < nowMs - LA_LIMITS.maxBatchAgeMs) return { ok: false, error: "batch_expired" };
  if (!Array.isArray(p.accounts) || !Array.isArray(p.tweets) || p.accounts.length > LA_LIMITS.maxAccounts || p.tweets.length > LA_LIMITS.maxTweets) return { ok: false, error: "bad payload" };
  if ((p.accounts.length || p.tweets.length) && p.runId === null) return { ok: false, error: "bad payload" };
  const statusError = statusProblem(p.status);
  if (statusError) return { ok: false, error: statusError };
  const declared = new Set(p.status.authors);
  const seen = new Set<string>();
  const accounts = [];
  for (const a of p.accounts) {
    if (!exactKeys(a, ["username", "userId", "fromAt", "throughAt", "complete", "replyCoverageComplete"])) return { ok: false, error: "bad account" };
    const name = normalizeXOwnedUsername(a.username);
    if (!name || name !== a.username || seen.has(name) || !declared.has(name) || !isId(a.userId) || !isIso(a.fromAt) || !isIso(a.throughAt) ||
      typeof a.complete !== "boolean" || typeof a.replyCoverageComplete !== "boolean") return { ok: false, error: "bad account" };
    const span = Date.parse(a.throughAt) - Date.parse(a.fromAt);
    if (span <= 0 || span > LA_LIMITS.maxWindowMs || Date.parse(a.throughAt) > nowMs + LA_LIMITS.maxSkewMs) return { ok: false, error: "bad account" };
    seen.add(name);
    accounts.push({ username: name, userId: a.userId, fromAt: a.fromAt, throughAt: a.throughAt, complete: a.complete, replyCoverageComplete: a.replyCoverageComplete });
  }
  const runId = p.runId ?? "";
  const task: XOwnedReaderTask = { version: 1, runId, sessionDbPath: "", cooldownFilePath: "", maxRequests: 80, deadlineMs: 180_000, minIntervalMs: 2000, maxPages: 5,
    accounts: accounts.map(a => ({ username: a.username, userId: a.userId, fromAt: a.fromAt, throughAt: a.throughAt })) };
  const feed: LaParsed["feed"] = [];
  const ids = new Set<string>();
  try {
    for (const t of p.tweets) {
      if (!exactKeys(t, ["account", "feedItem", "evidence"]) || !exactKeys(t.account, ["username", "userId"]) ||
        !exactKeys(t.feedItem, FEED_KEYS, FEED_OPTIONAL) || !exactKeys(t.evidence, EVIDENCE_KEYS, EVIDENCE_OPTIONAL)) return { ok: false, error: "bad tweet" };
      if (tweetValueProblem(t as unknown as Parameters<typeof tweetValueProblem>[0])) return { ok: false, error: "bad tweet" };
      const event = validateXOwnedReaderEvent({ version: 1, runId, type: "tweet", account: t.account, feedItem: t.feedItem, evidence: t.evidence }, task);
      const v = event.feedItem!;
      if (ids.has(v.id)) return { ok: false, error: "bad tweet" };
      ids.add(v.id);
      const item: TwitterFeedItem = {
        id: v.id, text: v.text, createdAt: v.createdAt, username: v.username, displayName: v.displayName, profileUrl: v.profileUrl, userAvatar: v.userAvatar,
        tweetUrl: v.tweetUrl, hashtags: [...v.hashtags], likes: v.likes, retweets: v.retweets, replies: v.replies, quotes: v.quotes, views: v.views,
        media: rebuildMedia(v.media), quotedTweet: rebuildQuote(v.quotedTweet), origin: "watch", queryLabel: LA_QUERY_LABEL, translation: null,
        contentSource: "owned-reader", contentComplete: true,
        ...(v.eventType === undefined ? {} : { eventType: v.eventType }), ...(v.contentVersion === undefined ? {} : { contentVersion: v.contentVersion }),
      };
      feed.push({ username: event.account!.username, item });
    }
  } catch {
    return { ok: false, error: "bad tweet" };
  }
  return { ok: true, value: { payload: { ...p, accounts }, feed } };
}

export type LaIngestOutcome = { status: 200 | 400 | 401 | 409; body: { ok: boolean; batchId?: string; duplicate?: boolean; applied?: number; skipped?: number; conflicts?: number; error?: string } };

/**
 * 已通过全部纯校验的批次，在一个 BEGIN IMMEDIATE 事务里：消费 nonce（重放 → 401）、batchId 幂等（同号同摘要 →
 * duplicate，同号异文 → 409）、核对已有推文的作者、逐条写推文与观测、写收件行与状态。写入异常整体回滚并抛出。
 */
export function applyParsedLaIngest(db: DatabaseSync, parsed: LaParsed, input: { digest: string; bytes: number; nonce: string; nowMs: number; observe?: boolean }): LaIngestOutcome {
  const { payload, feed } = parsed;
  const receivedAt = new Date(input.nowMs).toISOString();
  ensureLaTables(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM x_reader_la_nonces WHERE seen_ms < ?").run(input.nowMs - 3 * LA_LIMITS.maxSkewMs);
    if (db.prepare("SELECT 1 FROM x_reader_la_nonces WHERE nonce = ?").get(input.nonce)) {
      db.exec("ROLLBACK");
      return { status: 401, body: { ok: false, error: "replayed nonce" } };
    }
    db.prepare("INSERT INTO x_reader_la_nonces (nonce, seen_ms) VALUES (?, ?)").run(input.nonce, input.nowMs);
    const prior = db.prepare("SELECT digest, applied, skipped, conflicts FROM x_reader_la_inbox WHERE batch_id = ?").get(payload.batchId) as { digest: string; applied: number; skipped: number; conflicts: number } | undefined;
    if (prior) {
      db.exec("COMMIT");
      if (prior.digest !== input.digest) return { status: 409, body: { ok: false, batchId: payload.batchId, error: "batch conflict" } };
      return { status: 200, body: { ok: true, batchId: payload.batchId, duplicate: true, applied: Number(prior.applied), skipped: Number(prior.skipped), conflicts: Number(prior.conflicts) } };
    }
    const tracked = db.prepare("SELECT enabled FROM x_accounts WHERE username_key = ?");
    const owner = db.prepare("SELECT lower(username) AS u FROM x_feed WHERE id = ?");
    let applied = 0;
    let skipped = 0;
    const conflictIds: string[] = [];
    for (const { username, item } of feed) {
      // 只写已关注且启用的作者：不借推送新增或重新启用账号。
      const row = tracked.get(username) as { enabled: number } | undefined;
      if (!row || Number(row.enabled) !== 1) { skipped++; continue; }
      // 已有同 ID 推文属于别的作者：不改写历史归属，该条隔离计数。
      const existing = owner.get(item.id) as { u: string } | undefined;
      if (existing && existing.u.replace(/^@+/, "") !== username) { conflictIds.push(item.id); continue; }
      upsertXPipelineFeedOnly({
        eventType: item.eventType || (item.quotedTweet?.relation === "reply" ? "NEW_TWEET_REPLY" : item.quotedTweet ? "NEW_TWEET_QUOTE" : "NEW_TWEET"),
        account: username, displayName: item.displayName, createdAt: item.createdAt, profileUrl: item.profileUrl, remark: "owned-reader", feedItem: item,
      }, db);
      applied++;
    }
    db.prepare(`INSERT INTO x_reader_la_inbox (batch_id, node, digest, run_id, generated_at, received_at, bytes, tweets, applied, skipped, conflicts, conflict_ids_json, coverage_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(payload.batchId, payload.node, input.digest, payload.runId, payload.generatedAt, receivedAt,
      input.bytes, payload.tweets.length, applied, skipped, conflictIds.length, JSON.stringify(conflictIds), JSON.stringify(payload.accounts));
    const last = db.prepare("SELECT generated_at FROM x_reader_la_status WHERE node = ?").get(payload.node) as { generated_at: string } | undefined;
    // 乱序到达的旧批次不覆盖较新的状态。
    if (!last || Date.parse(last.generated_at) <= Date.parse(payload.generatedAt)) {
      db.prepare("INSERT OR REPLACE INTO x_reader_la_status (node, status_json, generated_at, received_at) VALUES (?,?,?,?)")
        .run(payload.node, JSON.stringify(payload.status), payload.generatedAt, receivedAt);
      // PM #98（只在 X_MUTUAL_BACKUP_ENABLED 时）：记下洛杉矶每轮成败，供香港判断是否顶洛杉矶、何时交还。
      if (input.observe) observeLaStatus(db, payload.node, payload.status, payload.generatedAt, input.nowMs);
    } else {
      db.prepare("UPDATE x_reader_la_status SET received_at = ? WHERE node = ?").run(receivedAt, payload.node);
    }
    db.prepare("DELETE FROM x_reader_la_inbox WHERE received_at < ?").run(new Date(input.nowMs - INBOX_RETENTION_MS).toISOString());
    db.exec("COMMIT");
    return { status: 200, body: { ok: true, batchId: payload.batchId, applied, skipped, conflicts: conflictIds.length } };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already closed */ }
    throw error;
  }
}

/** 已持有正文的调用方（测试、工具）：先纯校验，坏包不建表。 */
export function applyLaIngest(db: DatabaseSync, input: { body: string; nonce: string; node: string; nowMs: number }): LaIngestOutcome {
  const parsed = parseLaPayload(input.body, input.node, input.nowMs);
  if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
  return applyParsedLaIngest(db, parsed.value, { digest: sha256Hex(input.body), bytes: Buffer.byteLength(input.body), nonce: input.nonce, nowMs: input.nowMs });
}

async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer | null> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** 接口主体（路由只做包装；测试注入 env、时钟、凭据读取和数据库）。拒收的请求一律不调用 openDb。 */
export async function handleLaIngest(request: Request, options: { env?: Env; nowMs?: () => number; openDb: () => DatabaseSync; readSecret?: (path: string) => string }): Promise<{ status: number; body: Record<string, unknown> }> {
  const config = laIngestConfig(options.env ?? process.env, options.readSecret);
  const now = options.nowMs ?? Date.now;
  const timestamp = request.headers.get(LA_HEADERS.timestamp);
  const nonce = request.headers.get(LA_HEADERS.nonce);
  const signature = request.headers.get(LA_HEADERS.signature);
  const pre = precheckLaPush({ ...config, timestamp, nonce, signature, contentLength: request.headers.get("content-length"), nowMs: now() });
  if (!pre.ok) {
    await request.body?.cancel().catch(() => undefined);
    return { status: pre.status, body: { ok: false, error: pre.reason } };
  }
  const bytes = await readLimited(request.body, LA_LIMITS.maxBytes);
  if (bytes === null) return { status: 413, body: { ok: false, error: "too large" } };
  if (!verifyLaSignature(config.secret!, timestamp!, nonce!, bytes, signature!)) return { status: 401, body: { ok: false, error: "bad signature" } };
  // 读正文可能很慢：进库前按当前时间再核一次时间窗。
  const nowMs = now();
  if (Math.abs(nowMs - Number(timestamp)) > LA_LIMITS.maxSkewMs) return { status: 401, body: { ok: false, error: "stale timestamp" } };
  let body: string;
  try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { status: 400, body: { ok: false, error: "invalid utf-8" } }; }
  const parsed = parseLaPayload(body, config.node, nowMs);
  if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
  try {
    return applyParsedLaIngest(options.openDb(), parsed.value, { digest: sha256Hex(bytes), bytes: bytes.length, nonce: nonce!, nowMs,
      observe: mutualBackupConfig(options.env ?? process.env).enabled });
  } catch {
    return { status: 500, body: { ok: false, error: "store failed" } };
  }
}

export type LaHealthView = {
  node: string; receivedAt: string | null; status: LaStatus | null; batches24h: number; tweets24h: number; skipped24h: number; conflicts24h: number;
};

/** 健康页数据：表不存在（从未收到过）时返回 receivedAt=null。只读。 */
export function readLaHealth(db: DatabaseSync, node: string, nowMs: number): LaHealthView {
  const view: LaHealthView = { node, receivedAt: null, status: null, batches24h: 0, tweets24h: 0, skipped24h: 0, conflicts24h: 0 };
  const n = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (${LA_TABLES.map(() => "?").join(",")})`).get(...LA_TABLES) as { n: number };
  if (Number(n.n) !== LA_TABLES.length) return view;
  const row = db.prepare("SELECT status_json, received_at FROM x_reader_la_status WHERE node = ?").get(node) as { status_json: string; received_at: string } | undefined;
  if (row) { view.receivedAt = row.received_at; view.status = JSON.parse(row.status_json) as LaStatus; }
  const since = new Date(nowMs - 24 * 3600_000).toISOString();
  const agg = db.prepare("SELECT COUNT(*) AS b, COALESCE(SUM(applied),0) AS t, COALESCE(SUM(skipped),0) AS s, COALESCE(SUM(conflicts),0) AS c FROM x_reader_la_inbox WHERE node = ? AND received_at >= ? AND tweets > 0")
    .get(node, since) as { b: number; t: number; s: number; c: number };
  view.batches24h = Number(agg.b); view.tweets24h = Number(agg.t); view.skipped24h = Number(agg.s); view.conflicts24h = Number(agg.c);
  return view;
}
