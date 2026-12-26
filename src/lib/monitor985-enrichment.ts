import type { DatabaseSync } from "node:sqlite";
import type { TwitterFeedItem, TwitterQuotedTweet, TwitterRealtimeUpdate } from "./6551-twitter.ts";
import { isFullTweetByIdCacheHit } from "./tweet-cache.ts";
import { guardedTweetByIdFetch } from "./tweet-fetch.ts";
import { isXPipelineEnabled } from "./x-pipeline-config.ts";

function isMonitor985Item(feedItem: TwitterFeedItem): boolean {
  return /^985monitor\b/i.test(feedItem.queryLabel || "");
}

function hasTruncationMarker(text: string): boolean {
  const trimmed = text.trim();
  return (
    /\.\.\.\s*(?:https?:\/\/\S+)?$/i.test(trimmed) ||
    /…\s*(?:https?:\/\/\S+)?$/i.test(trimmed)
  );
}

type Body = { text: string; contentComplete?: boolean };
/**
 * 985 may send a post again with its text cut off. Such a copy is marked incomplete, and the merge then keeps the stored
 * text and its translation. A cut text that does not continue in the stored one is new content and stays unmarked.
 */
function markCut<T extends Body>(incoming: T, stored: Body | null): T {
  if (!hasTruncationMarker(incoming.text)) return incoming;
  const start = incoming.text.trim().replace(/(?:\.\.\.|…)\s*(?:https?:\/\/\S+)?$/i, "").trimEnd();
  if (!start) return incoming;
  const known = !stored || stored.contentComplete === true || stored.text === incoming.text || stored.text.trimStart().startsWith(start);
  return known ? { ...incoming, contentComplete: false } : incoming;
}
export function markCutMonitor985Update(update: TwitterRealtimeUpdate, stored: TwitterFeedItem | null, storedQuote: TwitterQuotedTweet | null): TwitterRealtimeUpdate {
  const item = markCut(update.feedItem, stored);
  const quote = item.quotedTweet && markCut(item.quotedTweet, storedQuote);
  return item === update.feedItem && quote === item.quotedTweet ? update : { ...update, feedItem: { ...item, quotedTweet: quote } };
}

export function shouldRefreshMonitor985FeedItem(
  feedItem: TwitterFeedItem,
): boolean {
  if (!feedItem.id || feedItem.username.startsWith("truth:")) return false;
  if (!isMonitor985Item(feedItem)) return false;
  return hasTruncationMarker(feedItem.text);
}

export function mergeFullTweetIntoMonitor985Update(
  update: TwitterRealtimeUpdate,
  fullTweet: TwitterFeedItem | null,
): TwitterRealtimeUpdate {
  if (!fullTweet || fullTweet.id !== update.feedItem.id) {
    return update;
  }

  return {
    ...update,
    account: update.account || fullTweet.username,
    displayName: update.displayName || fullTweet.displayName,
    createdAt: fullTweet.createdAt || update.createdAt,
    profileUrl: update.profileUrl || fullTweet.profileUrl,
    feedItem: {
      ...fullTweet,
      origin: update.feedItem.origin,
      queryLabel: update.feedItem.queryLabel || fullTweet.queryLabel,
    },
  };
}

export async function resolveMonitor985FullTweet(
  feedItem: TwitterFeedItem,
  {
    getFeedItem,
    fetchTweetById,
    db,
    log,
  }: {
    getFeedItem: (id: string, db?: DatabaseSync) => TwitterFeedItem | null;
    fetchTweetById: (tweetId: string) => Promise<TwitterFeedItem | null>;
    db?: DatabaseSync;
    log?: (event: string, data?: Record<string, unknown>) => void;
  },
): Promise<TwitterFeedItem | null> {
  if (!shouldRefreshMonitor985FeedItem(feedItem)) return null;

  const cachedTweet = getFeedItem(feedItem.id, db);
  if (isFullTweetByIdCacheHit(cachedTweet, feedItem.id)) {
    log?.("monitor985_full_tweet_cache_hit", {
      tweetId: feedItem.id,
    });
    return cachedTweet;
  }

  // Retired 6551 may still have useful cached full text; do not reserve points
  // or issue a paid request to fill a truncated 985 event while it is disabled.
  if (!isXPipelineEnabled()) return null;

  const fetchResult = await guardedTweetByIdFetch({
    tweetId: feedItem.id,
    detail: `985monitor ${feedItem.id}`,
    fetchTweetById,
    db,
  });

  if (fetchResult.status === "success" && fetchResult.tweet) {
    return fetchResult.tweet;
  }

  log?.("monitor985_full_tweet_skipped", {
    tweetId: feedItem.id,
    status: fetchResult.status,
    detail: fetchResult.detail,
  });
  return fetchResult.tweet;
}
