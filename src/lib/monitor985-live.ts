// PM #107 step 1: the 985 worker's stream reading and processing when X_985_DETECT_ENABLED is on.
// Reading never waits for processing: the original is stored on arrival, full text and translation follow by ID.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { TwitterFeedItem, TwitterRealtimeUpdate } from "./6551-twitter.ts";
import { extractMonitor985Events, normalizeMonitor985Event, xSnowflakeCreatedAt } from "./monitor985.ts";
import { markCutMonitor985Update } from "./monitor985-enrichment.ts";
import { create985WriteGate, X_985_SILENT_MS, type X985Channel, type X985Detector, type X985WriteGate } from "./x-985-detect.ts";
import { getXPipelineFeedItem, getXPipelineQuotedTweet } from "./x-pipeline-store.ts";

type Log = (event: string, data?: Record<string, unknown>) => void;
const MINUTE = 60_000;

type Kept = { id: string; at: number; channel: X985Channel; isNew: boolean; raw: unknown };
const KEEP_LIMIT = 5_000;
const KEEP_MS = 24 * 60 * MINUTE;

/**
 * Posts the database refused, as 985 sent them, in a private file next to it: a restart, also a killed one, goes on from
 * there. The detection table holds IDs and times only, and x_985_raw_observations has no text to restore a post from.
 */
export function open985Spool(path: string, log: Log) {
  let entries: Kept[] = [];
  const unsaved = new Set<Kept>();
  let damaged = 0;
  const line = (entry: Kept) => `${JSON.stringify(entry)}\n`;
  /** The page repeats a post every minute with other like counts; only another text is another copy. */
  const copyOf = (entry: Kept) => {
    const item = normalizeMonitor985Event(entry.raw)?.feedItem;
    return JSON.stringify([entry.id, item?.text, item?.quotedTweet?.text]);
  };
  const copies = new Set<string>();
  function rewrite() {
    try {
      if (!entries.length) rmSync(path, { force: true });
      else {
        writeFileSync(`${path}.tmp`, entries.map(line).join(""), { mode: 0o600 });
        renameSync(`${path}.tmp`, path);
      }
      unsaved.clear();
    } catch (error) { log("monitor985_spool_failed", { error: String(error) }); }
  }
  if (existsSync(path)) {
    try {
      for (const text of readFileSync(path, "utf8").split("\n")) {
        if (!text.trim()) continue;
        try {
          const entry = JSON.parse(text) as Kept;
          if (typeof entry.id !== "string" || typeof entry.at !== "number") throw new Error("not a post");
          entries.push(entry); copies.add(copyOf(entry));
        } catch { damaged += 1; }
      }
    } catch (error) {
      log("monitor985_spool_failed", { error: String(error) });
      // Never write over a file that could not be read.
      path = `${path}.${Date.now()}`;
    }
    if (damaged) { log("monitor985_spool_damaged", { lines: damaged }); rewrite(); }
    if (entries.length) log("monitor985_spool_opened", { posts: entries.length });
  }
  return {
    has: (id: string) => entries.some(entry => entry.id === id),
    ids: () => new Set(entries.map(entry => entry.id)),
    entries: () => entries.slice(),
    /** Lines a crash cut off: each was one post. */
    damaged: () => damaged,
    /** Posts that exist in memory only. */
    unsaved: () => [...unsaved],
    /** False when there is no room. */
    add(entry: Kept) {
      const copy = copyOf(entry);
      if (copies.has(copy)) return true;
      if (entries.length >= KEEP_LIMIT) return false;
      entries.push(entry); copies.add(copy);
      // The leading line break keeps a line cut off by a crash or a full disk from spoiling this one.
      try { appendFileSync(path, `\n${line(entry)}`, { mode: 0o600 }); } catch (error) {
        unsaved.add(entry); log("monitor985_spool_failed", { tweetId: entry.id, error: String(error) });
      }
      return true;
    },
    remove(done: ReadonlySet<Kept>) {
      if (!done.size) return;
      entries = entries.filter(entry => !done.has(entry));
      for (const entry of done) { unsaved.delete(entry); copies.delete(copyOf(entry)); }
      rewrite();
    },
  };
}

export type Monitor985IntakeOptions = {
  db: DatabaseSync;
  detector: X985Detector;
  spoolPath: string;
  isAllowed: (update: TwitterRealtimeUpdate) => boolean;
  recordRaw: (raw: unknown) => void;
  store: (update: TwitterRealtimeUpdate) => void;
  /** Full text and translation of a stored post, written by the callee. False: not finished, try again later. */
  enhance: (item: TwitterFeedItem) => Promise<boolean>;
  onStored?: (update: TwitterRealtimeUpdate) => void;
  log: Log;
  gate?: X985WriteGate;
  /** More waiting posts than this are reported. None is dropped. */
  limit?: number;
  itemTimeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  mono?: () => number;
};

export function create985Intake({ db, detector, spoolPath, isAllowed, recordRaw, store, enhance, onStored, log, limit = 200,
  itemTimeoutMs = 120_000, retryMs = 5_000, now = Date.now, mono = () => performance.now(), gate = create985WriteGate(mono) }: Monitor985IntakeOptions) {
  const spool = open985Spool(spoolPath, log);
  let lost: { id: string; at: number }[] = [];
  let started = false;
  let running: Promise<void> | null = null;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let flushFailures = 0;
  let flushedSome = false;
  let pumpAgain = false;
  /** Posts from the file written by this process: an older copy of the same post may be followed by a newer one. */
  const replayed = new Set<string>();

  /** IDs of stored posts that still need full text or translation. A row leaves only when that is done or given up. */
  const withPending = (action: () => void) => gate.run(() => {
    db.exec("create table if not exists x_985_pending(tweet_id text primary key,added_at integer not null,attempts integer not null default 0,next_at integer not null)");
    action();
  });

  function known(id: string) {
    if (spool.has(id)) return true;
    try {
      const seen = db.prepare("select 1 from sqlite_master where type='table' and name='x_985_raw_observations'").get()
        ? db.prepare("select 1 from x_985_raw_observations where tweet_id=?").get(id) : undefined;
      // Truth Social posts have no raw receipt; their first store is the first sight.
      return Boolean(seen ?? (id.startsWith("truth:") ? db.prepare("select 1 from x_feed where id=?").get(id) : undefined));
    } catch { return false; }
  }

  /** The copy to store, and whether it says anything the database does not have. */
  function compare(update: TwitterRealtimeUpdate) {
    const before = getXPipelineFeedItem(update.feedItem.id, db);
    const quoteId = update.feedItem.quotedTweet?.id;
    const quote = !quoteId ? null : before?.quotedTweet?.id === quoteId ? before.quotedTweet : getXPipelineQuotedTweet(quoteId, db);
    const incoming = markCutMonitor985Update(update, before, quote);
    const differs = (copy: { text: string; contentComplete?: boolean } | null | undefined, stored: { text: string } | null | undefined) =>
      Boolean(copy && copy.text !== stored?.text && !(stored && copy.contentComplete === false));
    return { incoming, isNews: !before || differs(incoming.feedItem, before) || differs(incoming.feedItem.quotedTweet, quote) };
  }

  /** Throws when the database refuses. */
  function write(update: TwitterRealtimeUpdate, channel: X985Channel, isNew: boolean) {
    const id = update.feedItem.id;
    const { incoming, isNews } = compare(update);
    // Before the post itself, so that a process killed in between does not forget it.
    if (isNew || isNews) {
      withPending(() => db.prepare(`insert into x_985_pending values(?,?,0,?) on conflict(tweet_id) do update set
        added_at=excluded.added_at,attempts=0,next_at=excluded.next_at`).run(id, now(), now()));
    }
    gate.run(() => store(incoming));
    detector.stored(channel, id, isNew);
    try { onStored?.(incoming); } catch { /* a status line, the post itself is stored */ }
  }

  function lose(id: string, reason: string) {
    if (!lost.some(post => post.id === id)) lost.push({ id, at: now() });
    log("monitor985_post_lost", { tweetId: id, reason });
  }
  for (let n = 0; n < spool.damaged(); n += 1) lose(`unreadable-${now()}-${n}`, "damaged_line");

  /** Synchronous. One bad event must not end the connection, so nothing here throws. */
  function receive(raw: unknown, channel: X985Channel): { accepted: boolean; reason?: string; id?: string; account?: string; eventType?: string } {
    const update = normalizeMonitor985Event(raw);
    const id = update?.feedItem.id ?? "";
    const isNew = id !== "" && !known(id);
    let failed = gate.blocked();
    if (!failed) try { gate.run(() => recordRaw(raw)); } catch (error) {
      failed = true;
      log("monitor985_receipt_failed", { tweetId: id, error: String(error) });
    }
    // What cannot be read as a post is a parse fault (recordRaw notes it), not an event.
    if (!update) return { accepted: false, reason: "not-normalized" };
    let followed = false;
    try { followed = isAllowed(update); } catch { /* counted as not followed */ }
    detector.received(channel, { id, isNew, followed });
    if (!followed) return { accepted: false, reason: `not-configured:${update.account}` };
    // An earlier copy still waits in the file: this one follows it, so the newer text wins.
    if (!failed && !spool.has(id)) {
      try {
        write(update, channel, isNew);
        pump();
        return { accepted: true, id, account: update.account, eventType: update.eventType };
      } catch (error) { log("monitor985_store_failed", { tweetId: id, error: String(error) }); }
    }
    // The page repeats posts every minute; one that is stored already loses nothing.
    if (!spool.has(id) && !isNew) {
      try {
        if (!compare(update).isNews) return { accepted: false, reason: "store-failed", id, account: update.account, eventType: update.eventType };
      } catch { /* not readable either: keep it */ }
    }
    if (!spool.add({ id, at: now(), channel, isNew, raw })) lose(id, "spool_full");
    scheduleFlush();
    return { accepted: false, reason: "store-failed", id, account: update.account, eventType: update.eventType };
  }

  /** Writes what the file holds, oldest first. */
  function flush(max = 200) {
    const done = new Set<Kept>(), stuck = new Set<string>();
    for (const entry of spool.entries()) {
      if (gate.blocked() || done.size >= max) break;
      if (stuck.has(entry.id)) continue;
      try {
        const update = normalizeMonitor985Event(entry.raw);
        // Another source or a later version of this program already has something newer.
        const stored = replayed.has(entry.id) ? undefined : db.prepare("select updated_at from x_feed where id=?").get(entry.id);
        if (update && isAllowed(update)) {
          gate.run(() => recordRaw(entry.raw));
          if (!stored || Date.parse(String(stored.updated_at)) <= entry.at) write(update, entry.channel, entry.isNew);
          replayed.add(entry.id);
        }
        done.add(entry);
      } catch (error) {
        stuck.add(entry.id);
        if (now() - entry.at > KEEP_MS) { lose(entry.id, "still_refused"); done.add(entry); }
        else if (flushFailures === 0) log("monitor985_store_failed", { tweetId: entry.id, error: String(error) });
      }
    }
    spool.remove(done);
    flushedSome = done.size > 0;
    // A locked database is a matter of seconds, a refusal may last.
    flushFailures = flushedSome || gate.blocked() ? 0 : flushFailures + 1;
    if (done.size) { log("monitor985_spool_written", { posts: done.size, left: spool.entries().length }); pump(); }
    if (!spool.entries().length) replayed.clear();
  }
  function scheduleFlush() {
    if (!started || flushTimer || !spool.entries().length) return;
    flushTimer = setTimeout(() => { flushTimer = undefined; flush(); scheduleFlush(); }, flushedSome ? 50 : Math.min(MINUTE, retryMs * 2 ** Math.min(flushFailures, 4)));
    flushedSome = false;
    flushTimer.unref?.();
  }

  const hasPending = () => Boolean(db.prepare("select 1 from sqlite_master where type='table' and name='x_985_pending'").get());
  async function process(id: string) {
    const task = db.prepare("select added_at,attempts from x_985_pending where tweet_id=?");
    const row = task.get(id);
    const item = getXPipelineFeedItem(id, db);
    let finished = true;
    if (item && isAllowed({ eventType: "", account: item.username, displayName: item.displayName, createdAt: item.createdAt, profileUrl: item.profileUrl, remark: "", feedItem: item })) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const late = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), itemTimeoutMs); timer.unref?.(); });
        const result = await Promise.race([enhance(item), late]);
        if (result === "timeout") log("monitor985_enhance_timeout", { tweetId: id });
        finished = result === true;
      } catch (error) {
        finished = false;
        gate.note(error);
        log("monitor985_enhance_failed", { tweetId: id, error: String(error) });
      } finally { clearTimeout(timer); }
    }
    // Locked: the ID stays as it is. A changed copy that arrived meanwhile has its own turn.
    if (gate.blocked() || !row || task.get(id)?.added_at !== row.added_at) return;
    if (!finished && now() - Number(row.added_at) > KEEP_MS) { finished = true; log("monitor985_enhance_given_up", { tweetId: id }); }
    withPending(() => {
      if (finished) db.prepare("delete from x_985_pending where tweet_id=?").run(id);
      else db.prepare("update x_985_pending set attempts=attempts+1,next_at=? where tweet_id=?").run(now() + Math.min(30 * MINUTE, MINUTE * 2 ** Math.min(Number(row.attempts), 5)), id);
    });
  }

  /** New posts first, newest on top; then those whose retry is due. */
  function next() {
    if (gate.blocked() || !hasPending()) return null;
    return db.prepare("select tweet_id from x_985_pending where next_at<=? or attempts=0 order by attempts>0,added_at desc,rowid desc limit 1").get(now())?.tweet_id as string | undefined ?? null;
  }
  function pump() {
    if (running) { pumpAgain = true; return; }
    if (!started) return;
    pumpAgain = false;
    clearTimeout(wake);
    running = (async () => {
      try {
        for (let id = next(); id; id = next()) {
          await process(id);
          // Lets the stream reader and timers run between items.
          await new Promise(resolve => setImmediate(resolve));
        }
      } catch (error) { log("monitor985_process_failed", { error: String(error) }); }
    })().finally(() => {
      running = null;
      if (pumpAgain) return pump();
      wake = setTimeout(pump, 10_000);
      wake.unref?.();
    });
  }

  function report() {
    const waiting = (() => {
      try {
        return hasPending() ? db.prepare("select count(*) as n,min(added_at) as oldest from x_985_pending where attempts=0").get() : undefined;
      } catch { return undefined; }
    })();
    detector.queue({ size: Number(waiting?.n ?? 0), limit, oldestAt: waiting?.oldest == null ? null : Number(waiting.oldest), unstored: spool.ids().size, lost });
    lost = [];
  }

  return {
    receive, report,
    /** Once the followed authors are known: goes on with what an earlier process left. */
    start() { started = true; flush(); scheduleFlush(); pump(); },
    /** Before the process ends: one more attempt; what stays is in the file, and what is not even there is counted. */
    close() {
      clearTimeout(flushTimer); clearTimeout(wake);
      // Before start() nobody is known to be followed yet, and every post would be dropped as not followed.
      if (started) flush(KEEP_LIMIT);
      started = false;
      for (const entry of spool.unsaved()) lose(entry.id, "not_saved_at_exit");
      report();
    },
    idle: async () => { while (running) await running; },
  };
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
    const id = normalizeMonitor985Event(raw)?.feedItem.id;
    if (!id) continue;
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
  detector: { connected: () => void; bytes: () => void; disconnected: (silent?: boolean) => void };
  parseBlock: (block: string) => { event: string; data: string };
  onState?: (state: "connected" | "heartbeat" | "disconnected") => void;
  silentMs?: number;
  maxFrame?: number;
  mono?: () => number;
};

/** Reads one connection until it ends, fails, or no byte came for `silentMs`. Never throws. */
export async function read985Stream({ open, onMessage, detector, parseBlock, onState = () => {}, silentMs = X_985_SILENT_MS, maxFrame = 1_000_000, mono = () => performance.now() }: StreamOptions) {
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
    // Ends a waiting read even if the body does not follow the request's signal. One listener per connection: racing every
    // read against a promise would leave one reaction behind per chunk.
    const cancel = () => { void reader.cancel().catch(() => {}); };
    controller.signal.addEventListener("abort", cancel, { once: true });
    if (controller.signal.aborted) cancel();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (silent) throw controller.signal.reason;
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
        if (buffer.length > maxFrame) throw new Error("frame_too_large");
      }
    } finally { controller.signal.removeEventListener("abort", cancel); cancel(); }
  } catch (cause) { error = silent ? "no_bytes" : String(cause); }
  finally {
    clearTimeout(timer);
    // Frees the socket when the response failed before its body was read.
    if (!controller.signal.aborted) controller.abort();
    detector.disconnected(silent);
    onState("disconnected");
  }
  return { error, silent, readyMs: readyMono === null ? 0 : mono() - readyMono };
}

/**
 * First retry waits the configured time, then doubles up to a minute. A connection that held for a minute starts over,
 * unless it was given up for silence: the minutes spent waiting for a byte are no sign that 985 works.
 */
export function next985Reconnect(attempt: number, { readyMs, silent }: { readyMs: number; silent: boolean }, baseMs: number, random = Math.random) {
  const current = readyMs >= 60_000 && !silent ? 0 : attempt;
  const delayMs = Math.max(baseMs, Math.min(60_000, baseMs * 2 ** Math.min(current, 10)));
  return { attempt: current + 1, delayMs: Math.round(delayMs * (1 + random() * 0.2)) };
}
