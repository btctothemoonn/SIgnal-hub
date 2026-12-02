// Lets the AI summary ask the signal feed on the same page to scroll to the
// original messages behind an opinion. The feed marks the request handled when
// it holds at least one of the messages; otherwise the caller falls back to the
// original post link.

export const SIGNAL_FEED_LOCATE_EVENT = "signal-hub:feed-locate";
export const SIGNAL_FEED_REVEAL_EVENT = "signal-hub:feed-reveal";

export type SignalFeedLocateRequest = {
  ids: readonly string[];
  handled: boolean;
};

export function requestSignalFeedLocate(ids: readonly string[]): boolean {
  if (typeof window === "undefined" || ids.length === 0) return false;
  const detail: SignalFeedLocateRequest = { ids, handled: false };
  window.dispatchEvent(new CustomEvent(SIGNAL_FEED_LOCATE_EVENT, { detail }));
  return detail.handled;
}

export function readSignalFeedLocateRequest(event: Event): SignalFeedLocateRequest | null {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return null;
  const request = detail as Partial<SignalFeedLocateRequest>;
  if (!Array.isArray(request.ids) || typeof request.handled !== "boolean") return null;
  return request as SignalFeedLocateRequest;
}

// Feed rows group aliases (the same post seen through several channels), so a
// summary source id may name any member of a row. Returns the matching row ids
// in feed order.
export function signalFeedRowsForSources<T extends { id: string; aliases: readonly string[] }>(
  rows: readonly T[],
  ids: readonly string[],
): string[] {
  const wanted = new Set(ids);
  return rows
    .filter((row) => wanted.has(row.id) || row.aliases.some((alias) => wanted.has(alias)))
    .map((row) => row.id);
}
