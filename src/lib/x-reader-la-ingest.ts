// 香港：洛杉矶 X 读取器签名推送的收件与入库（默认关闭）。
//
// 开关：X_READER_LA_INGEST_ENABLED=true 且 X_READER_LA_PUSH_SECRET（≥32 字符，与链上推送密钥无关）都设置才收；
// 否则接口回 503，且不读正文、不打开数据库、不建表 —— 与未接入时完全一致。
// 检查顺序（便宜的在前，拒收的请求不读库）：开关/密钥 → 三个签名头齐全且时间戳在 ±5 分钟内 → 声明长度 ≤1 MiB →
// 流式读正文硬上限 1 MiB → HMAC → JSON 与字段白名单 → 事务内：nonce 未用过 → batchId 幂等 → 入库。
// 入库：只写已在关注列表且启用的作者；同一推文按 x_feed.id 与自有读者、985 合并，保留首次入库时间与首采来源，
// 观测来源记为 owned-reader-la。不推进香港自有读者的覆盖/检查点，不影响 readiness。
// 收件表 x_reader_la_inbox、nonce 表与状态行在第一次通过验签的推送时建立（CREATE IF NOT EXISTS，不改已有表）。
// 回退：关开关即 503；需要时在一个事务里 DROP 三张 x_reader_la_* 表（docs/x-reader-la-design.md）。
import type { DatabaseSync } from "node:sqlite";
import type { TwitterFeedItem } from "./6551-twitter.ts";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { validateXOwnedReaderEvent, type XOwnedReaderTask } from "./x-owned-reader-protocol.ts";
import { safeXOwnedReason } from "./x-owned-reader-reasons.ts";
import { upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";
import { LA_HEADERS, LA_LIMITS, laSecret, sha256Hex, verifyLaSignature, type LaPayload, type LaStatus } from "./x-reader-la-push.ts";

export { LA_HEADERS };
export const LA_QUERY_LABEL = "owned-reader / la";
export const LA_TABLES = ["x_reader_la_inbox", "x_reader_la_nonces", "x_reader_la_status"] as const;
const INBOX_RETENTION_MS = 14 * 24 * 3600_000;

type Env = Record<string, string | undefined>;
export function laIngestConfig(env: Env = process.env) {
  const enabled = ["1", "true", "yes", "on"].includes(env.X_READER_LA_INGEST_ENABLED?.trim().toLowerCase() ?? "");
  const secret = enabled ? laSecret(env.X_READER_LA_PUSH_SECRET) : null;
  const node = env.X_READER_LA_NODE?.trim() || "la-1";
  return { enabled: enabled && !!secret, secret, node };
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
      skipped INTEGER NOT NULL, coverage_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS x_reader_la_inbox_received ON x_reader_la_inbox(received_at);
    CREATE TABLE IF NOT EXISTS x_reader_la_nonces (nonce TEXT PRIMARY KEY, seen_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS x_reader_la_status (node TEXT PRIMARY KEY, status_json TEXT NOT NULL, generated_at TEXT NOT NULL, received_at TEXT NOT NULL);`);
}

const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isIso = (v: unknown): v is string => typeof v === "string" && utc.test(v) && Number.isFinite(Date.parse(v));
const isId = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v) && BigInt(v) <= BigInt("18446744073709551615");
const exactKeys = (v: unknown, keys: string[]) => !!v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v as object, k));
const smallInt = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;

function statusProblem(s: unknown): string | null {
  if (!exactKeys(s, ["lastReadAt", "lastReason", "requests", "pause", "outboxDepth", "intervalMs", "authors"])) return "bad status";
  const st = s as LaStatus;
  if (!(st.lastReadAt === null || isIso(st.lastReadAt))) return "bad status";
  if (!(st.lastReason === null || safeXOwnedReason(st.lastReason, "") === st.lastReason || ["outbox_full", "no_authors", "not_due"].includes(st.lastReason))) return "bad status";
  if (!(st.requests === null || smallInt(st.requests)) || !smallInt(st.outboxDepth) || !smallInt(st.intervalMs)) return "bad status";
  if (!Array.isArray(st.authors) || st.authors.length > 100 || st.authors.some(a => normalizeXOwnedUsername(a) !== a)) return "bad status";
  if (st.pause !== null) {
    if (!exactKeys(st.pause, ["reason", "nextRetryAt", "since"])) return "bad status";
    const reasonOk = safeXOwnedReason(st.pause.reason, "") === st.pause.reason || st.pause.reason === "outbox_full";
    if (!reasonOk || !(st.pause.nextRetryAt === null || isIso(st.pause.nextRetryAt)) || !isIso(st.pause.since)) return "bad status";
  }
  return null;
}

/** 结构白名单 + 逐条推文复用自有读者 v1 校验器（重建 feedItem，丢弃未知字段）。返回规范化载荷或错误。 */
export function parseLaPayload(body: string, expectedNode: string, nowMs: number): { ok: true; payload: LaPayload; feed: { username: string; item: TwitterFeedItem }[] } | { ok: false; error: string } {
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
  const seen = new Set<string>();
  for (const a of p.accounts) {
    if (!exactKeys(a, ["username", "userId", "fromAt", "throughAt", "complete", "replyCoverageComplete"])) return { ok: false, error: "bad account" };
    const name = normalizeXOwnedUsername(a.username);
    if (!name || name !== a.username || seen.has(name) || !isId(a.userId) || !isIso(a.fromAt) || !isIso(a.throughAt) ||
      typeof a.complete !== "boolean" || typeof a.replyCoverageComplete !== "boolean") return { ok: false, error: "bad account" };
    const span = Date.parse(a.throughAt) - Date.parse(a.fromAt);
    if (span <= 0 || span > LA_LIMITS.maxWindowMs || Date.parse(a.throughAt) > nowMs + LA_LIMITS.maxSkewMs) return { ok: false, error: "bad account" };
    seen.add(name);
  }
  const task: XOwnedReaderTask = { version: 1, runId: p.runId ?? "", sessionDbPath: "", cooldownFilePath: "", maxRequests: 80, deadlineMs: 180_000, minIntervalMs: 2000, maxPages: 5,
    accounts: p.accounts.map(a => ({ username: a.username, userId: a.userId, fromAt: a.fromAt, throughAt: a.throughAt })) };
  const feed: { username: string; item: TwitterFeedItem }[] = [];
  const ids = new Set<string>();
  try {
    for (const t of p.tweets) {
      if (!exactKeys(t, ["account", "feedItem", "evidence"])) return { ok: false, error: "bad tweet" };
      const event = validateXOwnedReaderEvent({ version: 1, runId: task.runId, type: "tweet", account: t.account, feedItem: t.feedItem, evidence: t.evidence }, task);
      if (ids.has(event.feedItem!.id)) return { ok: false, error: "bad tweet" };
      ids.add(event.feedItem!.id);
      feed.push({ username: event.account!.username, item: { ...event.feedItem!, queryLabel: LA_QUERY_LABEL } });
    }
  } catch {
    return { ok: false, error: "bad tweet" };
  }
  return { ok: true, payload: p, feed };
}

export type LaIngestOutcome = { status: 200 | 400 | 401 | 409; body: { ok: boolean; batchId?: string; duplicate?: boolean; applied?: number; skipped?: number; error?: string } };

/**
 * 验签之后、在一个 BEGIN IMMEDIATE 事务里：消费 nonce（重放 → 401）、batchId 幂等（同号同摘要 → duplicate，
 * 同号异文 → 409）、逐条写推文、写收件行与状态。任何写入异常整体回滚并抛出（接口回 500，洛杉矶下轮重送）。
 */
export function applyLaIngest(db: DatabaseSync, input: { body: string; nonce: string; node: string; nowMs: number }): LaIngestOutcome {
  const parsed = parseLaPayload(input.body, input.node, input.nowMs);
  if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
  const { payload, feed } = parsed;
  const digest = sha256Hex(input.body);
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
    const prior = db.prepare("SELECT digest, applied, skipped FROM x_reader_la_inbox WHERE batch_id = ?").get(payload.batchId) as { digest: string; applied: number; skipped: number } | undefined;
    if (prior) {
      if (prior.digest !== digest) { db.exec("COMMIT"); return { status: 409, body: { ok: false, batchId: payload.batchId, error: "batch conflict" } }; }
      db.exec("COMMIT");
      return { status: 200, body: { ok: true, batchId: payload.batchId, duplicate: true, applied: Number(prior.applied), skipped: Number(prior.skipped) } };
    }
    const tracked = db.prepare("SELECT enabled FROM x_accounts WHERE username_key = ?");
    let applied = 0;
    let skipped = 0;
    for (const { username, item } of feed) {
      // 只写已关注且启用的作者：不借推送新增或重新启用账号。
      const row = tracked.get(username) as { enabled: number } | undefined;
      if (!row || Number(row.enabled) !== 1) { skipped++; continue; }
      upsertXPipelineRealtimeUpdate({
        eventType: item.eventType || (item.quotedTweet?.relation === "reply" ? "NEW_TWEET_REPLY" : item.quotedTweet ? "NEW_TWEET_QUOTE" : "NEW_TWEET"),
        account: username, displayName: item.displayName, createdAt: item.createdAt, profileUrl: item.profileUrl, remark: "owned-reader", feedItem: item,
      }, db);
      applied++;
    }
    db.prepare(`INSERT INTO x_reader_la_inbox (batch_id, node, digest, run_id, generated_at, received_at, bytes, tweets, applied, skipped, coverage_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(payload.batchId, payload.node, digest, payload.runId, payload.generatedAt, receivedAt,
      Buffer.byteLength(input.body), payload.tweets.length, applied, skipped, JSON.stringify(payload.accounts));
    const last = db.prepare("SELECT generated_at FROM x_reader_la_status WHERE node = ?").get(payload.node) as { generated_at: string } | undefined;
    // 乱序到达的旧批次不覆盖较新的状态。
    if (!last || Date.parse(last.generated_at) <= Date.parse(payload.generatedAt)) {
      db.prepare("INSERT OR REPLACE INTO x_reader_la_status (node, status_json, generated_at, received_at) VALUES (?,?,?,?)")
        .run(payload.node, JSON.stringify(payload.status), payload.generatedAt, receivedAt);
    } else {
      db.prepare("UPDATE x_reader_la_status SET received_at = ? WHERE node = ?").run(receivedAt, payload.node);
    }
    db.prepare("DELETE FROM x_reader_la_inbox WHERE received_at < ?").run(new Date(input.nowMs - INBOX_RETENTION_MS).toISOString());
    db.exec("COMMIT");
    return { status: 200, body: { ok: true, batchId: payload.batchId, applied, skipped } };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already closed */ }
    throw error;
  }
}

async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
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
  return Buffer.concat(chunks).toString("utf8");
}

/** 接口主体（路由只做包装；测试注入 env、时钟和数据库）。开关关闭时不读正文、不调用 openDb。 */
export async function handleLaIngest(request: Request, options: { env?: Env; nowMs?: () => number; openDb: () => DatabaseSync }): Promise<{ status: number; body: Record<string, unknown> }> {
  const config = laIngestConfig(options.env ?? process.env);
  const now = options.nowMs ?? Date.now;
  const timestamp = request.headers.get(LA_HEADERS.timestamp);
  const nonce = request.headers.get(LA_HEADERS.nonce);
  const signature = request.headers.get(LA_HEADERS.signature);
  const pre = precheckLaPush({ ...config, timestamp, nonce, signature, contentLength: request.headers.get("content-length"), nowMs: now() });
  if (!pre.ok) {
    await request.body?.cancel().catch(() => undefined);
    return { status: pre.status, body: { ok: false, error: pre.reason } };
  }
  const body = await readLimited(request.body, LA_LIMITS.maxBytes);
  if (body === null) return { status: 413, body: { ok: false, error: "too large" } };
  if (!verifyLaSignature(config.secret!, timestamp!, nonce!, body, signature!)) return { status: 401, body: { ok: false, error: "bad signature" } };
  try {
    return applyLaIngest(options.openDb(), { body, nonce: nonce!, node: config.node, nowMs: now() });
  } catch {
    return { status: 500, body: { ok: false, error: "store failed" } };
  }
}

export type LaHealthView = {
  node: string; receivedAt: string | null; status: LaStatus | null; batches24h: number; tweets24h: number; skipped24h: number;
};

/** 健康页数据：表不存在（从未收到过）时返回 receivedAt=null。只读。 */
export function readLaHealth(db: DatabaseSync, node: string, nowMs: number): LaHealthView {
  const view: LaHealthView = { node, receivedAt: null, status: null, batches24h: 0, tweets24h: 0, skipped24h: 0 };
  const n = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (${LA_TABLES.map(() => "?").join(",")})`).get(...LA_TABLES) as { n: number };
  if (Number(n.n) !== LA_TABLES.length) return view;
  const row = db.prepare("SELECT status_json, received_at FROM x_reader_la_status WHERE node = ?").get(node) as { status_json: string; received_at: string } | undefined;
  if (row) { view.receivedAt = row.received_at; view.status = JSON.parse(row.status_json) as LaStatus; }
  const since = new Date(nowMs - 24 * 3600_000).toISOString();
  const agg = db.prepare("SELECT COUNT(*) AS b, COALESCE(SUM(applied),0) AS t, COALESCE(SUM(skipped),0) AS s FROM x_reader_la_inbox WHERE node = ? AND received_at >= ? AND tweets > 0")
    .get(node, since) as { b: number; t: number; s: number };
  view.batches24h = Number(agg.b); view.tweets24h = Number(agg.t); view.skipped24h = Number(agg.s);
  return view;
}
