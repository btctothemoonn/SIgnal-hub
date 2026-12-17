"use client";

import { useSyncExternalStore } from "react";
import {
  createNewsAudioController,
  type AudioUnlockState,
  type NewsAudioController,
} from "./news-sound-audio.ts";
import {
  createSoundCoalescer,
  DEFAULT_NEWS_SOUND_PREFS,
  hasActiveNewsSoundRules,
  NEWS_SOUND_BROADCAST_CHANNEL,
  NEWS_SOUND_MAX_PLAYED_ENTRIES,
  NEWS_SOUND_PREFS_KEY,
  newsSoundDedupKeys,
  newsStreamReconnectDelay,
  parseNewsSoundPrefs,
  selectAlertableNewsItems,
  setNewsSoundMasterEnabled,
  toggleNewsSoundChannel,
  toggleNewsSoundSource,
  type NewsSoundPrefs,
  type SoundCoalescer,
} from "./news-sound-config.ts";
import {
  createNewsSoundCoordinator,
  type BroadcastChannelLike,
  type NewsSoundCoordinator,
  type StorageLike,
} from "./news-sound-leader.ts";
import type { NewsFeed } from "./news-terminal-types.ts";

export type NewsSoundSnapshot = {
  prefs: NewsSoundPrefs;
  audioState: AudioUnlockState;
  isLeader: boolean;
  missedWhileLocked: boolean;
  hydrated: boolean;
};

const SERVER_SNAPSHOT: NewsSoundSnapshot = Object.freeze({
  prefs: DEFAULT_NEWS_SOUND_PREFS,
  audioState: "locked",
  isLeader: false,
  missedWhileLocked: false,
  hydrated: false,
});

const SSE_CLOSE_GRACE_MS = 1_500;
const MONITOR_TEARDOWN_GRACE_MS = 1_500;
const FALLBACK_POLL_MS = 60_000;
const MAX_MEMORY_SEEN_KEYS = 1_500;

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function createBrowserChannel(): BroadcastChannelLike | null {
  if (typeof window === "undefined" || typeof window.BroadcastChannel !== "function") {
    return null;
  }
  try {
    return new window.BroadcastChannel(NEWS_SOUND_BROADCAST_CHANNEL);
  } catch {
    return null;
  }
}

function createTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function loadPrefsFromStorage(storage: StorageLike | null): NewsSoundPrefs {
  if (!storage) return { ...DEFAULT_NEWS_SOUND_PREFS, channels: [], sources: [] };
  try {
    const raw = storage.getItem(NEWS_SOUND_PREFS_KEY);
    if (!raw) return { ...DEFAULT_NEWS_SOUND_PREFS, channels: [], sources: [] };
    return parseNewsSoundPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_NEWS_SOUND_PREFS, channels: [], sources: [] };
  }
}

function savePrefsToStorage(storage: StorageLike | null, prefs: NewsSoundPrefs): void {
  if (!storage) return;
  try {
    storage.setItem(NEWS_SOUND_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage quota or privacy mode errors are non-fatal.
  }
}

class NewsSoundRuntime {
  private prefs: NewsSoundPrefs = { enabled: true, channels: [], sources: [] };
  private audioState: AudioUnlockState = "locked";
  private isLeader = false;
  private missedWhileLocked = false;
  private hydrated = false;
  private snapshot: NewsSoundSnapshot = SERVER_SNAPSHOT;
  private initialized = false;

  private readonly uiListeners = new Set<() => void>();
  private readonly streamListeners = new Set<() => void>();

  private eventSource: EventSource | null = null;
  private streamConnected = false;
  private streamAttempt = 0;
  private streamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private streamCloseTimer: ReturnType<typeof setTimeout> | null = null;

  private monitorRefCount = 0;
  private monitorTeardownTimer: ReturnType<typeof setTimeout> | null = null;
  private monitorUnsubStream: (() => void) | null = null;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  private fetchController: AbortController | null = null;
  private fetchInFlight = false;
  private pendingIncrementalFetch = false;
  private baselineReady = false;
  private monitorStartedAt = 0;
  private readonly seenKeys = new Set<string>();

  private audio: NewsAudioController | null = null;
  private coordinator: NewsSoundCoordinator | null = null;
  private coalescer: SoundCoalescer | null = null;

  private ensureInitialized() {
    if (this.initialized || typeof window === "undefined") return;
    this.initialized = true;
    const storage = getBrowserStorage();
    this.prefs = loadPrefsFromStorage(storage);
    this.hydrated = true;

    this.audio = createNewsAudioController({
      onStateChange: (nextState) => {
        this.audioState = nextState;
        if (nextState === "unlocked") {
          this.missedWhileLocked = false;
        }
        this.coordinator?.setUnlocked(nextState === "unlocked");
        this.emitSnapshot();
      },
    });
    this.audioState = this.audio.getState();

    this.coalescer = createSoundCoalescer({
      onPlay: () => {
        if (!hasActiveNewsSoundRules(this.prefs)) return;
        void this.audio?.play().then((played) => {
          if (!played && this.audio?.getState() === "locked") {
            this.missedWhileLocked = true;
            this.emitSnapshot();
          }
        });
      },
    });

    this.coordinator = createNewsSoundCoordinator({
      tabId: createTabId(),
      storage,
      channel: createBrowserChannel(),
      onLeaderChange: (leader) => {
        this.isLeader = leader;
        this.syncMonitorFeed();
        this.emitSnapshot();
      },
      onRemotePlayed: (keys) => {
        this.rememberSeenKeys(keys);
      },
      onRemotePrefsChange: () => {
        this.reloadPrefsFromStorage();
      },
    });
    this.coordinator.setUnlocked(this.audioState === "unlocked");
    this.rememberSeenKeys(this.coordinator.readPlayedKeys());

    window.addEventListener("storage", this.handleWindowStorage);
    window.addEventListener("online", this.handleWindowOnline);
    window.addEventListener("pagehide", this.handlePageUnload);
    window.addEventListener("beforeunload", this.handlePageUnload);

    this.emitSnapshot();
  }

  private emitSnapshot() {
    this.snapshot = {
      prefs: this.prefs,
      audioState: this.audioState,
      isLeader: this.isLeader,
      missedWhileLocked: this.missedWhileLocked,
      hydrated: this.hydrated,
    };
    for (const listener of this.uiListeners) {
      listener();
    }
  }

  private rememberSeenKeys(keys: readonly string[]) {
    for (const key of keys) {
      if (key) this.seenKeys.add(key);
    }
    if (this.seenKeys.size > MAX_MEMORY_SEEN_KEYS) {
      const dropCount = this.seenKeys.size - NEWS_SOUND_MAX_PLAYED_ENTRIES;
      let dropped = 0;
      for (const key of this.seenKeys) {
        this.seenKeys.delete(key);
        dropped += 1;
        if (dropped >= dropCount) break;
      }
    }
  }

  private reloadPrefsFromStorage() {
    const next = loadPrefsFromStorage(getBrowserStorage());
    if (
      next.enabled === this.prefs.enabled &&
      next.channels.length === this.prefs.channels.length &&
      next.sources.length === this.prefs.sources.length &&
      next.channels.every((value, index) => value === this.prefs.channels[index]) &&
      next.sources.every((value, index) => value === this.prefs.sources[index])
    ) {
      return;
    }
    this.prefs = next;
    this.syncMonitorActiveState();
    this.emitSnapshot();
  }

  private readonly handleWindowStorage = (event: StorageEvent) => {
    if (event.key === NEWS_SOUND_PREFS_KEY || event.key === null) {
      this.reloadPrefsFromStorage();
    }
    this.coordinator?.handleStorageEvent(event.key);
  };

  private readonly handleWindowOnline = () => {
    if (this.streamListeners.size > 0 && !this.eventSource) {
      this.streamAttempt = 0;
      if (this.streamReconnectTimer !== null) {
        clearTimeout(this.streamReconnectTimer);
        this.streamReconnectTimer = null;
      }
      this.openEventSource();
    }
  };

  private readonly handlePageUnload = () => {
    this.coordinator?.setActive(false);
    this.closeEventSourceImmediately();
  };

  // --- Shared /api/eqn-news/stream SSE connection with exponential backoff ---

  subscribeStream(listener: () => void): () => void {
    this.ensureInitialized();
    this.streamListeners.add(listener);
    if (this.streamCloseTimer !== null) {
      clearTimeout(this.streamCloseTimer);
      this.streamCloseTimer = null;
    }
    if (!this.eventSource && this.streamReconnectTimer === null) {
      this.openEventSource();
    }
    return () => {
      this.streamListeners.delete(listener);
      if (this.streamListeners.size === 0 && this.streamCloseTimer === null) {
        this.streamCloseTimer = setTimeout(() => {
          this.streamCloseTimer = null;
          if (this.streamListeners.size === 0) {
            this.closeEventSourceImmediately();
          }
        }, SSE_CLOSE_GRACE_MS);
      }
    };
  }

  private openEventSource() {
    if (typeof window === "undefined" || typeof window.EventSource !== "function") return;
    if (this.eventSource || this.streamListeners.size === 0) return;

    const wasReconnect = this.streamAttempt > 0;
    const source = new window.EventSource("/api/eqn-news/stream");
    this.eventSource = source;

    source.onopen = () => {
      if (this.eventSource !== source) return;
      this.streamConnected = true;
      this.streamAttempt = 0;
      if (wasReconnect) {
        for (const listener of this.streamListeners) listener();
      }
    };

    source.onmessage = () => {
      if (this.eventSource !== source) return;
      this.streamConnected = true;
      this.streamAttempt = 0;
      for (const listener of this.streamListeners) listener();
    };

    source.onerror = () => {
      if (this.eventSource !== source) return;
      source.close();
      this.eventSource = null;
      this.streamConnected = false;
      if (this.streamListeners.size === 0) return;
      const delay = newsStreamReconnectDelay(this.streamAttempt);
      this.streamAttempt += 1;
      if (this.streamReconnectTimer !== null) clearTimeout(this.streamReconnectTimer);
      this.streamReconnectTimer = setTimeout(() => {
        this.streamReconnectTimer = null;
        this.openEventSource();
      }, delay);
    };
  }

  private closeEventSourceImmediately() {
    if (this.streamCloseTimer !== null) {
      clearTimeout(this.streamCloseTimer);
      this.streamCloseTimer = null;
    }
    if (this.streamReconnectTimer !== null) {
      clearTimeout(this.streamReconnectTimer);
      this.streamReconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.streamConnected = false;
    this.streamAttempt = 0;
  }

  // --- Global monitor lifecycle ---

  acquireMonitor(): () => void {
    this.ensureInitialized();
    this.monitorRefCount += 1;
    if (this.monitorTeardownTimer !== null) {
      clearTimeout(this.monitorTeardownTimer);
      this.monitorTeardownTimer = null;
    }
    this.syncMonitorActiveState();

    return () => {
      this.monitorRefCount = Math.max(0, this.monitorRefCount - 1);
      if (this.monitorRefCount === 0 && this.monitorTeardownTimer === null) {
        this.monitorTeardownTimer = setTimeout(() => {
          this.monitorTeardownTimer = null;
          if (this.monitorRefCount === 0) {
            this.syncMonitorActiveState();
          }
        }, MONITOR_TEARDOWN_GRACE_MS);
      }
    };
  }

  private syncMonitorActiveState() {
    const shouldRun = this.monitorRefCount > 0 && hasActiveNewsSoundRules(this.prefs);
    if (!shouldRun) {
      this.missedWhileLocked = false;
      this.stopMonitorFeed();
      this.coordinator?.setActive(false);
      return;
    }
    this.coordinator?.setActive(true);
    this.syncMonitorFeed();
  }

  private syncMonitorFeed() {
    const shouldFeed =
      this.monitorRefCount > 0 &&
      hasActiveNewsSoundRules(this.prefs) &&
      this.isLeader;

    if (!shouldFeed) {
      this.stopMonitorFeed();
      return;
    }
    if (this.monitorUnsubStream) return;

    this.baselineReady = false;
    this.pendingIncrementalFetch = false;
    this.monitorStartedAt = Date.now();
    this.rememberSeenKeys(this.coordinator?.readPlayedKeys() ?? []);

    this.monitorUnsubStream = this.subscribeStream(() => {
      if (!this.baselineReady) {
        if (!this.fetchInFlight) void this.fetchLatest(true);
        return;
      }
      void this.fetchLatest(false);
    });

    void this.fetchLatest(true);

    // Background-safe fallback poll only when SSE is disconnected.
    this.fallbackPollTimer = setInterval(() => {
      if (!this.streamConnected) {
        void this.fetchLatest(!this.baselineReady);
      }
    }, FALLBACK_POLL_MS);
  }

  private stopMonitorFeed() {
    if (this.monitorUnsubStream) {
      this.monitorUnsubStream();
      this.monitorUnsubStream = null;
    }
    if (this.fallbackPollTimer !== null) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
    if (this.fetchController) {
      this.fetchController.abort();
      this.fetchController = null;
    }
    this.fetchInFlight = false;
    this.pendingIncrementalFetch = false;
    this.baselineReady = false;
  }

  private async fetchLatest(isBaseline: boolean): Promise<void> {
    if (!this.isLeader || !hasActiveNewsSoundRules(this.prefs)) return;
    if (this.fetchInFlight) {
      if (!isBaseline) this.pendingIncrementalFetch = true;
      return;
    }
    this.fetchInFlight = true;
    const controller = new AbortController();
    this.fetchController = controller;
    try {
      const response = await fetch("/api/eqn-news?channel=all&limit=50", {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok || controller.signal.aborted) return;
      const data = (await response.json()) as NewsFeed;
      if (controller.signal.aborted || !Array.isArray(data?.items)) return;

      const latestPersisted = this.coordinator?.readPlayedKeys() ?? [];
      this.rememberSeenKeys(latestPersisted);

      if (isBaseline || !this.baselineReady) {
        for (const item of data.items) {
          this.rememberSeenKeys(newsSoundDedupKeys(item));
        }
        this.baselineReady = true;
        return;
      }

      if (!this.isLeader || !hasActiveNewsSoundRules(this.prefs)) return;

      const { alertable, alertableKeys, allSeenKeys } = selectAlertableNewsItems({
        items: data.items,
        prefs: this.prefs,
        playedKeys: this.seenKeys,
        monitorStartedAt: this.monitorStartedAt,
        now: Date.now(),
      });
      this.rememberSeenKeys(allSeenKeys);

      if (!alertable.length) return;

      if (this.audio?.getState() === "unlocked") {
        const claimed = this.coordinator
          ? this.coordinator.claimPlayedKeys(alertableKeys)
          : alertableKeys;
        if (claimed.length > 0) {
          this.coalescer?.trigger();
        }
      } else {
        this.missedWhileLocked = true;
        this.emitSnapshot();
      }
    } catch {
      // Transient network or abort errors are ignored; next SSE/poll recovers cleanly.
    } finally {
      if (this.fetchController === controller) {
        this.fetchController = null;
      }
      this.fetchInFlight = false;
      if (this.pendingIncrementalFetch && this.isLeader && hasActiveNewsSoundRules(this.prefs)) {
        this.pendingIncrementalFetch = false;
        void this.fetchLatest(false);
      }
    }
  }

  // --- Public UI API ---

  getSnapshot = (): NewsSoundSnapshot => {
    this.ensureInitialized();
    return this.snapshot;
  };

  subscribeUI = (listener: () => void): (() => void) => {
    this.ensureInitialized();
    this.uiListeners.add(listener);
    return () => {
      this.uiListeners.delete(listener);
    };
  };

  private commitPrefs(next: NewsSoundPrefs, unlockIfActive = false) {
    this.ensureInitialized();
    const hadActive = hasActiveNewsSoundRules(this.prefs);
    this.prefs = next;
    savePrefsToStorage(getBrowserStorage(), next);
    this.coordinator?.broadcastPrefsChanged();
    const nowActive = hasActiveNewsSoundRules(next);
    if (!hadActive && nowActive) {
      this.monitorStartedAt = Date.now();
    }
    this.syncMonitorActiveState();
    this.emitSnapshot();
    if (unlockIfActive && nowActive && this.audio?.getState() === "locked") {
      void this.unlockAudio();
    }
  }

  setMasterEnabled(enabled: boolean) {
    this.ensureInitialized();
    const next = setNewsSoundMasterEnabled(this.prefs, enabled);
    this.commitPrefs(next, enabled);
  }

  toggleChannel(channel: string) {
    this.ensureInitialized();
    const next = toggleNewsSoundChannel(this.prefs, channel);
    const turnedOn = next.channels.length > this.prefs.channels.length;
    this.commitPrefs(next, turnedOn);
  }

  toggleSource(source: string) {
    this.ensureInitialized();
    const next = toggleNewsSoundSource(this.prefs, source);
    const turnedOn = next.sources.length > this.prefs.sources.length;
    this.commitPrefs(next, turnedOn);
  }

  async unlockAudio(): Promise<boolean> {
    this.ensureInitialized();
    if (!this.audio) return false;
    const unlocked = await this.audio.unlock();
    this.audioState = this.audio.getState();
    if (unlocked) this.missedWhileLocked = false;
    this.coordinator?.setUnlocked(unlocked);
    this.emitSnapshot();
    return unlocked;
  }

  async testPlay(): Promise<boolean> {
    this.ensureInitialized();
    if (!this.audio) return false;
    const ok = await this.audio.testPlay();
    this.audioState = this.audio.getState();
    if (ok) this.missedWhileLocked = false;
    this.coordinator?.setUnlocked(this.audioState === "unlocked");
    this.emitSnapshot();
    return ok;
  }
}

let runtimeSingleton: NewsSoundRuntime | null = null;
function getNewsSoundRuntime(): NewsSoundRuntime {
  runtimeSingleton ??= new NewsSoundRuntime();
  return runtimeSingleton;
}

export function subscribeNewsStream(listener: () => void): () => void {
  return getNewsSoundRuntime().subscribeStream(listener);
}

export function acquireNewsSoundMonitor(): () => void {
  return getNewsSoundRuntime().acquireMonitor();
}

export function setNewsSoundEnabled(enabled: boolean): void {
  getNewsSoundRuntime().setMasterEnabled(enabled);
}

export function toggleNewsSoundChannelSetting(channel: string): void {
  getNewsSoundRuntime().toggleChannel(channel);
}

export function toggleNewsSoundSourceSetting(source: string): void {
  getNewsSoundRuntime().toggleSource(source);
}

export function unlockNewsSoundAudio(): Promise<boolean> {
  return getNewsSoundRuntime().unlockAudio();
}

export function testPlayNewsSound(): Promise<boolean> {
  return getNewsSoundRuntime().testPlay();
}

export function useNewsSoundState(): NewsSoundSnapshot {
  return useSyncExternalStore(
    (listener) => getNewsSoundRuntime().subscribeUI(listener),
    () => getNewsSoundRuntime().getSnapshot(),
    () => SERVER_SNAPSHOT,
  );
}
