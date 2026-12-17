import { Api, utils } from "telegram";
import { apewireChannelRef } from "../src/lib/apewire-news.ts";
import { enqueueApeWirePush, flushApeWirePush, ingestApeWireMessage, writeApeWireStatus } from "../src/lib/apewire-news-push.ts";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";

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
        return { channelId: null, username: ref.toLowerCase() };
      }
    }
    return cached;
  };
}
const errorText = (error) => String(error?.errorMessage || error?.message || error).slice(0, 300);
const MIN_POLL_MS = 1000;
const POLL_ERROR_MS = 60_000;
const MAX_PENDING = 200;

/**
 * ApeWire (t.me/apewirenewsCN): its own route from Telegram straight into the news store and push outbox,
 * isolated from the signal channels that share the same GramJS client:
 * - nothing here is awaited by the signal pipeline; every step has its own try/catch and timeout;
 * - SQLite is opened lazily with a short busy wait; a failed write is kept in memory and retried, never blocking;
 * - only posts seen live (NewMessage or channel difference) can push; snapshots are history.
 * The account must follow the channel for realtime updates; this reader never joins channels or messages bots.
 */
export function createApeWireReader(client, {
  log = () => {},
  ref = apewireChannelRef(),
  env = process.env,
  now = Date.now,
  pushPath,
  busyTimeoutMs = 250,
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
    try { store = openStore(); }
    catch (error) { log("apewire_store_unavailable", { error: errorText(error) }); }
    return store;
  }
  function status(patch) {
    const current = ensureStore();
    if (!current) return;
    try { writeApeWireStatus(current, { channel: ref, syncIntervalMs, ...patch }, now()); }
    catch (error) { log("apewire_status_failed", { error: errorText(error) }); }
  }
  const toMessage = (message) => ({
    channelId: target.channelId,
    username: target.username,
    messageId: messageNumber(message?.id),
    text: messageText(message),
    date: typeof message?.date === "number" ? message.date * 1000 : 0,
  });

  // Store first, push second; each stage is retried separately and reported as its own health part.
  function handle(entry) {
    const current = ensureStore();
    if (!current) throw Object.assign(new Error("news store unavailable"), { stage: "ingest" });
    let result;
    if (!entry.stored) {
      try { result = ingestApeWireMessage(current, toMessage(entry.message), { ...pushOptions(), push: false }); }
      catch (error) { throw Object.assign(error, { stage: "ingest" }); }
      entry.stored = true;
      entry.id = result.id;
      if (!result.id) return result;
    }
    if (!current.get(entry.id)) return { stored: false, id: entry.id, decision: null };
    try {
      const decision = enqueueApeWirePush(current, entry.id, { ...pushOptions(), origin: entry.origin }).decision;
      return { stored: result?.stored ?? false, id: entry.id, decision };
    } catch (error) { throw Object.assign(error, { stage: "push" }); }
  }

  function ingest(message, origin) {
    if (!target || message?.className !== "Message" || !messageNumber(message?.id)) return;
    const key = messageNumber(message.id);
    // A live sighting upgrades a pending history entry, never the other way round.
    const previous = pending.get(key);
    const entry = { message, origin: previous && previous.origin !== "history" ? previous.origin : origin, stored: false, id: null };
    try {
      const result = handle(entry);
      pending.delete(key);
      if (result.id && (origin !== "history" || result.stored)) log("apewire_message", { origin, id: result.id, stored: result.stored, push: result.decision });
      afterSuccess(message);
    } catch (error) {
      if (pending.size < MAX_PENDING || pending.has(key)) pending.set(key, entry);
      log("apewire_ingest_failed", { origin, stage: error.stage, messageId: key, error: errorText(error) });
      status(error.stage === "push" ? { push: `推送入队失败：${errorText(error)}` } : { ingest: `入库失败：${errorText(error)}` });
    }
  }
  function afterSuccess(message) {
    const current = store?.getState?.("apewireStatus");
    const patch = {};
    if (!pending.size && current?.ingest?.error) patch.ingest = null;
    if (!pending.size && current?.push?.error) patch.push = null;
    if (messageNumber(message.id) > (current?.lastMessageId ?? 0)) Object.assign(patch, { lastMessageId: messageNumber(message.id), lastMessageAt: messageNumber(message.date) * 1000 });
    if (Object.keys(patch).length) status(patch);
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
      target = { entity, channelId: normalizeId(entity?.id), username, channel: { ref: username.toLowerCase(), channelId: normalizeId(entity?.id), username, lastMessageAt: null } };
      // Take the update checkpoint before the snapshot so nothing posted in between is lost.
      if (pts === null) pts = await withTimeout(getPts(entity), "getPts");
      const joined = typeof entity?.left === "boolean" ? !entity.left : null;
      const messages = Array.from(await withTimeout(client.getMessages(entity, { limit: 20 }), "getMessages"))
        .filter((message) => message?.className === "Message")
        .sort((a, b) => messageNumber(a.id) - messageNumber(b.id));
      for (const message of messages) ingest(message, "history");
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
    if (polling || !target || pts === null || now() < pollRetryAt) return;
    polling = true;
    try {
      const difference = await withTimeout(getDifference(target.entity, pts), "getChannelDifference");
      const next = difference?.pts ?? difference?.dialog?.pts;
      if (!Number.isInteger(next) || next < pts) throw new Error("Invalid channel update checkpoint");
      for (const message of difference.newMessages ?? difference.messages ?? []) ingest(message, "difference");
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
      for (const [, entry] of [...pending].slice(0, 20)) ingest(entry.message, entry.origin);
      const current = ensureStore();
      if (!current) return;
      try {
        const event = flushApeWirePush(current, pushOptions());
        if (event) log("apewire_push_merged", { id: event.id, items: event.evidence.length });
      } catch (error) {
        log("apewire_push_flush_failed", { error: errorText(error) });
        status({ push: `合并推送失败：${errorText(error)}` });
      }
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
      intervals.push(timers.setInterval(() => tick(), 5000));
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
