// Pure frontend view model for the unified 山寨异动 (/alerts/probe) board.
// Merges Phase-1 ProbeSnapshot (reactive altcoin probe) and Phase-2 OnchainSnapshot
// (independent EVM dispersal/multisig scanner) into a single prioritized list,
// enforces strict alignment between titles/metrics and on-chain source evidence,
// extracts structured visual inputs (Sankey branches, exchange bars, clickable Safe/tx links),
// and computes pure-snapshot overview tiles (with optional Step-2 market summary slot).

import type { ProbeCase, ProbeChain, ProbeSnapshot, ProbeTag } from "./altcoin-probe-types.ts";
import type { OnchainEvent, OnchainProfile, OnchainSnapshot } from "./onchain-scan-types.ts";
import { matchesSymbolQuery } from "./symbol-search.ts";

export type ProbeItemTone = "sell" | "buy" | "blue" | "neutral";
export type ProbeItemCategory = "dispersal" | "multisig" | "inflow" | "outflow" | "other" | "noise";
export type ProbeCategoryFilter = "all" | "dispersal" | "multisig" | "inflow" | "outflow";

/**
 * Source evidence grade:
 * - confirmed_exchange: explicitly verified on-chain exchange hot wallet on this chain
 * - cross_chain_inferred: exchange tag explicitly came from cross-chain/EOA inference
 * - unverified_exchange: exchange name present without on-chain label verification grade
 * - unknown: no exchange origin or unidentified recipient
 */
export type ProbeSourceConfidence =
  | "confirmed_exchange"
  | "cross_chain_inferred"
  | "unverified_exchange"
  | "unknown";

export type SubwalletTrackState = "active" | "ended" | "unknown";

export type ProbeStatusPill = {
  label: string;
  tone: "accent" | "blue" | "success" | "danger" | "warning" | "muted";
};

export type ProbeExchangeSlice = {
  exchange: string;
  amountTokens: number;
  amountText: string;
  transfers: number | null;
  verified?: boolean;
  inferred?: boolean;
};

export type ProbeSafeEntry = {
  address: string;
  thresholdText: string | null;
  withdrawnText: string | null;
  balanceText: string | null;
  raw: string;
};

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

export type ProbeSankeyBranch = {
  kind: "distributed" | "toExchange" | "otherOut" | "remaining";
  label: string;
  sub: string;
  amount: number;
  pct: number;
  tone: "blue" | "danger" | "warning" | "accent";
};

export type ProbeSankeyLayout = {
  canRenderSankey: boolean;
  branches: ProbeSankeyBranch[];
  totalIn: number;
  totalOut: number;
  denom: number;
  zeroRemaining: boolean;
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
  /** 1 = Phase-2 active (or sub-wallets still tracked), 2 = Phase-1 confirmed/active, 3 = Phase-2 tracking ended, 4 = internal sweep / pending-only */
  priorityTier: 1 | 2 | 3 | 4;
  symbol: string;
  chain: ProbeChain;
  contract: string;
  tag: string;
  tone: ProbeItemTone;
  sourceConfidence: ProbeSourceConfidence;
  sourceEvidenceNote: string | null;
  subwalletTrackState: SubwalletTrackState | null;
  change24hPct: number | null;
  priceUsd: number | null;
  amountTokens: number | null;
  amountUsd: number | null;
  /** Verified on-chain USD amount eligible for confirmed-flow totals (strictly excludes unknown owners, internal sweeps, and cross-chain inferred hops). */
  confirmedAmountUsd: number;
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

const HOUR_MS = 3_600_000;
const SUBWALLET_TRACK_MS = 72 * HOUR_MS;
const CROSS_CHAIN_PATTERN = /跨链推断|cross[-_\s]?chain|inferred|:eoa\b/i;
const VERIFIED_GRADE_PATTERN = /^(?:verified|confirmed|label_db|own_db|onchain_verified)$/i;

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

// Match the precision of the linked batch's ledger summary, including sub-token limits.
export function formatLedgerTokens(value: unknown): string {
  const amount = finiteNumber(value);
  if (amount === null) return "未知";
  if (amount >= 10_000) return `${Number((amount / 10_000).toFixed(4))} 万枚`;
  if (amount > 0 && amount < 0.0001) return "<0.0001枚";
  return `${amount.toLocaleString("en-US", { maximumFractionDigits: 4 })}枚`;
}

export function formatApproxUsdZh(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value < 1_000) return `≈ $${Math.round(value).toLocaleString("en-US")}`;
  if (value >= 1e8) {
    return `≈ ${trimTrailingZero((value / 1e8).toFixed(2))} 亿美元`;
  }
  const wan = value / 10_000;
  const formatted =
    wan >= 100
      ? Math.round(wan).toLocaleString("en-US")
      : trimTrailingZero(wan.toFixed(wan >= 1 ? 1 : 2));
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

function cleanExchangeName(raw: string): string {
  return raw
    .replace(/[（(][^）)]*跨链推断[^）)]*[）)]/g, "")
    .replace(/\s*钱包\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasExplicitOnchainVerification(facts: OnchainEvent["facts"]): boolean {
  if (facts.exchangeVerified === true || facts.originVerified === true) return true;
  for (const key of ["exchangeSource", "originSource", "sourceGrade", "exchangeGrade", "originGrade"] as const) {
    const value = facts[key];
    if (typeof value === "string" && VERIFIED_GRADE_PATTERN.test(value.trim())) return true;
  }
  return false;
}

/**
 * Computes true outgoing branches for the dispersal Sankey diagram.
 * Strictly allocates flow widths to actual positive destinations (`distributed`, `toExchange`,
 * `otherOut`, `remaining > 0`), omits zero remaining streams, and falls back to structured cards
 * when prior holdings or unknown origin prevent proportional flow representation.
 */
export function computeSankeyBranches(data: ProbeSankeyData): ProbeSankeyLayout {
  const totalIn =
    Math.max(0, data.originAmount ?? 0) +
    Math.max(0, data.moreWithdrawn) +
    Math.max(0, data.otherIn);

  const rawBranches: Array<Omit<ProbeSankeyBranch, "pct">> = [];
  if (data.distributed > 0) {
    rawBranches.push({
      kind: "distributed",
      label: `分发 ${formatTokensZh(data.distributed)}`,
      sub: `${data.recipients} 个地址`,
      amount: data.distributed,
      tone: "blue",
    });
  }
  if (data.toExchange > 0) {
    rawBranches.push({
      kind: "toExchange",
      label: `转出交易所 ${formatTokensZh(data.toExchange)}`,
      sub: "源地址另转交易所",
      amount: data.toExchange,
      tone: "danger",
    });
  }
  if (data.otherOut > 0) {
    rawBranches.push({
      kind: "otherOut",
      label: `其他转出 ${formatTokensZh(data.otherOut)}`,
      sub: "源地址其他流出",
      amount: data.otherOut,
      tone: "warning",
    });
  }
  if (data.remaining !== null && data.remaining > 0) {
    rawBranches.push({
      kind: "remaining",
      label: `约 ${formatTokensZh(data.remaining)}`,
      sub: data.usedPriorHoldings ? "含原有持仓 · 推算剩余" : "推算剩余",
      amount: data.remaining,
      tone: "accent",
    });
  }

  const totalOut = rawBranches.reduce((sum, b) => sum + b.amount, 0);
  const denom = Math.max(1, totalIn > 0 ? Math.max(totalIn, totalOut) : totalOut);
  const branches: ProbeSankeyBranch[] = rawBranches.map((b) => {
    const pct = Math.min(100, Math.max(0, (b.amount / denom) * 100));
    return {
      ...b,
      pct,
      sub: `${b.sub} · ${pct.toFixed(1)}%`,
    };
  });

  const zeroRemaining = data.remaining !== null && data.remaining <= 0;
  const accountedExcess = data.usedPriorHoldings && totalIn > 0 && totalOut > totalIn * 1.05;
  const canRenderSankey = Boolean(
    data.sourceConfidence !== "unknown" &&
      data.exchange &&
      data.originAmount !== null &&
      data.originAmount > 0 &&
      branches.length > 0 &&
      !accountedExcess,
  );

  return { canRenderSankey, branches, totalIn, totalOut, denom, zeroRemaining };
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
          const inferred =
            rec.inferred === true ||
            CROSS_CHAIN_PATTERN.test(exchange) ||
            (typeof rec.source === "string" && CROSS_CHAIN_PATTERN.test(rec.source)) ||
            (typeof rec.grade === "string" && CROSS_CHAIN_PATTERN.test(rec.grade));
          const verified =
            !inferred &&
            (rec.verified === true ||
              (typeof rec.source === "string" && VERIFIED_GRADE_PATTERN.test(rec.source.trim())) ||
              (typeof rec.grade === "string" && VERIFIED_GRADE_PATTERN.test(rec.grade.trim())));
          slices.push({
            exchange,
            amountTokens,
            amountText: formatTokensZh(amountTokens, false),
            transfers,
            verified,
            inferred,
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
    const inferred = CROSS_CHAIN_PATTERN.test(exchange);
    slices.push({
      exchange,
      amountTokens,
      amountText: formatTokensZh(amountTokens, false),
      transfers: transfers !== null && Number.isFinite(transfers) ? transfers : null,
      verified: false,
      inferred,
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
  // The backend keeps the neutral tag when a later split matches the original receipt.
  if (c.tag === "大额转入") return c.dispersals?.length ? "dispersal" : "other";
  const inflowTags: ReadonlySet<ProbeTag> = new Set(["项目方充值", "大户充值", "量化空军"]);
  const outflowTags: ReadonlySet<ProbeTag> = new Set(["名人买入", "提币新地址", "囤币"]);
  if (inflowTags.has(c.tag) || c.amountTone === "sell") return "inflow";
  if (outflowTags.has(c.tag) || c.amountTone === "buy") return "outflow";
  return "other";
}

function mapProbeTone(c: ProbeCase, isNoise: boolean): ProbeItemTone {
  if (isNoise) return "neutral";
  if (c.tag === "大额转入") return "neutral";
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

/**
 * Classifies whether an on-chain dispersal event's exchange source is explicitly verified on-chain,
 * explicitly cross-chain inferred, unverified (exchange name only, no source grade in push), or unknown.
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
    typeof f.sourceGrade === "string" ? f.sourceGrade : "",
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

  if (hasExplicitOnchainVerification(f)) {
    return {
      confidence: "confirmed_exchange",
      rawExchange,
      cleanExchange: clean,
      evidenceNote: null,
    };
  }

  // Current v1 pushes carry only the bare exchange name without an on-chain label verification grade.
  // Downgrade to pending verification rather than claiming a confirmed withdrawal.
  return {
    confidence: "unverified_exchange",
    rawExchange,
    cleanExchange: clean,
    evidenceNote: `当前推送仅提供交易所名「${clean}」，未附带本链热钱包核验等级（可能包含跨链推断钱包），暂按来源待核实展示。`,
  };
}

function classifyMultisigSource(
  e: OnchainEvent,
  exchangeBars: readonly ProbeExchangeSlice[],
): {
  heading: string;
  confidence: ProbeSourceConfidence;
  evidenceNote: string | null;
} {
  const f = e.facts;
  const safes = finiteNumber(f.safes) ?? 0;
  const owners = finiteNumber(f.owners) ?? 0;
  const total = finiteNumber(f.total) ?? 0;
  const inferredSigner = f.signerSource !== "event_block";

  const inferredExchanges = exchangeBars
    .filter((slice) => slice.inferred || CROSS_CHAIN_PATTERN.test(slice.exchange))
    .map((slice) => cleanExchangeName(slice.exchange) || slice.exchange);

  const byExchangeRaw = typeof f.byExchange === "string" ? f.byExchange : "";
  const extraFields = [
    byExchangeRaw,
    typeof f.exchangeLabel === "string" ? f.exchangeLabel : "",
    typeof f.exchangeSource === "string" ? f.exchangeSource : "",
    typeof f.sourceGrade === "string" ? f.sourceGrade : "",
    e.headline,
  ];
  const hasCrossChain =
    inferredExchanges.length > 0 ||
    f.exchangeInferred === true ||
    f.crossChainInferred === true ||
    extraFields.some((t) => CROSS_CHAIN_PATTERN.test(t));

  if (hasCrossChain) {
    const normalizedNames = inferredExchanges.length
      ? [...new Set(inferredExchanges)].map((name) => `疑似 ${name}（跨链推断）`)
      : ["疑似交易所（跨链推断）"];
    const signerSuffix = inferredSigner ? "（签名人仅按当前状态推断）" : "";
    const heading = `${safes} 个同签名人多签（${owners} 名签名人）收到 ${normalizedNames.join("、")} 等来源转出共 ${formatTokensZh(total)}${signerSuffix}`;
    return {
      heading,
      confidence: "cross_chain_inferred",
      evidenceNote: `提币来源含跨链推断标签（${normalizedNames.join("、")}），非本链直接核验的热钱包标签。`,
    };
  }

  if (!exchangeBars.length && !byExchangeRaw.trim()) {
    return {
      heading: `${safes} 个同签名人多签（${owners} 名签名人）收到 ${formatTokensZh(total)}，来源待核实`,
      confidence: "unknown",
      evidenceNote: "未列出具体交易所明细，资金来源待核实。",
    };
  }

  const allSlicesVerified =
    exchangeBars.length > 0 && exchangeBars.every((slice) => slice.verified === true);
  if (hasExplicitOnchainVerification(f) || allSlicesVerified) {
    return {
      heading: e.headline,
      confidence: "confirmed_exchange",
      evidenceNote: null,
    };
  }

  const exchangeNames = exchangeBars.length
    ? exchangeBars.map((s) => cleanExchangeName(s.exchange) || s.exchange).join("、")
    : "标记交易所";
  const signerSuffix = inferredSigner ? "；签名人仅按当前状态推断" : "";
  return {
    heading: `${safes} 个同签名人多签（${owners} 名签名人）收到标记为 ${exchangeNames} 的 ${formatTokensZh(total)}（来源等级待核实${signerSuffix}）`,
    confidence: "unverified_exchange",
    evidenceNote: `当前推送仅提供交易所名（${exchangeNames}），未附带本链热钱包核验等级，暂按来源待核实展示。`,
  };
}

function resolveSubwalletTracking(
  e: OnchainEvent,
  snapshotRefMs: number,
): { state: SubwalletTrackState; trackUntilMs: number | null } {
  const f = e.facts;
  const lastLegMs = finiteNumber(f.lastLegMs);
  const trackUntilMs =
    finiteNumber(f.trackUntilMs) ?? (lastLegMs !== null ? lastLegMs + SUBWALLET_TRACK_MS : null);

  if (f.status !== "closed") {
    return { state: "active", trackUntilMs };
  }
  if (trackUntilMs !== null && snapshotRefMs > 0) {
    return {
      state: snapshotRefMs < trackUntilMs ? "active" : "ended",
      trackUntilMs,
    };
  }
  return { state: "unknown", trackUntilMs };
}

// Old senders reported observations under exchangeAmount / secondaryAmount.
// A new sender may emit explicit null limits for a batch predating attribution.
export function describeSubwalletOutflows(f: OnchainEvent["facts"]) {
  const hasAllocation = [
    "attributableTotalUpper", "attributionUncertain", "walletTotalOut", "walletExchangeAmount",
    "walletSecondaryAmount", "walletSwapAmount", "walletBackToSource",
  ].some(key => Object.hasOwn(f, key));
  const destination = (count: unknown, observed: unknown, limit: unknown) => {
    const recipients = finiteNumber(count) ?? 0;
    const wallet = formatLedgerTokens(hasAllocation ? observed : limit);
    const text = hasAllocation
      ? `${recipients} 个地址 · 钱包 ${wallet} · 本批上限 ${formatLedgerTokens(limit)}`
      : `${recipients} 个地址 · 钱包 ${wallet}`;
    return { recipients, wallet, text };
  };
  return {
    total: hasAllocation ? { wallet: formatLedgerTokens(f.walletTotalOut), upper: formatLedgerTokens(f.attributableTotalUpper) } : null,
    uncertain: f.attributionUncertain === true,
    exchange: destination(f.exchangeRecipients, f.walletExchangeAmount, f.exchangeAmount),
    secondary: destination(f.secondaryRecipients, f.walletSecondaryAmount, f.secondaryAmount),
  };
}

type SubwalletOutflows = ReturnType<typeof describeSubwalletOutflows>;

function buildDispersalStatusPills(
  facts: OnchainEvent["facts"],
  outflows: SubwalletOutflows,
  sourceConfidence: ProbeSourceConfidence,
  trackState: SubwalletTrackState,
  trackUntilMs: number | null,
): ProbeStatusPill[] {
  const pills: ProbeStatusPill[] = [];
  const closed = facts.status === "closed";
  const growth = typeof facts.growth === "string" && facts.growth.includes("→") ? facts.growth : null;

  if (closed) {
    pills.push({ label: "分发窗口已结束", tone: "muted" });
    if (trackState === "active" && trackUntilMs !== null) {
      pills.push({ label: `子钱包追踪至 ${formatShanghaiDateTime(trackUntilMs)}`, tone: "blue" });
    } else if (trackState === "ended") {
      pills.push({ label: "子钱包追踪已截止", tone: "muted" });
    } else if (trackUntilMs !== null) {
      pills.push({ label: `追踪截止 ${formatShanghaiDateTime(trackUntilMs)}`, tone: "muted" });
    }
  } else if (growth) {
    pills.push({ label: `追踪中 · ${growth} 地址`, tone: "blue" });
  } else {
    pills.push({ label: "72h 追踪中", tone: "blue" });
  }

  if (outflows.uncertain) {
    pills.push({ label: "归因不确定", tone: "warning" });
  }
  if (sourceConfidence === "unknown" || sourceConfidence === "unverified_exchange") {
    pills.push({ label: "来源待核实", tone: "warning" });
  } else if (sourceConfidence === "cross_chain_inferred") {
    pills.push({ label: "来源跨链推断", tone: "warning" });
  }

  const gasTopups = finiteNumber(facts.gasTopups);
  if (gasTopups && gasTopups > 0) {
    pills.push({ label: `追踪期补 Gas ${gasTopups}`, tone: "warning" });
  }
  if (outflows.exchange.recipients > 0) {
    pills.push({ label: `回流交易所 ${outflows.exchange.recipients} 地址`, tone: "danger" });
  }
  if (outflows.secondary.recipients > 0) {
    pills.push({ label: `二次转出 ${outflows.secondary.recipients} 地址`, tone: "warning" });
  }
  return pills;
}

function buildDispersalWatchPoint(
  facts: OnchainEvent["facts"],
  outflows: SubwalletOutflows,
  trackState: SubwalletTrackState,
  trackUntilMs: number | null,
): string {
  const { exchange, secondary } = outflows;
  if (exchange.recipients > 0) {
    return `已有 ${exchange.recipients} 个收款地址回流交易所（钱包转出 ${exchange.wallet}），继续核对资金来源。`;
  }
  const gasTopups = finiteNumber(facts.gasTopups) ?? 0;
  if (gasTopups > 0) {
    return `追踪期内 ${gasTopups} 个子钱包补充 Gas，重点观察是否紧接二次转出或回流交易所。`;
  }
  if (secondary.recipients > 0) {
    return `已有 ${secondary.recipients} 个子钱包出现二次转出，继续跟踪资金是否汇总至交易所。`;
  }
  if (facts.status === "closed") {
    if (trackState === "active" && trackUntilMs !== null) {
      return `分发窗口已结束，子钱包仍持续追踪至 ${formatShanghaiDateTime(trackUntilMs)} UTC+8，继续观察是否补 Gas、二次转出或回流交易所。`;
    }
    if (trackState === "ended" && trackUntilMs !== null) {
      return `分发窗口与子钱包 72h 追踪均已截止（${formatShanghaiDateTime(trackUntilMs)} UTC+8），保留复盘参考。`;
    }
    if (trackUntilMs !== null) {
      return `分发窗口已结束，子钱包追踪截止时间 ${formatShanghaiDateTime(trackUntilMs)} UTC+8，具体状态以最新扫描为准。`;
    }
    return "分发窗口已结束，子钱包追踪截止时间未知，以链上最新流转记录为准。";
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
  } else if (sourceConfidence === "unknown" || sourceConfidence === "unverified_exchange") {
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
  return "核对各所入账明细，跟进同组多签后续是否继续收币或向交易所回转。";
}

function buildProbeCaseStatusPills(
  c: ProbeCase,
  sourceConfidence: ProbeSourceConfidence,
): ProbeStatusPill[] {
  const pills: ProbeStatusPill[] = [];
  if (c.tag === "大额转入" && sourceConfidence === "unknown") {
    pills.push({ label: "归属待核实", tone: "warning" });
  }
  if (sourceConfidence === "cross_chain_inferred") {
    pills.push({ label: "来源跨链推断", tone: "warning" });
  }
  if (c.pending) {
    const separate = c.amountTokens > 0 && !c.unverifiedSource;
    pills.push({ label: `${separate ? "另有 " : ""}${formatLedgerTokens(c.pending.amount)}待核实`, tone: "warning" });
  }
  if (c.unverifiedSource) {
    pills.push({ label: "来源待核实", tone: "warning" });
  }
  if (c.internalSweeps?.length) {
    const inferredCount = c.internalSweeps.filter((s) => s.from.status === "跨链推断").length;
    pills.push({
      label:
        inferredCount > 0
          ? `内部归集 ${c.internalSweeps.length} 笔（含跨链推断）`
          : `内部归集 ${c.internalSweeps.length} 笔`,
      tone: "muted",
    });
  }
  if (c.verdictSource === "minimax" || c.verdictSource === "gemini") {
    pills.push({ label: "AI 判断", tone: "accent" });
  }
  return pills;
}

function normalizeOnchainEvent(
  e: OnchainEvent,
  profiles: readonly OnchainProfile[],
  snapshotRefMs: number,
): UnifiedProbeItem {
  const f = e.facts;
  const priceUsd = finiteNumber(f.priceUsd);
  const change24hPct = finiteNumber(f.change24hPct);
  const txHashes = parseTxHashes(f);

  if (e.kind === "dispersal") {
    const isClosed = f.status === "closed";
    const { state: trackState, trackUntilMs } = resolveSubwalletTracking(e, snapshotRefMs);
    const outflows = describeSubwalletOutflows(f);
    const { total, uncertain, exchange: returned, secondary } = outflows;
    const attribution = total
      ? `钱包实际总转出 ${total.wallet}，本批可归因上限 ${total.upper}${uncertain ? "，归因不确定" : ""}。`
      : "";
    const watchPoint = attribution + buildDispersalWatchPoint(f, outflows, trackState, trackUntilMs);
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
      noteParts.push("各去向按该批已知出入流水计算，无法确认地址归属或买卖意图。");
    } else if (sourceConfidence === "cross_chain_inferred" && exchange) {
      noteParts.push(
        `来源标签为疑似 ${exchange}（跨链推断，未经本链核验）；各去向按已知流水计算，无法确认归属或买卖。`,
      );
    } else if (sourceConfidence === "unverified_exchange" && exchange) {
      noteParts.push(
        `标记来源「${exchange}」未附带本链核验等级，暂按来源待核实处理；各去向按已知流水计算。`,
      );
    } else {
      noteParts.push("未见本链交易所提币来源，来源待核实；仅展示源地址向子钱包的分发结果。");
    }
    if (remaining !== null && remaining <= 0) noteParts.push("源地址推算剩余 0 枚（图中不画剩余流）。");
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
    const growthText =
      typeof f.growth === "string" && f.growth.trim() ? f.growth.trim() : `${recipients} 个地址`;
    const firstLeg = formatShanghaiDateTime(finiteNumber(f.firstLegMs));
    const lastLeg = formatShanghaiDateTime(finiteNumber(f.lastLegMs));
    const trackingWindowText = isClosed
      ? trackState === "active" && trackUntilMs !== null
        ? `分发窗口已结束，子钱包继续追踪至 ${formatShanghaiDateTime(trackUntilMs)}。`
        : trackState === "ended" && trackUntilMs !== null
          ? `分发窗口与子钱包追踪均已截止（${formatShanghaiDateTime(trackUntilMs)}）。`
          : trackUntilMs !== null
            ? `分发窗口已结束（子钱包追踪截止 ${formatShanghaiDateTime(trackUntilMs)}）。`
            : "分发窗口已结束。"
      : "";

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
        text: `地址数 ${growthText}，分发窗口 ${firstLeg} → ${lastLeg}，累计分发 ${formatTokensZh(distributed)}。${trackingWindowText}`,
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
        text: `回流交易所 ${returned.text}。二次转出 ${secondary.text}。${
          f.balanceStopped ? "余额查询已达上限，转账继续跟踪。" : ""
        }`,
        warn: uncertain || returned.recipients > 0 || (gasTopups ?? 0) > 0,
      },
      {
        icon: "eye",
        label: "后续观察",
        text: watchPoint,
        emphasize: true,
      },
    ];

    const rigorNotes: string[] = [];
    if (sourceCheck.evidenceNote) rigorNotes.push(sourceCheck.evidenceNote);
    rigorNotes.push("链上批量分发仅反映筹码拆分路径，无法确认归属或买卖方向。");
    if (usedPriorHoldings) rigorNotes.push("源地址在提币前已有持仓，本次分发另动用原有持仓。");
    if (f.balanceStopped) {
      rigorNotes.push("子钱包余额采样已达本批预算上限，但 Transfer 事件仍在持续跟踪。");
    }

    // Title & heading strictly aligned with source evidence (review-63-r1 §1).
    const sourceShort = sourceAddress ? shortHex(sourceAddress) : "源地址";
    let tag: string;
    let title: string;
    let heading: string;
    let pathSummary: string;
    let originSubtitle: string;

    if (sourceConfidence === "confirmed_exchange" && exchange) {
      tag = "提币拆分";
      title = `${exchange} 提币后拆分`;
      heading = `${sourceShort} 从 ${exchange} 提出 ${formatTokensZh(originAmount)} 后，分发给 ${recipients} 个地址共 ${formatTokensZh(distributed)}`;
      pathSummary = `${exchange} → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `${exchange} 提出 ${formatTokensZh(originAmount)}`;
    } else if (sourceConfidence === "cross_chain_inferred" && exchange) {
      tag = "批量分发";
      title = `疑似 ${exchange}（跨链推断）后批量分发`;
      heading = `${sourceShort} 收到疑似 ${exchange}（跨链推断）转出 ${formatTokensZh(originAmount)} 后，分发给 ${recipients} 个地址共 ${formatTokensZh(distributed)}`;
      pathSummary = `疑似 ${exchange}（跨链推断） → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `疑似 ${exchange}（跨链推断）转出 ${formatTokensZh(originAmount)}`;
    } else if (sourceConfidence === "unverified_exchange" && exchange) {
      tag = "批量分发";
      title = `批量分发，来源待核实（关联 ${exchange}）`;
      heading = `批量分发，来源待核实：${sourceShort} 收到标记为 ${exchange} 的 ${formatTokensZh(originAmount)} 后，分发给 ${recipients} 个地址共 ${formatTokensZh(distributed)}`;
      pathSummary = `${exchange}（来源待核实） → ${sourceShort} → ${recipients} 个地址`;
      originSubtitle = `标记来源 ${exchange}（待核实） ${formatTokensZh(originAmount)}`;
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
      priorityTier: isClosed && trackState === "ended" ? 3 : 1,
      symbol: e.symbol,
      chain: e.chain,
      contract: e.contract,
      tag,
      tone: "blue",
      sourceConfidence,
      sourceEvidenceNote: sourceCheck.evidenceNote,
      subwalletTrackState: trackState,
      change24hPct,
      priceUsd,
      amountTokens: totalTokens,
      amountUsd,
      confirmedAmountUsd: 0,
      amountDisplay: formatTokensZh(totalTokens),
      amountSubDisplay: amountUsd !== null ? formatApproxUsdZh(amountUsd) : `${recipients} 个地址`,
      title,
      heading,
      subtitle: subtitleParts.join(" · "),
      pathSummary,
      watchPoint,
      statusPills: buildDispersalStatusPills(f, outflows, sourceConfidence, trackState, trackUntilMs),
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
  const multisigSource = classifyMultisigSource(e, rawExchangeBars);
  const exchangeBars: ProbeExchangeSlice[] = rawExchangeBars.map((slice) => {
    const clean = cleanExchangeName(slice.exchange) || slice.exchange;
    if (slice.inferred || CROSS_CHAIN_PATTERN.test(slice.exchange)) {
      return { ...slice, exchange: `疑似 ${clean}（跨链推断）` };
    }
    if (multisigSource.confidence === "unverified_exchange" && !slice.verified) {
      return { ...slice, exchange: `${clean}（待核）` };
    }
    return { ...slice, exchange: clean };
  });
  const safeEntries = parseSafeList(f);
  const amountUsd = priceUsd !== null && total > 0 ? total * priceUsd : null;

  const exchangeListText = exchangeBars.length
    ? `${exchangeBars.length} 家${multisigSource.confidence === "confirmed_exchange" ? "交易所" : "标记来源"}（${exchangeBars.map((s) => s.exchange).join(" / ")}）`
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
      label: "入账路径",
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
      }入账时点不能等同于实际买入成本。`,
    },
    {
      icon: "eye",
      label: "后续观察",
      text: buildMultisigWatchPoint(f),
      emphasize: true,
    },
  ];

  const rigorNotes: string[] = [
    "按相邻提币时间窗与签名人归组，不代表全部多签用于同一目的；入账时点价不等于买入成本。",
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

  const multisigTag = multisigSource.confidence === "confirmed_exchange" ? "多签提币" : "多签收币";
  const multisigTitle =
    multisigSource.confidence === "confirmed_exchange"
      ? `${safes} 个多签连续提币`
      : multisigSource.confidence === "cross_chain_inferred"
        ? `${safes} 个多签收币（疑似跨链推断来源）`
        : `${safes} 个多签集中收币，来源待核实`;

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
    tag: multisigTag,
    tone: "buy",
    sourceConfidence: multisigSource.confidence,
    sourceEvidenceNote: multisigSource.evidenceNote,
    subwalletTrackState: null,
    change24hPct,
    priceUsd,
    amountTokens: total,
    amountUsd,
    confirmedAmountUsd: 0,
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

function sanitizeInferredProbeHeadline(headline: string): string {
  // Rewrite definitive "从 OKX（跨链推断） 提出" -> "收到疑似 OKX（跨链推断）转出"
  if (/从\s*[^提]*跨链推断[^提]*提出/.test(headline)) {
    return headline.replace(/从\s*([^提]+?)\s*提出/, "收到疑似 $1 转出");
  }
  return headline;
}

function normalizeProbeCase(c: ProbeCase): UnifiedProbeItem {
  const { isNoise, reason } = isNoiseProbeCase(c);
  const category = classifyProbeCaseCategory(c, isNoise);
  const tone = mapProbeTone(c, isNoise);
  const derivativesSummary = buildDerivativesSummary(c.derivatives);

  const hasInferredPath = c.path.some(
    (row) => CROSS_CHAIN_PATTERN.test(row.from) || CROSS_CHAIN_PATTERN.test(row.to),
  );
  const hasInferredText =
    CROSS_CHAIN_PATTERN.test(c.headline) || c.why.some((line) => CROSS_CHAIN_PATTERN.test(line));
  const hasCrossChainSweep = Boolean(c.internalSweeps?.some((s) => s.from.status === "跨链推断"));
  // A deposit's path and amount already exclude pending transfers. Both the rule
  // and AI can mention those other transfers in the explanation.
  const hasDepositPath = (c.tag === "大户充值" || c.tag === "项目方充值") && c.path.length > 0;
  const hasInferredFlow = hasInferredPath || (!hasDepositPath && hasInferredText);
  const linkedSplit = category === "dispersal";
  const isWithdrawal = c.tag === "提币新地址" || (linkedSplit && c.withdrawal === true);
  const isUnknownRecipient = c.tag === "大额转入" && !isWithdrawal;

  let sourceConfidence: ProbeSourceConfidence;
  let sourceEvidenceNote: string | null = null;
  let confirmedAmountUsd = 0;

  if (isNoise) {
    sourceConfidence = c.unverifiedSource
      ? "unknown"
      : hasInferredFlow || hasCrossChainSweep
        ? "cross_chain_inferred"
        : "confirmed_exchange";
    confirmedAmountUsd = 0;
  } else if (isUnknownRecipient) {
    sourceConfidence = "unknown";
    sourceEvidenceNote = linkedSplit
      ? "已按原始转账匹配后续分发，资金来源仍待核实，未计入已证实规模。"
      : "收款地址归属未知（仅因高活跃记录提示），不计入交易所抛压或已证实规模。";
    confirmedAmountUsd = 0;
  } else if (hasInferredFlow) {
    sourceConfidence = "cross_chain_inferred";
    if (isWithdrawal && c.path.length > 0) {
      const confirmedTokens = c.path
        .filter((row) => !CROSS_CHAIN_PATTERN.test(row.from) && !CROSS_CHAIN_PATTERN.test(row.to))
        .reduce((sum, row) => sum + (Number.isFinite(row.amount) ? row.amount : 0), 0);
      if (confirmedTokens > 0 && c.price > 0 && Number.isFinite(c.price)) {
        confirmedAmountUsd = Math.min(c.amountUsd, confirmedTokens * c.price);
        sourceEvidenceNote = `混合证据：仅本链确认提币（${formatTokensZh(confirmedTokens)}）计入已证实规模，跨链推断部分已排除。`;
      } else {
        confirmedAmountUsd = 0;
        sourceEvidenceNote = "转出钱包仅具跨链推断标签，交易所身份待核实；该笔不计入已证实规模。";
      }
    } else {
      confirmedAmountUsd = 0;
      sourceEvidenceNote = "路径含跨链推断标签，未核验前不计入已证实规模。";
    }
  } else {
    sourceConfidence = "confirmed_exchange";
    confirmedAmountUsd = Number.isFinite(c.amountUsd) && c.amountUsd > 0 ? c.amountUsd : 0;
  }

  const displayHeadline = hasInferredFlow ? sanitizeInferredProbeHeadline(c.headline) : c.headline;

  const watchPoint =
    c.next[0]?.replaceAll("**", "").trim() ||
    (isNoise
      ? "当前仅见内部归集或待核实流向，暂不作为独立抛压信号。"
      : isUnknownRecipient
        ? "观察收款地址后续转出路径，归属待核实。"
        : "持续跟踪源地址余量与交易所净流入变化。");

  const rigorNotes: string[] = [];
  if (sourceEvidenceNote) rigorNotes.push(sourceEvidenceNote);
  if (c.pending) {
    rigorNotes.push(
      `待核实 ${c.pending.amount.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 枚（${c.pending.reasons.join("、")}），不计入外部流入。`,
    );
  }
  if (c.unverifiedSource) {
    rigorNotes.push("已证实部分低于推送门槛：其余来自未标注地址或跨链推断交易所钱包，仅展示不推送。");
  }
  if (hasCrossChainSweep) {
    rigorNotes.push("部分归集地址标签来自跨链推断，需结合原始转账日志复核。");
  }
  if (c.coverage?.length) {
    rigorNotes.push(...c.coverage);
  }

  const structuredFacts: ProbeStructuredFact[] = [
    ...(sourceEvidenceNote
      ? [{ icon: "shield" as const, label: "来源依据", text: sourceEvidenceNote, warn: true }]
      : []),
    {
      icon: "time",
      label: linkedSplit ? "分发路径" : "路径摘要",
      text: c.detail || buildProbePathSummary(c),
    },
    ...(derivativesSummary
      ? [{ icon: "bars" as const, label: "合约参考", text: derivativesSummary }]
      : []),
    ...(rigorNotes.length && !sourceEvidenceNote
      ? [
          {
            icon: "shield" as const,
            label: "口径与边界",
            text: rigorNotes[0],
            warn: Boolean(c.pending || c.unverifiedSource),
          },
        ]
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
      c.path
        .flatMap((row) => (row.transfers ?? []).map((t) => t.tx))
        .concat((c.internalSweeps ?? []).map((s) => s.transfer.tx)),
    ),
  ];

  const subtitleParts = [
    `${CHAIN_LABELS[c.chain]} 链`,
    formatApproxUsdZh(c.amountUsd),
    c.price > 0 ? `现价 ${formatPriceUsd(c.price)}（滚动 24h）` : null,
  ].filter(Boolean);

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
    tag: linkedSplit ? "批量分发" : c.tag,
    tone,
    sourceConfidence,
    sourceEvidenceNote,
    subwalletTrackState: null,
    change24hPct: Number.isFinite(c.change24hPct) ? c.change24hPct : null,
    priceUsd: c.price > 0 && Number.isFinite(c.price) ? c.price : null,
    amountTokens: c.amountTokens,
    amountUsd: c.amountUsd,
    confirmedAmountUsd,
    amountDisplay: linkedSplit ? formatLedgerTokens(c.amountTokens) : formatTokensZh(c.amountTokens),
    amountSubDisplay: formatApproxUsdZh(c.amountUsd),
    title: displayHeadline,
    heading: displayHeadline,
    subtitle: subtitleParts.join(" · "),
    pathSummary: buildProbePathSummary(c),
    watchPoint,
    statusPills: buildProbeCaseStatusPills(c, sourceConfidence),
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
 * Order: Phase-2 active / still tracking sub-wallets -> Phase-1 active -> Phase-2 tracking ended -> internal sweeps / pending-only.
 */
export function normalizeProbeItems(
  probe: ProbeSnapshot,
  onchain: OnchainSnapshot | null | undefined,
): UnifiedProbeItem[] {
  const items: UnifiedProbeItem[] = [];
  const profiles = onchain?.profiles ?? [];
  const chainRefMs = new Map<ProbeChain, number>();
  for (const chainStatus of onchain?.status.chains ?? []) {
    if (chainStatus.lastScanMs && Number.isFinite(chainStatus.lastScanMs)) {
      chainRefMs.set(chainStatus.chain, chainStatus.lastScanMs);
    }
  }
  const baseSnapshotRefMs = Math.max(
    onchain?.status.generatedAtMs ?? 0,
    onchain?.receivedAtMs ?? 0,
  );

  for (const e of onchain?.events ?? []) {
    const refMs = Math.max(baseSnapshotRefMs, chainRefMs.get(e.chain) ?? 0, e.updatedMs);
    items.push(normalizeOnchainEvent(e, profiles, refMs));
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
  if (chainErrors.length) {
    issues.push(`${chainErrors.map((c) => CHAIN_LABELS[c.chain]).join("/")} 扫描失败`);
  }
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
 * - Step-2 `marketSummary` (HK local DB read): BTC/USD, 山寨 7d 普涨度, BTC 市占率, 本期链上异动.
 * - Step-1 pure-snapshot mode: 4 snapshot-derived tiles; confirmed USD strictly excludes unknown-owner
 *   receipts, internal sweeps, unverified sources, and cross-chain inferred hops.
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
  const confirmedProbe = items.filter(
    (item) => item.sourceKind === "probe" && !item.isNoise && item.confirmedAmountUsd > 0,
  );
  const unconfirmedProbe = items.filter(
    (item) => item.sourceKind === "probe" && !item.isNoise && item.confirmedAmountUsd <= 0,
  );

  const anomalyTile: ProbeMetricTile = {
    id: "anomalies",
    label: "本期链上异动",
    value: `${highSignal.length} 条`,
    badge: noiseCount > 0 ? `+${noiseCount} 归集/待核` : undefined,
    badgeTone: "muted",
    sub: `主动扫描 ${activeOnchain.length} · 尽调证实 ${confirmedProbe.length}${
      unconfirmedProbe.length > 0 ? ` · 待核/推断 ${unconfirmedProbe.length}` : ""
    }`,
    tone: "default",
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
        badgeTone:
          btc?.change24hPct != null ? (btc.change24hPct >= 0 ? "success" : "danger") : "muted",
        sub: btc?.sub ?? "香港本地行情 · 滚动 24h",
      },
      {
        id: "breadth",
        label: "山寨 7d 普涨度",
        value: breadth ? `${breadth.pct7d.toFixed(0)}%` : "—",
        sub: breadth ? (breadth.sub ?? `${breadth.up7d} / ${breadth.coins} 永续高于 7 日前`) : "待本地市场温度更新",
        tone: breadth
          ? breadth.pct7d >= 55
            ? "success"
            : breadth.pct7d <= 35
              ? "danger"
              : "default"
          : "default",
      },
      {
        id: "dominance",
        label: "BTC 市占率",
        value: dom ? `${dom.btcPct.toFixed(1)}%` : "—",
        badge: dom?.change24hPct != null ? formatPctSigned(dom.change24hPct, 2) : undefined,
        badgeTone:
          dom?.change24hPct != null ? (dom.change24hPct >= 0 ? "warning" : "success") : "muted",
        sub: dom?.sub ?? (dom?.ethPct != null ? `ETH ${dom.ethPct.toFixed(1)}% · 本地缓存` : "香港本地缓存"),
      },
      anomalyTile,
    ];
  }

  // A linked case and its independent scan share one distribution event.
  const dispersalCount = items.filter((item) => item.sourceKind === "onchain" && item.category === "dispersal").length;
  const multisigCount = items.filter((item) => item.category === "multisig").length;
  const totalRecipients = items.reduce((sum, item) => sum + (item.sankey?.recipients ?? 0), 0);
  const gasTopups = items.reduce(
    (sum, item) => sum + (finiteNumber(item.onchainEvent?.facts.gasTopups) ?? 0),
    0,
  );

  const confirmedUsd = confirmedProbe.reduce((sum, item) => sum + item.confirmedAmountUsd, 0);
  const inflowCount = confirmedProbe.filter((item) => item.category === "inflow").length;
  const outflowCount = confirmedProbe.filter((item) => item.category === "outflow").length;

  const profiles = onchain?.profiles ?? [];
  const dormantWakes = profiles.filter((p) => p.dormantWake).length;
  const health = getScanHealthSummary(onchain, probe);

  const flowSub =
    confirmedProbe.length > 0
      ? `进所抛压 ${inflowCount} · 买入/提币 ${outflowCount}${unconfirmedProbe.length > 0 ? ` · 另 ${unconfirmedProbe.length} 案待核/推断` : ""}`
      : unconfirmedProbe.length > 0
        ? `${unconfirmedProbe.length} 案归属待核或推断（不计入已证实）`
        : "当前无已证实大额案例";

  return [
    anomalyTile,
    {
      id: "tracking",
      label: "主动扫描追踪",
      value: `${dispersalCount + multisigCount} 项`,
      badge:
        gasTopups > 0
          ? `补 Gas ${gasTopups}`
          : activeOnchain.length > 0
            ? `${activeOnchain.length} 追踪中`
            : undefined,
      badgeTone: gasTopups > 0 ? "warning" : "muted",
      sub: `拆分 ${dispersalCount}（${totalRecipients} 地址）· 多签 ${multisigCount}`,
      tone: dispersalCount + multisigCount > 0 ? "blue" : "default",
    },
    {
      id: "flow-usd",
      label: "尽调已证实规模",
      value: confirmedUsd > 0 ? formatApproxUsdZh(confirmedUsd).replace(/^≈\s*/, "") : "暂无",
      badge: confirmedProbe.length > 0 ? `${confirmedProbe.length} 案` : undefined,
      badgeTone:
        inflowCount > outflowCount ? "danger" : outflowCount > inflowCount ? "success" : "muted",
      sub: flowSub,
      tone:
        confirmedProbe.length === 0
          ? "default"
          : inflowCount > outflowCount
            ? "danger"
            : outflowCount > inflowCount
              ? "success"
              : "default",
    },
    {
      id: "profiles",
      label: "90 天重点档案",
      value: `${profiles.length} 个`,
      badge: dormantWakes > 0 ? `苏醒 ${dormantWakes}` : health.label,
      badgeTone:
        dormantWakes > 0
          ? "warning"
          : health.level === "normal"
            ? "success"
            : health.level === "warn"
              ? "warning"
              : "muted",
      sub: onchain
        ? `推送 ${formatShanghaiDateTime(onchain.receivedAtMs)} UTC+8`
        : `尽调更新 ${formatShanghaiDateTime(probe.generatedAtMs)} UTC+8`,
    },
  ];
}
