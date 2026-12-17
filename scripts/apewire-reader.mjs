import { DatabaseSync } from "node:sqlite";
import { Api, utils } from "telegram";
import { APEWIRE_STATUS_KEY, apewireChannelRef, normalizeApeWireMessage } from "../src/lib/apewire-news.ts";
import { apewireCanPush, enqueueApeWirePush, flushApeWirePush, writeApeWireStatus } from "../src/lib/apewire-news-push.ts";
import { eqnNewsDbPath, openEqnNewsStore } from "../src/lib/eqn-news-store.ts";

const pickString = (value) => typeof value === "string" ? value : "";
const messageNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const messageText = (message) => pickString(message?.message) || pickString(message?.text) || pickString(message?.rawText);
function normalizeId(value) {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "object" && typeof value.toString === "function" ? value.toString() : String(value);
  return raw.replace(/^-100/, "");
}
/** Matches by resolved channel ID or canonical username, so any alias (telegram.dog, t.me/s/, case) is caught. */
export function isApewireEntity(entity, identity) {
  const id = normalizeId(entity?.id);
  const username = pickString(entity?.username).replace(/^@+/, "").toLowerCase();
  return Boolean((identity?.channelId && id === identity.channelId) || (username && username === identity?.username));
}
// Telegram may stop resolving the public name after a rename. Only reuse an ID
// learned for this configured name. Never initialize the news schema on this path.
function savedChannelId(ref) {
  let db;
  try {
    db = new DatabaseSync(eqnNewsDbPath(), { readOnly: true });
    db.exec("PRAGMA busy_timeout=0");
    const row = db.prepare("SELECT json FROM eqn_news_state WHERE key=?").get(APEWIRE_STATUS_KEY);
    const saved = row && JSON.parse(row.json);
    if (pickString(saved?.channel).toLowerCase() !== ref.toLowerCase()) return null;
    const id = normalizeId(saved.channelId);
    return /^\d{1,20}$/.test(id) ? id : null;
  } catch { return null; }
  finally { db?.close(); }
}
/** The signal pipeline asks this before saving any channel; it resolves ApeWire once even when its reader is off. */
export function createApewireIdentityResolver(reader, channelRef = () => apewireChannelRef(), { timeoutMs = 10_000 } = {}) {
  let cached = null;
  return async (client) => {
    const ref = channelRef();
    const known = reader()?.identity();
    if (known) return known;
    if (!cached) {
      try {
        // Bounded: a slow lookup must not hold up the signal channels; the username check still applies.
        let timer;
        const entity = await Promise.race([
          client.getEntity(ref),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ApeWire 频道解析超时")), timeoutMs); }),
        ]).finally(() => clearTimeout(timer));
        cached = { channelId: normalizeId(entity?.id), username: pickString(entity?.username).replace(/^@+/, "").toLowerCase() || ref.toLowerCase() };
      } catch {
        return { channelId: savedChannelId(ref), username: ref.toLowerCase() };
      }
    }
    return cached;
  };
}
const errorText = (error) => String(error?.errorMessage || error?.message || error).slice(0, 300);
const MIN_POLL_MS = 1000;
const POLL_ERROR_MS = 60_000;
const MAX_PENDING = 200;
const RETRY_MS = 5000;

/**
 * ApeWire (t.me/apewirenewsCN): its own route from Telegram straight into the news store and push outbox,
 * isolated from the signal channels that share the same GramJS client:
 * - nothing here is awaited by the signal pipeline; every step has its own try/catch and timeout;
 * - SQLite is opened lazily with a short busy wait; a failed write is kept in memory and retried, never blocking;
 * - publication time and the switch at first sight apply identically to all Telegram paths.
 * The account must follow the channel for realtime updates; this reader never joins channels or messages bots.
 */
export function createApeWireReader(client, {
  log = () => {},
  ref = apewireChannelRef(),
  env = process.env,
  now = Date.now,
  pushPath,
  busyTimeoutMs = 0,
  syncIntervalMs = 5 * 60_000,
  syncTimeoutMs = 45_000,
  openStore = () => openEqnNewsStore(undefined, { busyTimeoutMs }),
  getPts = async (entity) => (await client.invoke(new Api.channels.GetFullChannel({ channel: utils.getInputChannel(entity) }))).fullChat.pts,
  getDifference = (entity, pts) => client.invoke(new Api.updates.GetChannelDifference({
    channel: utils.getInputChannel(entity), pts, limit: 30, filter: new Api.ChannelMessagesFilterEmpty(),
  })),
  timers = globalThis,
} = {}) {
  let store = null;
  let openRetryAt = 0;
  let deferredStatus = {};
  let target = null;
  let pts = null;
  let pollRetryAt = 0;
  let polling = false;
  let syncing = null;
  let ticking = false;
  const pending = new Map();
  const intervals = [];
  const pushOptions = () => ({ path: pushPath, env, now: now(), busyTimeoutMs });

  function ensureStore() {
    if (store) return store;
    if (now() < openRetryAt) return null;
    try { store = openStore(); }
    catch (error) {
      openRetryAt = now() + RETRY_MS;
      log("apewire_store_unavailable", { error: errorText(error) });
    }
    return store;
  }
  function status(patch) {
    Object.assign(deferredStatus, patch);
    const current = ensureStore();
    if (!current) return;
    try {
      writeApeWireStatus(current, { channel: ref, syncIntervalMs, ...deferredStatus }, now());
      deferredStatus = {};
    } catch (error) { log("apewire_status_failed", { error: errorText(error) }); }
  }
  const toMessage = (message) => ({
    channelId: target.channelId,
    username: target.username,
    messageId: messageNumber(message?.id),
    text: messageText(message),
    date: typeof message?.date === "number" ? message.date * 1000 : 0,
  });

  // The two stages have independent backoff. A locked outbox never prevents storing the rest of a snapshot.
  const retryAt = { ingest: 0, push: 0 };
  const errors = { ingest: null, push: null, flush: null, setting: null };
  function failed(stage, error, id) {
    const part = stage === "flush" ? "push" : stage;
    retryAt[part] = now() + RETRY_MS;
    errors[stage] = errorText(error);
    log(stage === "flush" ? "apewire_push_flush_failed" : "apewire_ingest_failed", { stage, id, error: errors[stage] });
  }

  function drain(current, flush = false) {
    const patch = {};
    if (now() >= retryAt.ingest) {
      for (const entry of pending.values()) {
        if (entry.stored) continue;
        try {
          entry.changed = current.upsert(entry.item);
          entry.stored = true;
          errors.ingest = null;
          const { messageId } = entry;
          if (messageId > (patch.lastMessageId ?? 0)) {
            patch.lastMessageId = messageId;
            patch.lastMessageAt = entry.item.publishedAt;
          }
        } catch (error) {
          failed("ingest", error, entry.item.id);
          break;
        }
      }
      if (patch.lastMessageId || errors.ingest) patch.ingest = errors.ingest;
    }
    if (now() >= retryAt.push) {
      for (const [id, entry] of pending) {
        if (!entry.stored) continue;
        try {
          const { decision } = enqueueApeWirePush(current, id, { ...pushOptions(), first: entry.first });
          pending.delete(id);
          errors.push = null;
          if (entry.changed || entry.origin !== "history") log("apewire_message", { origin: entry.origin, id, stored: entry.changed, push: decision });
        } catch (error) {
          failed("push", error, id);
          break;
        }
      }
      if (flush && now() >= retryAt.push) {
        try {
          const event = flushApeWirePush(current, pushOptions());
          if (event) log("apewire_push_merged", { id: event.id, items: event.evidence.length });
          errors.flush = null;
        } catch (error) { failed("flush", error); }
      }
      if (patch.lastMessageId || errors.push || errors.flush || retryAt.push) {
        patch.push = errors.push ?? errors.flush ?? errors.setting;
        if (!patch.push) retryAt.push = 0;
      }
    }
    if (Object.keys(patch).length || (flush && Object.keys(deferredStatus).length)) status(patch);
  }

  function ingestBatch(messages, origin) {
    if (!target || !messages.length) return;
    const at = now();
    const current = ensureStore();
    // Take one settings snapshot before any write, including posts behind the first BUSY.
    // A later successful open cannot tell us whether this batch arrived during an opt-out.
    let enabled = false;
    try {
      if (!current) throw new Error("新闻库暂不可用");
      enabled = apewireCanPush(current, env);
      errors.setting = null;
    } catch (error) {
      errors.setting = `无法读取推送开关，本批不推送：${errorText(error)}`;
      log("apewire_push_setting_failed", { error: errors.setting });
      status({ push: errors.setting });
    }
    for (const message of messages) {
      if (message?.className !== "Message") continue;
      const item = normalizeApeWireMessage(toMessage(message), at);
      if (!item) continue;
      const previous = pending.get(item.id);
      if (previous) {
        // Keep first sight and completed writes. A real edit still updates the news text.
        if (previous.item.original !== item.original) {
          previous.item = { ...item, receivedAt: previous.first.at, publishedAt: previous.item.publishedAt };
          previous.stored = false;
        }
      } else if (pending.size < MAX_PENDING) {
        pending.set(item.id, { item, messageId: message.id, origin, first: { at, enabled }, stored: false });
      } else {
        log("apewire_pending_full", { id: item.id });
      }
    }
    if (current) drain(current);
  }
  function ingest(message, origin) {
    ingestBatch([message], origin);
  }

  async function withTimeout(promise, label) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => { timer = timers.setTimeout(() => reject(new Error(`${label} timed out`)), syncTimeoutMs); })]);
    } finally { timers.clearTimeout(timer); }
  }

  async function runSync() {
    try {
      const entity = await withTimeout(client.getEntity(ref), "getEntity");
      const username = pickString(entity?.username).replace(/^@+/, "") || ref;
      target = { entity, channelId: normalizeId(entity?.id), username };
      const joined = typeof entity?.left === "boolean" ? !entity.left : null;
      const messages = Array.from(await withTimeout(client.getMessages(entity, { limit: 20 }), "getMessages"))
        .filter((message) => message?.className === "Message")
        .sort((a, b) => messageNumber(a.id) - messageNumber(b.id));
      ingestBatch(messages, "history");
      status({ channelId: target.channelId, joined, read: null });
      log("apewire_synced", { ref, joined, messages: messages.length });
    } catch (error) {
      status({ read: `读取 @${ref} 失败：${errorText(error)}` });
      log("apewire_sync_failed", { ref, error: errorText(error) });
    }
  }
  function sync() {
    syncing ??= runSync().finally(() => { syncing = null; });
    return syncing;
  }

  async function poll() {
    if (polling || !target || now() < pollRetryAt) return;
    polling = true;
    try {
      // The cursor belongs only to the difference transport. Snapshots can succeed without it.
      pts ??= await withTimeout(getPts(target.entity), "getPts");
      const difference = await withTimeout(getDifference(target.entity, pts), "getChannelDifference");
      const next = difference?.pts ?? difference?.dialog?.pts;
      if (!Number.isInteger(next) || next < pts) throw new Error("Invalid channel update checkpoint");
      ingestBatch(difference.newMessages ?? difference.messages ?? [], "difference");
      pts = next;
      if (store?.getState?.("apewireStatus")?.read?.error?.startsWith("频道更新读取失败")) status({ read: null });
      pollRetryAt = now() + (difference.final ? Math.max(MIN_POLL_MS, (difference.timeout ?? 1) * 1000) : MIN_POLL_MS);
    } catch (error) {
      const floodMs = Number(error?.seconds) * 1000;
      pollRetryAt = now() + Math.max(POLL_ERROR_MS, floodMs || 0);
      log("apewire_channel_difference_failed", { ref, error: errorText(error), retrySeconds: error?.seconds });
      status({ read: `频道更新读取失败：${errorText(error)}` });
    } finally { polling = false; }
  }

  function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const current = ensureStore();
      if (current) drain(current, true);
    } finally { ticking = false; }
  }

  return {
    sync,
    ingest,
    poll,
    tick,
    /** Starts background polling. Never awaited by the signal pipeline; the first sync runs in the background too. */
    start() {
      void sync();
      intervals.push(timers.setInterval(() => { void poll(); }, MIN_POLL_MS));
      intervals.push(timers.setInterval(() => tick(), RETRY_MS));
      intervals.push(timers.setInterval(() => { void sync(); }, syncIntervalMs));
    },
    /** Realtime NewMessage events. */
    onMessage(message) {
      if (this.matches(message)) ingest(message, "realtime");
    },
    matches: (message) => Boolean(target) && normalizeId(message?.peerId?.channelId || message?.chatId) === target.channelId,
    identity: () => target ? { channelId: target.channelId, username: target.username.toLowerCase() } : null,
    pendingCount: () => pending.size,
    fail: (error) => status({ read: error }),
    close() {
      for (const interval of intervals) timers.clearInterval(interval);
      try { store?.close(); } catch {}
      store = null;
    },
  };
}
