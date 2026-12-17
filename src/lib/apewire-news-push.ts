import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APEWIRE_ID_PATTERN, APEWIRE_SOURCE_NAME, APEWIRE_STATUS_KEY, normalizeApeWireMessage } from "./apewire-news.ts";
import type { ApeWireMessage, ApeWireStatus, ApeWireStatusPart } from "./apewire-news.ts";
import { getDailyBriefDbPath } from "./daily-investment-brief.ts";
import { eqnSourceKey, type openEqnNewsStore } from "./eqn-news-store.ts";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { IMPORTANT_PUSH_RULE_VERSION } from "./important-push-policy.ts";
import type { PushEvent } from "./important-push-types.ts";
import type { NewsItem } from "./news-terminal-types.ts";
import { touchPushWake } from "./web-push-wake.ts";

type Store = ReturnType<typeof openEqnNewsStore>;
type Env = Record<string, string | undefined>;

// Every ApeWire flash is pushed (owner's request, about three a day). Guard rails:
// - one decision per post in a ledger, so retries, edits and difference replays never push again;
// - only posts seen live (realtime or channel difference) can push; snapshots at start-up, the periodic
//   catch-up and re-reads after a source is unblocked are recorded as "history" and never pushed;
// - strictly within FRESH_MS of the post's publish time: at enqueue, merge and delivery (the event expires then);
// - at most BURST_LIMIT notifications in any rolling BURST_WINDOW; posts beyond that wait for a free slot
//   and then go out together as one merged notification.
// EquationNews pushes are independent: no cross-source grouping or de-duplication (owner's decision, PM #73).
export const APEWIRE_PUSH_FRESH_MS = 5 * 60_000;
export const APEWIRE_PUSH_BURST_WINDOW_MS = 60_000;
export const APEWIRE_PUSH_BURST_LIMIT = 3;
/** Telegram stamps posts in whole seconds; a post more than this far ahead of our clock is rejected, not pushed. */
export const APEWIRE_PUSH_FUTURE_TOLERANCE_MS = 60_000;
export const APEWIRE_PUSH_SETTING_KEY = "apewirePushEnabled";
const DIGEST_PREFIX = "ape-digest:";
const off = (value: string | undefined) => ["0", "false", "no", "off"].includes(value?.trim().toLowerCase() ?? "");
export const apewirePushEnvEnabled = (env: Env = process.env) => !off(env.APEWIRE_NEWS_PUSH);
/** The settings switch defaults on; only an explicit false turns it off. */
export const apewirePushSettingEnabled = (store: Pick<Store, "getState">) => store.getState<boolean>(APEWIRE_PUSH_SETTING_KEY) !== false;
export const apewirePushEnabled = (store: Pick<Store, "getState">, env: Env = process.env) => apewirePushEnvEnabled(env) && apewirePushSettingEnabled(store);
const fresh = (item: Pick<NewsItem, "publishedAt">, now: number) => item.publishedAt + APEWIRE_PUSH_FRESH_MS > now;

export type ApeWireOrigin = "realtime" | "difference" | "history";
export type ApeWirePushDecision = "sent" | "queued" | "merged" | "history" | "stale" | "invalid_time" | "disabled" | "expired" | "missing";
type PushOptions = { now?: number; path?: string; env?: Env; busyTimeoutMs?: number };

export function ensureApeWirePushTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS apewire_push_ledger(
      item_id TEXT PRIMARY KEY, decided_at INTEGER NOT NULL, decision TEXT NOT NULL, event_id TEXT);
    CREATE INDEX IF NOT EXISTS apewire_push_ledger_decision ON apewire_push_ledger(decision, decided_at);
    CREATE TABLE IF NOT EXISTS apewire_push_sends(event_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);`);
}

const coinsOf = (items: NewsItem[]) => [...new Set(items.flatMap((item) => item.coins.map((coin) => coin.symbol)))].slice(0, 3);
const clip = (text: string, max: number) => Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join("")}…` : text;
// The push store rejects events stamped in its future; never stamp later than the moment of enqueue.
const stamp = (publishedAt: number, now: number) => new Date(Math.min(publishedAt, now)).toISOString();

export function apewirePushEvent(item: NewsItem, now = item.publishedAt): PushEvent {
  const coins = coinsOf([item]);
  return { id: item.id, episodeId: item.id, source: "news", stage: "apewire_news", priority: 1,
    title: coins.length ? `${APEWIRE_SOURCE_NAME} · ${coins.join(" ")}` : `${APEWIRE_SOURCE_NAME} 快讯`,
    body: clip(item.title, 120), target: `/news?story=${encodeURIComponent(item.id)}`, occurredAt: stamp(item.publishedAt, now),
    sourcePublishedAt: stamp(item.publishedAt, now), expiresAt: new Date(item.publishedAt + APEWIRE_PUSH_FRESH_MS).toISOString(),
    ruleVersion: IMPORTANT_PUSH_RULE_VERSION, evidence: [item.id] };
}
export function apewireDigestEvent(items: NewsItem[], now = Math.max(...items.map((item) => item.publishedAt))): PushEvent {
  const coins = coinsOf(items);
  const oldest = Math.min(...items.map((item) => item.publishedAt));
  const latest = Math.max(...items.map((item) => item.publishedAt));
  return { id: DIGEST_PREFIX + items[0].id, episodeId: DIGEST_PREFIX + items[0].id, source: "news", stage: "apewire_news", priority: 1,
    title: `${APEWIRE_SOURCE_NAME} · ${items.length} 条快讯${coins.length ? ` · ${coins.join(" ")}` : ""}`,
    body: clip(items.map((item) => item.title).join("；"), 160), target: "/news?source=apewire",
    occurredAt: stamp(latest, now), sourcePublishedAt: stamp(latest, now),
    // A merged push lives no longer than its oldest post may.
    expiresAt: new Date(oldest + APEWIRE_PUSH_FRESH_MS).toISOString(), ruleVersion: IMPORTANT_PUSH_RULE_VERSION,
    evidence: items.map((item) => item.id) };
}

function withPushDb<T>(options: PushOptions, run: (db: DatabaseSync) => T): T {
  const path = options.path ?? getDailyBriefDbPath(options.env ?? process.env);
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // The Telegram collector passes a short wait so a locked brief DB fails fast (and is retried) instead of stalling.
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}; PRAGMA journal_mode=WAL`);
    db.exec("BEGIN IMMEDIATE");
    try {
      createImportantPushOutbox(db);
      ensureApeWirePushTables(db);
      const value = run(db); db.exec("COMMIT"); return value;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}

function recentSends(db: DatabaseSync, now: number) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM apewire_push_sends WHERE sent_at>? AND sent_at<=?").get(now - APEWIRE_PUSH_BURST_WINDOW_MS, now)?.n ?? 0);
}

function decide(db: DatabaseSync, store: Store, item: NewsItem | null, origin: ApeWireOrigin, now: number, env: Env): ApeWirePushDecision {
  if (!item) return "missing";
  if (origin === "history") return "history";
  if (!apewirePushEnabled(store, env)) return "disabled";
  if (item.publishedAt > now + APEWIRE_PUSH_FUTURE_TOLERANCE_MS) return "invalid_time";
  if (!fresh(item, now)) return "stale";
  const waiting = db.prepare("SELECT 1 FROM apewire_push_ledger WHERE decision='queued' LIMIT 1").get();
  return waiting || recentSends(db, now) >= APEWIRE_PUSH_BURST_LIMIT ? "queued" : "sent";
}

/** Decides once per ApeWire item; any later call (catch-up, edit, replay, restart) returns the stored decision. */
export function enqueueApeWirePush(store: Store, itemId: string, options: PushOptions & { origin?: ApeWireOrigin } = {}) {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  let woke = false;
  const result = withPushDb(options, (db) => {
    const prior = db.prepare("SELECT decision FROM apewire_push_ledger WHERE item_id=?").get(itemId);
    if (prior) return { decision: String(prior.decision) as ApeWirePushDecision, created: false };
    const item = store.get(itemId);
    // A blocked source is not stored, so it lands here as missing and stays undecided; once unblocked it
    // comes back through a catch-up snapshot, i.e. as history.
    if (item && store.blockedSources().includes(eqnSourceKey(item.source))) return { decision: "missing" as const, created: false };
    const decision = decide(db, store, item, options.origin ?? "realtime", now, env);
    let eventId: string | null = null;
    if (decision === "sent" && item) {
      const event = apewirePushEvent(item, now);
      createImportantPushOutbox(db).appendEvent(event);
      db.prepare("INSERT OR IGNORE INTO apewire_push_sends VALUES(?,?)").run(event.id, now);
      eventId = event.id;
      woke = true;
    }
    if (decision !== "missing") db.prepare("INSERT INTO apewire_push_ledger VALUES(?,?,?,?)").run(itemId, now, decision, eventId);
    return { decision, created: decision !== "missing" };
  });
  if (woke) touchPushWake("news", env);
  return result;
}

/** Read-only probe: idle ticks never take the brief DB's write lock. */
export function apewirePushHasQueued(options: PushOptions = {}) {
  const path = options.path ?? getDailyBriefDbPath(options.env ?? process.env);
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}`);
    return Boolean(db.prepare("SELECT 1 FROM apewire_push_ledger WHERE decision='queued' LIMIT 1").get());
  } catch (error) {
    if (/no such table/i.test(String(error))) return false;
    throw error;
  } finally { db.close(); }
}

/** Sends posts held back by the burst limit as one notification as soon as a slot in the rolling window is free. */
export function flushApeWirePush(store: Store, options: PushOptions = {}) {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  if (!apewirePushHasQueued(options)) return null;
  const event = withPushDb(options, (db) => {
    const queued = db.prepare("SELECT item_id FROM apewire_push_ledger WHERE decision='queued' ORDER BY decided_at, item_id").all().map((row) => String(row.item_id));
    if (!queued.length) return null;
    const mark = db.prepare("UPDATE apewire_push_ledger SET decision=?, event_id=? WHERE item_id=?");
    const enabled = apewirePushEnabled(store, env);
    const blocked = new Set(store.blockedSources());
    const ready: NewsItem[] = [];
    for (const id of queued) {
      const item = store.get(id);
      const reason: ApeWirePushDecision | null = !item || blocked.has(eqnSourceKey(item.source)) ? "missing" : !enabled ? "disabled"
        : !fresh(item, now) ? "expired" : null;
      if (reason) mark.run(reason, null, id);
      else ready.push(item!);
    }
    if (!ready.length || recentSends(db, now) >= APEWIRE_PUSH_BURST_LIMIT) return null;
    ready.sort((a, b) => a.publishedAt - b.publishedAt || a.id.localeCompare(b.id));
    const next = ready.length === 1 ? apewirePushEvent(ready[0], now) : apewireDigestEvent(ready, now);
    createImportantPushOutbox(db).appendEvent(next);
    db.prepare("INSERT OR IGNORE INTO apewire_push_sends VALUES(?,?)").run(next.id, now);
    for (const item of ready) mark.run(ready.length === 1 ? "sent" : "merged", next.id, item.id);
    return next;
  });
  if (event) touchPushWake("news", env);
  return event;
}

/** Delivery-time check in the Web Push worker: switch still on, post(s) still present and still within FRESH_MS. */
export function revalidateApeWirePush(store: Store, event: PushEvent, now: number, env: Env = process.env) {
  if (event.source !== "news" || event.stage !== "apewire_news" || !(Date.parse(event.expiresAt) > now)) return false;
  if (!apewirePushEnabled(store, env)) return false;
  const blocked = new Set(store.blockedSources());
  const ids = event.id.startsWith(DIGEST_PREFIX) ? event.evidence : APEWIRE_ID_PATTERN.test(event.id) ? [event.id] : [];
  return ids.some((id) => { const item = store.get(id); return Boolean(item && !blocked.has(eqnSourceKey(item.source)) && fresh(item, now)); });
}

export type ApeWireIngestResult = { stored: boolean; id: string | null; decision: ApeWirePushDecision | null };
/** TG message -> news store -> push outbox in one call, with no polling in between. Throws on storage errors so the caller can retry. */
export function ingestApeWireMessage(store: Store, message: ApeWireMessage, options: PushOptions & { origin?: ApeWireOrigin; push?: boolean } = {}): ApeWireIngestResult {
  const now = options.now ?? Date.now();
  const item = normalizeApeWireMessage(message, now);
  if (!item) return { stored: false, id: null, decision: null };
  const stored = store.upsert(item);
  if (options.push === false || !store.get(item.id)) return { stored, id: item.id, decision: null };
  return { stored, id: item.id, decision: enqueueApeWirePush(store, item.id, { ...options, now }).decision };
}

const emptyPart = (): ApeWireStatusPart => ({ ok: false, at: null, error: null, errorAt: null });
export const apewireStatusPart = (previous: ApeWireStatusPart | undefined, error: string | null, now: number): ApeWireStatusPart =>
  error ? { ...(previous ?? emptyPart()), ok: false, error: error.slice(0, 300), errorAt: now } : { ok: true, at: now, error: null, errorAt: null };

export type ApeWireStatusPatch = Partial<Omit<ApeWireStatus, "read" | "ingest" | "push">> & {
  read?: string | null; ingest?: string | null; push?: string | null;
};
/** Each part (read / ingest / push) keeps its own last error until that part succeeds again. */
export function writeApeWireStatus(store: Pick<Store, "getState" | "setState">, patch: ApeWireStatusPatch & { channel: string }, now = Date.now()) {
  const previous = store.getState<ApeWireStatus>(APEWIRE_STATUS_KEY);
  const { read, ingest, push, ...rest } = patch;
  const next: ApeWireStatus = {
    channelId: null, joined: null, syncIntervalMs: null, lastMessageId: null, lastMessageAt: null,
    read: emptyPart(), ingest: emptyPart(), push: emptyPart(),
    ...previous, ...rest, updatedAt: now,
  };
  if (read !== undefined) next.read = apewireStatusPart(previous?.read, read, now);
  if (ingest !== undefined) next.ingest = apewireStatusPart(previous?.ingest, ingest, now);
  if (push !== undefined) next.push = apewireStatusPart(previous?.push, push, now);
  if (rest.lastMessageId !== undefined && (previous?.lastMessageId ?? 0) > (rest.lastMessageId ?? 0)) {
    next.lastMessageId = previous!.lastMessageId; next.lastMessageAt = previous!.lastMessageAt;
  }
  store.setState(APEWIRE_STATUS_KEY, next);
  return next;
}
