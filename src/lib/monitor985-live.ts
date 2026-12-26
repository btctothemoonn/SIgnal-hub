// PM #107 step 1: the 985 worker's stream reading and processing when X_985_DETECT_ENABLED is on.
// Reading never waits for processing: the original is stored on arrival, full text and translation follow from a queue.
import type { DatabaseSync } from "node:sqlite";
import type { TwitterRealtimeUpdate } from "./6551-twitter.ts";
import { extractMonitor985Events, normalizeMonitor985Event, xSnowflakeCreatedAt } from "./monitor985.ts";
import { X_985_SILENT_MS, type X985Channel, type X985Detector } from "./x-985-detect.ts";

type Log = (event: string, data?: Record<string, unknown>) => void;
type Item = {
  id: string; update: TwitterRealtimeUpdate; channel: X985Channel; isNew: boolean;
  /** Monotonic. */
  receivedMono: number; notBefore: number; attempts: number; stored: boolean;
  /** The receipt could not be written on arrival; goes in with the post. */
  raw?: unknown;
};
/** SQLite waits this long or more only when another process holds the write lock. */
const LOCKED_MS = 1_000;
const LOCKED_PAUSE_MS = 5_000;

export type Monitor985IntakeOptions = {
  db: DatabaseSync;
  detector: X985Detector;
  isAllowed: (update: TwitterRealtimeUpdate) => boolean;
  recordRaw: (raw: unknown) => void;
  store: (update: TwitterRealtimeUpdate) => void;
  /** Full text and translation. Returns the same object when nothing changed. */
  enhance: (update: TwitterRealtimeUpdate) => Promise<TwitterRealtimeUpdate>;
  onStored?: (update: TwitterRealtimeUpdate) => void;
  log: Log;
  limit?: number;
  itemTimeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  mono?: () => number;
};

export function create985Intake({ db, detector, isAllowed, recordRaw, store, enhance, onStored, log, limit = 200,
  itemTimeoutMs = 120_000, retryMs = 5_000, now = Date.now, mono = () => performance.now() }: Monitor985IntakeOptions) {
  const items = new Map<string, Item>();
  /** Not stored and pushed out by even more unstored posts: only the ID is left, REST has to bring them again. */
  const evicted = new Map<string, number>();
  let active: Item | null = null;
  let overflows = 0;
  let overflowMono: number | null = null;
  let overflowLoggedMono = -Infinity;
  let running: Promise<void> | null = null;
  /** While the database is locked every write would block reading for the full lock timeout, so one attempt speaks for all. */
  let lockedUntil = -Infinity;
  let wake: ReturnType<typeof setTimeout> | undefined;

  function known(id: string) {
    try {
      const seen = db.prepare("select 1 from sqlite_master where type='table' and name='x_985_raw_observations'").get()
        ? db.prepare("select 1 from x_985_raw_observations where tweet_id=?").get(id) : undefined;
      // Truth Social posts have no raw receipt; their first store is the first sight.
      return Boolean(seen ?? (id.startsWith("truth:") ? db.prepare("select 1 from x_feed where id=?").get(id) : undefined));
    } catch { return false; }
  }

  function write(action: () => void) {
    const started = mono();
    try { action(); } catch (error) {
      if (mono() - started >= LOCKED_MS) lockedUntil = mono() + LOCKED_PAUSE_MS;
      throw error;
    }
  }

  function tryStore(item: Item) {
    if (mono() < lockedUntil) { item.notBefore = lockedUntil; return false; }
    try {
      if (item.raw !== undefined) { write(() => recordRaw(item.raw)); item.raw = undefined; }
      write(() => store(item.update));
      item.stored = true;
      evicted.delete(item.id);
      detector.stored(item.channel, item.id, item.isNew);
      try { onStored?.(item.update); } catch { /* a status line, the post itself is stored */ }
      return true;
    } catch (error) {
      item.attempts += 1;
      item.notBefore = mono() + Math.min(60_000, retryMs * 2 ** Math.min(item.attempts - 1, 6));
      if (item.attempts === 1 || item.attempts % 10 === 0) log("monitor985_store_failed", { tweetId: item.id, attempts: item.attempts, error: String(error) });
      return false;
    }
  }

  function enqueue(item: Item) {
    if (!items.has(item.id) && items.size >= limit) {
      overflows += 1; overflowMono = mono();
      if (mono() - overflowLoggedMono >= 60_000) {
        overflowLoggedMono = mono();
        log("monitor985_queue_full", { limit, overflows });
      }
      // Stored posts only lose their place for full text and translation, which the regular backfill catches up on.
      if (item.stored) return;
      const victim = [...items.values()].find(other => other.stored && other !== active) ?? [...items.values()].find(other => other !== active);
      if (victim) {
        items.delete(victim.id);
        if (!victim.stored) { evicted.set(victim.id, now()); log("monitor985_unstored_evicted", { tweetId: victim.id }); }
      }
    }
    items.set(item.id, item);
    pump();
  }

  /** Synchronous. One bad event must not end the connection, so nothing here throws. */
  function receive(raw: unknown, channel: X985Channel): { accepted: boolean; reason?: string; id?: string; account?: string; eventType?: string } {
    const update = normalizeMonitor985Event(raw);
    const content = (raw as { content?: { id?: unknown } } | null)?.content;
    const id = update?.feedItem.id ?? (typeof content?.id === "string" ? content.id : "");
    const isNew = id !== "" && !known(id) && !items.has(id);
    let receiptFailed = mono() < lockedUntil;
    if (!receiptFailed) try { write(() => recordRaw(raw)); } catch (error) {
      receiptFailed = true;
      log("monitor985_receipt_failed", { tweetId: id, error: String(error) });
    }
    let followed = false;
    try { followed = Boolean(update && isAllowed(update)); } catch { /* counted as not followed */ }
    if (id) detector.received(channel, { id, isNew, followed });
    if (!update) return { accepted: false, reason: "not-normalized" };
    if (!followed) return { accepted: false, reason: `not-configured:${update.account}` };
    const before = items.get(id);
    const item: Item = { id, update, channel: before?.channel ?? channel, isNew: before?.isNew ?? isNew, receivedMono: before?.receivedMono ?? mono(),
      notBefore: 0, attempts: 0, stored: false, ...(receiptFailed ? { raw } : {}) };
    const stored = tryStore(item);
    enqueue(item);
    return { accepted: stored, ...(stored ? {} : { reason: "store-failed" }), id, account: update.account, eventType: update.eventType };
  }

  function next() {
    const at = mono();
    let pick: Item | undefined;
    for (const item of items.values()) {
      if (item.notBefore > at) continue;
      // Repeated posts from the minute-by-minute REST page wait behind new ones.
      if (!pick || (item.isNew && !pick.isNew)) pick = item;
      if (pick.isNew) break;
    }
    return pick;
  }

  async function process(item: Item) {
    // Unfollowed while waiting: nothing is written.
    if (!isAllowed(item.update)) { items.delete(item.id); return; }
    if (!item.stored && !tryStore(item)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), itemTimeoutMs); timer.unref?.(); });
      const result = await Promise.race([enhance(item.update), late]);
      // A result after the limit is ignored; the post is stored and the backfill retries its translation.
      if (result === "timeout") log("monitor985_enhance_timeout", { tweetId: item.id });
      else if (result.feedItem !== item.update.feedItem && isAllowed(result)) store(result);
    } catch (error) {
      log("monitor985_enhance_failed", { tweetId: item.id, error: String(error) });
    } finally { clearTimeout(timer); }
    // A newer copy may have arrived meanwhile; it stays queued.
    if (items.get(item.id) === item) items.delete(item.id);
  }

  function pump() {
    if (running) return;
    clearTimeout(wake);
    running = (async () => {
      for (let item = next(); item; item = next()) {
        active = item;
        try { await process(item); } catch (error) {
          log("monitor985_process_failed", { tweetId: item.id, error: String(error) });
          item.notBefore = mono() + retryMs;
        }
        active = null;
        // Lets the stream reader and timers run between items.
        await new Promise(resolve => setImmediate(resolve));
      }
    })().finally(() => {
      running = null;
      if (!items.size) return;
      const wait = Math.max(50, Math.min(...[...items.values()].map(item => item.notBefore)) - mono());
      wake = setTimeout(pump, wait);
      wake.unref?.();
    });
  }

  function report() {
    const wall = (value: number) => now() - (mono() - value);
    const all = [...items.values()];
    const waiting = [...all.filter(item => !item.stored).map(item => ({ id: item.id, at: wall(item.receivedMono) })),
      ...[...evicted].map(([id, at]) => ({ id, at }))];
    detector.queue({ size: items.size, limit, oldestAt: all.length ? wall(Math.min(...all.map(item => item.receivedMono))) : null,
      overflows, overflowAt: overflowMono === null ? null : wall(overflowMono), waiting });
    // The detector keeps these IDs until x_feed has them.
    evicted.clear();
  }

  return { receive, report, size: () => items.size, idle: async () => { while (running) await running; } };
}
export type Monitor985Intake = ReturnType<typeof create985Intake>;

/** Takes one REST page: every post goes through the same intake, and the page tells which posts 985 does not have. */
export function receive985Page(payload: unknown, intake: Monitor985Intake, detector: X985Detector) {
  if (!Array.isArray((payload as { events?: unknown } | null)?.events)) throw new Error("985monitor REST page has no events");
  const events = extractMonitor985Events(payload);
  let accepted = 0;
  let ignored = 0;
  const ids = new Set<string>();
  let oldestMs: number | null = null;
  for (const raw of events.slice().reverse()) {
    if (intake.receive(raw, "rest").accepted) accepted += 1; else ignored += 1;
    const id = (raw as { content?: { id?: unknown } } | null)?.content?.id;
    if (typeof id !== "string") continue;
    ids.add(id);
    const createdMs = Date.parse(xSnowflakeCreatedAt(id) ?? "");
    if (Number.isFinite(createdMs)) oldestMs = Math.min(oldestMs ?? Infinity, createdMs);
  }
  detector.restOk(ids, oldestMs);
  return { fetched: events.length, accepted, ignored };
}

type StreamOptions = {
  open: (signal: AbortSignal) => Promise<Response>;
  onMessage: (event: string, data: string) => void;
  detector: Pick<X985Detector, "connected" | "disconnected" | "bytes">;
  parseBlock: (block: string) => { event: string; data: string };
  onState?: (state: "connected" | "heartbeat" | "disconnected") => void;
  silentMs?: number;
  mono?: () => number;
};

/** Reads one connection until it ends, fails, or no byte came for `silentMs`. Never throws. */
export async function read985Stream({ open, onMessage, detector, parseBlock, onState = () => {}, silentMs = X_985_SILENT_MS, mono = () => performance.now() }: StreamOptions) {
  const controller = new AbortController();
  let silent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let readyMono: number | null = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { silent = true; controller.abort(new Error("no_bytes")); }, silentMs);
  };
  detector.disconnected();
  onState("disconnected");
  arm();
  let error: string | null = null;
  try {
    const response = await open(controller.signal);
    if (!response.ok) throw new Error(`985monitor SSE HTTP ${response.status}`);
    if (!response.body) throw new Error("985monitor SSE response has no body");
    const reader = response.body.getReader();
    // Ends the read even if the body does not follow the request's signal.
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    aborted.catch(() => {});
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        if (!value.length) continue;
        arm();
        detector.bytes();
        onState("heartbeat");
        buffer += decoder.decode(value, { stream: true });
        for (let end = /\r?\n\r?\n/.exec(buffer); end; end = /\r?\n\r?\n/.exec(buffer)) {
          const message = parseBlock(buffer.slice(0, end.index));
          buffer = buffer.slice(end.index + end[0].length);
          if (message.event === "ready") {
            readyMono ??= mono();
            detector.connected();
            onState("connected");
          } else onMessage(message.event, message.data);
        }
      }
    } finally { void reader.cancel().catch(() => {}); }
  } catch (cause) { error = silent ? "no_bytes" : String(cause); }
  finally {
    clearTimeout(timer);
    // Frees the socket when the response failed before its body was read.
    if (!controller.signal.aborted) controller.abort();
    detector.disconnected();
    onState("disconnected");
  }
  return { error, silent, readyMs: readyMono === null ? 0 : mono() - readyMono };
}

/** First retry waits the configured time, then doubles up to a minute. A connection that held for a minute starts over. */
export function next985Reconnect(attempt: number, readyMs: number, baseMs: number, random = Math.random) {
  const current = readyMs >= 60_000 ? 0 : attempt;
  const delayMs = Math.max(baseMs, Math.min(60_000, baseMs * 2 ** Math.min(current, 10)));
  return { attempt: current + 1, delayMs: Math.round(delayMs * (1 + random() * 0.2)) };
}
