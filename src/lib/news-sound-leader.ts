import {
  mergePlayedKeys,
  NEWS_SOUND_LEADER_KEY,
  NEWS_SOUND_MAX_PLAYED_ENTRIES,
  NEWS_SOUND_PLAYED_KEY,
  NEWS_SOUND_STREAM_PING_KEY,
  parsePlayedKeys,
} from "./news-sound-config.ts";

export type StorageLike = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

export type BroadcastChannelLike = {
  postMessage: (message: unknown) => void;
  addEventListener: (type: "message", listener: (event: { data: unknown }) => void) => void;
  removeEventListener: (type: "message", listener: (event: { data: unknown }) => void) => void;
  close: () => void;
};

type LeaderRecord = {
  tabId: string;
  unlocked: boolean;
  updatedAt: number;
  expiresAt: number;
};

export type NewsSoundBroadcastMessage =
  | { type: "leader-claim"; tabId: string; unlocked: boolean; expiresAt: number }
  | { type: "leader-release"; tabId: string }
  | { type: "played"; tabId: string; keys: string[] }
  | { type: "prefs-changed"; tabId: string; volume?: number }
  | { type: "stream-update"; tabId: string; at: number };

export const NEWS_SOUND_LEADER_LEASE_MS = 10_000;
export const NEWS_SOUND_LEADER_RENEW_MS = 4_000;

function parseLeaderRecord(raw: string | null): LeaderRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LeaderRecord>;
    if (
      typeof parsed?.tabId === "string" &&
      parsed.tabId.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return {
        tabId: parsed.tabId,
        unlocked: Boolean(parsed.unlocked),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {
    // Ignore corrupt lease records.
  }
  return null;
}

export type NewsSoundCoordinator = {
  readonly tabId: string;
  isLeader: () => boolean;
  setActive: (active: boolean) => void;
  setUnlocked: (unlocked: boolean) => void;
  readPlayedKeys: () => string[];
  claimPlayedKeys: (keys: readonly string[]) => string[];
  broadcastPrefsChanged: (volume?: number) => void;
  broadcastStreamUpdate: () => void;
  handleStorageEvent: (key: string | null) => void;
  tick: () => boolean;
  dispose: () => void;
};

/**
 * Coordinates news sound monitoring and single-play guarantees across browser tabs
 * using a localStorage lease plus optional BroadcastChannel signaling.
 * Unlocked tabs can preempt a locked leader so audio plays whenever any open tab is unlocked.
 */
export function createNewsSoundCoordinator({
  tabId,
  storage,
  channel = null,
  now = Date.now,
  leaseMs = NEWS_SOUND_LEADER_LEASE_MS,
  renewMs = NEWS_SOUND_LEADER_RENEW_MS,
  setIntervalFn = (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
  clearIntervalFn = (id: unknown) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
  onLeaderChange,
  onLeaseRenew,
  onRemotePlayed,
  onRemotePrefsChange,
  onRemoteStreamUpdate,
}: {
  tabId: string;
  storage: StorageLike | null;
  channel?: BroadcastChannelLike | null;
  now?: () => number;
  leaseMs?: number;
  renewMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (id: unknown) => void;
  onLeaderChange?: (leader: boolean) => void;
  onLeaseRenew?: () => void;
  onRemotePlayed?: (keys: string[]) => void;
  onRemotePrefsChange?: (volume?: number) => void;
  onRemoteStreamUpdate?: () => void;
}): NewsSoundCoordinator {
  let active = false;
  let unlocked = false;
  let leader = false;
  let disposed = false;
  let renewTimer: unknown = null;

  const post = (message: NewsSoundBroadcastMessage) => {
    try {
      channel?.postMessage(message);
    } catch {
      // Closed or unavailable BroadcastChannel falls back to localStorage.
    }
  };

  const setLeaderState = (next: boolean) => {
    if (leader === next) return;
    leader = next;
    onLeaderChange?.(leader);
  };

  const readLease = (): LeaderRecord | null => {
    if (!storage) return null;
    try {
      return parseLeaderRecord(storage.getItem(NEWS_SOUND_LEADER_KEY));
    } catch {
      return null;
    }
  };

  const writeLease = (record: LeaderRecord) => {
    if (!storage) return;
    try {
      storage.setItem(NEWS_SOUND_LEADER_KEY, JSON.stringify(record));
    } catch {
      // Storage may be unavailable or full.
    }
  };

  const clearOwnLease = () => {
    if (!storage) return;
    const current = readLease();
    if (current?.tabId === tabId) {
      try {
        storage.removeItem(NEWS_SOUND_LEADER_KEY);
      } catch {
        // Ignore storage errors on teardown.
      }
    }
  };

  const releaseLeadership = () => {
    const wasLeader = leader;
    clearOwnLease();
    setLeaderState(false);
    if (wasLeader) post({ type: "leader-release", tabId });
  };

  const tryElect = (): boolean => {
    if (disposed || !active) {
      releaseLeadership();
      return false;
    }
    if (!storage) {
      setLeaderState(true);
      return true;
    }

    const currentTime = now();
    const current = readLease();
    const expired = !current || current.expiresAt <= currentTime;
    const ownedBySelf = current?.tabId === tabId;
    const canPreemptLocked = Boolean(current && !expired && !ownedBySelf && unlocked && !current.unlocked);

    if (expired || ownedBySelf || canPreemptLocked) {
      const nextLease: LeaderRecord = {
        tabId,
        unlocked,
        updatedAt: currentTime,
        expiresAt: currentTime + leaseMs,
      };
      writeLease(nextLease);
      const verified = readLease();
      const won = !verified || verified.tabId === tabId;
      setLeaderState(won);
      if (won) {
        onLeaseRenew?.();
        post({ type: "leader-claim", tabId, unlocked, expiresAt: nextLease.expiresAt });
      }
      return won;
    }

    setLeaderState(false);
    return false;
  };

  const ensureTimer = () => {
    if (active && !disposed && renewTimer === null) {
      renewTimer = setIntervalFn(() => {
        tryElect();
      }, renewMs);
    } else if ((!active || disposed) && renewTimer !== null) {
      clearIntervalFn(renewTimer);
      renewTimer = null;
    }
  };

  const readPlayedKeys = (): string[] => {
    if (!storage) return [];
    try {
      const raw = storage.getItem(NEWS_SOUND_PLAYED_KEY);
      if (!raw) return [];
      return parsePlayedKeys(JSON.parse(raw), NEWS_SOUND_MAX_PLAYED_ENTRIES);
    } catch {
      return [];
    }
  };

  const claimPlayedKeys = (keys: readonly string[]): string[] => {
    if (!keys.length) return [];
    const existing = readPlayedKeys();
    const { merged, added } = mergePlayedKeys(existing, keys, NEWS_SOUND_MAX_PLAYED_ENTRIES);
    if (!added.length) return [];
    if (storage) {
      try {
        storage.setItem(NEWS_SOUND_PLAYED_KEY, JSON.stringify(merged));
      } catch {
        // Continue with in-memory dedup if storage write fails.
      }
    }
    post({ type: "played", tabId, keys: added });
    return added;
  };

  const onMessage = (event: { data: unknown }) => {
    if (disposed || !event.data || typeof event.data !== "object") return;
    const message = event.data as Partial<NewsSoundBroadcastMessage>;
    if (message.tabId === tabId) return;
    if (message.type === "leader-claim") {
      const remoteUnlocked = Boolean(message.unlocked);
      if (leader && (!unlocked || remoteUnlocked)) {
        // Re-check storage to confirm who holds the canonical lease.
        const current = readLease();
        if (current && current.tabId !== tabId) setLeaderState(false);
      } else if (active && unlocked && !remoteUnlocked) {
        tryElect();
      }
    } else if (message.type === "leader-release") {
      if (active) tryElect();
    } else if (message.type === "played" && Array.isArray(message.keys)) {
      const valid = message.keys.filter((k): k is string => typeof k === "string" && k.length > 0);
      if (valid.length) onRemotePlayed?.(valid);
    } else if (message.type === "prefs-changed") {
      const remoteVolume =
        typeof message.volume === "number" && Number.isFinite(message.volume)
          ? message.volume
          : undefined;
      onRemotePrefsChange?.(remoteVolume);
    } else if (message.type === "stream-update") {
      onRemoteStreamUpdate?.();
    }
  };

  channel?.addEventListener("message", onMessage);

  return {
    tabId,
    isLeader: () => leader,
    setActive(nextActive: boolean) {
      if (disposed || active === nextActive) return;
      active = nextActive;
      ensureTimer();
      if (active) {
        tryElect();
      } else {
        releaseLeadership();
      }
    },
    setUnlocked(nextUnlocked: boolean) {
      if (disposed || unlocked === nextUnlocked) return;
      unlocked = nextUnlocked;
      if (active) tryElect();
    },
    readPlayedKeys,
    claimPlayedKeys,
    broadcastPrefsChanged(volume?: number) {
      if (typeof volume === "number" && Number.isFinite(volume)) {
        post({ type: "prefs-changed", tabId, volume });
      } else {
        post({ type: "prefs-changed", tabId });
      }
    },
    broadcastStreamUpdate() {
      if (channel) {
        post({ type: "stream-update", tabId, at: now() });
        return;
      }
      if (storage) {
        try {
          storage.setItem(NEWS_SOUND_STREAM_PING_KEY, `${tabId}:${now()}`);
        } catch {
          // Ignore storage errors.
        }
      }
    },
    handleStorageEvent(key: string | null) {
      if (disposed) return;
      if (key === NEWS_SOUND_LEADER_KEY && active) {
        tryElect();
      } else if (key === NEWS_SOUND_PLAYED_KEY) {
        onRemotePlayed?.(readPlayedKeys());
      } else if (key === NEWS_SOUND_STREAM_PING_KEY) {
        onRemoteStreamUpdate?.();
      }
    },
    tick: tryElect,
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      ensureTimer();
      releaseLeadership();
      channel?.removeEventListener("message", onMessage);
      try {
        channel?.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}
