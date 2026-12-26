// PM #107 step 1: tells apart why 985 is silent. Written by the 985 worker, read by the health page, the watchdog and
// the owned reader. Holds IDs, times and counts only. Used when X_985_DETECT_ENABLED is on; the tables of the previous
// version are still written as before, so switching the flag off or rolling back needs no migration.
import type { DatabaseSync } from "node:sqlite";
import type { SystemHealthItem } from "./system-health.ts";
import { xSnowflakeCreatedAt } from "./monitor985.ts";

const MINUTE = 60_000;
/** No byte for this long means the connection is dead (same limit as the audit's "fresh heartbeat"). */
export const X_985_SILENT_MS = 3 * MINUTE;
/** An incident opens once the stream was down for this long in total within the last WINDOW_MS. */
export const X_985_DOWN_MS = 3 * MINUTE;
const WINDOW_MS = 10 * MINUTE;
/** An incident closes only after one connection stayed up this long. */
export const X_985_STEADY_MS = 10 * MINUTE;
const BACKLOG_MS = 3 * MINUTE;
const REST_FAILING_MS = 10 * MINUTE;
const CLOCK_SKEW_MS = MINUTE;
/** The worker saves its state every 15 s; older code running meanwhile only advances x_985_stream. */
const OUTDATED_MS = 90_000;
const MISS_WINDOW_MS = 60 * MINUTE;
const MISS_CHECK_GAP_MS = 45_000;
const UNSTORED_KEEP_MS = 6 * 60 * MINUTE;
const MAX_SEGMENTS = 150;
const MAX_IDS = 50;

export type X985Channel = "sse" | "rest";
export type X985State = "disconnected" | "no_data" | "local_backlog" | "suspected_miss" | "insufficient" | "normal";
type Incident = { sinceAt: number; kind: "disconnected" | "no_data"; downMs: number };
export type X985Stream = {
  /** Last time the worker saved this record. */
  at: number;
  lastByteAt: number | null;
  connectedSinceAt: number | null;
  downFromAt: number | null;
  /** Set when the connection was given up for silence: failed attempts since. It stays "no data" until a new one fails too. */
  silentTries: number | null;
  /** Finished down periods, only as far back as WINDOW_MS. */
  downs: [number, number][];
  incident: Incident | null;
  lastIncident: { sinceAt: number; endedAt: number } | null;
};
type ChannelStats = {
  lastEventAt: number | null; lastNewId: string | null; lastNewAt: number | null; newPosts: number;
  lastStoredId: string | null; lastStoredAt: number | null;
  lastOkAt: number | null; failingSinceAt: number | null;
};
export type X985Queue = {
  size: number; limit: number; oldestAt: number | null;
  overflows: number; overflowAt: number | null;
  /** Received from 985 but not in x_feed. */
  unstored: { id: string; at: number }[]; unstoredExtra: number;
};
type Miss = { id: string; author: string; checks: number; lastCheckAt: number };
export type X985Record = {
  stream: X985Stream | null; sse: ChannelStats; rest: ChannelStats; queue: X985Queue;
  misses: Miss[]; accountsFailedAt: number | null;
};
export type X985Verdict = {
  state: X985State;
  /** The stream is unavailable, including the ten minutes of observation after a reconnect. */
  active: boolean;
  recovering: boolean;
  sinceAt: number | null;
  /** Total time without a working stream during this incident. */
  downMs: number;
  reason: string | null;
};

const emptyChannel = (): ChannelStats => ({ lastEventAt: null, lastNewId: null, lastNewAt: null, newPosts: 0,
  lastStoredId: null, lastStoredAt: null, lastOkAt: null, failingSinceAt: null });
const emptyQueue = (): X985Queue => ({ size: 0, limit: 0, oldestAt: null, overflows: 0, overflowAt: null, unstored: [], unstoredExtra: 0 });

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** A damaged or missing entry counts as "not known", never as a fault. */
function readStream(value: unknown): X985Stream | null {
  const raw = object(value);
  const at = time(raw.at);
  if (at === null) return null;
  const incident = object(raw.incident);
  const last = object(raw.lastIncident);
  return {
    at, lastByteAt: time(raw.lastByteAt), connectedSinceAt: time(raw.connectedSinceAt), downFromAt: time(raw.downFromAt), silentTries: time(raw.silentTries),
    downs: (Array.isArray(raw.downs) ? raw.downs : []).filter((d): d is [number, number] =>
      Array.isArray(d) && time(d[0]) !== null && time(d[1]) !== null && d[1] >= d[0]).slice(-MAX_SEGMENTS),
    incident: time(incident.sinceAt) === null ? null : { sinceAt: Number(incident.sinceAt),
      kind: incident.kind === "no_data" ? "no_data" : "disconnected", downMs: Math.max(0, time(incident.downMs) ?? 0) },
    lastIncident: time(last.sinceAt) === null || time(last.endedAt) === null ? null
      : { sinceAt: Number(last.sinceAt), endedAt: Number(last.endedAt) },
  };
}
function readChannel(value: unknown): ChannelStats {
  const raw = object(value);
  const id = (v: unknown) => typeof v === "string" ? v : null;
  return { lastEventAt: time(raw.lastEventAt), lastNewId: id(raw.lastNewId), lastNewAt: time(raw.lastNewAt), newPosts: time(raw.newPosts) ?? 0,
    lastStoredId: id(raw.lastStoredId), lastStoredAt: time(raw.lastStoredAt), lastOkAt: time(raw.lastOkAt), failingSinceAt: time(raw.failingSinceAt) };
}
function readQueue(value: unknown): X985Queue {
  const raw = object(value);
  return { size: time(raw.size) ?? 0, limit: time(raw.limit) ?? 0, oldestAt: time(raw.oldestAt), overflows: time(raw.overflows) ?? 0,
    overflowAt: time(raw.overflowAt), unstoredExtra: time(raw.unstoredExtra) ?? 0,
    unstored: (Array.isArray(raw.unstored) ? raw.unstored : []).filter(v => typeof object(v).id === "string" && time(object(v).at) !== null)
      .map(v => ({ id: String(v.id), at: Number(v.at) })).slice(0, MAX_IDS) };
}

export function read985Record(db: DatabaseSync): X985Record {
  const values = new Map<string, unknown>();
  if (tableExists(db, "x_985_detect")) {
    for (const row of db.prepare("select key,value_json from x_985_detect").all()) {
      try { values.set(String(row.key), JSON.parse(String(row.value_json))); } catch { /* unknown, see readStream */ }
    }
  }
  const misses = values.get("misses");
  return { stream: readStream(values.get("stream")), sse: readChannel(values.get("sse")), rest: readChannel(values.get("rest")),
    queue: readQueue(values.get("queue")), accountsFailedAt: time(object(values.get("accounts")).failedAt),
    misses: (Array.isArray(misses) ? misses : []).filter(m => typeof m?.id === "string" && typeof m?.author === "string")
      .map(m => ({ id: m.id, author: m.author, checks: time(m.checks) ?? 0, lastCheckAt: time(m.lastCheckAt) ?? 0 })) };
}

/** What the previous version's tables say, for the time an older worker ran in between. */
function legacyStream(db: DatabaseSync) {
  const stream = tableExists(db, "x_985_stream") ? db.prepare("select connected_since_at,last_activity_at from x_985_stream where id=1").get() : undefined;
  const control = tableExists(db, "x_985_failover_control") ? db.prepare("select unavailable_since_at from x_985_failover_control where id=1").get() : undefined;
  const at = (value: unknown) => { const ms = Date.parse(String(value ?? "")); return Number.isFinite(ms) ? ms : null; };
  return { activity: at(stream?.last_activity_at), unavailableSince: at(control?.unavailable_since_at) };
}
function outdated(stream: X985Stream, activity: number | null, nowMs: number) {
  return activity !== null && activity <= nowMs + CLOCK_SKEW_MS && activity > stream.at + OUTDATED_MS;
}

/** The down period still running at nowMs, if any. */
function openDown(s: X985Stream, nowMs: number): [number, number] | null {
  if (s.connectedSinceAt === null) return [Math.min(nowMs, s.downFromAt ?? s.lastByteAt ?? s.at), nowMs];
  const last = Math.min(nowMs, s.lastByteAt ?? s.connectedSinceAt);
  return nowMs - last >= X_985_SILENT_MS ? [last, nowMs] : null;
}

type StreamVerdict = { incident: Incident | null; recovering: boolean; reason: string | null };
export function judge985Stream(stream: X985Stream, nowMs: number): StreamVerdict {
  const open = openDown(stream, nowMs);
  const kind = stream.connectedSinceAt === null && !(stream.silentTries !== null && stream.silentTries < 2) ? "disconnected" as const : "no_data" as const;
  const reason = open ? nowMs - stream.at >= X_985_SILENT_MS ? "worker_silent" : kind === "no_data" ? "no_bytes" : "not_connected" : null;
  const openMs = open ? open[1] - open[0] : 0;
  if (stream.incident) {
    const { sinceAt, kind: lastKind, downMs } = stream.incident;
    if (!open && nowMs - Math.min(nowMs, stream.connectedSinceAt!) >= X_985_STEADY_MS) return { incident: null, recovering: false, reason: null };
    return { incident: { sinceAt: Math.min(nowMs, sinceAt), kind: open ? kind : lastKind, downMs: downMs + openMs }, recovering: !open, reason };
  }
  const from = nowMs - WINDOW_MS;
  const recent = [...stream.downs, ...(open ? [open] : [])].map(([a, b]) => [Math.min(a, nowMs), Math.min(b, nowMs)] as const).filter(d => d[1] > from);
  const total = recent.reduce((sum, [a, b]) => sum + b - Math.max(a, from), 0);
  if (total < X_985_DOWN_MS) return { incident: null, recovering: false, reason };
  return { incident: { sinceAt: recent[0][0], kind, downMs: recent.reduce((sum, [a, b]) => sum + b - a, 0) }, recovering: !open, reason };
}

export function suspected985Misses(record: X985Record) {
  return record.misses.filter(miss => miss.checks >= 2);
}

export function judge985(record: X985Record, nowMs: number, activity: number | null = null): X985Verdict {
  const none = { active: false, recovering: false, sinceAt: null, downMs: 0 };
  const { stream, queue, rest } = record;
  if (!stream) return { ...none, state: "insufficient", reason: "no_record" };
  if (outdated(stream, activity, nowMs)) return { ...none, state: "insufficient", reason: "outdated_record" };
  const { incident, recovering, reason } = judge985Stream(stream, nowMs);
  if (incident) return { state: incident.kind, active: true, recovering, sinceAt: incident.sinceAt, downMs: incident.downMs, reason };
  // The clock was set back: until the worker writes again the ages mean nothing.
  if (Math.max(stream.at, stream.lastByteAt ?? 0) > nowMs + CLOCK_SKEW_MS) return { ...none, state: "insufficient", reason: "clock" };
  const recent = (at: number | null, ms: number) => at !== null && at <= nowMs + CLOCK_SKEW_MS && nowMs - at < ms;
  if (queue.unstored.length) return { ...none, state: "local_backlog", reason: "store_failed" };
  if (recent(queue.overflowAt, WINDOW_MS)) return { ...none, state: "local_backlog", reason: "queue_full" };
  if (queue.oldestAt !== null && nowMs - queue.oldestAt >= BACKLOG_MS) return { ...none, state: "local_backlog", reason: "slow" };
  if (suspected985Misses(record).length) return { ...none, state: "suspected_miss", reason: null };
  if (record.accountsFailedAt !== null) return { ...none, state: "insufficient", reason: "accounts" };
  if (rest.failingSinceAt !== null && nowMs - rest.failingSinceAt >= REST_FAILING_MS) return { ...none, state: "insufficient", reason: "rest_failing" };
  if (reason) return { ...none, state: "insufficient", reason };
  return { ...none, state: "normal", reason: null };
}

export function get985Detection(db: DatabaseSync, nowMs: number) {
  const record = read985Record(db);
  return { record, verdict: judge985(record, nowMs, legacyStream(db).activity) };
}

type DetectorOptions = {
  now?: () => number;
  /** Monotonic milliseconds: gaps between bytes must not depend on clock changes. */
  mono?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

/** Worker side. Recording must never break collection, so failed writes are only logged. */
export function create985Detector(db: DatabaseSync, { now = Date.now, mono = () => performance.now(), log = () => {} }: DetectorOptions = {}) {
  let lastByteMono: number | null = null;
  let savedMono = -Infinity;
  let loggedMono = -Infinity;
  let lockedUntil = -Infinity;
  const safely = (action: () => void) => {
    // A locked database makes every write wait; skipping a few seconds of records keeps the stream reading.
    const started = mono();
    if (started < lockedUntil) return;
    try { action(); } catch (error) {
      if (mono() - started >= 1_000) lockedUntil = mono() + 5_000;
      if (mono() - loggedMono >= MINUTE) { loggedMono = mono(); log("monitor985_detect_write_failed", { error: String(error) }); }
    }
  };
  let record: X985Record = { stream: null, sse: emptyChannel(), rest: emptyChannel(), queue: emptyQueue(), misses: [], accountsFailedAt: null };
  let legacy: ReturnType<typeof legacyStream> = { activity: null, unavailableSince: null };
  safely(() => {
    db.exec("create table if not exists x_985_detect(key text primary key,value_json text not null,updated_at text not null)");
    record = read985Record(db);
    legacy = legacyStream(db);
  });
  const save = (key: string, value: unknown) => safely(() => {
    db.prepare("insert into x_985_detect values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(key, JSON.stringify(value), new Date(now()).toISOString());
  });

  const boot = now();
  let stream: X985Stream;
  if (!record.stream || outdated(record.stream, legacy.activity, boot)) {
    // First run, or an older version ran in between: continue from what that version recorded.
    const since = Math.min(boot, legacy.unavailableSince ?? legacy.activity ?? boot);
    stream = { at: boot, lastByteAt: legacy.activity === null ? null : Math.min(boot, legacy.activity), connectedSinceAt: null,
      downFromAt: since, silentTries: null, downs: [], incident: null, lastIncident: null };
  } else stream = record.stream;
  record.stream = stream;

  let clock = { at: boot, mono: mono() };
  /** Keeps durations true when the system clock is set: stored times move with it. Anything still ahead becomes now. */
  function normalize(at: number) {
    const elapsed = mono() - clock.mono;
    const shift = at - clock.at - elapsed;
    clock = { at, mono: clock.mono + elapsed };
    if (Math.abs(shift) >= 5_000) {
      log("monitor985_clock_changed", { shiftMs: Math.round(shift) });
      const move = (value: number | null) => value === null ? null : value + shift;
      stream.lastByteAt = move(stream.lastByteAt); stream.connectedSinceAt = move(stream.connectedSinceAt); stream.downFromAt = move(stream.downFromAt);
      stream.downs = stream.downs.map(([a, b]) => [a + shift, b + shift]);
      if (stream.incident) stream.incident.sinceAt += shift;
    }
    const past = (value: number | null) => value === null ? null : Math.min(value, at);
    stream.lastByteAt = past(stream.lastByteAt); stream.connectedSinceAt = past(stream.connectedSinceAt); stream.downFromAt = past(stream.downFromAt);
    stream.downs = stream.downs.map(([a, b]) => [Math.min(a, at), Math.min(b, at)] as [number, number]).filter(d => d[1] > at - WINDOW_MS).slice(-MAX_SEGMENTS);
    if (stream.incident) stream.incident.sinceAt = Math.min(stream.incident.sinceAt, at);
  }
  function evaluate(at: number) {
    const { incident } = judge985Stream(stream, at);
    if (incident && !stream.incident) {
      // The running part is added again on every reading, so only finished parts are stored.
      const open = openDown(stream, at);
      stream.incident = { ...incident, downMs: incident.downMs - (open ? open[1] - open[0] : 0) };
      log("monitor985_incident_started", { kind: incident.kind, since: new Date(incident.sinceAt).toISOString() });
    } else if (incident && stream.incident) stream.incident.kind = incident.kind;
    else if (!incident && stream.incident) {
      stream.lastIncident = { sinceAt: stream.incident.sinceAt, endedAt: at };
      log("monitor985_incident_ended", { since: new Date(stream.incident.sinceAt).toISOString(), downMs: stream.incident.downMs });
      stream.incident = null; stream.downs = [];
    }
  }
  function saveStream(at: number) {
    stream.at = at; savedMono = mono();
    save("stream", stream);
  }
  function endDown(from: number, at: number) {
    if (stream.incident) stream.incident.downMs += at - from;
    else stream.downs.push([from, at]);
  }
  function disconnected() {
    const at = now(); normalize(at);
    if (stream.connectedSinceAt !== null) {
      // The last byte is the last proof that the stream worked, also when the process was killed.
      stream.downFromAt = Math.max(stream.connectedSinceAt, stream.lastByteAt ?? stream.connectedSinceAt);
      stream.connectedSinceAt = null;
      stream.silentTries = lastByteMono !== null && mono() - lastByteMono >= X_985_SILENT_MS - 1_000 ? 0 : null;
    } else if (stream.silentTries !== null) stream.silentTries += 1;
    stream.downFromAt ??= at;
    evaluate(at); saveStream(at);
  }
  function connected() {
    const at = now(); normalize(at);
    evaluate(at);
    if (stream.connectedSinceAt === null) endDown(stream.downFromAt ?? at, at);
    stream.downFromAt = null; stream.silentTries = null; stream.connectedSinceAt = at; stream.lastByteAt = at; lastByteMono = mono();
    saveStream(at);
  }
  function bytes() {
    const at = now(); const at2 = mono(); normalize(at);
    if (stream.connectedSinceAt !== null && lastByteMono !== null && at2 - lastByteMono >= X_985_SILENT_MS) {
      const from = Math.max(at - (at2 - lastByteMono), Math.min(at, stream.lastByteAt ?? at));
      endDown(from, at); stream.connectedSinceAt = at;
    }
    stream.lastByteAt = at; lastByteMono = at2;
    if (at2 - savedMono >= 5_000) { evaluate(at); saveStream(at); }
  }
  /** A receipt from 985. `isNew` is true only for the first time this ID is seen from 985. */
  function received(channel: X985Channel, event: { id: string; isNew: boolean; followed: boolean }) {
    if (!event.isNew) return;
    const stats = record[channel];
    stats.lastEventAt = now();
    if (event.followed) { stats.lastNewId = event.id; stats.lastNewAt = now(); stats.newPosts += 1; }
    save(channel, stats);
  }
  function stored(channel: X985Channel, id: string, isNew: boolean) {
    if (!isNew) return;
    record[channel].lastStoredId = id; record[channel].lastStoredAt = now();
    save(channel, record[channel]);
  }
  function restFailed() {
    record.rest.failingSinceAt = Math.min(now(), record.rest.failingSinceAt ?? now());
    save("rest", record.rest);
  }
  /** `ids` and `oldestMs` describe the page 985 just returned: only posts newer than its oldest entry can be missing from it. */
  function restOk(ids: ReadonlySet<string>, oldestMs: number | null) {
    const at = now();
    record.rest.lastOkAt = at; record.rest.failingSinceAt = null;
    save("rest", record.rest);
    safely(() => {
      const before = new Map(record.misses.map(miss => [miss.id, miss]));
      record.misses = missCandidates(db, at).map(({ id, author, createdMs }) => {
        const miss = before.get(id) ?? { id, author, checks: 0, lastCheckAt: 0 };
        const lastCheckAt = Math.min(miss.lastCheckAt, at);
        if (oldestMs === null || createdMs < oldestMs || ids.has(id) || at - lastCheckAt < MISS_CHECK_GAP_MS) return { ...miss, lastCheckAt };
        if (miss.checks === 1) log("monitor985_suspected_miss", { tweetId: id, author });
        return { ...miss, checks: miss.checks + 1, lastCheckAt: at };
      });
    });
    save("misses", record.misses);
  }
  function accounts(ok: boolean) {
    if (ok === (record.accountsFailedAt === null)) return;
    record.accountsFailedAt = ok ? null : now();
    save("accounts", { failedAt: record.accountsFailedAt });
  }
  /** `waiting` are the queue's own items that are not in x_feed yet; IDs left by an earlier process are kept until x_feed has them. */
  function queue(snapshot: Omit<X985Queue, "unstored" | "unstoredExtra"> & { waiting: { id: string; at: number }[] }) {
    const at = now();
    const { waiting, ...rest } = snapshot;
    const known = new Map([...record.queue.unstored, ...waiting].map(item => [item.id, item]));
    safely(() => {
      if (known.size && tableExists(db, "x_feed")) {
        const inFeed = db.prepare("select 1 from x_feed where id=?");
        const unfollowed = tableExists(db, "x_985_raw_observations") && tableExists(db, "x_accounts")
          ? db.prepare("select 1 from x_985_raw_observations r join x_accounts a on a.username_key=r.username_key and a.enabled=0 where r.tweet_id=?") : null;
        for (const id of [...known.keys()]) if (inFeed.get(id) || unfollowed?.get(id)) known.delete(id);
      }
    });
    for (const [id, item] of known) if (at - item.at > UNSTORED_KEEP_MS) {
      known.delete(id); log("monitor985_unstored_given_up", { tweetId: id });
    }
    const all = [...known.values()];
    record.queue = { ...rest, unstored: all.slice(0, MAX_IDS), unstoredExtra: Math.max(0, all.length - MAX_IDS) };
    save("queue", record.queue);
  }
  function tick() {
    const at = now(); normalize(at); evaluate(at); saveStream(at);
  }
  // A process that was killed left "connected" behind.
  disconnected();
  return { connected, disconnected, bytes, received, stored, restOk, restFailed, accounts, queue, tick, record: () => record };
}
export type X985Detector = ReturnType<typeof create985Detector>;

/** Posts another source has, by authors 985 is known to watch, that 985 never delivered. */
function missCandidates(db: DatabaseSync, nowMs: number) {
  if (!["x_feed", "x_feed_observations", "x_985_author_monitoring", "x_985_raw_observations", "x_985_promotions"].every(name => tableExists(db, name))) return [];
  // Rows of the last hour are the newest ones; the rowid bound keeps this from scanning the whole table every minute.
  return db.prepare(`select o.tweet_id as id, m.username_key as author, m.monitored_since_at as since from x_feed_observations o
    join x_985_author_monitoring m on m.username_key=lower(o.author_username) and m.monitored_since_at is not null
    join x_feed f on f.id=o.tweet_id
    where o.rowid > (select max(rowid) from x_feed_observations)-2000 and o.source in ('owned-reader','owned-reader-la') and o.first_seen_at>=?
      and f.event_type in ('NEW_TWEET','NEW_TWEET_QUOTE')
      and not exists (select 1 from x_985_raw_observations r where r.tweet_id=o.tweet_id)
      and not exists (select 1 from x_feed_observations s where s.tweet_id=o.tweet_id and s.source='monitor985')
      and not exists (select 1 from x_985_promotions p where p.username_key=m.username_key)
    group by o.tweet_id order by o.rowid desc`).all(new Date(nowMs - MISS_WINDOW_MS).toISOString())
    .map(row => ({ id: String(row.id), author: String(row.author), since: Date.parse(String(row.since)), createdMs: Date.parse(xSnowflakeCreatedAt(String(row.id)) ?? "") }))
    .filter(row => row.createdMs >= row.since && row.createdMs <= nowMs - 3 * MINUTE).slice(0, MAX_IDS);
}

const minutes = (ms: number) => Math.max(0, Math.floor(ms / MINUTE));
const ago = (at: number | null, nowMs: number) => at === null ? "无记录" : `${minutes(nowMs - at)} 分钟前`;
const iso = (at: number | null) => at === null ? null : new Date(at).toISOString();

export const X_985_STATE_LABELS: Record<X985State, string> = {
  disconnected: "连接断开", no_data: "连着但无数据", local_backlog: "收到了但本地没处理完",
  suspected_miss: "疑似漏收", insufficient: "证据不足", normal: "正常",
};
const INSUFFICIENT: Record<string, string> = {
  no_record: "采集进程还没有上报", outdated_record: "采集进程没有上报新状态（可能是旧版本在运行）", clock: "系统时间有变动，等下一次上报",
  accounts: "关注名单读取失败，沿用上次的名单", rest_failing: "定时补查持续失败，无法核对有没有漏收", not_connected: "正在连接", no_bytes: "正在确认",
  worker_silent: "采集进程没有上报",
};

/**
 * `mutedBy`: another check already reports the cause (the service is down, or every source is down). The page still
 * shows this item, only its own notification waits.
 */
export function summarize985(record: X985Record, verdict: X985Verdict, nowMs: number, mutedBy: string | null = null): SystemHealthItem {
  const { stream, sse, rest, queue } = record;
  const lastNewAt = Math.max(sse.lastNewAt ?? 0, rest.lastNewAt ?? 0) || null;
  const lastNewId = (sse.lastNewAt ?? 0) >= (rest.lastNewAt ?? 0) ? sse.lastNewId : rest.lastNewId;
  const restNote = rest.lastOkAt !== null && nowMs - rest.lastOkAt < 3 * MINUTE ? "定时补查仍可用"
    : `定时补查也没有成功（上次 ${ago(rest.lastOkAt, nowMs)}）`;
  const down = verdict.sinceAt === null ? 0 : minutes(nowMs - verdict.sinceAt);
  const misses = suspected985Misses(record);
  const missAuthors = new Set(misses.map(miss => miss.author));
  let status: SystemHealthItem["status"] = "ok";
  let detail = "";
  const meta: NonNullable<SystemHealthItem["meta"]> = { state: verdict.state,
    since: iso(verdict.sinceAt), lastByteAt: iso(stream?.lastByteAt ?? null), lastEventAt: iso(Math.max(sse.lastEventAt ?? 0, rest.lastEventAt ?? 0) || null),
    lastNewId, sseNewPosts: sse.newPosts, restNewPosts: rest.newPosts, lastStoredAt: iso(Math.max(sse.lastStoredAt ?? 0, rest.lastStoredAt ?? 0) || null),
    lastRestOkAt: iso(rest.lastOkAt), queueSize: queue.size, queueOldestAt: iso(queue.oldestAt), unstored: queue.unstored.length + queue.unstoredExtra, suspectedMisses: misses.length,
  };
  let mute = mutedBy !== null;
  if (verdict.active) {
    status = verdict.recovering ? "warning" : "error";
    detail = verdict.recovering ? `${down} 分钟前开始${verdict.state === "no_data" ? "没有数据" : "断开"}，已重连，稳定满 10 分钟才算恢复`
      : verdict.state === "no_data" ? `连着但 ${down} 分钟没有数据 · ${verdict.reason === "worker_silent" ? "采集进程也没有上报" : restNote}`
      : `已断开 ${down} 分钟 · ${verdict.reason === "worker_silent" ? "采集进程也没有上报" : restNote}`;
    // Counted from the outage, not from when the watchdog first looked; reported once, without daily reminders.
    meta.impactMs = verdict.downMs; meta.notifyOnce = true;
  } else if (verdict.state === "local_backlog") {
    const unstored = queue.unstored.length + queue.unstoredExtra;
    status = verdict.reason === "slow" ? "warning" : "error";
    detail = verdict.reason === "store_failed" ? `${unstored} 条已收到但没写进数据库，正在重试`
      : verdict.reason === "queue_full" ? `处理队列满过（上限 ${queue.limit}），原文已入库，翻译稍后补`
      : `${queue.size} 条在等翻译或补全文，最早 ${ago(queue.oldestAt, nowMs)}，原文已入库`;
    // The posts are visible, only their translation is late.
    if (verdict.reason === "slow") mute = true;
  } else if (verdict.state === "suspected_miss") {
    // One late post is shown but is not a source failure.
    status = missAuthors.size > 1 ? "warning" : "ok";
    detail = `疑似漏收 ${misses.length} 条（${[...missAuthors].slice(0, 3).map(name => `@${name}`).join("、")}），其他来源已看到，985 补查两次没有`;
  } else if (verdict.state === "insufficient") {
    status = verdict.reason === "accounts" || verdict.reason === "rest_failing" ? "warning" : "unknown";
    detail = `证据不足：${INSUFFICIENT[verdict.reason ?? ""] ?? "等待下一次上报"}`;
  } else {
    detail = `连接正常 · 关注作者最近新帖 ${ago(lastNewAt, nowMs)}`;
    // The ten steady minutes already passed before the incident closed.
    const ended = stream?.lastIncident?.endedAt;
    if (ended !== undefined && ended <= nowMs && nowMs - ended < 10 * MINUTE && stream!.connectedSinceAt !== null) meta.steadyMs = nowMs - stream!.connectedSinceAt;
  }
  if (mute && status !== "ok") { meta.pushMuted = true; if (mutedBy) detail += ` · ${mutedBy}`; }
  return { id: "x-985", label: "X 985 实时源", status, detail: status === "ok" && verdict.state === "normal" ? detail : `${X_985_STATE_LABELS[verdict.state]}：${detail.replace(/^证据不足：/, "")}`,
    updatedAt: iso(stream ? Math.min(stream.at, nowMs) : null), stale: false, meta };
}
