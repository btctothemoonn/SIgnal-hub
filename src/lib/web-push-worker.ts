import type { EnvLike, PushEvent, SequencedPushEvent } from './important-push-types.ts';
import { qualifyOpportunity, qualifySqueeze } from './important-push-policy.ts';
import { isDailyBriefNewsPushEnabled, qualifyImportantNews } from './important-news-push.ts';
import { revalidateEqnNewsPush } from './eqn-news-push.ts';
import { revalidateApeWirePush } from './apewire-news-push.ts';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { openEqnNewsStore } from './eqn-news-store.ts';
import { getRuntimeDataPath } from './runtime-storage.ts';
import type { HynixPremiumPushStore } from './hynix-premium-push.ts';
import { getMarketSignalRules, legacyMarketPushAllowed, type MarketSignalsStore } from './market-signals.ts';
import { readDailyBriefPushEvidence, readDailyBriefPushOutboxAfter, getDailyBriefPushBaseline, getDailyBriefDbPath } from './daily-investment-brief.ts';
import type { openMarketAlertsStore } from './market-alerts-store.ts';
import type { WebPushSender } from './web-push-sender.ts';
import { NEWS_PUSH_PARALLEL, type DeviceBaseline, type PushSourceKind, type WebPushStore } from './web-push-store.ts';
/** Extra claim rounds per cycle for news, so a short queue empties at once instead of one delivery per 5 s cycle. */
const NEWS_DRAIN_ROUNDS = 20;
export type PushSourceAdapter = { readAfter(sequence: number, limit: number): SequencedPushEvent[]; getBaseline(): { lastSequence: number }; revalidate(event: PushEvent, nowMs: number): boolean };
export function createMarketPushSource(
  store: ReturnType<typeof openMarketAlertsStore>,
  signals: Pick<MarketSignalsStore, "isCoinSymbol">,
): PushSourceAdapter {
  return { readAfter: store.readMarketPushOutboxAfter, getBaseline: store.getMarketPushBaseline, revalidate(event, nowMs) {
    const episode = store.readMarketPushEpisode(event.episodeId);
    if (!episode || episode.endedAt || Date.parse(event.expiresAt) <= nowMs || !signals.isCoinSymbol(episode.symbol)) return false;
    const btc = store.getMarketTickers().find((ticker) => ticker.symbol === 'BTCUSDT');
    const signalRules = getMarketSignalRules();
    if (signalRules.legacyPushFilter && !legacyMarketPushAllowed({ direction: episode.direction, btc24hPct: btc ? btc.pct24h : null, rules: signalRules })) return false;
    return Object.entries(episode.participants).some(([key, participant]) => {
      if (participant.ended) return false;
      const evaluation = store.readMarketPushEvaluation(episode.symbol, key);
      if (!evaluation || evaluation.direction !== episode.direction || evaluation.classification !== 'qualified') return false;
      const fresh = evaluation.producer === 'opportunity' && evaluation.opportunityDecision
        ? qualifyOpportunity({ decision: evaluation.opportunityDecision, enrichment: { fetchedAt: evaluation.fetchedAt, stale: false, error: null }, scanId: evaluation.scanId }, nowMs)
        : evaluation.producer === 'squeeze' && evaluation.squeezeMetrics && evaluation.minOiNotional != null
          ? qualifySqueeze({ symbol: evaluation.symbol, metrics: evaluation.squeezeMetrics, minOiNotional: evaluation.minOiNotional, observedAt: evaluation.observedAt, fetchedAt: evaluation.fetchedAt, scanId: evaluation.scanId, recovered: false, candleWindow: evaluation.candleWindow }, nowMs) : null;
      return fresh?.classification === 'qualified' && (event.stage !== 'squeeze_acceleration' || fresh.stage === 'squeeze_acceleration');
    });
  } };
}
/** Cheap read-only peek so a fresh news event (ApeWire) is ingested on the next 5s cycle instead of the 60s news cadence. */
export function peekNewsOutboxSequence(env: EnvLike = process.env) {
  const path = getDailyBriefDbPath(env);
  if (path === ':memory:' || !existsSync(path)) return 0;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout=1000');
    return Number(db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM important_push_outbox').get()?.sequence ?? 0);
  } catch { return 0; } finally { db?.close(); }
}
export function createNewsPushSource(env: EnvLike = process.env): PushSourceAdapter & { latestSequence(): number } {
  return { latestSequence: () => peekNewsOutboxSequence(env), readAfter: (sequence, limit) => readDailyBriefPushOutboxAfter(sequence, limit, env), getBaseline: () => getDailyBriefPushBaseline(env), revalidate(event, nowMs) {
    if (event.stage === 'apewire_news') {
      const store = openEqnNewsStore(env.EQN_NEWS_DB?.trim() || getRuntimeDataPath(env, 'eqn-news', 'news.sqlite'));
      try { return revalidateApeWirePush(store, event, nowMs, env); } finally { store.close(); }
    }
    if (event.stage === 'eqn_news') {
      // Only the reader's systemd unit owns its enable flag; validate durable evidence here.
      const store = openEqnNewsStore(env.EQN_NEWS_DB?.trim() || getRuntimeDataPath(env, 'eqn-news', 'news.sqlite'));
      try { return revalidateEqnNewsPush(store, event, nowMs); } finally { store.close(); }
    }
    if (!isDailyBriefNewsPushEnabled(env)) return false;
    const evidence = readDailyBriefPushEvidence(event.id, env);
    return Boolean(evidence && qualifyImportantNews(evidence, nowMs)?.id === event.id && Date.parse(event.expiresAt) > nowMs);
  } };
}
export function createHynixPushSource(store: HynixPremiumPushStore): PushSourceAdapter {
  return { readAfter: store.readAfter, getBaseline: store.getBaseline, revalidate: (event, nowMs) => store.revalidate(event, nowMs) };
}
export function createSignalsPushSource(store: MarketSignalsStore): PushSourceAdapter {
  return { readAfter: store.readAfter, getBaseline: store.getBaseline, revalidate: (event, nowMs) => store.revalidate(event, nowMs) };
}
export function createHoldingPushSource(store: PushSourceAdapter): PushSourceAdapter {
  return { readAfter: (sequence, limit) => store.readAfter(sequence, limit), getBaseline: () => store.getBaseline(), revalidate: (event, nowMs) => store.revalidate(event, nowMs) };
}
export function capturePushBaseline(market: ReturnType<typeof openMarketAlertsStore>, news: PushSourceAdapter, nowMs: number, hynix?: PushSourceAdapter, signals?: PushSourceAdapter, holding?: PushSourceAdapter): DeviceBaseline {
  const baseline = market.getMarketPushBaseline();
  return { sources: { market: baseline.lastSequence, news: news.getBaseline().lastSequence, hynix: hynix?.getBaseline().lastSequence ?? 0, signals: signals?.getBaseline().lastSequence ?? 0, ...(holding ? { holding: holding.getBaseline().lastSequence } : {}) }, marketEpisodes: baseline.episodes.map(episode => ({ episodeId: episode.episodeId, highestStage: episode.highestStage })), enabledAt: new Date(nowMs).toISOString() };
}
export type PushCycleInput = {
  pushStore: WebPushStore;
  sender: WebPushSender;
  nowMs: number;
  owner: string;
  now?: () => number;
  random?: () => number;
  signal?: AbortSignal;
};

type DeliverySource = Pick<PushSourceAdapter, "readAfter" | "revalidate">;

export async function runPushSources(input: PushCycleInput, sources: Partial<Record<PushSourceKind, DeliverySource>>, skipNews = false) {
  const started = Date.now();
  const now = input.now ?? (() => input.nowMs + Date.now() - started);
  const result = { marketSent: 0, newsSent: 0, hynixSent: 0, signalsSent: 0, expired: 0, failed: 0,
    ...(sources.holding ? { holdingSent: 0 } : {}), ...(sources.ops ? { opsSent: 0 } : {}) };
  const sentKeys = { market: "marketSent", news: "newsSent", hynix: "hynixSent", signals: "signalsSent",
    holding: "holdingSent", ops: "opsSent" } as const;
  const authErrors = new Set<string>();
  const kinds = Object.keys(sources) as PushSourceKind[];
  for (const kind of kinds) {
    const adapter = sources[kind];
    if (!adapter || (kind === "news" && skipNews) || input.signal?.aborted) continue;
    let cursor = input.pushStore.readSourceCursor(kind);
    while (!input.signal?.aborted) {
      const events = adapter.readAfter(cursor, 1000);
      if (!events.length) break;
      const update = input.pushStore.ingestSourceEventsAndAdvanceCursor(kind, events, cursor, now());
      if (update.cursor <= cursor) break;
      cursor = update.cursor;
      if (kind === "holding" || events.length < 1000) break;
    }
  }
  const claim = (kind: PushSourceKind) => input.pushStore.claimDeliveries({ kind,
    limit: kind === "market" || kind === "ops" ? 3 : kind === "news" ? NEWS_PUSH_PARALLEL : 1,
    leaseOwner: input.owner, leaseMs: 30000, nowMs: now() });
  const jobs = input.signal?.aborted ? [] : kinds.filter(kind => sources[kind]).flatMap(claim);
  const deliver = async (job: (typeof jobs)[number]) => {
    const current = now();
    const kind = job.event.source;
    const adapter = kind === "test" ? undefined : sources[kind];
    if (!adapter || kind === "test") return;
    if (input.signal?.aborted || !input.pushStore.isDeliveryActive({ ...job, nowMs: current })) return;
    const ttlSeconds = Math.floor((Date.parse(job.event.expiresAt) - current) / 1000);
    if (ttlSeconds <= 0 || !adapter.revalidate(job.event, current)) {
      if (input.pushStore.expireDelivery({ ...job, nowMs: current, reason: 'source_no_longer_qualified' })) result.expired++; return;
    }
    if (!input.pushStore.isDeliveryActive({ ...job, nowMs: now() })) return;
    const remainingMs = Date.parse(job.event.expiresAt) - now();
    const sent = await input.sender.send(job.subscription, job.event, { ttlSeconds, urgency: kind === 'news' ? 'normal' : 'high', timeoutMs: 10000, expiresAtMs: Date.now() + remainingMs, signal: input.signal });
    const finished = now();
    if (sent.kind === 'accepted') {
      if (input.pushStore.finishDelivery({ ...job, nowMs: finished })) {
        const key = sentKeys[kind];
        result[key] = (result[key] ?? 0) + 1;
      }
    } else if (sent.kind === 'gone') {
      input.pushStore.invalidateSubscription({ deviceId: job.deviceId, epoch: job.epoch, nowMs: finished }); result.failed++;
    } else if (sent.kind === 'retry') {
      const delay = sent.retryAfterMs ?? [5000, 15000, 30000][Math.min(job.attempts - 1, 2)];
      const nextAttemptAt = finished + Math.max(1000, delay) + Math.floor((input.random ?? Math.random)() * 500);
      if (nextAttemptAt >= Date.parse(job.event.expiresAt) - 1000) { input.pushStore.expireDelivery({ ...job, nowMs: finished, reason: 'retry_after_expiry' }); result.expired++; }
      else input.pushStore.retryDelivery({ ...job, nowMs: finished, nextAttemptAt, errorCode: sent.errorCode ?? 'push_retry' }); result.failed++;
    } else {
      input.pushStore.expireDelivery({ ...job, nowMs: finished, reason: sent.errorCode ?? 'push_rejected' }); result.failed++;
      if (sent.errorCode === 'push_auth_failed' || sent.errorCode === 'push_not_configured') authErrors.add(sent.errorCode);
    }
  };
  await Promise.all(jobs.map(deliver));
  // Drain news in this cycle: an ApeWire flash ahead of an EquationNews item no longer pushes it to a later cycle.
  for (let round = 0; sources.news && round < NEWS_DRAIN_ROUNDS && !input.signal?.aborted; round++) {
    const more = claim("news");
    if (!more.length) break;
    await Promise.all(more.map(deliver));
  }
  return { result, errorCode: [...authErrors].at(-1) ?? null, finishedAt: now() };
}

export async function runWebPushCycle(input: PushCycleInput & {
  marketSource: PushSourceAdapter;
  newsSource: PushSourceAdapter;
  hynixSource?: PushSourceAdapter;
  signalsSource?: PushSourceAdapter;
  holdingSource?: PushSourceAdapter;
  opsSource?: DeliverySource;
  readNews?: boolean;
}) {
  const { result, errorCode, finishedAt } = await runPushSources(input, {
    market: input.marketSource, news: input.newsSource, hynix: input.hynixSource,
    signals: input.signalsSource, holding: input.holdingSource, ops: input.opsSource,
  }, input.readNews === false);
  const previousError = input.pushStore.readWorkerHealth()?.errorCode;
  const sent = result.marketSent + result.newsSent + result.hynixSent + result.signalsSent +
    (result.holdingSent ?? 0) + (result.opsSent ?? 0);
  const workerError = errorCode ?? (previousError === "push_auth_failed" && sent === 0 ? previousError : null);
  input.pushStore.setWorkerHealth({ status: workerError ? "error" : "live",
    updatedAt: new Date(finishedAt).toISOString(), errorCode: workerError, counts: input.pushStore.readDeliveryCounts() });
  return result;
}
