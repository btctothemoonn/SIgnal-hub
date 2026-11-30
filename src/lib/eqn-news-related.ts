import { open } from "node:fs/promises";
import { join } from "node:path";
import { eqnArray, eqnObject, eqnText, eqnTimestamp, eqnUrl } from "./eqn-news-core.ts";
import type { NewsDetail } from "./news-terminal-types.ts";

const MAX_SNAPSHOT_BYTES = 8_000_000;
const snapshotCache = new Map<string, { version: string; rows: unknown[] }>();

export function collectEqnRelatedSignals(symbols: string[], rows: unknown[], now = Date.now()): NewsDetail["signals"] {
  const patterns = symbols.slice(0, 10).filter((symbol) => /^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(symbol))
    .map((symbol) => new RegExp(`(?:^|[^A-Za-z0-9])\\$?${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^A-Za-z0-9])`));
  const found = new Map<string, NewsDetail["signals"][number]>();
  for (const value of rows.slice(0, 10000)) {
    const row = eqnObject(value); const text = eqnText(row.text, 64000); const time = eqnTimestamp(row.createdAt);
    if (!time || time < now - 86400000 || time > now || !patterns.some((pattern) => pattern.test(text))) continue;
    const url = eqnUrl(row.tweetUrl ?? row.messageUrl);
    if (url) found.set(url, { title: eqnText(text, 240), occurredAt: new Date(time).toISOString(), url });
  }
  return [...found.values()].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, 20);
}

export async function readEqnRelatedSignals(symbols: string[], now = Date.now()): Promise<NewsDetail["signals"]> {
  if (!symbols.length) return [];
  // Reuse only persisted FEED snapshots. No reader sessions, account configs or network collection.
  const paths = [process.env.TWITTER_SNAPSHOT_CACHE_FILE?.trim() || join(process.cwd(), ".signal-hub", "twitter-snapshot-cache.json"),
    process.env.TELEGRAM_SNAPSHOT_CACHE_FILE?.trim() || join(process.cwd(), ".signal-hub", "telegram-snapshot-cache.json")];
  const rows: unknown[] = [];
  for (const path of paths) {
    let file;
    try {
      file = await open(/* turbopackIgnore: true */ path, "r");
      const { size, mtimeMs, ino } = await file.stat();
      if (size > MAX_SNAPSHOT_BYTES) continue;
      const version = [mtimeMs, size, ino].join(":");
      const cached = snapshotCache.get(path);
      if (cached?.version === version) {
        rows.push(...cached.rows);
        continue;
      }
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== size) continue;
      const data = eqnObject(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
      const feed = eqnArray(eqnObject(data.snapshot).feed).slice(0, 5000);
      if (!snapshotCache.has(path) && snapshotCache.size >= 4) snapshotCache.delete(snapshotCache.keys().next().value!);
      snapshotCache.set(path, { version, rows: feed });
      rows.push(...feed);
    } catch { /* Persisted feeds are optional and never trigger upstream collection. */ }
    finally { await file?.close(); }
  }
  return collectEqnRelatedSignals(symbols, rows, now);
}
