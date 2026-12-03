// Read marks of the Signal feed, kept in the browser so a reload keeps them (Codex 2026-12-03).
// Each id remembers when it was read; marks older than 7 days or beyond the newest 5000 are dropped.

export const SIGNAL_FEED_READ_KEY = "signal-hub:signal-feed-read:v1";
const KEEP_MS = 7 * 24 * 60 * 60_000;
const MAX_IDS = 5000;

export function parseReadMarks(raw: string | null, nowMs: number): Map<string, number> {
  const marks = new Map<string, number>();
  if (!raw) return marks;
  try {
    const parsed = JSON.parse(raw) as { ids?: Record<string, unknown> };
    for (const [id, at] of Object.entries(parsed?.ids ?? {})) {
      if (typeof at === "number" && Number.isFinite(at) && nowMs - at <= KEEP_MS) marks.set(id, at);
    }
  } catch { /* a damaged value starts empty */ }
  return marks;
}

/** Adds newly read ids at `nowMs`, prunes old marks and serializes. */
export function serializeReadMarks(marks: Map<string, number>, read: ReadonlySet<string>, nowMs: number) {
  for (const id of read) if (!marks.has(id)) marks.set(id, nowMs);
  const kept = [...marks].filter(([, at]) => nowMs - at <= KEEP_MS).sort((a, b) => b[1] - a[1]).slice(0, MAX_IDS);
  marks.clear();
  for (const [id, at] of kept) marks.set(id, at);
  return JSON.stringify({ ids: Object.fromEntries(kept) });
}
