import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDailyBriefDbPath } from "./daily-investment-brief.ts";
import { eqnSourceKey, type openEqnNewsStore } from "./eqn-news-store.ts";
import { APEWIRE_SOURCE } from "./apewire-news.ts";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { IMPORTANT_PUSH_RULE_VERSION } from "./important-push-policy.ts";
import type { PushEvent } from "./important-push-types.ts";
import type { NewsItem } from "./news-terminal-types.ts";
import { parseNewsMarketSymbol } from "./news-terminal-client.ts";

type Store = ReturnType<typeof openEqnNewsStore>;
export const EQN_PUSH_TTL_MS = 10 * 60_000;
const minScore = 80;
const prefix = "eqn:";
function qualify(item: NewsItem, now: number): PushEvent | null {
  // ApeWire rows share this store but have their own push rule (apewire-news-push.ts).
  if (eqnSourceKey(item.source) === APEWIRE_SOURCE || !Number.isFinite(item.score) || item.score < minScore || !Number.isSafeInteger(item.publishedAt) ||
      item.publishedAt > now || item.publishedAt + EQN_PUSH_TTL_MS <= now) return null;
  const symbol = item.coins.map(coin => parseNewsMarketSymbol(coin.symbol)).find(Boolean);
  if (!symbol) return null;
  const id = prefix + item.id;
  const publishedAt = new Date(item.publishedAt).toISOString();
  return { id, episodeId: id, source: "news", stage: "eqn_news", priority: 1,
    title: item.title.slice(0, 120), body: `${item.sourceName} · ${symbol} · 重要性 ${item.score}`,
    target: "/news?symbol=" + encodeURIComponent(symbol), occurredAt: publishedAt, sourcePublishedAt: publishedAt,
    expiresAt: new Date(item.publishedAt + EQN_PUSH_TTL_MS).toISOString(), ruleVersion: IMPORTANT_PUSH_RULE_VERSION,
    evidence: [item.id] };
}

export function revalidateEqnNewsPush(store: Store, event: PushEvent, now: number) {
  if (!event.id.startsWith(prefix) || event.source !== "news" || event.stage !== "eqn_news" ||
      !(Date.parse(event.expiresAt) > now)) return false;
  // get() also resolves a WS ID promoted to an official MCP number.
  const item = store.get(event.id.slice(prefix.length));
  return Boolean(item && !store.blockedSources().includes(eqnSourceKey(item.source)) && qualify(item, now)?.target === event.target);
}

export function reconcileEqnNewsPush(store: Store, now = Date.now(), path = getDailyBriefDbPath()) {
  // Poll, socket, detail and RSS writes are already durable. Re-read the whole fresh window
  // (including late arrivals) so a failed outbox write never needs an upstream replay.
  const ids = store.recentPushCandidateIds(now - EQN_PUSH_TTL_MS, now, minScore);
  if (!ids.length) return;
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
    const outbox = createImportantPushOutbox(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const seen = db.prepare("SELECT 1 FROM important_push_outbox WHERE event_id=?");
      const blocked = new Set(store.blockedSources());
      for (const id of ids) {
        const item = store.get(id);
        if (!item || blocked.has(eqnSourceKey(item.source))) continue;
        const event = qualify(item, now);
        const aliases = item.aliases ?? [];
        if (event && !seen.get(event.id) && !aliases.some(alias => seen.get(prefix + alias))) outbox.appendEvent(event);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}
