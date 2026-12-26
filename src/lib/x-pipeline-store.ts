import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import type {
  TwitterDashboardSnapshot,
  TwitterFeedItem,
  TwitterQuotedTweet,
  TwitterRealtimeUpdate,
  TwitterWatchAccount,
} from "@/lib/6551-twitter";
import type { TranslationNote } from "./translate.ts";
import { classifyXFeedSource } from "./x-feed-source.ts";
import { detect985ForTakeover, get985FailoverStatus } from './x-985-failover.ts';
import { getXOwnedReaderConfig } from './x-owned-reader-config.ts';
import {
  matchesXFeedTranslationSnapshot,
  isStaleXFeedTranslation,
  isStaleXQuotedTranslationCache,
  mergeXFeedItems,
  mergeXQuotedTweet,
  xFeedObservationSource,
  X_FEED_TRANSLATION_BASE,
  type XFeedWithTranslationBase,
  type XFeedTranslationSnapshot,
} from "./x-feed-merge.ts";
import {
  isUsefulTranslation,
  shouldTranslateText,
} from "./translation-quality.ts";
import {
  getXPipelineConfig,
  getXPipelineTrackedKeywords,
  isX6551WsEnabled,
  hasXPipelineDataSource,
} from "./x-pipeline-config.ts";

type DbValue = string | number | null;
type DbRow = Record<string, unknown>;
const EDITED_TWEET_REVISION_WINDOW_MS = 30 * 60 * 1000;
const MIN_EDITED_TWEET_REVISION_TEXT_LENGTH = 24;
const MIN_EDITED_TWEET_REVISION_PREFIX_LENGTH = 48;
const MIN_EDITED_TWEET_REVISION_PREFIX_RATIO = 0.45;
const MIN_EDITED_TWEET_REVISION_EDGE_LENGTH = 20;
const MIN_EDITED_TWEET_REVISION_EDGE_RATIO = 0.55;
const MIN_EDITED_TWEET_REVISION_REFERENCE_SIMILARITY = 0.58;
const SNAPSHOT_FEED_OVERFETCH_FACTOR = 5;
const SNAPSHOT_FEED_FETCH_LIMIT = 10000;
const SNAPSHOT_FEED_PAGE_MARGIN = 50;
const COLLAPSIBLE_MONITOR985_EVENT_TYPES = new Set([
  "NEW_TWEET",
  "NEW_TWEET_REPLY",
  "NEW_TWEET_QUOTE",
  "NEW_RETWEET",
]);

export type XPipelineAccountInput = {
  id?: number | null;
  username: string;
  name: string;
  profileUrl: string;
  avatar: string | null;
  note: string;
  tags?: string[];
};

export type XPipelineHealthInput = {
  scope: string;
  status:
    | "starting"
    | "connecting"
    | "connected"
    | "subscribed"
    | "live"
    | "stale"
    | "paused"
    | "needs_token"
    | "closed"
    | "error";
  detail: string;
};

export type XPipelineHealthStatus = XPipelineHealthInput & {
  updatedAt: string;
};

export type XHybridSourceInput = {
  sourceId: string;
  status: "ignored" | "pending" | "enriched" | "fallback" | "cooldown" | "error";
  detail: string;
  tweetId: string | null;
};

export type XHybridSourceStatus = XHybridSourceInput & {
  updatedAt?: string;
};

export type XHybridAccountFetchStatus = {
  username: string;
  lastFetchedAt: string | null;
  nextAllowedAt: string | null;
  isCoolingDown: boolean;
};

export type XHybridTweetFetchStateInput = {
  tweetId: string;
  status: "success" | "low_quality" | "empty" | "error";
  detail: string;
  fetchedAt?: string;
};

export type XHybridTweetFetchState = XHybridTweetFetchStateInput & {
  fetchedAt: string;
  updatedAt: string;
};

let sharedDb: DatabaseSync | null = null;

function nowIso() {
  return new Date().toISOString();
}

function run(stmt: StatementSync, ...values: DbValue[]) {
  return stmt.run(...values);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function timeValue(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isoDateString(value: unknown): string {
  const raw = stringValue(value);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw;
}

function compareFeedRowsByTime(left: DbRow, right: DbRow): number {
  return (
    timeValue(right.low_frequency_collected_at ?? right.created_at) - timeValue(left.low_frequency_collected_at ?? left.created_at) ||
    timeValue(right.updated_at) - timeValue(left.updated_at)
  );
}

function normalizeRevisionText(value: unknown): string {
  return stringValue(value)
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripTweetStatusUrls(value: string): string {
  return value.replace(
    /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/\s?#]+\/status\/\d+(?:[/?#][^\s]*)?/gi,
    " ",
  );
}

function tweetStatusIdsFromText(value: string): string[] {
  const ids: string[] = [];
  for (const match of value.matchAll(
    /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/\s?#]+\/status\/(\d+)/gi,
  )) {
    if (match[1]) ids.push(match[1]);
  }
  return ids;
}

function referencedTweetKey(row: DbRow): string {
  const quotedTweet = parseQuotedTweet(row.quoted_tweet_json);
  if (quotedTweet?.id) return `tweet:${quotedTweet.id}`;

  const ownId = stringValue(row.id);
  const ownUrlIds = new Set(tweetStatusIdsFromText(stringValue(row.tweet_url)));
  for (const id of tweetStatusIdsFromText(stringValue(row.text))) {
    if (id && id !== ownId && !ownUrlIds.has(id)) {
      return `tweet:${id}`;
    }
  }
  return "";
}

function revisionSimilarityText(value: string): string {
  return stripTweetStatusUrls(value).replace(/\s+/g, "").toLowerCase();
}

function characterGramSet(value: string): Set<string> {
  if (!value) return new Set();
  if (value.length <= 2) return new Set([value]);
  const grams = new Set<string>();
  for (let index = 0; index <= value.length - 2; index += 1) {
    grams.add(value.slice(index, index + 2));
  }
  return grams;
}

function revisionTextSimilarity(left: string, right: string): number {
  const leftText = revisionSimilarityText(left);
  const rightText = revisionSimilarityText(right);
  if (!leftText || !rightText) return 0;
  if (leftText === rightText) return 1;

  const leftGrams = characterGramSet(leftText);
  const rightGrams = characterGramSet(rightText);
  if (!leftGrams.size || !rightGrams.size) return 0;

  let shared = 0;
  for (const gram of leftGrams) {
    if (rightGrams.has(gram)) shared += 1;
  }
  return (shared * 2) / (leftGrams.size + rightGrams.size);
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function commonSuffixLength(
  left: string,
  right: string,
  sharedPrefixLength: number,
): number {
  const limit = Math.min(left.length, right.length) - sharedPrefixLength;
  let offset = 0;
  while (
    offset < limit &&
    left[left.length - 1 - offset] === right[right.length - 1 - offset]
  ) {
    offset += 1;
  }
  return offset;
}

function isMonitor985TweetEventRow(row: DbRow): boolean {
  return (
    COLLAPSIBLE_MONITOR985_EVENT_TYPES.has(stringValue(row.event_type)) &&
    /^985monitor\s*\//i.test(stringValue(row.query_label))
  );
}

function isLikelyEditedTweetRevision(newer: DbRow, older: DbRow): boolean {
  if (!isMonitor985TweetEventRow(newer) || !isMonitor985TweetEventRow(older)) {
    return false;
  }
  if (stringValue(newer.account_username_key) !== stringValue(older.account_username_key)) {
    return false;
  }

  const newerTime = timeValue(newer.created_at);
  const olderTime = timeValue(older.created_at);
  if (!newerTime || !olderTime) return false;
  const deltaMs = Math.abs(newerTime - olderTime);
  if (deltaMs > EDITED_TWEET_REVISION_WINDOW_MS) return false;

  const newerText = normalizeRevisionText(newer.text);
  const olderText = normalizeRevisionText(older.text);
  if (
    newerText.length < MIN_EDITED_TWEET_REVISION_TEXT_LENGTH ||
    olderText.length < MIN_EDITED_TWEET_REVISION_TEXT_LENGTH
  ) {
    return false;
  }

  if (newerText === olderText) {
    return true;
  }

  if (newerText.includes(olderText) || olderText.includes(newerText)) {
    return true;
  }

  const newerReferenceKey = referencedTweetKey(newer);
  if (
    newerReferenceKey &&
    newerReferenceKey === referencedTweetKey(older) &&
    revisionTextSimilarity(newerText, olderText) >=
      MIN_EDITED_TWEET_REVISION_REFERENCE_SIMILARITY
  ) {
    return true;
  }

  const sharedPrefixLength = commonPrefixLength(newerText, olderText);
  const shorterLength = Math.min(newerText.length, olderText.length);
  if (
    sharedPrefixLength >= MIN_EDITED_TWEET_REVISION_PREFIX_LENGTH &&
    sharedPrefixLength / shorterLength >= MIN_EDITED_TWEET_REVISION_PREFIX_RATIO
  ) {
    return true;
  }

  const sharedEdgeLength =
    sharedPrefixLength +
    commonSuffixLength(newerText, olderText, sharedPrefixLength);
  return (
    sharedEdgeLength >= MIN_EDITED_TWEET_REVISION_EDGE_LENGTH &&
    sharedEdgeLength / shorterLength >= MIN_EDITED_TWEET_REVISION_EDGE_RATIO
  );
}

/** Rows come newest first, so the first `limit` kept rows never depend on the rows after them. */
function collapseEditedTweetRevisionRows(rows: DbRow[], limit: number): DbRow[] {
  const kept: DbRow[] = [];
  // Only two 985 rows of one author can be revisions of each other.
  const comparableByAccount = new Map<string, DbRow[]>();
  for (const row of rows) {
    if (kept.length >= limit) break;
    if (isMonitor985TweetEventRow(row)) {
      const key = stringValue(row.account_username_key);
      const comparable = comparableByAccount.get(key) ?? [];
      if (comparable.some((newer) => isLikelyEditedTweetRevision(newer, row))) continue;
      comparable.push(row);
      comparableByAccount.set(key, comparable);
    }
    kept.push(row);
  }
  return kept;
}

// Everything toFeedItem and the revision check read. raw_json (a third of the table) is left out on purpose.
const SNAPSHOT_FEED_COLUMNS = [
  "id", "account_username_key", "username", "display_name", "profile_url", "user_avatar", "tweet_url", "text",
  "created_at", "event_type", "origin", "query_label", "hashtags_json", "likes", "retweets", "replies", "quotes",
  "views", "translation_json", "updated_at", "media_json", "quoted_tweet_json", "content_source", "content_complete",
  "content_version", "low_frequency_collected_at", "first_source",
].map((column) => `f.${column}`).join(", ");
const ISO_UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * True when no row after this page could still enter the first `limit` rows: the page is full, enough rows were
 * kept, and the last kept one is newer than the page's oldest key. SQLite orders the keys as text, so an oldest key
 * in another time format proves nothing.
 */
function isSnapshotPageEnough(rows: DbRow[], kept: DbRow[], limit: number): boolean {
  if (kept.length < limit) return false;
  const oldest = rows.at(-1);
  const key = stringValue(oldest?.low_frequency_collected_at ?? oldest?.created_at);
  const last = kept[limit - 1];
  return ISO_UTC_TIME.test(key) &&
    timeValue(last.low_frequency_collected_at ?? last.created_at) > Date.parse(key);
}

function normalizeSnapshotFeedLimit(limit: number) {
  const parsed = Math.floor(Number(limit));
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function snapshotFeedFetchLimit(limit: number) {
  if (limit <= 0) return 0;
  return Math.min(
    SNAPSHOT_FEED_FETCH_LIMIT,
    Math.max(limit, limit * SNAPSHOT_FEED_OVERFETCH_FACTOR),
  );
}

function jsonString(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseMediaArray(raw: unknown): TwitterFeedItem["media"] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is TwitterFeedItem["media"][number] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const media = item as Record<string, unknown>;
      return typeof media.previewUrl === "string" && media.previewUrl.length > 0;
    });
  } catch {
    return [];
  }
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

function cleanStoredTranslationText(text: string): string {
  let cleaned = text
    .trim()
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/&lt;think&gt;[\s\S]*?(?:&lt;\/think&gt;|$)/gi, "")
    .trim();
  const finalMarker = cleaned.match(
    /(?:最终翻译|最终译文|翻译结果|翻译|译文|translation|final translation)\s*[:：]\s*([\s\S]+)$/i,
  );
  if (finalMarker?.[1]) {
    cleaned = finalMarker[1].trim();
  }
  return cleaned
    .replace(/^```(?:\w+)?/i, "")
    .replace(/```$/i, "")
    .trim()
    .replace(/^[“”"']+|[“”"']+$/g, "")
    .trim();
}

function parseTranslation(raw: unknown): TwitterFeedItem["translation"] {
  const parsed = parseJsonObject(raw);
  if (!parsed || typeof parsed.text !== "string") {
    return parsed as TwitterFeedItem["translation"];
  }
  return {
    ...parsed,
    text: cleanStoredTranslationText(parsed.text),
  } as TwitterFeedItem["translation"];
}

function parseQuotedTweet(raw: unknown): TwitterQuotedTweet | null {
  const parsed = parseJsonObject(raw);
  if (!parsed || typeof parsed.id !== "string" || !parsed.id) return null;
  const text = stringValue(parsed.text);
  const username = stringValue(parsed.username);
  const translation = parsed.translation as TwitterQuotedTweet["translation"];
  return {
    id: stringValue(parsed.id),
    text,
    createdAt: stringValue(parsed.createdAt),
    username,
    displayName: stringValue(parsed.displayName),
    profileUrl: stringValue(parsed.profileUrl),
    userAvatar: stringValue(parsed.userAvatar) || fallbackXAvatar(username),
    tweetUrl: stringValue(parsed.tweetUrl),
    media: Array.isArray(parsed.media)
      ? (parsed.media as TwitterQuotedTweet["media"]).filter(
          (item) =>
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof item.previewUrl === "string" &&
            item.previewUrl.length > 0,
        )
      : [],
    translation: isUsefulTranslation(text, translation) ? translation : null,
    relation:
      parsed.relation === "reply" || parsed.relation === "quote"
        ? parsed.relation
        : "quote",
    ...(nullableString(parsed.contentSource) ? { contentSource: stringValue(parsed.contentSource) } : {}),
    ...(typeof parsed.contentComplete === "boolean" ? { contentComplete: parsed.contentComplete } : {}),
    ...(nullableString(parsed.contentVersion) ? { contentVersion: stringValue(parsed.contentVersion) } : {}),
  };
}

function isCompleteQuotedTweet(
  quotedTweet: TwitterQuotedTweet | null | undefined,
): quotedTweet is TwitterQuotedTweet {
  return Boolean(
    quotedTweet?.id &&
      (quotedTweet.text.trim() || (quotedTweet.media?.length ?? 0) > 0),
  );
}

function sanitizeUsername(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

function accountKey(raw: string): string {
  return sanitizeUsername(raw).toLowerCase();
}

function fallbackProfileUrl(username: string): string {
  return username ? `https://x.com/${username}` : "#";
}

function fallbackAvatar(): string {
  return "";
}

function fallbackXAvatar(username: string): string {
  return username ? `https://unavatar.io/twitter/${username}` : "";
}

function isFallbackAvatarUrl(value: string): boolean {
  return /unavatar\.io\/(?:twitter|x)\//i.test(value);
}

function preferredAvatar({
  incoming,
  cached,
}: {
  incoming: string;
  cached: string;
}) {
  if (incoming && !isFallbackAvatarUrl(incoming)) return incoming;
  if (cached) return cached;
  return incoming || fallbackAvatar();
}

function accountAvatarFor(
  usernameKey: string,
  db: DatabaseSync,
): string {
  const row = db
    .prepare("select avatar from x_accounts where username_key = ?")
    .get(usernameKey) as DbRow | undefined;
  return stringValue(row?.avatar);
}

export function openXPipelineDb(path = getXPipelineConfig().dbPath) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    // Concurrent workers can hold a lock even during WAL initialization.
    db.exec("pragma busy_timeout = 5000");
    db.exec("pragma journal_mode = wal");
    db.exec("pragma synchronous = normal");
    initXPipelineDb(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function getXPipelineDb() {
  if (!sharedDb) {
    sharedDb = openXPipelineDb();
  }
  return sharedDb;
}

export function closeXPipelineDb() {
  if (!sharedDb) return;
  sharedDb.close();
  sharedDb = null;
}

export function initXPipelineDb(db: DatabaseSync) {
  db.exec(`
    create table if not exists x_accounts (
      username_key text primary key,
      username text not null,
      remote_id integer,
      name text not null,
      profile_url text not null,
      avatar text,
      note text not null default '',
      tags_json text not null default '[]',
      enabled integer not null default 1,
      last_event_at text,
      last_error text,
      updated_at text not null
    );

    create table if not exists x_feed (
      id text primary key,
      account_username_key text not null,
      username text not null,
      display_name text not null,
      profile_url text not null,
      user_avatar text not null,
      tweet_url text not null,
      text text not null,
      created_at text not null,
      event_type text not null,
      origin text not null,
      query_label text not null,
      hashtags_json text not null default '[]',
      likes integer not null default 0,
      retweets integer not null default 0,
      replies integer not null default 0,
      quotes integer not null default 0,
      views integer not null default 0,
      media_json text not null default '[]',
      quoted_tweet_json text,
      translation_json text,
      remark text not null default '',
      raw_json text not null default '{}',
      inserted_at text not null,
      updated_at text not null,
      first_source text
    );

    create table if not exists x_health (
      scope text primary key,
      status text not null,
      detail text not null,
      updated_at text not null
    );

    create table if not exists x_feed_observations (
      tweet_id text not null,
      source text not null,
      author_username text not null,
      first_seen_at text not null,
      last_seen_at text not null,
      content_complete integer,
      primary key (tweet_id, source)
    );

    create table if not exists x_translation_leases (
      tweet_id text primary key,
      owner text not null,
      expires_at_ms integer not null
    );

    create table if not exists x_quoted_tweets (
      id text primary key,
      quoted_tweet_json text not null,
      inserted_at text not null,
      updated_at text not null
    );

    create table if not exists x_hybrid_sources (
      source_id text primary key,
      status text not null,
      detail text not null,
      tweet_id text,
      updated_at text not null
    );

    create table if not exists x_hybrid_account_fetches (
      username_key text primary key,
      username text not null,
      fetched_at text not null,
      updated_at text not null
    );

    create table if not exists x_hybrid_tweet_fetches (
      tweet_id text primary key,
      status text not null,
      detail text not null default '',
      fetched_at text not null,
      updated_at text not null
    );

    create table if not exists x_api_usage_daily (
      date_key text primary key,
      time_zone text not null,
      points_used integer not null default 0,
      authorized integer not null default 0,
      authorized_at text,
      updated_at text not null
    );

    create table if not exists x_api_usage_events (
      id integer primary key autoincrement,
      date_key text not null,
      kind text not null,
      points integer not null,
      status text not null,
      detail text not null default '',
      created_at text not null
    );

    create index if not exists x_feed_created_at_idx
      on x_feed(created_at desc);
    create index if not exists x_feed_updated_at_idx
      on x_feed(updated_at);
    create index if not exists x_feed_account_idx
      on x_feed(account_username_key, created_at desc);
  `);
  try {
    db.exec("alter table x_feed add column media_json text not null default '[]'");
  } catch {}
  try {
    db.exec("alter table x_feed add column quoted_tweet_json text");
  } catch {}
  const feedColumns = new Set(db.prepare("pragma table_info(x_feed)").all().map((row) => row.name));
  for (const [name, sqlType] of [["content_source", "text"], ["content_complete", "integer"], ["content_version", "text"], ["low_frequency_collected_at", "text"]]) {
    if (!feedColumns.has(name)) db.exec(`alter table x_feed add column ${name} ${sqlType}`);
  }
  if (!feedColumns.has("first_source")) {
    try {
      db.exec("alter table x_feed add column first_source text");
    } catch (error) {
      // Several workers can open the same pre-rollout database at startup.
      if (!db.prepare("pragma table_info(x_feed)").all().some((row) => row.name === "first_source")) {
        throw error;
      }
    }
  }
  db.exec("create index if not exists x_feed_display_time_idx on x_feed(coalesce(low_frequency_collected_at, created_at) desc, updated_at desc)");
}

export function getXHybridAccountFetchStatus(
  username: string,
  options: {
    cooldownMs: number;
    now?: Date;
    db?: DatabaseSync;
  },
): XHybridAccountFetchStatus {
  const cleanUsername = sanitizeUsername(username);
  const usernameKey = accountKey(cleanUsername);
  if (!usernameKey) {
    return {
      username: cleanUsername,
      lastFetchedAt: null,
      nextAllowedAt: null,
      isCoolingDown: false,
    };
  }

  const db = options.db ?? getXPipelineDb();
  const row = db
    .prepare("select * from x_hybrid_account_fetches where username_key = ?")
    .get(usernameKey);
  const lastFetchedAt = nullableString(row?.fetched_at);
  const lastFetchedMs = lastFetchedAt ? Date.parse(lastFetchedAt) : Number.NaN;
  if (!Number.isFinite(lastFetchedMs) || options.cooldownMs <= 0) {
    return {
      username: stringValue(row?.username) || cleanUsername,
      lastFetchedAt,
      nextAllowedAt: null,
      isCoolingDown: false,
    };
  }

  const nextAllowedMs = lastFetchedMs + options.cooldownMs;
  const nowMs = options.now?.getTime() ?? Date.now();
  return {
    username: stringValue(row?.username) || cleanUsername,
    lastFetchedAt,
    nextAllowedAt: new Date(nextAllowedMs).toISOString(),
    isCoolingDown: nowMs < nextAllowedMs,
  };
}

export function markXHybridAccountFetched(
  username: string,
  fetchedAt = nowIso(),
  db = getXPipelineDb(),
) {
  const cleanUsername = sanitizeUsername(username);
  const usernameKey = accountKey(cleanUsername);
  if (!usernameKey) return;

  run(
    db.prepare(`
      insert into x_hybrid_account_fetches(username_key, username, fetched_at, updated_at)
      values (?, ?, ?, ?)
      on conflict(username_key) do update set
        username = excluded.username,
        fetched_at = excluded.fetched_at,
        updated_at = excluded.updated_at
    `),
    usernameKey,
    cleanUsername,
    fetchedAt,
    nowIso(),
  );
}

export function getXHybridTweetFetchState(
  tweetId: string,
  db = getXPipelineDb(),
): XHybridTweetFetchState | null {
  const row = db
    .prepare("select * from x_hybrid_tweet_fetches where tweet_id = ?")
    .get(tweetId);
  if (!row) return null;
  return {
    tweetId: stringValue(row.tweet_id),
    status: stringValue(row.status) as XHybridTweetFetchState["status"],
    detail: stringValue(row.detail),
    fetchedAt: stringValue(row.fetched_at),
    updatedAt: stringValue(row.updated_at),
  };
}

export function markXHybridTweetFetch(
  input: XHybridTweetFetchStateInput,
  db = getXPipelineDb(),
) {
  const fetchedAt = input.fetchedAt || nowIso();
  run(
    db.prepare(`
      insert into x_hybrid_tweet_fetches(tweet_id, status, detail, fetched_at, updated_at)
      values (?, ?, ?, ?, ?)
      on conflict(tweet_id) do update set
        status = excluded.status,
        detail = excluded.detail,
        fetched_at = excluded.fetched_at,
        updated_at = excluded.updated_at
    `),
    input.tweetId,
    input.status,
    input.detail,
    fetchedAt,
    fetchedAt,
  );
}

export function getXHybridTweetFetchDecision(
  tweetId: string,
  options: {
    db?: DatabaseSync;
    now?: Date;
    successCooldownMs?: number;
    lowQualityCooldownMs?: number;
    emptyCooldownMs?: number;
    errorCooldownMs?: number;
  } = {},
): {
  allowed: boolean;
  reason:
    | "no-history"
    | "success-cooldown"
    | "low-quality-cooldown"
    | "empty-cooldown"
    | "error-cooldown"
    | "cooldown-expired";
  state: XHybridTweetFetchState | null;
} {
  const state = getXHybridTweetFetchState(tweetId, options.db);
  if (!state) {
    return { allowed: true, reason: "no-history", state: null };
  }
  const nowMs = options.now?.getTime() ?? Date.now();
  const fetchedMs = Date.parse(state.fetchedAt);
  const cooldownMs =
    state.status === "success"
      ? options.successCooldownMs ?? 6 * 60 * 60_000
      : state.status === "low_quality"
        ? options.lowQualityCooldownMs ?? 6 * 60 * 60_000
        : state.status === "empty"
          ? options.emptyCooldownMs ?? 60 * 60_000
          : options.errorCooldownMs ?? 30 * 60_000;
  const active = Number.isFinite(fetchedMs) && nowMs < fetchedMs + cooldownMs;
  if (active) {
    return {
      allowed: false,
      reason:
        state.status === "success"
          ? "success-cooldown"
          : state.status === "low_quality"
            ? "low-quality-cooldown"
            : state.status === "empty"
              ? "empty-cooldown"
              : "error-cooldown",
      state,
    };
  }
  return { allowed: true, reason: "cooldown-expired", state };
}

export function getXHybridSourceStatus(
  sourceId: string,
  db = getXPipelineDb(),
): XHybridSourceStatus | null {
  const row = db
    .prepare("select * from x_hybrid_sources where source_id = ?")
    .get(sourceId);
  if (!row) return null;
  return {
    sourceId: stringValue(row.source_id),
    status: stringValue(row.status) as XHybridSourceStatus["status"],
    detail: stringValue(row.detail),
    tweetId: nullableString(row.tweet_id),
    updatedAt: stringValue(row.updated_at),
  };
}

export function markXHybridSource(
  input: XHybridSourceInput,
  db = getXPipelineDb(),
) {
  run(
    db.prepare(`
      insert into x_hybrid_sources(source_id, status, detail, tweet_id, updated_at)
      values (?, ?, ?, ?, ?)
      on conflict(source_id) do update set
        status = excluded.status,
        detail = excluded.detail,
        tweet_id = excluded.tweet_id,
        updated_at = excluded.updated_at
    `),
    input.sourceId,
    input.status,
    input.detail,
    input.tweetId,
    nowIso(),
  );
}

export function upsertXPipelineAccount(
  input: XPipelineAccountInput,
  db = getXPipelineDb(),
) {
  const username = sanitizeUsername(input.username);
  const usernameKey = accountKey(username);
  if (!usernameKey) return;

  const updatedAt = nowIso();
  run(
    db.prepare(`
      insert into x_accounts
        (
          username_key, username, remote_id, name, profile_url, avatar, note,
          tags_json, enabled, updated_at
        )
      values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      on conflict(username_key) do update set
        username = excluded.username,
        remote_id = coalesce(excluded.remote_id, x_accounts.remote_id),
        name = excluded.name,
        profile_url = excluded.profile_url,
        avatar = case
          when trim(coalesce(excluded.avatar, '')) = '' then x_accounts.avatar
          when lower(excluded.avatar) like '%unavatar.io/twitter/%'
            and trim(coalesce(x_accounts.avatar, '')) != '' then x_accounts.avatar
          when lower(excluded.avatar) like '%unavatar.io/x/%'
            and trim(coalesce(x_accounts.avatar, '')) != '' then x_accounts.avatar
          else excluded.avatar
        end,
        note = excluded.note,
        tags_json = excluded.tags_json,
        enabled = 1,
        updated_at = excluded.updated_at
    `),
    usernameKey,
    username,
    input.id ?? null,
    input.name || username,
    input.profileUrl || fallbackProfileUrl(username),
    input.avatar || null,
    input.note || "",
    jsonString(input.tags ?? []),
    updatedAt,
  );
}

export function disableXPipelineAccountsExcept(
  usernames: string[],
  db = getXPipelineDb(),
) {
  const keys = Array.from(new Set(usernames.map(accountKey).filter(Boolean)));
  const updatedAt = nowIso();
  if (keys.length === 0) {
    run(db.prepare("update x_accounts set enabled = 0, updated_at = ?"), updatedAt);
    return;
  }

  const placeholders = keys.map(() => "?").join(", ");
  run(
    db.prepare(`
      update x_accounts
      set enabled = case when username_key in (${placeholders}) then 1 else 0 end,
          updated_at = ?
    `),
    ...keys,
    updatedAt,
  );
}

function upsertFeedItem(
  feedItem: TwitterFeedItem,
  eventType: string,
  remark: string,
  raw: Record<string, unknown>,
  db: DatabaseSync,
) {
  const username = sanitizeUsername(feedItem.username);
  const usernameKey = accountKey(username);
  if (!feedItem.id || !usernameKey) return;

  const observedItem = feedItem;
  db.exec("savepoint x_feed_upsert");
  try {
    // Reserve the SQLite writer before reading so another process cannot change
    // the original between field merge and commit. Savepoints also support callers
    // which already have an outer transaction.
    db.prepare("update x_feed set id = id where id = ?").run(feedItem.id);
    let existing = getXPipelineFeedItem(feedItem.id, db);
    const incomingSource = classifyXFeedSource(observedItem);
    let firstSource = existing ? classifyXFeedSource(existing) : incomingSource;
    if (existing && !existing.firstSource && firstSource !== "truth") {
      const earliest = db.prepare(`
        select source from x_feed_observations where tweet_id = ?
        order by first_seen_at, (source = ?) desc, source limit 1
      `).get(feedItem.id, firstSource === "x" ? "6551" : firstSource);
      if (earliest) {
        firstSource = earliest.source === "monitor985" || earliest.source === "owned-reader" ? earliest.source
          : earliest.source === "owned-reader-la" ? "owned-reader" : "x";
      }
    }
    const involves6551Wss = firstSource === "6551" || incomingSource === "6551";
    const cachedQuote = feedItem.quotedTweet?.id ? getXPipelineQuotedTweet(feedItem.quotedTweet.id, db) : null;
    if (isStaleXFeedTranslation(existing, feedItem)) {
      // Reject stale model input before it can participate in either the root
      // quote merge or the shared cache merge, including unversioned985quotes.
      if (existing?.quotedTweet) {
        const priorQuote = existing.quotedTweet;
        const currentCache = getXPipelineQuotedTweet(priorQuote.id, db);
        const currentQuote = mergeXQuotedTweet(priorQuote, currentCache);
        existing = { ...existing, quotedTweet: currentQuote ? { ...currentQuote, relation: priorQuote.relation } : null };
      }
      feedItem = { ...feedItem, translation: null, quotedTweet: existing?.quotedTweet ?? null };
    } else if (isStaleXQuotedTranslationCache(feedItem, cachedQuote) && cachedQuote) {
      // Another root can edit the shared context while this root remains
      // unchanged. Reject the model output and hydrate this root atomically.
      const priorQuote = existing?.quotedTweet?.id === cachedQuote.id ? existing.quotedTweet
        : feedItem.quotedTweet ? { ...feedItem.quotedTweet, translation: null } : null;
      const currentQuote = mergeXQuotedTweet(priorQuote, cachedQuote);
      const hydrated = currentQuote ? { ...currentQuote, relation: priorQuote?.relation ?? currentQuote.relation } : null;
      if (existing && existing.quotedTweet?.id === hydrated?.id) existing = { ...existing, quotedTweet: hydrated };
      feedItem = { ...feedItem, translation: null, quotedTweet: hydrated };
    } else if (feedItem.quotedTweet?.id) {
      // Resolve the referenced post from the shared cache before writing a new
      // root as well as an existing root. A new root has no local merge history.
      feedItem = { ...feedItem, quotedTweet: mergeXQuotedTweet(cachedQuote, feedItem.quotedTweet) };
    }
    feedItem = mergeXFeedItems(existing, feedItem);
    const updatedAt = nowIso();
    const quotedTweet = feedItem.quotedTweet;
    const incomingUserAvatar = feedItem.userAvatar || "";
    const resolvedUserAvatar = preferredAvatar({
      incoming: incomingUserAvatar,
      cached: accountAvatarFor(usernameKey, db),
    });
    const usefulTranslation = isUsefulTranslation(feedItem.text, feedItem.translation)
      ? feedItem.translation
      : null;
    const createdAt = isoDateString((involves6551Wss && existing?.createdAt) || feedItem.createdAt);
    const storedEventType = involves6551Wss && eventType === "NEW_TWEET" && existing?.eventType
      ? existing.eventType : eventType;
    run(db.prepare(`
      insert into x_feed_observations(tweet_id, source, author_username, first_seen_at, last_seen_at, content_complete)
      values (?, ?, ?, ?, ?, ?)
      on conflict(tweet_id, source) do update set
        author_username = excluded.author_username,
        last_seen_at = excluded.last_seen_at,
        content_complete = case when x_feed_observations.content_complete = 1 then 1
          else coalesce(excluded.content_complete, x_feed_observations.content_complete) end
    `), observedItem.id, xFeedObservationSource(observedItem), username, updatedAt, updatedAt,
      observedItem.contentComplete === undefined ? null : observedItem.contentComplete ? 1 : 0);
    if (isCompleteQuotedTweet(quotedTweet)) {
      upsertXPipelineQuotedTweet(quotedTweet, db);
    }
    run(
      db.prepare(`
        insert into x_feed
          (
            id, account_username_key, username, display_name, profile_url,
            user_avatar, tweet_url, text, created_at, event_type, origin,
            query_label, hashtags_json, likes, retweets, replies, quotes, views,
            media_json, quoted_tweet_json, translation_json, remark, raw_json,
            inserted_at, updated_at, content_source, content_complete, content_version, low_frequency_collected_at, first_source
          )
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(id) do update set
          account_username_key = excluded.account_username_key,
          username = excluded.username,
          display_name = excluded.display_name,
          profile_url = excluded.profile_url,
          user_avatar = case
            when lower(excluded.user_avatar) like '%unavatar.io/twitter/%'
              and trim(coalesce(x_feed.user_avatar, '')) != '' then x_feed.user_avatar
            when lower(excluded.user_avatar) like '%unavatar.io/x/%'
              and trim(coalesce(x_feed.user_avatar, '')) != '' then x_feed.user_avatar
            when trim(coalesce(json_extract(excluded.raw_json, '$.feedItem.userAvatar'), '')) != ''
              then excluded.user_avatar
            when trim(coalesce(x_feed.user_avatar, '')) != ''
              then x_feed.user_avatar
            else excluded.user_avatar
          end,
          tweet_url = excluded.tweet_url,
          text = excluded.text,
          created_at = excluded.created_at,
          event_type = excluded.event_type,
          origin = excluded.origin,
          query_label = excluded.query_label,
          hashtags_json = excluded.hashtags_json,
          likes = excluded.likes,
          retweets = excluded.retweets,
          replies = excluded.replies,
          quotes = excluded.quotes,
          views = excluded.views,
          media_json = excluded.media_json,
          quoted_tweet_json = excluded.quoted_tweet_json,
          translation_json = excluded.translation_json,
          remark = excluded.remark,
          raw_json = excluded.raw_json,
          content_source = excluded.content_source,
          content_complete = excluded.content_complete,
          content_version = excluded.content_version,
          first_source = coalesce(x_feed.first_source, excluded.first_source),
          updated_at = excluded.updated_at
      `),
      feedItem.id,
      usernameKey,
      username,
      feedItem.displayName || username,
      feedItem.profileUrl || fallbackProfileUrl(username),
      resolvedUserAvatar,
      feedItem.tweetUrl || fallbackProfileUrl(username),
      feedItem.text,
      createdAt,
      storedEventType,
      feedItem.origin,
      feedItem.queryLabel,
      jsonString(feedItem.hashtags),
      feedItem.likes,
      feedItem.retweets,
      feedItem.replies,
      feedItem.quotes,
      feedItem.views,
      jsonString(feedItem.media ?? []),
      feedItem.quotedTweet ? jsonString(feedItem.quotedTweet) : null,
      usefulTranslation ? jsonString(usefulTranslation) : null,
      remark,
      jsonString(raw),
      updatedAt,
      updatedAt,
      feedItem.contentSource || null,
      feedItem.contentComplete === undefined ? null : feedItem.contentComplete ? 1 : 0,
      feedItem.contentVersion || null,
      observedItem.lowFrequencyCollectedAt ?? null,
      firstSource,
    );

    run(
      db.prepare(`
        update x_accounts
        set
          last_event_at = case
            when last_event_at is null or ? > last_event_at then ?
            else last_event_at
          end,
          last_error = null,
          updated_at = ?
        where username_key = ?
      `),
      createdAt,
      createdAt,
      updatedAt,
      usernameKey,
    );
    const leaseOwner = (observedItem as XFeedWithTranslationBase)[X_FEED_TRANSLATION_BASE]?.leaseOwner;
    if (leaseOwner) releaseXPipelineTranslationLease(observedItem.id, leaseOwner, db);
    db.exec("release x_feed_upsert");
  } catch (error) {
    db.exec("rollback to x_feed_upsert");
    db.exec("release x_feed_upsert");
    throw error;
  }
}

export function listXPipelineFeedObservations(tweetId?: string, db = getXPipelineDb()) {
  const rows = tweetId
    ? db.prepare("select * from x_feed_observations where tweet_id = ? order by source").all(tweetId)
    : db.prepare("select * from x_feed_observations order by last_seen_at desc").all();
  return rows.map((row) => ({
    tweetId: stringValue(row.tweet_id), source: stringValue(row.source),
    authorUsername: stringValue(row.author_username), firstSeenAt: stringValue(row.first_seen_at),
    lastSeenAt: stringValue(row.last_seen_at),
    contentComplete: row.content_complete === null ? null : row.content_complete === 1,
  }));
}

export function acquireXPipelineTranslationLease(
  id: string, owner: string,
  options: { db?: DatabaseSync; nowMs?: number; ttlMs?: number } = {},
): boolean {
  if (!id || !owner) return false;
  const db = options.db ?? getXPipelineDb();
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.max(1, options.ttlMs ?? 10 * 60_000);
  return Number(db.prepare(`
    insert into x_translation_leases(tweet_id, owner, expires_at_ms) values (?, ?, ?)
    on conflict(tweet_id) do update set owner = excluded.owner, expires_at_ms = excluded.expires_at_ms
    where x_translation_leases.expires_at_ms <= ?
  `).run(id, owner, nowMs + ttlMs, nowMs).changes) === 1;
}

export function releaseXPipelineTranslationLease(id: string, owner: string, db = getXPipelineDb()): boolean {
  return Number(db.prepare("delete from x_translation_leases where tweet_id = ? and owner = ?").run(id, owner).changes) === 1;
}

export function upsertXPipelineQuotedTweet(
  quotedTweet: TwitterQuotedTweet,
  db = getXPipelineDb(),
) {
  if (!isCompleteQuotedTweet(quotedTweet)) return;
  quotedTweet = mergeXQuotedTweet(getXPipelineQuotedTweet(quotedTweet.id, db), quotedTweet) ?? quotedTweet;
  const updatedAt = nowIso();
  run(
    db.prepare(`
      insert into x_quoted_tweets(id, quoted_tweet_json, inserted_at, updated_at)
      values (?, ?, ?, ?)
      on conflict(id) do update set
        quoted_tweet_json = excluded.quoted_tweet_json,
        updated_at = excluded.updated_at
    `),
    quotedTweet.id,
    jsonString(quotedTweet),
    updatedAt,
    updatedAt,
  );
}

export function getXPipelineQuotedTweet(
  id: string,
  db = getXPipelineDb(),
): TwitterQuotedTweet | null {
  const row = db
    .prepare("select quoted_tweet_json from x_quoted_tweets where id = ?")
    .get(id) as DbRow | undefined;
  return row ? parseQuotedTweet(row.quoted_tweet_json) : null;
}

export function upsertXPipelineRealtimeUpdate(
  update: TwitterRealtimeUpdate,
  db = getXPipelineDb(),
) {
  const username = update.account || update.feedItem.username;
  const preservesAccount = classifyXFeedSource(update.feedItem) === "6551" &&
    db.prepare("select 1 from x_accounts where username_key = ?").get(accountKey(username));
  if (!preservesAccount) {
    upsertXPipelineAccount({
      username,
      name: update.displayName || update.feedItem.displayName,
      profileUrl: update.profileUrl || update.feedItem.profileUrl,
      avatar: update.feedItem.userAvatar,
      note: update.remark || "",
      tags: [],
    }, db);
  }
  upsertFeedItem(
    update.feedItem,
    update.eventType,
    update.remark,
    {
      eventType: update.eventType,
      account: update.account,
      displayName: update.displayName,
      createdAt: update.createdAt,
      profileUrl: update.profileUrl,
      remark: update.remark,
      feedItem: update.feedItem,
    },
    db,
  );
}

/**
 * Feed and observation only: unlike upsertXPipelineRealtimeUpdate this never inserts, re-enables or rewrites the
 * author row (note, tags, name stay as configured). Used by the LA signed push, which may only add tweets of
 * authors that are already followed.
 */
export function upsertXPipelineFeedOnly(
  update: TwitterRealtimeUpdate,
  db = getXPipelineDb(),
) {
  upsertFeedItem(
    update.feedItem,
    update.eventType,
    update.remark,
    {
      eventType: update.eventType,
      account: update.account,
      displayName: update.displayName,
      createdAt: update.createdAt,
      profileUrl: update.profileUrl,
      remark: update.remark,
      feedItem: update.feedItem,
    },
    db,
  );
}

export function listXPipelineTranslationCandidates(
  limit = 20,
  db = getXPipelineDb(),
  feedId?: string,
) {
  const scanLimit = Math.max(limit * 5, limit);
  return db
    .prepare(
      `
      select id, text, quoted_tweet_json, translation_json
      from x_feed
      where ${feedId === undefined ? "" : "id = ? and"}
        (trim(text) != '' or quoted_tweet_json is not null)
        and (
          translation_json is null
          or translation_json like '%"provider":"985monitor"%'
          or translation_json like '%"provider": "985monitor"%'
          or quoted_tweet_json is not null
        )
      order by created_at desc, updated_at desc
      limit ?
    `,
    )
    .all(...(feedId === undefined ? [scanLimit] : [feedId, scanLimit]))
    .filter((row) => {
      const text = stringValue(row.text);
      const quotedTweet = parseQuotedTweet(row.quoted_tweet_json);
      return (
        (shouldTranslateText(text) &&
          !isUsefulTranslation(text, parseTranslation(row.translation_json))) ||
        (Boolean(quotedTweet?.text?.trim()) &&
          shouldTranslateText(quotedTweet?.text ?? "") &&
          !isUsefulTranslation(quotedTweet?.text ?? "", quotedTweet?.translation))
      );
    })
    .slice(0, limit)
    .map((row) => ({
      id: stringValue(row.id),
      text: stringValue(row.text),
    }));
}

export function setXPipelineFeedTranslation(
  id: string,
  translation: TranslationNote | null,
  db = getXPipelineDb(),
  quotedTweet?: TwitterQuotedTweet | null,
  expected?: XFeedTranslationSnapshot,
): boolean {
  db.exec("savepoint x_translation_cas");
  try {
    db.prepare("update x_feed set id = id where id = ?").run(id);
    const current = getXPipelineFeedItem(id, db);
    if (!current || (expected && !matchesXFeedTranslationSnapshot(current, expected))) {
      db.exec("release x_translation_cas");
      return false;
    }
    if (expected && current.quotedTweet) {
      const priorQuote = current.quotedTweet;
      const resolved = mergeXQuotedTweet(priorQuote, getXPipelineQuotedTweet(priorQuote.id, db));
      current.quotedTweet = resolved ? { ...resolved, relation: priorQuote.relation } : null;
      if (!matchesXFeedTranslationSnapshot(current, expected)) {
        run(db.prepare("update x_feed set quoted_tweet_json = ?, updated_at = ? where id = ?"),
          current.quotedTweet ? jsonString(current.quotedTweet) : null, nowIso(), id);
        db.exec("release x_translation_cas");
        return false;
      }
    }
    // Translation writes cannot change the original quote; its snapshot must
    // still match before either the feed or the shared quote cache is written.
    if (expected && quotedTweet !== undefined &&
        ((quotedTweet?.id ?? null) !== (current.quotedTweet?.id ?? null) ||
         (quotedTweet?.text ?? null) !== (current.quotedTweet?.text ?? null))) {
      db.exec("release x_translation_cas");
      return false;
    }
    const mergedQuote = quotedTweet === undefined ? current.quotedTweet : mergeXQuotedTweet(current.quotedTweet, quotedTweet);
    const useful = isUsefulTranslation(current.text, translation) ? translation : current.translation;
    run(db.prepare(`update x_feed set translation_json = ?, quoted_tweet_json = ?, updated_at = ? where id = ?`),
      useful ? jsonString(useful) : null, mergedQuote ? jsonString(mergedQuote) : null, nowIso(), id);
    if (mergedQuote && isCompleteQuotedTweet(mergedQuote)) {
      const cached = getXPipelineQuotedTweet(mergedQuote.id, db);
      if (!cached || !expected || cached.text === mergedQuote.text) upsertXPipelineQuotedTweet(mergedQuote, db);
    }
    db.exec("release x_translation_cas");
    return true;
  } catch (error) {
    db.exec("rollback to x_translation_cas");
    db.exec("release x_translation_cas");
    throw error;
  }
}

export function getXPipelineFeedItem(
  id: string,
  db = getXPipelineDb(),
): TwitterFeedItem | null {
  const row = db.prepare("select * from x_feed where id = ?").get(id);
  return row ? toFeedItem(row as DbRow) : null;
}

export function importXPipelineSnapshot(
  snapshot: TwitterDashboardSnapshot,
  db = getXPipelineDb(),
) {
  for (const account of snapshot.watchAccounts) {
    upsertXPipelineAccount(
      {
        id: account.id,
        username: account.username,
        name: account.name,
        profileUrl: account.profileUrl,
        avatar: account.avatar,
        note: account.note,
        tags: [],
      },
      db,
    );
  }

  for (const feedItem of snapshot.feed) {
    upsertXPipelineAccount(
      {
        username: feedItem.username,
        name: feedItem.displayName,
        profileUrl: feedItem.profileUrl,
        avatar: feedItem.userAvatar,
        note: "imported snapshot",
        tags: [],
      },
      db,
    );
    upsertFeedItem(
      feedItem,
      "CACHE_IMPORT",
      "imported snapshot",
      { feedItem },
      db,
    );
  }
}

export function setXPipelineHealth(
  input: XPipelineHealthInput,
  db = getXPipelineDb(),
) {
  run(
    db.prepare(`
      insert into x_health(scope, status, detail, updated_at)
      values (?, ?, ?, ?)
      on conflict(scope) do update set
        status = excluded.status,
        detail = excluded.detail,
        updated_at = excluded.updated_at
    `),
    input.scope,
    input.status,
    input.detail,
    nowIso(),
  );
}

export function getXPipelineHealth(
  scope = "collector",
  db = getXPipelineDb(),
): XPipelineHealthStatus | null {
  const row = db
    .prepare("select * from x_health where scope = ?")
    .get(scope) as DbRow | undefined;
  if (!row) return null;
  return {
    scope: stringValue(row.scope),
    status: stringValue(row.status) as XPipelineHealthInput["status"],
    detail: stringValue(row.detail),
    updatedAt: stringValue(row.updated_at),
  };
}

function toWatchAccount(row: DbRow): TwitterWatchAccount {
  const username = stringValue(row.username);
  const remoteId = row.remote_id === null ? null : numberValue(row.remote_id);
  return {
    id: remoteId !== null && remoteId > 0 ? remoteId : null,
    username,
    name: stringValue(row.name) || username,
    profileUrl: stringValue(row.profile_url) || fallbackProfileUrl(username),
    avatar: nullableString(row.avatar) || fallbackAvatar(),
    note: stringValue(row.note),
  };
}

function toFeedItem(row: DbRow): TwitterFeedItem {
  const username = stringValue(row.username);
  const text = stringValue(row.text);
  const translation = parseTranslation(row.translation_json);
  return {
    id: stringValue(row.id),
    text,
    createdAt: stringValue(row.created_at),
    username,
    displayName: stringValue(row.display_name),
    profileUrl: stringValue(row.profile_url),
    userAvatar:
      stringValue(row.user_avatar) ||
      stringValue(row.account_avatar) ||
      fallbackAvatar(),
    tweetUrl: stringValue(row.tweet_url),
    hashtags: parseJsonArray(row.hashtags_json),
    likes: numberValue(row.likes),
    retweets: numberValue(row.retweets),
    replies: numberValue(row.replies),
    quotes: numberValue(row.quotes),
    views: numberValue(row.views),
    media: parseMediaArray(row.media_json),
    quotedTweet: parseQuotedTweet(row.quoted_tweet_json),
    origin: stringValue(row.origin) === "search" ? "search" : "watch",
    queryLabel: stringValue(row.query_label),
    eventType: stringValue(row.event_type),
    ...(nullableString(row.first_source) ? { firstSource: stringValue(row.first_source) } : {}),
    ...(nullableString(row.content_source) ? { contentSource: stringValue(row.content_source) } : {}),
    ...(row.content_complete === 0 || row.content_complete === 1 ? { contentComplete: row.content_complete === 1 } : {}),
    ...(nullableString(row.content_version) ? { contentVersion: stringValue(row.content_version) } : {}),
    ...(nullableString(row.low_frequency_collected_at) ? { lowFrequencyCollectedAt: stringValue(row.low_frequency_collected_at) } : {}),
    translation: isUsefulTranslation(text, translation) ? translation : null,
  };
}

function snapshotStatus(
  health: DbRow | undefined,
  feedCount: number,
): TwitterDashboardSnapshot["status"] {
  if (!hasXPipelineDataSource()) return "needs_token";

  const status = stringValue(health?.status);
  if (status === "error" && feedCount === 0) return "error";
  return "live";
}

function snapshotConnected(health: DbRow | undefined): boolean {
  if (!hasXPipelineDataSource()) return false;
  const status = stringValue(health?.status);
  return ["connected", "subscribed", "live"].includes(status);
}

export function getXPipelineSnapshot(
  limit = getXPipelineConfig().maxFeedItems,
  db = getXPipelineDb(),
  options: {
    since?: string | null;
    updatedSince?: string | null;
  } = {},
): TwitterDashboardSnapshot {
  const requestedLimit = normalizeSnapshotFeedLimit(limit);
  const feedFetchLimit = snapshotFeedFetchLimit(requestedLimit);
  const watchAccounts = db
    .prepare("select * from x_accounts where enabled = 1 order by lower(username) asc")
    .all()
    .map(toWatchAccount);

  const since = nullableString(options.since);
  const updatedSince = nullableString(options.updatedSince);
  const feedSql = `
    select ${SNAPSHOT_FEED_COLUMNS}, a.avatar as account_avatar
    from x_feed f
    inner join x_accounts a on a.username_key = f.account_username_key
    where a.enabled = 1
      ${
        since
          ? "and (f.low_frequency_collected_at >= ? or (f.created_at >= ? and f.created_at glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'))"
          : ""
      }
      ${updatedSince ? "and f.updated_at >= ?" : ""}
    order by coalesce(f.low_frequency_collected_at, f.created_at) desc, f.updated_at desc
    limit ?
  `;
  const readFeed = (fetchLimit: number) => {
    // Sorting a copy keeps SQLite's own order for the page check.
    const rows = db
      .prepare(feedSql)
      .all(...(since ? [since, since] : []), ...(updatedSince ? [updatedSince] : []), fetchLimit) as DbRow[];
    return { rows, kept: collapseEditedTweetRevisionRows([...rows].sort(compareFeedRowsByTime), requestedLimit) };
  };
  let feedKept: DbRow[] = [];
  if (feedFetchLimit > 0) {
    // Few rows are ever collapsed, so a page slightly over the limit is nearly always enough. The full overfetch
    // reads five times as many scattered rows, which is what made the first visit after an idle hour slow.
    const pageLimit = Math.min(feedFetchLimit, requestedLimit + SNAPSHOT_FEED_PAGE_MARGIN);
    let page = readFeed(pageLimit);
    if (page.rows.length === pageLimit && pageLimit < feedFetchLimit &&
      !isSnapshotPageEnough(page.rows, page.kept, requestedLimit)) {
      page = readFeed(feedFetchLimit);
    }
    feedKept = page.kept;
  }
  const feed = feedKept.map(toFeedItem);

  const health = db
    .prepare("select * from x_health where scope = 'collector'")
    .get() as DbRow | undefined;
  const status = snapshotStatus(health, feed.length);
  const healthStatus = stringValue(health?.status);
  const errors =
    healthStatus === "error" ? [stringValue(health?.detail)].filter(Boolean) : [];
  const readerConfig=getXOwnedReaderConfig();
  if(readerConfig.enabled && readerConfig.failoverEnabled && get985FailoverStatus(db,Date.now(),detect985ForTakeover(readerConfig,db)).active) {
    const takeover=db.prepare("select status,detail,updated_at from x_health where scope='985-failover'").get();
    const fresh=Date.now()-Date.parse(String(takeover?.updated_at || '')) < readerConfig.intervalMs+readerConfig.deadlineMs;
    errors.push(fresh && takeover?.status!=='closed'
      ? `${String(takeover?.detail)}${takeover?.status==='paused' ? '（等待冷却）' : takeover?.status==='error' ? '（采集异常）' : ''}；暂未完成的账号仍可能延迟。`
      : '985 持续断线，等待 VPS 下一轮限额补采。');
  }

  return {
    provider: "x-pipeline",
    baseUrl: getXPipelineConfig().baseUrl,
    isConfigured: hasXPipelineDataSource(),
    isConnected: snapshotConnected(health),
    status,
    watchAccounts,
    trackedKeywords: getXPipelineTrackedKeywords(),
    feed,
    note:
      (isX6551WsEnabled()
        ? "X 信息流由 6551 实时推送、985 与 VPS 采集写入本地数据库。"
        : "X 信息流由 985 与 VPS 采集写入本地数据库。"),
    errors,
  };
}

// A 6551 connection attempt also refreshes x_health. Look for independent
// collection evidence before claiming that a fallback is supplying tweets.
export function hasRecentXFallback(since: string, db = getXPipelineDb()) {
  const collector = getXPipelineHealth("collector", db);
  if (collector?.status === "live" && collector.updatedAt >= since) return true;
  return Boolean(db.prepare(`
    select 1 from x_feed_observations
    where source in ('owned-reader', 'monitor985') and last_seen_at >= ?
    order by rowid desc limit 1
  `).get(since));
}

export function getXPipelineLatestUpdatedAt(db = getXPipelineDb()) {
  const row = db
    .prepare(
      `
      select max(updated_at) as updated_at from (
        select max(updated_at) as updated_at from x_feed
        union all
        select max(updated_at) from x_accounts
        union all
        select max(updated_at) from x_health
        union all
        select max(updated_at) from x_api_usage_daily
      )
    `,
    )
    .get();
  return nullableString(row?.updated_at);
}
