// PM #107 step 1: tells apart why 985 is silent. Written by the 985 worker, read by the health page, the watchdog and
// the owned reader. Holds IDs, times and counts only. Used when X_985_DETECT_ENABLED is on; the tables of the previous
// version are still written as before, so switching the flag off or rolling back needs no migration.
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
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
const REST_FRESH_MS = 3 * MINUTE;
const LOST_SHOWN_MS = 24 * 60 * MINUTE;
const MAX_SEGMENTS = 150;
const MAX_IDS = 50;
const MAX_LOST_IDS = 2_000;

export type X985Channel = "sse" | "rest";
export type X985State = "disconnected" | "no_data" | "local_backlog" | "suspected_miss" | "insufficient" | "normal";
/** `id` names this one outage for good, also when a clock change moves `sinceAt`. */
type Incident = { id: string; sinceAt: number; kind: "disconnected" | "no_data"; downMs: number };
/** Time since the machine started: unlike the wall clock nobody sets it, and every process reads the same one. */
export type HostClock = { boot: string; ms: number };
export type X985Stream = {
  /** Last time the worker saved this record. */
  at: number;
  /** The same moment on the host clock. */
  host: HostClock | null;
  lastByteAt: number | null;
  connectedSinceAt: number | null;
  downFromAt: number | null;
  /** Set when the connection was given up for silence: failed attempts since. It stays "no data" until a new one fails too. */
  silentTries: number | null;
  /** Finished down periods, only as far back as WINDOW_MS. */
  downs: [number, number][];
  incident: Incident | null;
  lastIncident: { id: string; endedAt: number } | null;
};
type ChannelStats = {
  lastEventAt: number | null; lastNewId: string | null; lastNewAt: number | null; newPosts: number;
  lastStoredId: string | null; lastStoredAt: number | null;
  lastOkAt: number | null; failingSinceAt: number | null;
};
export type X985Queue = {
  /** Posts waiting for full text or translation. They are stored already. */
  size: number; limit: number; oldestAt: number | null;
  /** Posts that could not be written to the database: kept in the worker's file and written later. */
  unstored: number;
  /** Posts that could not be kept either. */
  lost: { id: string; at: number }[]; lostExtra: number;
  /** Start of the time in which something was unstored or lost. */
  failedSinceAt: number | null;
};
type Miss = { id: string; checks: number; lastCheckAt: number };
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
  /** The outage, or the storage failure, this verdict is about. */
  incidentId: string | null;
};

const emptyChannel = (): ChannelStats => ({ lastEventAt: null, lastNewId: null, lastNewAt: null, newPosts: 0,
  lastStoredId: null, lastStoredAt: null, lastOkAt: null, failingSinceAt: null });
const emptyQueue = (): X985Queue => ({ size: 0, limit: 0, oldestAt: null, unstored: 0, lost: [], lostExtra: 0, failedSinceAt: null });

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const incidentId = (id: unknown, sinceAt: number) => typeof id === "string" ? id : `out-${new Date(sinceAt).toISOString()}`;

/** A damaged or missing entry counts as "not known", never as a fault. */
function readStream(value: unknown): X985Stream | null {
  const raw = object(value);
  const at = time(raw.at);
  if (at === null) return null;
  const incident = object(raw.incident);
  const last = object(raw.lastIncident);
  const host = object(raw.host);
  return {
    at, host: typeof host.boot === "string" && time(host.ms) !== null ? { boot: host.boot, ms: Number(host.ms) } : null, lastByteAt: time(raw.lastByteAt), connectedSinceAt: time(raw.connectedSinceAt), downFromAt: time(raw.downFromAt), silentTries: time(raw.silentTries),
    downs: (Array.isArray(raw.downs) ? raw.downs : []).filter((d): d is [number, number] =>
      Array.isArray(d) && time(d[0]) !== null && time(d[1]) !== null && d[1] >= d[0]).slice(-MAX_SEGMENTS),
    incident: time(incident.sinceAt) === null ? null : { id: incidentId(incident.id, Number(incident.sinceAt)), sinceAt: Number(incident.sinceAt),
      kind: incident.kind === "no_data" ? "no_data" : "disconnected", downMs: Math.max(0, time(incident.downMs) ?? 0) },
    lastIncident: typeof last.id !== "string" || time(last.endedAt) === null ? null
      : { id: last.id, endedAt: Number(last.endedAt) },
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
  return { size: time(raw.size) ?? 0, limit: time(raw.limit) ?? 0, oldestAt: time(raw.oldestAt),
    unstored: time(raw.unstored) ?? 0, failedSinceAt: time(raw.failedSinceAt), lostExtra: time(raw.lostExtra) ?? 0,
    lost: (Array.isArray(raw.lost) ? raw.lost : []).filter(v => typeof object(v).id === "string" && time(object(v).at) !== null)
      .map(v => ({ id: String(v.id), at: Number(v.at) })) };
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
    misses: (Array.isArray(misses) ? misses : []).filter(m => typeof m?.id === "string")
      .map(m => ({ id: m.id, checks: time(m.checks) ?? 0, lastCheckAt: time(m.lastCheckAt) ?? 0 })) };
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

/**
 * "Now" on the clock the record was written with. The wall clock may have been set since the worker's last save; the host
 * clock was not, so a jump looks like the seconds that really passed and a killed worker still like a killed one.
 */
export function recordNow(stream: X985Stream | null, nowMs: number, host: HostClock | null) {
  return stream?.host && host && host.boot === stream.host.boot && host.ms >= stream.host.ms ? stream.at + (host.ms - stream.host.ms) : nowMs;
}

let bootId: string | null | undefined;
export function hostClock(): HostClock | null {
  try { bootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { bootId = null; }
  return bootId ? { boot: bootId, ms: Math.round(uptime() * 1000) } : null;
}

/** Until when an open connection is known to have worked: silence counts from the last byte, a killed worker from its last save. */
function lastProof(s: X985Stream) {
  const byte = s.lastByteAt ?? s.connectedSinceAt ?? s.at;
  return s.at - byte >= X_985_SILENT_MS ? byte : Math.max(byte, s.at);
}

/** The down period still running at nowMs, if any. */
function openDown(s: X985Stream, nowMs: number): [number, number] | null {
  if (s.connectedSinceAt === null) return [Math.min(nowMs, s.downFromAt ?? s.lastByteAt ?? s.at), nowMs];
  if (nowMs - s.at >= OUTDATED_MS) return [lastProof(s), nowMs];
  const last = Math.min(nowMs, s.lastByteAt ?? s.connectedSinceAt);
  return nowMs - last >= X_985_SILENT_MS ? [last, nowMs] : null;
}

type StreamVerdict = { incident: Incident | null; recovering: boolean; reason: string | null };
export function judge985Stream(stream: X985Stream, nowMs: number): StreamVerdict {
  const open = openDown(stream, nowMs);
  const kind = stream.connectedSinceAt === null && !(stream.silentTries !== null && stream.silentTries < 2) ? "disconnected" as const : "no_data" as const;
  const reason = open ? nowMs - stream.at >= OUTDATED_MS ? "worker_silent" : kind === "no_data" ? "no_bytes" : "not_connected" : null;
  const openMs = open ? open[1] - open[0] : 0;
  if (stream.incident) {
    const { id, sinceAt, kind: lastKind, downMs } = stream.incident;
    if (!open && nowMs - Math.min(nowMs, stream.connectedSinceAt!) >= X_985_STEADY_MS) return { incident: null, recovering: false, reason: null };
    return { incident: { id, sinceAt: Math.min(nowMs, sinceAt), kind: open ? kind : lastKind, downMs: downMs + openMs }, recovering: !open, reason };
  }
  const from = nowMs - WINDOW_MS;
  const recent = [...stream.downs, ...(open ? [open] : [])].map(([a, b]) => [Math.min(a, nowMs), Math.min(b, nowMs)] as const).filter(d => d[1] > from);
  const total = recent.reduce((sum, [a, b]) => sum + b - Math.max(a, from), 0);
  if (total < X_985_DOWN_MS) return { incident: null, recovering: false, reason };
  return { incident: { id: incidentId(null, recent[0][0]), sinceAt: recent[0][0], kind, downMs: recent.reduce((sum, [a, b]) => sum + b - a, 0) }, recovering: !open, reason };
}

export function suspected985Misses(record: X985Record) {
  return record.misses.filter(miss => miss.checks >= 2);
}
const restFresh = (record: X985Record, nowMs: number) => record.rest.lastOkAt !== null && nowMs - record.rest.lastOkAt < REST_FRESH_MS;

export function judge985(record: X985Record, nowMs: number, activity: number | null = null): X985Verdict {
  const none = { active: false, recovering: false, sinceAt: null, downMs: 0, incidentId: null };
  const { stream, queue, rest } = record;
  if (!stream) return { ...none, state: "insufficient", reason: "no_record" };
  if (outdated(stream, activity, nowMs)) return { ...none, state: "insufficient", reason: "outdated_record" };
  const { incident, recovering, reason } = judge985Stream(stream, nowMs);
  if (incident) return { state: incident.kind, active: true, recovering, sinceAt: incident.sinceAt, downMs: incident.downMs, reason, incidentId: incident.id };
  // The clock was set back: until the worker writes again the ages mean nothing.
  if (Math.max(stream.at, stream.lastByteAt ?? 0) > nowMs + CLOCK_SKEW_MS) return { ...none, state: "insufficient", reason: "clock" };
  const storeSince = queue.failedSinceAt;
  if (storeSince !== null) return { ...none, state: "local_backlog", reason: queue.lost.length ? "lost" : "store_failed", sinceAt: storeSince, incidentId: storeIncident(storeSince) };
  if (queue.limit > 0 && queue.size >= queue.limit) return { ...none, state: "local_backlog", reason: "queue_full" };
  if (queue.oldestAt !== null && nowMs - queue.oldestAt >= BACKLOG_MS) return { ...none, state: "local_backlog", reason: "slow" };
  if (record.accountsFailedAt !== null) return { ...none, state: "insufficient", reason: "accounts" };
  if (rest.failingSinceAt !== null && nowMs - rest.failingSinceAt >= REST_FAILING_MS) return { ...none, state: "insufficient", reason: "rest_failing" };
  if (reason) return { ...none, state: "insufficient", reason };
  if (suspected985Misses(record).length) return { ...none, state: "suspected_miss", reason: null };
  return { ...none, state: "normal", reason: null };
}
const storeIncident = (sinceAt: number) => `store-${new Date(sinceAt).toISOString()}`;

/** `nowMs` in the result is the time to compare the record's times with. */
export function get985Detection(db: DatabaseSync, wallMs: number, host: HostClock | null = hostClock()) {
  const record = read985Record(db);
  const nowMs = recordNow(record.stream, wallMs, host);
  record.misses = restFresh(record, nowMs) ? currentMisses(db, record.misses, nowMs) : [];
  return { record, verdict: judge985(record, nowMs, legacyStream(db).activity), nowMs };
}

/** Whether 985 delivers posts right now. Observing a reconnected stream for ten minutes is not an outage. */
export function available985(record: X985Record, verdict: X985Verdict, nowMs: number) {
  const { stream } = record;
  // During an outage "ready" alone proves nothing: a byte must have followed it.
  const sse = !verdict.active || (verdict.recovering && (stream?.lastByteAt ?? 0) - (stream?.connectedSinceAt ?? Infinity) >= 1_000);
  return { sse, rest: restFresh(record, nowMs) };
}

const LOCK_PAUSE_MS = 5_000;
/** A write on a locked database blocks reading for the whole lock timeout, so one refusal makes every writer of the worker wait. */
export function create985WriteGate(mono: () => number = () => performance.now()) {
  let until = -Infinity;
  const note = (error: unknown) => {
    const code = (error as { errcode?: unknown } | null)?.errcode;
    if ((typeof code === "number" && [5, 6].includes(code & 0xff)) || /database (?:table )?is locked/.test(String(error))) until = mono() + LOCK_PAUSE_MS;
  };
  return {
    blocked: () => mono() < until,
    run(action: () => void) {
      try { action(); } catch (error) { note(error); throw error; }
    },
    /** For a refusal met outside run(), for example while storing a translation. */
    note,
  };
}
export type X985WriteGate = ReturnType<typeof create985WriteGate>;

type DetectorOptions = {
  now?: () => number;
  /** Monotonic milliseconds: gaps between bytes must not depend on clock changes. */
  mono?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
  gate?: X985WriteGate;
  /** The worker passes hostClock; without it readers can only go by the wall clock. */
  host?: () => HostClock | null;
};

/** Worker side. Recording must never break collection, so failed writes are only logged. */
export function create985Detector(db: DatabaseSync, { now = Date.now, mono = () => performance.now(), log = () => {}, gate = create985WriteGate(mono), host = () => null }: DetectorOptions = {}) {
  let lastByteMono: number | null = null;
  let savedMono = -Infinity;
  let loggedMono = -Infinity;
  const safely = (action: () => void) => {
    // Skipping a few seconds of records keeps the stream reading.
    if (gate.blocked()) return;
    try { gate.run(action); } catch (error) {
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
    stream = { at: boot, host: null, lastByteAt: legacy.activity === null ? null : Math.min(boot, legacy.activity), connectedSinceAt: null,
      downFromAt: since, silentTries: null, downs: [], incident: null, lastIncident: null };
  } else stream = record.stream;
  record.stream = stream;

  // Continues from the last save, so a clock set while no worker ran does not change how long that was.
  const since = recordNow(stream, boot, host()) - stream.at;
  let clock = { at: stream.at, mono: mono() - since };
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
      stream.lastIncident = { id: stream.incident.id, endedAt: at };
      log("monitor985_incident_ended", { since: new Date(stream.incident.sinceAt).toISOString(), downMs: stream.incident.downMs });
      stream.incident = null; stream.downs = [];
    }
  }
  function saveStream(at: number) {
    stream.at = at; stream.host = host(); savedMono = mono();
    save("stream", stream);
  }
  function endDown(from: number, at: number) {
    if (stream.incident) stream.incident.downMs += at - from;
    else stream.downs.push([from, at]);
  }
  /** `silent`: given up because no byte came. Any other end is known to have happened just now. */
  function disconnected(silent = false) {
    const at = now(); normalize(at);
    if (stream.connectedSinceAt !== null) {
      evaluate(at);
      stream.downFromAt = silent ? stream.lastByteAt ?? stream.connectedSinceAt : at;
      stream.connectedSinceAt = null;
      stream.silentTries = silent ? 0 : null;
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
    if (record.misses.some(miss => miss.id === event.id)) {
      record.misses = record.misses.filter(miss => miss.id !== event.id);
      save("misses", record.misses);
    }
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
    // Without the page nothing can confirm a miss any more.
    if (record.misses.length) { record.misses = []; save("misses", []); }
  }
  /** `ids` and `oldestMs` describe the page 985 just returned: only posts newer than its oldest entry can be missing from it. */
  function restOk(ids: ReadonlySet<string>, oldestMs: number | null) {
    const at = now();
    record.rest.lastOkAt = at; record.rest.failingSinceAt = null;
    save("rest", record.rest);
    safely(() => {
      const before = new Map(record.misses.map(miss => [miss.id, miss]));
      record.misses = missCandidates(db, at).map(({ id, createdMs }) => {
        const miss = before.get(id) ?? { id, checks: 0, lastCheckAt: 0 };
        const lastCheckAt = Math.min(miss.lastCheckAt, at);
        if (oldestMs === null || createdMs < oldestMs || ids.has(id) || at - lastCheckAt < MISS_CHECK_GAP_MS) return { ...miss, lastCheckAt };
        if (miss.checks === 1) log("monitor985_suspected_miss", { tweetId: id });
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
  /** `lost` are newly lost posts; one that turns up in x_feed after all no longer counts. */
  function queue(snapshot: Omit<X985Queue, "lost" | "lostExtra" | "failedSinceAt"> & { lost: { id: string; at: number }[] }) {
    const at = now();
    const kept = record.queue;
    let lost = [...new Map([...kept.lost, ...snapshot.lost].map(post => [post.id, post])).values()].filter(post => at - post.at < LOST_SHOWN_MS);
    safely(() => {
      const inFeed = lost.length && tableExists(db, "x_feed") ? db.prepare("select 1 from x_feed where id=?") : null;
      if (inFeed) lost = lost.filter(post => !inFeed.get(post.id));
    });
    record.queue = { ...snapshot, failedSinceAt: snapshot.unstored || lost.length ? Math.min(at, kept.failedSinceAt ?? at) : null,
      lost: lost.slice(0, MAX_LOST_IDS), lostExtra: lost.length ? kept.lostExtra + Math.max(0, lost.length - MAX_LOST_IDS) : 0 };
    save("queue", record.queue);
  }
  function tick() {
    const at = now(); normalize(at); evaluate(at); saveStream(at);
  }
  // A process that was killed left "connected" behind.
  normalize(boot);
  if (stream.connectedSinceAt !== null) { stream.downFromAt = Math.min(boot, lastProof(stream)); stream.connectedSinceAt = null; stream.silentTries = null; }
  disconnected();
  return { connected, disconnected, bytes, received, stored, restOk, restFailed, accounts, queue, tick, record: () => record };
}
export type X985Detector = ReturnType<typeof create985Detector>;

const MISS_TABLES = ["x_feed", "x_feed_observations", "x_accounts", "x_985_author_monitoring", "x_985_raw_observations", "x_985_promotions"];
/** A post by an author we follow, 985 is known to watch and nobody found suspended or protected, that 985 never delivered. */
const missConditions = (db: DatabaseSync) => `f.event_type in ('NEW_TWEET','NEW_TWEET_QUOTE') and o.first_seen_at>=?
  and exists (select 1 from x_accounts a where a.username_key=m.username_key and a.enabled=1)
  and not exists (select 1 from x_985_raw_observations r where r.tweet_id=o.tweet_id)
  and not exists (select 1 from x_feed_observations s where s.tweet_id=o.tweet_id and s.source='monitor985')
  and not exists (select 1 from x_985_promotions p where p.username_key=m.username_key)
  ${tableExists(db, "x_owned_reader_state") ? "and not exists (select 1 from x_owned_reader_state u where u.username_key=m.username_key and u.reason='account_unavailable')" : ""}`;
/** The newest 2000 rows are read by rowid first; grouping the whole table by tweet_id would walk all of it every minute. */
export const missCandidatesSql = (db: DatabaseSync) => `with recent as materialized (
    select tweet_id,author_username,first_seen_at from x_feed_observations not indexed
    where rowid > (select max(rowid) from x_feed_observations)-2000 and source in ('owned-reader','owned-reader-la'))
  select distinct o.tweet_id as id, m.monitored_since_at as since from recent o
  join x_985_author_monitoring m on m.username_key=lower(o.author_username) and m.monitored_since_at is not null
  join x_feed f on f.id=o.tweet_id
  where ${missConditions(db)} order by o.first_seen_at desc`;
function missCandidates(db: DatabaseSync, nowMs: number) {
  if (!MISS_TABLES.every(name => tableExists(db, name))) return [];
  return db.prepare(missCandidatesSql(db)).all(new Date(nowMs - MISS_WINDOW_MS).toISOString())
    .map(row => ({ id: String(row.id), since: Date.parse(String(row.since)), createdMs: Date.parse(xSnowflakeCreatedAt(String(row.id)) ?? "") }))
    .filter(row => row.createdMs >= row.since && row.createdMs <= nowMs - 3 * MINUTE).slice(0, MAX_IDS);
}
/** Checked again on every reading: the post may have arrived, aged out, or its author may be gone since the last REST check. */
function currentMisses(db: DatabaseSync, misses: Miss[], nowMs: number) {
  if (!misses.length || !MISS_TABLES.every(name => tableExists(db, name))) return [];
  const valid = db.prepare(`select 1 from x_feed_observations o join x_985_author_monitoring m on m.username_key=lower(o.author_username) and m.monitored_since_at is not null
    join x_feed f on f.id=o.tweet_id where o.tweet_id=? and o.source in ('owned-reader','owned-reader-la') and ${missConditions(db)}`);
  const from = new Date(nowMs - MISS_WINDOW_MS).toISOString();
  return misses.filter(miss => valid.get(miss.id, from));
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
 * `mutedBy`: the check that already reports the cause (the service is down, or every source is down). The page still shows
 * this item, only its own notification waits. The watchdog keeps its books by `incidentId`; `openIncidents` are all that
 * have not ended, so it also learns of an end it did not see itself.
 */
export function summarize985(record: X985Record, verdict: X985Verdict, nowMs: number, mutedBy: { id: string; text: string } | null = null): SystemHealthItem {
  const { stream, sse, rest, queue } = record;
  const lastNewAt = Math.max(sse.lastNewAt ?? 0, rest.lastNewAt ?? 0) || null;
  const lastNewId = (sse.lastNewAt ?? 0) >= (rest.lastNewAt ?? 0) ? sse.lastNewId : rest.lastNewId;
  const restNote = restFresh(record, nowMs) ? "定时补查仍可用"
    : `定时补查也没有成功（上次 ${ago(rest.lastOkAt, nowMs)}）`;
  const down = verdict.sinceAt === null ? 0 : minutes(nowMs - verdict.sinceAt);
  const misses = suspected985Misses(record);
  let status: SystemHealthItem["status"] = "ok";
  let detail = "";
  const meta: NonNullable<SystemHealthItem["meta"]> = { state: verdict.state,
    since: iso(verdict.sinceAt), lastByteAt: iso(stream?.lastByteAt ?? null), lastEventAt: iso(Math.max(sse.lastEventAt ?? 0, rest.lastEventAt ?? 0) || null),
    lastNewId, sseNewPosts: sse.newPosts, restNewPosts: rest.newPosts, lastStoredAt: iso(Math.max(sse.lastStoredAt ?? 0, rest.lastStoredAt ?? 0) || null),
    lastRestOkAt: iso(rest.lastOkAt), queueSize: queue.size, queueOldestAt: iso(queue.oldestAt), unstored: queue.unstored, lost: queue.lost.length + queue.lostExtra, suspectedMisses: misses.length,
  };
  // Not known (no record, an older version running, the clock just set): the watchdog changes nothing then.
  if (verdict.active || !["no_record", "outdated_record", "clock"].includes(verdict.reason ?? "")) {
    const store = queue.failedSinceAt;
    meta.incidentId = verdict.incidentId;
    meta.openIncidents = [verdict.active ? verdict.incidentId : null, store === null ? null : storeIncident(store)].filter(Boolean).join(",");
  }
  let mute = mutedBy !== null;
  if (verdict.active) {
    status = verdict.recovering ? "warning" : "error";
    detail = verdict.recovering ? `${down} 分钟前开始${verdict.state === "no_data" ? "没有数据" : "断开"}，已重连，稳定满 10 分钟才算恢复`
      : verdict.state === "no_data" ? `连着但 ${down} 分钟没有数据 · ${verdict.reason === "worker_silent" ? "采集进程也没有上报" : restNote}`
      : `已断开 ${down} 分钟 · ${verdict.reason === "worker_silent" ? "采集进程也没有上报" : restNote}`;
    // Counted from the outage, not from when the watchdog first looked.
    meta.impactMs = verdict.downMs;
  } else if (verdict.state === "local_backlog") {
    status = verdict.reason === "slow" ? "warning" : "error";
    const lost = queue.lost.length + queue.lostExtra;
    detail = verdict.reason === "lost" ? `${lost} 条已收到但没能保存，无法自动补回${queue.unstored ? `；另有 ${queue.unstored} 条存在本机文件，等数据库恢复后写入` : ""}`
      : verdict.reason === "store_failed" ? `${queue.unstored} 条没写进数据库，原文已存本机文件，数据库恢复后写入`
      : verdict.reason === "queue_full" ? `${queue.size} 条在等翻译或补全文（超过 ${queue.limit} 条），原文已入库，会按顺序补完`
      : `${queue.size} 条在等翻译或补全文，最早 ${ago(queue.oldestAt, nowMs)}，原文已入库`;
    if (verdict.sinceAt !== null) meta.impactMs = Math.max(0, nowMs - verdict.sinceAt);
    // The posts are visible, only their translation is late.
    if (verdict.reason === "slow") mute = true;
  } else if (verdict.state === "suspected_miss") {
    // A hint for whoever looks at the page. It cannot tell a miss from a post deleted meanwhile, so it is never pushed.
    detail = `疑似漏收 ${misses.length} 条，其他来源已看到，985 补查两次没有`;
  } else if (verdict.state === "insufficient") {
    status = verdict.reason === "accounts" || verdict.reason === "rest_failing" ? "warning" : "unknown";
    detail = `证据不足：${INSUFFICIENT[verdict.reason ?? ""] ?? "等待下一次上报"}`;
  } else {
    detail = `连接正常 · 关注作者最近新帖 ${ago(lastNewAt, nowMs)}`;
  }
  if (mute && status !== "ok") {
    meta.pushMuted = true;
    if (mutedBy) { meta.coveredBy = mutedBy.id; detail += ` · ${mutedBy.text}`; }
  }
  return { id: "x-985", label: "X 985 实时源", status, detail: status === "ok" && verdict.state === "normal" ? detail : `${X_985_STATE_LABELS[verdict.state]}：${detail.replace(/^证据不足：/, "")}`,
    updatedAt: iso(stream ? Math.min(stream.at, nowMs) : null), stale: false, meta };
}
