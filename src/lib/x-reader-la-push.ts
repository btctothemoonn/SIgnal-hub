// 洛杉矶 X 读取器 → 香港：签名推送协议（两端共用，不依赖采集库或数据库）。
//
// 签名串：`x-reader-la/v1\nPOST\n/api/x-reader-la/ingest\n<毫秒时间戳>\n<32 位十六进制 nonce>\n<sha256(原始正文)>`，
// HMAC-SHA256，独立密钥（与链上推送无关）。每次投递（含重试）换新的时间戳和 nonce，正文和 batchId 不变：
// 香港用 ±5 分钟时间窗加 nonce 表防重放，用 batchId + 正文摘要做幂等（同号同文 = duplicate，同号异文 = 409）。
// 本文件也放在洛杉矶的 root 制品里，只能导入 node 内置模块和读者协议的纯函数。
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const LA_INGEST_PATH = "/api/x-reader-la/ingest";
export const LA_SIGNING_DOMAIN = "x-reader-la/v1";
export const LA_HEADERS = {
  timestamp: "x-xreader-la-timestamp",
  nonce: "x-xreader-la-nonce",
  signature: "x-xreader-la-signature",
} as const;
export const LA_LIMITS = {
  /** 单次请求正文上限，两端一致。 */
  maxBytes: 1024 * 1024,
  maxTweets: 400,
  maxAccounts: 40,
  /** 请求时间戳与香港时钟的最大偏差，也是 nonce 的最短保留期。 */
  maxSkewMs: 5 * 60_000,
  /** 批次生成后超过此时长，香港拒收（400 batch_expired），洛杉矶移入隔离区。 */
  maxBatchAgeMs: 48 * 3600_000,
  /** 单个作者窗口上限，与读者协议一致。 */
  maxWindowMs: 48 * 3600_000,
  pushTimeoutMs: 20_000,
  pushAttempts: 3,
  pushBackoffMs: [5_000, 15_000],
} as const;

export type LaCoverage = {
  username: string; userId: string; fromAt: string; throughAt: string;
  complete: boolean; replyCoverageComplete: boolean;
};
export type LaTweet = {
  account: { username: string; userId: string };
  feedItem: Record<string, unknown>;
  evidence: Record<string, unknown>;
};
export type LaPause = { reason: string; nextRetryAt: string | null; since: string };
export type LaStatus = {
  /** 最近一次真正发起读取（doctor 通过后）的时间。 */
  lastReadAt: string | null;
  /** 最近一轮的结果原因：null = 正常；其余为安全原因码。 */
  lastReason: string | null;
  requests: number | null;
  pause: LaPause | null;
  outboxDepth: number;
  intervalMs: number;
  authors: string[];
};
export type LaPayload = {
  kind: "x-reader-la"; version: 1; node: string; batchId: string; runId: string | null;
  generatedAt: string; accounts: LaCoverage[]; tweets: LaTweet[]; status: LaStatus;
};

export const sha256Hex = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

/** 摘要按原始字节计算：字符串按 UTF-8 编码，香港对收到的字节直接验签。 */
export function laSigningString(timestampMs: number | string, nonce: string, body: string | Uint8Array) {
  return `${LA_SIGNING_DOMAIN}\nPOST\n${LA_INGEST_PATH}\n${timestampMs}\n${nonce}\n${sha256Hex(body)}`;
}

export function signLaPush(secret: string, timestampMs: number | string, nonce: string, body: string | Uint8Array) {
  return `v1=${createHmac("sha256", secret).update(laSigningString(timestampMs, nonce, body)).digest("hex")}`;
}

/** 至少 32 字符才算配置了密钥；否则两端都视为关闭。 */
export function laSecret(value: string | null | undefined) {
  const secret = value?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

export function verifyLaSignature(secret: string, timestamp: string, nonce: string, body: string | Uint8Array, signature: string) {
  const expected = Buffer.from(signLaPush(secret, timestamp, nonce, body));
  const given = Buffer.from(signature.trim());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function newLaNonce() {
  return randomBytes(16).toString("hex");
}

/**
 * 把一轮结果拆成若干不超过上限的批次。每个作者的推文和它的覆盖记录尽量放在同一批；
 * 单个作者放不下时按推文拆分，每片都带该作者的窗口记录（香港逐批独立校验）。单条推文本身超限则丢弃并计数（不阻塞后续轮次）。
 */
export function buildLaBatches(input: {
  node: string; runId: string | null; generatedAt: string; accounts: LaCoverage[]; tweets: LaTweet[]; status: LaStatus;
  maxBytes?: number; newId?: () => string;
}) {
  const maxBytes = input.maxBytes ?? LA_LIMITS.maxBytes;
  const newId = input.newId ?? randomUUID;
  const make = (accounts: LaCoverage[], tweets: LaTweet[]): LaPayload => ({
    kind: "x-reader-la", version: 1, node: input.node, batchId: newId(), runId: input.runId,
    generatedAt: input.generatedAt, accounts, tweets, status: input.status,
  });
  const size = (p: LaPayload) => Buffer.byteLength(JSON.stringify(p));
  const fits = (p: LaPayload) => size(p) <= maxBytes && p.tweets.length <= LA_LIMITS.maxTweets && p.accounts.length <= LA_LIMITS.maxAccounts;
  const batches: LaPayload[] = [];
  let oversizeDropped = 0;
  let current = make([], []);
  const flush = () => { if (current.accounts.length || current.tweets.length) batches.push(current); current = make([], []); };

  for (const coverage of input.accounts) {
    const own = input.tweets.filter(t => t.account.username === coverage.username);
    const whole = make([...current.accounts, coverage], [...current.tweets, ...own]);
    if (fits(whole)) { current = whole; continue; }
    flush();
    if (fits(make([coverage], own))) { current = make([coverage], own); continue; }
    // 单作者超限：按推文切片，每片都带窗口记录。
    let pending: LaTweet[] = [];
    for (const tweet of own) {
      if (!fits(make([coverage], [tweet]))) { oversizeDropped++; continue; }
      if (!fits(make([coverage], [...pending, tweet]))) { batches.push(make([coverage], pending)); pending = []; }
      pending.push(tweet);
    }
    current = make([coverage], pending);
  }
  flush();
  return { batches, oversizeDropped };
}

export type LaPushOutcome =
  | { kind: "accepted"; status: number; duplicate: boolean }
  | { kind: "permanent"; status: number; reason: string }
  | { kind: "stop"; status: number | null; reason: string }
  | { kind: "retry"; status: number | null; reason: string };

/** 香港回应分类：2xx 收下；400/409/413 永久拒收（隔离，不重发）；401/403/404/405/429/503 停止本轮推送；其余重试。 */
export function classifyLaResponse(status: number, body: unknown): LaPushOutcome {
  const error = typeof (body as { error?: unknown })?.error === "string" ? String((body as { error: string }).error).slice(0, 64) : null;
  if (status >= 200 && status < 300) {
    return (body as { ok?: unknown })?.ok === true
      ? { kind: "accepted", status, duplicate: (body as { duplicate?: unknown }).duplicate === true }
      : { kind: "retry", status, reason: "unexpected_response" };
  }
  if (status === 400 || status === 409 || status === 413) return { kind: "permanent", status, reason: error ?? `http_${status}` };
  if ([401, 403, 404, 405, 429, 503].includes(status)) return { kind: "stop", status, reason: error ?? `http_${status}` };
  return { kind: "retry", status, reason: `http_${status}` };
}

type FetchLike = (url: string, init: { method: string; body: string; headers: Record<string, string>; redirect: "error"; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** 发一次：新时间戳、新 nonce、同一正文。不跟随重定向。网络错误归为 retry。 */
export async function sendLaBody(input: { url: string; secret: string; body: string; fetchImpl: FetchLike; clock?: () => number; nonce?: () => string }): Promise<LaPushOutcome> {
  const ts = String((input.clock ?? Date.now)());
  const nonce = (input.nonce ?? newLaNonce)();
  try {
    const response = await input.fetchImpl(input.url, {
      method: "POST", body: input.body, redirect: "error", signal: AbortSignal.timeout(LA_LIMITS.pushTimeoutMs),
      headers: {
        "content-type": "application/json",
        [LA_HEADERS.timestamp]: ts, [LA_HEADERS.nonce]: nonce, [LA_HEADERS.signature]: signLaPush(input.secret, ts, nonce, input.body),
      },
    });
    let parsed: unknown = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    return classifyLaResponse(response.status, parsed);
  } catch (error) {
    const name = (error as { name?: string })?.name;
    return { kind: "retry", status: null, reason: name === "TimeoutError" || name === "AbortError" ? "push_timeout" : "push_network_error" };
  }
}

/** 一个批次至多 pushAttempts 次，间隔按 pushBackoffMs；遇 stop/permanent 立即返回。 */
export async function deliverLaBody(input: Parameters<typeof sendLaBody>[0] & { sleep?: (ms: number) => Promise<void>; attempts?: number }) {
  const attempts = input.attempts ?? LA_LIMITS.pushAttempts;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let last: LaPushOutcome = { kind: "retry", status: null, reason: "not_sent" };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(LA_LIMITS.pushBackoffMs[Math.min(attempt - 1, LA_LIMITS.pushBackoffMs.length - 1)]);
    last = await sendLaBody(input);
    if (last.kind !== "retry") return { outcome: last, attempts: attempt + 1 };
  }
  return { outcome: last, attempts };
}
