import type { NewsItem } from "./news-terminal-types.ts";

export const NEWS_SOUND_PREFS_KEY = "signal-hub:news-sound:prefs:v1";
export const NEWS_SOUND_PLAYED_KEY = "signal-hub:news-sound:played:v1";
export const NEWS_SOUND_STATE_KEY = "signal-hub:news-sound:state:v1";
export const NEWS_SOUND_LEADER_KEY = "signal-hub:news-sound:leader:v1";
export const NEWS_SOUND_STREAM_PING_KEY = "signal-hub:news-sound:stream-ping:v1";
export const NEWS_SOUND_BROADCAST_CHANNEL = "signal-hub:news-sound:v1";

export const NEWS_SOUND_MAX_PLAYED_ENTRIES = 500;
export const NEWS_SOUND_MAX_RULE_BASELINE_ENTRIES = 200;
/** Max publish-to-first-ingest lag accepted as live polling (covers 120s tier2/tier3 polls + ApeWire delays, rejects ancient backfills). */
export const NEWS_SOUND_MAX_INGEST_LAG_MS = 5 * 60_000;
/** Max age since server first-ingest before a sleeping tab ignores stale notifications. */
export const NEWS_SOUND_MAX_DELIVERY_AGE_MS = 5 * 60_000;
/** Small grace for whole-second WS publishedAt truncation at the exact moment a rule is armed. */
export const NEWS_SOUND_BASELINE_GRACE_MS = 2_000;
/** Window within which a new leader tab inherits persisted per-rule watermarks from the previous leader. */
export const NEWS_SOUND_HANDOVER_GRACE_MS = 20_000;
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

export const NEWS_SOUND_MIN_VOLUME = 0;
export const NEWS_SOUND_MAX_VOLUME = 100;
export const NEWS_SOUND_DEFAULT_VOLUME = 80;

export type NewsSoundPrefs = {
  /** Master mute switch. Defaults to true; channels and sources default empty so nothing plays until enabled. */
  enabled: boolean;
  /** Playback volume percentage in [0, 100]. Defaults to 80 so chimes are clearly audible out of the box. */
  volume: number;
  /** Enabled channel keys (lowercase, excluding "all"). */
  channels: string[];
  /** Enabled source keys (lowercase, trimmed, e.g. "apewire", "equationnews", "tradfin"). */
  sources: string[];
};

export const DEFAULT_NEWS_SOUND_PREFS: NewsSoundPrefs = Object.freeze({
  enabled: true,
  volume: NEWS_SOUND_DEFAULT_VOLUME,
  channels: [],
  sources: [],
});

export function normalizeNewsSoundVolume(
  value: unknown,
  fallback = NEWS_SOUND_DEFAULT_VOLUME,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(NEWS_SOUND_MIN_VOLUME, Math.min(NEWS_SOUND_MAX_VOLUME, Math.round(value)));
}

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
    return {
      enabled: true,
      volume: NEWS_SOUND_DEFAULT_VOLUME,
      channels: [],
      sources: [],
    };
  }
  const input = raw as Record<string, unknown>;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;
  const volume = normalizeNewsSoundVolume(input.volume, NEWS_SOUND_DEFAULT_VOLUME);
  const channels = Array.isArray(input.channels)
    ? [...new Set(input.channels.map(normalizeNewsSoundChannelKey).filter(Boolean))].sort()
    : [];
  const sources = Array.isArray(input.sources)
    ? [...new Set(input.sources.map(normalizeNewsSoundSourceKey).filter(Boolean))].sort()
    : [];
  return { enabled, volume, channels, sources };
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

export function setNewsSoundVolume(prefs: NewsSoundPrefs, volume: number): NewsSoundPrefs {
  const normalized = normalizeNewsSoundVolume(volume, prefs.volume);
  return prefs.volume === normalized ? prefs : { ...prefs, volume: normalized };
}

export function channelRuleKey(channel: string): string {
  const key = normalizeNewsSoundChannelKey(channel);
  return key ? `ch:${key}` : "";
}

export function sourceRuleKey(source: string): string {
  const key = normalizeNewsSoundSourceKey(source);
  return key ? `src:${key}` : "";
}

export function activeNewsSoundRuleKeys(prefs: NewsSoundPrefs): string[] {
  if (!prefs.enabled) return [];
  const keys: string[] = [];
  for (const ch of prefs.channels) {
    const key = channelRuleKey(ch);
    if (key) keys.push(key);
  }
  for (const src of prefs.sources) {
    const key = sourceRuleKey(src);
    if (key) keys.push(key);
  }
  return keys;
}

export function matchingNewsSoundRuleKeys(
  item: Pick<NewsItem, "channels" | "source">,
  prefs: NewsSoundPrefs,
): string[] {
  if (!hasActiveNewsSoundRules(prefs)) return [];
  const matched: string[] = [];
  const srcKey = normalizeNewsSoundSourceKey(item.source);
  if (srcKey && prefs.sources.includes(srcKey)) {
    matched.push(`src:${srcKey}`);
  }
  if (prefs.channels.length > 0 && Array.isArray(item.channels)) {
    for (const channel of item.channels) {
      const chKey = normalizeNewsSoundChannelKey(channel);
      if (chKey && prefs.channels.includes(chKey)) {
        const rule = `ch:${chKey}`;
        if (!matched.includes(rule)) matched.push(rule);
      }
    }
  }
  return matched;
}

export function shouldPlayNewsSound(
  item: Pick<NewsItem, "channels" | "source">,
  prefs: NewsSoundPrefs,
): boolean {
  return matchingNewsSoundRuleKeys(item, prefs).length > 0;
}

export type NewsSoundWatermarkState = {
  /** Per-rule subscription start timestamp in server UTC ms (key: "ch:<ch>" | "src:<src>"). */
  ruleStarts: Record<string, number>;
  /** Per-rule dedup keys already present in the feed when that rule was first armed. */
  ruleBaselines: Record<string, string[]>;
  /** Browser UTC ms of the last active leader heartbeat/fetch/unload (for live handover detection). */
  lastActiveAt: number;
};

export function emptyNewsSoundWatermarkState(): NewsSoundWatermarkState {
  return { ruleStarts: {}, ruleBaselines: {}, lastActiveAt: 0 };
}

export function parseNewsSoundWatermarkState(raw: unknown): NewsSoundWatermarkState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyNewsSoundWatermarkState();
  }
  const input = raw as Record<string, unknown>;
  const ruleStarts: Record<string, number> = {};
  if (input.ruleStarts && typeof input.ruleStarts === "object" && !Array.isArray(input.ruleStarts)) {
    for (const [key, value] of Object.entries(input.ruleStarts as Record<string, unknown>)) {
      if ((key.startsWith("ch:") || key.startsWith("src:")) && typeof value === "number" && Number.isFinite(value) && value > 0) {
        ruleStarts[key] = value;
      }
    }
  }
  const ruleBaselines: Record<string, string[]> = {};
  if (input.ruleBaselines && typeof input.ruleBaselines === "object" && !Array.isArray(input.ruleBaselines)) {
    for (const [key, value] of Object.entries(input.ruleBaselines as Record<string, unknown>)) {
      if (key in ruleStarts) {
        ruleBaselines[key] = parsePlayedKeys(value, NEWS_SOUND_MAX_RULE_BASELINE_ENTRIES);
      }
    }
  }
  const lastActiveAt =
    typeof input.lastActiveAt === "number" && Number.isFinite(input.lastActiveAt) && input.lastActiveAt > 0
      ? input.lastActiveAt
      : 0;
  return { ruleStarts, ruleBaselines, lastActiveAt };
}

export function pruneWatermarkStateForPrefs(
  state: NewsSoundWatermarkState,
  prefs: NewsSoundPrefs,
): NewsSoundWatermarkState {
  const active = new Set(activeNewsSoundRuleKeys(prefs));
  const ruleStarts: Record<string, number> = {};
  const ruleBaselines: Record<string, string[]> = {};
  for (const key of active) {
    if (key in state.ruleStarts) {
      ruleStarts[key] = state.ruleStarts[key];
      if (state.ruleBaselines[key]?.length) {
        ruleBaselines[key] = state.ruleBaselines[key];
      }
    }
  }
  return { ruleStarts, ruleBaselines, lastActiveAt: state.lastActiveAt };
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
  ruleStarts,
  ruleBaselines,
  baselineKeys,
  playedKeys,
  monitorStartedAt,
  now = Date.now(),
  maxIngestLagMs = NEWS_SOUND_MAX_INGEST_LAG_MS,
  maxDeliveryAgeMs = NEWS_SOUND_MAX_DELIVERY_AGE_MS,
  baselineGraceMs = NEWS_SOUND_BASELINE_GRACE_MS,
}: {
  items: readonly NewsItem[];
  prefs: NewsSoundPrefs;
  ruleStarts?: Readonly<Record<string, number>>;
  ruleBaselines?: Readonly<Record<string, ReadonlySet<string> | readonly string[]>>;
  baselineKeys?: ReadonlySet<string>;
  playedKeys: ReadonlySet<string>;
  monitorStartedAt?: number;
  now?: number;
  maxIngestLagMs?: number;
  maxDeliveryAgeMs?: number;
  baselineGraceMs?: number;
}): {
  alertable: NewsItem[];
  alertableKeys: string[];
} {
  const alertable: NewsItem[] = [];
  const alertableKeys: string[] = [];
  const batchAlerted = new Set<string>();

  const isInRuleBaseline = (ruleKey: string, keys: readonly string[]): boolean => {
    if (baselineKeys && keys.some((key) => baselineKeys.has(key))) return true;
    const entry = ruleBaselines?.[ruleKey];
    if (!entry) return false;
    if (entry instanceof Set) return keys.some((key) => entry.has(key));
    return keys.some((key) => (entry as readonly string[]).includes(key));
  };

  for (const item of items) {
    const keys = newsSoundDedupKeys(item);
    if (!keys.length) continue;
    if (keys.some((key) => playedKeys.has(key) || batchAlerted.has(key))) continue;

    if (!Number.isFinite(item.publishedAt) || !Number.isFinite(item.receivedAt)) continue;
    // Reject ancient gap-fill backfills and stale sleeping-tab wakeups while allowing normal
    // slow polling intervals (e.g. 120s tier2/tier3) and delayed ApeWire arrivals (e.g. 65s).
    if (item.receivedAt - item.publishedAt > maxIngestLagMs) continue;
    if (now - item.receivedAt > maxDeliveryAgeMs) continue;

    // Only record keys for items that match an armed rule so live items whose channels are
    // enriched seconds later (e.g. WS main -> MCP main+tier2) can still ring once.
    const matchedRules = matchingNewsSoundRuleKeys(item, prefs);
    if (!matchedRules.length) continue;

    let qualified = false;
    for (const ruleKey of matchedRules) {
      const ruleStartAt = ruleStarts ? ruleStarts[ruleKey] : monitorStartedAt;
      if (typeof ruleStartAt !== "number" || !Number.isFinite(ruleStartAt)) continue;
      if (isInRuleBaseline(ruleKey, keys)) continue;
      // Server first-ingest must occur at or after this rule was armed, and publish time must
      // not predate the rule's start (rejecting pre-open historical backfills like 90s old items).
      if (item.receivedAt < ruleStartAt) continue;
      if (item.publishedAt < ruleStartAt - baselineGraceMs) continue;
      qualified = true;
      break;
    }
    if (!qualified) continue;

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
