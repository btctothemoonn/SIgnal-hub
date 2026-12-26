"use client";

import Image from "next/image";
import { SIGNAL_FEED_READ_KEY, parseReadMarks, serializeReadMarks } from "@/lib/signal-feed-read-store";
import { groupFeedMedia, isMediaPage, playableMediaUrl, xVideoUrl } from "@/lib/feed-media";
import { SignalFeedFloatingNavigation } from "@/components/signal-feed-floating-navigation";
import { friendlyFetchError } from "@/lib/friendly-fetch-error";
import {
  STREAM_DISCONNECT_GRACE_MS,
  createSignalFeedHealth,
  evaluateSignalFeedHealth,
  markRestFailure,
  markRestSuccess,
  markStreamConnected,
  markStreamDisconnected,
  type SignalFeedHealthState,
  type SignalFeedSourceKey,
} from "@/lib/signal-feed-health";
import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useBrowserJsonCache } from "@/components/use-browser-json-cache";
import type {
  TelegramChannelWatch,
  TelegramDashboardSnapshot,
  TelegramMediaPreview,
} from "@/lib/telegram-channels";
import type {
  TwitterDashboardSnapshot,
  TwitterWatchAccount,
} from "@/lib/6551-twitter";
import { formatDisplayTime } from "@/lib/display-time";
import { shouldSkipTelegramChannelTranslation } from "@/lib/telegram-translation-policy";
import { isUsefulTranslation } from "@/lib/translation-quality";
import {
  ALL_SIGNAL_FEED_AUTHOR_FILTER,
  buildSignalFeedAuthorOptions,
  effectiveSignalFeedAuthorFilter,
  matchesSignalFeedAuthorFilter,
} from "@/lib/signal-feed-author-filter";
import {
  DEFAULT_SIGNAL_FEED_RANGE,
  SIGNAL_FEED_RANGE_OPTIONS,
  getSignalFeedRangeLimit,
  type SignalFeedRange,
} from "@/lib/signal-feed-range";
import { shouldRefreshSignalSnapshotsOnEffect, shouldReconcileSignalSnapshots } from "@/lib/signal-snapshot-refresh";
import {
  calculateSignalFeedScrollDelta,
  parseSignalFeedReadingAnchor,
  type SignalFeedReadingAnchor,
} from "@/lib/signal-feed-reading-position";
import {
  SIGNAL_FEED_RENDER_BATCH_SIZE,
  initialSignalFeedRenderCount,
  nextSignalFeedRenderCount,
  signalFeedRenderCountForTarget,
} from "@/lib/signal-feed-render-window";
import { classifyXFeedSource } from "@/lib/x-feed-source";
import {
  readSignalFeedLocateRequest,
  reconcileSignalFeedLocatePlace,
  resolveSignalFeedLocateTarget,
  signalFeedQuoteKey,
  signalFeedQuoteShowsPlace,
  SIGNAL_FEED_LOCATE_EVENT,
  SIGNAL_FEED_LOCATE_CANCEL_EVENT,
  SIGNAL_FEED_REVEAL_EVENT,
  type SignalFeedLocatePlace,
} from "@/lib/signal-feed-locate";
import {
  onReaderScrollIntent,
  startSignalFeedLocateTask,
  type LocateBox,
  type LocateTask,
} from "@/lib/signal-feed-scroll";
import {
  aggregateSignalFeed,
  compareSignalFeedTime,
  resolveSignalFeedRowId,
  signalFeedUnreadMemberCount,
  telegramOriginalAction,
  type SignalFeedGroup,
} from "@/lib/signal-feed-aggregation";
import {
  getXSourceBadgeLabel,
  isMergedXSignalSource,
  matchesSignalFeedCollector,
  matchesSignalFeedTab,
  type SignalFeedCollector,
  type SignalFeedSource,
  type SignalFeedTab,
} from "@/lib/signal-feed-tabs";

const MAX_ALL_NEWS_ITEMS = 200;
const MAX_TELEGRAM_NEWS_ITEMS = 300;
const MAX_X_NEWS_ITEMS = 200;
const SNAPSHOT_REFRESH_MS = 30_000;
const SIGNAL_FEED_COLLECTOR_OPTIONS: Array<{
  id: SignalFeedCollector;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "6551", label: "6551" },
  { id: "monitor985", label: "985" },
  { id: "owned-reader", label: "VPS" },
];
const SIGNAL_FEED_AUTHOR_FAVORITES_KEY =
  "signal-hub:signal-feed-author-favorites";
const SIGNAL_FEED_READING_ANCHOR_KEY =
  "signal-hub:signal-feed-reading-anchor";

function subscribeDocumentBody() {
  return () => {};
}

function getDocumentBody() {
  return typeof document === "undefined" ? null : document.body;
}

function getServerDocumentBody() {
  return null;
}

type UnifiedTranslation = {
  sourceLanguage: string;
  targetLanguage: string;
  text: string;
} | null;

type FeedMedia = TelegramMediaPreview & { playbackUrl?: string };

type UnifiedQuotedTweet = {
  xMedia?: FeedMedia[];
  id: string;
  text: string;
  createdAt: string;
  relation: "quote" | "reply";
  title: string;
  titleUrl: string;
  subtitle: string | null;
  link: string;
  media: TelegramMediaPreview | null;
  translation: UnifiedTranslation;
  avatar: string | null;
};

type UnifiedNewsItem = {
  xMedia?: FeedMedia[];
  lowFrequencyCollectedAt?: string;
  id: string;
  source: SignalFeedSource;
  createdAt: string;
  eventType: string | null;
  sourceLabel: string;
  title: string;
  titleUrl: string;
  subtitle: string | null;
  text: string;
  translation: UnifiedTranslation;
  link: string;
  linkLabel: string;
  media: TelegramMediaPreview | null;
  quotedTweet: UnifiedQuotedTweet | null;
  metrics: string[];
  chips: string[];
  avatar: string | null;
};

function formatMetric(value: number) {
  return new Intl.NumberFormat("zh-CN", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function formatStatusTime(raw: string | null | undefined) {
  if (!raw) return "n/a";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "n/a";

  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

const URL_REGEX = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]}])/g;

function renderTextWithLinks(text: string): ReactNode {
  if (!text) return text;
  const parts = text.split(URL_REGEX);
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      return (
        <a
          key={`url-${index}`}
          href={part}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => event.stopPropagation()}
          className="text-accent underline decoration-accent/40 underline-offset-2 break-all hover:decoration-accent"
        >
          {part}
        </a>
      );
    }
    return <Fragment key={`txt-${index}`}>{part}</Fragment>;
  });
}

function formatLanguageTag(code: string) {
  if (!code || code === "unknown") {
    return "外文";
  }

  return code.toUpperCase();
}

function fallbackXAvatar(username: string | null | undefined) {
  const clean = username?.trim().replace(/^@+/, "").replace(/^truth:/, "");
  return clean ? `https://unavatar.io/twitter/${clean}` : null;
}

const PIN_STATE_EVENT_LABELS: Record<string, string> = {
  TWEET_TOPPING: "置顶",
  TWEET_UNTOPPING: "取消置顶",
};

function getPinStateEventLabel(eventType: string | null | undefined) {
  if (!eventType) return null;
  return PIN_STATE_EVENT_LABELS[eventType] ?? null;
}

function parseEventPayload<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as T;
  } catch {
    return null;
  }
}

function sortByCreatedAt<T extends { createdAt: string }>(items: T[]) {
  return [...items].sort(compareSignalFeedTime);
}

function limitNewsItems<T extends { createdAt: string }>(
  items: T[],
  limit = MAX_ALL_NEWS_ITEMS,
) {
  return sortByCreatedAt(items).slice(0, limit);
}

function mergeTelegramChannels(
  channels: TelegramChannelWatch[],
  incoming: TelegramChannelWatch[],
) {
  const channelMap = new Map<string, TelegramChannelWatch>();

  for (const channel of [...channels, ...incoming]) {
    channelMap.set(`${channel.channelId || channel.ref}:${channel.ref}`, channel);
  }

  return [...channelMap.values()];
}

function mergeTwitterWatchAccounts(
  accounts: TwitterWatchAccount[],
  incoming: TwitterWatchAccount[],
) {
  const accountMap = new Map<string, TwitterWatchAccount>();

  for (const account of [...accounts, ...incoming]) {
    accountMap.set(account.username, account);
  }

  return [...accountMap.values()];
}

function mergeFeeds<T extends { id: string; createdAt: string; lowFrequencyCollectedAt?: string }>(
  current: T[],
  incoming: T[],
  limit = MAX_ALL_NEWS_ITEMS,
) {
  const feedMap = new Map<string, T>();

  for (const item of [...current, ...incoming]) {
    const lowFrequencyCollectedAt = feedMap.get(item.id)?.lowFrequencyCollectedAt;
    feedMap.set(item.id, lowFrequencyCollectedAt && !item.lowFrequencyCollectedAt
      ? { ...item, lowFrequencyCollectedAt } : item);
  }

  return limitNewsItems([...feedMap.values()], limit);
}

function mergeTelegramSnapshot(
  current: TelegramDashboardSnapshot,
  incoming: TelegramDashboardSnapshot,
  limit = MAX_TELEGRAM_NEWS_ITEMS,
  streamUpdates?: Map<string, TelegramDashboardSnapshot["feed"][number]>,
): TelegramDashboardSnapshot {
  if (streamUpdates?.size) {
    const merged = mergeTelegramSnapshot(current, incoming, limit);
    return {
      ...mergeTelegramSnapshot(incoming, current, limit),
      feed: mergeFeeds(merged.feed, [...streamUpdates.values()], limit),
    };
  }
  const mergedFeed = mergeFeeds(
    current.feed,
    incoming.feed,
    limit,
  );

  return {
    ...current,
    ...incoming,
    isConnected:
      incoming.status === "error"
        ? false
        : current.isConnected || incoming.isConnected,
    status: incoming.status,
    channels: mergeTelegramChannels(current.channels, incoming.channels),
    feed: mergedFeed,
  };
}

function mergeTwitterSnapshot(
  current: TwitterDashboardSnapshot,
  incoming: TwitterDashboardSnapshot,
  limit = MAX_X_NEWS_ITEMS,
  streamUpdates?: Map<string, TwitterDashboardSnapshot["feed"][number]>,
): TwitterDashboardSnapshot {
  if (streamUpdates?.size) {
    const merged = mergeTwitterSnapshot(current, incoming, limit);
    return {
      ...mergeTwitterSnapshot(incoming, current, limit),
      feed: mergeFeeds(merged.feed, [...streamUpdates.values()], limit),
    };
  }
  const mergedFeed = mergeFeeds(current.feed, incoming.feed, limit);

  return {
    ...current,
    ...incoming,
    isConnected: current.isConnected || incoming.isConnected,
    status:
      incoming.status === "error" && mergedFeed.length > 0 ? "live" : incoming.status,
    watchAccounts: mergeTwitterWatchAccounts(
      current.watchAccounts,
      incoming.watchAccounts,
    ),
    feed: mergedFeed,
  };
}

function createSignalSnapshotUpdates() {
  return {
    telegram: new Map<string, TelegramDashboardSnapshot["feed"][number]>(),
    x: new Map<string, TwitterDashboardSnapshot["feed"][number]>(),
  };
}

function toUnifiedTelegramItems(
  snapshot: TelegramDashboardSnapshot,
): UnifiedNewsItem[] {
  const avatarByChannel = new Map<string, string>();
  for (const channel of snapshot.channels) {
    if (!channel.avatar) {
      continue;
    }
    if (channel.channelId) {
      avatarByChannel.set(`id:${channel.channelId}`, channel.avatar);
    }
    if (channel.username) {
      avatarByChannel.set(`username:${channel.username.toLowerCase()}`, channel.avatar);
    }
    avatarByChannel.set(`ref:${channel.ref.toLowerCase()}`, channel.avatar);
  }

  return snapshot.feed.map((message) => {
    const avatar =
      message.channelAvatar ||
      (message.channelId && avatarByChannel.get(`id:${message.channelId}`)) ||
      (message.channelUsername &&
        avatarByChannel.get(`username:${message.channelUsername.toLowerCase()}`)) ||
      avatarByChannel.get(`ref:${message.channelRef.toLowerCase()}`) ||
      null;
    const quoted = message.quotedMessage;

    return {
    id: `telegram:${message.id}`,
    source: "telegram",
    createdAt: message.createdAt,
    eventType: null,
    sourceLabel: "Telegram",
    title: message.channelTitle,
    titleUrl: message.channelLink,
    subtitle: message.channelUsername ? `@${message.channelUsername}` : null,
    text: message.text,
    translation:
      !shouldSkipTelegramChannelTranslation({
        channelUsername: message.channelUsername,
        channelRef: message.channelRef,
        channelTitle: message.channelTitle,
      }) && isUsefulTranslation(message.text, message.translation)
        ? message.translation
        : null,
    ...telegramOriginalAction(message),
    media: message.media,
    quotedTweet: quoted
      ? {
          id: quoted.id || `${message.id}:reply`,
          text: quoted.text,
          createdAt: quoted.createdAt,
          relation: "reply",
          title: quoted.channelTitle || message.channelTitle || "回复上文",
          titleUrl: quoted.messageUrl || "#",
          subtitle: quoted.channelUsername
            ? `@${quoted.channelUsername}`
            : message.channelUsername
              ? `@${message.channelUsername}`
              : null,
          link: quoted.messageUrl || "#",
          media: quoted.media,
          translation:
            !shouldSkipTelegramChannelTranslation({
              channelUsername: quoted.channelUsername || message.channelUsername,
              channelTitle: quoted.channelTitle || message.channelTitle,
              channelRef: message.channelRef,
            }) && isUsefulTranslation(quoted.text, quoted.translation)
              ? quoted.translation ?? null
              : null,
          avatar,
        }
      : null,
    metrics: [],
    chips: [],
    avatar,
    };
  });
}

function isTruthUsername(username: string) {
  return username.startsWith("truth:");
}

function formatXAuthorSubtitle(username: string, detail?: string | null) {
  const handle = username ? `@${username}` : "";
  const cleanDetail = detail?.trim();

  if (handle && cleanDetail) {
    return `${handle} · ${cleanDetail}`;
  }

  return handle || cleanDetail || null;
}

function toUnifiedTwitterItems(
  snapshot: TwitterDashboardSnapshot,
): UnifiedNewsItem[] {
  return snapshot.feed.map((tweet) => {
    const source = classifyXFeedSource(tweet);
    const isTruth = source === "truth";
    const displayUsername = isTruth
      ? tweet.username.replace(/^truth:/, "")
      : tweet.username;

    return {
      id: `x:${tweet.id}`,
      source,
      createdAt: tweet.createdAt,
      lowFrequencyCollectedAt: tweet.lowFrequencyCollectedAt,
      eventType: tweet.eventType ?? null,
      sourceLabel:
        source === "truth" ? "Truth" : `X · ${getXSourceBadgeLabel(source)}`,
      title: tweet.displayName || `@${displayUsername}`,
      titleUrl: tweet.profileUrl,
      subtitle: formatXAuthorSubtitle(displayUsername, tweet.queryLabel),
      text: tweet.text,
      translation: isUsefulTranslation(tweet.text, tweet.translation)
        ? tweet.translation
        : null,
      link: tweet.tweetUrl,
      linkLabel: "查看原帖",
      media: tweet.media[0] ?? null,
      xMedia: tweet.media,
      quotedTweet: tweet.quotedTweet
        ? {
            id: tweet.quotedTweet.id,
            text: tweet.quotedTweet.text,
            createdAt: tweet.quotedTweet.createdAt,
            relation: tweet.quotedTweet.relation === "reply" ? "reply" : "quote",
            title: tweet.quotedTweet.displayName || (tweet.quotedTweet.username
              ? `@${tweet.quotedTweet.username.replace(/^truth:/, "")}`
              : tweet.quotedTweet.relation === "reply"
                ? "回复上文"
                : "引用推文"),
            titleUrl: tweet.quotedTweet.profileUrl || "#",
            subtitle: formatXAuthorSubtitle(
              tweet.quotedTweet.username.replace(/^truth:/, ""),
            ),
            link: tweet.quotedTweet.tweetUrl || "#",
            media: tweet.quotedTweet.media[0] ?? null,
            xMedia: tweet.quotedTweet.media,
            translation: isUsefulTranslation(
              tweet.quotedTweet.text,
              tweet.quotedTweet.translation,
            )
              ? tweet.quotedTweet.translation
              : null,
            avatar: tweet.quotedTweet.userAvatar || fallbackXAvatar(tweet.quotedTweet.username),
          }
        : null,
      metrics: [
        ...(tweet.likes > 0 ? [`赞 ${formatMetric(tweet.likes)}`] : []),
        ...(tweet.retweets > 0 ? [`转 ${formatMetric(tweet.retweets)}`] : []),
        ...(tweet.replies > 0 ? [`评 ${formatMetric(tweet.replies)}`] : []),
        ...(tweet.views > 0 ? [`看 ${formatMetric(tweet.views)}`] : []),
      ],
      chips: tweet.hashtags.slice(0, 4).map((tag) => `#${tag}`),
      avatar: tweet.userAvatar,
    };
  });
}

function buildUnifiedFeed(
  telegramSnapshot: TelegramDashboardSnapshot,
  xSnapshot: TwitterDashboardSnapshot,
) {
  return sortByCreatedAt([
    ...toUnifiedTelegramItems(telegramSnapshot),
    ...toUnifiedTwitterItems(xSnapshot),
  ]);
}

function feedLimitForTab(tab: FeedTab, range: SignalFeedRange) {
  if (tab === "telegram") return getSignalFeedRangeLimit(range, "telegram");
  if (tab === "x" || tab === "truth") return getSignalFeedRangeLimit(range, "x");
  return getSignalFeedRangeLimit(range, "all");
}

function getMediaViewport(media: TelegramMediaPreview | null) {
  if (!media) return { width: 0, height: 0 };

  const aspect =
    media.width && media.height && media.height > 0
      ? media.width / media.height
      : 1.6;

  return {
    width: 600,
    height: Math.floor(600 / aspect),
  };
}

function FeedAttachment({ media, urls, link, zoom }: { media: FeedMedia; urls: string[]; link: string; zoom: (media: FeedMedia) => void }) {
  const [failed, setFailed] = useState(false);
  const [variant, setVariant] = useState(0);
  const [nearby, setNearby] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const src = urls[variant];
  useEffect(() => {
    if (!video.current || nearby || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setNearby(true);
        observer.disconnect();
      }
    }, { rootMargin: "150px" });
    observer.observe(video.current);
    return () => observer.disconnect();
  }, [nearby, src]);
  const moving = media.kind === "gif" || media.kind === "video";
  const fallback = /^https?:\/\//i.test(link) ? <a href={link} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">到原帖查看{moving ? "动图或视频" : "图片"}</a> : null;
  if (src) return (
    <video key={src} ref={video} src={xVideoUrl(src) ? `/api/x/video?src=${encodeURIComponent(src)}` : src}
      poster={playableMediaUrl(media.previewUrl) || isMediaPage(media.previewUrl) ? undefined : media.previewUrl}
      controls playsInline loop={media.kind === "gif"} muted={media.kind === "gif"}
      preload={nearby ? "metadata" : "none"} onError={() => setVariant(variant + 1)}
      className="block max-h-80 max-w-full" />
  );
  if (failed || isMediaPage(media.previewUrl) || playableMediaUrl(media.previewUrl)) return fallback;
  const image = <Image src={media.previewUrl} alt={media.label} {...getMediaViewport(media)} unoptimized onError={() => setFailed(true)} className="block max-h-80 w-full object-contain" />;
  if (moving && !/\.gif(?:$|[?#])|^data:image\/gif/i.test(media.previewUrl) && !/^image\/gif$/i.test(media.mimeType)) return <>{image}{fallback}</>;
  return <button type="button" onClick={() => zoom(media)} aria-label={`查看${media.label}大图`} className="block w-full cursor-zoom-in">{image}</button>;
}

function FeedAttachments({ item, zoom }: { item: Pick<UnifiedNewsItem, "media" | "xMedia" | "link">; zoom: (media: FeedMedia) => void }) {
  const media: FeedMedia[] = item.xMedia ?? (item.media ? [item.media] : []);
  const groups = groupFeedMedia(media);
  return groups.length ? (
    <div className="mt-2 grid gap-2" onClick={event => event.stopPropagation()}>
      {groups.map(group => <FeedAttachment key={JSON.stringify([group.media.previewUrl, ...group.urls])}
        media={group.media} urls={group.urls} link={item.link} zoom={zoom} />)}
    </div>
  ) : null;
}

function requestTelegramSnapshot(options: {
  signal?: AbortSignal;
  range?: SignalFeedRange;
} = {}) {
  return fetch(snapshotRequestUrl("/api/telegram", options.range), {
    method: "GET",
    cache: "no-store",
    signal: options.signal,
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`Telegram snapshot request failed (${response.status})`);
    }

    return (await response.json()) as TelegramDashboardSnapshot;
  });
}

function requestXSnapshot(options: {
  signal?: AbortSignal;
  range?: SignalFeedRange;
} = {}) {
  return fetch(snapshotRequestUrl("/api/x", options.range), {
    method: "GET",
    cache: "no-store",
    signal: options.signal,
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`X snapshot request failed (${response.status})`);
    }

    return (await response.json()) as TwitterDashboardSnapshot;
  });
}

function snapshotRequestUrl(path: string, range = DEFAULT_SIGNAL_FEED_RANGE) {
  if (range === DEFAULT_SIGNAL_FEED_RANGE) return path;
  const params = new URLSearchParams({ range });
  return `${path}?${params.toString()}`;
}

type Props = {
  initialTelegramSnapshot: TelegramDashboardSnapshot;
  initialXSnapshot: TwitterDashboardSnapshot;
  pollXSnapshot?: boolean;
  rail?: boolean;
  className?: string;
};

type Monitor985RefreshResponse = {
  success: boolean;
  result?: {
    fetched: number;
    accepted: number;
    ignored: number;
    accountSource: "985" | "local";
    detail: string;
  };
  usage?: NonNullable<TwitterDashboardSnapshot["usage"]>;
  error?: string;
};

type FeedTab = SignalFeedTab;

type PendingFeedNavigation =
  | { type: "oldest" }
  | { type: "saved"; anchor: SignalFeedReadingAnchor };

// A located place shows its highlight only after it settled on screen.
type LocatedPlace = SignalFeedLocatePlace & { highlighted: boolean };

const LOCATED_HIGHLIGHT_MS = 2600;
const LOCATED_HIGHLIGHT_CLASS = "border-accent/70 bg-accent-soft ring-2 ring-accent/70 duration-300";

// A quote block is lit only while it still quotes the located post: a live
// update may swap what the same card quotes during the jump or the highlight.
function locatedHere(
  place: LocatedPlace | null,
  rowId: string,
  kind: SignalFeedLocatePlace["kind"],
  memberId?: string,
  quoted?: { id: string } | null,
) {
  if (!place?.highlighted || place.rowId !== rowId || place.kind !== kind) return false;
  if (memberId !== undefined && place.memberId !== memberId) return false;
  return kind !== "quote" || (memberId !== undefined && signalFeedQuoteShowsPlace(place, memberId, quoted));
}

// The part of the window the reader sees: below the sticky top bar and above
// the phone's fixed bottom navigation.
function readerViewport(): LocateBox {
  const width = document.documentElement.clientWidth || window.innerWidth;
  let top = 0;
  let bottom = window.innerHeight;
  const bar = document.querySelector<HTMLElement>("[data-workspace-topbar]")?.getBoundingClientRect();
  if (bar && bar.height > 0 && bar.top <= 1 && bar.bottom > 0) top = Math.max(top, bar.bottom);
  const nav = document.querySelector<HTMLElement>('nav[aria-label="Mobile primary navigation"]')?.getBoundingClientRect();
  if (nav && nav.height > 0 && nav.top < bottom) bottom = Math.min(bottom, nav.top);
  return { top, bottom, left: 0, right: width };
}

const SOURCE_ICON: Record<string, { letter: string; tone: string }> = {
  telegram: { letter: "T", tone: "bg-info text-background" },
  x: { letter: "X", tone: "bg-foreground text-background" },
  "6551": { letter: "X", tone: "bg-info text-background" },
  monitor985: { letter: "985", tone: "bg-accent text-accent-contrast" },
  "owned-reader": { letter: "X", tone: "bg-info text-background" },
  truth: { letter: "TS", tone: "bg-foreground text-background" },
  alert: { letter: "!", tone: "bg-danger text-background" },
};

function getXSourceBadge(source: SignalFeedSource) {
  const label = getXSourceBadgeLabel(source);
  if (!label) return null;

  return {
    label,
    className:
      source === "monitor985"
        ? "border-accent/35 bg-accent/10 text-accent"
        : "border-info/35 bg-info-soft/60 text-info",
  };
}

const CopyButton = memo(function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="group/copy inline-flex min-h-8 min-w-8 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted transition-colors hover:bg-workspace-surface-raised hover:text-accent"
      aria-label="复制内容"
    >
      <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
      {copied ? <span className="text-accent">已复制</span> : null}
    </button>
  );
});


export function UnifiedNewsPanel({
  initialTelegramSnapshot,
  initialXSnapshot,
  pollXSnapshot = false,
  rail = false,
  className = "",
}: Props) {
  const [telegramSnapshot, setTelegramSnapshot] = useState(initialTelegramSnapshot);
  const [xSnapshot, setXSnapshot] = useState(initialXSnapshot);
  const [activeTab, setActiveTab] = useState<FeedTab>("all");
  const [collectorFilter, setCollectorFilter] = useState<SignalFeedCollector>("all");
  const [feedRange, setFeedRange] = useState<SignalFeedRange>(
    DEFAULT_SIGNAL_FEED_RANGE,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [authorFilter, setAuthorFilter] = useState(ALL_SIGNAL_FEED_AUTHOR_FILTER);
  const [storedAuthorFavorites, setStoredAuthorFavorites] =
    useBrowserJsonCache<unknown>(SIGNAL_FEED_AUTHOR_FAVORITES_KEY);
  const authorFavorites = useMemo(
    () =>
      new Set(
        Array.isArray(storedAuthorFavorites)
          ? storedAuthorFavorites.filter(
              (value): value is string => typeof value === "string",
            )
          : [],
      ),
    [storedAuthorFavorites],
  );
  const [authorMenuOpen, setAuthorMenuOpen] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [authorSearch, setAuthorSearch] = useState("");
  const [readItems, setReadItems] = useState<Set<string>>(new Set());
  // Read marks survive a reload: loaded once after mount, saved whenever they change.
  const readMarks = useRef<Map<string, number> | null>(null);
  useEffect(() => {
    let raw: string | null = null;
    try { raw = window.localStorage.getItem(SIGNAL_FEED_READ_KEY); } catch { /* storage blocked */ }
    const marks = parseReadMarks(raw, Date.now());
    readMarks.current = marks;
    if (marks.size) queueMicrotask(() => setReadItems((current) => new Set([...marks.keys(), ...current])));
  }, []);
  useEffect(() => {
    if (!readMarks.current) return;
    try {
      window.localStorage.setItem(SIGNAL_FEED_READ_KEY, serializeReadMarks(readMarks.current, readItems, Date.now()));
    } catch { /* storage full or blocked */ }
  }, [readItems]);
  const [feedRenderWindow, setFeedRenderWindow] = useState({
    key: "",
    count: SIGNAL_FEED_RENDER_BATCH_SIZE,
  });
  const [stagedRenderTargetId, setStagedRenderTargetId] = useState<
    string | null
  >(null);
  const [locatedPlace, setLocatedPlace] = useState<LocatedPlace | null>(null);
  const locatedHighlightTimerRef = useRef<number | null>(null);
  const locateTaskRef = useRef<LocateTask | null>(null);
  // Any other navigation (latest/oldest/saved position, leaving the feed
  // panel, the next summary click even when it misses) takes over: the old
  // task must not scroll again during its highlight window (PM #71 review).
  const beginLocateRef = useRef<((place: SignalFeedLocatePlace, rows: readonly SignalFeedGroup<UnifiedNewsItem>[]) => void) | null>(null);
  const cancelLocateTask = useCallback(() => {
    locateTaskRef.current?.cancel();
    locateTaskRef.current = null;
  }, []);
  const [lightboxMedia, setLightboxMedia] = useState<TelegramMediaPreview | null>(null);
  const portalRoot = useSyncExternalStore(
    subscribeDocumentBody,
    getDocumentBody,
    getServerDocumentBody,
  );
  const authorMenuRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const filteredFeedRef = useRef<SignalFeedGroup<UnifiedNewsItem>[]>([]);
  const feedRenderWindowKeyRef = useRef("");
  const pendingFeedNavigationRef = useRef<PendingFeedNavigation | null>(null);
  const stagedReadingPositionRef = useRef<SignalFeedReadingAnchor | null>(null);
  const readingAnchorFrameRef = useRef<number | null>(null);
  const feedEntryFrameRef = useRef<number | null>(null);
  const enteringLatestFeedRef = useRef(false);
  const feedNavigationEpochRef = useRef(0);
  const pendingSnapshotUpdatesRef = useRef(
    new Set<ReturnType<typeof createSignalSnapshotUpdates>>(),
  );
  const [readingPositionStatus, setReadingPositionStatus] = useState<string | null>(
    null,
  );
  const [hasScrolledAwayFromLatest, setHasScrolledAwayFromLatest] =
    useState(false);
  const [telegramRefreshBusy, setTelegramRefreshBusy] = useState(false);
  const [telegramManualStatus, setTelegramManualStatus] = useState<string | null>(null);
  const [monitor985RefreshBusy, setMonitor985RefreshBusy] = useState(false);
  const [xCatchupStatus, setXCatchupStatus] = useState<string | null>(null);
  const [seenIds, setSeenIds] = useState<{
    telegram: Set<string>;
    x: Set<string>;
  }>(() => ({
    telegram: new Set(initialTelegramSnapshot.feed.map((item) => item.id)),
    x: new Set(initialXSnapshot.feed.map((item) => item.id)),
  }));

  const findTimelineItem = useCallback((itemId: string) => {
    const timeline = timelineRef.current;
    if (!timeline) return null;

    const rowId = resolveSignalFeedRowId(filteredFeedRef.current, itemId);
    return (
      [...timeline.querySelectorAll<HTMLElement>("[data-signal-feed-item-id]")].find(
        (item) => item.dataset.signalFeedItemId === rowId,
      ) || null
    );
  }, []);

  const timelineUsesInternalScroll = useCallback(() => {
    const timeline = timelineRef.current;
    if (!timeline) return false;

    const overflowY = window.getComputedStyle(timeline).overflowY;
    return (
      (overflowY === "auto" || overflowY === "scroll") &&
      timeline.scrollHeight > timeline.clientHeight + 1
    );
  }, []);

  const readingPositionIsAwayFromLatest = useCallback(() => {
    const timeline = timelineRef.current;
    if (!timeline) return false;

    if (timelineUsesInternalScroll()) {
      return timeline.scrollTop > 24;
    }

    const first = timeline.querySelector<HTMLElement>(
      "[data-signal-feed-item-id]",
    );
    return first ? first.getBoundingClientRect().top < 0 : false;
  }, [timelineUsesInternalScroll]);

  const updateReadingNavigationState = useCallback(() => {
    setHasScrolledAwayFromLatest(readingPositionIsAwayFromLatest());
  }, [readingPositionIsAwayFromLatest]);

  const scrollToLatestSignal = useCallback(() => {
    cancelLocateTask();
    feedNavigationEpochRef.current += 1;
    pendingFeedNavigationRef.current = null;
    stagedReadingPositionRef.current = null;
    setStagedRenderTargetId(null);
    const first = timelineRef.current?.querySelector<HTMLElement>(
      "[data-signal-feed-item-id]",
    );
    if (!first) return;

    first.scrollIntoView({ behavior: "instant", block: "start" });
    setHasScrolledAwayFromLatest(false);
  }, [cancelLocateTask]);

  const scrollToOldestSignal = useCallback(() => {
    cancelLocateTask();
    const allItems = filteredFeedRef.current;
    if (allItems.length === 0) return;
    const items = timelineRef.current?.querySelectorAll<HTMLElement>(
      "[data-signal-feed-item-id]",
    );
    if (!items?.length) return;

    if (items.length < allItems.length) {
      pendingFeedNavigationRef.current = { type: "oldest" };
      setFeedRenderWindow({
        key: feedRenderWindowKeyRef.current,
        count: allItems.length,
      });
      return;
    }

    items.item(items.length - 1).scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [cancelLocateTask]);

  const captureVisibleReadingAnchor = useCallback(() => {
    const timeline = timelineRef.current;
    if (!timeline) return null;

    const boundaryTop = timelineUsesInternalScroll()
      ? timeline.getBoundingClientRect().top
      : 0;
    const items = timeline.querySelectorAll<HTMLElement>(
      "[data-signal-feed-item-id]",
    );
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      if (rect.bottom <= boundaryTop + 1 || rect.top >= window.innerHeight) {
        continue;
      }

      const itemId = item.dataset.signalFeedItemId;
      if (!itemId) return null;
      return {
        itemId,
        viewportTop: rect.top,
        savedAt: new Date().toISOString(),
      } satisfies SignalFeedReadingAnchor;
    }

    return null;
  }, [timelineUsesInternalScroll]);

  const persistVisibleReadingAnchor = useCallback(() => {
    // Opening the feed or receiving messages at the top must not overwrite
    // the last place the user deliberately scrolled down to read.
    if (enteringLatestFeedRef.current || !readingPositionIsAwayFromLatest()) {
      return null;
    }
    const anchor = captureVisibleReadingAnchor();
    if (!anchor) return null;

    try {
      window.localStorage.setItem(
        SIGNAL_FEED_READING_ANCHOR_KEY,
        JSON.stringify(anchor),
      );
    } catch {
      return null;
    }
    return anchor;
  }, [captureVisibleReadingAnchor, readingPositionIsAwayFromLatest]);

  const stageReadingPositionCompensation = useCallback(() => {
    if (enteringLatestFeedRef.current || !readingPositionIsAwayFromLatest()) {
      stagedReadingPositionRef.current = null;
      setStagedRenderTargetId(null);
      return;
    }
    const anchor = persistVisibleReadingAnchor();
    if (anchor) {
      stagedReadingPositionRef.current = anchor;
      setStagedRenderTargetId(anchor.itemId);
    }
  }, [persistVisibleReadingAnchor, readingPositionIsAwayFromLatest]);

  const scrollReadingViewportBy = useCallback(
    (top: number) => {
      if (timelineUsesInternalScroll()) {
        timelineRef.current?.scrollBy({ top });
        return;
      }

      window.scrollBy({ top });
    },
    [timelineUsesInternalScroll],
  );

  const restoreStagedReadingPosition = useCallback(
    ({ renderCount, renderKey }: { renderCount: number; renderKey: string }) => {
      const anchor = stagedReadingPositionRef.current;
      if (!anchor) return;

      window.requestAnimationFrame(() => {
        if (stagedReadingPositionRef.current !== anchor) return;

        stagedReadingPositionRef.current = null;
        const item = findTimelineItem(anchor.itemId);
        if (item) {
          const delta = calculateSignalFeedScrollDelta(
            anchor.viewportTop,
            item.getBoundingClientRect().top,
          );
          if (Math.abs(delta) >= 1) scrollReadingViewportBy(delta);
        }

        setFeedRenderWindow((current) => {
          const currentCount = current.key === renderKey ? current.count : 0;
          const nextCount = Math.max(currentCount, renderCount);
          if (current.key === renderKey && current.count === nextCount) {
            return current;
          }
          return { key: renderKey, count: nextCount };
        });
        setStagedRenderTargetId(null);
      });
    },
    [findTimelineItem, scrollReadingViewportBy],
  );

  const returnToSavedReadingPosition = useCallback(() => {
    cancelLocateTask();
    let anchor: SignalFeedReadingAnchor | null = null;
    try {
      anchor = parseSignalFeedReadingAnchor(
        window.localStorage.getItem(SIGNAL_FEED_READING_ANCHOR_KEY),
      );
    } catch {
      setReadingPositionStatus("当前浏览器无法保存阅读位置");
      return;
    }
    if (!anchor) {
      setReadingPositionStatus("暂无上次阅读位置");
      return;
    }

    const item = findTimelineItem(anchor.itemId);
    if (!item) {
      const allItems = filteredFeedRef.current;
      const rowId = resolveSignalFeedRowId(allItems, anchor.itemId);
      const requiredCount = signalFeedRenderCountForTarget(
        allItems,
        rowId,
        timelineRef.current?.querySelectorAll("[data-signal-feed-item-id]")
          .length ?? 0,
      );
      if (requiredCount > 0 && allItems[requiredCount - 1]?.id === rowId) {
        pendingFeedNavigationRef.current = { type: "saved", anchor };
        setFeedRenderWindow({
          key: feedRenderWindowKeyRef.current,
          count: requiredCount,
        });
        setReadingPositionStatus("正在返回上次阅读位置...");
        return;
      }
      setReadingPositionStatus("上次阅读内容不在当前列表");
      return;
    }

    item.scrollIntoView({ behavior: "smooth", block: "center" });
    setReadingPositionStatus("已返回上次阅读位置");
  }, [cancelLocateTask, findTimelineItem]);

  const enterLatestFeed = useCallback(() => {
    cancelLocateTask();
    enteringLatestFeedRef.current = true;
    feedNavigationEpochRef.current += 1;
    pendingFeedNavigationRef.current = null;
    stagedReadingPositionRef.current = null;
    if (feedEntryFrameRef.current !== null) {
      window.cancelAnimationFrame(feedEntryFrameRef.current);
    }
    const resetViewport = () => {
      timelineRef.current?.scrollTo({ top: 0, behavior: "auto" });
      window.scrollTo({ top: 0, behavior: "auto" });
    };
    resetViewport();
    // Browser history can restore scroll after pageshow/layout effects.
    feedEntryFrameRef.current = window.requestAnimationFrame(() => {
      resetViewport();
      setStagedRenderTargetId(null);
      setHasScrolledAwayFromLatest(false);
      feedEntryFrameRef.current = null;
      enteringLatestFeedRef.current = false;
    });
  }, [cancelLocateTask]);

  useLayoutEffect(() => {
    enterLatestFeed();
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) enterLatestFeed();
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
      feedNavigationEpochRef.current += 1;
      stagedReadingPositionRef.current = null;
      pendingFeedNavigationRef.current = null;
      if (feedEntryFrameRef.current !== null) {
        window.cancelAnimationFrame(feedEntryFrameRef.current);
        feedEntryFrameRef.current = null;
      }
      enteringLatestFeedRef.current = false;
    };
  }, [enterLatestFeed]);

  useEffect(() => {
    if (!lightboxMedia) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightboxMedia(null);
    };
    window.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [lightboxMedia]);

  useEffect(() => {
    if (!authorMenuOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        authorMenuRef.current?.contains(target)
      ) {
        return;
      }
      setAuthorMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAuthorMenuOpen(false);
    };

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [authorMenuOpen]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;

      setSeenIds((current) => {
        const sources: Array<"telegram" | "x"> =
          activeTab === "all"
            ? ["telegram", "x"]
            : activeTab === "telegram"
              ? ["telegram"]
              : activeTab === "x" || activeTab === "truth"
                ? ["x"]
              : [];
        if (sources.length === 0) return current;

        const nextSets = {
          telegram: current.telegram,
          x: current.x,
        };
        let changed = false;
        for (const source of sources) {
          const feed =
            source === "telegram"
              ? telegramSnapshot.feed
              : xSnapshot.feed.filter((item) =>
                  activeTab === "truth"
                    ? classifyXFeedSource(item) === "truth"
                    : activeTab === "x"
                      ? isMergedXSignalSource(classifyXFeedSource(item))
                      : true,
                );
          let nextSet: Set<string> | null = null;
          for (const item of feed) {
            if (!current[source].has(item.id)) {
              if (!nextSet) nextSet = new Set(current[source]);
              nextSet.add(item.id);
            }
          }
          if (nextSet) {
            nextSets[source] = nextSet;
            changed = true;
          }
        }
        return changed ? nextSets : current;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [activeTab, telegramSnapshot.feed, xSnapshot.feed]);

  const newCounts = useMemo(() => {
    const countUnseen = <T extends { id: string }>(
      feed: T[],
      seen: Set<string>,
    ) => feed.reduce((acc, item) => acc + (seen.has(item.id) ? 0 : 1), 0);
    const telegramNew = countUnseen(telegramSnapshot.feed, seenIds.telegram);
    const xNew = countUnseen(
      xSnapshot.feed.filter((item) =>
        isMergedXSignalSource(classifyXFeedSource(item)),
      ),
      seenIds.x,
    );
    const truthNew = countUnseen(
      xSnapshot.feed.filter((item) => isTruthUsername(item.username)),
      seenIds.x,
    );
    return {
      all: telegramNew + xNew + truthNew,
      telegram: telegramNew,
      x: xNew,
      truth: truthNew,
    };
  }, [telegramSnapshot.feed, xSnapshot.feed, seenIds]);
  const activeTabNewCount =
    activeTab === "telegram"
      ? newCounts.telegram
      : activeTab === "x"
        ? newCounts.x
        : activeTab === "truth"
          ? newCounts.truth
          : newCounts.all;

  const deferredSearchQuery = useDeferredValue(searchQuery);

  const unifiedFeed = useMemo(
    () => buildUnifiedFeed(telegramSnapshot, xSnapshot),
    [telegramSnapshot, xSnapshot],
  );

  const authorFilterOptions = useMemo(
    () =>
      buildSignalFeedAuthorOptions(
        unifiedFeed.filter(
          (item) =>
            matchesSignalFeedTab(item, activeTab) &&
            matchesSignalFeedCollector(item, collectorFilter),
        ),
        [
          ...(activeTab === "all" || activeTab === "x"
            ? xSnapshot.watchAccounts.filter((account) => !isTruthUsername(account.username)).map((account) => ({
                source: "x" as const,
                title: account.name || account.username,
                subtitle: formatXAuthorSubtitle(account.username, null),
              }))
            : []),
          ...((activeTab === "all" || activeTab === "telegram") && collectorFilter === "all"
            ? telegramSnapshot.channels.map((channel) => ({
                source: "telegram" as const,
                title: channel.title || channel.ref,
                subtitle: channel.username ? `@${channel.username}` : null,
              }))
            : []),
        ],
      ),
    [unifiedFeed, activeTab, collectorFilter, xSnapshot.watchAccounts, telegramSnapshot.channels],
  );
  const effectiveAuthorFilter = effectiveSignalFeedAuthorFilter(
    authorFilter,
    authorFilterOptions,
  );

  const sortedAuthorFilterOptions = useMemo(
    () =>
      [...authorFilterOptions].sort((left, right) => {
        const leftFavorite = authorFavorites.has(left.value);
        const rightFavorite = authorFavorites.has(right.value);
        if (leftFavorite !== rightFavorite) return leftFavorite ? -1 : 1;
        return 0;
      }),
    [authorFilterOptions, authorFavorites],
  );

  const authorSearchKey = authorSearch.trim().toLowerCase().replace(/^@+/, "");
  const visibleAuthorOptions = sortedAuthorFilterOptions.filter(
    (option) => !authorSearchKey || [option.label, option.value].some(
      (value) => value.toLowerCase().includes(authorSearchKey),
    ),
  );

  const selectedAuthorLabel =
    effectiveAuthorFilter === ALL_SIGNAL_FEED_AUTHOR_FILTER
      ? "全部博主 / 频道"
      : authorFilterOptions.find((option) => option.value === effectiveAuthorFilter)
          ?.label || "全部博主 / 频道";

  const favoriteAuthorCount = authorFilterOptions.reduce(
    (count, option) => count + (authorFavorites.has(option.value) ? 1 : 0),
    0,
  );

  const toggleAuthorFavorite = (value: string) => {
    const next = new Set(authorFavorites);
    if (next.has(value)) {
      next.delete(value);
    } else {
      next.add(value);
    }
    setStoredAuthorFavorites([...next]);
  };

  const selectActiveTab = (tab: FeedTab) => {
    setActiveTab(tab);
    setCollectorFilter("all");
    setAuthorFilter(ALL_SIGNAL_FEED_AUTHOR_FILTER);
  };

  const selectCollector = (collector: SignalFeedCollector) => {
    setCollectorFilter(collector);
    setAuthorFilter(ALL_SIGNAL_FEED_AUTHOR_FILTER);
    setAuthorMenuOpen(false);
  };

  const filteredFeed = useMemo(() => {
    const needle = deferredSearchQuery.trim().toLowerCase();
    const matching = unifiedFeed.filter((item) => {
      const matchesTab =
        matchesSignalFeedTab(item, activeTab);

      if (!matchesTab || !matchesSignalFeedCollector(item, collectorFilter)) {
        return false;
      }

      if (!matchesSignalFeedAuthorFilter(item, effectiveAuthorFilter)) {
        return false;
      }

      if (!needle) {
        return true;
      }

      return (
        item.title.toLowerCase().includes(needle) ||
        item.text.toLowerCase().includes(needle) ||
        item.translation?.text.toLowerCase().includes(needle) === true ||
        item.quotedTweet?.text.toLowerCase().includes(needle) === true ||
        item.quotedTweet?.translation?.text.toLowerCase().includes(needle) === true
      );
    });
    return limitNewsItems(matching, feedLimitForTab(activeTab, feedRange));
  }, [
    unifiedFeed,
    activeTab,
    collectorFilter,
    effectiveAuthorFilter,
    deferredSearchQuery,
    feedRange,
  ]);

  // Keep a group's representative when snapshots add older or newer copies.
  // Derive this state synchronously so there is no intermediate ungrouped paint.
  const [feedAggregation, setFeedAggregation] = useState(() => ({
    input: filteredFeed,
    rows: aggregateSignalFeed(filteredFeed),
  }));
  let groupedFeed = feedAggregation.rows;
  if (feedAggregation.input !== filteredFeed) {
    groupedFeed = aggregateSignalFeed(filteredFeed, feedAggregation.rows);
    setFeedAggregation({ input: filteredFeed, rows: groupedFeed });
  }

  const feedRenderWindowKey = [
    activeTab,
    collectorFilter,
    feedRange,
    effectiveAuthorFilter,
    deferredSearchQuery.trim().toLowerCase(),
  ].join("\u0000");
  const baseRenderedFeedCount =
    feedRenderWindow.key === feedRenderWindowKey
      ? Math.min(feedRenderWindow.count, groupedFeed.length)
      : initialSignalFeedRenderCount(groupedFeed.length);
  const renderedFeedCount = stagedRenderTargetId
    ? signalFeedRenderCountForTarget(
        groupedFeed,
        resolveSignalFeedRowId(groupedFeed, stagedRenderTargetId),
        baseRenderedFeedCount,
      )
    : baseRenderedFeedCount;
  const deferredFeed = useMemo(
    () => groupedFeed.slice(0, renderedFeedCount),
    [groupedFeed, renderedFeedCount],
  );
  const hasMoreFeedItems = deferredFeed.length < groupedFeed.length;

  useLayoutEffect(() => {
    filteredFeedRef.current = groupedFeed;
    feedRenderWindowKeyRef.current = feedRenderWindowKey;
  }, [feedRenderWindowKey, groupedFeed]);

  const loadMoreFeed = useCallback(() => {
    setFeedRenderWindow((current) => {
      const currentCount =
        current.key === feedRenderWindowKey
          ? current.count
          : initialSignalFeedRenderCount(groupedFeed.length);
      return {
        key: feedRenderWindowKey,
        count: nextSignalFeedRenderCount(currentCount, groupedFeed.length),
      };
    });
  }, [feedRenderWindowKey, groupedFeed.length]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (
      !sentinel ||
      !hasMoreFeedItems ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) loadMoreFeed();
      },
      {
        root: rail ? timelineRef.current : null,
        rootMargin: "360px 0px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreFeedItems, loadMoreFeed, rail]);

  useLayoutEffect(() => {
    restoreStagedReadingPosition({
      renderCount: deferredFeed.length,
      renderKey: feedRenderWindowKey,
    });
  }, [deferredFeed, feedRenderWindowKey, restoreStagedReadingPosition]);

  useLayoutEffect(() => {
    const pending = pendingFeedNavigationRef.current;
    if (!pending) return;

    const target =
      pending.type === "oldest"
        ? timelineRef.current
            ?.querySelectorAll<HTMLElement>("[data-signal-feed-item-id]")
            .item(deferredFeed.length - 1)
        : findTimelineItem(pending.anchor.itemId);
    if (!target) return;
    pendingFeedNavigationRef.current = null;
    const navigationEpoch = feedNavigationEpochRef.current;
    window.requestAnimationFrame(() => {
      if (feedNavigationEpochRef.current !== navigationEpoch) return;
      target.scrollIntoView({
        behavior: "smooth",
        block: pending.type === "oldest" ? "end" : "center",
      });
      if (pending.type === "saved") {
        setReadingPositionStatus("已返回上次阅读位置");
      }
    });
  }, [deferredFeed, findTimelineItem]);

  const clearLocatedHighlightTimer = useCallback(() => {
    if (locatedHighlightTimerRef.current !== null) {
      window.clearTimeout(locatedHighlightTimerRef.current);
      locatedHighlightTimerRef.current = null;
    }
  }, []);

  // The element that shows a located place: the card, a member inside the
  // card's folded list (opened on the way), or a quote/reply block.
  const locatedElement = useCallback((place: SignalFeedLocatePlace) => {
    const article = findTimelineItem(place.rowId);
    if (!article || article.dataset.signalFeedItemId !== place.rowId) return null;
    if (place.kind === "row") return article;
    const showsTarget = (block: HTMLElement | null) =>
      block && block.dataset.signalFeedQuoteKey === place.targetId ? block : null;
    if (!place.folded) {
      // No quote block (yet), or it quotes another post now: wait rather than
      // highlighting the card or somebody else's words.
      return showsTarget(article.querySelector<HTMLElement>("[data-signal-feed-quote-of]"));
    }
    const member = [...article.querySelectorAll<HTMLElement>("[data-signal-feed-group-member]")]
      .find((element) => element.dataset.signalFeedGroupMember === place.memberId);
    if (!member) return null;
    const details = member.closest("details");
    if (details && !details.open) details.open = true;
    if (place.kind === "member") return member;
    return showsTarget(member.querySelector<HTMLElement>("[data-signal-feed-member-quote]"));
  }, [findTimelineItem]);

  // The AI summary asks for the original post behind an opinion. Only answer
  // when this feed (with its current filters) holds it, so the summary can
  // fall back to the original post link otherwise.
  useEffect(() => {
    const handleLocate = (event: Event) => {
      const request = readSignalFeedLocateRequest(event);
      if (!request || request.handled) return;
      // Every new click (even one this feed cannot answer) ends the old task.
      cancelLocateTask();
      const rows = filteredFeedRef.current;
      let place: SignalFeedLocatePlace | null = null;
      for (const target of request.targets) {
        place = resolveSignalFeedLocateTarget(rows, target);
        if (place) break;
      }
      if (!place) return;
      request.handled = true;
      persistVisibleReadingAnchor();
      beginLocate(place, rows, true);
    };
    // Jumps to a resolved place; also used again when a live update moved the
    // post before the jump finished.
    const beginLocate = (located: SignalFeedLocatePlace, rows: readonly SignalFeedGroup<UnifiedNewsItem>[], reveal = false) => {
      // A newer click replaces the previous highlight.
      cancelLocateTask();
      clearLocatedHighlightTimer();
      feedNavigationEpochRef.current += 1;
      pendingFeedNavigationRef.current = null;
      const navigationEpoch = feedNavigationEpochRef.current;
      setLocatedPlace({ ...located, highlighted: false });
      if (reveal) window.dispatchEvent(new CustomEvent(SIGNAL_FEED_REVEAL_EVENT));

      if (!findTimelineItem(located.rowId)) {
        setFeedRenderWindow({
          key: feedRenderWindowKeyRef.current,
          count: signalFeedRenderCountForTarget(
            rows,
            located.rowId,
            timelineRef.current?.querySelectorAll("[data-signal-feed-item-id]")
              .length ?? 0,
          ),
        });
      }

      const internalScroll = () => timelineUsesInternalScroll();
      // The visible region: the reader's viewport, and on desktop also the
      // feed's own scroll box.
      const visibleRegion = () => {
        const viewport = readerViewport();
        const timeline = timelineRef.current;
        if (!timeline || !internalScroll()) return viewport;
        const box = timeline.getBoundingClientRect();
        return {
          top: Math.max(viewport.top, box.top),
          bottom: Math.min(viewport.bottom, box.bottom),
          left: Math.max(viewport.left, box.left),
          right: Math.min(viewport.right, box.right),
        };
      };
      // Scrolls the feed's own box first and hands whatever it could not
      // consume (it hit its end) to the window. Returns the pixels moved.
      const scrollChain = (delta: number) => {
        let rest = delta;
        const timeline = timelineRef.current;
        if (timeline && internalScroll()) {
          const before = timeline.scrollTop;
          timeline.scrollBy({ top: rest, behavior: "instant" });
          rest -= timeline.scrollTop - before;
        }
        if (Math.abs(rest) >= 1) {
          const before = window.scrollY;
          window.scrollBy({ top: rest, behavior: "instant" });
          rest -= window.scrollY - before;
        }
        return delta - rest;
      };
      let stopListening = () => {};
      const task = startSignalFeedLocateTask<HTMLElement>({
        alive: () => feedNavigationEpochRef.current === navigationEpoch,
        resolve: () => locatedElement(located),
        measure: (element) => ({ target: element.getBoundingClientRect(), region: visibleRegion() }),
        scrollBy: (_element, delta) => scrollChain(delta),
        // Desktop feed box below a short window or under the toolbar: show
        // enough of the box itself before centering inside it.
        ensureVisible: (element) => {
          const timeline = timelineRef.current;
          if (!timeline || !internalScroll()) return false;
          const viewport = readerViewport();
          const box = timeline.getBoundingClientRect();
          const visible = Math.min(viewport.bottom, box.bottom) - Math.max(viewport.top, box.top);
          const room = Math.min(box.height, viewport.bottom - viewport.top);
          const needed = Math.min(room, element.getBoundingClientRect().height + 48);
          if (visible >= needed - 1) return false;
          const delta = box.top > viewport.top ? Math.min(box.top - viewport.top, box.bottom - viewport.bottom) : box.bottom - viewport.bottom;
          const before = window.scrollY;
          window.scrollBy({ top: delta, behavior: "instant" });
          return Math.abs(window.scrollY - before) >= 1;
        },
        fallback: (element) => element.scrollIntoView({ block: "center", behavior: "instant" }),
        onFailed: () => {
          timelineRef.current?.setAttribute("data-signal-feed-locate-outcome", "failed");
          setLocatedPlace((current) => (current && !current.highlighted ? null : current));
        },
        onSettled: (_element, outcome) => {
          setLocatedPlace((current) =>
            current && current.rowId === located.rowId && current.kind === located.kind &&
              current.memberId === located.memberId && current.targetId === located.targetId
              ? { ...current, highlighted: true }
              : current,
          );
          timelineRef.current?.setAttribute("data-signal-feed-locate-outcome", outcome);
          clearLocatedHighlightTimer();
          locatedHighlightTimerRef.current = window.setTimeout(() => {
            locatedHighlightTimerRef.current = null;
            setLocatedPlace(null);
          }, LOCATED_HIGHLIGHT_MS);
        },
        onMissing: () => setLocatedPlace(null),
        onDone: () => {
          stopListening();
          if (locateTaskRef.current === task) locateTaskRef.current = null;
          // Superseded before it settled (e.g. "back to latest"): no stale highlight.
          setLocatedPlace((current) => (current && !current.highlighted && current.rowId === located.rowId ? null : current));
        },
        holdMs: LOCATED_HIGHLIGHT_MS,
      });
      locateTaskRef.current = task;
      // The reader scrolling the feed takes over. Gestures in the summary
      // pane (on desktop it scrolls on its own) do not move the feed.
      stopListening = onReaderScrollIntent(() => {
        const stillPending = !task.done;
        task.cancel();
        if (stillPending) {
          setLocatedPlace((current) => (current && !current.highlighted ? null : current));
        }
      }, {
        // The whole feed pane, including its floating navigation buttons.
        extraTargets: [timelineRef.current?.closest("[data-signal-feed-pane]") ?? timelineRef.current].filter((node): node is HTMLElement => Boolean(node)),
        ignore: (target) => Boolean(target.closest("[data-signal-summary-pane]")),
      });
      if (task.done) stopListening();
    };
    beginLocateRef.current = beginLocate;
    window.addEventListener(SIGNAL_FEED_LOCATE_EVENT, handleLocate);
    return () => {
      window.removeEventListener(SIGNAL_FEED_LOCATE_EVENT, handleLocate);
      if (beginLocateRef.current === beginLocate) beginLocateRef.current = null;
    };
  }, [cancelLocateTask, clearLocatedHighlightTimer, findTimelineItem, locatedElement, persistVisibleReadingAnchor, timelineUsesInternalScroll]);

  // A live update changed the located card (e.g. the same reply now quotes
  // another post). A jump still under way goes to wherever the post is now,
  // or stops when the feed no longer holds it; a highlight already shown just
  // ends instead of moving the reader again.
  useEffect(() => {
    if (!locatedPlace) return;
    const next = reconcileSignalFeedLocatePlace(groupedFeed, locatedPlace);
    if (next === locatedPlace) return;
    if (next && !locatedPlace.highlighted && beginLocateRef.current) {
      beginLocateRef.current(next, groupedFeed);
      return;
    }
    cancelLocateTask();
    clearLocatedHighlightTimer();
    setLocatedPlace(null);
  }, [cancelLocateTask, clearLocatedHighlightTimer, groupedFeed, locatedPlace]);

  // The phone layout leaves the feed panel (back to the AI summary tab).
  useEffect(() => {
    window.addEventListener(SIGNAL_FEED_LOCATE_CANCEL_EVENT, cancelLocateTask);
    return () => window.removeEventListener(SIGNAL_FEED_LOCATE_CANCEL_EVENT, cancelLocateTask);
  }, [cancelLocateTask]);

  useEffect(() => () => {
    locateTaskRef.current?.cancel();
    if (locatedHighlightTimerRef.current !== null) {
      window.clearTimeout(locatedHighlightTimerRef.current);
    }
  }, []);

  useEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline) return;

    const scheduleAnchorSave = () => {
      if (readingAnchorFrameRef.current !== null) return;
      readingAnchorFrameRef.current = window.requestAnimationFrame(() => {
        readingAnchorFrameRef.current = null;
        updateReadingNavigationState();
        persistVisibleReadingAnchor();
      });
    };

    timeline.addEventListener("scroll", scheduleAnchorSave, { passive: true });
    window.addEventListener("scroll", scheduleAnchorSave, { passive: true });
    scheduleAnchorSave();
    return () => {
      timeline.removeEventListener("scroll", scheduleAnchorSave);
      window.removeEventListener("scroll", scheduleAnchorSave);
      if (readingAnchorFrameRef.current !== null) {
        window.cancelAnimationFrame(readingAnchorFrameRef.current);
        readingAnchorFrameRef.current = null;
      }
    };
  }, [persistVisibleReadingAnchor, updateReadingNavigationState]);

  const lastRefreshAtRef = useRef(0);
  const signalRefreshRangeRef = useRef<SignalFeedRange | null>(null);
  const manualFeedRetryRef = useRef<(() => void) | null>(null);
  const [feedHealth, setFeedHealth] = useState<SignalFeedHealthState>(() =>
    createSignalFeedHealth({
      xEnabled: initialXSnapshot.status !== "paused",
      nowMs: Date.now(),
      initialTelegramOk:
        initialTelegramSnapshot.status !== "error" &&
        initialTelegramSnapshot.errors.length === 0 &&
        initialTelegramSnapshot.feed.length > 0,
      initialXOk:
        initialXSnapshot.status !== "error" &&
        initialXSnapshot.errors.length === 0 &&
        initialXSnapshot.feed.length > 0,
    }),
  );
  const [healthNowMs, setHealthNowMs] = useState(() => Date.now());
  const [feedRetrying, setFeedRetrying] = useState(false);
  const [lastFeedSuccessAt, setLastFeedSuccessAt] = useState<string | null>(null);

  useEffect(() => {
    let isActive = true;
    let refreshInFlight = false;
    const refreshAbort = new AbortController();
    const xEnabled = initialXSnapshot.status !== "paused";
    const graceTimers: Record<SignalFeedSourceKey, number | null> = {
      telegram: null,
      x: null,
    };

    const clearGraceFallback = (source: SignalFeedSourceKey) => {
      if (graceTimers[source] !== null) {
        window.clearTimeout(graceTimers[source]!);
        graceTimers[source] = null;
      }
    };

    const refreshSources = async ({
      ignoreThrottle = false,
      replace = false,
    }: {
      ignoreThrottle?: boolean;
      replace?: boolean;
    } = {}) => {
      if (refreshInFlight) {
        return;
      }
      if (!ignoreThrottle && Date.now() - lastRefreshAtRef.current < 15000) {
        return;
      }
      refreshInFlight = true;
      lastRefreshAtRef.current = Date.now();
      // Keep only messages received during this request, so a late REST
      // response cannot undo SSE edits while unrelated REST edits still apply.
      const streamUpdates = createSignalSnapshotUpdates();
      pendingSnapshotUpdatesRef.current.add(streamUpdates);
      let results: [
        PromiseSettledResult<TelegramDashboardSnapshot>,
        PromiseSettledResult<TwitterDashboardSnapshot> | null,
      ];
      try {
        const settled = await Promise.allSettled([
          requestTelegramSnapshot({ range: feedRange, signal: refreshAbort.signal }),
          requestXSnapshot({ range: feedRange, signal: refreshAbort.signal }),
        ]);
        results = [
          settled[0] as PromiseSettledResult<TelegramDashboardSnapshot>,
          settled[1] as PromiseSettledResult<TwitterDashboardSnapshot>,
        ];
      } finally {
        refreshInFlight = false;
        pendingSnapshotUpdatesRef.current.delete(streamUpdates);
      }

      if (!isActive) {
        return;
      }

      const now = Date.now();
      const [telegramResult, xResult] = results;
      const telegramOk = telegramResult.status === "fulfilled";
      const xOk = xResult?.status === "fulfilled";

      setHealthNowMs(now);
      setFeedHealth((current) => {
        let next = current;
        if (telegramOk) {
          next = markRestSuccess(next, "telegram", now);
        } else {
          next = markRestFailure(
            next,
            "telegram",
            friendlyFetchError(telegramResult.reason, "暂时无法更新，请检查网络后重试"),
          );
        }
        if (xEnabled && xResult) {
          if (xOk) {
            next = markRestSuccess(next, "x", now);
          } else {
            next = markRestFailure(
              next,
              "x",
              friendlyFetchError(xResult.reason, "暂时无法更新，请检查网络后重试"),
            );
          }
        }
        return next;
      });
      setFeedRetrying(false);

      if (!telegramOk && !xOk) {
        return;
      }
      setLastFeedSuccessAt(new Date(now).toISOString());

      stageReadingPositionCompensation();
      startTransition(() => {
        if (telegramOk) {
          setTelegramSnapshot((current) => {
            if (replace) return telegramResult.value;
            const limit = getSignalFeedRangeLimit(feedRange, "telegram");
            return mergeTelegramSnapshot(current, telegramResult.value, limit, streamUpdates.telegram);
          });
        }
        if (xOk && xResult) {
          setXSnapshot((current) => {
            if (replace) return xResult.value;
            const limit = getSignalFeedRangeLimit(feedRange, "x");
            return mergeTwitterSnapshot(current, xResult.value, limit, streamUpdates.x);
          });
        }
      });
    };

    const scheduleGraceFallback = (source: SignalFeedSourceKey) => {
      if (graceTimers[source] !== null) return;
      graceTimers[source] = window.setTimeout(() => {
        graceTimers[source] = null;
        if (!isActive) return;
        setHealthNowMs(Date.now());
        void refreshSources({ ignoreThrottle: true });
      }, STREAM_DISCONNECT_GRACE_MS);
    };

    manualFeedRetryRef.current = () => {
      setFeedRetrying(true);
      void refreshSources({ ignoreThrottle: true });
    };

    const cleanups: Array<() => void> = [];
    let telegramStreamConnected = false;
    let xStreamConnected = initialXSnapshot.status === "paused";

    const connectWithRetry = (
      url: string,
      setup: (source: EventSource) => void,
      onError: () => void,
      onOpen: () => void,
    ): (() => void) => {
      let source: EventSource | null = null;
      let retryTimer: number | null = null;
      let retryCount = 0;
      let closed = false;

      const connect = () => {
        if (closed) return;
        const es = new EventSource(url);
        source = es;
        setup(es);
        es.onopen = () => {
          retryCount = 0;
          onOpen();
        };
        es.onerror = () => {
          onError();
          if (closed) return;
          if (es.readyState !== EventSource.CLOSED) return;
          if (source === es) source = null;
          const delay = Math.min(30000, 1000 * 2 ** retryCount);
          retryCount += 1;
          retryTimer = window.setTimeout(connect, delay);
        };
      };

      connect();

      return () => {
        closed = true;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        source?.close();
      };
    };

    if (
      !pollXSnapshot &&
      initialXSnapshot.status !== "paused"
    ) {
      const handleXSnapshot = (event: Event) => {
        const payload = parseEventPayload<TwitterDashboardSnapshot>(event);
        if (!payload) {
          return;
        }

        const now = Date.now();
        xStreamConnected = true;
        clearGraceFallback("x");
        setHealthNowMs(now);
        setFeedHealth((current) => markStreamConnected(current, "x", now, true));
        setLastFeedSuccessAt(new Date(now).toISOString());
        for (const updates of pendingSnapshotUpdatesRef.current) {
          for (const item of payload.feed) updates.x.set(item.id, item);
        }
        stageReadingPositionCompensation();
        startTransition(() => {
          setXSnapshot((current) =>
            mergeTwitterSnapshot(
              current,
              payload,
              getSignalFeedRangeLimit(feedRange, "x"),
            ),
          );
        });
      };

      cleanups.push(
        connectWithRetry(
          "/api/x/events",
          (source) => {
            source.addEventListener("x-snapshot", handleXSnapshot);
          },
          () => {
            const now = Date.now();
            xStreamConnected = false;
            setHealthNowMs(now);
            setFeedHealth((current) => markStreamDisconnected(current, "x", now));
            scheduleGraceFallback("x");
            startTransition(() => {
              setXSnapshot((current) => ({
                ...current,
                isConnected: false,
                status:
                  current.status === "needs_token" || current.status === "paused"
                    ? current.status
                    : current.feed.length > 0
                      ? current.status
                      : "error",
              }));
            });
          },
          () => {
            const now = Date.now();
            xStreamConnected = true;
            clearGraceFallback("x");
            setHealthNowMs(now);
            setFeedHealth((current) => markStreamConnected(current, "x", now, false));
          },
        ),
      );
    }

    const handleTelegramSnapshot = (event: Event) => {
      const payload = parseEventPayload<TelegramDashboardSnapshot>(event);
      if (!payload) {
        return;
      }

      const now = Date.now();
      telegramStreamConnected = true;
      clearGraceFallback("telegram");
      setHealthNowMs(now);
      setFeedHealth((current) => markStreamConnected(current, "telegram", now, true));
      setLastFeedSuccessAt(new Date(now).toISOString());
      for (const updates of pendingSnapshotUpdatesRef.current) {
        for (const item of payload.feed) updates.telegram.set(item.id, item);
      }
      stageReadingPositionCompensation();
      startTransition(() => {
        setTelegramSnapshot((current) =>
          mergeTelegramSnapshot(
            current,
            payload,
            getSignalFeedRangeLimit(feedRange, "telegram"),
          ),
        );
      });
    };

    cleanups.push(
      connectWithRetry(
        "/api/telegram/events",
        (source) => {
          source.addEventListener("telegram-snapshot", handleTelegramSnapshot);
        },
        () => {
          const now = Date.now();
          telegramStreamConnected = false;
          setHealthNowMs(now);
          setFeedHealth((current) => markStreamDisconnected(current, "telegram", now));
          scheduleGraceFallback("telegram");
          startTransition(() => {
            setTelegramSnapshot((current) => ({
              ...current,
              isConnected: false,
              status: current.feed.length > 0 ? current.status : "error",
            }));
          });
        },
        () => {
          const now = Date.now();
          telegramStreamConnected = true;
          clearGraceFallback("telegram");
          setHealthNowMs(now);
          setFeedHealth((current) => markStreamConnected(current, "telegram", now, false));
        },
      ),
    );

    const refreshTimer = window.setInterval(() => {
      if (!telegramStreamConnected || !xStreamConnected) {
        setHealthNowMs(Date.now());
      }
      if (document.visibilityState !== "hidden" && shouldReconcileSignalSnapshots({
        streamsConnected: telegramStreamConnected && xStreamConnected,
        elapsedMs: Date.now() - lastRefreshAtRef.current,
      })) {
        void refreshSources();
      }
    }, SNAPSHOT_REFRESH_MS);

    const handleFocus = () => {
      void refreshSources();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshSources();
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const previousRange = signalRefreshRangeRef.current;
    signalRefreshRangeRef.current = feedRange;
    if (shouldRefreshSignalSnapshotsOnEffect(previousRange, feedRange)) {
      // The first REST response may be older than a snapshot already received
      // over SSE. Only a deliberate range change replaces the current feed.
      void refreshSources({ ignoreThrottle: true, replace: previousRange !== null });
    } else if (previousRange === null) {
      lastRefreshAtRef.current = Date.now();
    }
    return () => {
      isActive = false;
      manualFeedRetryRef.current = null;
      refreshAbort.abort();
      clearGraceFallback("telegram");
      clearGraceFallback("x");
      window.clearInterval(refreshTimer);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);

      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    initialXSnapshot.isConfigured,
    initialXSnapshot.status,
    feedRange,
    pollXSnapshot,
    stageReadingPositionCompensation,
  ]);

  const feedHealthEval = evaluateSignalFeedHealth(feedHealth, healthNowMs);
  const activeTabError =
    activeTab === "telegram"
      ? feedHealthEval.telegramError
      : activeTab === "x" || activeTab === "truth"
        ? feedHealthEval.xError
        : feedHealthEval.hasError
          ? feedHealthEval.summaryMessage
          : null;

  const mergedErrors = Array.from(
    new Set([
      ...telegramSnapshot.errors,
      ...xSnapshot.errors,
    ].map((err) => friendlyFetchError(err, "暂时无法更新，请稍后重试"))),
  );

  const truthFeedCount = xSnapshot.feed.filter((item) =>
    isTruthUsername(item.username),
  ).length;
  const xFeedCount = xSnapshot.feed.filter((item) =>
    isMergedXSignalSource(classifyXFeedSource(item)),
  ).length;
  const tabs: Array<{
    id: Exclude<FeedTab, "all">;
    label: string;
    shortLabel: string;
    count: number;
  }> = [
    {
      id: "telegram",
      label: "Telegram",
      shortLabel: "TG",
      count: telegramSnapshot.feed.length,
    },
    { id: "x", label: "X", shortLabel: "X", count: xFeedCount },
    { id: "truth", label: "Truth", shortLabel: "TS", count: truthFeedCount },
  ];
  const telegramFirstError = telegramSnapshot.errors[0] || null;

  async function refreshTelegramNow() {
    setTelegramRefreshBusy(true);
    setTelegramManualStatus("TG 刷新中...");
    const streamUpdates = createSignalSnapshotUpdates();
    pendingSnapshotUpdatesRef.current.add(streamUpdates);
    try {
      const snapshot = await requestTelegramSnapshot({ range: feedRange });
      const now = Date.now();
      setHealthNowMs(now);
      setFeedHealth((current) => markRestSuccess(current, "telegram", now));
      setLastFeedSuccessAt(new Date(now).toISOString());
      stageReadingPositionCompensation();
      startTransition(() => {
        setTelegramSnapshot((current) =>
          feedRange === DEFAULT_SIGNAL_FEED_RANGE
            ? mergeTelegramSnapshot(current, snapshot, MAX_TELEGRAM_NEWS_ITEMS, streamUpdates.telegram)
            : snapshot,
        );
      });
      const refreshedAt =
        snapshot.refresh?.finishedAt ||
        snapshot.refresh?.cacheFetchedAt ||
        snapshot.refresh?.servedAt ||
        new Date().toISOString();
      setTelegramManualStatus(
        `TG 已刷新：${formatStatusTime(refreshedAt)}，${snapshot.feed.length} 条`,
      );
    } catch (error) {
      const message = friendlyFetchError(error, "暂时无法更新，请检查网络后重试");
      const now = Date.now();
      setHealthNowMs(now);
      setFeedHealth((current) => markRestFailure(current, "telegram", message));
      setTelegramManualStatus(`TG 刷新失败：${message}`);
    } finally {
      pendingSnapshotUpdatesRef.current.delete(streamUpdates);
      setTelegramRefreshBusy(false);
    }
  }

  async function refreshMonitor985Latest() {
    setMonitor985RefreshBusy(true);
    setXCatchupStatus("刷新 985 中...");
    const streamUpdates = createSignalSnapshotUpdates();
    pendingSnapshotUpdatesRef.current.add(streamUpdates);
    try {
      const response = await fetch("/api/x/catchup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 100 }),
        cache: "no-store",
      });
      const payload = (await response.json()) as Monitor985RefreshResponse;
      if (!response.ok || !payload.success) {
        throw new Error(payload.error || `985 refresh failed (${response.status})`);
      }
      const snapshot = await requestXSnapshot({ range: feedRange });
      stageReadingPositionCompensation();
      startTransition(() => {
        setXSnapshot((current) => {
          const merged =
            feedRange === DEFAULT_SIGNAL_FEED_RANGE
              ? mergeTwitterSnapshot(current, snapshot, MAX_X_NEWS_ITEMS, streamUpdates.x)
              : snapshot;
          return payload.usage
            ? {
                ...merged,
                usage: payload.usage,
              }
            : merged;
        });
      });
      const result = payload.result;
      setXCatchupStatus(
        result
          ? `985 刷新完成：接入 ${result.accepted}/${result.fetched} 条，忽略 ${result.ignored} 条`
          : "985 刷新完成",
      );
    } catch (error) {
      setXCatchupStatus(error instanceof Error ? error.message : String(error));
    } finally {
      pendingSnapshotUpdatesRef.current.delete(streamUpdates);
      setMonitor985RefreshBusy(false);
    }
  }

  return (
    <section
      data-mobile-command-feed
      data-signal-feed-pane
      className={[
        "relative min-w-0 overflow-hidden rounded-lg border border-workspace-line-strong bg-workspace-surface shadow-[0_16px_40px_-32px_rgba(15,23,42,0.28)]",
        rail
          ? "lg:sticky lg:top-[5.25rem] lg:flex lg:h-[calc(100dvh-6rem)] lg:min-h-0 lg:flex-col"
          : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div
        data-signal-toolbar
        className="shrink-0 border-b border-workspace-line-strong bg-workspace-toolbar"
      >
        <div className="p-2.5">
          <div className="flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-foreground">Signal Flow</h2>
              <p className="mt-0.5 text-[11px] text-muted">
                {filteredFeed.length} / {unifiedFeed.length} 条信号
                {groupedFeed.length < filteredFeed.length ? ` · 按原文归并为 ${groupedFeed.length} 组` : ""}
              </p>
            </div>

            <div
              data-signal-source-tabs
              className="grid w-full min-w-0 grid-cols-4 gap-1 rounded-lg border border-workspace-line-strong bg-workspace-canvas p-1 xl:w-[34rem]"
            >
              <button
                onClick={() => selectActiveTab("all")}
                className={`relative min-w-0 overflow-hidden whitespace-nowrap rounded-md border px-1 py-1.5 text-center text-xs font-medium transition-colors sm:px-3 ${
                  activeTab === "all"
                    ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                    : "border-transparent text-muted hover:bg-panel-strong/70 hover:text-foreground"
                }`}
              >
                <span className="inline-flex min-w-0 max-w-full items-center justify-center overflow-hidden">
                  <span className="truncate">全部</span>
                </span>
                {activeTab !== "all" && newCounts.all > 0 ? (
                  <span
                    aria-label={`${newCounts.all} 条新消息`}
                    className="absolute right-1 top-1 h-2 w-2 rounded-full bg-danger sm:static sm:ml-1 sm:inline-flex sm:h-auto sm:min-w-[1.25rem] sm:items-center sm:justify-center sm:px-1.5 sm:py-0.5 sm:text-[10px] sm:font-semibold sm:leading-none sm:text-white"
                  >
                    <span className="hidden sm:inline">
                      {newCounts.all > 99 ? "99+" : newCounts.all}
                    </span>
                  </span>
                ) : null}
              </button>
              {tabs.map((tab) => {
                const newCount =
                  tab.id === "telegram"
                    ? newCounts.telegram
                    : tab.id === "x"
                      ? newCounts.x
                      : newCounts.truth;
                return (
                  <button
                    key={tab.id}
                    onClick={() => selectActiveTab(tab.id)}
                    className={`relative min-w-0 overflow-hidden whitespace-nowrap rounded-md border px-1 py-1.5 text-center text-xs font-medium transition-colors sm:px-3 ${
                      activeTab === tab.id
                        ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                        : "border-transparent text-muted hover:bg-panel-strong/70 hover:text-foreground"
                    }`}
                  >
                    <span className="inline-flex min-w-0 max-w-full items-center justify-center overflow-hidden">
                      <span className="truncate sm:hidden">{tab.shortLabel}</span>
                      <span className="hidden truncate sm:inline">{tab.label}</span>
                      <span className="ml-1 shrink-0 text-muted">
                        {formatMetric(tab.count)}
                      </span>
                    </span>
                    {activeTab !== tab.id && newCount > 0 ? (
                      <span
                        aria-label={`${newCount} 条新消息`}
                        className="absolute right-1 top-1 h-2 w-2 rounded-full bg-danger sm:static sm:ml-1 sm:inline-flex sm:h-auto sm:min-w-[1.25rem] sm:items-center sm:justify-center sm:px-1.5 sm:py-0.5 sm:text-[10px] sm:font-semibold sm:leading-none sm:text-white"
                      >
                        <span className="hidden sm:inline">
                          {newCount > 99 ? "99+" : newCount}
                        </span>
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className={`${
              mobileFiltersOpen ? "grid" : "hidden sm:grid"
            } mt-2 grid-cols-5 gap-1 rounded-lg border border-workspace-line-strong bg-workspace-canvas p-1`}
          >
            {SIGNAL_FEED_RANGE_OPTIONS.map((option) => {
              const selected = option.id === feedRange;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setFeedRange(option.id)}
                  className={`h-8 rounded-md border px-2 text-[11px] font-semibold transition-colors ${
                    selected
                      ? "border-accent/40 bg-accent-soft text-foreground shadow-sm"
                      : "border-transparent text-muted hover:bg-panel-strong/70 hover:text-foreground"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <div className="mt-2 grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(13rem,18rem)]">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="搜索关键词"
                placeholder="搜索关键词..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="h-9 min-w-0 flex-1 rounded-md border border-workspace-line-strong bg-workspace-surface px-3 text-base text-foreground placeholder:text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent-soft sm:text-xs"
              />
              <button
                type="button"
                aria-expanded={mobileFiltersOpen}
                onClick={() => setMobileFiltersOpen((open) => !open)}
                className={`inline-flex h-9 shrink-0 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors sm:hidden ${
                  mobileFiltersOpen
                    ? "border-accent/40 bg-accent-soft text-foreground"
                    : "border-workspace-line-strong bg-workspace-surface text-muted hover:text-foreground"
                }`}
              >
                筛选{mobileFiltersOpen ? " ▴" : " ▾"}
              </button>
            </div>
            <div ref={authorMenuRef} className="relative">
              <button
                type="button"
                aria-label="按博主或频道筛选"
                aria-expanded={authorMenuOpen}
                onClick={() => {
                  setAuthorSearch("");
                  setAuthorMenuOpen((open) => !open);
                }}
                className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-workspace-line-strong bg-workspace-surface px-3 text-left text-xs font-medium text-foreground transition-colors hover:bg-workspace-surface-raised focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent-soft"
              >
                <span className="min-w-0 truncate">{selectedAuthorLabel}</span>
                <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted">
                  {favoriteAuthorCount > 0 ? (
                    <span className="rounded-md border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-accent">
                      ★ {favoriteAuthorCount}
                    </span>
                  ) : null}
                  <svg
                    className={`h-3.5 w-3.5 transition-transform ${
                      authorMenuOpen ? "rotate-180" : ""
                    }`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </span>
              </button>

              {authorMenuOpen ? (
                <div className="absolute right-0 top-[calc(100%+0.35rem)] z-30 max-h-80 w-full overflow-y-auto rounded-md border border-workspace-line-strong bg-workspace-surface-raised p-1">
                  <div className="sticky top-0 z-10 bg-workspace-surface-raised p-1">
                    <input
                      type="search"
                      aria-label="搜索博主或频道"
                      placeholder="搜索博主或频道"
                      value={authorSearch}
                      onChange={(event) => setAuthorSearch(event.target.value)}
                      className="h-9 w-full rounded-md border border-workspace-line-strong bg-workspace-surface px-2 text-base text-foreground focus:border-accent focus:outline-none sm:h-8 sm:text-xs"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthorFilter(ALL_SIGNAL_FEED_AUTHOR_FILTER);
                      setAuthorMenuOpen(false);
                    }}
                    className={`flex h-8 w-full items-center justify-between rounded-md px-2 text-left text-xs font-semibold transition-colors ${
                      effectiveAuthorFilter === ALL_SIGNAL_FEED_AUTHOR_FILTER
                        ? "bg-accent-soft text-foreground"
                        : "text-muted hover:bg-background/70 hover:text-foreground"
                    }`}
                  >
                    <span>全部博主 / 频道</span>
                    <span>{authorFilterOptions.length}</span>
                  </button>
                  {!authorSearchKey && favoriteAuthorCount > 0 ? (
                    <div className="px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
                      收藏优先显示
                    </div>
                  ) : null}
                  {visibleAuthorOptions.length > 0 ? (
                    visibleAuthorOptions.map((option) => {
                      const isActive = option.value === effectiveAuthorFilter;
                      const isFavorite = authorFavorites.has(option.value);
                      return (
                        <div
                          key={option.value}
                          className={`group/author flex items-center gap-1 rounded-md ${
                            isActive ? "bg-background/80" : "hover:bg-background/55"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setAuthorFilter(option.value);
                              setAuthorMenuOpen(false);
                            }}
                            className="flex h-8 min-w-0 flex-1 items-center justify-between gap-2 px-2 text-left text-xs"
                          >
                            <span
                              className={`min-w-0 truncate ${
                                isActive
                                  ? "font-semibold text-foreground"
                                  : "text-muted group-hover/author:text-foreground"
                              }`}
                            >
                              {option.label}
                            </span>
                            <span className="shrink-0 text-[10px] text-muted">
                              {option.count}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-label={`${isFavorite ? "取消收藏" : "收藏"} ${option.label}`}
                            aria-pressed={isFavorite}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleAuthorFavorite(option.value);
                            }}
                            className={`mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors ${
                              isFavorite
                                ? "text-accent hover:bg-accent/10"
                                : "text-muted/60 hover:bg-background/80 hover:text-accent"
                            }`}
                          >
                            <svg
                              className="h-3.5 w-3.5"
                              viewBox="0 0 24 24"
                              fill={isFavorite ? "currentColor" : "none"}
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="m12 3.6 2.5 5.1 5.6.8-4 3.9.9 5.5-5-2.7-5 2.7.9-5.5-4-3.9 5.6-.8L12 3.6Z" />
                            </svg>
                          </button>
                        </div>
                      );
                    })
                  ) : (
                    <div className="px-2 py-3 text-center text-xs text-muted">
                      {authorSearchKey ? "没有匹配的博主或频道" : "暂无博主 / 频道"}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div
          className={`${
            mobileFiltersOpen ? "block" : "hidden sm:block"
          } border-t border-workspace-line-strong/70 px-2.5 py-1.5 text-[11px] text-muted`}
        >
          <div
            data-signal-utility-strip
            className="flex flex-wrap items-center gap-2 whitespace-nowrap"
          >
            <button
              type="button"
              onClick={returnToSavedReadingPosition}
              className="order-[-40] rounded-md border border-workspace-line-strong bg-workspace-surface px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:text-foreground"
            >
              返回上次阅读
            </button>
            {activeTab === "all" || activeTab === "x" ? (
              <div
                data-signal-collector-filter
                role="group"
                aria-label="X 采集来源"
                className="order-[-35] inline-flex shrink-0 items-center gap-0.5 rounded-md border border-workspace-line-strong bg-workspace-canvas p-0.5"
              >
                <span className="px-1.5 text-muted">采集</span>
                {SIGNAL_FEED_COLLECTOR_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={collectorFilter === option.id}
                    onClick={() => selectCollector(option.id)}
                    className={`h-6 min-w-[2.5rem] rounded border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      collectorFilter === option.id
                        ? "border-accent/40 bg-accent-soft text-foreground"
                        : "border-transparent text-muted hover:bg-panel-strong/70 hover:text-foreground"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
            {readingPositionStatus ? (
              <span className="max-w-[16rem] truncate text-muted">
                {readingPositionStatus}
              </span>
            ) : null}
            <span
              className={`inline-flex items-center gap-1 rounded-md border border-workspace-line-strong bg-workspace-surface px-2 py-1 font-medium ${
                telegramSnapshot.status === "live"
                  ? "text-success"
                  : telegramSnapshot.status === "error"
                    ? "text-danger"
                    : "text-warning"
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              TG{" "}
              {telegramSnapshot.status === "live"
                ? "实时"
                : telegramSnapshot.status === "error"
                  ? "异常"
                  : telegramSnapshot.status === "limited"
                    ? "限流中"
                    : telegramSnapshot.status}
            </span>
            <button
              type="button"
              disabled={telegramRefreshBusy}
              onClick={() => void refreshTelegramNow()}
              className="order-[-10] rounded-md border border-workspace-line-strong bg-workspace-surface px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:text-foreground disabled:opacity-60"
            >
              {telegramRefreshBusy ? "TG 刷新中..." : "刷新 TG"}
            </button>
            {telegramManualStatus ? (
              <span
                className={`max-w-[16rem] truncate ${
                  telegramManualStatus.includes("失败") ||
                  telegramManualStatus.toLowerCase().includes("failed") ||
                  telegramManualStatus.toLowerCase().includes("error")
                    ? "text-danger"
                    : "text-muted"
                }`}
              >
                {telegramManualStatus}
              </span>
            ) : null}
            {!pollXSnapshot && xSnapshot.isConfigured ? (
              <>
                <button
                  type="button"
                  disabled={monitor985RefreshBusy}
                  onClick={() => void refreshMonitor985Latest()}
                  className="order-[-30] rounded-md border border-accent/35 bg-accent/10 px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-60"
                >
                  {monitor985RefreshBusy ? "刷新中..." : "刷新 985"}
                </button>
              </>
            ) : null}
            {xCatchupStatus ? (
              <span
                className={`max-w-[16rem] truncate ${
                  xCatchupStatus.toLowerCase().includes("error") ||
                  xCatchupStatus.includes("failed") ||
                  xCatchupStatus.includes("失败")
                    ? "text-danger"
                    : "text-muted"
                }`}
              >
                {xCatchupStatus}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {telegramFirstError ? (
        <div
          data-telegram-fault-alert
          className="border-b border-danger/30 bg-danger-soft/35 px-3 py-2"
        >
          <p className="rounded-md border border-danger/40 bg-danger-soft px-3 py-2 text-xs font-medium leading-5 text-danger">
            <span className="font-semibold">TG 采集异常</span>
            <span className="ml-2">{telegramFirstError}</span>
          </p>
        </div>
      ) : null}

      <SignalFeedFloatingNavigation
        showLatest={hasScrolledAwayFromLatest}
        newCount={activeTabNewCount}
        onLatest={scrollToLatestSignal}
        onSaved={returnToSavedReadingPosition}
        onOldest={scrollToOldestSignal}
      />

      {/* Timeline */}
      <div
        ref={timelineRef}
        data-signal-feed-timeline
        style={{ overflowAnchor: hasScrolledAwayFromLatest ? "auto" : "none" }}
        className={`min-h-0 space-y-1.5 bg-workspace-canvas p-1.5 sm:p-2 ${
          rail ? "lg:flex-1 lg:overflow-y-auto lg:overscroll-contain" : ""
        }`}
      >
        {deferredFeed.length > 0 ? (
          <>
          {deferredFeed.map((item) => {
            const unreadMemberCount = signalFeedUnreadMemberCount(item, readItems);
            const isRead = unreadMemberCount === 0;
            const icon = SOURCE_ICON[item.source] || SOURCE_ICON.alert;
            const sourceBadge = getXSourceBadge(item.source);
            const pinStateEventLabel = getPinStateEventLabel(item.eventType);
            const copyText = item.translation?.text
              ? `${item.text}\n\n${item.translation.text}`
              : item.text;
            const quotedCopyText = item.quotedTweet?.text
              ? `\n\n引用 ${item.quotedTweet.title}: ${item.quotedTweet.text}`
              : "";

            return (
              <article
                key={item.id}
                data-signal-feed-item-id={item.id}
                data-signal-feed-member-ids={JSON.stringify(item.aliases)}
                data-signal-feed-located={locatedHere(locatedPlace, item.id, "row") || undefined}
                data-signal-feed-unread-count={unreadMemberCount}
                style={{
                  contentVisibility: "auto",
                  // `auto` keeps a card's last rendered height once it scrolls
                  // away, so estimates only apply to cards never shown yet.
                  containIntrinsicSize: "auto 0px auto 420px",
                }}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (window.getSelection()?.toString()) return;
                  persistVisibleReadingAnchor();
                  setReadItems((current) => {
                    const next = new Set(current);
                    for (const member of item.members) next.add(member.id);
                    return next;
                  });
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    persistVisibleReadingAnchor();
                    setReadItems((current) => {
                      const next = new Set(current);
                      for (const member of item.members) next.add(member.id);
                      return next;
                    });
                  }
                }}
                className={`group relative grid scroll-mt-24 cursor-pointer grid-cols-[2rem_minmax(0,1fr)] gap-2 rounded-md border border-workspace-line-strong border-l-2 border-l-accent/50 bg-workspace-surface-raised px-2.5 py-2.5 transition-colors duration-75 active:scale-[0.995] hover:border-accent/45 hover:bg-workspace-surface focus:outline-none focus:ring-2 focus:ring-accent ${
                  locatedHere(locatedPlace, item.id, "row")
                    ? LOCATED_HIGHLIGHT_CLASS
                    : ""
                }`}
              >
                {/* Avatar */}
                <div className="relative shrink-0 pt-0.5">
                  {item.avatar ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={item.avatar}
                      alt={item.title}
                      width={36}
                      height={36}
                      loading="lazy"
                      decoding="async"
                      className="h-8 w-8 rounded-md bg-workspace-surface-raised object-cover ring-1 ring-line/55"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                        const fallback = e.currentTarget.nextElementSibling as HTMLElement | null;
                        if (fallback) fallback.style.display = "flex";
                      }}
                    />
                  ) : null}
                  <div
                    className={`h-8 w-8 items-center justify-center rounded-md text-xs font-bold ring-1 ring-line/30 ${icon.tone} ${item.avatar ? "hidden" : "flex"}`}
                  >
                    {icon.letter}
                  </div>
                </div>

                {/* Content */}
                <div className="min-w-0 flex-1">
                  {/* Header line */}
                  <div className="flex items-center gap-1.5 text-[13px] leading-5">
                    {item.titleUrl === "#" ? (
                      <span className="truncate font-semibold text-foreground">{item.title}</span>
                    ) : (
                      <a href={item.titleUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="truncate font-semibold text-foreground hover:underline">
                        {item.title}
                      </a>
                    )}
                    {sourceBadge ? (
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold leading-none ${sourceBadge.className}`}
                      >
                        {sourceBadge.label}
                      </span>
                    ) : null}
                    {pinStateEventLabel ? (
                      <span className="shrink-0 rounded border border-warning/40 bg-warning-soft px-1.5 py-0.5 text-[10px] font-semibold leading-none text-warning">
                        {pinStateEventLabel}
                      </span>
                    ) : null}
                    {item.subtitle ? (
                      <span className="truncate text-muted">{item.subtitle}</span>
                    ) : null}
                    <span className="text-muted">·</span>
                    <span className="shrink-0 text-muted">
                      {item.lowFrequencyCollectedAt
                        ? `采集于 ${formatDisplayTime(item.lowFrequencyCollectedAt)}`
                        : formatDisplayTime(item.createdAt)}
                    </span>
                    {!isRead && <span className="ml-auto h-2 w-2 shrink-0 rounded-full bg-success" />}
                  </div>

                  {/* Body */}
                  <p className="selectable-text mt-1.5 whitespace-pre-wrap break-words text-[14px] leading-5 text-foreground">
                    {renderTextWithLinks(item.text)}
                  </p>

                  {/* Translation */}
                  {item.translation ? (
                    <div className="mt-2 rounded-md border border-info/20 bg-info-soft/45 px-2.5 py-2">
                      <p className="text-[11px] font-medium text-muted">
                        {formatLanguageTag(item.translation.sourceLanguage)} → {item.translation.targetLanguage}
                      </p>
                      <p className="selectable-text mt-1 whitespace-pre-wrap break-words text-[14px] leading-5 text-foreground">
                        {renderTextWithLinks(item.translation.text)}
                      </p>
                    </div>
                  ) : null}

                  {/* Media */}
                  <FeedAttachments item={item} zoom={setLightboxMedia} />

                  {/* Quoted tweet */}
                  {item.quotedTweet ? (
                    <div
                      data-signal-feed-quote-of={item.representativeId}
                      data-signal-feed-quote-key={signalFeedQuoteKey(item.representativeId, item.quotedTweet) ?? undefined}
                      data-signal-feed-located={locatedHere(locatedPlace, item.id, "quote", item.representativeId, item.quotedTweet) || undefined}
                      className={`mt-2.5 scroll-mt-24 rounded-md border border-accent/25 bg-accent/5 px-2.5 py-2 transition-colors ${
                        locatedHere(locatedPlace, item.id, "quote", item.representativeId, item.quotedTweet) ? LOCATED_HIGHLIGHT_CLASS : ""
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-1.5 text-[12px] leading-5">
                        <div className="relative h-7 w-7 shrink-0 overflow-hidden rounded-md bg-panel-strong ring-1 ring-accent/25">
                          {item.quotedTweet.avatar ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={item.quotedTweet.avatar}
                              alt={item.quotedTweet.title}
                              width={28}
                              height={28}
                              loading="lazy"
                              decoding="async"
                              className="h-7 w-7 object-cover"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                                const fallback = e.currentTarget.nextElementSibling as HTMLElement | null;
                                if (fallback) fallback.style.display = "flex";
                              }}
                            />
                          ) : null}
                          <div
                            className={`h-7 w-7 items-center justify-center text-[10px] font-bold text-muted ${item.quotedTweet.avatar ? "hidden" : "flex"}`}
                          >
                            RT
                          </div>
                        </div>
                        <span className="shrink-0 rounded-md border border-accent/25 bg-accent/10 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                          {item.quotedTweet.relation === "reply"
                            ? "回复上文"
                            : "引用/转发"}
                        </span>
                        {item.quotedTweet.titleUrl !== "#" ? (
                          <a
                            href={item.quotedTweet.titleUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="min-w-0 truncate font-semibold text-foreground hover:underline"
                          >
                            {item.quotedTweet.title}
                          </a>
                        ) : (
                          <span className="min-w-0 truncate font-semibold text-foreground">
                            {item.quotedTweet.title}
                          </span>
                        )}
                        {item.quotedTweet.subtitle ? (
                          <span className="min-w-0 truncate text-muted">
                            {item.quotedTweet.subtitle}
                          </span>
                        ) : null}
                        {item.quotedTweet.createdAt ? (
                          <>
                            <span className="text-muted">·</span>
                            <span className="shrink-0 text-muted">
                              {formatDisplayTime(item.quotedTweet.createdAt)}
                            </span>
                          </>
                        ) : null}
                        {item.quotedTweet.link !== "#" ? (
                          <a
                            href={item.quotedTweet.link}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="ml-auto shrink-0 text-[11px] text-muted hover:text-accent"
                          >
                            原文
                          </a>
                        ) : null}
                      </div>
                      {item.quotedTweet.text ? (
                        <p className="selectable-text mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">
                          {renderTextWithLinks(item.quotedTweet.text)}
                        </p>
                      ) : (
                        <p className="mt-1 text-[13px] leading-5 text-muted">
                          引用推文正在补全...
                        </p>
                      )}
                      {item.quotedTweet.translation ? (
                        <div className="mt-2 rounded-md border border-info/20 bg-info-soft/40 px-2 py-1.5">
                          <p className="text-[11px] font-medium text-muted">
                            {formatLanguageTag(item.quotedTweet.translation.sourceLanguage)} → {item.quotedTweet.translation.targetLanguage}
                          </p>
                          <p className="selectable-text mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">
                            {renderTextWithLinks(item.quotedTweet.translation.text)}
                          </p>
                        </div>
                      ) : null}
                      <FeedAttachments item={item.quotedTweet} zoom={setLightboxMedia} />
                    </div>
                  ) : null}

                  {/* Chips row */}
                  {item.members.length > 1 ? (
                    <details
                      data-signal-feed-group
                      className="mt-2 rounded-md border border-workspace-line-strong bg-workspace-canvas px-2.5 py-2"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <summary
                        className="cursor-pointer text-xs font-medium text-accent"
                        onClick={persistVisibleReadingAnchor}
                      >
                        同一原文 · {item.members.length} 条来源与评论
                        {unreadMemberCount > 0 && item.members.some((member) => readItems.has(member.id)) ? (
                          <span className="ml-2 rounded bg-success/15 px-1.5 py-0.5 text-[10px] text-success">
                            新增 {unreadMemberCount} 条未读
                          </span>
                        ) : null}
                      </summary>
                      <div className="mt-2 space-y-2">
                        {item.members.map((member) => (
                          <section
                            key={member.id}
                            data-signal-feed-group-member={member.id}
                            data-signal-feed-located={locatedHere(locatedPlace, item.id, "member", member.id) || undefined}
                            className={`min-w-0 scroll-mt-24 rounded border border-workspace-line-strong bg-workspace-surface px-2.5 py-2 transition-colors ${
                              locatedHere(locatedPlace, item.id, "member", member.id) ? LOCATED_HIGHLIGHT_CLASS : ""
                            }`}
                          >
                            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] leading-5 text-muted">
                              <span className="font-medium">{member.sourceLabel}</span>
                              <a href={member.titleUrl} target="_blank" rel="noreferrer" className="font-semibold text-foreground hover:underline">{member.title}</a>
                              {member.subtitle ? <span>{member.subtitle}</span> : null}
                              <time dateTime={member.createdAt}>{formatDisplayTime(member.createdAt)}</time>
                              {getPinStateEventLabel(member.eventType) ? <span>{getPinStateEventLabel(member.eventType)}</span> : null}
                              <button
                                type="button"
                                className="ml-auto shrink-0 text-accent"
                                disabled={readItems.has(member.id)}
                                onClick={() => setReadItems((current) => new Set([...current, member.id]))}
                              >
                                {readItems.has(member.id) ? "已读" : "标记已读"}
                              </button>
                            </div>
                            <p className="selectable-text mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{renderTextWithLinks(member.text)}</p>
                            {member.translation ? (
                              <div className="mt-1.5 rounded border border-info/20 bg-info-soft/45 px-2 py-1.5">
                                <p className="text-[10px] text-muted">{formatLanguageTag(member.translation.sourceLanguage)} → {member.translation.targetLanguage}</p>
                                <p className="selectable-text whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{renderTextWithLinks(member.translation.text)}</p>
                              </div>
                            ) : null}
                            {member.quotedTweet ? (
                              <div
                                data-signal-feed-member-quote
                                data-signal-feed-quote-key={signalFeedQuoteKey(member.id, member.quotedTweet) ?? undefined}
                                data-signal-feed-located={locatedHere(locatedPlace, item.id, "quote", member.id, member.quotedTweet) && member.id !== item.representativeId ? true : undefined}
                                className={`mt-1.5 rounded border border-accent/25 bg-accent/5 px-2 py-1.5 transition-colors ${
                                  locatedHere(locatedPlace, item.id, "quote", member.id, member.quotedTweet) && member.id !== item.representativeId ? LOCATED_HIGHLIGHT_CLASS : ""
                                }`}
                              >
                                <p className="text-[11px] text-muted">
                                  {member.quotedTweet.relation === "reply" ? "回复上文" : "引用"} · <a href={member.quotedTweet.link} target="_blank" rel="noreferrer" className="text-accent hover:underline">{member.quotedTweet.title}</a>
                                </p>
                                <p className="selectable-text whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{renderTextWithLinks(member.quotedTweet.text)}</p>
                                {member.quotedTweet.translation ? <p className="selectable-text mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{renderTextWithLinks(member.quotedTweet.translation.text)}</p> : null}
                              </div>
                            ) : null}
                            <FeedAttachments item={member} zoom={setLightboxMedia} />
                            {member.quotedTweet && <FeedAttachments item={member.quotedTweet} zoom={setLightboxMedia} />}
                            <div className="mt-1.5 flex items-center gap-3 text-[11px] text-muted">
                              {member.link !== "#" ? <a href={member.link} target="_blank" rel="noreferrer" className="text-accent hover:underline">{member.linkLabel}</a> : null}
                              <CopyButton text={`${member.text}${member.translation ? `\n\n${member.translation.text}` : ""}${member.quotedTweet ? `\n\n引用 ${member.quotedTweet.title}: ${member.quotedTweet.text}` : ""}`} />
                            </div>
                          </section>
                        ))}
                      </div>
                    </details>
                  ) : null}
                  {(item.chips.length > 0 || item.metrics.length > 0) && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {item.chips.map((chip) => (
                        <span key={`${item.id}-${chip}`} className="text-xs font-medium text-accent">
                          {chip}
                        </span>
                      ))}
                      {item.metrics.map((metric) => (
                        <span key={`${item.id}-${metric}`} className="text-xs text-muted">
                          {metric}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-2 flex max-w-[260px] items-center gap-2 text-muted">
                    <CopyButton text={`${copyText}${quotedCopyText}`} />

                    {item.link !== "#" ? (
                      <a
                        href={item.link}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex min-h-8 min-w-8 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted transition-colors hover:bg-workspace-surface-raised hover:text-accent"
                        aria-label={item.linkLabel}
                      >
                        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                          <polyline points="15 3 21 3 21 9" />
                          <line x1="10" y1="14" x2="21" y2="3" />
                        </svg>
                      </a>
                    ) : null}

                    {isMergedXSignalSource(item.source) ? null : (
                      <span
                        data-signal-source-label
                        className="ml-auto text-[11px] font-medium uppercase text-muted"
                      >
                        {item.sourceLabel}
                      </span>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
          {hasMoreFeedItems ? (
            <div
              ref={loadMoreSentinelRef}
              data-signal-feed-load-more
              className="flex justify-center px-3 py-4"
            >
              <button
                type="button"
                onClick={loadMoreFeed}
                className="h-9 rounded-md border border-workspace-line-strong bg-workspace-surface px-4 text-xs font-semibold text-muted transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-foreground"
              >
                继续加载（已显示 {deferredFeed.length} / {groupedFeed.length}）
              </button>
            </div>
          ) : null}
          </>
        ) : (unifiedFeed.length === 0 && feedHealthEval.hasError) || activeTabError ? (
          <div className="space-y-2.5 px-4 py-12 text-center" role="alert" data-signal-feed-error>
            <p className="text-sm font-semibold text-danger">
              {feedHealthEval.summaryMessage || "暂时无法读取信号列表"}
            </p>
            <p className="text-xs text-muted">
              {feedHealthEval.telegramError && !feedHealthEval.xError
                ? "Telegram 信号读取失败，请检查网络连接后重试。"
                : !feedHealthEval.telegramError && feedHealthEval.xError
                  ? "X 信号读取失败，请检查网络连接后重试。"
                  : "尚未取得最新信号数据，请检查网络连接后重试。"}
            </p>
            <button
              type="button"
              disabled={feedRetrying}
              onClick={() => manualFeedRetryRef.current?.()}
              className="inline-flex h-8 items-center justify-center rounded-md border border-danger/40 bg-panel px-3 text-xs font-semibold text-danger transition-colors hover:bg-panel-strong disabled:opacity-60"
            >
              {feedRetrying ? "读取中..." : "重新读取"}
            </button>
          </div>
        ) : (
          <div className="px-4 py-12 text-center">
            <p className="text-sm font-medium text-foreground">
              {unifiedFeed.length === 0 ? "暂无已采集信号" : "没有匹配的消息"}
            </p>
            <p className="mt-1 text-xs text-muted">
              {unifiedFeed.length === 0
                ? "可前往「设置」检查 Telegram 频道或 X 博主采集状态。"
                : "尝试放宽时间范围、清除关键词或切换博主筛选。"}
            </p>
          </div>
        )}
      </div>

      {/* Stale feed fetch notice when showing existing signals */}
      {feedHealthEval.hasError && unifiedFeed.length > 0 ? (
        <div
          role="alert"
          data-signal-feed-stale
          className="flex flex-wrap items-center justify-between gap-2 border-t border-danger/30 bg-danger-soft px-4 py-2 text-xs text-danger"
        >
          <span>
            {feedHealthEval.summaryMessage || "暂时无法更新"}，当前显示旧数据
            {lastFeedSuccessAt
              ? `（最近更新 ${formatStatusTime(lastFeedSuccessAt)}）`
              : ""}
          </span>
          <button
            type="button"
            disabled={feedRetrying}
            onClick={() => manualFeedRetryRef.current?.()}
            className="shrink-0 rounded-md border border-danger/40 bg-panel px-2.5 py-1 text-xs font-semibold text-danger transition-colors hover:bg-panel-strong disabled:opacity-60"
          >
            {feedRetrying ? "读取中..." : "重新读取"}
          </button>
        </div>
      ) : null}

      {/* Errors */}
      {mergedErrors.length > 0 ? (
        <div className="border-t border-line/50 px-4 py-3 space-y-1.5">
          {mergedErrors.map((error) => (
            <p key={error} className="text-xs leading-5 text-danger">{error}</p>
          ))}
        </div>
      ) : null}

      {/* Image lightbox */}
      {portalRoot && lightboxMedia
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-label="图片预览"
              onClick={() => setLightboxMedia(null)}
              className="fixed inset-0 z-[100] flex cursor-zoom-out items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxMedia(null);
                }}
                aria-label="关闭预览"
                className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
              >
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={lightboxMedia.previewUrl}
                alt={lightboxMedia.label}
                onClick={(e) => e.stopPropagation()}
                className="max-h-[92vh] max-w-[92vw] cursor-default rounded-md bg-white object-contain shadow-2xl"
              />
            </div>,
            portalRoot,
          )
        : null}
    </section>
  );
}
