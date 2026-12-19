import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_NEWS_SOUND_PREFS,
  NEWS_SOUND_PREFS_KEY,
  parseNewsSoundPrefs,
  setNewsSoundVolume,
} from "./news-sound-config.ts";
import { createNewsSoundCoordinator } from "./news-sound-leader.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createChannelBus() {
  const endpoints = new Set();
  return {
    connect() {
      const listeners = new Set();
      const endpoint = {
        postMessage(data) {
          for (const peer of endpoints) {
            if (peer === endpoint) continue;
            peer.dispatch(data);
          }
        },
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          listeners.delete(listener);
        },
        dispatch(data) {
          for (const listener of listeners) listener({ data });
        },
        close() {
          endpoints.delete(endpoint);
          listeners.clear();
        },
      };
      endpoints.add(endpoint);
      return endpoint;
    },
  };
}

test("only one tab becomes leader, unlocked tab preempts locked leader, and failover works on dispose", () => {
  const storage = createMemoryStorage();
  const bus = createChannelBus();
  let now = 10_000;

  const tabA = createNewsSoundCoordinator({
    tabId: "tab-a",
    storage,
    channel: bus.connect(),
    now: () => now,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const tabB = createNewsSoundCoordinator({
    tabId: "tab-b",
    storage,
    channel: bus.connect(),
    now: () => now,
    setIntervalFn: () => 2,
    clearIntervalFn: () => {},
  });

  tabA.setActive(true);
  tabB.setActive(true);
  assert.equal(tabA.isLeader(), true);
  assert.equal(tabB.isLeader(), false);

  // Tab B unlocks audio while Tab A is still locked -> Tab B takes over leadership
  tabB.setUnlocked(true);
  assert.equal(tabB.isLeader(), true);
  assert.equal(tabA.isLeader(), false);

  // Tab A also unlocks -> Tab B remains the single leader while lease is fresh
  tabA.setUnlocked(true);
  assert.equal(tabB.isLeader(), true);
  assert.equal(tabA.isLeader(), false);

  // Tab B closes -> releases lease & notifies Tab A -> Tab A takes over immediately
  tabB.dispose();
  assert.equal(tabA.isLeader(), true);

  tabA.dispose();
});

test("cross-tab claimPlayedKeys ensures only the first tab claims and plays a news item", () => {
  const storage = createMemoryStorage();
  const bus = createChannelBus();
  const remoteReceivedByB = [];

  const tabA = createNewsSoundCoordinator({
    tabId: "tab-a",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const tabB = createNewsSoundCoordinator({
    tabId: "tab-b",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 2,
    clearIntervalFn: () => {},
    onRemotePlayed: (keys) => remoteReceivedByB.push(...keys),
  });

  const keys = ["id:ape:1:55", "fp:apewire|1700000000|Headline"];
  const claimedByA = tabA.claimPlayedKeys(keys);
  assert.deepEqual(claimedByA, keys);
  assert.deepEqual(remoteReceivedByB, keys);

  // Second tab attempting to claim the exact same keys gets empty array -> does not play twice
  const claimedByB = tabB.claimPlayedKeys(keys);
  assert.deepEqual(claimedByB, []);

  // Expired lease takeover when leader crashes without unload
  let now = 50_000;
  const tabC = createNewsSoundCoordinator({
    tabId: "tab-c",
    storage,
    now: () => now,
    setIntervalFn: () => 3,
    clearIntervalFn: () => {},
  });
  tabC.setActive(true);
  assert.equal(tabC.isLeader(), true);
  const tabD = createNewsSoundCoordinator({
    tabId: "tab-d",
    storage,
    now: () => now,
    setIntervalFn: () => 4,
    clearIntervalFn: () => {},
  });
  tabD.setActive(true);
  assert.equal(tabD.isLeader(), false);
  now += 15_000; // Beyond 10s lease
  assert.equal(tabD.tick(), true);
  assert.equal(tabD.isLeader(), true);

  tabA.dispose();
  tabB.dispose();
  tabC.dispose();
  tabD.dispose();
});

test("leader broadcasts stream updates to follower tabs so only one SSE connection is needed", () => {
  const storage = createMemoryStorage();
  const bus = createChannelBus();
  let tabBUpdates = 0;

  const tabA = createNewsSoundCoordinator({
    tabId: "tab-a",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const tabB = createNewsSoundCoordinator({
    tabId: "tab-b",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 2,
    clearIntervalFn: () => {},
    onRemoteStreamUpdate: () => {
      tabBUpdates += 1;
    },
  });

  tabA.setActive(true);
  tabB.setActive(true);
  assert.equal(tabA.isLeader(), true);
  assert.equal(tabB.isLeader(), false);

  tabA.broadcastStreamUpdate();
  assert.equal(tabBUpdates, 1);

  tabA.dispose();
  tabB.dispose();
});

test("cross-tab prefs change (including volume) notifies leader tab with inline volume even if storage write failed", () => {
  const storage = createMemoryStorage();
  const bus = createChannelBus();
  let leaderPrefs = DEFAULT_NEWS_SOUND_PREFS;
  let remoteNotifications = 0;
  const receivedVolumes = [];

  const leaderTab = createNewsSoundCoordinator({
    tabId: "leader-tab",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    onRemotePrefsChange: (remoteVolume) => {
      remoteNotifications += 1;
      receivedVolumes.push(remoteVolume);
      const raw = storage.getItem(NEWS_SOUND_PREFS_KEY);
      const persisted = raw ? parseNewsSoundPrefs(JSON.parse(raw)) : DEFAULT_NEWS_SOUND_PREFS;
      leaderPrefs =
        typeof remoteVolume === "number"
          ? setNewsSoundVolume(persisted, remoteVolume)
          : persisted;
    },
  });
  const settingsTab = createNewsSoundCoordinator({
    tabId: "settings-tab",
    storage,
    channel: bus.connect(),
    setIntervalFn: () => 2,
    clearIntervalFn: () => {},
  });

  leaderTab.setActive(true);
  settingsTab.setActive(true);
  assert.equal(leaderTab.isLeader(), true);
  assert.equal(settingsTab.isLeader(), false);

  // Settings follower tab updates volume to 35% and broadcasts prefs change
  const updated = setNewsSoundVolume(DEFAULT_NEWS_SOUND_PREFS, 35);
  storage.setItem(NEWS_SOUND_PREFS_KEY, JSON.stringify(updated));
  settingsTab.broadcastPrefsChanged(35);

  assert.equal(remoteNotifications, 1);
  assert.equal(leaderPrefs.volume, 35);
  assert.deepEqual(receivedVolumes, [35]);

  // Simulate QuotaExceededError on follower: storage stays 35%, BroadcastChannel still carries 0% directly
  settingsTab.broadcastPrefsChanged(0);

  assert.equal(remoteNotifications, 2);
  assert.equal(leaderPrefs.volume, 0);
  assert.deepEqual(receivedVolumes, [35, 0]);
  assert.equal(leaderTab.isLeader(), true);

  leaderTab.dispose();
  settingsTab.dispose();
});
