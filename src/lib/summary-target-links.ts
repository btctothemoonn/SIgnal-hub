import type { AlphaSummarySnapshot, AlphaSummaryTarget } from "./alpha-summary.ts";
import { KNOWN_BRIEF_TICKER_PATTERNS, TICKER_STOPWORDS } from "./daily-investment-brief.ts";
import { TRADFI_MENTIONS } from "./eqn-news-core.ts";
import { COMMODITIES, getEqnMarketClient, resolveEqnAsset, type EqnMarketRequest } from "./eqn-news-market.ts";
import {
  ASIA_AI_WATCHLIST,
  ASIA_WATCH_SYMBOLS,
  US_WATCHLIST,
  US_WATCH_SYMBOLS,
  WATCH_CATEGORIES,
} from "./equity-watchlist.ts";
import { newsPositionSymbol, normalizeNewsSymbol, parseNewsMarketSymbol } from "./news-terminal-client.ts";

const PAIR_SUFFIX = /(?:\s*[/／]\s*|-)?(?:USDT|USDC)$/;
const ASCII_TICKER = /^[A-Z0-9]{1,20}$/;
const ASCII_TICKER_CI = /^[A-Za-z0-9]{1,20}$/;
const KNOWN_SHARE_CLASS_ROOTS = new Set(["BRK", "BF", "LEN", "HEI", "MOG", "CWEN", "UHAL"]);
const KNOWN_SHARE_CLASS_TICKERS = new Set([
  "GOOG",
  ...[...KNOWN_SHARE_CLASS_ROOTS].flatMap((root) => [`${root}A`, `${root}B`]),
]);
const SHARE_CLASS_TICKER = /^([A-Za-z]{2,5})[.-]([ABab])$/;
const DOTTED_LISTING_CODE = /^(?:xyz:)?[A-Za-z0-9]{1,10}\.[A-Za-z]{1,4}$/i;
const HL_SCALED_TICKER = /^k[A-Z][A-Z0-9]{0,19}$/;
const BINANCE_SCALED_TICKER = /^1000([A-Z][A-Z0-9]{0,15})$/;
const HAN_ONLY = /^[\p{Script=Han}]{1,12}$/u;
const PAREN_NOTE = /^(.+?)\s*[（(]([^（）()]+)[）)]\s*$/;
const MULTI_OR_SECTOR_HEADING = /[/／、，,&+]|(?:^|[\s\p{Script=Han}])(?:和|与|及)(?=[\s\p{Script=Han}])|(?:产业链|供应链|供应商|概念股?|板块|行业|生态|相关|大盘|市场|整体|主题|指数|矿企|等)$/u;
const GENERIC_WATCHLIST_LABEL = /\b(?:ETF|2x|3x)\b|杠杆|反向|相关|主题|财库/i;

const DEFAULT_METADATA_MAX_AGE_MS = 300_000;
const DEFAULT_COLD_WAIT_MS = 1_500;
const RETRY_BACKOFF_MS = 60_000;

export type SummaryTargetSection = "stocks" | "crypto";
export type ResolvedSummaryTargetMarket = {
  symbol: string;
  venue: EqnMarketRequest["venue"];
};

export type SummaryMarketMetadataClient = Pick<ReturnType<typeof getEqnMarketClient>, "metadataRows">;

type SummaryTargetLinkOptions = {
  market?: SummaryMarketMetadataClient;
  now?: () => number;
  maxAgeMs?: number;
  waitMs?: number;
  retryBackoffMs?: number;
};

type TargetCandidateSpec = {
  candidates: string[];
  failOnAmbiguous: boolean;
  /** Parenthetical code that is not statically known; overrides `candidates` only if it matches a live contract. */
  softNoteCandidate?: string;
};

const EQUITY_WATCH_BASE_SYMBOLS = new Set(
  [...US_WATCH_SYMBOLS, ...ASIA_WATCH_SYMBOLS].map((pair) => pair.replace(/USDT$/, "")),
);

const KNOWN_TRADFI_STATIC_TICKERS = new Set([
  ...EQUITY_WATCH_BASE_SYMBOLS,
  ...KNOWN_SHARE_CLASS_TICKERS,
  ...COMMODITIES.map((entry) => entry.binance),
  ...TRADFI_MENTIONS.map(([symbol]) => symbol),
]);

const KNOWN_CRYPTO_STATIC_TICKERS = new Set(
  KNOWN_BRIEF_TICKER_PATTERNS.map(([symbol]) => symbol).filter((symbol) => !EQUITY_WATCH_BASE_SYMBOLS.has(symbol)),
);

// Common English primary names (and concise Chinese aliases) for equities already on US_WATCHLIST / ASIA_AI_WATCHLIST
// whose board labels are Chinese-only or abbreviated (e.g. GOOGL labeled "谷歌" -> also match "Alphabet" / "Google").
const EQUITY_PRIMARY_NAME_ALIASES: ReadonlyArray<readonly [ticker: string, aliases: readonly string[]]> = [
  ["GOOGL", ["Alphabet", "Google"]],
  ["META", ["Meta Platforms"]],
  ["AMZN", ["Amazon"]],
  ["ORCL", ["Oracle"]],
  ["BABA", ["Alibaba"]],
  ["BRKB", ["Berkshire", "Berkshire Hathaway", "伯克希尔", "伯克希尔哈撒韦"]],
  ["LLY", ["Eli Lilly"]],
  ["WMT", ["Walmart"]],
  ["JPM", ["JPMorgan", "JPMorgan Chase", "JP Morgan"]],
  ["XOM", ["ExxonMobil", "Exxon Mobil", "Exxon"]],
  ["JNJ", ["Johnson & Johnson"]],
  ["ABBV", ["AbbVie"]],
  ["AVGO", ["Broadcom"]],
  ["INTC", ["Intel"]],
  ["QCOM", ["Qualcomm"]],
  ["TXN", ["Texas Instruments"]],
  ["STM", ["STMicroelectronics"]],
  ["SNPS", ["Synopsys", "新思科技"]],
  ["TSM", ["Taiwan Semiconductor"]],
  ["AMAT", ["Applied Materials"]],
  ["LRCX", ["Lam Research", "泛林集团"]],
  ["KLAC", ["KLA", "KLA Corp"]],
  ["TER", ["Teradyne"]],
  ["MU", ["Micron", "Micron Technology"]],
  ["SNDK", ["SanDisk"]],
  ["WDC", ["Western Digital"]],
  ["STX", ["Seagate", "Seagate Technology"]],
  ["ANET", ["Arista Networks"]],
  ["AAOI", ["Applied Optoelectronics"]],
  ["GLW", ["Corning"]],
  ["CSCO", ["Cisco", "Cisco Systems"]],
  ["NOK", ["Nokia"]],
  ["SMCI", ["Supermicro", "Super Micro", "Super Micro Computer"]],
  ["DELL", ["Dell", "Dell Technologies"]],
  ["HPE", ["Hewlett Packard Enterprise"]],
  ["VRT", ["Vertiv"]],
  ["ETN", ["Eaton"]],
  ["CEG", ["Constellation Energy"]],
  ["CCJ", ["Cameco"]],
  ["FLNC", ["Fluence", "Fluence Energy"]],
  ["ACN", ["Accenture"]],
  ["PANW", ["Palo Alto Networks"]],
  ["ASTS", ["AST SpaceMobile"]],
  ["SKHYNIX", ["SK Hynix"]],
  ["SAMSUNG", ["Samsung Electronics"]],
  ["SAMSUNGEM", ["Samsung Electro-Mechanics"]],
  ["MEDIATEK", ["MediaTek"]],
  ["FOXCONN", ["Foxconn", "Hon Hai", "富士康"]],
  ["MOONSHOT", ["Moonshot", "Moonshot AI"]],
  ["ZHIPU", ["Zhipu", "Zhipu AI"]],
];

const WATCHLIST_NAME_INDEX = buildWatchlistNameIndex();
const COMMODITY_NAME_INDEX = buildCommodityNameIndex();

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
  for (const [ticker, aliases] of EQUITY_PRIMARY_NAME_ALIASES) {
    if (!EQUITY_WATCH_BASE_SYMBOLS.has(ticker)) continue;
    for (const alias of aliases) register(ticker, alias);
  }
  return index;
}

function buildCommodityNameIndex(): Map<string, string> {
  const index = new Map<string, string>();
  for (const entry of COMMODITIES) {
    for (const name of entry.names) {
      index.set(name.trim().toLowerCase(), entry.binance);
    }
  }
  return index;
}

function fullMatch(text: string, pattern: RegExp): boolean {
  const match = text.match(pattern);
  return Boolean(match && match[0].trim().length === text.length);
}

function parseShareClassTicker(raw: string): string | null {
  const match = raw.match(SHARE_CLASS_TICKER);
  if (!match) return null;
  const prefix = match[1].toUpperCase();
  if (!KNOWN_SHARE_CLASS_ROOTS.has(prefix) || TICKER_STOPWORDS.has(prefix)) return null;
  return `${prefix}${match[2].toUpperCase()}`;
}

function parseExplicitTicker(
  raw: string,
  section: SummaryTargetSection,
  { caseInsensitive = false }: { caseInsensitive?: boolean } = {},
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const noDollar = trimmed.startsWith("$") ? trimmed.slice(1).trim() : trimmed;
  if (!noDollar) return null;

  if (/^xyz:/i.test(noDollar)) {
    if (section === "crypto") return null;
    const normalized = normalizeNewsSymbol(noDollar);
    const inner = normalized.slice(4);
    const commodity = COMMODITY_NAME_INDEX.get(inner.toLowerCase());
    if (commodity) return `xyz:${commodity}`;
    const shareClass = parseShareClassTicker(inner);
    if (shareClass) return `xyz:${shareClass}`;
    if (!ASCII_TICKER.test(inner) || !/[A-Z]/.test(inner) || TICKER_STOPWORDS.has(inner)) return null;
    return parseNewsMarketSymbol(normalized) ?? null;
  }

  // Hyperliquid scaled crypto spelling (e.g. kPEPE, kSHIB) -> canonical PEPE, SHIB.
  if (section === "crypto" && HL_SCALED_TICKER.test(noDollar)) {
    const canonical = newsPositionSymbol(noDollar, "hyperliquid");
    return canonical && !TICKER_STOPWORDS.has(canonical) ? canonical : null;
  }

  const hadQuoteSuffix = PAIR_SUFFIX.test(noDollar);
  const base = hadQuoteSuffix ? noDollar.replace(PAIR_SUFFIX, "").trim() : noDollar;
  if (!base) return null;

  // Explicit quote-suffixed Han perpetual (e.g. 龙虾USDT) in crypto.
  if (section === "crypto" && hadQuoteSuffix && HAN_ONLY.test(base)) {
    return parseNewsMarketSymbol(base) ?? null;
  }

  // Only known multi-class equity tickers (e.g. BRK.A, BRK-A, BRK.B) strip dot/hyphen separators;
  // other dotted exchange-suffix codes (e.g. GOOG.L) stay unlinked without an exact match.
  if (section === "stocks") {
    const shareClass = parseShareClassTicker(base);
    if (shareClass) return `xyz:${shareClass}`;
  }

  const normalizedBase = caseInsensitive ? base.toUpperCase() : base;
  const pattern = caseInsensitive ? ASCII_TICKER_CI : ASCII_TICKER;
  if (!pattern.test(base) || !/[A-Z]/.test(normalizedBase)) return null;
  const canonical = section === "crypto" ? normalizedBase.replace(BINANCE_SCALED_TICKER, "$1") : normalizedBase;
  if (TICKER_STOPWORDS.has(canonical)) return null;
  return section === "stocks" ? `xyz:${canonical}` : canonical;
}

function isExactWatchlistName(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) return false;
  return WATCHLIST_NAME_INDEX.has(lower) || WATCHLIST_NAME_INDEX.has(lower.replace(/\s+/g, ""));
}

function extractAliasSpec(
  head: string,
  section: SummaryTargetSection,
  { allowSpeculativeHan = true }: { allowSpeculativeHan?: boolean } = {},
): TargetCandidateSpec {
  const trimmed = head.trim();
  if (!trimmed || (MULTI_OR_SECTOR_HEADING.test(trimmed) && !(section === "stocks" && isExactWatchlistName(trimmed)))) {
    return { candidates: [], failOnAmbiguous: false };
  }

  const out: string[] = [];
  let failOnAmbiguous = false;
  const add = (symbol: string) => {
    const bare = symbol.replace(/^xyz:/, "");
    if (!bare || TICKER_STOPWORDS.has(bare)) return;
    const formatted = section === "stocks" ? `xyz:${bare}` : bare;
    if (!out.includes(formatted)) out.push(formatted);
  };

  if (section === "stocks") {
    const lower = trimmed.toLowerCase();
    const compact = lower.replace(/\s+/g, "");
    const watchlistHits = [
      ...(WATCHLIST_NAME_INDEX.get(lower) ?? []),
      ...(compact !== lower ? (WATCHLIST_NAME_INDEX.get(compact) ?? []) : []),
    ];
    const uniqueWatchlist = [...new Set(watchlistHits)];
    if (uniqueWatchlist.length > 1) failOnAmbiguous = true;
    for (const symbol of uniqueWatchlist) add(symbol);

    const commodity = COMMODITY_NAME_INDEX.get(lower);
    if (commodity) add(commodity);

    // Full-string match only against existing news TradFi mentions and daily-brief patterns.
    for (const [symbol, pattern] of TRADFI_MENTIONS) {
      if (fullMatch(trimmed, pattern)) add(symbol);
    }
    for (const [symbol, pattern] of KNOWN_BRIEF_TICKER_PATTERNS) {
      if (fullMatch(trimmed, pattern)) add(symbol);
    }
    return { candidates: out, failOnAmbiguous };
  }

  // Crypto section: reuse existing non-equity brief patterns (full-string match only).
  for (const [symbol, pattern] of KNOWN_BRIEF_TICKER_PATTERNS) {
    if (EQUITY_WATCH_BASE_SYMBOLS.has(symbol)) continue;
    if (fullMatch(trimmed, pattern)) add(symbol);
  }
  // Allow exact Han crypto contract names (e.g. "龙虾") to be verified strictly against crypto perpetual metadata,
  // excluding already-aliased names and known equity names so company names never turn into coins.
  if (allowSpeculativeHan && !out.length && HAN_ONLY.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    const isKnownEquityName =
      WATCHLIST_NAME_INDEX.has(lower) ||
      COMMODITY_NAME_INDEX.has(lower) ||
      TRADFI_MENTIONS.some(([, pattern]) => fullMatch(trimmed, pattern));
    if (!isKnownEquityName) {
      const parsed = parseNewsMarketSymbol(trimmed);
      if (parsed) out.push(parsed);
    }
  }
  return { candidates: out, failOnAmbiguous: false };
}

function isAliasOnlyToken(text: string, ticker: string, section: SummaryTargetSection): boolean {
  const aliases = extractAliasSpec(text, section).candidates;
  return aliases.length > 0 && !aliases.includes(ticker);
}

function isKnownStaticTicker(rawNote: string, ticker: string, section: SummaryTargetSection): boolean {
  if (/^\$?xyz:/i.test(rawNote.trim())) return true;
  const bare = ticker.replace(/^xyz:/, "");
  return section === "stocks"
    ? KNOWN_TRADFI_STATIC_TICKERS.has(bare)
    : KNOWN_CRYPTO_STATIC_TICKERS.has(bare);
}

function extractSummaryTargetSpec(target: string, section: SummaryTargetSection): TargetCandidateSpec {
  const raw = target.trim();
  if (!raw) return { candidates: [], failOnAmbiguous: false };

  const parenMatch = raw.match(PAREN_NOTE);
  const head = (parenMatch ? parenMatch[1] : raw).trim();
  const note = parenMatch ? parenMatch[2].trim() : "";

  // Explicit xyz: in crypto section asks for TradFi, which crypto excludes.
  if (section === "crypto" && (/^\$?xyz:/i.test(head) || (note && /^\$?xyz:/i.test(note)))) {
    return { candidates: [], failOnAmbiguous: false };
  }

  const out: string[] = [];
  const add = (symbol: string | null) => {
    if (symbol && !out.includes(symbol)) out.push(symbol);
  };

  const headTicker = parseExplicitTicker(head, section);
  // Standalone or prefix dotted exchange-suffix codes (e.g. "GOOG.L", "xyz:GOOG.L", "GOOG.L（Alphabet）") stay plain text.
  if (!headTicker && DOTTED_LISTING_CODE.test(head)) {
    return { candidates: [], failOnAmbiguous: false };
  }

  // Reject multi-target / sector headings before inspecting parenthetical notes (e.g. "英伟达供应链（NVDA）").
  if (!headTicker && MULTI_OR_SECTOR_HEADING.test(head) && !(section === "stocks" && isExactWatchlistName(head))) {
    return { candidates: [], failOnAmbiguous: false };
  }

  const strictNoteTicker = note ? parseExplicitTicker(note, section) : null;
  const noteTicker = strictNoteTicker ?? (note ? parseExplicitTicker(note, section, { caseInsensitive: true }) : null);
  const noteIsConcreteCode = Boolean(noteTicker && !isAliasOnlyToken(note, noteTicker, section));
  const headIsNameOrAlias = !headTicker || isAliasOnlyToken(head, headTicker, section);

  // Company name comes first; parenthetical codes override only when they are statically known
  // (watchlist / known share-class / explicit xyz:, case-insensitive) or written in original uppercase
  // (matching a live contract). Lowercase/mixed-case non-static words (meme, gas, people, on, nasdaq,
  // adr, Earnings) and local exchange codes (000660.KS, 2330.TW, 9988.HK, GOOG.L) fall back to the company/coin name.
  if (noteIsConcreteCode && noteTicker && headIsNameOrAlias) {
    if (isKnownStaticTicker(note, noteTicker, section)) {
      add(noteTicker);
      return { candidates: out, failOnAmbiguous: false };
    }
    const fallbackSpec: TargetCandidateSpec = headTicker
      ? {
          candidates: [
            headTicker,
            ...extractAliasSpec(head, section, { allowSpeculativeHan: false }).candidates.filter((s) => s !== headTicker),
          ],
          failOnAmbiguous: false,
        }
      : extractAliasSpec(head, section, { allowSpeculativeHan: false });
    if (!fallbackSpec.candidates.length) {
      add(noteTicker);
      return { candidates: out, failOnAmbiguous: false };
    }
    return strictNoteTicker ? { ...fallbackSpec, softNoteCandidate: strictNoteTicker } : fallbackSpec;
  }

  if (headTicker) {
    add(headTicker);
    // Keep alias fallbacks for all-caps company/coin names like "NVIDIA", "TSMC", "BITCOIN", "ALPHABET".
    for (const alias of extractAliasSpec(head, section).candidates) add(alias);
    return { candidates: out, failOnAmbiguous: false };
  }

  if (strictNoteTicker) {
    add(strictNoteTicker);
    for (const alias of extractAliasSpec(note, section).candidates) add(alias);
    return { candidates: out, failOnAmbiguous: false };
  }

  return extractAliasSpec(head, section);
}

/**
 * Extracts ordered candidate contract symbols from an AI summary target heading for a specific section.
 * - `stocks` targets are always TradFi-scoped with the `xyz:` prefix so they never resolve to same-named coins.
 * - `crypto` targets never carry `xyz:` and only match crypto perpetuals.
 */
export function extractSummaryTargetCandidates(
  target: string,
  section: SummaryTargetSection = "stocks",
): string[] {
  return extractSummaryTargetSpec(target, section).candidates;
}

function filterCryptoMetadataRows(venue: EqnMarketRequest["venue"], rows: readonly unknown[]): unknown[] {
  return rows.filter((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const record = row as Record<string, unknown>;
    return venue === "binance"
      ? record.contractType === "PERPETUAL"
      : typeof record.name === "string" && !record.name.startsWith("xyz:");
  });
}

function matchCandidateOnVenue(
  candidate: string,
  section: SummaryTargetSection,
  venue: EqnMarketRequest["venue"],
  rows: readonly unknown[],
): string | null {
  if (!rows.length) return null;
  if (section === "stocks") {
    const query = candidate.startsWith("xyz:") ? candidate : `xyz:${candidate}`;
    return resolveEqnAsset(query, venue, rows as unknown[]) ? query : null;
  }
  if (candidate.startsWith("xyz:")) return null;
  const cryptoRows = filterCryptoMetadataRows(venue, rows);
  return resolveEqnAsset(candidate, venue, cryptoRows) ? candidate : null;
}

/**
 * Unified contract lookup used by both unit tests and summary API decoration.
 * Prefers Binance over Hyperliquid, enforces section asset-class boundaries (`stocks` -> TradFi `xyz:`,
 * `crypto` -> crypto perpetual only), and degrades to `null` when an alias is ambiguous across multiple live contracts.
 */
export function resolveSummaryTargetMarket(
  target: string,
  section: SummaryTargetSection,
  metadata: { binance?: readonly unknown[] | null; hyperliquid?: readonly unknown[] | null },
): ResolvedSummaryTargetMarket | null {
  const { candidates, failOnAmbiguous, softNoteCandidate } = extractSummaryTargetSpec(target, section);
  if (!candidates.length && !softNoteCandidate) return null;

  if (softNoteCandidate) {
    for (const venue of ["binance", "hyperliquid"] as const) {
      const rows = metadata[venue];
      if (!rows?.length) continue;
      const matched = matchCandidateOnVenue(softNoteCandidate, section, venue, rows);
      if (matched) return { symbol: matched, venue };
    }
  }

  for (const venue of ["binance", "hyperliquid"] as const) {
    const rows = metadata[venue];
    if (!rows?.length) continue;
    if (failOnAmbiguous) {
      const matched = candidates
        .map((candidate) => matchCandidateOnVenue(candidate, section, venue, rows))
        .filter((value): value is string => Boolean(value));
      if (matched.length > 1) return null;
      if (matched.length === 1) return { symbol: matched[0], venue };
      continue;
    }
    for (const candidate of candidates) {
      const matched = matchCandidateOnVenue(candidate, section, venue, rows);
      if (matched) return { symbol: matched, venue };
    }
  }
  return null;
}

type VenueColdState = {
  inFlight?: Promise<unknown[] | null>;
  timedOut?: boolean;
  failureUntil?: number;
};

const venueColdStates = new WeakMap<
  SummaryMarketMetadataClient,
  Partial<Record<EqnMarketRequest["venue"], VenueColdState>>
>();

function getVenueColdState(
  market: SummaryMarketMetadataClient,
  venue: EqnMarketRequest["venue"],
): VenueColdState {
  let perMarket = venueColdStates.get(market);
  if (!perMarket) {
    perMarket = {};
    venueColdStates.set(market, perMarket);
  }
  let state = perMarket[venue];
  if (!state) {
    state = {};
    perMarket[venue] = state;
  }
  return state;
}

async function readVenueRowsWithBudget(
  market: SummaryMarketMetadataClient,
  venue: EqnMarketRequest["venue"],
  {
    now,
    maxAgeMs,
    retryBackoffMs,
    deadline,
  }: { now: () => number; maxAgeMs: number; retryBackoffMs: number; deadline: number },
): Promise<unknown[] | null> {
  // Always read already-cached rows first with zero wait.
  const cachedRows = await market.metadataRows(venue, {
    maxAgeMs,
    retryBackoffMs,
    skipColdFetch: true,
  });
  if (cachedRows !== null) return cachedRows;

  const state = getVenueColdState(market, venue);
  if ((state.failureUntil ?? 0) > now()) return null;

  if (!state.inFlight) {
    state.timedOut = false;
    const flight = market
      .metadataRows(venue, { maxAgeMs, retryBackoffMs, skipColdFetch: false })
      .then(
        (rows) => {
          state.failureUntil = 0;
          return rows;
        },
        () => {
          state.failureUntil = now() + retryBackoffMs;
          return null;
        },
      )
      .finally(() => {
        if (state.inFlight === flight) {
          state.inFlight = undefined;
          state.timedOut = false;
        }
      });
    state.inFlight = flight;
  }

  // After a cold timeout, subsequent requests skip waiting while the in-flight fetch finishes warming cache.
  if (state.timedOut) return null;

  const remaining = deadline - now();
  if (remaining <= 0) {
    state.timedOut = true;
    return null;
  }

  const SENTINEL = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      state.inFlight,
      new Promise<typeof SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(SENTINEL), remaining);
      }),
    ]);
    if (result === SENTINEL) {
      state.timedOut = true;
      return null;
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Server-side display-only decoration: attaches section-aware `symbol` (and `venue: "hyperliquid"`
 * for Hyperliquid-only contracts) using shared cached metadata in `eqn-news-market.ts`.
 */
export async function withSummaryTargetSymbols(
  snapshot: AlphaSummarySnapshot,
  options: SummaryTargetLinkOptions = {},
): Promise<AlphaSummarySnapshot> {
  const summary = snapshot.summary;
  if (!summary) return snapshot;

  const entries: Array<{ section: SummaryTargetSection; target: string; key: string }> = [];
  const seen = new Set<string>();
  for (const [section, groups] of [
    ["stocks", summary.stocks],
    ["crypto", summary.crypto],
  ] as const) {
    for (const group of groups ?? []) {
      const key = `${section}\0${group.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ section, target: group.target, key });
    }
  }
  if (!entries.length) return snapshot;

  const hasCandidates = entries.filter(
    (entry) => extractSummaryTargetSpec(entry.target, entry.section).candidates.length > 0,
  );
  if (!hasCandidates.length) return snapshot;

  const market = options.market ?? getEqnMarketClient();
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_METADATA_MAX_AGE_MS;
  const waitMs = options.waitMs ?? DEFAULT_COLD_WAIT_MS;
  const retryBackoffMs = options.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const deadline = now() + Math.max(0, waitMs);

  const binanceRows = await readVenueRowsWithBudget(market, "binance", {
    now,
    maxAgeMs,
    retryBackoffMs,
    deadline,
  });

  const needsHyperliquid = hasCandidates.some(
    (entry) => !resolveSummaryTargetMarket(entry.target, entry.section, { binance: binanceRows }),
  );

  const hlRows = needsHyperliquid
    ? await readVenueRowsWithBudget(market, "hyperliquid", {
        now,
        maxAgeMs,
        retryBackoffMs,
        deadline,
      })
    : null;

  const resolved = new Map<string, ResolvedSummaryTargetMarket>();
  for (const entry of hasCandidates) {
    const matched = resolveSummaryTargetMarket(entry.target, entry.section, {
      binance: binanceRows,
      hyperliquid: hlRows,
    });
    if (matched) resolved.set(entry.key, matched);
  }

  const decorate = (
    groups: AlphaSummaryTarget[] | undefined,
    section: SummaryTargetSection,
  ): AlphaSummaryTarget[] | undefined =>
    groups?.map((group) => {
      const matched = resolved.get(`${section}\0${group.target}`);
      if (matched) {
        const { venue: _oldVenue, ...rest } = group;
        void _oldVenue;
        return {
          ...rest,
          symbol: matched.symbol,
          ...(matched.venue === "hyperliquid" ? { venue: "hyperliquid" as const } : {}),
        };
      }
      if (!("symbol" in group) && !("venue" in group)) return group;
      const { symbol: _removedSymbol, venue: _removedVenue, ...rest } = group;
      void _removedSymbol;
      void _removedVenue;
      return rest;
    });

  return {
    ...snapshot,
    summary: {
      ...summary,
      ...(summary.stocks ? { stocks: decorate(summary.stocks, "stocks") } : {}),
      ...(summary.crypto ? { crypto: decorate(summary.crypto, "crypto") } : {}),
    },
  };
}
