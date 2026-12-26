import { AiProvidersBlockedError, isQuotaExhaustedError } from "./ai-provider-fallback.ts";
import { GoogleCapacityError, isDailyQuotaDetail } from "./google-free.ts";

export type SummaryFailureReason =
  | "upstream" | "timeout" | "network" | "rate_limit" | "paused" | "busy" | "daily"
  | "quota" | "auth" | "config" | "output" | "unknown";

const BUSY = "模型繁忙，稍后自动重试";
const QUOTA = "模型额度已用完，恢复后自动重试";
const TEXT: Record<SummaryFailureReason, string> = {
  upstream: BUSY, rate_limit: BUSY, paused: BUSY, busy: BUSY,
  timeout: "模型响应超时，稍后自动重试",
  network: "连接模型失败，稍后自动重试",
  daily: QUOTA, quota: QUOTA,
  auth: "模型密钥或权限有误，请检查配置",
  config: "模型配置有误，请检查设置",
  output: "模型返回内容不可用，稍后自动重试",
  unknown: "总结生成失败，稍后自动重试",
};
const TEXTS = new Set(Object.values(TEXT));

/** Failures of the main free model that another model can be expected to survive. */
const SWITCHABLE = new Set<SummaryFailureReason>(
  ["upstream", "timeout", "network", "rate_limit", "paused", "busy", "daily"]);
export function canUseSummaryBackup(reason: SummaryFailureReason) {
  return SWITCHABLE.has(reason);
}

const tagged = new WeakMap<Error, SummaryFailureReason>();
/** Records what the caller knows about a failure that its message does not say. */
export function tagSummaryFailure<T>(error: T, reason: SummaryFailureReason): T {
  if (error instanceof Error) tagged.set(error, reason);
  return error;
}

/** Google words per-minute and daily 429s alike; only the response details tell them apart. */
export function googleHttpFailure(status: number, payload: unknown): SummaryFailureReason | null {
  if (status === 429) return isDailyQuotaDetail(JSON.stringify(payload)) ? "daily" : "rate_limit";
  return status >= 500 ? "upstream" : null;
}

export function summaryFailureReason(error: unknown): SummaryFailureReason {
  if (error instanceof Error) {
    const known = tagged.get(error);
    if (known) return known;
    if (error instanceof GoogleCapacityError) {
      if (error.reason === "paused" || error.reason === "busy" || error.reason === "daily") return error.reason;
      return error.reason === "too_large" || error.reason === "unknown_model" ? "config" : "busy";
    }
    if (error instanceof AiProvidersBlockedError) return "paused";
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (isQuotaExhaustedError(message)) return "quota";
  const status = Number(/\bHTTP (\d{3})\b/.exec(message)?.[1] ?? 0);
  if (status === 429) return "rate_limit";
  if (status >= 500) return "upstream";
  if (status === 401 || status === 403 || (status >= 400 && /api key/i.test(message))) return "auth";
  if (status >= 400) return "config";
  if (/超时|timed? ?out/i.test(message)) return "timeout";
  if (/temporarily (?:unavailable|blocked)/i.test(message)) return "busy";
  if (/fetch failed|\bterminated\b|socket|other side closed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(message)) return "network";
  if (error instanceof SyntaxError || /^(?:AI|Signal) summary |is not valid JSON|in JSON at/i.test(message)) return "output";
  return "unknown";
}

/** Short Chinese text for the page. Also maps raw errors stored by earlier releases. */
export function summaryFailureText(error: unknown): string {
  if (typeof error === "string" && TEXTS.has(error)) return error;
  return TEXT[summaryFailureReason(error)];
}

/** The original error for the log, without credentials, prompts or model output. */
export function summaryFailureDetail(error: unknown, env: Record<string, string | undefined>): string {
  // JSON.parse quotes the text it could not read.
  if (error instanceof SyntaxError) return "SyntaxError: model returned invalid JSON";
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  for (const [key, value] of Object.entries(env)) {
    const secret = value?.trim();
    if (secret && secret.length >= 6 && /KEY|TOKEN|SECRET|PASSWORD/i.test(key)) text = text.replaceAll(secret, "[redacted]");
  }
  return text
    .replace(/\b(?:AIza|sk-)[\w*.-]+|\bBearer\s+\S+/g, "[redacted]")
    .replace(/(["'])(?:(?!\1)[\s\S]){40,}\1?/g, "[text]")
    .slice(0, 300);
}
