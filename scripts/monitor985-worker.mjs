import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  get6551TwitterTweetById,
} from "../src/lib/6551-twitter.ts";
import {
  mergeFullTweetIntoMonitor985Update,
  resolveMonitor985FullTweet,
  shouldRefreshMonitor985FeedItem,
} from "../src/lib/monitor985-enrichment.ts";
import { createLocalAccountReader } from "./monitor985-local-accounts.mjs";
import { getXPipelineConfig, is985DetectEnabled, isMonitor985Enabled, isXPipelineEnabled } from "../src/lib/x-pipeline-config.ts";
import { create985Detector, create985WriteGate, hostClock } from "../src/lib/x-985-detect.ts";
import { create985Intake, next985Reconnect, read985Stream, receive985Page } from "../src/lib/monitor985-live.ts";
import { record985RawPayload, record985StreamState } from "../src/lib/x-985-audit.ts";
import {
  disableXPipelineAccountsExcept,
  getXPipelineDb,
  getXPipelineFeedItem,
  listXPipelineTranslationCandidates,
  setXPipelineHealth,
  upsertXPipelineAccount,
  upsertXPipelineRealtimeUpdate,
} from "../src/lib/x-pipeline-store.ts";
import {
  backfillMissingXTranslations,
  ensureXFeedItemTranslation,
} from "../src/lib/x-translation-backfill.ts";
import {
  extractMonitor985Events,
  normalizeMonitor985Event,
} from "../src/lib/monitor985.ts";
import {
  buildMonitor985RequestHeaders,
  buildMonitor985RequestUrl,
  describeMonitor985AuthMode,
} from "../src/lib/monitor985-auth.ts";
import {
  parseMonitor985WatchConfig,
  toMonitor985XPipelineAccounts,
} from "../src/lib/monitor985-watch-config.ts";
import {
  resolveMonitor985AcceptedAccounts,
  shouldAcceptMonitor985Account,
} from "../src/lib/monitor985-account-filter.ts";
import {
  getMonitor985AccountSyncIntervalMs,
} from "../src/lib/monitor985-sync-policy.ts";

const RUNTIME_CONFIG_PATH = resolve(process.cwd(), ".signal-hub", "runtime-config.json");
const DEFAULT_BASE_URL = "https://985monitor.xyz";
const DEFAULT_RECONNECT_MS = 5_000;
const DEFAULT_CATCHUP_INTERVAL_MS = 60_000;
const SSE_EVENT_TYPES = new Set(["twitter"]);
const DETECT_TICK_MS = 15_000;
const DETECT_REST_TIMEOUT_MS = 20_000;
const DETECT_HEARTBEAT_MS = 5_000;

let accountSyncTimer = null;
let catchupTimer = null;
let catchupInFlight = false;
let translationBackfillInFlight = false;
let stopRequested = false;
// Both REST and an already-open SSE connection retain this Set.
const allowedAccountKeys = new Set();
let localAccounts = [];
// Set only with X_985_DETECT_ENABLED (PM #107): separate stream/REST records, queued processing, reconnect on silence.
let detector = null;
let intake = null;
let detectTimer = null;
let writeGate = null;
const refreshLocalAccounts = createLocalAccountReader(RUNTIME_CONFIG_PATH, (accounts) => {
  for (const account of accounts) upsertXPipelineAccount(account);
  disableXPipelineAccountsExcept(accounts.map(account => account.username));
  allowedAccountKeys.clear();
  for (const account of accounts) allowedAccountKeys.add(account.username.toLowerCase());
  localAccounts = accounts;
});

function log(event, data = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
}

async function loadEnvFile(filePath) {
  try {
    const content = await readFile(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex === -1) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch {}
}

function positiveInt(raw, fallback) {
  const parsed = Number(String(raw || "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getBaseUrl() {
  return process.env.MONITOR985_BASE_URL?.trim() || DEFAULT_BASE_URL;
}

function getBootstrapLimit() {
  return positiveInt(process.env.MONITOR985_BOOTSTRAP_LIMIT, 30);
}

function getReconnectMs() {
  return positiveInt(process.env.MONITOR985_RECONNECT_MS, DEFAULT_RECONNECT_MS);
}

function getCatchupIntervalMs() {
  return positiveInt(
    process.env.MONITOR985_CATCHUP_INTERVAL_MS,
    DEFAULT_CATCHUP_INTERVAL_MS,
  );
}

function getAccountSyncIntervalMs() {
  return getMonitor985AccountSyncIntervalMs(process.env);
}

function getFilterMode() {
  const raw = process.env.MONITOR985_FILTER_MODE?.trim().toLowerCase();
  return raw === "all" ? "all" : "configured";
}

function isXTranslationEnabled() {
  const raw = process.env.TWITTER_TRANSLATE_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !["0", "false", "no", "off"].includes(raw);
}

function getXTranslationTarget() {
  return (
    process.env.TWITTER_TRANSLATE_TARGET?.trim() ||
    process.env.TELEGRAM_TRANSLATE_TARGET?.trim() ||
    "zh-CN"
  );
}

async function syncConfiguredAccounts() {
  refreshLocalAccounts(true);
  let remoteAccounts = [];

  if (describeMonitor985AuthMode() !== "public") {
    try {
      const payload = await fetchJson("/api/watch-config");
      remoteAccounts = toMonitor985XPipelineAccounts(
        parseMonitor985WatchConfig(payload),
      );
    } catch (error) {
      log("monitor985_watch_config_sync_failed", {
        error: String(error),
        fallback: "local",
      });
    }
  }

  const { ignoredRemoteAccounts } = resolveMonitor985AcceptedAccounts({ localAccounts, remoteAccounts });
  if (ignoredRemoteAccounts.length > 0) {
    log("monitor985_remote_accounts_ignored", {
      count: ignoredRemoteAccounts.length,
      sample: ignoredRemoteAccounts.slice(0, 5).map((account) => account.username),
    });
  }
}

function markHealth(status, detail) {
  setXPipelineHealth({ scope: "collector", status, detail });
}

function requestUrl(path) {
  return buildMonitor985RequestUrl(path, getBaseUrl());
}

function requestHeaders() {
  return buildMonitor985RequestHeaders();
}

async function fetchJson(path) {
  const response = await fetch(requestUrl(path), {
    cache: "no-store",
    headers: requestHeaders(),
    ...(detector ? { signal: AbortSignal.timeout(DETECT_REST_TIMEOUT_MS) } : {}),
  });
  if (!response.ok) {
    throw new Error(`985monitor HTTP ${response.status}`);
  }
  return response.json();
}

function shouldAcceptUpdate(update, allowedAccountKeys) {
  return shouldAcceptMonitor985Account(update.account, allowedAccountKeys);
}

async function refreshMonitor985Update(update) {
  if (!shouldRefreshMonitor985FeedItem(update.feedItem)) return update;
  try {
    const fullTweet = await resolveMonitor985FullTweet(update.feedItem, {
      getFeedItem: getXPipelineFeedItem,
      fetchTweetById: get6551TwitterTweetById,
      log,
    });
    const merged = mergeFullTweetIntoMonitor985Update(update, fullTweet);
    if (merged !== update) {
      log("monitor985_full_tweet_refreshed", {
        tweetId: update.feedItem.id,
        oldLength: update.feedItem.text.length,
        newLength: merged.feedItem.text.length,
      });
    }
    return merged;
  } catch (error) {
    log("monitor985_full_tweet_refresh_failed", {
      tweetId: update.feedItem.id,
      error: String(error),
    });
    return update;
  }
}

async function translateMonitor985Update(update) {
  return {
    ...update,
    feedItem: await ensureXFeedItemTranslation(update.feedItem, {
      enabled: isXTranslationEnabled(),
      targetLanguage: getXTranslationTarget(),
      cacheNamespace: "monitor985",
    }),
  };
}

async function runTranslationBackfill(reason) {
  if (translationBackfillInFlight) return;
  translationBackfillInFlight = true;
  try {
    const stats = await backfillMissingXTranslations({
      enabled: isXTranslationEnabled(),
      targetLanguage: getXTranslationTarget(),
      cacheNamespace: "x-pipeline",
      log,
    });
    if (stats.translated > 0 || stats.failed > 0) {
      log("monitor985_translation_backfill", {
        reason,
        ...stats,
      });
    }
  } catch (error) {
    log("monitor985_translation_backfill_failed", {
      reason,
      error: String(error),
    });
  } finally {
    translationBackfillInFlight = false;
  }
}

async function ingestRawEvent(rawEvent, allowedAccountKeys) {
  record985RawPayload(rawEvent);
  let update = normalizeMonitor985Event(rawEvent);
  if (!update) return { accepted: false, reason: "not-normalized" };
  if (!shouldAcceptUpdate(update, allowedAccountKeys)) {
    return { accepted: false, reason: `not-configured:${update.account}` };
  }

  update = await translateMonitor985Update(await refreshMonitor985Update(update));
  if (!shouldAcceptUpdate(update, allowedAccountKeys)) {
    return { accepted: false, reason: `not-configured:${update.account}` };
  }
  upsertXPipelineRealtimeUpdate({
    ...update,
    remark: "985monitor",
    feedItem: {
      ...update.feedItem,
      queryLabel: update.feedItem.queryLabel || "985monitor",
    },
  });
  markHealth("live", `985monitor received ${update.eventType} from @${update.account}`);
  return {
    accepted: true,
    account: update.account,
    eventType: update.eventType,
    id: update.feedItem.id,
  };
}

async function bootstrapRecentEvents(allowedAccountKeys, reason = "bootstrap") {
  const payloads = await Promise.all([
    fetchJson(`/api/twitter-live-events?limit=${getBootstrapLimit()}`),
  ]);
  const events = payloads.flatMap((payload) => extractMonitor985Events(payload));
  let accepted = 0;
  let ignored = 0;
  for (const rawEvent of events.slice().reverse()) {
    const result = await ingestRawEvent(rawEvent, allowedAccountKeys);
    if (result.accepted) accepted += 1;
    else ignored += 1;
  }
  log("monitor985_catchup", { reason, fetched: events.length, accepted, ignored });
  void runTranslationBackfill(reason);
  return { fetched: events.length, accepted, ignored };
}

async function runRestCatchup(reason) {
  try {
    refreshLocalAccounts();
  } catch (error) {
    log("monitor985_local_accounts_failed", { error: String(error) });
  }
  if (catchupInFlight) {
    log("monitor985_catchup_skipped", { reason, skipped: "previous catchup running" });
    return;
  }

  catchupInFlight = true;
  try {
    await bootstrapRecentEvents(allowedAccountKeys, reason);
  } catch (error) {
    markHealth("error", `985monitor REST catchup failed: ${String(error)}`);
    log("monitor985_catchup_failed", { reason, error: String(error) });
  } finally {
    catchupInFlight = false;
  }
}

function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colonIndex = rawLine.indexOf(":");
    const field = colonIndex === -1 ? rawLine : rawLine.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : rawLine.slice(colonIndex + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    if (field === "data") data.push(value);
  }
  return { event, data: data.join("\n") };
}

async function readSseStream(response, allowedAccountKeys) {
  if (!response.body) throw new Error("985monitor SSE response has no body");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let accepted = 0;
  let ignored = 0;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    record985StreamState("heartbeat");
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
      buffer = buffer.slice(boundary + (match ? match[0].length : 2));

      const message = parseSseBlock(block);
      if (message.event === "ready") {
        record985StreamState("connected");
        markHealth("connected", "985monitor SSE connected");
      } else if (SSE_EVENT_TYPES.has(message.event) && message.data) {
        const payload = JSON.parse(message.data);
        const result = await ingestRawEvent(payload?.event, allowedAccountKeys);
        if (result.accepted) {
          accepted += 1;
          log("monitor985_event", result);
        } else {
          ignored += 1;
        }
      }

      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }

  return { accepted, ignored };
}

function startDetection() {
  const db = getXPipelineDb();
  writeGate = create985WriteGate();
  detector = create985Detector(db, { log, gate: writeGate, host: hostClock });
  const isAllowed = (update) => shouldAcceptUpdate(update, allowedAccountKeys);
  const store = (update) => upsertXPipelineRealtimeUpdate({
    ...update,
    remark: "985monitor",
    feedItem: { ...update.feedItem, queryLabel: update.feedItem.queryLabel || "985monitor" },
  });
  intake = create985Intake({
    db, detector, log, isAllowed, store, gate: writeGate,
    spoolPath: resolve(dirname(resolve(process.cwd(), getXPipelineConfig().dbPath)), "monitor985-unstored.jsonl"),
    recordRaw: record985RawPayload,
    // Works from the stored post, so any process can finish what another one left.
    enhance: async (item) => {
      const update = { eventType: item.eventType || "NEW_TWEET", account: item.username, displayName: item.displayName,
        createdAt: item.createdAt, profileUrl: item.profileUrl, remark: "985monitor", feedItem: item };
      const full = await refreshMonitor985Update(update);
      if (full !== update && isAllowed(full)) writeGate.run(() => store(full));
      if (isXTranslationEnabled()) {
        await backfillMissingXTranslations({ enabled: true, targetLanguage: getXTranslationTarget(), cacheNamespace: "monitor985", feedId: item.id, limit: 1 });
        if (listXPipelineTranslationCandidates(1, db, item.id).length) return false;
      }
      // While 6551 is off nothing can fetch the full text; another reader's copy completes it by itself.
      return full !== update || !isXPipelineEnabled() || !shouldRefreshMonitor985FeedItem(item);
    },
    onStored: (update) => { if (!writeGate.blocked()) markHealth("live", `985monitor received ${update.eventType} from @${update.account}`); },
  });
  detectTimer = setInterval(() => {
    intake.report();
    detector.tick();
    recordStream(null);
  }, DETECT_TICK_MS);
}

/** The stream state the previous version reads. A change that could not be written is made up for; heartbeats are just skipped. */
let streamChange = null;
let heartbeatAt = -Infinity;
function recordStream(state) {
  if (state === "connected" || state === "disconnected") streamChange = { state, at: Date.now() };
  const beat = state === "heartbeat" && performance.now() - heartbeatAt >= DETECT_HEARTBEAT_MS;
  if (writeGate.blocked() || (!streamChange && !beat)) return;
  quietly(() => {
    if (streamChange) {
      record985StreamState(streamChange.state, undefined, streamChange.at);
      const connected = streamChange.state === "connected";
      streamChange = null;
      if (connected) markHealth("connected", "985monitor SSE connected");
    }
    if (beat) {
      record985StreamState("heartbeat");
      heartbeatAt = performance.now();
    }
  });
}

// A locked or full database must not end the connection, nor hold up reading more than once.
function quietly(action) {
  if (writeGate.blocked()) return;
  try {
    writeGate.run(action);
  } catch (error) {
    log("monitor985_state_write_failed", { error: String(error) });
  }
}

async function runDetectCatchup(reason) {
  try {
    refreshLocalAccounts();
    detector.accounts(true);
  } catch (error) {
    detector.accounts(false);
    log("monitor985_local_accounts_failed", { error: String(error) });
  }
  if (catchupInFlight) return;
  catchupInFlight = true;
  try {
    const payload = await fetchJson(`/api/twitter-live-events?limit=${getBootstrapLimit()}`);
    log("monitor985_catchup", { reason, ...receive985Page(payload, intake, detector) });
    // Runs on its own: slow translation must not hold up the next catchup or a reconnect.
    if (!writeGate.blocked()) void runTranslationBackfill(reason);
  } catch (error) {
    detector.restFailed();
    log("monitor985_catchup_failed", { reason, error: String(error) });
  } finally {
    catchupInFlight = false;
  }
}

async function runDetectedStream() {
  let attempt = 0;
  while (!stopRequested) {
    void runDetectCatchup("before-sse-connect");
    const result = await read985Stream({
      open: (signal) => fetch(requestUrl("/api/events-stream"), {
        cache: "no-store",
        headers: { ...requestHeaders(), Accept: "text/event-stream" },
        signal,
      }),
      detector,
      parseBlock: parseSseBlock,
      onState: recordStream,
      onMessage: (event, data) => {
        if (!SSE_EVENT_TYPES.has(event) || !data) return;
        let payload = {};
        try {
          payload = JSON.parse(data);
        } catch {
          log("monitor985_event_unparsed");
        }
        // An unreadable event is still noted as a parse fault, so the audit draws no conclusion from this period.
        const received = intake.receive(payload?.event ?? {}, "sse");
        if (received.accepted) log("monitor985_event", received);
      },
    });
    if (stopRequested) return;
    const next = next985Reconnect(attempt, result, getReconnectMs());
    attempt = next.attempt;
    quietly(() => markHealth(result.error ? "error" : "closed",
      result.error ? `985monitor SSE failed: ${result.error}` : "985monitor SSE ended"));
    log("monitor985_sse_ended", { error: result.error, silent: result.silent, readyMs: Math.round(result.readyMs), retryInMs: next.delayMs });
    await new Promise((resolve) => setTimeout(resolve, next.delayMs));
  }
}

async function connectSse(allowedAccountKeys) {
  record985StreamState("disconnected");
  try {
    const response = await fetch(requestUrl("/api/events-stream"), {
      cache: "no-store",
      headers: {
        ...requestHeaders(),
        Accept: "text/event-stream",
      },
    });
    if (!response.ok) {
      throw new Error(`985monitor SSE HTTP ${response.status}`);
    }
    return await readSseStream(response, allowedAccountKeys);
  } finally {
    record985StreamState("disconnected");
  }
}

async function main() {
  await loadEnvFile(resolve(process.cwd(), ".env.local"));
  await loadEnvFile(resolve(process.cwd(), ".env"));

  const once = process.argv.includes("--once");
  if (!isMonitor985Enabled()) {
    markHealth("paused", "MONITOR985_ENABLED is false");
    log("monitor985_disabled");
    return;
  }
  // Reads what the previous process left before the line below overwrites it.
  if (!once && is985DetectEnabled()) startDetection();
  record985StreamState("disconnected");

  await syncConfiguredAccounts();
  markHealth(
    "starting",
    `985monitor worker starting with ${localAccounts.length} local-site accounts`,
  );

  if (getFilterMode() === "configured" && localAccounts.length === 0) {
    markHealth("paused", "985monitor has no configured local X accounts to accept");
    log("monitor985_no_configured_accounts");
  }

  if (!detector) await runRestCatchup("bootstrap");
  if (once) return;

  accountSyncTimer = setInterval(() => {
    void syncConfiguredAccounts().catch((error) => {
      detector?.accounts(false);
      markHealth("error", `985monitor account sync failed: ${String(error)}`);
      log("monitor985_account_sync_failed", { error: String(error) });
    });
  }, getAccountSyncIntervalMs());

  catchupTimer = setInterval(() => {
    void (detector ? runDetectCatchup : runRestCatchup)("interval");
  }, getCatchupIntervalMs());

  log("monitor985_worker_started", {
    baseUrl: getBaseUrl(),
    bootstrapLimit: getBootstrapLimit(),
    filterMode: getFilterMode(),
    authMode: describeMonitor985AuthMode(),
    accountSource: "local-site",
    localAccountCount: localAccounts.length,
    reconnectMs: getReconnectMs(),
    catchupIntervalMs: getCatchupIntervalMs(),
    accountSyncIntervalMs: getAccountSyncIntervalMs(),
    detection: Boolean(detector),
  });

  if (detector) {
    // The followed authors are known from here on.
    intake.start();
    return runDetectedStream();
  }

  while (!stopRequested) {
    try {
      try {
        await bootstrapRecentEvents(allowedAccountKeys, "before-sse-connect");
      } catch (error) {
        markHealth("error", `985monitor pre-SSE catchup failed: ${String(error)}`);
        log("monitor985_catchup_failed", {
          reason: "before-sse-connect",
          error: String(error),
        });
      }
      await connectSse(allowedAccountKeys);
      markHealth("closed", "985monitor SSE ended");
    } catch (error) {
      markHealth("error", `985monitor SSE failed: ${String(error)}`);
      log("monitor985_sse_failed", { error: String(error) });
    }
    if (!stopRequested) {
      await new Promise((resolve) => setTimeout(resolve, getReconnectMs()));
    }
  }
}

function shutdown() {
  stopRequested = true;
  if (detector) {
    intake.close();
    detector.disconnected();
    clearInterval(detectTimer);
  }
  if (isMonitor985Enabled()) record985StreamState("disconnected");
  if (accountSyncTimer) clearInterval(accountSyncTimer);
  if (catchupTimer) clearInterval(catchupTimer);
}

process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});

process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});

main().catch((error) => {
  markHealth("error", String(error));
  log("monitor985_worker_failed", { error: String(error) });
  process.exit(1);
});
