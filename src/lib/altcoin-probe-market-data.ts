import { setTimeout as sleep } from "node:timers/promises";
import { createSnapshotCache, type SnapshotCache } from "./snapshot-cache.ts";

const TTL_MS = 8 * 60_000;
const MIN_SPACING_MS = 2_000;
const MAX_WAIT_MS = 30_000;
const MAX_ATTEMPTS = 3;

function retryDelay(header: string | null, now: number, fallback: number) {
  const value = header?.trim();
  if (!value) return fallback;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : fallback;
}

/** One gate per worker transport. Other providers and cache hits never enter the CoinGecko queue. */
export function createProbeMarketData(fetchImpl: typeof fetch, now = Date.now, wait: (ms: number) => Promise<void> = sleep) {
  let nextRequestAt = 0;
  let cooldownUntil = 0;
  let backoffMs = MIN_SPACING_MS;
  let queue = Promise.resolve();
  const geckoCache = new Map<string, SnapshotCache<Record<string, unknown>>>();
  const closeCache = new Map<string, SnapshotCache<[number, number][]>>();

  function cached<T>(entries: Map<string, SnapshotCache<T>>, key: string, load: () => Promise<T>) {
    let entry = entries.get(key);
    if (!entry) {
      // Keep the long-running worker bounded as new symbols enter the board.
      if (entries.size >= 256) entries.delete(entries.keys().next().value!);
      entry = createSnapshotCache(load, TTL_MS);
      entries.set(key, entry);
    }
    return entry.get();
  }

  async function request(path: string) {
    // The previous case exhausted its attempts. Uncached cases skip until the provider permits a new call.
    if (now() < cooldownUntil) throw new Error("coingecko 429 (cooldown)");
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const delay = Math.max(nextRequestAt, cooldownUntil) - now();
      // Leave a long server cooldown in place for later cases/cycles without holding up this case.
      if (delay > MAX_WAIT_MS) throw new Error("coingecko 429 (cooldown)");
      if (delay > 0) await wait(delay);
      nextRequestAt = now() + MIN_SPACING_MS;
      const response = await fetchImpl(`https://api.coingecko.com/api/v3${path}`, {
        signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" },
      });
      if (response.ok) {
        backoffMs = MIN_SPACING_MS;
        return await response.json() as Record<string, unknown>;
      }
      await response.body?.cancel();
      if (response.status !== 429) throw new Error(`coingecko ${response.status}`);
      const receivedAt = now();
      cooldownUntil = receivedAt + retryDelay(response.headers.get("retry-after"), receivedAt, backoffMs);
      backoffMs = Math.min(MAX_WAIT_MS, backoffMs * 2);
    }
    throw new Error("coingecko 429 (retry limit)");
  }

  return {
    coinGecko(path: string) {
      return cached(geckoCache, path, () => {
        const result = queue.then(() => request(path));
        queue = result.then(() => {}, () => {});
        return result;
      });
    },
    closes(perp: string, hours: number, load: () => Promise<[number, number][]>) {
      return cached(closeCache, `${perp}:${hours}`, load);
    },
  };
}

const clients = new WeakMap<typeof fetch, ReturnType<typeof createProbeMarketData>>();
export function probeMarketData(fetchImpl: typeof fetch) {
  let client = clients.get(fetchImpl);
  if (!client) {
    client = createProbeMarketData(fetchImpl);
    clients.set(fetchImpl, client);
  }
  return client;
}
