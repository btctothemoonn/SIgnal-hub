// Lets the AI summary ask the signal feed on the same page to scroll to the
// original messages behind an opinion. The feed marks the request handled when
// it holds the message (as its own row, as a member of an aggregated row, or as
// the quoted/replied-to block inside the card that carries it); otherwise the
// caller falls back to the original post link.

export const SIGNAL_FEED_LOCATE_EVENT = "signal-hub:feed-locate";
export const SIGNAL_FEED_REVEAL_EVENT = "signal-hub:feed-reveal";
/** Another view took over (e.g. the phone switched back to the summary). */
export const SIGNAL_FEED_LOCATE_CANCEL_EVENT = "signal-hub:feed-locate-cancel";

/**
 * One original post to show. `containerId` names the outer feed message that
 * quotes or replies to it, when the post itself may have no row of its own.
 */
export type SignalFeedLocateTarget = {
  id: string;
  containerId?: string;
  layer?: "quote" | "reply";
};

export type SignalFeedLocateRequest = {
  targets: readonly SignalFeedLocateTarget[];
  handled: boolean;
};

function validTarget(value: unknown): value is SignalFeedLocateTarget {
  if (!value || typeof value !== "object") return false;
  const target = value as Partial<SignalFeedLocateTarget>;
  return typeof target.id === "string" && target.id.length > 0 &&
    (target.containerId === undefined || typeof target.containerId === "string");
}

export function requestSignalFeedLocate(targets: readonly SignalFeedLocateTarget[]): boolean {
  if (typeof window === "undefined" || targets.length === 0) return false;
  const detail: SignalFeedLocateRequest = { targets, handled: false };
  window.dispatchEvent(new CustomEvent(SIGNAL_FEED_LOCATE_EVENT, { detail }));
  return detail.handled;
}

export function readSignalFeedLocateRequest(event: Event): SignalFeedLocateRequest | null {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return null;
  const request = detail as Partial<SignalFeedLocateRequest>;
  if (!Array.isArray(request.targets) || typeof request.handled !== "boolean") return null;
  if (!request.targets.every(validTarget)) return null;
  return request as SignalFeedLocateRequest;
}

type LocateQuote = { id: string } | null | undefined;
type LocateMember = { id: string; quotedTweet?: LocateQuote };
export type SignalFeedLocateRow = {
  id: string;
  aliases: readonly string[];
  representativeId?: string;
  members?: readonly LocateMember[];
};

/**
 * Where a target sits in the feed:
 * - `row`: the card itself (its own post, or the representative of a group);
 * - `member`: a non-representative member inside a folded group;
 * - `quote`: the quoted/replied-to block inside the card of `memberId`.
 * `folded` means the element sits in the row's collapsed member list.
 * `targetId` is the original post the place shows; live updates may change
 * what a card quotes, so it is checked again on every render.
 */
export type SignalFeedLocatePlace = {
  rowId: string;
  kind: "row" | "member" | "quote";
  memberId: string;
  folded: boolean;
  targetId: string;
};

// Feed member ids are `x:<tweet id>` or `telegram:<channel id>:<message id>`;
// the quoted block keeps the raw post id of the same network.
export function signalFeedQuoteKey(memberId: string, quote: LocateQuote): string | null {
  const raw = quote?.id?.trim();
  if (!raw || raw.endsWith(":reply")) return null;
  const network = memberId.slice(0, memberId.indexOf(":"));
  if (network !== "x" && network !== "telegram") return null;
  return raw.startsWith(`${network}:`) ? raw : `${network}:${raw}`;
}

function memberPlace(row: SignalFeedLocateRow, memberId: string, kind: "row" | "member" | "quote", targetId: string): SignalFeedLocatePlace {
  const representative = row.representativeId ?? row.aliases[0] ?? row.id;
  const folded = row.aliases.length > 1 && memberId !== representative && memberId !== row.id;
  if (kind === "quote") return { rowId: row.id, kind, memberId: folded ? memberId : representative, folded, targetId };
  return folded
    ? { rowId: row.id, kind: "member", memberId, folded, targetId }
    : { rowId: row.id, kind: "row", memberId: representative, folded, targetId };
}

/**
 * Prefers the post's own row; then the quote block of the container the
 * summary bound, but only while that container still quotes this very post;
 * then any loaded card quoting it. Otherwise null, so the caller opens the
 * original link instead of showing somebody else's words.
 */
export function resolveSignalFeedLocateTarget(
  rows: readonly SignalFeedLocateRow[],
  target: SignalFeedLocateTarget,
): SignalFeedLocatePlace | null {
  const own = rows.find((row) => row.id === target.id || row.aliases.includes(target.id));
  if (own) return memberPlace(own, own.id === target.id ? (own.representativeId ?? target.id) : target.id, "row", target.id);
  if (target.containerId) {
    const container = rows.find((row) => row.id === target.containerId || row.aliases.includes(target.containerId!));
    if (container) {
      const containerMember = container.id === target.containerId ? (container.representativeId ?? target.containerId) : target.containerId;
      const member = container.members?.find((entry) => entry.id === containerMember);
      if (member && signalFeedQuoteKey(member.id, member.quotedTweet) === target.id) {
        return memberPlace(container, containerMember, "quote", target.id);
      }
    }
  }
  for (const row of rows) {
    for (const member of row.members ?? []) {
      if (signalFeedQuoteKey(member.id, member.quotedTweet) === target.id) return memberPlace(row, member.id, "quote", target.id);
    }
  }
  return null;
}

/** Whether a quote block (of `memberId`, quoting `quote`) shows the place's post. */
export function signalFeedQuoteShowsPlace(place: Pick<SignalFeedLocatePlace, "kind" | "targetId">, memberId: string, quote: LocateQuote): boolean {
  return place.kind === "quote" && signalFeedQuoteKey(memberId, quote) === place.targetId;
}

/** Whether the feed still shows the place's post where the place says. */
export function signalFeedPlaceHolds(rows: readonly SignalFeedLocateRow[], place: SignalFeedLocatePlace): boolean {
  const row = rows.find((entry) => entry.id === place.rowId);
  if (!row) return false;
  if (place.kind !== "quote") return row.id === place.targetId || row.aliases.includes(place.targetId);
  const member = row.members?.find((entry) => entry.id === place.memberId);
  return Boolean(member && signalFeedQuoteShowsPlace(place, member.id, member.quotedTweet));
}

/**
 * After a feed update: the same place while it still shows the post,
 * otherwise wherever the post is now (its own row or another card quoting
 * it), or null when the feed no longer holds it.
 */
export function reconcileSignalFeedLocatePlace(
  rows: readonly SignalFeedLocateRow[],
  place: SignalFeedLocatePlace,
): SignalFeedLocatePlace | null {
  if (signalFeedPlaceHolds(rows, place)) return place;
  return resolveSignalFeedLocateTarget(rows, { id: place.targetId });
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
