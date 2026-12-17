import assert from "node:assert/strict";
import test from "node:test";
import {
  countSelectedNewsSoundRules,
  createSoundCoalescer,
  DEFAULT_NEWS_SOUND_PREFS,
  hasActiveNewsSoundRules,
  mergePlayedKeys,
  NEWS_SOUND_CHANNELS,
  newsSoundDedupKeys,
  newsStreamReconnectDelay,
  parseNewsSoundPrefs,
  parsePlayedKeys,
  selectAlertableNewsItems,
  setNewsSoundMasterEnabled,
  shouldPlayNewsSound,
  toggleNewsSoundChannel,
  toggleNewsSoundSource,
} from "./news-sound-config.ts";

function makeItem(overrides = {}) {
  return {
    id: "1001",
    no: 1001,
    publishedAt: 1_700_000_000_000,
    receivedAt: 1_700_000_001_000,
    channels: ["main"],
    kind: "news",
    source: "EquationNews",
    sourceName: "EquationNews",
    title: "BTC breaks out",
    original: "BTC breaks out",
    url: "https://eqn.news/main/1001",
    images: [],
    coins: [{ symbol: "BTC", assetId: null, marketCapAtPublish: null }],
    digest: [],
    score: 50,
    ...overrides,
  };
}

test("defaults have all channels and sources off (silent by default)", () => {
  assert.equal(DEFAULT_NEWS_SOUND_PREFS.enabled, true);
  assert.deepEqual(DEFAULT_NEWS_SOUND_PREFS.channels, []);
  assert.deepEqual(DEFAULT_NEWS_SOUND_PREFS.sources, []);
  assert.equal(hasActiveNewsSoundRules(DEFAULT_NEWS_SOUND_PREFS), false);
  assert.equal(countSelectedNewsSoundRules(DEFAULT_NEWS_SOUND_PREFS), 0);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "apewire", channels: [] }), DEFAULT_NEWS_SOUND_PREFS), false);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "EquationNews", channels: ["main", "binance"] }), DEFAULT_NEWS_SOUND_PREFS), false);
});

test("parseNewsSoundPrefs normalizes, deduplicates, and ignores unknown or 'all' channel", () => {
  const parsed = parseNewsSoundPrefs({
    enabled: true,
    channels: ["all", "BINANCE", "tradfi", "tradfi", "unknown_ch", "cz"],
    sources: [" ApeWire ", "apewire", "Tradfin", "UPBIT LISTING", ""],
  });
  assert.deepEqual(parsed, {
    enabled: true,
    channels: ["binance", "tradfi"],
    sources: ["apewire", "tradfin", "upbit listing"],
  });
  assert.deepEqual(parseNewsSoundPrefs(null), { enabled: true, channels: [], sources: [] });
  assert.deepEqual(parseNewsSoundPrefs("corrupt"), { enabled: true, channels: [], sources: [] });
  assert.equal(NEWS_SOUND_CHANNELS.some((ch) => ch.key === "all"), false);
});

test("channel and source matching works case-insensitively and respects master mute", () => {
  let prefs = parseNewsSoundPrefs(null);
  prefs = toggleNewsSoundChannel(prefs, "tradfi");
  prefs = toggleNewsSoundSource(prefs, "ApeWire");
  prefs = toggleNewsSoundSource(prefs, "UPBIT LISTING");

  assert.equal(hasActiveNewsSoundRules(prefs), true);
  assert.equal(countSelectedNewsSoundRules(prefs), 3);

  // Matches enabled source ApeWire (which has channels=[])
  assert.equal(shouldPlayNewsSound(makeItem({ source: "apewire", channels: [] }), prefs), true);
  // Matches enabled source UPBIT LISTING regardless of casing
  assert.equal(shouldPlayNewsSound(makeItem({ source: "Upbit Listing", channels: ["korea"] }), prefs), true);
  // Matches enabled channel tradfi
  assert.equal(shouldPlayNewsSound(makeItem({ source: "Tradfin", channels: ["tradfi"] }), prefs), true);
  // Unmatched source and channel stays silent
  assert.equal(shouldPlayNewsSound(makeItem({ source: "Price Monitor", channels: ["pricechange"] }), prefs), false);

  // Master switch off silences everything while preserving selected rules
  const muted = setNewsSoundMasterEnabled(prefs, false);
  assert.equal(hasActiveNewsSoundRules(muted), false);
  assert.equal(countSelectedNewsSoundRules(muted), 3);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "apewire", channels: [] }), muted), false);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "Tradfin", channels: ["tradfi"] }), muted), false);

  // Toggling channel/source off removes it cleanly
  const removed = toggleNewsSoundSource(toggleNewsSoundChannel(prefs, "tradfi"), "apewire");
  assert.deepEqual(removed.channels, []);
  assert.deepEqual(removed.sources, ["upbit listing"]);
});

test("selectAlertableNewsItems deduplicates by ID and WS-to-official-no bilingual upgrade, and suppresses backfill", () => {
  const now = 1_700_000_300_000;
  const monitorStartedAt = now - 60_000;
  const prefs = parseNewsSoundPrefs({
    enabled: true,
    channels: ["binance"],
    sources: ["apewire", "equationnews"],
  });

  // Seed baseline played keys including a WS temporary ID
  const wsItem = makeItem({
    id: "ws:abcdef0123456789",
    no: null,
    source: "EquationNews",
    publishedAt: now - 20_000,
    title: "Binance will list XYZ",
    original: "Binance will list XYZ",
  });
  const playedKeys = new Set(newsSoundDedupKeys(wsItem));

  const upgradedOfficialItem = makeItem({
    id: "23456",
    no: 23456,
    source: "EquationNews",
    publishedAt: now - 20_000,
    title: "币安将上线 XYZ",
    original: "Binance will list XYZ",
  });
  const backfilledOldItem = makeItem({
    id: "ape:123:99",
    source: "apewire",
    channels: [],
    publishedAt: now - 10 * 60_000, // 10 minutes old -> backfill
    title: "旧快讯补抓",
    original: "旧快讯补抓",
  });
  const preStartOldItem = makeItem({
    id: "23450",
    source: "EquationNews",
    publishedAt: monitorStartedAt - 3 * 60_000, // 3 min before monitor started
    title: "开页面前补抓的旧新闻",
    original: "开页面前补抓的旧新闻",
  });
  const freshApeWire = makeItem({
    id: "ape:123:100",
    source: "apewire",
    channels: [],
    publishedAt: now - 5_000,
    title: "ApeWire 实时新快讯",
    original: "ApeWire 实时新快讯",
  });
  const freshBinance = makeItem({
    id: "23460",
    source: "Binance EN",
    channels: ["binance"],
    publishedAt: now - 2_000,
    title: "Binance Futures launches ABC",
    original: "Binance Futures launches ABC",
  });
  const freshUnmatched = makeItem({
    id: "23461",
    source: "Price Monitor",
    channels: ["pricechange"],
    publishedAt: now - 1_000,
    title: "Price spike",
    original: "Price spike",
  });

  const result = selectAlertableNewsItems({
    items: [
      upgradedOfficialItem,
      backfilledOldItem,
      preStartOldItem,
      freshApeWire,
      freshBinance,
      freshUnmatched,
    ],
    prefs,
    playedKeys,
    monitorStartedAt,
    now,
  });

  // Both fresh matching items are captured (none missed), while WS-upgraded, backfilled, and unmatched are excluded
  assert.deepEqual(
    result.alertable.map((item) => item.id),
    ["ape:123:100", "23460"],
  );
  assert.ok(result.alertableKeys.includes("id:ape:123:100"));
  assert.ok(result.alertableKeys.includes("id:23460"));
});

test("played keys persistence is bounded to max capacity", () => {
  const initial = Array.from({ length: 10 }, (_, idx) => `id:${idx}`);
  const { merged, added } = mergePlayedKeys(initial, ["id:9", "id:10", "id:11"], 8);
  assert.deepEqual(added, ["id:10", "id:11"]);
  assert.equal(merged.length, 8);
  assert.deepEqual(merged, ["id:4", "id:5", "id:6", "id:7", "id:8", "id:9", "id:10", "id:11"]);
  assert.deepEqual(parsePlayedKeys(["a", "a", "", 42, "b", "c"], 2), ["b", "c"]);
});

test("sound coalescer plays immediately once and merges rapid bursts into one trailing chime", () => {
  let currentTime = 1_000;
  let playCount = 0;
  const scheduled = [];
  const coalescer = createSoundCoalescer({
    minGapMs: 1_500,
    onPlay: () => {
      playCount += 1;
    },
    now: () => currentTime,
    setTimeoutFn: (fn, ms) => {
      const entry = { fn, at: currentTime + ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeoutFn: (entry) => {
      entry.cleared = true;
    },
  });

  coalescer.trigger();
  assert.equal(playCount, 1);

  // Rapid burst of 4 alerts within 600ms collapses into 1 scheduled trailing chime
  currentTime += 200;
  coalescer.trigger();
  currentTime += 200;
  coalescer.trigger();
  currentTime += 200;
  coalescer.trigger();
  assert.equal(playCount, 1);
  assert.equal(scheduled.filter((entry) => !entry.cleared).length, 1);
  assert.equal(scheduled[0].at, 2_500);

  // Advance to trailing deadline and fire
  currentTime = 2_500;
  scheduled[0].fn();
  assert.equal(playCount, 2);

  // After gap elapses, next alert plays immediately again
  currentTime = 4_500;
  coalescer.trigger();
  assert.equal(playCount, 3);

  coalescer.dispose();
});

test("SSE reconnect backoff grows exponentially and caps at 30 seconds", () => {
  assert.equal(newsStreamReconnectDelay(0, () => 0), 1_000);
  assert.equal(newsStreamReconnectDelay(1, () => 0), 2_000);
  assert.equal(newsStreamReconnectDelay(2, () => 0), 4_000);
  assert.equal(newsStreamReconnectDelay(3, () => 0), 8_000);
  assert.equal(newsStreamReconnectDelay(4, () => 0), 16_000);
  assert.equal(newsStreamReconnectDelay(5, () => 0), 30_000);
  assert.equal(newsStreamReconnectDelay(10, () => 0.99), 30_000);
});
