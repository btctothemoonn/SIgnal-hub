// Pure frontend view model for the unified 山寨异动 (/alerts/probe) board.
// Merges Phase-1 ProbeSnapshot (reactive altcoin probe) and Phase-2 OnchainSnapshot
// (independent EVM dispersal/multisig scanner) into a single prioritized list,
// extracts structured visual inputs (Sankey, exchange bars, clickable Safe/tx links),
// and computes pure-snapshot overview tiles (with optional Step-2 market summary slot).

import type { ProbeCase, ProbeChain, ProbeSnapshot, ProbeTag } from "./altcoin-probe-types.ts";
import type { OnchainEvent, OnchainProfile, OnchainSnapshot } from "./onchain-scan-types.ts";
import { matchesSymbolQuery } from "./symbol-search.ts";

export type ProbeItemTone = "sell" | "buy" | "blue" | "neutral";
export type ProbeItemCategory = "dispersal" | "multisig" | "inflow" | "outflow" | "noise";
export type ProbeCategoryFilter = "all" | "dispersal" | "multisig" | "inflow" | "outflow";

export type ProbeStatusPill = {
  label: string;
  tone: "accent" | "blue" | "success" | "danger" | "warning" | "muted";
};

export type ProbeExchangeSlice = {
  exchange: string;
  amountTokens: number;
  amountText: string;
  transfers: number | null;
};

export type ProbeSafeEntry = {
  address: string;
  thresholdText: string | null;
  withdrawnText: string | null;
  balanceText: string | null;
  raw: string;
};

export type ProbeSourceConfidence = "confirmed_exchange" | "cross_chain_inferred" | "unknown";

export type ProbeSankeyData = {
  chain: ProbeChain;
  symbol: string;
  exchange: string | null;
  sourceConfidence: ProbeSourceConfidence;
  sourceEvidenceNote: string | null;
  sourceAddress: string | null;
  originAmount: number | null;
  distributed: number;
  remaining: number | null;
  recipients: number;
  freshRecipients: number;
  moreWithdrawn: number;
  otherIn: number;
  toExchange: number;
  otherOut: number;
  usedPriorHoldings: boolean;
  note: string;
};

export type ProbeStructuredFact = {
  icon: "time" | "info" | "bars" | "eye" | "shield";
  label: string;
  text: string;
  emphasize?: boolean;
  warn?: boolean;
};

/** Optional Step-2 HK-local market temperature summary (BTC, 7d breadth, BTC dominance). */
export type ProbeMarketSummary = {
  btc?: {
    price: number;
    change24hPct: number | null;
    sub?: string;
  } | null;
  breadth?: {
    pct7d: number;
    up7d: number;
    coins: number;
    sub?: string;
  } | null;
  dominance?: {
    btcPct: number;
    ethPct: number | null;
    change24hPct: number | null;
    sub?: string;
  } | null;
};

export type ProbeMetricTile = {
  id: string;
  label: string;
  value: string;
  badge?: string;
  badgeTone?: "success" | "danger" | "warning" | "muted";
  sub: string;
  tone?: "default" | "success" | "danger" | "warning" | "blue";
};

export type ScanHealthSummary = {
  level: "normal" | "warn" | "offline";
  label: string;
  detail: string;
  issueCount: number;
};

export type UnifiedProbeItem = {
  id: string;
  sourceKind: "probe" | "onchain";
  category: ProbeItemCategory;
  isNoise: boolean;
  noiseReason: string | null;
  /** 1 = Phase-2 active, 2 = Phase-1 confirmed, 3 = Phase-2 closed (<72h), 4 = internal sweep / pending-only */
  priorityTier: 1 | 2 | 3 | 4;
  symbol: string;
  chain: ProbeChain;
  contract: string;
  tag: string;
  tone: ProbeItemTone;
  sourceConfidence: ProbeSourceConfidence;
  sourceEvidenceNote: string | null;
  change24hPct: number | null;
  priceUsd: number | null;
  amountTokens: number | null;
  amountUsd: number | null;
  amountDisplay: string;
  amountSubDisplay: string;
  title: string;
  heading: string;
  subtitle: string;
  pathSummary: string;
  watchPoint: string;
  statusPills: ProbeStatusPill[];
  structuredFacts: ProbeStructuredFact[];
  sankey: ProbeSankeyData | null;
  exchangeBars: ProbeExchangeSlice[];
  safeEntries: ProbeSafeEntry[];
  txHashes: string[];
  derivativesSummary: string | null;
  rigorNotes: string[];
  firstSeenMs: number;
  updatedAtMs: number;
  probeCase: ProbeCase | null;
  onchainEvent: OnchainEvent | null;
};

export type ProbeFilterState = {
  query: string;
  onlyStarred: boolean;
  starredIds: ReadonlySet<string>;
  category: ProbeCategoryFilter;
  hideNoise: boolean;
};

export const CHAIN_LABELS: Record<ProbeChain, string> = {
  ethereum: "ETH",
  bsc: "BSC",
  base: "BASE",
};

export const EXPLORER_BASES: Record<ProbeChain, string> = {
  ethereum: "https://etherscan.io",
  bsc: "https://bscscan.com",
  base: "https://basescan.org",
};

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Shanghai",
});

const timeOnlyFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Shanghai",
});

const dayKeyFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "Asia/Shanghai",
});

const monthDayFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  timeZone: "Asia/Shanghai",
});

const yearFormatter = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  timeZone: "Asia/Shanghai",
});

function trimTrailingZero(text: string): string {
  return text.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function formatShanghaiDateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return dateTimeFormatter.format(ms);
}

export function formatShanghaiMonthDay(ms: number): string {
  if (!Number.isFinite(ms)) return "-- / --";
  const parts = monthDayFormatter.format(ms).split("/");
  if (parts.length === 2) return `${parts[0]} / ${parts[1]}`;
  return monthDayFormatter.format(ms);
}

export function formatShanghaiYear(ms: number): string {
  if (!Number.isFinite(ms)) return "----";
  return yearFormatter.format(ms);
}

export function formatPathTimeWindow(fromMs: number, toMs: number): string {
  if (!Number.isFinite(fromMs)) return "—";
  const start = dateTimeFormatter.format(fromMs);
  if (!Number.isFinite(toMs) || Math.abs(toMs - fromMs) < 60_000) return start;
  const sameDay = dayKeyFormatter.format(fromMs) === dayKeyFormatter.format(toMs);
  return `${start}–${sameDay ? timeOnlyFormatter.format(toMs) : dateTimeFormatter.format(toMs)}`;
}

export function shortHex(hex: string): string {
  if (hex.length <= 12) return hex;
  return `${hex.slice(0, 6)}…${hex.slice(-4)}`;
}

export function formatTokensZh(value: number | null | undefined, withUnit = true): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  let body: string;
  if (abs >= 1e8) {
    body = `${trimTrailingZero((abs / 1e8).toFixed(2))} 亿`;
  } else if (abs >= 1e4) {
    body = `${trimTrailingZero((abs / 1e4).toFixed(abs >= 1e6 ? 0 : 1))} 万`;
  } else if (abs >= 100) {
    body = Math.round(abs).toLocaleString("en-US");
  } else {
    body = trimTrailingZero(abs.toFixed(2));
  }
  return `${sign}${body}${withUnit ? "枚" : ""}`;
}

export function formatApproxUsdZh(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value < 1_000) return `≈ $${Math.round(value).toLocaleString("en-US")}`;
  if (value >= 1e8) {
    return `≈ ${trimTrailingZero((value / 1e8).toFixed(2))} 亿美元`;
  }
  const wan = value / 10_000;
  const formatted = wan >= 100 ? Math.round(wan).toLocaleString("en-US") : trimTrailingZero(wan.toFixed(wan >= 1 ? 1 : 2));
  return `≈ ${formatted} 万美元`;
}

export function formatPctSigned(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

export function formatRatio(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(2);
}

export function formatPriceUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value >= 1000) return `$${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (value >= 100) return `$${value.toFixed(2)}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${Number(value.toPrecision(4)).toString()}`;
}

export function tokenUnitsFromRaw(raw: string, decimals: number): string {
  if (!decimals) return raw;
  const value = raw.padStart(decimals + 1, "0");
  const fraction = value.slice(-decimals).replace(/0+$/, "");
  return value.slice(0, -decimals) + (fraction ? `.${fraction}` : "");
}

function parseChineseTokenQuantity(numText: string, unit: string | undefined): number | null {
  const cleaned = numText.replaceAll(",", "").trim();
  const base = Number(cleaned);
  if (!Number.isFinite(base)) return null;
  if (unit === "亿") return base * 1e8;
  if (unit === "万") return base * 1e4;
  return base;
}

/**
 * Parses multisig per-exchange breakdown.
 * Prefers Step-2 structured `facts.byExchangeJson` when present, falling back to Step-1
 * regex parsing of `facts.byExchange` (e.g. "OKX 1901 万（7 笔）；Gate 287 万（2 笔）").
 */
export function parseByExchange(facts: OnchainEvent["facts"]): ProbeExchangeSlice[] {
  const jsonRaw = facts.byExchangeJson;
  if (typeof jsonRaw === "string" && jsonRaw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(jsonRaw) as unknown;
      if (Array.isArray(parsed)) {
        const slices: ProbeExchangeSlice[] = [];
        for (const row of parsed) {
          if (!row || typeof row !== "object") continue;
          const rec = row as Record<string, unknown>;
          const exchange = typeof rec.exchange === "string" ? rec.exchange.trim() : "";
          const amountTokens = finiteNumber(rec.amount) ?? finiteNumber(rec.amountTokens);
          const transfers = finiteNumber(rec.transfers);
          if (!exchange || amountTokens === null || amountTokens <= 0) continue;
          slices.push({
            exchange,
            amountTokens,
            amountText: formatTokensZh(amountTokens, false),
            transfers,
          });
        }
        if (slices.length) {
          return slices.sort((a, b) => b.amountTokens - a.amountTokens);
        }
      }
    } catch {
      // Fall through to string parsing.
    }
  }

  const raw = typeof facts.byExchange === "string" ? facts.byExchange : "";
  if (!raw.trim()) return [];
  const cleaned = raw.replace(/\s*等\s*\d+\s*项$/, "");
  const parts = cleaned.split(/[；;]/).map((part) => part.trim()).filter(Boolean);
  const slices: ProbeExchangeSlice[] = [];
  for (const part of parts) {
    const match = part.match(
      /^(.+?)\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*(亿|万)?\s*(?:枚)?(?:\s*[（(](\d+)\s*笔[）)])?/,
    );
    if (!match) continue;
    const exchange = match[1].trim();
    const amountTokens = parseChineseTokenQuantity(match[2], match[3]);
    const transfers = match[4] ? Number(match[4]) : null;
    if (!exchange || amountTokens === null || amountTokens <= 0) continue;
    slices.push({
      exchange,
      amountTokens,
      amountText: formatTokensZh(amountTokens, false),
      transfers: transfers !== null && Number.isFinite(transfers) ? transfers : null,
    });
  }
  return slices.sort((a, b) => b.amountTokens - a.amountTokens);
}

/**
 * Parses Safe multisig addresses and metadata from `facts.safeListJson` or `facts.safeList`.
 * Keeps full 0x40 addresses so UI can render direct block explorer links.
 */
export function parseSafeList(facts: OnchainEvent["facts"]): ProbeSafeEntry[] {
  const jsonRaw = facts.safeListJson;
  if (typeof jsonRaw === "string" && jsonRaw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(jsonRaw) as unknown;
      if (Array.isArray(parsed)) {
        const entries: ProbeSafeEntry[] = [];
        for (const row of parsed) {
          if (!row || typeof row !== "object") continue;
          const rec = row as Record<string, unknown>;
          const address = typeof rec.address === "string" ? rec.address.trim() : "";
          if (!/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
          const threshold = finiteNumber(rec.threshold);
          const owners = finiteNumber(rec.owners);
          const withdrawn = finiteNumber(rec.withdrawn);
          const balance = finiteNumber(rec.balance);
          entries.push({
            address,
            thresholdText: threshold !== null && owners !== null ? `${threshold}/${owners}` : null,
            withdrawnText: withdrawn !== null ? `提 ${formatTokensZh(withdrawn, false)}` : null,
            balanceText: balance !== null ? `余 ${formatTokensZh(balance, false)}` : "余额未查",
            raw: address,
          });
        }
        if (entries.length) return entries;
      }
    } catch {
      // Fall through to string parsing.
    }
  }

  const raw = typeof facts.safeList === "string" ? facts.safeList : "";
  if (!raw.trim()) return [];
  const cleaned = raw.replace(/\s*等\s*\d+\s*项$/, "");
  const parts = cleaned.split(/[；;]/).map((part) => part.trim()).filter(Boolean);
  const entries: ProbeSafeEntry[] = [];
  for (const part of parts) {
    const addrMatch = part.match(/0x[0-9a-fA-F]{40}/);
    if (!addrMatch) continue;
    const address = addrMatch[0];
    const thresholdMatch = part.match(/\b(\d+\/\d+)\b/);
    const withdrawnMatch = part.match(/(提\s*[0-9.,]+\s*(?:亿|万)?)/);
    const balanceMatch = part.match(/(余\s*[0-9.,]+\s*(?:亿|万)?|余额未查)/);
    entries.push({
      address,
      thresholdText: thresholdMatch ? thresholdMatch[1] : null,
      withdrawnText: withdrawnMatch ? withdrawnMatch[1].trim() : null,
      balanceText: balanceMatch ? balanceMatch[1].trim() : null,
      raw: part,
    });
  }
  return entries;
}

/** Extracts unique 0x64 transaction hashes from `originTx` and `txs`. */
export function parseTxHashes(facts: OnchainEvent["facts"]): string[] {
  const seen = new Set<string>();
  const addFrom = (value: unknown) => {
    if (typeof value !== "string") return;
    const matches = value.match(/0x[0-9a-fA-F]{64}/g);
    if (!matches) return;
    for (const hash of matches) seen.add(hash);
  };
  addFrom(facts.originTx);
  addFrom(facts.txs);
  return [...seen];
}

export function isNoiseProbeCase(c: ProbeCase): { isNoise: boolean; reason: string | null } {
  if (c.tag === "交易所内部归集") {
    return { isNoise: true, reason: "交易所内部归集" };
  }
  if (c.unverifiedSource) {
    return { isNoise: true, reason: "来源待核实" };
  }
  if (c.pending && c.amountTokens <= 0) {
    return { isNoise: true, reason: "仅待核实流向" };
  }
  return { isNoise: false, reason: null };
}

function classifyProbeCaseCategory(c: ProbeCase, isNoise: boolean): ProbeItemCategory {
  if (isNoise) return "noise";
  const inflowTags: ReadonlySet<ProbeTag> = new Set(["项目方充值", "大户充值", "量化空军", "大额转入"]);
  const outflowTags: ReadonlySet<ProbeTag> = new Set(["名人买入", "提币新地址", "囤币"]);
  if (inflowTags.has(c.tag) || c.amountTone === "sell") return "inflow";
  if (outflowTags.has(c.tag) || c.amountTone === "buy") return "outflow";
  return "inflow";
}

function mapProbeTone(c: ProbeCase, isNoise: boolean): ProbeItemTone {
  if (isNoise) return "neutral";
  if (c.tag === "提币新地址") return "blue";
  if (c.amountTone === "sell") return "sell";
  if (c.amountTone === "buy") return "buy";
  return "blue";
}

function buildProbePathSummary(c: ProbeCase): string {
  if (!c.path.length) return c.detail || `${CHAIN_LABELS[c.chain]} ${shortHex(c.contract)}`;
  const first = c.path[0];
  const highlighted = c.path.find((row) => row.highlight) ?? c.path[c.path.length - 1];
  if (first === highlighted) {
    return `${first.from} → ${first.to}`;
  }
  return `${first.from} → … → ${highlighted.to}`;
}

function buildDerivativesSummary(d: ProbeCase["derivatives"]): string | null {
  const parts: string[] = [];
  if (d.oiChange24hPct != null && Number.isFinite(d.oiChange24hPct)) {
    parts.push(`OI 24h ${formatPctSigned(d.oiChange24hPct)}`);
  }
  if (d.topLongShort != null && Number.isFinite(d.topLongShort)) {
    parts.push(`大户多空 ${formatRatio(d.topLongShort)}`);
  }
  if (d.retailLongShort != null && Number.isFinite(d.retailLongShort)) {
    parts.push(`散户多空 ${formatRatio(d.retailLongShort)}`);
  }
  if (d.hlPosition) {
    parts.push(`HL ${d.hlPosition}`);
  }
  return parts.length ? parts.join(" · ") : null;
}

const CROSS_CHAIN_PATTERN = /跨链推断|cross[-_\s]?chain|inferred|:eoa\b/i;

function cleanExchangeName(raw: string): string {
  return raw
    .replace(/[（(][^）)]*跨链推断[^）)]*[）)]/g, "")
    .replace(/\s*钱包\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Classifies whether an on-chain dispersal event's exchange source is confirmed on-chain,
 * only cross-chain inferred, or unknown. Reads existing `facts` and optional `profiles`.
 */
export function classifyDispersalSource(
  e: OnchainEvent,
  profiles: readonly OnchainProfile[] = [],
): {
  confidence: ProbeSourceConfidence;
  rawExchange: string | null;
  cleanExchange: string | null;
  evidenceNote: string | null;
} {
  const f = e.facts;
  const rawExchange = typeof f.exchange === "string" && f.exchange.trim() ? f.exchange.trim() : null;
  const originAmount = finiteNumber(f.originAmount);
  if (!rawExchange || originAmount === null || originAmount <= 0) {
    return {
      confidence: "unknown",
      rawExchange: null,
      cleanExchange: null,
      evidenceNote: "未检测到本链交易所热钱包提币记录，资金来源待核实。",
    };
  }

  const labelFields = [
    rawExchange,
    typeof f.exchangeLabel === "string" ? f.exchangeLabel : "",
    typeof f.originLabel === "string" ? f.originLabel : "",
    typeof f.sourceLabel === "string" ? f.sourceLabel : "",
    typeof f.exchangeSource === "string" ? f.exchangeSource : "",
    typeof f.originSource === "string" ? f.originSource : "",
    typeof f.labelSource === "string" ? f.labelSource : "",
    e.headline,
  ].filter(Boolean);

  const originAddress =
    typeof f.originAddress === "string"
      ? f.originAddress.toLowerCase()
      : typeof f.from === "string"
        ? f.from.toLowerCase()
        : null;
  const matchedProfile = originAddress
    ? profiles.find((p) => p.chain === e.chain && p.address.toLowerCase() === originAddress)
    : undefined;
  const profileHasCrossChain = Boolean(
    matchedProfile &&
      (CROSS_CHAIN_PATTERN.test(matchedProfile.label ?? "") ||
        matchedProfile.reasons.some((r) => CROSS_CHAIN_PATTERN.test(r))),
  );

  const isCrossChain =
    f.exchangeInferred === true ||
    f.crossChainInferred === true ||
    labelFields.some((text) => CROSS_CHAIN_PATTERN.test(text)) ||
    profileHasCrossChain;

  const clean = cleanExchangeName(rawExchange) || rawExchange;
  if (isCrossChain) {
    const rawTag =
      (typeof f.exchangeLabel === "string" && f.exchangeLabel.trim()) ||
      (typeof f.originLabel === "string" && f.originLabel.trim()) ||
      (matchedProfile?.label ?? rawExchange);
    return {
      confidence: "cross_chain_inferred",
      rawExchange,
      cleanExchange: clean,
      evidenceNote: `来源标签「${rawTag}」仅由跨链地址/EOA 推断，未经本链热钱包独立核验；暂标为疑似 ${clean}（跨链推断）。`,
    };
  }

  return {
    confidence: "confirmed_exchange",
    rawExchange,
    cleanExchange: clean,
    evidenceNote: null,
  };
}

function sanitizeMultisigHeadline(
  e: OnchainEvent,
  exchangeBars: readonly ProbeExchangeSlice[],
): {
  heading: string;
  confidence: ProbeSourceConfidence;
  evidenceNote: string | null;
  inferredExchanges: string[];
} {
  const f = e.facts;
  const inferredExchanges: string[] = [];
  for (const slice of exchangeBars) {
    if (CROSS_CHAIN_PATTERN.test(slice.exchange)) {
      inferredExchanges.push(cleanExchangeName(slice.exchange) || slice.exchange);
    }
  }
  const byExchangeRaw = typeof f.byExchange === "string" ? f.byExchange : "";
  const extraFields = [
    byExchangeRaw,
    typeof f.exchangeLabel === "string" ? f.exchangeLabel : "",
    typeof f.exchangeSource === "string" ? f.exchangeSource : "",
    e.headline,
  ];
  const hasCrossChain =
    inferredExchanges.length > 0 ||
    f.exchangeInferred === true ||
    f.crossChainInferred === true ||
    extraFields.some((t) => CROSS_CHAIN_PATTERN.test(t));

  if (!hasCrossChain) {
    if (!exchangeBars.length && !byExchangeRaw.trim()) {
      return {
        heading: e.headline.replace(/从\s*提出/, "提币（来源待核实）"),
        confidence: "unknown",
        evidenceNote: "未列出具体交易所明细，来源待核实。",
        inferredExchanges: [],
      };
    }
    return {
      heading: e.headline,
      confidence: "confirmed_exchange",
      evidenceNote: null,
      inferredExchanges: [],
    };
  }

  const normalizedNames = inferredExchanges.length
    ? inferredExchanges.map((name) => `疑似 ${name}（跨链推断）`)
    : ["疑似交易所（跨链推断）"];
  let heading = e.headline;
  // Replace definitive "从 ... 提出" with hedged cross-chain wording.
  heading = heading.replace(/从\s*[^提出]+?\s*提出/, `从 ${normalizedNames.join("、")} 转出`);
  if (!heading.includes("跨链推断")) {
    heading = `${heading}（来源含跨链推断）`;
  }
  return {
    heading,
    confidence: "cross_chain_inferred",
    evidenceNote: `部分提币来源标签为跨链推断（${normalizedNames.join("、")}），非本链直接核验的热钱包标签。`,
    inferredExchanges,
  };
}

function buildDispersalStatusPills(
  facts: OnchainEvent["facts"],
  sourceConfidence: ProbeSourceConfidence,
): ProbeStatusPill[] {
  const pills: ProbeStatusPill[] = [];
  const closed = facts.status === "closed";
  const growth = typeof facts.growth === "string" && facts.growth.includes("→") ? facts.growth : null;
  if (closed) {
    pills.push({ label: "已结束 72h", tone: "muted" });
  } else if (growth) {
    pills.push({ label: `追踪中 · ${growth} 地址`, tone: "blue" });
  } else {
    pills.push({ label: "72h 追踪中", tone: "blue" });
  }
  if (sourceConfidence === "unknown") {
    pills.push({ label: "来源待核实", tone: "warning" });
  } else if (sourceConfidence === "cross_chain_inferred") {
    pills.push({ label: "来源跨链推断", tone: "warning" });
  }
  const gasTopups = finiteNumber(facts.gasTopups);
  if (gasTopups && gasTopups > 0) {
    pills.push({ label: `追踪期补 Gas ${gasTopups}`, tone: "warning" });
  }
  const exchangeRecipients = finiteNumber(facts.exchangeRecipients);
  const exchangeAmount = finiteNumber(facts.exchangeAmount);
  if (exchangeRecipients && exchangeRecipients > 0) {
    pills.push({
      label: `回流交易所 ${exchangeAmount ? formatTokensZh(exchangeAmount, false) : `${exchangeRecipients} 地址`}`,
      tone: "danger",
    });
  }
  const secondaryRecipients = finiteNumber(facts.secondaryRecipients);
  if (secondaryRecipients && secondaryRecipients > 0) {
    pills.push({ label: `二次转出 ${secondaryRecipients} 地址`, tone: "warning" });
  }
  return pills;
}

function buildDispersalWatchPoint(facts: OnchainEvent["facts"]): string {
  const exchangeRecipients = finiteNumber(facts.exchangeRecipients) ?? 0;
  const exchangeAmount = finiteNumber(facts.exchangeAmount) ?? 0;
  if (exchangeRecipients > 0) {
    return `已有 ${exchangeRecipients} 个收款地址回流交易所（${formatTokensZh(exchangeAmount)}），警惕后续集中抛压。`;
  }
  const gasTopups = finiteNumber(facts.gasTopups) ?? 0;
  if (gasTopups > 0) {
    return `追踪期内 ${gasTopups} 个子钱包补充 Gas，重点观察是否紧接二次转出或回流交易所。`;
  }
  const secondaryRecipients = finiteNumber(facts.secondaryRecipients) ?? 0;
  if (secondaryRecipients > 0) {
    return `已有 ${secondaryRecipients} 个子钱包出现二次转出，继续跟踪资金是否汇总至交易所。`;
  }
  if (facts.status === "closed") {
    return "72 小时追踪窗口已结束，仅保留复盘参考；如有新异动将开新批次。";
  }
  return "追踪收款地址是否补充 Gas、二次分发或转回交易所。";
}

function buildMultisigStatusPills(
  facts: OnchainEvent["facts"],
  sourceConfidence: ProbeSourceConfidence,
): ProbeStatusPill[] {
  const pills: ProbeStatusPill[] = [];
  const safes = finiteNumber(facts.safes);
  const owners = finiteNumber(facts.owners);
  if (safes && owners) {
    pills.push({ label: `${safes} 个多签 · ${owners} 签名人`, tone: "accent" });
  }
  if (sourceConfidence === "cross_chain_inferred") {
    pills.push({ label: "来源跨链推断", tone: "warning" });
  } else if (sourceConfidence === "unknown") {
    pills.push({ label: "来源待核实", tone: "warning" });
  }
  if (facts.signerSource && facts.signerSource !== "event_block") {
    pills.push({ label: "签名人按当前状态推断", tone: "warning" });
  } else if (facts.signerSource === "event_block") {
    pills.push({ label: "按提币区块核验一致", tone: "success" });
  }
  const balance = finiteNumber(facts.balance);
  if (balance !== null && balance > 0) {
    pills.push({ label: `当前余额 ${formatTokensZh(balance, false)}`, tone: "muted" });
  }
  return pills;
}

function buildMultisigWatchPoint(facts: OnchainEvent["facts"]): string {
  if (facts.signerSource && facts.signerSource !== "event_block") {
    return "等待节点补查提币当时区块签名人；同时跟进多签余额是否回流交易所。";
  }
  return "核对各所提币明细，跟进同组多签后续是否继续提币或向交易所回转。";
}

function buildProbeCaseStatusPills(c: ProbeCase): ProbeStatusPill[] {
  const pills: ProbeStatusPill[] = [];
  if (c.pending) {
    pills.push({ label: `含待核实 ${formatTokensZh(c.pending.amount, false)}`, tone: "warning" });
  }
  if (c.unverifiedSource) {
    pills.push({ label: "来源待核实", tone: "warning" });
  }
  if (c.internalSweeps?.length) {
    const inferredCount = c.internalSweeps.filter((s) => s.from.status === "跨链推断").length;
    pills.push({
      label: inferredCount > 0 ? `内部归集 ${c.internalSweeps.length} 笔（含跨链推断）` : `内部归集 ${c.internalSweeps.length} 笔`,
      tone: "muted",
    });
  }
  if (c.verdictSource === "minimax") {
    pills.push({ label: "AI 判断", tone: "accent" });
  }
  return pills;
}

function normalizeOnchainEvent(
  e: OnchainEvent,
  profiles: readonly OnchainProfile[],
): UnifiedProbeItem {
  const f = e.facts;
  const priceUsd = finiteNumber(f.priceUsd);
  const change24hPct = finiteNumber(f.change24hPct);
  const txHashes = parseTxHashes(f);

  if (e.kind === "dispersal") {
    const isClosed = f.status === "closed";
    const sourceCheck = classifyDispersalSource(e, profiles);
    const exchange = sourceCheck.cleanExchange;
    const sourceConfidence = sourceCheck.confidence;
    const sourceAddress = typeof f.source === "string" && f.source.trim() ? f.source.trim() : null;
    const originAmount = finiteNumber(f.originAmount);
    const distributed = finiteNumber(f.distributed) ?? 0;
    const remaining = finiteNumber(f.remaining);
    const recipients = finiteNumber(f.recipients) ?? 0;
    const freshRecipients = finiteNumber(f.freshRecipients) ?? 0;
    const moreWithdrawn = finiteNumber(f.moreWithdrawn) ?? 0;
    const otherIn = finiteNumber(f.otherIn) ?? 0;
    const toExchange = finiteNumber(f.toExchange) ?? 0;
    const otherOut = finiteNumber(f.otherOut) ?? 0;
    const usedPriorHoldings = f.usedPriorHoldings === true;
    const totalTokens =
      sourceConfidence !== "unknown" && originAmount !== null && originAmount > 0
        ? originAmount
        : distributed;
    const amountUsd = priceUsd !== null && totalTokens > 0 ? totalTokens * priceUsd : null;

    const noteParts: string[] = [];
    if (sourceConfidence === "confirmed_exchange" && exchange && originAmount !== null) {
      noteParts.push("剩余量按该批已知出入流水推算，无法确认地址归属或买卖意图。");
    } else if (sourceConfidence === "cross_chain_inferred" && exchange) {
      noteParts.push(`来源标签为疑似 ${exchange}（跨链推断，未经本链核验）；剩余量按已知流水推算，无法确认归属或买卖。`);
    } else {
      noteParts.push("未见本链交易所提币来源，来源待核实；仅展示源地址向子钱包的分发结果。");
    }
    if (usedPriorHoldings) noteParts.push("本次分发另动用了源地址原有持仓。");
    if (toExchange > 0) noteParts.push(`源地址另向交易所转出 ${formatTokensZh(toExchange)}。`);
    if (otherOut > 0) noteParts.push(`另向其他地址转出 ${formatTokensZh(otherOut)}。`);
    if (finiteNumber(f.timesInterpolated)) {
      noteParts.push(`其中 ${f.timesInterpolated} 笔时间戳按区块高度插值。`);
    }

    const sankey: ProbeSankeyData = {
      chain: e.chain,
      symbol: e.symbol,
      exchange,
      sourceConfidence,
      sourceEvidenceNote: sourceCheck.evidenceNote,
      sourceAddress,
      originAmount,
      distributed,
      remaining,
      recipients,
      freshRecipients,
      moreWithdrawn,
      otherIn,
      toExchange,
      otherOut,
      usedPriorHoldings,
      note: noteParts.join(" "),
    };

    const checked = finiteNumber(f.checked) ?? 0;
    const withGas = finiteNumber(f.withGas);
    const gasTopups = finiteNumber(f.gasTopups);
    const holding = finiteNumber(f.holding);
    const heldTokens = finiteNumber(f.heldTokens);
    const growthText = typeof f.growth === "string" && f.growth.trim() ? f.growth.trim() : `${recipients} 个地址`;
    const firstLeg = formatShanghaiDateTime(finiteNumber(f.firstLegMs));
    const lastLeg = formatShanghaiDateTime(finiteNumber(f.lastLegMs));

    const structuredFacts: ProbeStructuredFact[] = [
      ...(sourceCheck.evidenceNote
        ? [
            {
              icon: "shield" as const,
              label: "来源依据",
              text: sourceCheck.evidenceNote,
              warn: true,
            },
          ]
        : []),
      {
        icon: "time",
        label: "同批更新",
        text: `地址数 ${growthText}，分发窗口 ${firstLeg} → ${lastLeg}，累计分发 ${formatTokensZh(distributed)}。`,
      },
      {
        icon: "info",
        label: "地址特征",
        text: `7 日内首次收币新地址 ${freshRecipients}/${recipients} 个；${
          checked > 0
            ? `已采样 ${checked} 个子钱包：${withGas ?? 0} 个有 Gas（追踪期补 Gas ${gasTopups ?? 0}）、${holding ?? 0} 个仍持有约 ${formatTokensZh(heldTokens)}。`
            : "子钱包 Gas 与持币余额尚未完成首轮采集。"
        }尚无法仅凭链上转账确认实际归属。`,
      },
      {
        icon: "shield",
        label: "后续动向",
        text: `回流交易所 ${finiteNumber(f.exchangeRecipients) ?? 0} 个地址（${formatTokensZh(finiteNumber(f.exchangeAmount) ?? 0)}）；二次转出 ${finiteNumber(f.secondaryRecipients) ?? 0} 个地址（${formatTokensZh(finiteNumber(f.secondaryAmount) ?? 0)}）${
          f.balanceStopped ? "；余额查询已达上限，转账继续跟踪。" : "。"
        }`,
        warn: (finiteNumber(f.exchangeRecipients) ?? 0) > 0 || (gasTopups ?? 0) > 0,
      },
      {
        icon: "eye",
        label: "后续观察",
        text: buildDispersalWatchPoint(f),
        emphasize: true,
      },
    ];

    const rigorNotes: string[] = [];
    if (sourceCheck.evidenceNote) rigorNotes.push(sourceCheck.evidenceNote);
    rigorNotes.push("链上批量分发仅反映筹码拆分路径，无法确认归属或买卖方向。");
    if (usedPriorHoldings) rigorNotes.push("源地址在提币前已有持仓，本次分发另动用原有持仓。");
    if (f.balanceStopped) rigorNotes.push("子钱包余额采样已达本批预算上限，但 Transfer 事件仍在持续跟踪。");

    // Title & heading strictly aligned with source evidence (gap-doc-1216 §2.2).
    const sourceShort = sourceAddress ? shortHex(sourceAddress) : "源地址";
    let tag: string;
    let title: string;
    let heading: string;
    let pathSummary: string;
    let originSubtitle: string;

    if (sourceConfidence === "confirmed_exchange" && exchange) {
      tag = "提币拆分";
      title = `${exchange} 提币后拆分`;
      heading = e.headline;
      pathSummary = `${exchange} → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `${exchange} 提出 ${formatTokensZh(originAmount)}`;
    } else if (sourceConfidence === "cross_chain_inferred" && exchange) {
      tag = "批量分发";
      title = `疑似 ${exchange}（跨链推断）后批量分发`;
      heading = `${sourceShort} 收到疑似 ${exchange}（跨链推断）转出 ${formatTokensZh(originAmount)} 后，分发给 ${recipients} 个地址共 ${formatTokensZh(distributed)}`;
      pathSummary = `疑似 ${exchange}（跨链推断） → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `疑似 ${exchange}（跨链推断）转出 ${formatTokensZh(originAmount)}`;
    } else {
      tag = "批量分发";
      title = "批量分发，来源待核实";
      heading = `批量分发，来源待核实：${sourceShort} 向 ${recipients} 个地址分发 ${formatTokensZh(distributed)}`;
      pathSummary = `来源待核实 → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `已分发 ${formatTokensZh(distributed)}（来源待核实）`;
    }

    const subtitleParts = [
      `${CHAIN_LABELS[e.chain]} 链`,
      originSubtitle,
      amountUsd !== null ? formatApproxUsdZh(amountUsd) : `${recipients} 个收款地址`,
      priceUsd !== null ? `参考价 ${formatPriceUsd(priceUsd)}` : null,
    ].filter(Boolean);

    return {
      id: e.id,
      sourceKind: "onchain",
      category: "dispersal",
      isNoise: false,
      noiseReason: null,
      priorityTier: isClosed ? 3 : 1,
      symbol: e.symbol,
      chain: e.chain,
      contract: e.contract,
      tag,
      tone: "blue",
      sourceConfidence,
      sourceEvidenceNote: sourceCheck.evidenceNote,
      change24hPct,
      priceUsd,
      amountTokens: totalTokens,
      amountUsd,
      amountDisplay: formatTokensZh(totalTokens),
      amountSubDisplay: amountUsd !== null ? formatApproxUsdZh(amountUsd) : `${recipients} 个地址`,
      title,
      heading,
      subtitle: subtitleParts.join(" · "),
      pathSummary,
      watchPoint: buildDispersalWatchPoint(f),
      statusPills: buildDispersalStatusPills(f, sourceConfidence),
      structuredFacts,
      sankey,
      exchangeBars: [],
      safeEntries: [],
      txHashes,
      derivativesSummary: null,
      rigorNotes,
      firstSeenMs: e.firstSeenMs,
      updatedAtMs: e.updatedMs,
      probeCase: null,
      onchainEvent: e,
    };
  }

  // Phase-2 multisig accumulation event.
  const safes = finiteNumber(f.safes) ?? 0;
  const owners = finiteNumber(f.owners) ?? 0;
  const total = finiteNumber(f.total) ?? 0;
  const transfers = finiteNumber(f.transfers) ?? 0;
  const balance = finiteNumber(f.balance);
  const inferredSigner = f.signerSource !== "event_block";
  const rawExchangeBars = parseByExchange(f);
  const multisigSource = sanitizeMultisigHeadline(e, rawExchangeBars);
  const exchangeBars: ProbeExchangeSlice[] = rawExchangeBars.map((slice) =>
    CROSS_CHAIN_PATTERN.test(slice.exchange)
      ? { ...slice, exchange: `疑似 ${cleanExchangeName(slice.exchange)}（跨链推断）` }
      : slice,
  );
  const safeEntries = parseSafeList(f);
  const amountUsd = priceUsd !== null && total > 0 ? total * priceUsd : null;

  const exchangeListText = exchangeBars.length
    ? `${exchangeBars.length} 家来源（${exchangeBars.map((s) => s.exchange).join(" / ")}）`
    : "来源待核实";

  const structuredFacts: ProbeStructuredFact[] = [
    ...(multisigSource.evidenceNote
      ? [
          {
            icon: "shield" as const,
            label: "来源依据",
            text: multisigSource.evidenceNote,
            warn: true,
          },
        ]
      : []),
    {
      icon: "time",
      label: "提币路径",
      text: `${safes} 个同组签名人 Safe（${owners} 名签名人）共完成 ${transfers} 笔入账，合计 ${formatTokensZh(total)}。`,
    },
    {
      icon: "shield",
      label: "签名人证据",
      text: inferredSigner
        ? "节点缺提币当时历史状态：目前仅确认当前签名人相同（按当前状态推断，稍后按当时区块重查）。"
        : "已按每笔提币发生时的区块高度读取 Safe 签名人，完全一致。",
      warn: inferredSigner,
    },
    {
      icon: "info",
      label: "归组与余额",
      text: `${
        balance !== null
          ? `当前合计余额 ${formatTokensZh(balance)}（已查 ${String(f.balanceKnown ?? "—")} 个，${formatShanghaiDateTime(finiteNumber(f.balanceAtMs))}）。`
          : "当前多签余额尚未完成读取。"
      }提币时点不能等同于实际买入成本。`,
    },
    {
      icon: "eye",
      label: "后续观察",
      text: buildMultisigWatchPoint(f),
      emphasize: true,
    },
  ];

  const rigorNotes: string[] = [
    "按相邻提币时间窗与签名人归组，不代表全部多签用于同一目的；提币时点价不等于买入成本。",
  ];
  if (multisigSource.evidenceNote) rigorNotes.push(multisigSource.evidenceNote);
  if (inferredSigner) {
    rigorNotes.push("签名人仅按当前状态推断（历史块状态缺失），待后续重查核实。");
  }

  const subtitleParts = [
    `${CHAIN_LABELS[e.chain]} 链`,
    `${safes} 个 Safe · ${transfers} 笔入账`,
    amountUsd !== null ? formatApproxUsdZh(amountUsd) : null,
    priceUsd !== null ? `参考价 ${formatPriceUsd(priceUsd)}` : null,
  ].filter(Boolean);

  const multisigTitle =
    multisigSource.confidence === "cross_chain_inferred"
      ? `${safes} 个多签收币（来源含跨链推断）`
      : multisigSource.confidence === "unknown"
        ? `${safes} 个多签收币，来源待核实`
        : `${safes} 个多签连续提币`;

  return {
    id: e.id,
    sourceKind: "onchain",
    category: "multisig",
    isNoise: false,
    noiseReason: null,
    priorityTier: 1,
    symbol: e.symbol,
    chain: e.chain,
    contract: e.contract,
    tag: "多签提币",
    tone: "buy",
    sourceConfidence: multisigSource.confidence,
    sourceEvidenceNote: multisigSource.evidenceNote,
    change24hPct,
    priceUsd,
    amountTokens: total,
    amountUsd,
    amountDisplay: formatTokensZh(total),
    amountSubDisplay: amountUsd !== null ? formatApproxUsdZh(amountUsd) : `${safes} 个 Safe`,
    title: multisigTitle,
    heading: multisigSource.heading,
    subtitle: subtitleParts.join(" · "),
    pathSummary: `${exchangeListText} → 同组签名人 ${safes} 个 Safe`,
    watchPoint: buildMultisigWatchPoint(f),
    statusPills: buildMultisigStatusPills(f, multisigSource.confidence),
    structuredFacts,
    sankey: null,
    exchangeBars,
    safeEntries,
    txHashes,
    derivativesSummary: null,
    rigorNotes,
    firstSeenMs: e.firstSeenMs,
    updatedAtMs: e.updatedMs,
    probeCase: null,
    onchainEvent: e,
  };
}

function normalizeProbeCase(c: ProbeCase): UnifiedProbeItem {
  const { isNoise, reason } = isNoiseProbeCase(c);
  const category = classifyProbeCaseCategory(c, isNoise);
  const tone = mapProbeTone(c, isNoise);
  const derivativesSummary = buildDerivativesSummary(c.derivatives);
  const watchPoint =
    c.next[0]?.replaceAll("**", "").trim() ||
    (isNoise ? "当前仅见内部归集或待核实流向，暂不作为独立抛压信号。" : "持续跟踪源地址余量与交易所净流入变化。");

  const rigorNotes: string[] = [];
  if (c.pending) {
    rigorNotes.push(
      `待核实 ${c.pending.amount.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 枚（${c.pending.reasons.join("、")}），不计入外部流入。`,
    );
  }
  if (c.unverifiedSource) {
    rigorNotes.push("已证实部分低于推送门槛：其余来自未标注地址或跨链推断交易所钱包，仅展示不推送。");
  }
  if (c.internalSweeps?.some((s) => s.from.status === "跨链推断")) {
    rigorNotes.push("部分归集地址标签来自跨链推断，需结合原始转账日志复核。");
  }
  if (c.coverage?.length) {
    rigorNotes.push(...c.coverage);
  }

  const structuredFacts: ProbeStructuredFact[] = [
    {
      icon: "time",
      label: "路径摘要",
      text: c.detail || buildProbePathSummary(c),
    },
    ...(derivativesSummary
      ? [{ icon: "bars" as const, label: "合约参考", text: derivativesSummary }]
      : []),
    ...(rigorNotes.length
      ? [{ icon: "shield" as const, label: "口径与边界", text: rigorNotes[0], warn: Boolean(c.pending || c.unverifiedSource) }]
      : []),
    {
      icon: "eye",
      label: "后续观察",
      text: watchPoint,
      emphasize: true,
    },
  ];

  const txHashes = [
    ...new Set(
      c.path.flatMap((row) => (row.transfers ?? []).map((t) => t.tx)).concat(
        (c.internalSweeps ?? []).map((s) => s.transfer.tx),
      ),
    ),
  ];

  const subtitleParts = [
    `${CHAIN_LABELS[c.chain]} 链`,
    formatApproxUsdZh(c.amountUsd),
    c.price > 0 ? `现价 ${formatPriceUsd(c.price)}（滚动 24h）` : null,
  ].filter(Boolean);

  const hasCrossChainSweep = Boolean(c.internalSweeps?.some((s) => s.from.status === "跨链推断"));
  const caseSourceConfidence: ProbeSourceConfidence = c.unverifiedSource
    ? "unknown"
    : hasCrossChainSweep
      ? "cross_chain_inferred"
      : "confirmed_exchange";

  return {
    id: c.id,
    sourceKind: "probe",
    category,
    isNoise,
    noiseReason: reason,
    priorityTier: isNoise ? 4 : 2,
    symbol: c.symbol,
    chain: c.chain,
    contract: c.contract,
    tag: c.tag,
    tone,
    sourceConfidence: caseSourceConfidence,
    sourceEvidenceNote: rigorNotes[0] ?? null,
    change24hPct: Number.isFinite(c.change24hPct) ? c.change24hPct : null,
    priceUsd: c.price > 0 && Number.isFinite(c.price) ? c.price : null,
    amountTokens: c.amountTokens,
    amountUsd: c.amountUsd,
    amountDisplay: formatTokensZh(c.amountTokens),
    amountSubDisplay: formatApproxUsdZh(c.amountUsd),
    title: c.headline,
    heading: c.headline,
    subtitle: subtitleParts.join(" · "),
    pathSummary: buildProbePathSummary(c),
    watchPoint,
    statusPills: buildProbeCaseStatusPills(c),
    structuredFacts,
    sankey: null,
    exchangeBars: [],
    safeEntries: [],
    txHashes,
    derivativesSummary,
    rigorNotes,
    firstSeenMs: c.openedAtMs,
    updatedAtMs: c.updatedAtMs,
    probeCase: c,
    onchainEvent: null,
  };
}

/**
 * Merges Phase-1 ProbeSnapshot and Phase-2 OnchainSnapshot into one prioritized array.
 * Order: Phase-2 active -> Phase-1 confirmed -> Phase-2 closed (<72h) -> internal sweeps / pending-only.
 */
export function normalizeProbeItems(
  probe: ProbeSnapshot,
  onchain: OnchainSnapshot | null | undefined,
): UnifiedProbeItem[] {
  const items: UnifiedProbeItem[] = [];
  const profiles = onchain?.profiles ?? [];
  for (const e of onchain?.events ?? []) {
    items.push(normalizeOnchainEvent(e, profiles));
  }
  for (const c of probe.cases) {
    items.push(normalizeProbeCase(c));
  }
  return items.sort((a, b) => {
    if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
    return b.updatedAtMs - a.updatedAtMs;
  });
}

export function filterProbeItems(
  items: readonly UnifiedProbeItem[],
  filter: ProbeFilterState,
): UnifiedProbeItem[] {
  const hasQuery = filter.query.trim().length > 0;
  return items.filter((item) => {
    if (filter.onlyStarred && !filter.starredIds.has(item.id)) return false;
    if (filter.hideNoise && item.isNoise) return false;
    if (filter.category !== "all" && item.category !== filter.category) return false;
    if (hasQuery) {
      return matchesSymbolQuery(filter.query, [
        item.symbol,
        item.contract,
        CHAIN_LABELS[item.chain],
        item.tag,
        item.title,
        item.pathSummary,
      ]);
    }
    return true;
  });
}

export function profilesForItem(
  profiles: readonly OnchainProfile[],
  symbol: string,
  chain: ProbeChain,
): OnchainProfile[] {
  return profiles
    .filter((p) => p.symbol.toUpperCase() === symbol.toUpperCase() && p.chain === chain)
    .sort((a, b) => {
      if (a.dormantWake !== b.dormantWake) return a.dormantWake ? -1 : 1;
      return Math.abs(b.net7d) - Math.abs(a.net7d);
    });
}

export function filterProfiles(
  profiles: readonly OnchainProfile[],
  query: string,
): OnchainProfile[] {
  const sorted = [...profiles].sort((a, b) => {
    if (a.dormantWake !== b.dormantWake) return a.dormantWake ? -1 : 1;
    return Math.abs(b.net7d) - Math.abs(a.net7d);
  });
  if (!query.trim()) return sorted;
  return sorted.filter((p) =>
    matchesSymbolQuery(query, [p.symbol, p.address, p.label, CHAIN_LABELS[p.chain], ...p.reasons]),
  );
}

export function getScanHealthSummary(
  onchain: OnchainSnapshot | null | undefined,
  probe: ProbeSnapshot,
): ScanHealthSummary {
  const issues: string[] = [];
  if (probe.errors.length > 0) issues.push(`尽调异常 ${probe.errors.length} 项`);
  if (!onchain) {
    if (issues.length > 0) {
      return {
        level: "warn",
        label: `状态异常 (${issues.length})`,
        detail: issues.join(" · "),
        issueCount: issues.length,
      };
    }
    return {
      level: "offline",
      label: "仅一期尽调",
      detail: "尚未收到独立链上扫描推送",
      issueCount: 0,
    };
  }
  if (onchain.stale) issues.push("独立扫描推送超 2h");
  if (onchain.status.usage.breaker) issues.push("RPC 熔断中");
  const chainErrors = onchain.status.chains.filter((c) => Boolean(c.lastError));
  if (chainErrors.length) issues.push(`${chainErrors.map((c) => CHAIN_LABELS[c.chain]).join("/")} 扫描失败`);
  if (issues.length > 0) {
    return {
      level: "warn",
      label: `扫描留意 (${issues.length})`,
      detail: issues.join(" · "),
      issueCount: issues.length,
    };
  }
  return {
    level: "normal",
    label: "扫描正常",
    detail: `推送 ${formatShanghaiDateTime(onchain.receivedAtMs)} · ${onchain.status.usage.cu.toLocaleString("en-US")} CU`,
    issueCount: 0,
  };
}

/**
 * Builds the 4 top overview tiles.
 * - When Step-2 `marketSummary` is provided (HK local DB read), renders:
 *   1) BTC / USD  2) 山寨 7d 普涨度  3) BTC 市占率  4) 本期链上异动统计
 * - In Step-1 pure-snapshot mode (no `marketSummary`), renders 4 honest snapshot-derived tiles
 *   with zero external requests and zero placeholder dashes.
 */
export function buildOverviewMetrics(
  probe: ProbeSnapshot,
  onchain: OnchainSnapshot | null | undefined,
  items: readonly UnifiedProbeItem[],
  marketSummary?: ProbeMarketSummary | null,
): ProbeMetricTile[] {
  const highSignal = items.filter((item) => !item.isNoise);
  const noiseCount = items.length - highSignal.length;
  const activeOnchain = items.filter((item) => item.sourceKind === "onchain" && item.priorityTier === 1);
  const confirmedProbe = items.filter((item) => item.sourceKind === "probe" && !item.isNoise);

  const anomalyTile: ProbeMetricTile = {
    id: "anomalies",
    label: "本期链上异动",
    value: `${highSignal.length} 条`,
    badge: noiseCount > 0 ? `+${noiseCount} 归集/待核` : undefined,
    badgeTone: "muted",
    sub: `主动扫描 ${activeOnchain.length} · 尽调证实 ${confirmedProbe.length}`,
    tone: highSignal.length > 0 ? "default" : "default",
  };

  if (marketSummary && (marketSummary.btc || marketSummary.breadth || marketSummary.dominance)) {
    const btc = marketSummary.btc;
    const breadth = marketSummary.breadth;
    const dom = marketSummary.dominance;
    return [
      {
        id: "btc",
        label: "BTC / USD",
        value: btc ? formatPriceUsd(btc.price) : "—",
        badge: btc?.change24hPct != null ? formatPctSigned(btc.change24hPct) : undefined,
        badgeTone: btc?.change24hPct != null ? (btc.change24hPct >= 0 ? "success" : "danger") : "muted",
        sub: btc?.sub ?? "香港本地行情 · 滚动 24h",
      },
      {
        id: "breadth",
        label: "山寨 7d 普涨度",
        value: breadth ? `${breadth.pct7d.toFixed(0)}%` : "—",
        sub: breadth ? (breadth.sub ?? `${breadth.up7d} / ${breadth.coins} 永续高于 7 日前`) : "待本地市场温度更新",
        tone: breadth ? (breadth.pct7d >= 55 ? "success" : breadth.pct7d <= 35 ? "danger" : "default") : "default",
      },
      {
        id: "dominance",
        label: "BTC 市占率",
        value: dom ? `${dom.btcPct.toFixed(1)}%` : "—",
        badge: dom?.change24hPct != null ? formatPctSigned(dom.change24hPct, 2) : undefined,
        badgeTone: dom?.change24hPct != null ? (dom.change24hPct >= 0 ? "warning" : "success") : "muted",
        sub: dom?.sub ?? (dom?.ethPct != null ? `ETH ${dom.ethPct.toFixed(1)}% · 本地缓存` : "香港本地缓存"),
      },
      anomalyTile,
    ];
  }

  // Step-1 pure snapshot tiles (zero extra DB queries, zero external requests).
  const dispersalCount = items.filter((item) => item.category === "dispersal").length;
  const multisigCount = items.filter((item) => item.category === "multisig").length;
  const totalRecipients = items.reduce((sum, item) => sum + (item.sankey?.recipients ?? 0), 0);
  const gasTopups = items.reduce((sum, item) => sum + (finiteNumber(item.onchainEvent?.facts.gasTopups) ?? 0), 0);

  const confirmedUsd = confirmedProbe.reduce((sum, item) => sum + (item.amountUsd ?? 0), 0);
  const inflowCount = confirmedProbe.filter((item) => item.category === "inflow").length;
  const outflowCount = confirmedProbe.filter((item) => item.category === "outflow").length;

  const profiles = onchain?.profiles ?? [];
  const dormantWakes = profiles.filter((p) => p.dormantWake).length;
  const health = getScanHealthSummary(onchain, probe);

  return [
    anomalyTile,
    {
      id: "tracking",
      label: "主动扫描追踪",
      value: `${dispersalCount + multisigCount} 项`,
      badge: gasTopups > 0 ? `补 Gas ${gasTopups}` : activeOnchain.length > 0 ? `${activeOnchain.length} 追踪中` : undefined,
      badgeTone: gasTopups > 0 ? "warning" : "muted",
      sub: `拆分 ${dispersalCount}（${totalRecipients} 地址）· 多签 ${multisigCount}`,
      tone: dispersalCount + multisigCount > 0 ? "blue" : "default",
    },
    {
      id: "flow-usd",
      label: "尽调已证实规模",
      value: confirmedUsd > 0 ? formatApproxUsdZh(confirmedUsd).replace(/^≈\s*/, "") : "暂无",
      badge: confirmedProbe.length > 0 ? `${confirmedProbe.length} 案` : undefined,
      badgeTone: inflowCount > outflowCount ? "danger" : outflowCount > inflowCount ? "success" : "muted",
      sub: confirmedProbe.length > 0 ? `进所抛压 ${inflowCount} · 买入/提币 ${outflowCount}` : "当前无已证实大额案例",
      tone: inflowCount > outflowCount ? "danger" : outflowCount > inflowCount ? "success" : "default",
    },
    {
      id: "profiles",
      label: "90 天重点档案",
      value: `${profiles.length} 个`,
      badge: dormantWakes > 0 ? `苏醒 ${dormantWakes}` : health.label,
      badgeTone: dormantWakes > 0 ? "warning" : health.level === "normal" ? "success" : health.level === "warn" ? "warning" : "muted",
      sub: onchain ? `推送 ${formatShanghaiDateTime(onchain.receivedAtMs)} UTC+8` : `尽调更新 ${formatShanghaiDateTime(probe.generatedAtMs)} UTC+8`,
    },
  ];
}
