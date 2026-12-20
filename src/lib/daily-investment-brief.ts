import { chatFetch, freeRouting, GOOGLE_MODELS } from "./google-free.ts";
import { GEMINI_BASE_URL, OPENAI_BASE_URL } from "./dedicated-ai.ts";
import { captureArchiveChanges } from "./backtest-archive.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getAlphaSummaryModel,
  getAlphaSummaryProviderCandidates,
  getAlphaSummaryRequestProviders,
  getSummarySamplingOptions,
  isMiniMaxBaseUrl,
} from "./alpha-summary.ts";
import {
  aiChatResponseError,
  runWithAiProviderFallback,
  type AiProviderConfig,
} from "./ai-provider-fallback.ts";
import { getDailyBriefGroup } from "./daily-brief-display.ts";
import { collectIndependentDailyBriefCandidates } from "./daily-brief-independent-sources.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { blockbusterNewsRules, createImportantNewsPushStore, canonicalNewsPushUrl, isDailyBriefNewsPushEnabled, isTrustedNewsPushUrl, normalizePushAssessment, normalizedNewsPushTitle } from "./important-news-push.ts";
import type { SourceTimeBasis, PushAssessment, ValidatedNewsSource } from "./important-news-push.ts";

type EnvLike = Record<string, string | undefined>;
type DbRow = Record<string, unknown>;
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DAILY_BRIEF_TOPICS = [
  "AI / 科技产业链",
  "半导体 / 存储 / 海力士",
  "美股 / 韩股 / A股",
  "BTC / 加密货币",
  "宏观 / 地缘政治 / 原油",
] as const;

export type DailyBriefTopic = (typeof DAILY_BRIEF_TOPICS)[number];

export type DailyBriefPeriod = {
  key: string;
  dateKey: string;
  label: string;
  startAt: string;
  endAt: string;
  timeZone: string;
};

export type DailyBriefScheduleSlot = {
  dateKey: string;
  hour: number;
  key: string;
  scheduledAt: string;
};

export type DailyBriefCandidate = {
  id: string;
  source: string;
  title: string;
  summary?: string | null;
  url: string;
  publishedAt: string;
  publicationTimeBasis?: SourceTimeBasis;
  imageUrl: string | null;
  language: string | null;
  country: string | null;
};

export type DailyBriefItem = {
  rank: number;
  importance: "high" | "medium" | "low";
  title: string;
  topic: DailyBriefTopic | string;
  candidateIndexes?: number[];
  pushAssessment?: PushAssessment;
  validatedSources?: ValidatedNewsSource[];
  pushAssessedAt?: string;
  pushEventId?: string;
  sourceNames: string[];
  sourceUrls: string[];
  imageUrl: string | null;
  tickers?: string[];
  impactDirection?: "bullish" | "bearish" | "neutral";
  whatHappened: string;
  investmentImpact: string;
  watchNext: string;
};

export type DailyBriefContent = {
  title: string;
  marketPulse: string;
  items: DailyBriefItem[];
  watchVariables: string[];
  priorityLine: string;
};

export type DailyBriefSnapshot = {
  success: boolean;
  status: "needs_key" | "empty" | "cached" | "generated" | "error";
  configured: boolean;
  period: DailyBriefPeriod;
  generatedAt: string | null;
  model: string;
  candidateCount: number;
  sourceCounts: Record<string, number>;
  brief: DailyBriefContent | null;
  briefDateKey?: string | null;
  lastAttemptAt?: string | null;
  error: string | null;
};

export type DailyBriefHistoryEntry = {
  dateKey: string;
  label: string;
  generatedAt: string | null;
  title: string;
  itemCount: number;
};

type DailyBriefRequestDeps = {
  collectCandidates?: (request: {
    now: Date;
    env: EnvLike;
  }) => Promise<DailyBriefCandidate[]>;
  requestBrief?: (request: {
    prompt: string;
    provider: AiProviderConfig;
    period: DailyBriefPeriod;
    candidates: DailyBriefCandidate[];
    env: EnvLike;
  }) => Promise<{ brief: DailyBriefContent; provider: AiProviderConfig }>;
};

const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const DEFAULT_LOOKBACK_HOURS = 36;
const DEFAULT_GDELT_MAX_RECORDS = 60;
const DEFAULT_MAX_CANDIDATES = 80;
const DEFAULT_MAX_ITEMS_PER_GROUP = 10;
const DEFAULT_SCHEDULE_HOURS = [0, 8, 16] as const;
const DEFAULT_AI_TIMEOUT_MS = 120_000;
const DEFAULT_HISTORY_DAYS = 15;
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

const DEFAULT_GDELT_QUERIES = [
  {
    source: "Reuters",
    query:
      'domain:reuters.com (Nvidia OR "artificial intelligence" OR AI OR "data center" OR semiconductor OR HBM OR "SK Hynix" OR Samsung OR Micron OR YMTC OR Alibaba OR Treasury OR yields OR Fed OR "Jackson Hole" OR bitcoin OR BTC OR crypto OR oil OR Iran OR Hormuz OR China OR robotics OR Unitree)',
  },
  {
    source: "AP News",
    query:
      'domain:apnews.com ("stock market" OR "Wall Street" OR "Federal Reserve" OR Treasury OR Nvidia OR AI OR semiconductor OR bitcoin OR crypto OR oil OR Iran OR China)',
  },
] as const;
const DEFAULT_ALLOWED_SOURCE_DOMAINS = ["reuters.com", "apnews.com"] as const;

function positiveInt(raw: string | undefined, fallback: number) {
  const parsed = Number(raw?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isEnabled(raw: string | undefined, fallback = true) {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return fallback;
  return !FALSE_VALUES.has(normalized);
}

function csvValues(raw: string | undefined) {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function normalizeAllowedDomain(domain: string) {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

function getAllowedDailyBriefDomains(env: EnvLike) {
  const configured = csvValues(env.DAILY_BRIEF_ALLOWED_DOMAINS)
    .map(normalizeAllowedDomain)
    .filter(Boolean);
  return configured.length > 0
    ? configured
    : [...DEFAULT_ALLOWED_SOURCE_DOMAINS];
}

function hostnameMatchesAllowedDomain(hostname: string, allowedDomain: string) {
  const normalizedHostname = normalizeAllowedDomain(hostname);
  const normalizedDomain = normalizeAllowedDomain(allowedDomain);
  return (
    normalizedHostname === normalizedDomain ||
    normalizedHostname.endsWith(`.${normalizedDomain}`)
  );
}

function isAllowedDailyBriefUrl(url: string, allowedDomains: string[]) {
  try {
    const hostname = new URL(url).hostname;
    return allowedDomains.some((domain) =>
      hostnameMatchesAllowedDomain(hostname, domain),
    );
  } catch {
    return false;
  }
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown): string | null {
  const trimmed = stringValue(value).trim();
  return trimmed ? trimmed : null;
}

function stringArray(value: unknown, limit = 12): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => stringValue(item).trim())
    .filter(Boolean)
    .slice(0, limit);
}

function countBySource(candidates: DailyBriefCandidate[]) {
  return candidates.reduce<Record<string, number>>((counts, candidate) => {
    counts[candidate.source] = (counts[candidate.source] ?? 0) + 1;
    return counts;
  }, {});
}

function clampText(value: unknown, maxChars: number) {
  const text = stringValue(value).replace(/\s+/g, " ").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function getShanghaiParts(date: Date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

function formatDateLabel(parts: ReturnType<typeof getShanghaiParts>) {
  return `${parts.year} 年 ${parts.month} 月 ${parts.day} 日`;
}

function getDailyBriefScheduleHours(env: EnvLike) {
  const configured = csvValues(env.DAILY_BRIEF_SCHEDULE_HOURS)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 23);
  return configured.length > 0
    ? Array.from(new Set(configured)).sort((left, right) => left - right)
    : [...DEFAULT_SCHEDULE_HOURS];
}

function maxItemsPerGroupFromEnv(env: EnvLike) {
  return Math.min(
    DEFAULT_MAX_ITEMS_PER_GROUP,
    positiveInt(
      env.DAILY_BRIEF_MAX_ITEMS_PER_GROUP || env.DAILY_BRIEF_MAX_ITEMS,
      DEFAULT_MAX_ITEMS_PER_GROUP,
    ),
  );
}

export function getDailyBriefDbPath(env: EnvLike = process.env) {
  return (
    env.DAILY_BRIEF_DB?.trim() ||
    getRuntimeDataPath(env, "daily-investment-brief.sqlite")
  );
}

export function getDailyBriefPeriod({
  now = new Date(),
  env = process.env,
}: {
  now?: Date;
  env?: EnvLike;
} = {}): DailyBriefPeriod {
  const parts = getShanghaiParts(now);
  const dateKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  const lookbackHours = positiveInt(
    env.DAILY_BRIEF_LOOKBACK_HOURS,
    DEFAULT_LOOKBACK_HOURS,
  );

  return {
    key: dateKey,
    dateKey,
    label: formatDateLabel(parts),
    startAt: new Date(now.getTime() - lookbackHours * 60 * 60 * 1000).toISOString(),
    endAt: now.toISOString(),
    timeZone: env.DAILY_BRIEF_TIME_ZONE?.trim() || DEFAULT_TIME_ZONE,
  };
}

export function getDailyBriefScheduleSlot({
  now = new Date(),
  env = process.env,
}: {
  now?: Date;
  env?: EnvLike;
} = {}): DailyBriefScheduleSlot {
  const parts = getShanghaiParts(now);
  const scheduleHours = getDailyBriefScheduleHours(env);
  let hour = scheduleHours.findLast((candidate) => candidate <= parts.hour);
  let dayOffset = 0;
  if (hour === undefined) {
    hour = scheduleHours[scheduleHours.length - 1];
    dayOffset = -1;
  }
  const scheduledAt = new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day + dayOffset,
      hour - 8,
    ),
  );
  const scheduledParts = getShanghaiParts(scheduledAt);
  const dateKey = `${scheduledParts.year}-${pad2(scheduledParts.month)}-${pad2(scheduledParts.day)}`;
  return {
    dateKey,
    hour,
    key: `${dateKey}@${pad2(hour)}`,
    scheduledAt: scheduledAt.toISOString(),
  };
}

export function getNextDailyBriefScheduleAt({
  now = new Date(),
  env = process.env,
}: {
  now?: Date;
  env?: EnvLike;
} = {}) {
  const parts = getShanghaiParts(now);
  const scheduleHours = getDailyBriefScheduleHours(env);
  const localDayStartUtc =
    Date.UTC(parts.year, parts.month - 1, parts.day) - 8 * 60 * 60 * 1000;
  for (const hour of scheduleHours) {
    const candidate = localDayStartUtc + hour * 60 * 60 * 1000;
    if (candidate > now.getTime()) return new Date(candidate).toISOString();
  }
  return new Date(
    localDayStartUtc +
      24 * 60 * 60 * 1000 +
      scheduleHours[0] * 60 * 60 * 1000,
  ).toISOString();
}

function isValidDateKey(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isDailyBriefDue({
  now = new Date(),
  env = process.env,
  generatedAt = null,
}: {
  now?: Date;
  env?: EnvLike;
  generatedAt?: string | null;
} = {}) {
  const generatedAtMs = Date.parse(generatedAt ?? "");
  if (!Number.isFinite(generatedAtMs)) return true;
  const slot = getDailyBriefScheduleSlot({ now, env });
  return generatedAtMs < Date.parse(slot.scheduledAt);
}

export function buildDailyBriefGdeltUrl({
  query,
  timespan,
  maxRecords,
}: {
  query: string;
  timespan: string;
  maxRecords: number;
}) {
  const params = new URLSearchParams({
    query,
    mode: "artlist",
    format: "json",
    maxrecords: String(Math.min(250, Math.max(1, maxRecords))),
    timespan,
    sort: "DateDesc",
  });
  return `https://api.gdeltproject.org/api/v2/doc/doc?${params.toString()}`;
}

function sourceNameFromDomain(domain: string) {
  const normalized = domain.toLowerCase().replace(/^www\./, "");
  if (normalized.endsWith("reuters.com")) return "Reuters";
  if (normalized.endsWith("apnews.com")) return "AP News";
  if (normalized.endsWith("wsj.com")) return "The Wall Street Journal";
  return normalized || "News";
}

function canonicalUrl(url: string) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url.trim();
  }
}

function safeHttpUrl(value: unknown) {
  const raw = stringValue(value).trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function parseGdeltSeenDate(value: unknown, fallback: Date) {
  const raw = stringValue(value).trim();
  const match = raw.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})Z?$/);
  if (!match) return fallback.toISOString();
  const [, year, month, day, hour, minute, second] = match;
  return new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    ),
  ).toISOString();
}

function normalizeGdeltArticles(
  payload: unknown,
  sourceHint: string,
  now: Date,
  allowedDomains: string[],
) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }
  const articles = (payload as Record<string, unknown>).articles;
  if (!Array.isArray(articles)) return [];

  return articles
    .map((article): DailyBriefCandidate | null => {
      if (!article || typeof article !== "object" || Array.isArray(article)) {
        return null;
      }
      const record = article as Record<string, unknown>;
      const url = safeHttpUrl(record.url);
      const title = clampText(record.title, 220);
      if (!url || !title || !isAllowedDailyBriefUrl(url, allowedDomains)) {
        return null;
      }
      const domain = stringValue(record.domain) || new URL(url).hostname;
      const source = sourceNameFromDomain(domain) || sourceHint;
      return {
        id: canonicalUrl(url),
        source,
        title,
        url,
        publishedAt: parseGdeltSeenDate(record.seendate, now),
        publicationTimeBasis: /^\d{8}T?\d{6}Z?$/.test(stringValue(record.seendate).trim()) ? "discovery" : "fallback",
        imageUrl: safeHttpUrl(record.socialimage),
        language: nullableString(record.language),
        country: nullableString(record.sourcecountry),
      };
    })
    .filter((candidate): candidate is DailyBriefCandidate => Boolean(candidate));
}

export async function collectDailyBriefCandidates({
  now = new Date(),
  env = process.env,
  fetchFn = fetch,
}: {
  now?: Date;
  env?: EnvLike;
  fetchFn?: FetchLike;
} = {}) {
  const timespan = `${positiveInt(
    env.DAILY_BRIEF_LOOKBACK_HOURS,
    DEFAULT_LOOKBACK_HOURS,
  )}h`;
  const maxRecords = positiveInt(
    env.DAILY_BRIEF_GDELT_MAX_RECORDS,
    DEFAULT_GDELT_MAX_RECORDS,
  );
  const maxCandidates = positiveInt(
    env.DAILY_BRIEF_MAX_CANDIDATES,
    DEFAULT_MAX_CANDIDATES,
  );
  const allowedDomains = getAllowedDailyBriefDomains(env);
  const candidates: DailyBriefCandidate[] =
    await collectIndependentDailyBriefCandidates({ now, env, fetchFn });

  const hasMainstreamWire = candidates.some(
    (candidate) => candidate.source === "Reuters" || candidate.source === "AP News",
  );
  for (const { source, query } of !hasMainstreamWire &&
  isEnabled(env.DAILY_BRIEF_GDELT_ENABLED, true)
    ? DEFAULT_GDELT_QUERIES
    : []) {
    try {
      const response = await fetchFn(
        buildDailyBriefGdeltUrl({ query, timespan, maxRecords }),
        {
          headers: {
            Accept: "application/json",
            "User-Agent": "SignalHubDailyBrief/1.0",
          },
          signal: AbortSignal.timeout(
            positiveInt(env.DAILY_BRIEF_SOURCE_TIMEOUT_MS, 25_000),
          ),
        },
      );
      if (!response.ok) continue;
      candidates.push(
        ...normalizeGdeltArticles(
          await response.json(),
          source,
          now,
          allowedDomains,
        ),
      );
    } catch {}
  }

  const byUrl = new Map<string, DailyBriefCandidate>();
  for (const candidate of candidates) {
    const existing = byUrl.get(candidate.id);
    if (!existing) {
      byUrl.set(candidate.id, candidate);
      continue;
    }
    const preferred = candidate.publicationTimeBasis === "publication" && existing.publicationTimeBasis !== "publication" ? candidate : existing;
    byUrl.set(candidate.id, { ...preferred, imageUrl: preferred.imageUrl ?? existing.imageUrl ?? candidate.imageUrl });
  }

  const byRecency = (left: DailyBriefCandidate, right: DailyBriefCandidate) =>
    Date.parse(right.publishedAt) - Date.parse(left.publishedAt) ||
    left.source.localeCompare(right.source);
  const deduped = deduplicateCandidatesByTitleCluster(
    Array.from(byUrl.values()).sort(byRecency),
  );
  const blockBeatsQuota = Math.min(30, Math.floor(maxCandidates * 0.375));
  const blockBeats = deduped
    .filter((candidate) => candidate.source === "BlockBeats")
    .slice(0, blockBeatsQuota);
  const selectedBlockBeats = new Set(blockBeats.map((candidate) => candidate.id));
  const remaining = deduped
    .filter((candidate) => !selectedBlockBeats.has(candidate.id))
    .sort(byRecency)
    .slice(0, Math.max(0, maxCandidates - blockBeats.length));

  return [...blockBeats, ...remaining].sort(byRecency);
}

function candidateLines(candidates: DailyBriefCandidate[]) {
  return candidates
    .map((candidate, index) =>
      [
        `[${index + 1}] ${candidate.source} ${candidate.publishedAt}`,
        `标题: ${candidate.title}`,
        candidate.summary ? `摘要: ${candidate.summary}` : "摘要: n/a",
        `链接: ${candidate.url}`,
        candidate.imageUrl ? `配图: ${candidate.imageUrl}` : "配图: n/a",
      ].join("\n"),
    )
    .join("\n\n");
}

function dailyBriefForPrompt(brief: DailyBriefContent) {
  return {
    ...brief,
    items: brief.items.map((item) => ({
      rank: item.rank,
      importance: item.importance,
      title: item.title,
      topic: item.topic,
      sourceNames: item.sourceNames,
      sourceUrls: item.sourceUrls,
      imageUrl: item.imageUrl,
      whatHappened: item.whatHappened,
      investmentImpact: item.investmentImpact,
      watchNext: item.watchNext,
    })),
  };
}

export function buildDailyBriefPrompt({
  period,
  candidates,
  existingBrief = null,
  maxItems,
  maxItemsPerGroup,
  pushedTitles: recentPushedTitles,
}: {
  period: DailyBriefPeriod;
  candidates: DailyBriefCandidate[];
  maxItems?: number;
  existingBrief?: DailyBriefContent | null;
  maxItemsPerGroup?: number;
  /** 重磅 titles pushed in the last 24h (brief and intraday); defaults to today's brief. */
  pushedTitles?: string[];
}) {
  const groupLimit = Math.min(
    DEFAULT_MAX_ITEMS_PER_GROUP,
    Math.max(
      1,
      Math.round(maxItemsPerGroup ?? maxItems ?? DEFAULT_MAX_ITEMS_PER_GROUP),
    ),
  );
  const pushedTitles = recentPushedTitles ?? (existingBrief?.items ?? []).filter(item => item.pushEventId).map(item => item.title);
  const existingBriefSection = existingBrief
    ? `当天现有简报（请与本轮新信息综合，保留仍重要且未重复的内容）:\n${JSON.stringify(dailyBriefForPrompt(existingBrief))}`
    : "当天现有简报: 暂无，这是当天第一版。";
  return `
你是中文每日投资简报编辑。请只基于下面的 Reuters / AP News / BlockBeats / FMP / Finnhub 等官方候选新闻，生成「每日投资简报」。

硬性边界:
- 不要从 Signal、Telegram、X、985、6551 或 KOL 观点流里总结；这些候选新闻才是素材。
- 不要编造候选新闻里没有的事实；不确定就写“证据不足”。
- 按「AI 科技」「币圈」「宏观市场」三个分类组织；每个分类最多 ${groupLimit} 条，总计最多 ${groupLimit * 3} 条。
- 宁缺毋滥，不要为了凑满数量加入低价值信息。
- 这是当天滚动更新；结合当天现有简报和本轮候选新闻，输出一份完整的当天综合简报。
- 重点范围: ${DAILY_BRIEF_TOPICS.join("、")}。
- 每条都要有: 标题、配图、发生了什么、投资影响、后续关注什么。
- 每条必须用 candidateIndexes 引用候选新闻前的编号；不要改写编号，不要编造链接。系统会按编号回填真实来源。
- 当天现有简报没有本轮 candidateIndexes；不要为旧条目猜编号，只能给本轮候选新闻填写本轮编号。
- 每条都填写 pushAssessment.severity（1-5 整数）。exceptional=true 只给 severity=5 的重磅事件，category 仅限“已公布的重大政策决定”“系统性市场或基础设施风险”“已证实的重大安全事故”“关键公司的重大正式公告”，且 importance 必须 high。
${blockbusterNewsRules(pushedTitles)}
- pushAssessment.fact 和 impact 必须来自实际候选素材，给出简短已证实事实、重大影响及本轮 candidateIndexes；不得填写来源时间、validatedSources 或为旧条目重新猜引用。
- 输出中文，直接返回 JSON，不要 Markdown。

JSON 结构:
{
  "title": "每日投资简报｜${period.label}",
  "marketPulse": "开头总览，2 到 4 句话",
  "items": [
    {
      "rank": 1,
      "importance": "high | medium | low",
      "title": "string",
      "topic": "${DAILY_BRIEF_TOPICS[0]}",
      "candidateIndexes": [1],
      "pushAssessment": {"exceptional": false, "category": null, "severity": 3, "fact": "已证实的新事实", "impact": "重大影响", "candidateIndexes": [1]},
      "sourceNames": ["Reuters"],
      "sourceUrls": [],
      "imageUrl": "https://... or null",
      "tickers": ["BTC", "NVDA"],
      "impactDirection": "bullish | bearish | neutral",
      "whatHappened": "发生了什么",
      "investmentImpact": "为什么影响价格/供需/产业链",
      "watchNext": "后续关注什么"
    }
  ],
  "watchVariables": ["最值得盯的变量"],
  "priorityLine": "今天主线优先级"
}

候选新闻窗口: ${period.startAt} 至 ${period.endAt} (${period.timeZone})

${existingBriefSection}

候选新闻:
${candidateLines(candidates)}
`.trim();
}

function repairUnescapedJsonStringContent(content: string) {
  let repaired = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (!inString) {
      if (char === '"') inString = true;
      repaired += char;
      continue;
    }
    if (escaped) {
      escaped = false;
      repaired += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      repaired += char;
      continue;
    }
    if (char === "\n" || char === "\r") {
      repaired += "\\n";
      if (char === "\r" && content[index + 1] === "\n") index += 1;
      continue;
    }
    if (char !== '"') {
      repaired += char;
      continue;
    }

    let nextIndex = index + 1;
    while (nextIndex < content.length && /\s/.test(content[nextIndex])) {
      nextIndex += 1;
    }
    const next = content[nextIndex];
    if (next === undefined || next === ":" || next === "," || next === "}" || next === "]") {
      inString = false;
      repaired += char;
    } else {
      repaired += '\\"';
    }
  }

  return repaired;
}

function repairCommonAiJsonIssues(content: string) {
  const structuralRepair = content
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/"\s*\n\s*"/g, '",\n"')
    .replace(/([}\]])\s*\n\s*"/g, '$1,\n"');
  return repairUnescapedJsonStringContent(structuralRepair);
}

function extractFirstJsonObject(content: string) {
  const start = content.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < content.length; index += 1) {
    const char = content[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return content.slice(start, index + 1);
    }
  }
  return null;
}

function normalizeImportance(value: unknown): DailyBriefItem["importance"] {
  const normalized = stringValue(value).trim().toLowerCase();
  return normalized === "high" || normalized === "medium" || normalized === "low"
    ? normalized
    : "medium";
}

function normalizeImpactDirection(
  value: unknown,
): DailyBriefItem["impactDirection"] {
  const normalized = stringValue(value).trim().toLowerCase();
  if (normalized === "bullish" || normalized === "利多" || normalized === "利好") {
    return "bullish";
  }
  if (normalized === "bearish" || normalized === "利空") {
    return "bearish";
  }
  if (normalized === "neutral" || normalized === "中性") {
    return "neutral";
  }
  return undefined;
}

export const KNOWN_BRIEF_TICKER_PATTERNS: Array<[string, RegExp]> = [
  ["BTC", /\b(BTC|BITCOIN)\b|比特币/i],
  ["ETH", /\b(ETH|ETHEREUM)\b|以太坊/i],
  ["SOL", /\b(SOL|SOLANA)\b/i],
  ["BNB", /\b(BNB)\b|币安币/i],
  ["XRP", /\b(XRP|RIPPLE)\b/i],
  ["DOGE", /\b(DOGE|DOGECOIN)\b|狗狗币/i],
  ["HYPE", /\b(HYPE|HYPERLIQUID)\b/i],
  ["NVDA", /\b(NVDA|NVIDIA)\b|英伟达/i],
  ["TSLA", /\b(TSLA|TESLA)\b|特斯拉/i],
  ["AAPL", /\b(AAPL|APPLE)\b|苹果/i],
  ["AMD", /\b(AMD)\b/i],
  ["MSFT", /\b(MSFT|MICROSOFT)\b|微软/i],
  ["META", /\b(META)\b/i],
  ["COIN", /\b(COIN|COINBASE)\b/i],
  ["MSTR", /\b(MSTR|MICROSTRATEGY|STRATEGY)\b/i],
  ["TSM", /\b(TSM|TSMC)\b|台积电/i],
];

export const TICKER_STOPWORDS = new Set([
  "AI", "US", "UK", "EU", "UN", "CEO", "CFO", "ETF", "SEC", "FED", "GDP", "CPI", "PPI", "FOMC", "IPO", "API", "GPU", "HBM", "LLM", "USD", "CNY", "JPY", "KRW", "RSS", "AP",
]);

function normalizeBriefTickers(value: unknown, fallbackText: string): string[] {
  const result: string[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      const symbol = stringValue(entry)
        .trim()
        .toUpperCase()
        .replace(/^\$/, "")
        .replace(/(?:USDT|USDC|USD)$/, "");
      if (
        /^[A-Z]{2,6}$/.test(symbol) &&
        !TICKER_STOPWORDS.has(symbol) &&
        !result.includes(symbol)
      ) {
        result.push(symbol);
      }
      if (result.length >= 4) break;
    }
  }
  if (result.length === 0 && fallbackText) {
    for (const [ticker, pattern] of KNOWN_BRIEF_TICKER_PATTERNS) {
      if (pattern.test(fallbackText) && !result.includes(ticker)) {
        result.push(ticker);
        if (result.length >= 4) break;
      }
    }
  }
  return result;
}

const CLUSTER_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "from", "this", "will", "have", "after", "over", "into", "says", "said", "amid", "as", "on", "in", "of", "to", "a", "an", "is", "are", "by", "at", "be",
]);

function candidateTitleTokens(title: string): Set<string> {
  const normalized = title.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    if (!CLUSTER_STOPWORDS.has(word)) tokens.add(word);
  }
  const cjk = normalized.replace(/[^\u4e00-\u9fff]+/g, "");
  for (let i = 0; i < cjk.length - 1; i += 1) {
    tokens.add(cjk.slice(i, i + 2));
  }
  return tokens;
}

function titlesLookDuplicate(leftTitle: string, rightTitle: string): boolean {
  const leftNorm = normalizedDailyBriefTitle(leftTitle);
  const rightNorm = normalizedDailyBriefTitle(rightTitle);
  if (!leftNorm || !rightNorm) return false;
  if (leftNorm === rightNorm) return true;
  if (
    Math.min(leftNorm.length, rightNorm.length) >= 12 &&
    (leftNorm.includes(rightNorm) || rightNorm.includes(leftNorm))
  ) {
    return true;
  }
  const leftTokens = candidateTitleTokens(leftTitle);
  const rightTokens = candidateTitleTokens(rightTitle);
  if (leftTokens.size < 3 || rightTokens.size < 3) return false;
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection += 1;
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union > 0 && intersection / union >= 0.6;
}

function candidateAuthorityRank(candidate: DailyBriefCandidate): number {
  const wireScore =
    candidate.source === "Reuters" || candidate.source === "AP News" ? 2 : 1;
  const timeScore = candidate.publicationTimeBasis === "publication" ? 1 : 0;
  return wireScore * 2 + timeScore;
}

function deduplicateCandidatesByTitleCluster(
  candidates: DailyBriefCandidate[],
): DailyBriefCandidate[] {
  const kept: DailyBriefCandidate[] = [];
  for (const candidate of candidates) {
    const matchIndex = kept.findIndex((existing) =>
      titlesLookDuplicate(existing.title, candidate.title),
    );
    if (matchIndex === -1) {
      kept.push(candidate);
      continue;
    }
    const existing = kept[matchIndex];
    if (candidateAuthorityRank(candidate) > candidateAuthorityRank(existing)) {
      kept[matchIndex] = {
        ...candidate,
        imageUrl: candidate.imageUrl ?? existing.imageUrl,
      };
    } else if (!existing.imageUrl && candidate.imageUrl) {
      kept[matchIndex] = { ...existing, imageUrl: candidate.imageUrl };
    }
  }
  return kept;
}

function limitDailyBriefItemsByGroup(
  items: DailyBriefItem[],
  maxItemsPerGroup = DEFAULT_MAX_ITEMS_PER_GROUP,
) {
  const counts = { ai: 0, crypto: 0, markets: 0 };
  const limited: DailyBriefItem[] = [];
  for (const item of items) {
    const group = getDailyBriefGroup(item);
    if (counts[group] >= maxItemsPerGroup) continue;
    counts[group] += 1;
    limited.push(item);
  }
  return limited.map((item, index) => ({ ...item, rank: index + 1 }));
}

function normalizeDailyBriefRecord(
  parsed: Record<string, unknown>,
  maxItemsPerGroup = DEFAULT_MAX_ITEMS_PER_GROUP,
): DailyBriefContent {
  const itemsRaw = Array.isArray(parsed.items) ? parsed.items : [];
  const items = limitDailyBriefItemsByGroup(
    itemsRaw
      .map((item, index): DailyBriefItem | null => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const record = item as Record<string, unknown>;
        const title = clampText(record.title, 180);
        if (!title) return null;
        return {
          rank: Math.max(1, Math.round(Number(record.rank) || index + 1)),
          importance: normalizeImportance(record.importance),
          pushAssessment: normalizePushAssessment(record.pushAssessment),
          title,
          topic: clampText(record.topic, 80) || DAILY_BRIEF_TOPICS[0],
          candidateIndexes: Array.isArray(record.candidateIndexes)
            ? Array.from(
                new Set(
                  record.candidateIndexes
                    .map((value) => Math.round(Number(value)))
                    .filter((value) => Number.isInteger(value) && value > 0),
                ),
              ).slice(0, 4)
            : [],
          sourceNames: stringArray(record.sourceNames, 4),
          sourceUrls: stringArray(record.sourceUrls, 4),
          imageUrl: safeHttpUrl(record.imageUrl),
          tickers: normalizeBriefTickers(
            record.tickers,
            `${title} ${clampText(record.whatHappened, 200)} ${clampText(record.investmentImpact, 200)}`,
          ),
          impactDirection: normalizeImpactDirection(record.impactDirection),
          whatHappened: clampText(record.whatHappened, 520),
          investmentImpact: clampText(record.investmentImpact, 520),
          watchNext: clampText(record.watchNext, 520),
        };
      })
      .filter((item): item is DailyBriefItem => Boolean(item)),
    maxItemsPerGroup,
  );

  return {
    title: clampText(parsed.title, 160) || "每日投资简报",
    marketPulse: clampText(parsed.marketPulse, 900),
    items,
    watchVariables: stringArray(parsed.watchVariables, 8),
    priorityLine: clampText(parsed.priorityLine, 240),
  };
}

export function parseDailyBriefContent(
  content: string,
  maxItemsPerGroup = DEFAULT_MAX_ITEMS_PER_GROUP,
): DailyBriefContent {
  const cleanedBase = content
    .trim()
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const cleaned = extractFirstJsonObject(cleanedBase) ?? cleanedBase;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    parsed = JSON.parse(repairCommonAiJsonIssues(cleaned)) as Record<string, unknown>;
  }
  return normalizeDailyBriefRecord(parsed, maxItemsPerGroup);
}

function uniqueStrings(values: string[]) {
  return Array.from(new Set(values.filter(Boolean)));
}

function sanitizeBriefForCandidates(
  brief: DailyBriefContent,
  candidates: DailyBriefCandidate[],
  maxItemsPerGroup = DEFAULT_MAX_ITEMS_PER_GROUP,
  options: { assessedAt: string; env: EnvLike; previous: DailyBriefContent | null } = { assessedAt: "", env: {}, previous: null },
): DailyBriefContent {
  const candidateByCanonicalUrl = new Map(
    candidates.map((candidate) => [candidate.id, candidate] as const),
  );
  const items = limitDailyBriefItemsByGroup(
    brief.items
      .map((item): DailyBriefItem | null => {
      const matchedCandidates = Array.from(
        new Map(
          [
            ...(item.candidateIndexes ?? []).map(
              (candidateIndex) => candidates[candidateIndex - 1],
            ),
            ...item.sourceUrls.map((sourceUrl) =>
              candidateByCanonicalUrl.get(canonicalUrl(sourceUrl)),
            ),
          ]
            .filter(
              (candidate): candidate is DailyBriefCandidate =>
                Boolean(candidate),
            )
            .map((candidate) => [candidate.id, candidate] as const),
        ).values(),
      );
      if (matchedCandidates.length === 0) return null;

      const assessment = normalizePushAssessment(item.pushAssessment);
      const assessmentCandidates = (assessment?.candidateIndexes ?? []).map(index => candidates[index - 1]);
      const trustedDomains = [
        ...getAllowedDailyBriefDomains(options.env),
        ...EXTRA_TRUSTED_NEWS_PUSH_DOMAINS,
      ];
      const validReferences = assessmentCandidates.length > 0 && assessmentCandidates.every(candidate =>
        isTrustedDailyBriefPushCandidate(candidate, trustedDomains) &&
        matchedCandidates.some(match => match.id === candidate.id));
      const fabricatedUrls = item.sourceUrls.some(url => !candidates.some(candidate => canonicalUrl(candidate.url) === canonicalUrl(url)));
      const previousMatch = options.previous?.items.find(previous => normalizedNewsPushTitle(previous.title) === normalizedNewsPushTitle(item.title));
      const unrelatedOldTitle = previousMatch && !previousMatch.sourceUrls.some(url => matchedCandidates.some(candidate => canonicalNewsPushUrl(candidate.url) === canonicalNewsPushUrl(url)));
      const validatedSources: ValidatedNewsSource[] = validReferences ? assessmentCandidates.map(candidate => ({
        sourceId: candidate.id, canonicalUrl: canonicalNewsPushUrl(candidate.url)!, source: candidate.source,
        publishedAt: candidate.publicationTimeBasis === "publication" && Number.isFinite(Date.parse(candidate.publishedAt)) ? candidate.publishedAt : null,
        timeBasis: candidate.publicationTimeBasis ?? "fallback",
      })) : [];

      const imageUrl =
        matchedCandidates.find((candidate) => candidate.imageUrl)?.imageUrl ??
        null;

      return {
        ...item,
        pushAssessment: assessment ? { ...assessment, exceptional: assessment.exceptional && validReferences && !fabricatedUrls && !unrelatedOldTitle } : undefined,
        validatedSources,
        pushAssessedAt: options.assessedAt,
        sourceNames: uniqueStrings(
          matchedCandidates.map((candidate) => candidate.source),
        ),
        sourceUrls: uniqueStrings(
          matchedCandidates.map((candidate) => candidate.url),
        ),
        imageUrl,
      };
      })
      .filter((item): item is DailyBriefItem => Boolean(item)),
    maxItemsPerGroup,
  );

  return { ...brief, items };
}

const EXTRA_TRUSTED_NEWS_PUSH_DOMAINS = [
  "theblockbeats.info",
  "theblockbeats.news",
  "bloomberg.com",
  "cnbc.com",
  "wsj.com",
  "ft.com",
  "marketwatch.com",
  "finance.yahoo.com",
  "seekingalpha.com",
  "benzinga.com",
  "coindesk.com",
  "cointelegraph.com",
  "theblock.co",
  "decrypt.co",
  "finnhub.io",
  "financialmodelingprep.com",
] as const;

const TRUSTED_GOOGLE_RSS_SOURCES = new Set(["reuters", "ap news"]);

function isTrustedDailyBriefPushCandidate(
  candidate: DailyBriefCandidate | undefined,
  trustedDomains: string[],
): candidate is DailyBriefCandidate {
  if (!candidate) return false;
  if (isTrustedNewsPushUrl(candidate.url, trustedDomains)) return true;
  const canonical = canonicalNewsPushUrl(candidate.url);
  if (!canonical) return false;
  try {
    const parsed = new URL(canonical);
    if (
      parsed.hostname === "news.google.com" &&
      parsed.pathname.startsWith("/rss/articles/") &&
      TRUSTED_GOOGLE_RSS_SOURCES.has(candidate.source.trim().toLowerCase())
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

const DAILY_BRIEF_IMPORTANCE_WEIGHT: Record<DailyBriefItem["importance"], number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const inflightDailyBriefRequests = new Map<string, Promise<DailyBriefSnapshot>>();

function normalizedDailyBriefTitle(title: string) {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function canonicalDailyBriefUrls(item: DailyBriefItem) {
  return new Set(item.sourceUrls.map(canonicalUrl).filter(Boolean));
}

function dailyBriefItemsShareSource(
  left: DailyBriefItem,
  right: DailyBriefItem,
) {
  const leftUrls = canonicalDailyBriefUrls(left);
  return Array.from(canonicalDailyBriefUrls(right)).some((url) =>
    leftUrls.has(url),
  );
}

function mergeDailyBriefContent(
  current: DailyBriefContent,
  previous: DailyBriefContent | null,
  maxItemsPerGroup: number,
): DailyBriefContent {
  if (!previous) {
    return {
      ...current,
      items: limitDailyBriefItemsByGroup(current.items, maxItemsPerGroup),
    };
  }

  type MergeEntry = {
    item: DailyBriefItem;
    fromPrevious: boolean;
    previousOrder: number;
    currentOrder: number | null;
  };
  const entries: MergeEntry[] = previous.items.map((item, previousOrder) => ({
    item,
    fromPrevious: true,
    previousOrder,
    currentOrder: null,
  }));

  for (const [currentOrder, item] of current.items.entries()) {
    const titleKey = normalizedDailyBriefTitle(item.title);
    const titleDuplicateIndex = entries.findIndex(
      (entry) => normalizedDailyBriefTitle(entry.item.title) === titleKey,
    );
    if (titleDuplicateIndex !== -1) {
      const duplicate = entries[titleDuplicateIndex];
      if (!dailyBriefItemsShareSource(duplicate.item, item)) continue;
      entries[titleDuplicateIndex] = { ...duplicate, item, currentOrder };
      continue;
    }

    const duplicateIndex = entries.findIndex((entry) =>
      dailyBriefItemsShareSource(entry.item, item),
    );
    if (duplicateIndex === -1) {
      entries.push({
        item,
        fromPrevious: false,
        previousOrder: Number.MAX_SAFE_INTEGER,
        currentOrder,
      });
      continue;
    }

    const duplicate = entries[duplicateIndex];
    entries[duplicateIndex] = { ...duplicate, item, currentOrder };
  }

  const counts = { ai: 0, crypto: 0, markets: 0 };
  const selected = [...entries]
    .sort(
      (left, right) =>
        DAILY_BRIEF_IMPORTANCE_WEIGHT[right.item.importance] -
          DAILY_BRIEF_IMPORTANCE_WEIGHT[left.item.importance] ||
        Number(right.currentOrder !== null) - Number(left.currentOrder !== null) ||
        (left.currentOrder ?? Number.MAX_SAFE_INTEGER) -
          (right.currentOrder ?? Number.MAX_SAFE_INTEGER) ||
        left.previousOrder - right.previousOrder,
    )
    .filter((entry) => {
      const group = getDailyBriefGroup(entry.item);
      if (counts[group] >= maxItemsPerGroup) return false;
      counts[group] += 1;
      return true;
    })
    .sort((left, right) => {
      if (left.currentOrder !== null && right.currentOrder !== null) {
        return left.currentOrder - right.currentOrder;
      }
      if (left.currentOrder !== null) return -1;
      if (right.currentOrder !== null) return 1;
      return left.previousOrder - right.previousOrder;
    });

  return {
    title: current.title || previous.title,
    marketPulse: current.marketPulse || previous.marketPulse,
    items: selected.map((entry, index) => ({
      ...entry.item,
      rank: index + 1,
    })),
    watchVariables: uniqueStrings([
      ...current.watchVariables,
      ...previous.watchVariables,
    ]).slice(0, 8),
    priorityLine: current.priorityLine || previous.priorityLine,
  };
}

function getSnapshotBriefDateKey(snapshot: DailyBriefSnapshot | null) {
  if (!snapshot?.brief) return null;
  if (snapshot.briefDateKey) return snapshot.briefDateKey;
  return snapshot.success ? snapshot.period.dateKey : null;
}

function openDailyBriefDb(path = getDailyBriefDbPath()) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal");
  db.exec("pragma synchronous = normal");
  db.exec("pragma busy_timeout = 10000");
  db.exec(`
    create table if not exists daily_brief_cache (
      date_key text primary key,
      snapshot_json text not null,
      input_hash text,
      status text not null,
      generated_at text,
      updated_at text not null
    )
  `);
  captureArchiveChanges(db, ["daily_brief_cache"]);
  createImportantNewsPushStore(db);
  return db;
}

function parseSnapshot(raw: unknown): DailyBriefSnapshot | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as DailyBriefSnapshot;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readCachedBrief(dateKey: string, db: DatabaseSync) {
  const row = db
    .prepare("select snapshot_json from daily_brief_cache where date_key = ?")
    .get(dateKey) as DbRow | undefined;
  return parseSnapshot(row?.snapshot_json);
}

function readLatestBrief(db: DatabaseSync) {
  const row = db
    .prepare(
      "select snapshot_json from daily_brief_cache order by generated_at desc, updated_at desc limit 1",
    )
    .get() as DbRow | undefined;
  return parseSnapshot(row?.snapshot_json);
}

function readLatestBriefWithContent(db: DatabaseSync) {
  const rows = db
    .prepare(
      "select snapshot_json from daily_brief_cache order by generated_at desc, updated_at desc limit 20",
    )
    .all() as DbRow[];
  for (const row of rows) {
    const snapshot = parseSnapshot(row.snapshot_json);
    if (snapshot?.brief) return snapshot;
  }
  return null;
}

function writeCachedBrief(snapshot: DailyBriefSnapshot, inputHash: string, db: DatabaseSync) {
  const now = new Date().toISOString();
  db.prepare(`
    insert into daily_brief_cache (
      date_key,
      snapshot_json,
      input_hash,
      status,
      generated_at,
      updated_at
    )
    values (?, ?, ?, ?, ?, ?)
    on conflict(date_key) do update set
      snapshot_json = excluded.snapshot_json,
      input_hash = excluded.input_hash,
      status = excluded.status,
      generated_at = excluded.generated_at,
      updated_at = excluded.updated_at
  `).run(
    snapshot.period.dateKey,
    JSON.stringify(snapshot),
    inputHash,
    snapshot.status,
    snapshot.generatedAt,
    now,
  );
}

function commitGeneratedDailyBrief(snapshot: DailyBriefSnapshot, inputHash: string, db: DatabaseSync, nowMs: number, env: EnvLike) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const augmented = createImportantNewsPushStore(db).appendGeneratedBrief(snapshot, nowMs, isDailyBriefNewsPushEnabled(env)).snapshot;
    writeCachedBrief(augmented, inputHash, db);
    db.exec("COMMIT;");
    return augmented;
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

export function readDailyBriefPushOutboxAfter(sequence: number, limit: number, env: EnvLike = process.env) {
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try { return createImportantNewsPushStore(db).readAfter(sequence, limit); } finally { db.close(); }
}
export function getDailyBriefPushBaseline(env: EnvLike = process.env) {
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try { return createImportantNewsPushStore(db).getBaseline(); } finally { db.close(); }
}
export function readDailyBriefPushEvidence(eventId: string, env: EnvLike = process.env) {
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try { return createImportantNewsPushStore(db).readEvidence(eventId); } finally { db.close(); }
}
export function getDailyInvestmentBriefForPush(eventId: string, env: EnvLike = process.env): DailyBriefSnapshot | null {
  if (!/^news:[a-f0-9]{32}$/.test(eventId)) return null;
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try {
    const snapshot = createImportantNewsPushStore(db).readSnapshot(eventId);
    return snapshot?.success && snapshot.brief ? { ...snapshot, status: 'cached' } : null;
  } finally { db.close(); }
}

function writeFailedDailyBriefAttempt({
  snapshot,
  cached,
  cachedSameDayBrief,
  inputHash,
  db,
}: {
  snapshot: DailyBriefSnapshot;
  cached: DailyBriefSnapshot | null;
  cachedSameDayBrief: DailyBriefContent | null;
  inputHash: string;
  db: DatabaseSync;
}) {
  if (cached?.success && cachedSameDayBrief) {
    writeCachedBrief(
      {
        ...cached,
        status: "generated",
        candidateCount: snapshot.candidateCount,
        sourceCounts: snapshot.sourceCounts,
        lastAttemptAt: snapshot.lastAttemptAt ?? snapshot.generatedAt,
        error: snapshot.error,
      },
      inputHash,
      db,
    );
    return;
  }
  writeCachedBrief(snapshot, inputHash, db);
}

function inputHashForCandidates(candidates: DailyBriefCandidate[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        candidates.map((candidate) => [
          candidate.id,
          candidate.title,
          candidate.summary,
          candidate.publishedAt,
          candidate.imageUrl,
        ]),
      ),
    )
    .digest("hex");
}

function getDailyBriefProviders(env: EnvLike) {
  const baseUrl = env.ALPHA_SUMMARY_BASE_URL?.trim().replace(/\/+$/, "");
  if (env.DAILY_BRIEF_PROVIDER?.trim().toLowerCase() === "shared" ||
      (baseUrl && baseUrl !== OPENAI_BASE_URL && baseUrl !== GEMINI_BASE_URL)) {
    return getAlphaSummaryProviderCandidates(env);
  }
  const providers = getAlphaSummaryRequestProviders(env);
  const primary = providers[0];
  if (primary && freeRouting(env, primary.baseUrl)) {
    return [GOOGLE_MODELS.brief, GOOGLE_MODELS.summary].map(model => ({ ...primary, model }));
  }
  return providers;
}

async function requestDailyBrief({
  prompt,
  provider,
  env,
}: {
  prompt: string;
  provider: AiProviderConfig;
  env: EnvLike;
}) {
  const preferred = freeRouting(env, provider.baseUrl) && provider.model === GOOGLE_MODELS.brief;
  const timeout = positiveInt(env.DAILY_BRIEF_AI_TIMEOUT_MS || env.AI_SUMMARY_TIMEOUT_MS, DEFAULT_AI_TIMEOUT_MS);
  const response = await chatFetch(env, provider.baseUrl, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        {
          role: "system",
          content:
            "You write concise Chinese daily investment briefs from supplied news candidates only.",
        },
        { role: "user", content: prompt },
      ],
      ...(preferred ? { reasoning_effort: "low" } : getSummarySamplingOptions(provider, env)),
      ...(isMiniMaxBaseUrl(provider.baseUrl)
        ? {}
        : { response_format: { type: "json_object" } }),
    }),
    signal: AbortSignal.timeout(preferred ? Math.min(timeout, 100_000) : timeout),
  }, fetch, 65_000);

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const responseError = aiChatResponseError(payload, response.status, "Daily brief AI");
  if (responseError) {
    throw responseError;
  }

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const message = first?.message as Record<string, unknown> | undefined;
  const content = typeof message?.content === "string" ? message.content : "";
  if (!content) throw new Error("Daily brief AI returned empty content");
  return parseDailyBriefContent(content);
}

async function runDailyBriefAi({
  prompt,
  period,
  candidates,
  env,
  maxItemsPerGroup,
  requestBrief,
  assessedAt,
  existingBrief,
}: {
  prompt: string;
  period: DailyBriefPeriod;
  candidates: DailyBriefCandidate[];
  env: EnvLike;
  maxItemsPerGroup: number;
  requestBrief?: DailyBriefRequestDeps["requestBrief"];
  assessedAt: string;
  existingBrief: DailyBriefContent | null;
}) {
  const providers = getDailyBriefProviders(env);
  const result = await runWithAiProviderFallback({
    providers,
    ...(providers[0] && freeRouting(env, providers[0].baseUrl)
      ? {
          cooldownMs: 60_000,
          shouldFallback: (error: unknown, provider: AiProviderConfig) =>
            provider.model === GOOGLE_MODELS.brief && !/HTTP (401|403)/.test(String(error)),
        }
      : { cooldownMs: positiveInt(env.AI_SUMMARY_PROVIDER_COOLDOWN_MS, 6 * 60 * 60 * 1000) }),
    request: async (provider) =>
      requestBrief
        ? (
            await requestBrief({
              prompt,
              provider,
              period,
              candidates,
              env,
            })
          ).brief
        : requestDailyBrief({ prompt, provider, env }),
  });
  return {
    brief: sanitizeBriefForCandidates(
      result.value,
      candidates,
      maxItemsPerGroup,
      { assessedAt, env, previous: existingBrief },
    ),
    provider: result.provider,
  };
}

function emptySnapshot({
  period,
  env,
  status = "empty",
  error = null,
}: {
  period: DailyBriefPeriod;
  env: EnvLike;
  status?: DailyBriefSnapshot["status"];
  error?: string | null;
}): DailyBriefSnapshot {
  const providers = getDailyBriefProviders(env);
  return {
    success: status === "empty",
    status,
    configured: providers.length > 0,
    period,
    generatedAt: null,
    model: providers[0]?.model ?? getAlphaSummaryModel(env),
    candidateCount: 0,
    sourceCounts: {},
    brief: null,
    briefDateKey: null,
    lastAttemptAt: null,
    error,
  };
}

export async function getLatestDailyInvestmentBrief({
  now = new Date(),
  env = process.env,
}: {
  now?: Date;
  env?: EnvLike;
} = {}): Promise<DailyBriefSnapshot> {
  const period = getDailyBriefPeriod({ now, env });
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try {
    const latest = readLatestBrief(db);
    if (!latest) return emptySnapshot({ period, env });
    if (latest.status === "generated") return { ...latest, status: "cached" };
    if (!latest.brief) {
      const latestWithContent = readLatestBriefWithContent(db);
      return latestWithContent
        ? { ...latestWithContent, status: "cached" }
        : latest;
    }
    return latest;
  } finally {
    db.close();
  }
}

export async function getDailyInvestmentBriefByDate({
  dateKey,
  env = process.env,
}: {
  dateKey: string;
  env?: EnvLike;
}): Promise<DailyBriefSnapshot | null> {
  if (!isValidDateKey(dateKey)) return null;
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try {
    const snapshot = readCachedBrief(dateKey, db);
    if (!snapshot?.success || !snapshot.brief) return null;
    return { ...snapshot, status: "cached" };
  } finally {
    db.close();
  }
}

export async function getDailyInvestmentBriefHistory({
  now = new Date(),
  days = DEFAULT_HISTORY_DAYS,
  env = process.env,
}: {
  now?: Date;
  days?: number;
  env?: EnvLike;
} = {}): Promise<DailyBriefHistoryEntry[]> {
  const boundedDays = Number.isInteger(days) && days > 0 ? Math.min(days, 90) : DEFAULT_HISTORY_DAYS;
  const endDateKey = getDailyBriefPeriod({ now, env }).dateKey;
  const startDateKey = getDailyBriefPeriod({
    now: new Date(now.getTime() - (boundedDays - 1) * 24 * 60 * 60 * 1000),
    env,
  }).dateKey;
  const db = openDailyBriefDb(getDailyBriefDbPath(env));
  try {
    const rows = db
      .prepare(
        `select snapshot_json
         from daily_brief_cache
         where date_key between ? and ?
         order by date_key desc`,
      )
      .all(startDateKey, endDateKey) as DbRow[];

    return rows.flatMap((row) => {
      const snapshot = parseSnapshot(row.snapshot_json);
      if (!snapshot?.success || !snapshot.brief) return [];
      return [
        {
          dateKey: snapshot.period.dateKey,
          label: snapshot.period.label,
          generatedAt: snapshot.generatedAt,
          title: snapshot.brief.title,
          itemCount: snapshot.brief.items.length,
        },
      ];
    });
  } finally {
    db.close();
  }
}

export async function getOrCreateDailyInvestmentBrief({
  force = false,
  now = new Date(),
  env = process.env,
  collectCandidates = collectDailyBriefCandidates,
  requestBrief,
}: {
  force?: boolean;
  now?: Date;
  env?: EnvLike;
} & DailyBriefRequestDeps = {}): Promise<DailyBriefSnapshot> {
  const period = getDailyBriefPeriod({ now, env });
  const dbPath = getDailyBriefDbPath(env);
  const flightKey = `${dbPath}:${period.dateKey}`;
  const existingFlight = inflightDailyBriefRequests.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const run = runGetOrCreateDailyInvestmentBrief({
    force,
    now,
    env,
    period,
    dbPath,
    collectCandidates,
    requestBrief,
  });
  inflightDailyBriefRequests.set(flightKey, run);
  try {
    return await run;
  } finally {
    if (inflightDailyBriefRequests.get(flightKey) === run) {
      inflightDailyBriefRequests.delete(flightKey);
    }
  }
}

async function runGetOrCreateDailyInvestmentBrief({
  force,
  now,
  env,
  period,
  dbPath,
  collectCandidates,
  requestBrief,
}: {
  force: boolean;
  now: Date;
  env: EnvLike;
  period: DailyBriefPeriod;
  dbPath: string;
  collectCandidates: NonNullable<DailyBriefRequestDeps["collectCandidates"]>;
  requestBrief?: DailyBriefRequestDeps["requestBrief"];
}): Promise<DailyBriefSnapshot> {
  const providers = getDailyBriefProviders(env);
  const maxItemsPerGroup = maxItemsPerGroupFromEnv(env);
  const db = openDailyBriefDb(dbPath);
  try {
    const cached = readCachedBrief(period.dateKey, db);
    const fallbackWithContent = cached?.brief ? cached : readLatestBriefWithContent(db);
    const cachedSameDayBrief =
      getSnapshotBriefDateKey(cached) === period.dateKey
        ? cached?.brief ?? null
        : null;
    if (
      cached?.brief &&
      cached.success &&
      (cached.status === "generated" || cached.status === "cached") &&
      !force
    ) {
      return { ...cached, status: "cached" };
    }

    const candidates = await collectCandidates({ now, env });
    const sourceCounts = countBySource(candidates);
    const inputHash = inputHashForCandidates(candidates);
    const model = providers[0]?.model ?? getAlphaSummaryModel(env);

    if (candidates.length === 0) {
      if (fallbackWithContent?.brief) {
        return { ...fallbackWithContent, status: "cached" };
      }
      const snapshot: DailyBriefSnapshot = {
        ...emptySnapshot({ period, env }),
        configured: providers.length > 0,
        model,
        error: null,
      };
      writeCachedBrief(snapshot, inputHash, db);
      return snapshot;
    }

    if (providers.length === 0) {
      const attemptedAt = now.toISOString();
      const snapshot: DailyBriefSnapshot = {
        success: false,
        status: "needs_key",
        configured: false,
        period,
        generatedAt: cached?.generatedAt ?? null,
        model,
        candidateCount: candidates.length,
        sourceCounts,
        brief: fallbackWithContent?.brief ?? null,
        briefDateKey: getSnapshotBriefDateKey(fallbackWithContent),
        lastAttemptAt: attemptedAt,
        error:
          "请配置首页 AI 密钥和模型（ALPHA_SUMMARY_API_KEY、ALPHA_SUMMARY_MODEL），或配置共享 AI 服务。",
      };
      writeFailedDailyBriefAttempt({
        snapshot,
        cached,
        cachedSameDayBrief,
        inputHash,
        db,
      });
      return snapshot;
    }

    try {
      const { brief, provider } = await runDailyBriefAi({
        prompt: buildDailyBriefPrompt({
          period,
          candidates,
          existingBrief: cachedSameDayBrief,
          maxItemsPerGroup,
          pushedTitles: createImportantNewsPushStore(db).recentPushedTitles(now.getTime()),
        }),
        period,
        candidates,
        env,
        maxItemsPerGroup,
        requestBrief,
        assessedAt: now.toISOString(),
        existingBrief: cachedSameDayBrief,
      });
      const consolidatedBrief = mergeDailyBriefContent(
        brief,
        cachedSameDayBrief,
        maxItemsPerGroup,
      );
      const snapshot: DailyBriefSnapshot = {
        success: true,
        status: "generated",
        configured: true,
        period,
        generatedAt: now.toISOString(),
        model: provider.model,
        candidateCount: candidates.length,
        sourceCounts,
        brief: consolidatedBrief,
        briefDateKey: period.dateKey,
        lastAttemptAt: now.toISOString(),
        error: null,
      };
      return commitGeneratedDailyBrief(snapshot, inputHash, db, now.getTime(), env);
    } catch (error) {
      const snapshot: DailyBriefSnapshot = {
        success: false,
        status: "error",
        configured: true,
        period,
        generatedAt: now.toISOString(),
        model,
        candidateCount: candidates.length,
        sourceCounts,
        brief: fallbackWithContent?.brief ?? null,
        briefDateKey: getSnapshotBriefDateKey(fallbackWithContent),
        lastAttemptAt: now.toISOString(),
        error: error instanceof Error ? error.message : String(error),
      };
      writeFailedDailyBriefAttempt({
        snapshot,
        cached,
        cachedSameDayBrief,
        inputHash,
        db,
      });
      return snapshot;
    }
  } finally {
    db.close();
  }
}
