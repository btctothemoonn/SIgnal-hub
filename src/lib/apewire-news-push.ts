import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APEWIRE_ID_PATTERN, APEWIRE_SOURCE_NAME, APEWIRE_STATUS_KEY, normalizeApeWireMessage } from "./apewire-news.ts";
import type { ApeWireMessage, ApeWireStatus } from "./apewire-news.ts";
import { getDailyBriefDbPath } from "./daily-investment-brief.ts";
import { eqnSourceKey, type openEqnNewsStore } from "./eqn-news-store.ts";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { IMPORTANT_PUSH_RULE_VERSION } from "./important-push-policy.ts";
import type { PushEvent } from "./important-push-types.ts";
import type { NewsItem } from "./news-terminal-types.ts";

type Store = ReturnType<typeof openEqnNewsStore>;
type Env = Record<string, string | undefined>;

// Every ApeWire flash is pushed (owner's request, about three a day). Guard rails:
// - one decision per post in a ledger, so retries, catch-up and edits never push again;
// - only posts published in the last few minutes, so start-up and catch-up never push history;
// - at most BURST_LIMIT single pushes a minute; extra posts wait MERGE_WAIT_MS and go out as one merged push.
// EquationNews pushes are independent: no cross-source grouping or de-duplication (owner's decision, PM #73).
export const APEWIRE_PUSH_FRESH_MS = 5 * 60_000;
export const APEWIRE_PUSH_TTL_MS = 10 * 60_000;
export const APEWIRE_PUSH_BURST_WINDOW_MS = 60_000;
export const APEWIRE_PUSH_BURST_LIMIT = 3;
export const APEWIRE_PUSH_MERGE_WAIT_MS = 30_000;
export const APEWIRE_PUSH_SETTING_KEY = "apewirePushEnabled";
const DIGEST_PREFIX = "ape-digest:";
const off = (value: string | undefined) => ["0", "false", "no", "off"].includes(value?.trim().toLowerCase() ?? "");
export const apewirePushEnvEnabled = (env: Env = process.env) => !off(env.APEWIRE_NEWS_PUSH);
/** The settings switch defaults on; only an explicit false turns it off. */
export const apewirePushSettingEnabled = (store: Pick<Store, "getState">) => store.getState<boolean>(APEWIRE_PUSH_SETTING_KEY) !== false;
export const apewirePushEnabled = (store: Pick<Store, "getState">, env: Env = process.env) => apewirePushEnvEnabled(env) && apewirePushSettingEnabled(store);

export type ApeWirePushDecision = "sent" | "queued" | "merged" | "stale" | "disabled" | "blocked" | "expired" | "missing";

export function ensureApeWirePushTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS apewire_push_ledger(
      item_id TEXT PRIMARY KEY, decided_at INTEGER NOT NULL, decision TEXT NOT NULL, event_id TEXT);
    CREATE INDEX IF NOT EXISTS apewire_push_ledger_decision ON apewire_push_ledger(decision, decided_at);
    CREATE TABLE IF NOT EXISTS apewire_push_sends(event_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);`);
}

const coinsOf = (items: NewsItem[]) => [...new Set(items.flatMap((item) => item.coins.map((coin) => coin.symbol)))].slice(0, 3);
const clip = (text: string, max: number) => Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join("")}…` : text;

export function apewirePushEvent(item: NewsItem): PushEvent {
  const coins = coinsOf([item]);
  const publishedAt = new Date(item.publishedAt).toISOString();
  return { id: item.id, episodeId: item.id, source: "news", stage: "apewire_news", priority: 1,
    title: coins.length ? `${APEWIRE_SOURCE_NAME} · ${coins.join(" ")}` : `${APEWIRE_SOURCE_NAME} 快讯`,
    body: clip(item.title, 120), target: `/news?story=${encodeURIComponent(item.id)}`, occurredAt: publishedAt,
    sourcePublishedAt: publishedAt, expiresAt: new Date(item.publishedAt + APEWIRE_PUSH_TTL_MS).toISOString(),
    ruleVersion: IMPORTANT_PUSH_RULE_VERSION, evidence: [item.id] };
}
export function apewireDigestEvent(items: NewsItem[]): PushEvent {
  const coins = coinsOf(items);
  const first = Math.min(...items.map((item) => item.publishedAt));
  const latest = Math.max(...items.map((item) => item.publishedAt));
  return { id: DIGEST_PREFIX + items[0].id, episodeId: DIGEST_PREFIX + items[0].id, source: "news", stage: "apewire_news", priority: 1,
    title: `${APEWIRE_SOURCE_NAME} · ${items.length} 条快讯${coins.length ? ` · ${coins.join(" ")}` : ""}`,
    body: clip(items.map((item) => item.title).join("；"), 160), target: "/news?source=apewire",
    occurredAt: new Date(latest).toISOString(), sourcePublishedAt: new Date(latest).toISOString(),
    expiresAt: new Date(first + APEWIRE_PUSH_TTL_MS).toISOString(), ruleVersion: IMPORTANT_PUSH_RULE_VERSION,
    evidence: items.map((item) => item.id) };
}

function withPushDb<T>(path: string, run: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
    createImportantPushOutbox(db);
    ensureApeWirePushTables(db);
    db.exec("BEGIN IMMEDIATE");
    try { const value = run(db); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}

function decide(db: DatabaseSync, store: Store, item: NewsItem | null, now: number, env: Env): ApeWirePushDecision {
  if (!item) return "missing";
  if (!apewirePushEnabled(store, env)) return "disabled";
  if (store.blockedSources().includes(eqnSourceKey(item.source))) return "blocked";
  if (item.publishedAt < now - APEWIRE_PUSH_FRESH_MS || item.publishedAt > now + 2 * 60_000) return "stale";
  const recent = Number(db.prepare("SELECT COUNT(*) AS n FROM apewire_push_sends WHERE sent_at>?").get(now - APEWIRE_PUSH_BURST_WINDOW_MS)?.n ?? 0);
  const waiting = db.prepare("SELECT 1 FROM apewire_push_ledger WHERE decision='queued' LIMIT 1").get();
  return recent >= APEWIRE_PUSH_BURST_LIMIT || waiting ? "queued" : "sent";
}

/** Decides once per ApeWire item; a second call (catch-up, edit, restart) returns the stored decision. */
export function enqueueApeWirePush(store: Store, itemId: string, options: { now?: number; path?: string; env?: Env } = {}) {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  return withPushDb(options.path ?? getDailyBriefDbPath(env), (db) => {
    const prior = db.prepare("SELECT decision FROM apewire_push_ledger WHERE item_id=?").get(itemId);
    if (prior) return { decision: String(prior.decision) as ApeWirePushDecision, created: false };
    const item = store.get(itemId);
    const decision = decide(db, store, item, now, env);
    let eventId: string | null = null;
    if (decision === "sent" && item) {
      const event = apewirePushEvent(item);
      createImportantPushOutbox(db).appendEvent(event);
      db.prepare("INSERT OR IGNORE INTO apewire_push_sends VALUES(?,?)").run(event.id, now);
      eventId = event.id;
    }
    if (decision !== "missing") db.prepare("INSERT INTO apewire_push_ledger VALUES(?,?,?,?)").run(itemId, now, decision, eventId);
    return { decision, created: decision !== "missing" };
  });
}

/** Sends the posts held back during a burst as one merged push once the oldest has waited MERGE_WAIT_MS. */
export function flushApeWirePush(store: Store, options: { now?: number; path?: string; env?: Env } = {}) {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  return withPushDb(options.path ?? getDailyBriefDbPath(env), (db) => {
    const queued = db.prepare("SELECT item_id, decided_at FROM apewire_push_ledger WHERE decision='queued' ORDER BY decided_at, item_id").all()
      .map((row) => ({ id: String(row.item_id), at: Number(row.decided_at) }));
    if (!queued.length || now - queued[0].at < APEWIRE_PUSH_MERGE_WAIT_MS) return null;
    const mark = db.prepare("UPDATE apewire_push_ledger SET decision=?, event_id=? WHERE item_id=?");
    const enabled = apewirePushEnabled(store, env);
    const blocked = new Set(store.blockedSources());
    const ready: NewsItem[] = [];
    for (const { id } of queued) {
      const item = store.get(id);
      const reason: ApeWirePushDecision | null = !item ? "missing" : !enabled ? "disabled" : blocked.has(eqnSourceKey(item.source)) ? "blocked"
        : item.publishedAt + APEWIRE_PUSH_TTL_MS - 60_000 <= now ? "expired" : null;
      if (reason) mark.run(reason, null, id);
      else ready.push(item!);
    }
    if (!ready.length) return null;
    ready.sort((a, b) => a.publishedAt - b.publishedAt || a.id.localeCompare(b.id));
    const event = ready.length === 1 ? apewirePushEvent(ready[0]) : apewireDigestEvent(ready);
    createImportantPushOutbox(db).appendEvent(event);
    db.prepare("INSERT OR IGNORE INTO apewire_push_sends VALUES(?,?)").run(event.id, now);
    for (const item of ready) mark.run(ready.length === 1 ? "sent" : "merged", event.id, item.id);
    return event;
  });
}

/** Delivery-time check in the Web Push worker: switch still on, not expired, story still present. */
export function revalidateApeWirePush(store: Store, event: PushEvent, now: number, env: Env = process.env) {
  if (event.source !== "news" || event.stage !== "apewire_news" || !(Date.parse(event.expiresAt) > now)) return false;
  if (!apewirePushEnabled(store, env)) return false;
  const blocked = new Set(store.blockedSources());
  const ids = event.id.startsWith(DIGEST_PREFIX) ? event.evidence : APEWIRE_ID_PATTERN.test(event.id) ? [event.id] : [];
  return ids.some((id) => { const item = store.get(id); return Boolean(item && !blocked.has(eqnSourceKey(item.source))); });
}

export type ApeWireIngestResult = { stored: boolean; id: string | null; decision: ApeWirePushDecision | null };
/** The realtime path: TG message -> news store -> push outbox, with no polling in between. */
export function ingestApeWireMessage(store: Store, message: ApeWireMessage, options: { now?: number; path?: string; env?: Env; push?: boolean } = {}): ApeWireIngestResult {
  const now = options.now ?? Date.now();
  const item = normalizeApeWireMessage(message, now);
  if (!item) return { stored: false, id: null, decision: null };
  const stored = store.upsert(item);
  const status = store.getState<ApeWireStatus>(APEWIRE_STATUS_KEY);
  if (status && (status.lastMessageId ?? 0) < message.messageId) {
    store.setState(APEWIRE_STATUS_KEY, { ...status, lastMessageId: message.messageId, lastMessageAt: item.publishedAt });
  }
  if (options.push === false || !store.get(item.id)) return { stored, id: item.id, decision: null };
  return { stored, id: item.id, decision: enqueueApeWirePush(store, item.id, { now, path: options.path, env: options.env }).decision };
}

export function writeApeWireStatus(store: Pick<Store, "getState" | "setState">, patch: Partial<ApeWireStatus> & { channel: string }, now = Date.now()) {
  const previous = store.getState<ApeWireStatus>(APEWIRE_STATUS_KEY);
  const next: ApeWireStatus = { joined: null, readable: false, lastMessageId: null, lastMessageAt: null, error: null, ...previous, ...patch, updatedAt: now };
  store.setState(APEWIRE_STATUS_KEY, next);
  return next;
}
