import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { normalizeApeWireMessage } from "./apewire-news.ts";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { openEqnNewsStore } from "./eqn-news-store.ts";
import {
  activeNewsSoundRuleKeys,
  countSelectedNewsSoundRules,
  createSoundCoalescer,
  DEFAULT_NEWS_SOUND_PREFS,
  hasActiveNewsSoundRules,
  mergePlayedKeys,
  NEWS_SOUND_CHANNELS,
  NEWS_SOUND_DEFAULT_VOLUME,
  newsSoundDedupKeys,
  newsStreamReconnectDelay,
  normalizeNewsSoundVolume,
  parseNewsSoundPrefs,
  parseNewsSoundWatermarkState,
  parsePlayedKeys,
  pruneWatermarkStateForPrefs,
  selectAlertableNewsItems,
  setNewsSoundMasterEnabled,
  setNewsSoundVolume,
  shouldPlayNewsSound,
  toggleNewsSoundChannel,
  toggleNewsSoundSource,
} from "./news-sound-config.ts";

function makeItem(overrides = {}) {
  const publishedAt = overrides.publishedAt ?? 1_700_000_000_000;
  return {
    id: "1001",
    no: 1001,
    publishedAt,
    receivedAt: overrides.receivedAt ?? publishedAt,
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

test("defaults have all channels and sources off (silent by default) and default volume at 80%", () => {
  assert.equal(DEFAULT_NEWS_SOUND_PREFS.enabled, true);
  assert.equal(DEFAULT_NEWS_SOUND_PREFS.volume, NEWS_SOUND_DEFAULT_VOLUME);
  assert.equal(DEFAULT_NEWS_SOUND_PREFS.volume, 80);
  assert.deepEqual(DEFAULT_NEWS_SOUND_PREFS.channels, []);
  assert.deepEqual(DEFAULT_NEWS_SOUND_PREFS.sources, []);
  assert.equal(hasActiveNewsSoundRules(DEFAULT_NEWS_SOUND_PREFS), false);
  assert.equal(countSelectedNewsSoundRules(DEFAULT_NEWS_SOUND_PREFS), 0);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "apewire", channels: [] }), DEFAULT_NEWS_SOUND_PREFS), false);
  assert.equal(shouldPlayNewsSound(makeItem({ source: "EquationNews", channels: ["main", "binance"] }), DEFAULT_NEWS_SOUND_PREFS), false);
});

test("parseNewsSoundPrefs normalizes, deduplicates, migrates legacy volume, and ignores unknown or 'all' channel", () => {
  const parsed = parseNewsSoundPrefs({
    enabled: true,
    volume: 65.4,
    channels: ["all", "BINANCE", "tradfi", "tradfi", "unknown_ch", "cz"],
    sources: [" ApeWire ", "apewire", "Tradfin", "UPBIT LISTING", ""],
  });
  assert.deepEqual(parsed, {
    enabled: true,
    volume: 65,
    channels: ["binance", "tradfi"],
    sources: ["apewire", "tradfin", "upbit listing"],
  });
  // Legacy persisted prefs without `volume` fall back cleanly to 80%
  assert.deepEqual(
    parseNewsSoundPrefs({ enabled: true, channels: ["binance"], sources: ["apewire"] }),
    { enabled: true, volume: 80, channels: ["binance"], sources: ["apewire"] },
  );
  // Out-of-bounds and invalid volume values normalize safely
  assert.equal(parseNewsSoundPrefs({ volume: -10 }).volume, 0);
  assert.equal(parseNewsSoundPrefs({ volume: 250 }).volume, 100);
  assert.equal(parseNewsSoundPrefs({ volume: 0 }).volume, 0);
  assert.equal(parseNewsSoundPrefs({ volume: "loud" }).volume, 80);
  assert.equal(normalizeNewsSoundVolume(Number.NaN, 42), 42);

  assert.deepEqual(parseNewsSoundPrefs(null), { enabled: true, volume: 80, channels: [], sources: [] });
  assert.deepEqual(parseNewsSoundPrefs("corrupt"), { enabled: true, volume: 80, channels: [], sources: [] });
  assert.equal(NEWS_SOUND_CHANNELS.some((ch) => ch.key === "all"), false);

  // setNewsSoundVolume updates volume without altering enabled/channels/sources or matching logic
  const withVol = setNewsSoundVolume(parsed, 35);
  assert.equal(withVol.volume, 35);
  assert.deepEqual(withVol.channels, parsed.channels);
  assert.deepEqual(withVol.sources, parsed.sources);
  assert.equal(withVol.enabled, parsed.enabled);
  assert.equal(setNewsSoundVolume(withVol, 35), withVol);
  assert.equal(setNewsSoundVolume(withVol, 999).volume, 100);
  assert.equal(setNewsSoundVolume(withVol, -5).volume, 0);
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

test("regression #1: WS temporary id upgraded to official no with rewritten title/original does not chime twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "news-sound-r1-"));
  const store = openEqnNewsStore(join(dir, "news.sqlite"));
  try {
    const baseMs = 1_700_000_500_000;
    const sec = Math.floor(baseMs / 1000);
    const prefs = parseNewsSoundPrefs({ enabled: true, channels: ["main"], sources: [] });
    const playedKeys = new Set();

    const ws = normalizeEqnNews(
      { news_title: "WS", source_name: "BWENEWS", timestamp: sec, url: "https://example.com/15258" },
      "ws",
      baseMs,
    );
    assert.ok(ws);
    store.upsert(ws);

    const firstPass = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      playedKeys,
      monitorStartedAt: baseMs - 1_000,
      now: baseMs + 500,
    });
    assert.deepEqual(firstPass.alertable.map((item) => item.id), [ws.id]);
    for (const key of firstPass.alertableKeys) playedKeys.add(key);

    // Official MCP record merges by sourceUrl + second with completely different zh & en text.
    const official = normalizeEqnNews(
      {
        no: 15258,
        time: sec * 1000 + 689,
        source: "BWENEWS",
        channels: ["main"],
        zh: "Story 15258",
        en: "Original 15258",
        source_url: "https://example.com/15258",
      },
      "mcp",
      baseMs + 2_000,
    );
    assert.ok(official);
    store.upsert(official);

    const secondPass = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      playedKeys,
      monitorStartedAt: baseMs - 1_000,
      now: baseMs + 2_500,
    });
    assert.deepEqual(secondPass.alertable, [], "official merged story must not ring a second time");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression #2: live WS item initially outside subscribed channel still rings once when official record adds binance", () => {
  const dir = mkdtempSync(join(tmpdir(), "news-sound-r2-"));
  const store = openEqnNewsStore(join(dir, "news.sqlite"));
  try {
    const baseMs = 1_700_000_600_000;
    const sec = Math.floor(baseMs / 1000);
    const prefs = parseNewsSoundPrefs({ enabled: true, channels: ["binance"], sources: [] });
    const playedKeys = new Set();

    // WS arrives with default channels=["main"] -> does not match binance yet.
    const ws = normalizeEqnNews(
      { news_title: "Binance new listing", source_name: "BWENEWS", timestamp: sec, url: "https://example.com/15259" },
      "ws",
      baseMs,
    );
    assert.ok(ws);
    store.upsert(ws);

    const firstPass = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      playedKeys,
      monitorStartedAt: baseMs - 1_000,
      now: baseMs + 500,
    });
    assert.deepEqual(firstPass.alertable, []);
    // Simulate runtime state update: only items that were actually alerted or baseline should suppress later alerts.
    for (const key of firstPass.alertableKeys) playedKeys.add(key);

    // Official MCP record merges and adds binance channel.
    const official = normalizeEqnNews(
      {
        no: 15259,
        time: sec * 1000 + 100,
        source: "BWENEWS",
        channels: ["main", "binance"],
        zh: "Binance new listing",
        en: "Original 15259",
        source_url: "https://example.com/15259",
      },
      "mcp",
      baseMs + 5_000,
    );
    assert.ok(official);
    store.upsert(official);

    const secondPass = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      playedKeys,
      monitorStartedAt: baseMs - 1_000,
      now: baseMs + 5_500,
    });
    assert.deepEqual(secondPass.alertable.map((item) => item.id), ["15259"]);
    for (const key of secondPass.alertableKeys) playedKeys.add(key);

    // Re-checking the same story must not ring a second time.
    const thirdPass = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      playedKeys,
      monitorStartedAt: baseMs - 1_000,
      now: baseMs + 6_500,
    });
    assert.deepEqual(thirdPass.alertable, []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression #3: 90-second backfilled news before monitor start or during reconnect does not chime", () => {
  const now = 1_700_000_700_000;
  const prefs = parseNewsSoundPrefs({ enabled: true, channels: ["main"], sources: [] });
  const playedKeys = new Set();

  // Case A: backfilled 90s old item published 70s before monitor started.
  const backfilledBeforeStart = makeItem({
    id: "201",
    no: 201,
    channels: ["main"],
    publishedAt: now - 90_000,
    receivedAt: now,
    title: "Backfilled news from before monitor",
  });
  const passA = selectAlertableNewsItems({
    items: [backfilledBeforeStart],
    prefs,
    playedKeys,
    monitorStartedAt: now - 20_000,
    now,
  });
  assert.deepEqual(passA.alertable, [], "90s-old item published before monitor start must not ring");

  // Case B: ancient 10-minute gap-fill backfill arriving after a long open session.
  const ancientBackfill = makeItem({
    id: "202",
    no: 202,
    channels: ["main"],
    publishedAt: now - 10 * 60_000,
    receivedAt: now,
    title: "Ancient backfilled news after reconnect",
  });
  const passB = selectAlertableNewsItems({
    items: [ancientBackfill],
    prefs,
    playedKeys,
    monitorStartedAt: now - 30 * 60_000,
    now,
  });
  assert.deepEqual(passB.alertable, [], "10m-old backfilled item after reconnect must not ring");
});

test("R2 #1: slow tier2 polling (77s and 125s ingest lag) and 65s-delayed ApeWire ring once while pre-open 90s backfill stays silent", () => {
  const armedAt = 1_700_001_000_000;
  const prefs = parseNewsSoundPrefs({ enabled: true, channels: ["tier2"], sources: ["apewire"] });
  const ruleStarts = { "ch:tier2": armedAt, "src:apewire": armedAt };
  const playedKeys = new Set();

  // Tier2 item published at +44s, first ingested by 120s poll at +121s (77s lag).
  const tier2Slow77 = makeItem({
    id: "303",
    no: 303,
    channels: ["tier2"],
    publishedAt: armedAt + 44_000,
    receivedAt: armedAt + 121_000,
    title: "Tier2 news 303",
  });
  // Tier2 item published at +5s, first ingested at +130s (125s lag > 120s).
  const tier2Slow125 = makeItem({
    id: "303b",
    no: 3030,
    channels: ["tier2"],
    publishedAt: armedAt + 5_000,
    receivedAt: armedAt + 130_000,
    title: "Tier2 news 125s lag",
  });
  // ApeWire item published at +16s, ingested at +81s (65s lag).
  const ape65 = normalizeApeWireMessage(
    {
      channelId: "2100000000",
      username: "apewirenewsCN",
      messageId: 402,
      text: "ApeWire probe 402",
      date: armedAt + 16_000,
    },
    armedAt + 81_000,
  );
  assert.ok(ape65);

  // Pre-open 90s backfill ingested after arming must remain silent.
  const preOpenBackfill = makeItem({
    id: "201",
    no: 201,
    channels: ["tier2"],
    publishedAt: armedAt - 90_000,
    receivedAt: armedAt + 10_000,
    title: "Pre-open 90s backfill",
  });

  const result = selectAlertableNewsItems({
    items: [tier2Slow77, tier2Slow125, ape65, preOpenBackfill],
    prefs,
    ruleStarts,
    playedKeys,
    now: armedAt + 131_000,
  });
  assert.deepEqual(
    result.alertable.map((item) => item.id),
    ["303", "303b", ape65.id],
  );
});

test("R2 #2: adding an unrelated rule preserves existing rule watermarks so WS->official tier2 enrichment still rings once", () => {
  const dir = mkdtempSync(join(tmpdir(), "news-sound-r2-rule-"));
  const store = openEqnNewsStore(join(dir, "news.sqlite"));
  try {
    const t0 = 1_700_002_000_000;
    let prefs = parseNewsSoundPrefs({ enabled: true, channels: ["tier2"], sources: [] });
    let watermark = parseNewsSoundWatermarkState({
      ruleStarts: { "ch:tier2": t0 },
      ruleBaselines: { "ch:tier2": ["id:100"] },
      lastActiveAt: t0,
    });
    const playedKeys = new Set();

    // 1) Live WS 301 arrives as main-only (does not match tier2 yet).
    const t1 = t0 + 5_000;
    const ws301 = normalizeEqnNews(
      { news_title: "Listing 301", source_name: "BWENEWS", timestamp: Math.floor(t1 / 1000), url: "https://example.com/301" },
      "ws",
      t1,
    );
    assert.ok(ws301);
    store.upsert(ws301);

    // 2) User adds unrelated rule `binance` at t0+7s -> ONLY ch:binance gets a new start & baseline including ws301.
    prefs = toggleNewsSoundChannel(prefs, "binance");
    const tBinance = t0 + 7_000;
    const currentKeys = store.feed().items.flatMap((item) => newsSoundDedupKeys(item));
    watermark = {
      ruleStarts: { ...watermark.ruleStarts, "ch:binance": tBinance },
      ruleBaselines: { ...watermark.ruleBaselines, "ch:binance": currentKeys },
      lastActiveAt: tBinance,
    };

    // 3) Official 301 merges and adds tier2 channel -> ch:tier2 still has original start t0 & baseline [id:100].
    const official301 = normalizeEqnNews(
      {
        no: 301,
        time: t1,
        source: "BWENEWS",
        channels: ["main", "tier2"],
        zh: "Listing 301",
        en: "Original 301",
        source_url: "https://example.com/301",
      },
      "mcp",
      t0 + 10_000,
    );
    assert.ok(official301);
    store.upsert(official301);

    const check = selectAlertableNewsItems({
      items: store.feed().items,
      prefs,
      ruleStarts: watermark.ruleStarts,
      ruleBaselines: watermark.ruleBaselines,
      playedKeys,
      now: t0 + 10_500,
    });
    assert.deepEqual(check.alertable.map((item) => item.id), ["301"]);

    // Pruning when disabling binance leaves ch:tier2 intact.
    const pruned = pruneWatermarkStateForPrefs(watermark, toggleNewsSoundChannel(prefs, "binance"));
    assert.deepEqual(Object.keys(pruned.ruleStarts), ["ch:tier2"]);
    assert.equal(pruned.ruleStarts["ch:tier2"], t0);
    assert.deepEqual(activeNewsSoundRuleKeys(prefs).sort(), ["ch:binance", "ch:tier2"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 #3: eqn_news_alias covering index is auto-created on legacy DBs and eliminates full table scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "news-sound-r2-idx-"));
  const dbPath = join(dir, "legacy.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE eqn_news(id TEXT PRIMARY KEY, no INTEGER UNIQUE, published INTEGER NOT NULL, received INTEGER NOT NULL, identity TEXT NOT NULL, source TEXT NOT NULL, search TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE eqn_news_alias(alias TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES eqn_news(id) ON DELETE CASCADE);
  `);
  legacyDb.close();

  const store = openEqnNewsStore(dbPath);
  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const plan = verifyDb
      .prepare(
        `EXPLAIN QUERY PLAN SELECT n.json, (SELECT json_group_array(a.alias) FROM eqn_news_alias a WHERE a.id=n.id) AS aliases FROM eqn_news n ORDER BY n.published DESC, n.id DESC LIMIT 50`,
      )
      .all()
      .map((row) => String(row.detail));
    assert.ok(
      plan.some((line) => line.includes("USING COVERING INDEX eqn_news_alias_id_alias")),
      `expected covering index in plan, got: ${plan.join(" | ")}`,
    );
    assert.equal(
      plan.some((line) => line === "SCAN a"),
      false,
      `expected no full scan of eqn_news_alias, got: ${plan.join(" | ")}`,
    );
  } finally {
    verifyDb.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
