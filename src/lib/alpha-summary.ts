import { chatFetch, freeRouting, GOOGLE_MODELS, GoogleCapacityError, summaryBackupUnavailable } from "./google-free.ts";
import {
  canUseSummaryBackup, googleHttpFailure, summaryFailureDetail, summaryFailureReason, summaryFailureText, tagSummaryFailure,
} from "./summary-failure.ts";
import { GEMINI_BASE_URL, OPENAI_BASE_URL } from "./dedicated-ai.ts";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getAvailableAiProviders,
  aiChatResponseError,
  isQuotaExhaustedError,
  runWithAiProviderFallback,
  type AiProviderConfig,
} from "./ai-provider-fallback.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { collectSignalSummaryInput } from "./signal-summary-input.ts";
import { withSummaryAuthorNames } from "./summary-author-names.ts";
import { claimSummaryRefresh, holdSummaryRefresh, renewSummaryRefresh, type SummaryRefreshClaim } from "./summary-refresh-lease.ts";
import {
  bindSignalSummaryEvidence,
  buildSignalSummaryPrompt,
  parseSignalSummaryEvents,
  parseSummaryOriginalLink,
  parseSummarySourceId,
  type SignalSummaryEvent,
} from "./signal-summary-events.ts";
import {
  prepareSignalSummaryPreviousEvents,
  reconcileSignalSummaryContinuity,
} from "./signal-summary-continuity.ts";

type EnvLike = Record<string, string | undefined>;
type DbRow = Record<string, unknown>;

export const ALPHA_SUMMARY_SCOPES = ["12h", "today", "3d", "7d"] as const;
export const ALPHA_SUMMARY_AUDIENCES = ["signals"] as const;

export type AlphaSummaryScope = (typeof ALPHA_SUMMARY_SCOPES)[number];
export type AlphaSummaryAudience = (typeof ALPHA_SUMMARY_AUDIENCES)[number];

export type AlphaSummaryPeriod = {
  key: string;
  scope: AlphaSummaryScope;
  audience: AlphaSummaryAudience;
  inputBudgetVersion: number;
  signalContentVersion?: number;
  label: string;
  startAt: string;
  endAt: string;
  timeZone: string;
};

/** The post an input message quotes or replies to, kept apart from the outer text. */
export type AlphaSummarySourceContext = {
  relation: "quote" | "reply";
  /** Exact source id of the referenced post, when its stored reference names one. */
  id?: string;
  author: string;
  authorUsername?: string;
  createdAt?: string;
  text: string;
  /** The referenced post's own original link (server-side only, never prompted). */
  link?: string;
};

export type AlphaSummarySourceItem = {
  id: string;
  source: "Telegram" | "X" | "Stocks";
  author: string;
  authorUsername?: string;
  createdAt: string;
  /** Outer text plus any quoted/replied context, used for selection and evidence checks. */
  text: string;
  translation: string | null;
  link: string;
  /** Outer author's own words only; present whenever `context` is. */
  body?: string;
  context?: AlphaSummarySourceContext;
};

export type AlphaSummaryAuthor = {
  name: string;
  sourceCount: number;
  coreView: string;
  alpha: string[];
  watch: string[];
};

export type AlphaSummaryContent = {
  headline: string;
  stocks?: AlphaSummaryTarget[];
  crypto?: AlphaSummaryTarget[];
  authors: AlphaSummaryAuthor[];
  consensus: string[];
  risks: string[];
  watchlist: string[];
  events?: SignalSummaryEvent[];
  eventHistory?: SignalSummaryEvent[];
};

export type AlphaSummaryOpinionSource = {
  /** The post that carries the attributed words (the quoted/replied post for inner layers). */
  id: string;
  /** That post's own original link. */
  link: string;
  /** Author of that post, as supplied in the input (absent in content version 3 caches). */
  author?: string;
  /** Set when the words come from a quoted or replied-to post inside `container`. */
  layer?: "quote" | "reply";
  /** The outer message that shows `id` as its quote/reply block in the feed. */
  container?: { id: string; link: string };
  /** Evidence written by someone other than the opinion's author: never the author link. */
  authorMismatch?: true;
};

export type AlphaSummaryOpinion = {
  author: string;
  view: string;
  // Raw ids from the model; replaced by `sources` once bound to the supplied messages.
  sourceIds?: string[];
  sources?: AlphaSummaryOpinionSource[];
};

export type AlphaSummaryTarget = {
  target: string;
  /** Resolved market symbol when Binance or Hyperliquid has an active contract (display-only). */
  symbol?: string;
  /** Venue to open when the contract is resolved on Hyperliquid only (display-only). */
  venue?: "binance" | "hyperliquid";
  opinions: AlphaSummaryOpinion[];
};

export type AlphaSummaryCoverage = {
  candidateCount: number;
  selectedCount: number;
  startAt: string | null;
  endAt: string | null;
};

export type AlphaSummarySnapshot = {
  success: boolean;
  status: "needs_key" | "empty" | "cached" | "generated" | "error";
  configured: boolean;
  period: AlphaSummaryPeriod;
  generatedAt: string | null;
  lastAttemptAt?: string | null;
  coverage?: AlphaSummaryCoverage;
  model: string;
  itemCount: number;
  sourceCounts: {
    telegram: number;
    x: number;
    stocks?: number;
  };
  summary: AlphaSummaryContent | null;
  error: string | null;
  /** Set on page reads when a newer version is being generated in the background. */
  refreshing?: true;
};

const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_MINIMAX_MODEL = "MiniMax-M2.7";
const DEFAULT_DEEPSEEK_MODEL = "deepseek-v4-flash";
const DEFAULT_BASE_URL = OPENAI_BASE_URL;
const DEFAULT_MINIMAX_BASE_URL = "https://api.minimaxi.com/v1";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEFAULT_AI_SUMMARY_TIMEOUT_MS = 240_000;
const DEFAULT_REFRESH_INTERVAL_MS = 140 * 60 * 1000;
const AI_SUMMARY_INPUT_BUDGET_VERSION = 4;
// 3: opinions carry the original messages they came from (author links).
// 4: input separates outer text from quoted/replied posts; opinion sources bind
//    the exact layer (inner post + outer container) and are checked by author.
const SIGNAL_SUMMARY_CONTENT_VERSION = 4;
const MAX_OPINION_SOURCES = 4;
const DEFAULT_REFRESH_INTERVALS_MS: Record<AlphaSummaryScope, number> = {
  "12h": DEFAULT_REFRESH_INTERVAL_MS,
  today: DEFAULT_REFRESH_INTERVAL_MS,
  "3d": 7 * 60 * 60 * 1000,
  "7d": 28 * 60 * 60 * 1000,
};
const MAX_ITEMS_FOR_AI_BY_SCOPE: Record<AlphaSummaryScope, number> = {
  "12h": 48,
  today: 72,
  "3d": 90,
  "7d": 110,
};
const SOURCE_READ_LIMIT_BY_SCOPE: Record<AlphaSummaryScope, number> = {
  "12h": 120,
  today: 180,
  "3d": 260,
  "7d": 360,
};
const MAX_TEXT_CHARS_BY_SCOPE: Record<AlphaSummaryScope, number> = {
  "12h": 520,
  today: 440,
  "3d": 360,
  "7d": 320,
};

const ALPHA_SUMMARY_SCOPE_SET = new Set<string>(ALPHA_SUMMARY_SCOPES);
const ALPHA_SUMMARY_AUDIENCE_SET = new Set<string>(ALPHA_SUMMARY_AUDIENCES);

export function normalizeAlphaSummaryScope(value: unknown): AlphaSummaryScope {
  if (typeof value !== "string") return "12h";
  const normalized = value.trim().toLowerCase();
  return ALPHA_SUMMARY_SCOPE_SET.has(normalized)
    ? (normalized as AlphaSummaryScope)
    : "12h";
}

export function normalizeAlphaSummaryAudience(
  value: unknown,
): AlphaSummaryAudience {
  if (typeof value !== "string") return "signals";
  const normalized = value.trim().toLowerCase();
  return ALPHA_SUMMARY_AUDIENCE_SET.has(normalized)
    ? (normalized as AlphaSummaryAudience)
    : "signals";
}

export function getAlphaSummaryInputBudget(scope: unknown) {
  const normalizedScope = normalizeAlphaSummaryScope(scope);
  return {
    maxItems: MAX_ITEMS_FOR_AI_BY_SCOPE[normalizedScope],
    sourceReadLimit: SOURCE_READ_LIMIT_BY_SCOPE[normalizedScope],
    maxTextChars: MAX_TEXT_CHARS_BY_SCOPE[normalizedScope],
  };
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function timeValue(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean)
    .slice(0, 8);
}

function parseAlphaSummaryAuthors(value: unknown): AlphaSummaryAuthor[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): AlphaSummaryAuthor | null => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const record = item as Record<string, unknown>;
      const name = stringValue(record.name).trim();
      if (!name) return null;
      return {
        name,
        sourceCount: Math.max(0, Math.round(numberValue(record.sourceCount))),
        coreView: stringValue(record.coreView).slice(0, 360),
        alpha: parseStringArray(record.alpha),
        watch: parseStringArray(record.watch),
      };
    })
    .filter((item): item is AlphaSummaryAuthor => Boolean(item))
    .slice(0, 12);
}

function normalizeAlphaSummaryRecord(
  parsed: Record<string, unknown>,
  cached = false,
): AlphaSummaryContent | null {
  const hasTargetGroups = hasAlphaSummaryTargetGroups(parsed);
  if (!hasTargetGroups && !Array.isArray(parsed.authors)) {
    return null;
  }

  const events = Array.isArray(parsed.events)
    ? parseSignalSummaryEvents(parsed.events, { includeTracking: cached, includeHints: !cached })
    : undefined;
  if (Array.isArray(parsed.events) && parsed.events.length > 0 && !events?.length) {
    return null;
  }
  return {
    headline: stripLeakedSummarySourceIds(stringValue(parsed.headline)).slice(0, 600),
    ...(hasTargetGroups ? {
      stocks: parseAlphaSummaryTargets(parsed.stocks, cached),
      crypto: parseAlphaSummaryTargets(parsed.crypto, cached),
    } : {}),
    authors: parseAlphaSummaryAuthors(parsed.authors),
    consensus: parseStringArray(parsed.consensus),
    risks: parseStringArray(parsed.risks),
    watchlist: parseStringArray(parsed.watchlist),
    ...(events === undefined ? {} : { events }),
    ...(cached && Array.isArray(parsed.eventHistory) ? {
      eventHistory: parseSignalSummaryEvents(parsed.eventHistory, { maxEvents: 10, includeHints: false }),
    } : {}),
  };
}

function hasAlphaSummaryTargetGroups(value: AlphaSummaryContent | Record<string, unknown> | null): boolean {
  return Boolean(value && Array.isArray(value.stocks) && Array.isArray(value.crypto));
}

const SUMMARY_SOURCE_ID_PATTERN = String.raw`(?:telegram:-?\d+:\d+|x:\d{6,})`;
// Models sometimes paste message ids into the prose ("原消息：telegram:1:2。");
// links now carry them, so drop them from the visible text.
const LEAKED_SUMMARY_SOURCE_IDS = new RegExp(
  String.raw`\s*(?:(?:原消息|原文|来源|消息)\s*(?:id|ID)?\s*[：:]\s*)?${SUMMARY_SOURCE_ID_PATTERN}(?:\s*[、,，;；]\s*${SUMMARY_SOURCE_ID_PATTERN})*\s*[。.]?`,
  "g",
);

export function stripLeakedSummarySourceIds(text: string) {
  return text
    .replace(LEAKED_SUMMARY_SOURCE_IDS, "")
    .replace(/[（(]\s*[）)]/g, "")
    .trim();
}

function parseOpinionSourceIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const entry of value) {
    const id = parseSummarySourceId(entry);
    if (id) ids.add(id);
    if (ids.size >= MAX_OPINION_SOURCES * 2) break;
  }
  return [...ids];
}

function parseCachedOpinionSources(value: unknown): AlphaSummaryOpinionSource[] {
  if (!Array.isArray(value)) return [];
  const sources: AlphaSummaryOpinionSource[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = parseSummarySourceId(record.id);
    const link = parseSummaryOriginalLink(record.link);
    if (!id || !link || sources.some((source) => source.id === id)) continue;
    // Content version 3 stored only { id, link }; later fields are optional.
    const author = stringValue(record.author).trim().slice(0, 120);
    const layer = record.layer === "quote" || record.layer === "reply" ? record.layer : undefined;
    const container = record.container && typeof record.container === "object" && !Array.isArray(record.container)
      ? record.container as Record<string, unknown> : null;
    const containerId = parseSummarySourceId(container?.id);
    const containerLink = parseSummaryOriginalLink(container?.link);
    sources.push({
      id,
      link,
      ...(author ? { author } : {}),
      ...(layer && containerId && containerLink && containerId !== id ? { layer, container: { id: containerId, link: containerLink } } : {}),
      ...(record.authorMismatch === true ? { authorMismatch: true as const } : {}),
    });
    if (sources.length >= MAX_OPINION_SOURCES) break;
  }
  return sources;
}

function mergeUnique<T>(left: readonly T[] | undefined, right: readonly T[], key: (value: T) => string) {
  const merged = [...left ?? []];
  for (const value of right) {
    if (!merged.some((entry) => key(entry) === key(value))) merged.push(value);
  }
  return merged;
}

// Fresh model output may only name source ids; links are bound server-side from
// the supplied messages. Cached summaries keep the links bound at generation.
function parseAlphaSummaryTargets(value: unknown, cached = false): AlphaSummaryTarget[] {
  if (!Array.isArray(value)) return [];
  const targets = new Map<string, AlphaSummaryTarget>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const target = stringValue(item.target).trim().slice(0, 100);
    if (!target || !Array.isArray(item.opinions)) continue;
    const group = targets.get(target) ?? { target, opinions: [] };
    for (const opinion of item.opinions) {
      if (!opinion || typeof opinion !== "object" || Array.isArray(opinion)) continue;
      const author = stringValue(opinion.author).trim().slice(0, 120);
      const view = stripLeakedSummarySourceIds(stringValue(opinion.view)).slice(0, 600);
      if (!author || !view) continue;
      const sourceIds = cached ? [] : parseOpinionSourceIds(opinion.sourceIds);
      const sources = cached ? parseCachedOpinionSources(opinion.sources) : [];
      // Display names are not unique account identities. Only remove exact copies.
      const existing = group.opinions.find((entry) => entry.author === author && entry.view === view);
      if (existing) {
        if (sourceIds.length) existing.sourceIds = mergeUnique(existing.sourceIds, sourceIds, (id) => id);
        if (sources.length) {
          existing.sources = mergeUnique(existing.sources, sources, (source) => source.id)
            .slice(0, MAX_OPINION_SOURCES);
        }
        continue;
      }
      group.opinions.push({
        author,
        view,
        ...(sourceIds.length ? { sourceIds } : {}),
        ...(sources.length ? { sources } : {}),
      });
    }
    if (group.opinions.length) targets.set(target, group);
  }
  return [...targets.values()];
}

type OpinionSourceLayer = AlphaSummaryOpinionSource & { authorUsername?: string };

function summaryAuthorKey(value: string | undefined) {
  return (value ?? "").normalize("NFKC").trim().replace(/^@+/, "").replace(/\s+/g, " ").toLowerCase();
}

// "confirmed": the layer names the opinion's author. "unknown": the layer
// has no author data, so it cannot contradict the author but ranks after any
// confirmed layer. "mismatch": a known, different author.
type AuthorMatch = "confirmed" | "unknown" | "mismatch";
const AUTHOR_MATCH_RANK: Record<AuthorMatch, number> = { confirmed: 0, unknown: 1, mismatch: 2 };

function layerAuthorMatch(layer: OpinionSourceLayer, author: string): AuthorMatch {
  const names = [layer.author, layer.authorUsername].map(summaryAuthorKey).filter(Boolean);
  if (!names.length) return "unknown";
  const key = summaryAuthorKey(author);
  return key && names.includes(key) ? "confirmed" : "mismatch";
}

type BindableSourceItem = Pick<AlphaSummarySourceItem, "id" | "link"> &
  Partial<Pick<AlphaSummarySourceItem, "author" | "authorUsername" | "context">>;

// Only ids from the supplied input can become links: outer messages bind to
// themselves, referenced (quoted / replied-to) posts bind to their own link
// plus the outer message that shows them. When the model cites one layer but
// the opinion's author wrote the other one, the author decides (PM #71).
export function bindAlphaSummaryOpinionSources(
  summary: AlphaSummaryContent,
  items: readonly BindableSourceItem[],
): AlphaSummaryContent {
  const outer = new Map<string, OpinionSourceLayer & { inner: OpinionSourceLayer | null }>();
  const inner = new Map<string, OpinionSourceLayer[]>();
  for (const item of items) {
    const id = parseSummarySourceId(item.id);
    const link = parseSummaryOriginalLink(item.link);
    if (!id || !link || outer.has(id)) continue;
    const context = item.context;
    const innerId = parseSummarySourceId(context?.id);
    const innerLink = parseSummaryOriginalLink(context?.link);
    const innerLayer: OpinionSourceLayer | null = context && innerId && innerLink && innerId !== id ? {
      id: innerId,
      link: innerLink,
      ...(context.author ? { author: context.author } : {}),
      ...(context.authorUsername ? { authorUsername: context.authorUsername } : {}),
      layer: context.relation,
      container: { id, link },
    } : null;
    outer.set(id, {
      id,
      link,
      ...(item.author ? { author: item.author } : {}),
      ...(item.authorUsername ? { authorUsername: item.authorUsername } : {}),
      inner: innerLayer,
    });
    if (innerLayer) inner.set(innerId!, [...inner.get(innerId!) ?? [], innerLayer]);
  }
  const own = ({ inner: _quoted, ...layer }: OpinionSourceLayer & { inner: OpinionSourceLayer | null }): OpinionSourceLayer => {
    void _quoted;
    return layer;
  };
  // For each level, confirmed authors before layers without author data:
  // 1. A post with exactly this id written by the opinion's author (keeps an
  //    explicit choice, e.g. a self-quote's inner post).
  // 2. Otherwise the one post in the same quote relation the author wrote.
  // 3. Otherwise (no match, or ambiguous) the cited post, flagged as somebody
  //    else's words so it never becomes the author's own link.
  const choose = (author: string, id: string): { layer: OpinionSourceLayer; match: AuthorMatch } | null => {
    const message = outer.get(id);
    const quotedBy = inner.get(id) ?? [];
    // Input is oldest-first; the newest container is nearest the feed's top.
    const exact = [...message ? [own(message)] : [], ...[...quotedBy].reverse()];
    if (!exact.length) return null;
    const related: OpinionSourceLayer[] = [];
    if (message?.inner) related.push(message.inner);
    for (const layer of quotedBy) {
      const container = outer.get(layer.container!.id);
      if (container && !related.some((entry) => entry.id === container.id)) related.push(own(container));
    }
    for (const match of ["confirmed", "unknown"] as const) {
      const exactMatch = exact.find((layer) => layerAuthorMatch(layer, author) === match);
      if (exactMatch) return { layer: exactMatch, match };
      const relatedMatches = related.filter((layer) => layerAuthorMatch(layer, author) === match);
      if (relatedMatches.length === 1) return { layer: relatedMatches[0], match };
      if (relatedMatches.length > 1) break;
    }
    return { layer: exact[0], match: "mismatch" };
  };
  const publicLayer = ({ authorUsername: _username, ...layer }: OpinionSourceLayer): AlphaSummaryOpinionSource => {
    void _username;
    return layer;
  };
  const bind = (targets: AlphaSummaryTarget[]) =>
    targets.map((group) => ({
      ...group,
      opinions: group.opinions.map(({ sourceIds, sources: _modelSources, ...opinion }) => {
        void _modelSources;
        const bound: { layer: OpinionSourceLayer; match: AuthorMatch }[] = [];
        for (const id of sourceIds ?? []) {
          const choice = choose(opinion.author, id);
          if (choice && !bound.some((entry) => entry.layer.id === choice.layer.id)) bound.push(choice);
        }
        // The default click goes to the first source: the author's confirmed
        // words first, then posts without author data, then somebody else's.
        const ordered = bound
          .map((entry, index) => ({ entry, index }))
          .sort((a, b) => AUTHOR_MATCH_RANK[a.entry.match] - AUTHOR_MATCH_RANK[b.entry.match] || a.index - b.index)
          .map(({ entry }) => entry);
        const sources = ordered.slice(0, MAX_OPINION_SOURCES).map(({ layer, match }) => ({
          ...publicLayer(layer),
          ...(match === "mismatch" ? { authorMismatch: true as const } : {}),
        }));
        return sources.length ? { ...opinion, sources } : opinion;
      }),
    }));
  return {
    ...summary,
    ...(summary.stocks ? { stocks: bind(summary.stocks) } : {}),
    ...(summary.crypto ? { crypto: bind(summary.crypto) } : {}),
  };
}

// Events are internal evidence for outer messages only; a referenced post id
// the model put in sourceIds stands for the message that carries it. Progress
// proof is different: a quoted post keeps its own, older time, so a proof that
// names one is dropped instead of being re-dated to its container (the event
// then simply continues).
export function mapReferencedEventSourceIds(events: unknown, items: readonly BindableSourceItem[]): unknown {
  if (!Array.isArray(events)) return events;
  const outerIds = new Set(items.map((item) => item.id));
  const containers = new Map<string, string>();
  for (const item of items) {
    const id = item.context?.id;
    if (id && !outerIds.has(id)) containers.set(id, item.id);
  }
  if (!containers.size) return events;
  const mapId = (value: unknown) => typeof value === "string" ? containers.get(value.trim()) ?? value : value;
  return events.map((event) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) return event;
    const { progressProof, ...record } = event as Record<string, unknown>;
    const proof = progressProof && typeof progressProof === "object" && !Array.isArray(progressProof)
      ? progressProof as Record<string, unknown> : null;
    const innerProof = proof && typeof proof.sourceId === "string" && containers.has(proof.sourceId.trim());
    return {
      ...record,
      ...(Array.isArray(record.sourceIds) ? { sourceIds: [...new Set(record.sourceIds.map(mapId))] } : {}),
      ...(progressProof !== undefined && !innerProof ? { progressProof } : {}),
    };
  });
}

function positiveInt(raw: string | undefined, fallback: number) {
  const parsed = Number(raw?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInt(raw: string | undefined, fallback: number) {
  const parsed = Number(raw?.trim());
  return raw?.trim() && Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 5_000;
// Share of the generation deadline the main free model may use while a backup is
// available. The slowest successful summary in a week took 20 s, after at most 65 s of queueing.
const PRIMARY_DEADLINE_SHARE = 0.6;
const BACKUP_QUEUE_MS = 30_000;
// Skip the retry when too little of the generation deadline is left for a full answer.
const MIN_TRANSIENT_RETRY_WINDOW_MS = 30_000;

// A 5xx is the provider's own hiccup (e.g. OpenAI "The server had an error while
// processing your request"), so the same request is worth one more try. Quota
// errors stay with provider fallback.
function isTransientSummaryHttpError(status: number, error: Error) {
  return status >= 500 && status <= 599 && !isQuotaExhaustedError(error);
}

function getAlphaSummaryTimeZone(env: EnvLike = process.env) {
  return env.AI_SUMMARY_TIME_ZONE?.trim() || DEFAULT_TIME_ZONE;
}

export function isMiniMaxBaseUrl(baseUrl: string) {
  return /minimax\.io|minimaxi\.com/i.test(baseUrl);
}

export function isDeepSeekBaseUrl(baseUrl: string) {
  return /deepseek\.com/i.test(baseUrl);
}

export function getAlphaSummaryModel(env: EnvLike = process.env) {
  const deepseekModel = env.DEEPSEEK_MODEL?.trim();
  if (deepseekModel) return deepseekModel;
  if (env.DEEPSEEK_API_KEY?.trim()) {
    const configuredDeepSeekModel = env.AI_SUMMARY_MODEL?.trim();
    return configuredDeepSeekModel?.startsWith("deepseek-")
      ? configuredDeepSeekModel
      : DEFAULT_DEEPSEEK_MODEL;
  }
  const configured =
    env.AI_SUMMARY_MODEL?.trim() ||
    env.OPENAI_MODEL?.trim();
  if (configured) return configured;
  if (env.DEEPSEEK_API_KEY?.trim() || isDeepSeekBaseUrl(getAlphaSummaryBaseUrl(env))) {
    return DEFAULT_DEEPSEEK_MODEL;
  }
  return env.MINIMAX_API_KEY?.trim() ||
    isMiniMaxBaseUrl(getAlphaSummaryBaseUrl(env))
    ? DEFAULT_MINIMAX_MODEL
    : DEFAULT_MODEL;
}

export function getAlphaSummaryBaseUrl(env: EnvLike = process.env) {
  if (env.DEEPSEEK_API_KEY?.trim()) {
    return (env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL).replace(
      /\/+$/,
      "",
    );
  }
  return (
    env.AI_SUMMARY_BASE_URL?.trim() ||
    env.DEEPSEEK_BASE_URL?.trim() ||
    env.OPENAI_BASE_URL?.trim() ||
    (env.DEEPSEEK_API_KEY?.trim() ? DEFAULT_DEEPSEEK_BASE_URL : "") ||
    (env.MINIMAX_API_KEY?.trim() ? DEFAULT_MINIMAX_BASE_URL : DEFAULT_BASE_URL)
  ).replace(/\/+$/, "");
}

function getAlphaSummaryApiKey(env: EnvLike = process.env) {
  if (isDeepSeekBaseUrl(getAlphaSummaryBaseUrl(env))) {
    return (
      env.DEEPSEEK_API_KEY?.trim() ||
      env.AI_SUMMARY_API_KEY?.trim() ||
      env.OPENAI_API_KEY?.trim() ||
      ""
    );
  }
  if (isMiniMaxBaseUrl(getAlphaSummaryBaseUrl(env))) {
    return (
      env.MINIMAX_API_KEY?.trim() ||
      env.AI_SUMMARY_API_KEY?.trim() ||
      env.OPENAI_API_KEY?.trim() ||
      ""
    );
  }
  return (
    env.AI_SUMMARY_API_KEY?.trim() ||
    env.DEEPSEEK_API_KEY?.trim() ||
    env.MINIMAX_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    ""
  );
}

function getAiProviderId(baseUrl: string) {
  if (baseUrl === GEMINI_BASE_URL) return "gemini";
  return isMiniMaxBaseUrl(baseUrl)
    ? "minimax"
    : isDeepSeekBaseUrl(baseUrl)
      ? "deepseek"
      : "openai-compatible";
}

export function getAlphaSummaryProviderCandidates(
  env: EnvLike = process.env,
): AiProviderConfig[] {
  // Free shared jobs use only the dedicated Google credential. Never reuse a
  // MiniMax key at a Google endpoint, even during a partial configuration change.
  if (env.AI_SUMMARY_PROVIDER?.trim().toLowerCase() === "gemini") {
    const baseUrl = env.ALPHA_SUMMARY_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
    const apiKey = env.ALPHA_SUMMARY_API_KEY?.trim();
    return apiKey && freeRouting(env, baseUrl)
      ? [{ id: "gemini", baseUrl, apiKey, model: GOOGLE_MODELS.summary }]
      : [];
  }
  const baseUrl = getAlphaSummaryBaseUrl(env);
  const primary: AiProviderConfig = {
    id: getAiProviderId(baseUrl),
    baseUrl,
    apiKey: getAlphaSummaryApiKey(env),
    model: getAlphaSummaryModel(env),
  };
  const fallbackApiKey = env.AI_SUMMARY_FALLBACK_API_KEY?.trim() || "";
  const fallbackBaseUrl = (
    env.AI_SUMMARY_FALLBACK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL
  ).replace(/\/+$/, "");
  const fallback: AiProviderConfig = {
    id: getAiProviderId(fallbackBaseUrl),
    baseUrl: fallbackBaseUrl,
    apiKey: fallbackApiKey,
    model:
      env.AI_SUMMARY_FALLBACK_MODEL?.trim() ||
      (isDeepSeekBaseUrl(fallbackBaseUrl) ? DEFAULT_DEEPSEEK_MODEL : DEFAULT_MODEL),
  };
  const providers = primary.apiKey ? [primary] : [];
  if (
    fallback.apiKey &&
    !providers.some(
      (provider) =>
        provider.baseUrl === fallback.baseUrl &&
        provider.apiKey === fallback.apiKey &&
        provider.model === fallback.model,
    )
  ) {
    providers.push(fallback);
  }
  return providers;
}

// The homepage and daily investment brief can prefer a dedicated provider.
// Shared AI_SUMMARY_* providers remain available on quota exhaustion.
export function getAlphaSummaryRequestProviders(
  env: EnvLike = process.env,
): AiProviderConfig[] {
  const shared = getAlphaSummaryProviderCandidates(env);
  const apiKey = env.ALPHA_SUMMARY_API_KEY?.trim() || "";
  const model = env.ALPHA_SUMMARY_MODEL?.trim() || "";
  const baseUrl = (env.ALPHA_SUMMARY_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if ((baseUrl === GEMINI_BASE_URL) !== model.startsWith("gemini-")) return [];
  if (!apiKey || !model) return baseUrl === GEMINI_BASE_URL ? [] : shared;
  const dedicated: AiProviderConfig = { id: getAiProviderId(baseUrl), baseUrl, apiKey, model };
  // Free-tier Gemini must never spill over to a paid provider.
  if (baseUrl === GEMINI_BASE_URL) return [dedicated];
  return [
    dedicated,
    ...shared.filter(
      (provider) =>
        provider.baseUrl !== baseUrl || provider.apiKey !== apiKey || provider.model !== model,
    ),
  ];
}

// OpenAI reasoning models (gpt-5 and later, o-series) reject any temperature
// other than the default.
function isOpenAiReasoningModel(provider: AiProviderConfig) {
  return new URL(provider.baseUrl).hostname === "api.openai.com" &&
    !/^gpt-(?:3|4)/i.test(provider.model);
}

export function getSummarySamplingOptions(provider: AiProviderConfig, env: EnvLike) {
  if (!isOpenAiReasoningModel(provider)) return { temperature: 0.2 };
  const effort = env.ALPHA_SUMMARY_REASONING_EFFORT?.trim();
  return effort ? { reasoning_effort: effort } : {};
}

/** The other free Google model, for when the main one is unavailable. Homepage summaries only. */
function getSummaryBackupProvider(env: EnvLike): AiProviderConfig | null {
  const primary = getAlphaSummaryRequestProviders(env)[0];
  return primary && freeRouting(env, primary.baseUrl) && primary.model !== GOOGLE_MODELS.news
    ? { ...primary, model: GOOGLE_MODELS.news } : null;
}

/** A summary written by the backup model is as good as one by the main model until it is due. */
function isCurrentSummaryModel(cachedModel: string, model: string, env: EnvLike) {
  return cachedModel === model || cachedModel === getSummaryBackupProvider(env)?.model;
}

function getPreferredAlphaSummaryProvider(env: EnvLike = process.env) {
  const providers = getAlphaSummaryRequestProviders(env);
  return getAvailableAiProviders(providers)[0] ?? providers[0] ?? null;
}

export function getAlphaSummaryDbPath(env: EnvLike = process.env) {
  return (
    env.SIGNAL_SUMMARY_DB?.trim() ||
    env.ALPHA_SUMMARY_DB?.trim() ||
    getRuntimeDataPath(env, "signal-summary.sqlite")
  );
}

export function getAlphaSummaryRefreshIntervalMs(
  env: EnvLike = process.env,
  scope: AlphaSummaryScope = "12h",
) {
  const envValue =
    scope === "12h"
      ? env.AI_SUMMARY_REFRESH_INTERVAL_MS
      : scope === "today"
        ? env.AI_SUMMARY_TODAY_REFRESH_INTERVAL_MS
        : scope === "3d"
          ? env.AI_SUMMARY_3D_REFRESH_INTERVAL_MS
          : env.AI_SUMMARY_7D_REFRESH_INTERVAL_MS;
  return positiveInt(envValue, DEFAULT_REFRESH_INTERVALS_MS[scope]);
}

function isCachedSummaryFresh({
  snapshot,
  now,
  env,
  scope,
}: {
  snapshot: AlphaSummarySnapshot;
  now: Date;
  env: EnvLike;
  scope: AlphaSummaryScope;
}) {
  if (!snapshot.generatedAt) return false;
  const generatedAt = new Date(snapshot.generatedAt).getTime();
  if (!Number.isFinite(generatedAt)) return false;
  return now.getTime() - generatedAt < getAlphaSummaryRefreshIntervalMs(env, scope);
}

export function shouldReuseCachedAlphaSummary({
  snapshot,
  now,
  env,
  scope,
}: {
  snapshot: AlphaSummarySnapshot;
  now: Date;
  env: EnvLike;
  scope: AlphaSummaryScope;
}) {
  if (snapshot.period.audience === "signals" && snapshot.status === "error" && snapshot.lastAttemptAt) {
    const attemptedAt = timeValue(snapshot.lastAttemptAt);
    return attemptedAt > 0 &&
      now.getTime() - attemptedAt < Math.min(5 * 60_000, getAlphaSummaryRefreshIntervalMs(env, scope));
  }
  if (!isCachedSummaryFresh({ snapshot, now, env, scope })) return false;
  return snapshot.success || Boolean(snapshot.summary);
}

function getShanghaiLocalParts(date: Date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
  };
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

function periodKeyForAudience(
  audience: AlphaSummaryAudience,
  periodKey: string,
) {
  return periodKey;
}

export function getAlphaSummaryPeriod({
  now = new Date(),
  env = process.env,
  scope = "12h",
  audience = "signals",
}: {
  now?: Date;
  env?: EnvLike;
  scope?: AlphaSummaryScope;
  audience?: AlphaSummaryAudience;
} = {}): AlphaSummaryPeriod {
  const normalizedScope = normalizeAlphaSummaryScope(scope);
  const normalizedAudience = normalizeAlphaSummaryAudience(audience);
  const timeZone = getAlphaSummaryTimeZone(env);
  const signalMetadata = normalizedAudience === "signals"
    ? { signalContentVersion: SIGNAL_SUMMARY_CONTENT_VERSION }
    : {};
  const parts = getShanghaiLocalParts(now);
  const dateKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;

  if (normalizedScope === "today") {
    const periodKey = `today:${dateKey}`;
    return {
      key: periodKeyForAudience(normalizedAudience, periodKey),
      scope: normalizedScope,
      audience: normalizedAudience,
      inputBudgetVersion: AI_SUMMARY_INPUT_BUDGET_VERSION,
      ...signalMetadata,
      label: "最近 24 小时",
      startAt: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      endAt: now.toISOString(),
      timeZone,
    };
  }

  if (normalizedScope === "3d") {
    const hourBucket = Math.floor(parts.hour / 4) * 4;
    const periodKey = `3d:${dateKey}-${pad2(hourBucket)}`;
    return {
      key: periodKeyForAudience(normalizedAudience, periodKey),
      scope: normalizedScope,
      audience: normalizedAudience,
      inputBudgetVersion: AI_SUMMARY_INPUT_BUDGET_VERSION,
      ...signalMetadata,
      label: "近 3 天",
      startAt: new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      endAt: now.toISOString(),
      timeZone,
    };
  }

  if (normalizedScope === "7d") {
    const periodKey = `7d:${dateKey}`;
    return {
      key: periodKeyForAudience(normalizedAudience, periodKey),
      scope: normalizedScope,
      audience: normalizedAudience,
      inputBudgetVersion: AI_SUMMARY_INPUT_BUDGET_VERSION,
      ...signalMetadata,
      label: "近 7 天",
      startAt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      endAt: now.toISOString(),
      timeZone,
    };
  }

  const startHour = parts.hour < 12 ? 0 : 12;
  const periodKey = `12h:${dateKey}-${pad2(startHour)}`;
  return {
    key: periodKeyForAudience(normalizedAudience, periodKey),
    scope: normalizedScope,
    audience: normalizedAudience,
    inputBudgetVersion: AI_SUMMARY_INPUT_BUDGET_VERSION,
    ...signalMetadata,
    label: "最近 12 小时",
    startAt: new Date(now.getTime() - 12 * 60 * 60 * 1000).toISOString(),
    endAt: now.toISOString(),
    timeZone,
  };
}

function openAlphaSummaryDb(
  path = getAlphaSummaryDbPath(),
  audience: AlphaSummaryAudience = "signals",
) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    initAlphaSummaryDb(db, audience);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function initAlphaSummaryDb(db: DatabaseSync, audience: AlphaSummaryAudience) {
  // First, so that every later statement waits for a lock instead of failing.
  db.exec("pragma busy_timeout = 5000");
  db.exec("pragma journal_mode = wal");
  db.exec("pragma synchronous = normal");
  db.exec(`
    create table if not exists alpha_summary_cache (
      period_key text primary key,
      period_json text not null,
      model text not null,
      input_hash text not null,
      item_count integer not null default 0,
      source_counts_json text not null default '{}',
      summary_json text,
      status text not null,
      error text,
      generated_at text not null,
      updated_at text not null
    )
  `);
  // "Latest summary of this scope" and the health check sort by updated_at. Without the index each lookup reads every
  // stored summary (45 MB in production). Building it over ~2,200 rows takes well under a second. It only saves time,
  // so a locked database must neither fail nor hold up the read; the next open tries again.
  try {
    db.exec("pragma busy_timeout = 250");
    db.exec("create index if not exists alpha_summary_cache_updated_at_idx on alpha_summary_cache(updated_at desc)");
  } catch (error) {
    console.warn("Summary index not built yet", error instanceof Error ? error.message : error);
  } finally {
    db.exec("pragma busy_timeout = 5000");
  }
  if (audience === "signals") {
    for (const column of ["last_attempt_at", "coverage_json"]) {
      const columns = db.prepare("pragma table_info(alpha_summary_cache)").all() as DbRow[];
      if (columns.some((entry) => entry.name === column)) continue;
      try {
        db.exec(`alter table alpha_summary_cache add column ${column} text`);
      } catch (error) {
        if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) throw error;
      }
    }
  }
}

function readCachedSummary(
  periodKey: string,
  db: DatabaseSync,
): AlphaSummarySnapshot | null {
  const row = db
    .prepare("select * from alpha_summary_cache where period_key = ?")
    .get(periodKey) as DbRow | undefined;
  if (!row) return null;
  const periodRecord = parseJsonObject(row.period_json);
  const sourceCounts = parseJsonObject(row.source_counts_json);
  const summaryRecord = parseJsonObject(row.summary_json);
  const summary = summaryRecord
    ? normalizeAlphaSummaryRecord(summaryRecord, true)
    : null;
  if (!periodRecord) return null;
  if (summaryRecord && !summary) return null;
  if (numberValue(periodRecord.inputBudgetVersion) !== AI_SUMMARY_INPUT_BUDGET_VERSION) {
    return null;
  }
  const period = {
    ...periodRecord,
    scope: normalizeAlphaSummaryScope(periodRecord.scope),
    audience: normalizeAlphaSummaryAudience(periodRecord.audience),
  } as AlphaSummaryPeriod;
  const isSignals = period.audience === "signals";
  const legacyFailure = isSignals && stringValue(row.status) === "error" && !row.last_attempt_at;
  const coverageRecord = isSignals ? parseJsonObject(row.coverage_json) : null;
  return {
    success: stringValue(row.status) !== "error",
    status: stringValue(row.status) === "error" ? "error" : "cached",
    configured: true,
    period,
    generatedAt: legacyFailure ? null : nullableString(row.generated_at),
    ...(isSignals ? {
      lastAttemptAt: nullableString(row.last_attempt_at) ??
        (legacyFailure ? nullableString(row.generated_at) : null),
      ...(coverageRecord ? { coverage: {
        candidateCount: Math.max(0, numberValue(coverageRecord.candidateCount)),
        selectedCount: Math.max(0, numberValue(coverageRecord.selectedCount)),
        startAt: nullableString(coverageRecord.startAt),
        endAt: nullableString(coverageRecord.endAt),
      } } : {}),
    } : {}),
    model: stringValue(row.model),
    itemCount: Number(row.item_count || 0),
    sourceCounts: {
      telegram: Number(sourceCounts?.telegram || 0),
      x: Number(sourceCounts?.x || 0),
      stocks: Number(sourceCounts?.stocks || 0),
    },
    summary,
    error: row.error ? summaryFailureText(stringValue(row.error)) : null,
  };
}

function writeCachedSummary(
  snapshot: AlphaSummarySnapshot,
  inputHash: string,
  db: DatabaseSync,
) {
  const at = new Date().toISOString();
  if (snapshot.period.audience === "signals") {
    db.prepare(`
      insert into alpha_summary_cache(
        period_key, period_json, model, input_hash, item_count,
        source_counts_json, summary_json, status, error, generated_at, updated_at,
        last_attempt_at, coverage_json
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(period_key) do update set
        period_json = excluded.period_json, model = excluded.model,
        input_hash = excluded.input_hash, item_count = excluded.item_count,
        source_counts_json = excluded.source_counts_json,
        summary_json = excluded.summary_json, status = excluded.status,
        error = excluded.error, generated_at = excluded.generated_at,
        updated_at = excluded.updated_at, last_attempt_at = excluded.last_attempt_at,
        coverage_json = excluded.coverage_json
    `).run(
      snapshot.period.key, JSON.stringify(snapshot.period), snapshot.model, inputHash,
      snapshot.itemCount, JSON.stringify(snapshot.sourceCounts),
      snapshot.summary ? JSON.stringify(snapshot.summary) : null,
      snapshot.status, snapshot.error, snapshot.generatedAt ?? "", at,
      snapshot.lastAttemptAt ?? null,
      snapshot.coverage ? JSON.stringify(snapshot.coverage) : null,
    );
    return;
  }
  db.prepare(`
    insert into alpha_summary_cache(
      period_key, period_json, model, input_hash, item_count,
      source_counts_json, summary_json, status, error, generated_at, updated_at
    )
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(period_key) do update set
      period_json = excluded.period_json,
      model = excluded.model,
      input_hash = excluded.input_hash,
      item_count = excluded.item_count,
      source_counts_json = excluded.source_counts_json,
      summary_json = excluded.summary_json,
      status = excluded.status,
      error = excluded.error,
      generated_at = excluded.generated_at,
      updated_at = excluded.updated_at
  `).run(
    snapshot.period.key,
    JSON.stringify(snapshot.period),
    snapshot.model,
    inputHash,
    snapshot.itemCount,
    JSON.stringify(snapshot.sourceCounts),
    snapshot.summary ? JSON.stringify(snapshot.summary) : null,
    snapshot.status,
    snapshot.error,
    snapshot.generatedAt || at,
    at,
  );
}

async function collectAlphaSummaryItems(
  period: AlphaSummaryPeriod,
  env: EnvLike,
) {
  return collectSignalSummaryInput(period, env);
}

function inputHashForItems(items: AlphaSummarySourceItem[]) {
  // Everything that changes the bound result: the referenced layer's id, link,
  // author and time can change without the combined text changing.
  return createHash("sha256")
    .update(JSON.stringify(items.map((item) => [
      item.id, item.createdAt, item.text, item.translation, item.link, item.author, item.authorUsername ?? null,
      item.body ?? null,
      // The layered text the model actually reads (it can differ from the
      // combined `text` after the two are truncated separately).
      item.context ? [item.context.relation, item.context.id ?? null, item.context.link ?? null, item.context.author,
        item.context.authorUsername ?? null, item.context.createdAt ?? null, item.context.text] : null,
    ])))
    .digest("hex");
}

export function buildAlphaSummaryPrompt({
  period,
  items,
  previousEvents,
  previousGeneratedAt,
}: {
  period: AlphaSummaryPeriod;
  items: AlphaSummarySourceItem[];
  previousEvents?: readonly SignalSummaryEvent[];
  previousGeneratedAt?: string | null;
}) {
  return buildSignalSummaryPrompt({ period, items, previousEvents, previousGeneratedAt });
}

function repairCommonAiJsonIssues(content: string) {
  return content
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/"\s*\n\s*"/g, '",\n"')
    .replace(/([}\]])\s*\n\s*"/g, '$1,\n"');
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

export function parseAlphaSummaryContent(content: string): AlphaSummaryContent {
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
  if (!hasAlphaSummaryTargetGroups(parsed)) {
    throw new Error("AI summary missing target groups");
  }
  const normalized = normalizeAlphaSummaryRecord(parsed);
  if (!normalized) {
    throw new Error("AI summary contains invalid target groups or events");
  }
  return normalized;
}

export async function requestAiSummary({
  prompt,
  env,
  scope,
  validateSummary,
}: {
  prompt: string;
  env: EnvLike;
  /** Only for the log. */
  scope?: AlphaSummaryScope;
  validateSummary?: (summary: AlphaSummaryContent) => AlphaSummaryContent;
}): Promise<{ summary: AlphaSummaryContent; provider: AiProviderConfig }> {
  // JSON repair and provider fallback share one deadline for this generation.
  const timeoutMs = positiveInt(env.AI_SUMMARY_TIMEOUT_MS, DEFAULT_AI_SUMMARY_TIMEOUT_MS);
  const startedAt = Date.now();
  const transientRetryDelayMs = nonNegativeInt(
    env.AI_SUMMARY_TRANSIENT_RETRY_DELAY_MS,
    DEFAULT_TRANSIENT_RETRY_DELAY_MS,
  );
  const timeoutError = (provider: AiProviderConfig, limitMs: number) => {
    const error = new Error(`AI 总结生成超时（模型：${provider.model}，本次生成等待上限 ${limitMs / 1000} 秒）。模型服务未及时返回完整结果，请稍后重试。`);
    error.name = "TimeoutError";
    return error;
  };
  const run = (providers: AiProviderConfig[], limitMs: number, isBackup = false) => {
  const deadlineAt = startedAt + limitMs;
  return runWithAiProviderFallback({
    providers,
    // A backup failure is reported below and must not block the model for other callers.
    ...(isBackup ? { shouldFallback: () => false } : {}),
    cooldownMs: freeRouting(env, env.ALPHA_SUMMARY_BASE_URL?.trim().replace(/\/+$/, "") ?? "")
      ? 60_000 : positiveInt(env.AI_SUMMARY_PROVIDER_COOLDOWN_MS, 6 * 60 * 60 * 1000),
    request: async (provider) => {
      const useMiniMaxM3FastMode = provider.model === "MiniMax-M3" &&
        ["api.minimax.io", "api.minimaxi.com"].includes(new URL(provider.baseUrl).hostname);
      const samplingOptions = getSummarySamplingOptions(provider, env);
      const messages = [
        { role: "system", content: "You produce concise Chinese market intelligence summaries from supplied messages only. Return valid JSON only." },
        { role: "user", content: prompt },
      ];
      let transientRetryUsed = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) throw timeoutError(provider, limitMs);
      const requestSignal = AbortSignal.timeout(remainingMs);
      let response: Response;
      let payload: Record<string, unknown>;
      try {
        response = await chatFetch(env, provider.baseUrl, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${provider.apiKey}`,
          },
          body: JSON.stringify({
            model: provider.model,
            messages,
            ...samplingOptions,
            ...(isDeepSeekBaseUrl(provider.baseUrl)
              ? { thinking: { type: "disabled" }, max_tokens: 16_384 }
              : {}),
            ...(useMiniMaxM3FastMode
              ? { thinking: { type: "disabled" }, reasoning_split: true, max_completion_tokens: 16_384 }
              : {}),
            ...(isMiniMaxBaseUrl(provider.baseUrl)
              ? {}
              : { response_format: { type: "json_object" } }),
          }),
          signal: requestSignal,
        }, fetch, isBackup ? BACKUP_QUEUE_MS : 65_000, isBackup ? { purpose: "summary_backup" } : {});
        payload = (await response.json().catch((error: unknown) => {
          // A partial response that timed out is not malformed model output.
          if (requestSignal.aborted || (error instanceof Error && error.name === "TimeoutError")) throw error;
          // Neither is an answer cut off by a dropped connection.
          if (freeRouting(env, provider.baseUrl) && response.ok && !(error instanceof SyntaxError)) {
            throw tagSummaryFailure(error, "network");
          }
          return {};
        })) as Record<string, unknown>;
        if (requestSignal.aborted || Date.now() >= deadlineAt) throw timeoutError(provider, limitMs);
      } catch (error) {
        if (requestSignal.aborted || (error instanceof Error && error.name === "TimeoutError")) throw timeoutError(provider, limitMs);
        throw error;
      }
      const providerError = aiChatResponseError(payload, response.status, "AI summary");
      if (providerError) {
        const googleReason = freeRouting(env, provider.baseUrl) ? googleHttpFailure(response.status, payload) : null;
        if (googleReason) tagSummaryFailure(providerError, googleReason);
        // One same-provider retry per generation; it does not use up the JSON-repair attempt.
        if (
          !freeRouting(env, provider.baseUrl) &&
          !transientRetryUsed &&
          isTransientSummaryHttpError(response.status, providerError) &&
          deadlineAt - Date.now() > transientRetryDelayMs + MIN_TRANSIENT_RETRY_WINDOW_MS
        ) {
          transientRetryUsed = true;
          await new Promise((resolve) => setTimeout(resolve, transientRetryDelayMs));
          attempt -= 1;
          continue;
        }
        throw providerError;
      }

      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const message = first?.message as Record<string, unknown> | undefined;
      const content = typeof message?.content === "string" ? message.content : "";
      try {
        if (!content) throw new Error("AI summary returned empty content");
        const parsed = parseAlphaSummaryContent(content);
        return validateSummary ? validateSummary(parsed) : parsed;
      } catch (error) {
        // The backup gets a single request.
        if (attempt === 1 || isBackup) throw tagSummaryFailure(error, "output");
        messages.push(
          { role: "assistant", content: content.slice(0, 32_000) },
          { role: "user", content: validateSummary
            ? "The response did not satisfy the requested schema or source validation. Return the complete corrected JSON object including headline, stocks and crypto with target and opinions (author, view, sourceIds), and internal events with exact sourceIds from the supplied messages. Escape quotes inside strings, include required commas, and omit reasoning and Markdown. Do not add new facts or sources."
            : "The response could not be parsed. Return the complete corrected JSON object using the requested schema, including headline, stocks and crypto with target and opinions (author, view, sourceIds). Escape quotes inside strings, include required commas, and omit reasoning and Markdown. Do not add new facts." },
        );
      }
      }
      throw new Error("AI summary JSON retry exhausted");
    },
  });
  };

  const providers = getAlphaSummaryRequestProviders(env);
  const backup = getSummaryBackupProvider(env);
  // Without a usable backup the main model keeps the whole deadline.
  const unavailable = backup ? summaryBackupUnavailable(env) : "disabled";
  try {
    const result = await run(providers, unavailable ? timeoutMs : Math.round(timeoutMs * PRIMARY_DEADLINE_SHARE));
    return { summary: result.value, provider: result.provider };
  } catch (error) {
    const reason = summaryFailureReason(error);
    if (!backup || unavailable === "disabled" || !canUseSummaryBackup(reason)) throw error;
    const event = { event: "alpha_summary.fallback", scope, primary: providers[0].model, reason, backup: backup.model };
    if (unavailable) {
      console.warn(JSON.stringify({ ...event, result: "skipped", backupReason: unavailable }));
      throw error;
    }
    const backupStartedAt = Date.now();
    try {
      const result = await run([backup], timeoutMs, true);
      console.warn(JSON.stringify({ ...event, result: "success", durationMs: Date.now() - backupStartedAt }));
      return { summary: result.value, provider: result.provider };
    } catch (backupError) {
      console.warn(JSON.stringify({ ...event, result: "failed", durationMs: Date.now() - backupStartedAt,
        backupReason: backupError instanceof GoogleCapacityError ? backupError.reason : summaryFailureReason(backupError),
        error: summaryFailureDetail(backupError, env) }));
      // The page explains the main model's failure.
      throw error;
    }
  }
}

export type AlphaSummaryRequest = {
  force?: boolean;
  now?: Date;
  env?: EnvLike;
  scope?: AlphaSummaryScope;
  audience?: AlphaSummaryAudience;
};

const alphaSummaryFlights = new Map<string, Promise<unknown>>();

export function runAlphaSummarySingleFlight<T>(
  key: string,
  factory: () => Promise<T>,
): Promise<T> {
  const existing = alphaSummaryFlights.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  const created = factory();
  const run = created.finally(() => {
    if (alphaSummaryFlights.get(key) === run) {
      alphaSummaryFlights.delete(key);
    }
  });
  alphaSummaryFlights.set(key, run);
  return run;
}

/** The newest stored summary for this scope and whether it still counts as fresh. Never calls a model. */
function readScopeSummary({ period, model, now, env, db }: {
  period: AlphaSummaryPeriod; model: string; now: Date; env: EnvLike; db: DatabaseSync;
}) {
  const isSignals = period.audience === "signals";
  let cached = readCachedSummary(period.key, db);
  if (!cached?.summary) {
    const previous = db.prepare(`
      select period_key from alpha_summary_cache
      where summary_json is not null and json_extract(period_json, '$.scope') = ?
        and coalesce(json_extract(period_json, '$.audience'), 'signals') = ?
      order by updated_at desc limit 1
    `).get(period.scope, period.audience) as DbRow | undefined;
    if (previous) cached = readCachedSummary(stringValue(previous.period_key), db) ?? cached;
  }
  const currentFormat = Boolean(cached) &&
    (!isSignals || cached!.period.signalContentVersion === SIGNAL_SUMMARY_CONTENT_VERSION) &&
    (hasAlphaSummaryTargetGroups(cached!.summary) || cached!.status === "error");
  const fresh = currentFormat &&
    (isCurrentSummaryModel(cached!.model, model, env) || (isSignals && cached!.status === "error")) &&
    shouldReuseCachedAlphaSummary({ snapshot: cached!, now, env, scope: period.scope });
  // Good enough to show while a newer one is made: right format and younger than two refresh intervals.
  const generatedMs = timeValue(cached?.generatedAt);
  const presentable = Boolean(cached?.summary) && currentFormat && generatedMs > 0 &&
    now.getTime() - generatedMs < 2 * getAlphaSummaryRefreshIntervalMs(env, period.scope);
  // A failed attempt already has its own five-minute pause (last_attempt_at); the lease adds one for the other outcomes.
  const gap = presentable && cached!.status !== "error";
  return { cached, fresh, presentable, gap };
}

/** The lease could not be taken and there is nothing to show meanwhile. */
type HeldElsewhere = { held: SummaryRefreshClaim["state"] };
type InternalRequest = AlphaSummaryRequest & {
  /** A lease the caller already holds. */
  owner?: string;
  /** Generate even if the lease table cannot be used. */
  unleased?: boolean;
};

async function getOrCreateAlphaSummaryInternal(request: InternalRequest): Promise<AlphaSummarySnapshot | HeldElsewhere> {
  const { force = false, now = new Date(), env = process.env, unleased = false } = request;
  const scope = normalizeAlphaSummaryScope(request.scope);
  const audience = normalizeAlphaSummaryAudience(request.audience);
  const period = getAlphaSummaryPeriod({ now, env, scope, audience });
  const model = getPreferredAlphaSummaryProvider(env)?.model ?? getAlphaSummaryModel(env);
  const db = openAlphaSummaryDb(getAlphaSummaryDbPath(env), audience);
  try {
    const read = () => readScopeSummary({ period, model, now, env, db });
    const generate = (cached: AlphaSummarySnapshot | null) => generateAlphaSummary({ force, env, period, model, cached, db });
    const stored = read();
    const { presentable, gap } = stored;
    let { cached, fresh } = stored;
    if (cached && fresh && !force) return cached;
    // Without a provider no model is called, so there is nothing to guard.
    if (getAlphaSummaryRequestProviders(env).length === 0) return await generate(cached);

    const key = `${audience}:${scope}`;
    let owner = request.owner && renewSummaryRefresh(db, key, request.owner) ? request.owner : null;
    if (!owner) {
      const claim = claimSummaryRefresh(db, key, { now: now.getTime(), gap, force });
      if (claim.state === "claimed") owner = claim.owner;
      else if (!force && cached && presentable) return cached;
      else if (!force && !unleased) return { held: claim.state };
    }
    if (!owner) return await generate(cached);
    return await holdSummaryRefresh(db, key, owner, async () => {
      // Another process may have finished between the first read and the claim.
      ({ cached, fresh } = read());
      return cached && fresh && !force ? cached : generate(cached);
    });
  } finally {
    db.close();
  }
}

async function generateAlphaSummary({ force, env, period, model, cached, db }: {
  force: boolean; env: EnvLike; period: AlphaSummaryPeriod; model: string;
  cached: AlphaSummarySnapshot | null; db: DatabaseSync;
}): Promise<AlphaSummarySnapshot> {
  const providers = getAlphaSummaryRequestProviders(env);
  const isSignals = period.audience === "signals";
  const { items, sourceCounts, coverage } = await collectAlphaSummaryItems(period, env);
  const inputHash = inputHashForItems(items);
  if (
    !force && cached?.status === "cached" && cached.period.key === period.key &&
    isCurrentSummaryModel(cached.model, model, env) && hasAlphaSummaryTargetGroups(cached.summary) &&
    (!isSignals || cached.period.signalContentVersion === SIGNAL_SUMMARY_CONTENT_VERSION)
  ) {
    const previous = db.prepare(
      "select input_hash from alpha_summary_cache where period_key = ?",
    ).get(period.key) as DbRow | undefined;
    if (previous?.input_hash === inputHash) return cached;
  }
  if (items.length === 0) {
    return {
      success: true,
      status: "empty",
      configured: providers.length > 0,
      period,
      generatedAt: null,
      model,
      itemCount: 0,
      sourceCounts,
      summary: null,
      error: null,
      ...(isSignals ? { lastAttemptAt: null, coverage } : {}),
    };
  }

  if (providers.length === 0) {
    return {
      success: false,
      status: "needs_key",
      configured: false,
      period,
      generatedAt: cached?.generatedAt ?? null,
      model,
      itemCount: items.length,
      sourceCounts,
      summary: cached?.summary ?? null,
      error:
        "AI 总结还没有配置模型密钥",
      ...(isSignals ? {
        lastAttemptAt: null,
        coverage: cached?.summary ? cached.coverage : coverage,
        itemCount: cached?.summary ? cached.itemCount : items.length,
        sourceCounts: cached?.summary ? cached.sourceCounts : sourceCounts,
      } : {}),
    };
  }

  try {
    const { summary, provider } = await requestAiSummary({
      prompt: buildAlphaSummaryPrompt({ period, items,
        ...(isSignals ? {
          previousEvents: prepareSignalSummaryPreviousEvents({ period, previous: cached }),
          previousGeneratedAt: cached?.generatedAt ?? null,
        } : {}),
      }),
      env,
      scope: period.scope,
      ...(isSignals ? { validateSummary: (result: AlphaSummaryContent) => {
        if (!Array.isArray(result.events)) throw new Error("Signal summary must return event tracking cards");
        const events = bindSignalSummaryEvidence(mapReferencedEventSourceIds(result.events, items) as SignalSummaryEvent[], items);
        if (result.events.length > 0 && events.length === 0) {
          throw new Error("Signal summary events do not cite supplied original messages");
        }
        return { ...result, events };
      } } : {}),
    });
    const completedAt = new Date().toISOString();
    const linkedSummary = bindAlphaSummaryOpinionSources(summary, items);
    const completedSummary = isSignals ? {
      ...linkedSummary,
      ...reconcileSignalSummaryContinuity({ events: linkedSummary.events ?? [], items, period, previous: cached, generatedAt: completedAt }),
    } : linkedSummary;
    const snapshot: AlphaSummarySnapshot = {
      success: true,
      status: "generated",
      configured: true,
      period,
      generatedAt: completedAt,
      model: provider.model,
      itemCount: items.length,
      sourceCounts,
      summary: completedSummary,
      error: null,
      ...(isSignals ? { lastAttemptAt: completedAt, coverage } : {}),
    };
    writeCachedSummary(snapshot, inputHash, db);
    return snapshot;
  } catch (error) {
    // The page gets short Chinese text; the original error stays here.
    console.warn(JSON.stringify({ event: "alpha_summary.failed", scope: period.scope, model,
      reason: summaryFailureReason(error), error: summaryFailureDetail(error, env) }));
    const snapshot: AlphaSummarySnapshot = {
      success: false,
      status: "error",
      configured: true,
      period,
      generatedAt: new Date().toISOString(),
      model,
      itemCount: items.length,
      sourceCounts,
      summary: cached?.summary ?? null,
      error: summaryFailureText(error),
      ...(isSignals ? {
        generatedAt: cached?.generatedAt ?? null,
        lastAttemptAt: new Date().toISOString(),
        model: cached?.summary ? cached.model : model,
        itemCount: cached?.summary ? cached.itemCount : items.length,
        sourceCounts: cached?.summary ? cached.sourceCounts : sourceCounts,
        coverage: cached?.summary ? cached.coverage : coverage,
      } : {}),
    };
    writeCachedSummary(snapshot, inputHash, db);
    return snapshot;
  }
}

const HELD_POLL_MS = 1000;
const LEASE_UNUSABLE_AFTER_MS = 30_000;

async function runAlphaSummary(request: InternalRequest): Promise<AlphaSummarySnapshot> {
  const scope = normalizeAlphaSummaryScope(request.scope);
  const audience = normalizeAlphaSummaryAudience(request.audience);
  let unleased = false;
  let usableAt = Date.now();
  // Waiting happens outside the single flight, so a forced run in this process never joins a waiting one.
  for (;;) {
    const result = await runAlphaSummarySingleFlight(`${audience}:${scope}`, () =>
      getOrCreateAlphaSummaryInternal({ ...request, scope, audience, unleased }));
    if (!("held" in result)) return withSummaryAuthorNames(result, request.env ?? process.env);
    if (result.held !== "unavailable") usableAt = Date.now();
    unleased = Date.now() - usableAt >= LEASE_UNUSABLE_AFTER_MS;
    await new Promise((resolve) => setTimeout(resolve, HELD_POLL_MS));
  }
}

export function getOrCreateAlphaSummary(request: AlphaSummaryRequest = {}): Promise<AlphaSummarySnapshot> {
  return runAlphaSummary(request);
}

/**
 * For page reads: a summary that is merely due for renewal is returned at once with its real generation time, and the
 * model runs after the response. `refreshing: true` means a generation is really under way, here or in another process.
 * A page waits for the model only when there is nothing usable to show.
 */
export async function getAlphaSummaryForDisplay(
  request: Omit<AlphaSummaryRequest, "force"> & {
    /** Runs the task once the response is out (`after` from next/server in routes). */
    schedule: (task: () => Promise<void>) => void;
  },
): Promise<AlphaSummarySnapshot> {
  const { schedule, now = new Date(), env = process.env } = request;
  const scope = normalizeAlphaSummaryScope(request.scope);
  const audience = normalizeAlphaSummaryAudience(request.audience);
  const period = getAlphaSummaryPeriod({ now, env, scope, audience });
  const model = getPreferredAlphaSummaryProvider(env)?.model ?? getAlphaSummaryModel(env);
  const key = `${audience}:${scope}`;
  const wait = () => runAlphaSummary({ now: request.now, env, scope, audience });
  const db = openAlphaSummaryDb(getAlphaSummaryDbPath(env), audience);
  let cached: AlphaSummarySnapshot;
  let claim: SummaryRefreshClaim;
  try {
    const stored = readScopeSummary({ period, model, now, env, db });
    if (stored.cached && stored.fresh) return withSummaryAuthorNames(stored.cached, env);
    if (!stored.cached || !stored.presentable || getAlphaSummaryRequestProviders(env).length === 0) return wait();
    cached = stored.cached;
    claim = claimSummaryRefresh(db, key, { now: now.getTime(), gap: stored.gap });
  } finally {
    db.close();
  }
  const named = withSummaryAuthorNames(cached, env);
  if (claim.state === "running") return { ...named, refreshing: true };
  // Tried a moment ago (nothing new to summarise, or a fallback model wrote it): asking again soon would change nothing.
  if (claim.state !== "claimed") return named;
  const { owner } = claim;
  schedule(async () => {
    // Failures are stored with the summary by the call itself; anything else is retried by a later read or the worker.
    try { await runAlphaSummary({ now: request.now, env, scope, audience, owner }); }
    catch (error) { console.warn("Summary background refresh failed", error instanceof Error ? error.message : error); }
  });
  return { ...named, refreshing: true };
}
