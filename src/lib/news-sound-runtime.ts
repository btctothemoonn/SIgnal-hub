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
};

const SERVER_SNAPSHOT: NewsSoundSnapshot = Object.freeze({
  prefs: DEFAULT_NEWS_SOUND_PREFS,
  audioState: "locked",
  isLeader: false,
  missedWhileLocked: false,
});

const SSE_CLOSE_GRACE_MS = 1_500;
const MONITOR_TEARDOWN_GRACE_MS = 1_500;
const FALLBACK_POLL_MS = 60_000;
const MAX_MEMORY_KEYS = 1_500;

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

function prefsEqual(a: NewsSoundPrefs, b: NewsSoundPrefs): boolean {
  return (
    a.enabled === b.enabled &&
    a.channels.length === b.channels.length &&
    a.sources.length === b.sources.length &&
    a.channels.every((value, index) => value === b.channels[index]) &&
    a.sources.every((value, index) => value === b.sources[index])
  );
}

function hasAddedSoundRule(previous: NewsSoundPrefs, next: NewsSoundPrefs): boolean {
  if (!previous.enabled && next.enabled) return true;
  if (next.channels.some((channel) => !previous.channels.includes(channel))) return true;
  if (next.sources.some((source) => !previous.sources.includes(source))) return true;
  return false;
}

function loadPrefsFromStorage(storage: StorageLike | null): NewsSoundPrefs {
  if (!storage) return DEFAULT_NEWS_SOUND_PREFS;
  try {
    const raw = storage.getItem(NEWS_SOUND_PREFS_KEY);
    if (!raw) return DEFAULT_NEWS_SOUND_PREFS;
    const parsed = parseNewsSoundPrefs(JSON.parse(raw));
    return prefsEqual(parsed, DEFAULT_NEWS_SOUND_PREFS) ? DEFAULT_NEWS_SOUND_PREFS : parsed;
  } catch {
    return DEFAULT_NEWS_SOUND_PREFS;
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

function trimKeySet(set: Set<string>, keep = NEWS_SOUND_MAX_PLAYED_ENTRIES) {
  if (set.size <= MAX_MEMORY_KEYS) return;
  const dropCount = set.size - keep;
  let dropped = 0;
  for (const key of set) {
    set.delete(key);
    dropped += 1;
    if (dropped >= dropCount) break;
  }
}

class NewsSoundRuntime {
  private prefs: NewsSoundPrefs = DEFAULT_NEWS_SOUND_PREFS;
  private audioState: AudioUnlockState = "locked";
  private isLeader = false;
  private missedWhileLocked = false;
  private snapshot: NewsSoundSnapshot = SERVER_SNAPSHOT;
  private initialized = false;

  private readonly uiListeners = new Set<() => void>();
  private readonly prefsListeners = new Set<() => void>();
  private readonly feedListeners = new Set<() => void>();

  private eventSource: EventSource | null = null;
  private streamConnected = false;
  private streamAttempt = 0;
  private streamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private streamCloseTimer: ReturnType<typeof setTimeout> | null = null;

  private monitorRefCount = 0;
  private monitorTeardownTimer: ReturnType<typeof setTimeout> | null = null;
  private monitorRunning = false;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  private fetchController: AbortController | null = null;
  private fetchInFlight = false;
  private pendingIncrementalFetch = false;
  private pendingRebaseline = false;
  private baselineReady = false;
  private monitorStartedAt = 0;

  /** Keys observed on the initial baseline fetch (never sound, even if enriched later). */
  private readonly baselineKeys = new Set<string>();
  /** Keys already sounded (persisted in localStorage and synced across tabs). */
  private readonly playedKeys = new Set<string>();
  /** Keys matched while audio was locked in this tab (do not replay stale alerts on unlock). */
  private readonly lockedSuppressedKeys = new Set<string>();

  private audio: NewsAudioController | null = null;
  private coordinator: NewsSoundCoordinator | null = null;
  private coalescer: SoundCoalescer | null = null;

  private ensureInitialized() {
    if (this.initialized || typeof window === "undefined") return;
    this.initialized = true;
    const storage = getBrowserStorage();
    this.prefs = loadPrefsFromStorage(storage);

    this.audio = createNewsAudioController({
      onStateChange: (nextState) => {
        this.audioState = nextState;
        if (nextState === "unlocked") {
          this.missedWhileLocked = false;
        }
        this.syncCoordinatorPreference();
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
        this.syncStreamAndMonitor();
        this.emitSnapshot();
      },
      onRemotePlayed: (keys) => {
        this.rememberPlayedKeys(keys);
      },
      onRemotePrefsChange: () => {
        this.reloadPrefsFromStorage();
      },
      onRemoteStreamUpdate: () => {
        for (const listener of this.feedListeners) listener();
      },
    });
    this.rememberPlayedKeys(this.coordinator.readPlayedKeys());

    window.addEventListener("storage", this.handleWindowStorage);
    window.addEventListener("online", this.handleWindowOnline);
    window.addEventListener("pagehide", this.handlePageUnload);
    window.addEventListener("beforeunload", this.handlePageUnload);

    // Keep SERVER_SNAPSHOT object identity when initialized state matches defaults so
    // React does not trigger an unnecessary post-hydration re-render on untouched tabs.
    if (
      this.prefs !== SERVER_SNAPSHOT.prefs ||
      this.audioState !== SERVER_SNAPSHOT.audioState ||
      this.isLeader !== SERVER_SNAPSHOT.isLeader ||
      this.missedWhileLocked !== SERVER_SNAPSHOT.missedWhileLocked
    ) {
      this.snapshot = {
        prefs: this.prefs,
        audioState: this.audioState,
        isLeader: this.isLeader,
        missedWhileLocked: this.missedWhileLocked,
      };
    }
  }

  private emitSnapshot() {
    if (
      this.snapshot.prefs === this.prefs &&
      this.snapshot.audioState === this.audioState &&
      this.snapshot.isLeader === this.isLeader &&
      this.snapshot.missedWhileLocked === this.missedWhileLocked
    ) {
      return;
    }
    this.snapshot = {
      prefs: this.prefs,
      audioState: this.audioState,
      isLeader: this.isLeader,
      missedWhileLocked: this.missedWhileLocked,
    };
    for (const listener of this.uiListeners) {
      listener();
    }
  }

  private emitPrefs() {
    for (const listener of this.prefsListeners) {
      listener();
    }
  }

  private rememberPlayedKeys(keys: readonly string[]) {
    for (const key of keys) {
      if (key) this.playedKeys.add(key);
    }
    trimKeySet(this.playedKeys);
  }

  private rememberBaselineKeys(keys: readonly string[]) {
    for (const key of keys) {
      if (key) this.baselineKeys.add(key);
    }
    trimKeySet(this.baselineKeys);
  }

  private rememberLockedSuppressedKeys(keys: readonly string[]) {
    for (const key of keys) {
      if (key) this.lockedSuppressedKeys.add(key);
    }
    trimKeySet(this.lockedSuppressedKeys);
  }

  private isMonitorActive(): boolean {
    return this.monitorRefCount > 0 && hasActiveNewsSoundRules(this.prefs);
  }

  private isStreamNeeded(): boolean {
    return this.feedListeners.size > 0 || this.isMonitorActive();
  }

  private syncCoordinatorPreference() {
    this.coordinator?.setUnlocked(this.isMonitorActive() && this.audioState === "unlocked");
  }

  private reloadPrefsFromStorage() {
    const next = loadPrefsFromStorage(getBrowserStorage());
    if (prefsEqual(next, this.prefs)) return;
    const previous = this.prefs;
    this.prefs = next;
    const addedRule = hasAddedSoundRule(previous, next);
    this.syncCoordinatorState(addedRule);
    this.emitPrefs();
    this.emitSnapshot();
  }

  private readonly handleWindowStorage = (event: StorageEvent) => {
    if (event.key === NEWS_SOUND_PREFS_KEY || event.key === null) {
      this.reloadPrefsFromStorage();
    }
    this.coordinator?.handleStorageEvent(event.key);
  };

  private readonly handleWindowOnline = () => {
    if (this.isLeader && this.isStreamNeeded() && !this.eventSource) {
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

  // --- Unified cross-tab /api/eqn-news/stream SSE connection ---

  subscribeStream(listener: () => void): () => void {
    this.ensureInitialized();
    this.feedListeners.add(listener);
    if (this.streamCloseTimer !== null) {
      clearTimeout(this.streamCloseTimer);
      this.streamCloseTimer = null;
    }
    this.syncCoordinatorState(false);
    return () => {
      this.feedListeners.delete(listener);
      if (!this.isStreamNeeded() && this.streamCloseTimer === null) {
        this.streamCloseTimer = setTimeout(() => {
          this.streamCloseTimer = null;
          if (!this.isStreamNeeded()) {
            this.syncCoordinatorState(false);
          }
        }, SSE_CLOSE_GRACE_MS);
      }
    };
  }

  private openEventSource() {
    if (typeof window === "undefined" || typeof window.EventSource !== "function") return;
    if (this.eventSource || !this.isLeader || !this.isStreamNeeded()) return;

    const wasReconnect = this.streamAttempt > 0;
    const source = new window.EventSource("/api/eqn-news/stream");
    this.eventSource = source;

    const dispatchUpdate = () => {
      for (const listener of this.feedListeners) listener();
      if (this.monitorRunning) this.handleMonitorStreamSignal();
      this.coordinator?.broadcastStreamUpdate();
    };

    source.onopen = () => {
      if (this.eventSource !== source) return;
      this.streamConnected = true;
      this.streamAttempt = 0;
      if (wasReconnect) dispatchUpdate();
    };

    source.onmessage = () => {
      if (this.eventSource !== source) return;
      this.streamConnected = true;
      this.streamAttempt = 0;
      dispatchUpdate();
    };

    source.onerror = () => {
      if (this.eventSource !== source) return;
      source.close();
      this.eventSource = null;
      this.streamConnected = false;
      if (!this.isLeader || !this.isStreamNeeded()) return;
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
    this.syncCoordinatorState(false);

    return () => {
      this.monitorRefCount = Math.max(0, this.monitorRefCount - 1);
      if (this.monitorRefCount === 0 && this.monitorTeardownTimer === null) {
        this.monitorTeardownTimer = setTimeout(() => {
          this.monitorTeardownTimer = null;
          if (this.monitorRefCount === 0) {
            this.syncCoordinatorState(false);
          }
        }, MONITOR_TEARDOWN_GRACE_MS);
      }
    };
  }

  private syncCoordinatorState(addedRule: boolean) {
    const needed = this.isStreamNeeded();
    if (!this.isMonitorActive()) {
      this.missedWhileLocked = false;
    }
    this.syncCoordinatorPreference();
    this.coordinator?.setActive(needed);
    this.syncStreamAndMonitor(addedRule);
  }

  private syncStreamAndMonitor(addedRule = false) {
    const needed = this.isStreamNeeded();
    const monitorActive = this.isMonitorActive();

    if (this.isLeader && needed) {
      if (this.streamCloseTimer !== null) {
        clearTimeout(this.streamCloseTimer);
        this.streamCloseTimer = null;
      }
      if (!this.eventSource && this.streamReconnectTimer === null) {
        this.openEventSource();
      }
    } else if (!this.isLeader || !needed) {
      // Stepping down or no longer needing SSE immediately releases the connection
      // so the browser holds at most one /api/eqn-news/stream connection across all tabs.
      this.closeEventSourceImmediately();
    }

    if (!this.isLeader || !monitorActive) {
      this.stopMonitorFeed();
      return;
    }

    if (!this.monitorRunning) {
      this.monitorRunning = true;
      this.baselineReady = false;
      this.pendingIncrementalFetch = false;
      this.pendingRebaseline = false;
      this.baselineKeys.clear();
      this.lockedSuppressedKeys.clear();
      this.monitorStartedAt = Date.now();
      this.rememberPlayedKeys(this.coordinator?.readPlayedKeys() ?? []);
      void this.fetchLatest(true);

      // Background-safe fallback poll only when SSE is disconnected.
      this.fallbackPollTimer = setInterval(() => {
        if (!this.streamConnected) {
          void this.fetchLatest(!this.baselineReady);
        }
      }, FALLBACK_POLL_MS);
    } else if (addedRule) {
      // Newly armed channel/source baselines current items silently so prior history does not ring.
      this.baselineReady = false;
      if (this.fetchInFlight) {
        this.pendingRebaseline = true;
      } else {
        void this.fetchLatest(true);
      }
    }
  }

  private handleMonitorStreamSignal() {
    if (!this.monitorRunning) return;
    if (!this.baselineReady) {
      if (!this.fetchInFlight) void this.fetchLatest(true);
      return;
    }
    void this.fetchLatest(false);
  }

  private stopMonitorFeed() {
    this.monitorRunning = false;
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
    this.pendingRebaseline = false;
    this.baselineReady = false;
  }

  private async fetchLatest(isBaseline: boolean): Promise<void> {
    if (!this.isLeader || !this.isMonitorActive()) return;
    if (this.fetchInFlight) {
      if (isBaseline) this.pendingRebaseline = true;
      else this.pendingIncrementalFetch = true;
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

      const serverNow =
        typeof data.serverTime === "number" && Number.isFinite(data.serverTime)
          ? data.serverTime
          : Date.now();

      const latestPersisted = this.coordinator?.readPlayedKeys() ?? [];
      this.rememberPlayedKeys(latestPersisted);

      if (isBaseline || !this.baselineReady) {
        for (const item of data.items) {
          this.rememberBaselineKeys(newsSoundDedupKeys(item));
        }
        this.monitorStartedAt = serverNow;
        this.baselineReady = true;
        return;
      }

      if (!this.isLeader || !this.isMonitorActive()) return;

      const suppressed =
        this.lockedSuppressedKeys.size > 0
          ? new Set<string>([...this.playedKeys, ...this.lockedSuppressedKeys])
          : this.playedKeys;

      const { alertable, alertableKeys } = selectAlertableNewsItems({
        items: data.items,
        prefs: this.prefs,
        baselineKeys: this.baselineKeys,
        playedKeys: suppressed,
        monitorStartedAt: this.monitorStartedAt,
        now: serverNow,
      });

      if (!alertable.length) return;

      if (this.audio?.getState() === "unlocked") {
        const claimed = this.coordinator
          ? this.coordinator.claimPlayedKeys(alertableKeys)
          : alertableKeys;
        this.rememberPlayedKeys(alertableKeys);
        if (claimed.length > 0) {
          this.coalescer?.trigger();
        }
      } else {
        this.rememberLockedSuppressedKeys(alertableKeys);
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
      if (this.isLeader && this.isMonitorActive()) {
        if (this.pendingRebaseline) {
          this.pendingRebaseline = false;
          this.pendingIncrementalFetch = false;
          void this.fetchLatest(true);
        } else if (this.pendingIncrementalFetch) {
          this.pendingIncrementalFetch = false;
          void this.fetchLatest(false);
        }
      }
    }
  }

  // --- Public UI API ---

  getSnapshot = (): NewsSoundSnapshot => {
    this.ensureInitialized();
    return this.snapshot;
  };

  getPrefsSnapshot = (): NewsSoundPrefs => {
    this.ensureInitialized();
    return this.prefs;
  };

  subscribeUI = (listener: () => void): (() => void) => {
    this.ensureInitialized();
    this.uiListeners.add(listener);
    return () => {
      this.uiListeners.delete(listener);
    };
  };

  subscribePrefs = (listener: () => void): (() => void) => {
    this.ensureInitialized();
    this.prefsListeners.add(listener);
    return () => {
      this.prefsListeners.delete(listener);
    };
  };

  private commitPrefs(next: NewsSoundPrefs, unlockIfActive = false) {
    this.ensureInitialized();
    const normalized = prefsEqual(next, DEFAULT_NEWS_SOUND_PREFS) ? DEFAULT_NEWS_SOUND_PREFS : next;
    const previous = this.prefs;
    const addedRule = hasAddedSoundRule(previous, normalized);
    this.prefs = normalized;
    savePrefsToStorage(getBrowserStorage(), normalized);
    this.coordinator?.broadcastPrefsChanged();
    const nowActive = hasActiveNewsSoundRules(normalized);
    this.syncCoordinatorState(addedRule);
    this.emitPrefs();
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
    this.syncCoordinatorPreference();
    this.emitSnapshot();
    return unlocked;
  }

  async testPlay(): Promise<boolean> {
    this.ensureInitialized();
    if (!this.audio) return false;
    const ok = await this.audio.testPlay();
    this.audioState = this.audio.getState();
    if (ok) this.missedWhileLocked = false;
    this.syncCoordinatorPreference();
    this.emitSnapshot();
    return ok;
  }
}

let runtimeSingleton: NewsSoundRuntime | null = null;
function getNewsSoundRuntime(): NewsSoundRuntime {
  runtimeSingleton ??= new NewsSoundRuntime();
  return runtimeSingleton;
}

const subscribeUI = (listener: () => void) => getNewsSoundRuntime().subscribeUI(listener);
const getClientSnapshot = () => getNewsSoundRuntime().getSnapshot();
const getServerSnapshot = () => SERVER_SNAPSHOT;

const subscribePrefs = (listener: () => void) => getNewsSoundRuntime().subscribePrefs(listener);
const getPrefsClientSnapshot = () => getNewsSoundRuntime().getPrefsSnapshot();
const getPrefsServerSnapshot = () => DEFAULT_NEWS_SOUND_PREFS;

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
  return useSyncExternalStore(subscribeUI, getClientSnapshot, getServerSnapshot);
}

export function useNewsSoundPrefs(): NewsSoundPrefs {
  return useSyncExternalStore(subscribePrefs, getPrefsClientSnapshot, getPrefsServerSnapshot);
}
