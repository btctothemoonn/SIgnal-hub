import type { DatabaseSync } from "node:sqlite";
import type { XOwnedReaderAccountState } from "./x-owned-reader-state.ts";

// Quiet authors are checked every few rounds so the 80-request round budget
// covers more authors without raising frequency or adding accounts.
export const X_OWNED_ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const X_OWNED_ACTIVITY_RECENT_POST_MS = 6 * 60 * 60_000;
export const X_OWNED_ACTIVITY_QUIET_BELOW = 7;
export const X_OWNED_ACTIVITY_MODERATE_BELOW = 21;

// excludeLaOnly (PM #98, only with X_MUTUAL_BACKUP_ENABLED): posts that only the LA reader saw
// while it covered for Hong Kong do not change Hong Kong's own tiers.
const LA_ONLY = `and not (exists(select 1 from x_feed_observations o where o.tweet_id=x_feed.id and o.source='owned-reader-la')
  and not exists(select 1 from x_feed_observations o where o.tweet_id=x_feed.id and o.source<>'owned-reader-la'))`;
export function xOwnedReaderCheckRounds(usernameKey: string, db: DatabaseSync, nowMs: number, excludeLaOnly = false): 1 | 2 | 3 {
  const table = db.prepare("select 1 from sqlite_master where type='table' and name='x_feed'").get();
  if (!table) return 1;
  const observations = excludeLaOnly && db.prepare("select 1 from sqlite_master where type='table' and name='x_feed_observations'").get();
  const row = db.prepare(`select count(*) as posts, max(created_at) as latest from x_feed where account_username_key=? and created_at>=? ${observations ? LA_ONLY : ""}`)
    .get(usernameKey, new Date(nowMs - X_OWNED_ACTIVITY_WINDOW_MS).toISOString()) as { posts: number; latest: string | null } | undefined;
  const posts = Number(row?.posts || 0);
  const latestMs = Date.parse(row?.latest || "");
  if (Number.isFinite(latestMs) && nowMs - latestMs < X_OWNED_ACTIVITY_RECENT_POST_MS) return 1;
  if (posts < X_OWNED_ACTIVITY_QUIET_BELOW) return 3;
  if (posts < X_OWNED_ACTIVITY_MODERATE_BELOW) return 2;
  return 1;
}

export function isXOwnedReaderCheckDue(state: XOwnedReaderAccountState | null, rounds: number, intervalMs: number, nowMs: number) {
  if (rounds <= 1 || !state || state.status !== "complete" || state.pendingThroughAt || state.nextRetryAt) return true;
  const checkedMs = Date.parse(state.lastSuccessfulCheckAt || "");
  if (!Number.isFinite(checkedMs) || checkedMs > nowMs) return true;
  // Half an interval of slack absorbs scheduler jitter between round starts.
  return nowMs - checkedMs >= rounds * intervalMs - intervalMs / 2;
}

// Quiet authors checked in the same round stay in lockstep. Pull a few of them
// forward (never later) so each round carries about an even share of them.
export function xOwnedReaderSpreadQuietChecks(
  candidates: { key: string; rounds: number; due: boolean; checkedMs: number }[],
  intervalMs: number,
  nowMs: number,
) {
  const quiet = candidates.filter((item) => item.rounds > 1);
  if (!quiet.length) return new Set<string>();
  const share = Math.round(quiet.reduce((sum, item) => sum + 1 / item.rounds, 0));
  const dueCount = quiet.filter((item) => item.due).length;
  if (dueCount >= share) return new Set<string>();
  const early = quiet
    .filter((item) => !item.due && Number.isFinite(item.checkedMs) && nowMs - item.checkedMs >= intervalMs / 2)
    .sort((a, b) => a.checkedMs - b.checkedMs || a.key.localeCompare(b.key))
    .slice(0, share - dueCount);
  return new Set(early.map((item) => item.key));
}

export function xOwnedReaderStaleAfterForRounds(staleAfterMs: number, intervalMs: number, rounds: number) {
  return staleAfterMs + Math.max(0, rounds - 1) * intervalMs;
}
