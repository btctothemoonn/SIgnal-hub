import type { NewsItem } from "./news-terminal-types.ts";

export const NEWS_SOUND_PREFS_KEY = "signal-hub:news-sound:prefs:v1";
export const NEWS_SOUND_PLAYED_KEY = "signal-hub:news-sound:played:v1";
export const NEWS_SOUND_LEADER_KEY = "signal-hub:news-sound:leader:v1";
export const NEWS_SOUND_STREAM_PING_KEY = "signal-hub:news-sound:stream-ping:v1";
export const NEWS_SOUND_BROADCAST_CHANNEL = "signal-hub:news-sound:v1";

export const NEWS_SOUND_MAX_PLAYED_ENTRIES = 500;
export const NEWS_SOUND_MAX_ALERT_AGE_MS = 60_000;
export const NEWS_SOUND_BASELINE_GRACE_MS = 2_000;
export const NEWS_SOUND_MIN_PLAY_GAP_MS = 1_500;

export type NewsSoundChannelOption = {
  readonly key: string;
  readonly label: string;
};

/** Primary toolbar channel tabs on /news (excluding "all"). */
export const NEWS_SOUND_PRIMARY_CHANNELS: readonly NewsSoundChannelOption[] = [
  { key: "main", label: "主站" },
  { key: "binance", label: "币安" },
  { key: "korea", label: "韩国" },
  { key: "alpha", label: "Alpha" },
  { key: "tradfi", label: "TradFi" },
  { key: "pricechange", label: "异动" },
  { key: "oi", label: "OI" },
] as const;

/** Secondary channels under "更多频道" on /news. */
export const NEWS_SOUND_MORE_CHANNELS: readonly NewsSoundChannelOption[] = [
  { key: "major", label: "主流币" },
  { key: "tier2", label: "二线币" },
  { key: "tier3", label: "小币" },
  { key: "earn", label: "理财" },
] as const;

export const NEWS_SOUND_CHANNELS: readonly NewsSoundChannelOption[] = [
  ...NEWS_SOUND_PRIMARY_CHANNELS,
  ...NEWS_SOUND_MORE_CHANNELS,
] as const;

export const NEWS_SOUND_CHANNEL_KEYS = new Set(
  NEWS_SOUND_CHANNELS.map((channel) => channel.key),
);

export type NewsSoundPrefs = {
  /** Master mute switch. Defaults to true; channels and sources default empty so nothing plays until enabled. */
  enabled: boolean;
  /** Enabled channel keys (lowercase, excluding "all"). */
  channels: string[];
  /** Enabled source keys (lowercase, trimmed, e.g. "apewire", "equationnews", "tradfin"). */
  sources: string[];
};

export const DEFAULT_NEWS_SOUND_PREFS: NewsSoundPrefs = Object.freeze({
  enabled: true,
  channels: [],
  sources: [],
});

export function normalizeNewsSoundChannelKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const normalized = value.trim().toLowerCase();
  return NEWS_SOUND_CHANNEL_KEYS.has(normalized) ? normalized : "";
}

export function normalizeNewsSoundSourceKey(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().slice(0, 120);
}

export function parseNewsSoundPrefs(raw: unknown): NewsSoundPrefs {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { enabled: true, channels: [], sources: [] };
  }
  const input = raw as Record<string, unknown>;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;
  const channels = Array.isArray(input.channels)
    ? [...new Set(input.channels.map(normalizeNewsSoundChannelKey).filter(Boolean))].sort()
    : [];
  const sources = Array.isArray(input.sources)
    ? [...new Set(input.sources.map(normalizeNewsSoundSourceKey).filter(Boolean))].sort()
    : [];
  return { enabled, channels, sources };
}

export function hasActiveNewsSoundRules(prefs: NewsSoundPrefs): boolean {
  return prefs.enabled && (prefs.channels.length > 0 || prefs.sources.length > 0);
}

export function countSelectedNewsSoundRules(prefs: NewsSoundPrefs): number {
  return prefs.channels.length + prefs.sources.length;
}

export function isNewsSoundChannelEnabled(prefs: NewsSoundPrefs, channel: string): boolean {
  const key = normalizeNewsSoundChannelKey(channel);
  return Boolean(key && prefs.channels.includes(key));
}

export function isNewsSoundSourceEnabled(prefs: NewsSoundPrefs, source: string): boolean {
  const key = normalizeNewsSoundSourceKey(source);
  return Boolean(key && prefs.sources.includes(key));
}

export function toggleNewsSoundChannel(prefs: NewsSoundPrefs, channel: string): NewsSoundPrefs {
  const key = normalizeNewsSoundChannelKey(channel);
  if (!key) return prefs;
  const exists = prefs.channels.includes(key);
  const channels = exists
    ? prefs.channels.filter((item) => item !== key)
    : [...prefs.channels, key].sort();
  return { ...prefs, channels };
}

export function toggleNewsSoundSource(prefs: NewsSoundPrefs, source: string): NewsSoundPrefs {
  const key = normalizeNewsSoundSourceKey(source);
  if (!key) return prefs;
  const exists = prefs.sources.includes(key);
  const sources = exists
    ? prefs.sources.filter((item) => item !== key)
    : [...prefs.sources, key].sort();
  return { ...prefs, sources };
}

export function setNewsSoundMasterEnabled(prefs: NewsSoundPrefs, enabled: boolean): NewsSoundPrefs {
  return prefs.enabled === enabled ? prefs : { ...prefs, enabled };
}

export function shouldPlayNewsSound(
  item: Pick<NewsItem, "channels" | "source">,
  prefs: NewsSoundPrefs,
): boolean {
  if (!hasActiveNewsSoundRules(prefs)) return false;
  const sourceKey = normalizeNewsSoundSourceKey(item.source);
  if (sourceKey && prefs.sources.includes(sourceKey)) return true;
  if (prefs.channels.length > 0 && Array.isArray(item.channels)) {
    for (const channel of item.channels) {
      const channelKey = normalizeNewsSoundChannelKey(channel);
      if (channelKey && prefs.channels.includes(channelKey)) return true;
    }
  }
  return false;
}

/**
 * Generates deduplication keys for a news item.
 * Includes both the canonical/temporary ID and bilingual text+second fingerprints so
 * when an EquationNews WS placeholder (`ws:<hash>`) is upgraded to an official numeric
 * `no` ID seconds later, it is not sounded twice.
 */
export function newsSoundDedupKeys(
  item: Pick<NewsItem, "id" | "source" | "publishedAt" | "title" | "original" | "identity" | "aliases">,
): string[] {
  const keys: string[] = [];
  const add = (key: string) => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  if (item.id) add(`id:${item.id}`);
  if (Array.isArray(item.aliases)) {
    for (const alias of item.aliases) {
      if (typeof alias === "string" && alias) add(`id:${alias}`);
    }
  }
  if (typeof item.identity === "string" && item.identity) {
    add(`ident:${item.identity}`);
  }
  const sourceKey = normalizeNewsSoundSourceKey(item.source);
  const second = Number.isFinite(item.publishedAt) ? Math.floor(item.publishedAt / 1000) : 0;
  if (sourceKey && second > 0) {
    const title = (item.title || "").trim().slice(0, 80);
    if (title) add(`fp:${sourceKey}|${second}|${title}`);
    const original = (item.original || "").trim().slice(0, 80);
    if (original && original !== title) add(`fp:${sourceKey}|${second}|${original}`);
  }
  return keys;
}

export function parsePlayedKeys(raw: unknown, max = NEWS_SOUND_MAX_PLAYED_ENTRIES): string[] {
  if (!Array.isArray(raw)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry || entry.length > 240) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }
  return deduped.length > max ? deduped.slice(deduped.length - max) : deduped;
}

export function mergePlayedKeys(
  existing: readonly string[],
  additions: readonly string[],
  max = NEWS_SOUND_MAX_PLAYED_ENTRIES,
): { merged: string[]; added: string[] } {
  const seen = new Set(existing);
  const added: string[] = [];
  const merged = [...existing];
  for (const key of additions) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(key);
    merged.push(key);
  }
  return {
    merged: merged.length > max ? merged.slice(merged.length - max) : merged,
    added,
  };
}

export function selectAlertableNewsItems({
  items,
  prefs,
  baselineKeys,
  playedKeys,
  monitorStartedAt,
  now = Date.now(),
  maxAlertAgeMs = NEWS_SOUND_MAX_ALERT_AGE_MS,
  baselineGraceMs = NEWS_SOUND_BASELINE_GRACE_MS,
}: {
  items: readonly NewsItem[];
  prefs: NewsSoundPrefs;
  baselineKeys?: ReadonlySet<string>;
  playedKeys: ReadonlySet<string>;
  monitorStartedAt: number;
  now?: number;
  maxAlertAgeMs?: number;
  baselineGraceMs?: number;
}): {
  alertable: NewsItem[];
  alertableKeys: string[];
} {
  const alertable: NewsItem[] = [];
  const alertableKeys: string[] = [];
  const batchAlerted = new Set<string>();
  const minPublishedAt = Math.max(now - maxAlertAgeMs, monitorStartedAt - baselineGraceMs);

  for (const item of items) {
    const keys = newsSoundDedupKeys(item);
    if (!keys.length) continue;
    if (keys.some((key) => playedKeys.has(key) || baselineKeys?.has(key) || batchAlerted.has(key))) {
      continue;
    }

    if (!Number.isFinite(item.publishedAt)) continue;
    // Reject historical or backfilled items older than the subscription start or max live age.
    if (item.publishedAt < minPublishedAt) continue;
    // Only record keys for items that actually match and trigger an alert so live items whose
    // channels are enriched seconds later (e.g. WS main -> MCP main+binance) can still ring once.
    if (!shouldPlayNewsSound(item, prefs)) continue;

    for (const key of keys) batchAlerted.add(key);
    alertable.push(item);
    alertableKeys.push(...keys);
  }

  return { alertable, alertableKeys };
}

export function newsStreamReconnectDelay(attempt: number, random = Math.random): number {
  const safeAttempt = Math.max(0, Math.min(5, Math.floor(attempt)));
  const base = Math.min(30_000, 1_000 * 2 ** safeAttempt);
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * 500);
  return Math.min(30_000, base + jitter);
}

export type SoundCoalescer = {
  trigger: () => void;
  dispose: () => void;
};

/**
 * Coalesces rapid bursts of news alerts so chimes never overlap or spam.
 * The first trigger plays immediately; subsequent triggers within `minGapMs`
 * collapse into a single trailing chime once the gap elapses.
 */
export function createSoundCoalescer({
  minGapMs = NEWS_SOUND_MIN_PLAY_GAP_MS,
  onPlay,
  now = Date.now,
  setTimeoutFn = (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
  clearTimeoutFn = (id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
}: {
  minGapMs?: number;
  onPlay: () => void;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (id: unknown) => void;
}): SoundCoalescer {
  let lastPlayedAt = -Infinity;
  let pendingTimer: unknown = null;
  let disposed = false;

  const fire = () => {
    if (disposed) return;
    lastPlayedAt = now();
    onPlay();
  };

  return {
    trigger() {
      if (disposed) return;
      const elapsed = now() - lastPlayedAt;
      if (elapsed >= minGapMs) {
        if (pendingTimer !== null) {
          clearTimeoutFn(pendingTimer);
          pendingTimer = null;
        }
        fire();
        return;
      }
      if (pendingTimer !== null) return;
      const delay = Math.max(0, minGapMs - elapsed);
      pendingTimer = setTimeoutFn(() => {
        pendingTimer = null;
        fire();
      }, delay);
    },
    dispose() {
      disposed = true;
      if (pendingTimer !== null) {
        clearTimeoutFn(pendingTimer);
        pendingTimer = null;
      }
    },
  };
}
