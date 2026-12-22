// 香港：回答洛杉矶「要不要顶班」的签名查询（PM #98，默认关闭）。
//
// 开关：洛杉矶收件已开（两个 Web 槽位的 drop-in + 凭据）且 X_MUTUAL_BACKUP_ENABLED=true。缺任一项回 503，不读正文、不开库。
// 检查顺序同收件：签名头齐全且时间戳 ±5 分钟 → 声明长度 ≤4 KiB → 流式读原始字节 → 对原始字节验 HMAC（查询专用签名域）
// → 按当前时间再核时间窗 → 严格 UTF-8 → 字段白名单（纯函数，不开库）→ 开库 → 事务内消费 nonce（与收件共用防重放表）
// → 记下洛杉矶自报状态 → 回答。回答正文同样签名并绑定本次查询的 nonce 与 queryId（见 x-reader-la-push.ts）。
// 香港只回答「需要 / 不需要」及原因类别，不下发作者或任何指令。
import type { DatabaseSync } from "node:sqlite";
import { answerFor, bothStopped, ensureMutualBackupTable, mutualBackupConfig, notices, readLaQuery, sendNotice, XMB, type LaQueryRecord, type Notify } from "./x-mutual-backup.ts";
import { ensureLaTables, laIngestConfig, precheckLaPush } from "./x-reader-la-ingest.ts";
import {
  LA_HEADERS, LA_LIMITS, LA_TAKEOVER_LIMITS, signLaTakeoverAnswer, verifyLaTakeoverQuery,
  type LaTakeoverAnswer, type LaTakeoverQuery, type LaTakeoverReport,
} from "./x-reader-la-push.ts";

type Env = Record<string, string | undefined>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isIso = (v: unknown): v is string => typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v));
const exact = (v: unknown, keys: string[]) => !!v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v as object, k));
/** 洛杉矶自报的原因码只用于显示：限定字符集，未知码照收（洛杉矶可能比香港新）。 */
const reasonCode = (v: unknown) => v === null || (typeof v === "string" && /^[a-z0-9_]{1,64}$/.test(v));

/** 纯函数：严格解析查询正文。 */
export function parseLaTakeoverQuery(body: string, expectedNode: string, nowMs: number): { ok: true; value: LaTakeoverQuery } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(body); } catch { return { ok: false, error: "invalid json" }; }
  if (!exact(raw, ["kind", "version", "node", "queryId", "sentAt", "la"])) return { ok: false, error: "bad query" };
  const q = raw as LaTakeoverQuery;
  if (q.kind !== "x-reader-la-takeover-query" || q.version !== 1) return { ok: false, error: "bad query" };
  if (q.node !== expectedNode) return { ok: false, error: "unknown node" };
  if (typeof q.queryId !== "string" || !UUID.test(q.queryId) || !isIso(q.sentAt) || Math.abs(Date.parse(q.sentAt) - nowMs) > LA_LIMITS.maxSkewMs) return { ok: false, error: "bad query" };
  const la = q.la as LaTakeoverReport;
  if (!exact(la, ["covering", "level", "since", "stopped", "pauseReason", "lastReadAt", "lastReason"])) return { ok: false, error: "bad report" };
  if (typeof la.covering !== "boolean" || ![0, 1, 2].includes(la.level) || la.covering !== (la.level > 0) || !(la.since === null || isIso(la.since)) ||
    la.covering !== (la.since !== null) || typeof la.stopped !== "boolean" || !reasonCode(la.pauseReason) || !(la.lastReadAt === null || isIso(la.lastReadAt)) ||
    !reasonCode(la.lastReason)) return { ok: false, error: "bad report" };
  return { ok: true, value: { kind: q.kind, version: 1, node: q.node, queryId: q.queryId, sentAt: q.sentAt,
    la: { covering: la.covering, level: la.level, since: la.since, stopped: la.stopped, pauseReason: la.pauseReason, lastReadAt: la.lastReadAt, lastReason: la.lastReason } } };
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

export type LaTakeoverResponse = { status: number; body: string; headers: Record<string, string> };
const jsonError = (status: number, error: string): LaTakeoverResponse => ({ status, body: JSON.stringify({ ok: false, error }), headers: {} });

/** 接口主体（路由只做包装；测试注入 env、时钟、凭据读取、数据库和通知）。拒收的请求一律不调用 openDb。 */
export async function handleLaTakeover(request: Request, options: { env?: Env; nowMs?: () => number; openDb: () => DatabaseSync; readSecret?: (path: string) => string; notify?: Notify }): Promise<LaTakeoverResponse> {
  const env = options.env ?? process.env;
  const ingest = laIngestConfig(env, options.readSecret);
  const mb = mutualBackupConfig(env);
  const now = options.nowMs ?? Date.now;
  const timestamp = request.headers.get(LA_HEADERS.timestamp);
  const nonce = request.headers.get(LA_HEADERS.nonce);
  const signature = request.headers.get(LA_HEADERS.signature);
  const declared = request.headers.get("content-length");
  const pre = precheckLaPush({ enabled: ingest.enabled && mb.enabled, secret: ingest.secret, timestamp, nonce, signature,
    contentLength: declared !== null && /^\d+$/.test(declared) && Number(declared) > LA_TAKEOVER_LIMITS.maxBytes ? String(LA_LIMITS.maxBytes + 1) : declared, nowMs: now() });
  if (!pre.ok) {
    await request.body?.cancel().catch(() => undefined);
    return jsonError(pre.status, pre.status === 503 ? "takeover disabled" : pre.reason);
  }
  const bytes = await readLimited(request.body, LA_TAKEOVER_LIMITS.maxBytes);
  if (bytes === null) return jsonError(413, "too large");
  if (!verifyLaTakeoverQuery(ingest.secret!, timestamp!, nonce!, bytes, signature!)) return jsonError(401, "bad signature");
  const nowMs = now();
  if (Math.abs(nowMs - Number(timestamp)) > LA_LIMITS.maxSkewMs) return jsonError(401, "stale timestamp");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return jsonError(400, "invalid utf-8"); }
  const parsed = parseLaTakeoverQuery(text, mb.node, nowMs);
  if (!parsed.ok) return jsonError(400, parsed.error);
  const query = parsed.value;

  let db: DatabaseSync;
  let answer: ReturnType<typeof answerFor>;
  let previous: LaQueryRecord | null;
  let episode: string | null = null;
  try {
    db = options.openDb();
    ensureLaTables(db);
    ensureMutualBackupTable(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM x_reader_la_nonces WHERE seen_ms < ?").run(nowMs - 3 * LA_LIMITS.maxSkewMs);
      if (db.prepare("SELECT 1 FROM x_reader_la_nonces WHERE nonce = ?").get(nonce!)) { db.exec("ROLLBACK"); return jsonError(401, "replayed nonce"); }
      db.prepare("INSERT INTO x_reader_la_nonces (nonce, seen_ms) VALUES (?, ?)").run(nonce!, nowMs);
      answer = answerFor(db, mb, nowMs, true);
      previous = readLaQuery(db, mb.node);
      // 一段持续「需要」只算一次顶班：上一条查询（95 分钟内）也回答了「需要」，就沿用它的开始时间，
      // 期间开始时间的重算或原因变化（例如限流转 403、演练转真实）都不发「结束」也不重发「开始」。
      const continuing = !!previous?.answer.needed && !!previous.episode && nowMs - Date.parse(previous.at) < XMB.laQueryFreshMs;
      episode = answer.needed ? (continuing ? previous!.episode : answer.since) : null;
      const episodeReason = answer.needed ? (continuing && answer.reason === "drill" ? (previous!.episodeReason ?? previous!.answer.reason) : answer.reason) : null;
      const record: LaQueryRecord = { at: new Date(nowMs).toISOString(), report: query.la, answer: { needed: answer.needed, reason: answer.reason }, episode, episodeReason };
      db.prepare("insert into x_mutual_backup_state(key,value_json,updated_at) values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
        .run(`la-query:${mb.node}`, JSON.stringify(record), record.at);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  } catch {
    return jsonError(500, "store failed");
  }

  // 通知（事务外，失败不影响回答）：洛杉矶开始顶班、结束顶班、两边都停各一次。
  try {
    if (previous?.answer.needed && previous.episode && previous.episode !== episode) {
      const startSent = !!db.prepare("select 1 from x_mutual_backup_state where key=?").get(`notice:la-start:${previous.episode}`);
      if (startSent) await sendNotice(db, notices.laEnd(previous.episode, previous.episodeReason ?? previous.answer.reason), nowMs, options.notify);
    }
    if (answer.needed && episode && !query.la.stopped) await sendNotice(db, notices.laStart(episode, answer.reason), nowMs, options.notify);
    const both = bothStopped(db, mb, nowMs);
    if (both) await sendNotice(db, notices.both(both.hkSince, both.hkReason, both.laReason), nowMs, options.notify);
  } catch { /* 通知是尽力而为 */ }

  const body: LaTakeoverAnswer = { kind: "x-reader-la-takeover-answer", version: 1, node: mb.node, queryId: query.queryId,
    answeredAt: new Date(nowMs).toISOString(), needed: answer.needed, reason: answer.reason };
  const text2 = JSON.stringify(body);
  return { status: 200, body: text2, headers: { [LA_HEADERS.signature]: signLaTakeoverAnswer(ingest.secret!, nonce!, text2) } };
}
