import type { AlphaSummarySnapshot, AlphaSummaryTarget } from "./alpha-summary.ts";
import { KNOWN_BRIEF_TICKER_PATTERNS, TICKER_STOPWORDS } from "./daily-investment-brief.ts";
import { inferEqnNewsCoins } from "./eqn-news-core.ts";
import { getEqnMarketClient, resolveEqnAsset, type EqnMarketRequest } from "./eqn-news-market.ts";
import { ASIA_AI_WATCHLIST, US_WATCHLIST, WATCH_CATEGORIES } from "./equity-watchlist.ts";

const SCALED_PREFIX = /^1000(PEPE|SHIB|BONK|FLOKI|LUNC|XEC)$/;
const PAIR_SUFFIX = /(?:\s*[/／]\s*|-)?(?:USDT|USDC)$/;
const EXPLICIT_TICKER = /^[A-Z0-9]{1,20}$/;
const PAREN_NOTE = /^(.+?)\s*[（(]([^（）()]+)[）)]\s*$/;
const MULTI_OR_SECTOR_HEADING = /[/／、，,&+]|(?:^|[\s\p{Script=Han}])(?:和|与|及)(?=[\s\p{Script=Han}])|(?:产业链|供应链|概念股?|板块|行业|生态|相关|大盘|市场|整体|主题|指数|矿企|等)$/u;
const GENERIC_WATCHLIST_LABEL = /\b(?:ETF|2x|3x)\b|杠杆|反向|相关|主题|财库/i;

const DEFAULT_METADATA_MAX_AGE_MS = 300_000;
const DEFAULT_COLD_WAIT_MS = 1_500;
const COLD_FAILURE_BACKOFF_MS = 60_000;

export type SummaryMarketMetadataClient = Pick<ReturnType<typeof getEqnMarketClient>, "metadataRows">;

type SummaryTargetLinkOptions = {
  market?: SummaryMarketMetadataClient;
  now?: () => number;
  maxAgeMs?: number;
  waitMs?: number;
};

const WATCHLIST_NAME_INDEX = buildWatchlistNameIndex();

function buildWatchlistNameIndex(): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const register = (ticker: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed || GENERIC_WATCHLIST_LABEL.test(trimmed)) return;
    const keys = new Set([trimmed.toLowerCase(), trimmed.replace(/\s+/g, "").toLowerCase()]);
    for (const key of keys) {
      const list = index.get(key) ?? [];
      if (!list.includes(ticker)) list.push(ticker);
      index.set(key, list);
    }
  };
  for (const category of WATCH_CATEGORIES) {
    for (const [ticker, name] of US_WATCHLIST[category]) register(ticker, name);
  }
  for (const [ticker, name] of ASIA_AI_WATCHLIST) register(ticker, name);
  return index;
}

function parseExplicitTicker(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const noDollar = trimmed.startsWith("$") ? trimmed.slice(1).trim() : trimmed;
  const base = noDollar.replace(PAIR_SUFFIX, "");
  if (!EXPLICIT_TICKER.test(base) || !/[A-Z]/.test(base)) return null;
  const canonical = base.replace(SCALED_PREFIX, "$1");
  return TICKER_STOPWORDS.has(canonical) ? null : canonical;
}

function extractAliasCandidates(head: string): string[] {
  const trimmed = head.trim();
  if (!trimmed || MULTI_OR_SECTOR_HEADING.test(trimmed)) return [];

  const out: string[] = [];
  const add = (symbol: string) => {
    if (symbol && !TICKER_STOPWORDS.has(symbol) && !out.includes(symbol)) out.push(symbol);
  };

  // Reuse existing equity watchlist company names (US + Asian AI board).
  const lower = trimmed.toLowerCase();
  const compact = lower.replace(/\s+/g, "");
  for (const symbol of WATCHLIST_NAME_INDEX.get(lower) ?? []) add(symbol);
  if (compact !== lower) {
    for (const symbol of WATCHLIST_NAME_INDEX.get(compact) ?? []) add(symbol);
  }

  // Reuse existing daily-brief patterns only when the alias covers the entire heading.
  for (const [symbol, pattern] of KNOWN_BRIEF_TICKER_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match && match[0].trim().length === trimmed.length) add(symbol);
  }

  // Reuse existing news entity/instrument parser (e.g. 英伟达/辉达 -> NVDA, 微策略 -> MSTR).
  const inferred = inferEqnNewsCoins(trimmed, trimmed);
  if (inferred.length === 1) add(inferred[0].symbol);

  return out;
}

/**
 * Extracts ordered candidate contract symbols from an AI summary target heading.
 * - Leading uppercase ticker before optional parentheses is used directly (e.g. "NVDA（英伟达）" -> ["NVDA"]).
 * - Pure Chinese / company names reuse existing project alias tables (watchlist, brief patterns, news parser).
 */
export function extractSummaryTargetCandidates(target: string): string[] {
  const raw = target.trim();
  if (!raw) return [];

  const parenMatch = raw.match(PAREN_NOTE);
  const head = (parenMatch ? parenMatch[1] : raw).trim();
  const note = parenMatch ? parenMatch[2].trim() : "";

  const out: string[] = [];
  const add = (symbol: string | null) => {
    if (symbol && !out.includes(symbol)) out.push(symbol);
  };

  const headTicker = parseExplicitTicker(head);
  if (headTicker) {
    add(headTicker);
    // Keep alias fallbacks for all-caps company/coin names like "NVIDIA", "TSMC", "BITCOIN".
    for (const alias of extractAliasCandidates(head)) add(alias);
    return out;
  }

  if (MULTI_OR_SECTOR_HEADING.test(head)) return [];

  for (const alias of extractAliasCandidates(head)) add(alias);
  if (note) add(parseExplicitTicker(note));
  return out;
}

/**
 * Pure contract lookup reusing `resolveEqnAsset` across cached Binance and Hyperliquid metadata.
 */
export function resolveSummaryTargetSymbol(
  target: string,
  metadata: { binance?: readonly unknown[] | null; hyperliquid?: readonly unknown[] | null },
): string | null {
  const candidates = extractSummaryTargetCandidates(target);
  if (!candidates.length) return null;
  const binanceRows = Array.isArray(metadata.binance) ? (metadata.binance as unknown[]) : [];
  const hlRows = Array.isArray(metadata.hyperliquid) ? (metadata.hyperliquid as unknown[]) : [];
  for (const candidate of candidates) {
    if (binanceRows.length && resolveEqnAsset(candidate, "binance", binanceRows)) return candidate;
    if (hlRows.length && resolveEqnAsset(candidate, "hyperliquid", hlRows)) return candidate;
  }
  return null;
}

const coldFailureBackoff = new WeakMap<
  SummaryMarketMetadataClient,
  Partial<Record<EqnMarketRequest["venue"], number>>
>();

async function readCachedVenueRows(
  market: SummaryMarketMetadataClient,
  venue: EqnMarketRequest["venue"],
  { now, maxAgeMs, waitMs }: { now: () => number; maxAgeMs: number; waitMs: number },
): Promise<unknown[] | null> {
  const backoff = coldFailureBackoff.get(market);
  const skipColdFetch = (backoff?.[venue] ?? 0) > now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const task = market.metadataRows(venue, { maxAgeMs, skipColdFetch }).then(
      (rows) => {
        if (rows) {
          const record = coldFailureBackoff.get(market);
          if (record) delete record[venue];
        }
        return rows;
      },
      () => {
        const record = coldFailureBackoff.get(market) ?? {};
        record[venue] = now() + COLD_FAILURE_BACKOFF_MS;
        coldFailureBackoff.set(market, record);
        return null;
      },
    );
    if (waitMs <= 0) return await task;
    return await Promise.race([
      task,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Server-side display-only decoration: attaches `symbol` to targets that have an active
 * Binance or Hyperliquid contract, using the shared cached metadata in `eqn-news-market.ts`.
 */
export async function withSummaryTargetSymbols(
  snapshot: AlphaSummarySnapshot,
  options: SummaryTargetLinkOptions = {},
): Promise<AlphaSummarySnapshot> {
  const summary = snapshot.summary;
  if (!summary) return snapshot;
  const allTargets = [...(summary.stocks ?? []), ...(summary.crypto ?? [])];
  if (!allTargets.length) return snapshot;

  const candidatesByTarget = new Map<string, string[]>();
  let hasAnyCandidate = false;
  for (const item of allTargets) {
    if (candidatesByTarget.has(item.target)) continue;
    const candidates = extractSummaryTargetCandidates(item.target);
    candidatesByTarget.set(item.target, candidates);
    if (candidates.length) hasAnyCandidate = true;
  }
  if (!hasAnyCandidate) return snapshot;

  const market = options.market ?? getEqnMarketClient();
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_METADATA_MAX_AGE_MS;
  const waitMs = options.waitMs ?? DEFAULT_COLD_WAIT_MS;

  const binanceRows = await readCachedVenueRows(market, "binance", { now, maxAgeMs, waitMs });
  const resolved = new Map<string, string>();
  let hasUnresolved = false;

  for (const [targetName, candidates] of candidatesByTarget) {
    if (!candidates.length) continue;
    const matched = binanceRows?.length
      ? candidates.find((candidate) => Boolean(resolveEqnAsset(candidate, "binance", binanceRows)))
      : undefined;
    if (matched) resolved.set(targetName, matched);
    else hasUnresolved = true;
  }

  if (hasUnresolved) {
    const hlRows = await readCachedVenueRows(market, "hyperliquid", { now, maxAgeMs, waitMs });
    if (hlRows?.length) {
      for (const [targetName, candidates] of candidatesByTarget) {
        if (!candidates.length || resolved.has(targetName)) continue;
        const matched = candidates.find((candidate) => Boolean(resolveEqnAsset(candidate, "hyperliquid", hlRows)));
        if (matched) resolved.set(targetName, matched);
      }
    }
  }

  const decorate = (groups: AlphaSummaryTarget[] | undefined): AlphaSummaryTarget[] | undefined =>
    groups?.map((group) => {
      const symbol = resolved.get(group.target);
      if (symbol) return { ...group, symbol };
      if (!("symbol" in group)) return group;
      const { symbol: _removed, ...rest } = group;
      void _removed;
      return rest;
    });

  return {
    ...snapshot,
    summary: {
      ...summary,
      ...(summary.stocks ? { stocks: decorate(summary.stocks) } : {}),
      ...(summary.crypto ? { crypto: decorate(summary.crypto) } : {}),
    },
  };
}
