import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
// 山寨尽调 worker: open a case when the runner board flags a coin (主升中 / 庄撤退) or it gains ≥ 40% in 24h, then
// every cycle re-read its last 24h of large transfers on ETH/BSC/Base, trace them, and write a ProbeCase card.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runWithAiProviderFallback } from "./ai-provider-fallback.ts";
import { getAlphaSummaryProviderCandidates } from "./alpha-summary.ts";
import { buildProbeCase, CASE_RULES, shouldPush } from "./altcoin-probe-case.ts";
import { binanceCloses, binancePositioning, ChainReader, hyperliquidPosition, lookupContracts, perpBase, probeRpcUrls, type FetchLike, type TransferCollector } from "./altcoin-probe-chain.ts";
import { createLabelLookup, openProbeLabelDb } from "./altcoin-probe-labels.ts";
import { probeSafe, sharedOwners } from "./altcoin-probe-safe.ts";
import { traceTransfers, type ProbeTransfer, type TraceResult } from "./altcoin-probe-trace.ts";
import { DISPERSAL_RULES, batchRecipients, detectDispersals, mergeDispersals, resolveDispersalWindows, trackFollowUps, type DispersalEvent } from "./altcoin-probe-dispersal.ts";
import { MULTISIG_RULES, buildClusters, clusterEntries, mergeClusterEntries, type ClusterEntry, type SafeOwnerSnapshot } from "./altcoin-probe-multisig.ts";
import type { LabelLookup, ProbeCase, ProbeChain, ProbeEntity, ProbeSnapshot } from "./altcoin-probe-types.ts";
import type { EnvLike, PushEvent } from "./important-push-types.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";

export const PROBE_RULES = {
  gain24hPct: 40,
  caseTtlMs: 48 * 3600_000,
  reopenAfterMs: 24 * 3600_000,
  windowMs: 24 * 3600_000,
  /** Transfers below this USD value are ignored (keeps log volume and trace noise down). */
  minTransferUsd: 20_000,
  maxNewCasesPerCycle: 4,
  maxCasesPerCycle: 8,
  /** Safe probes per chain per case scan (flow sources first, then large withdrawal recipients); results are cached. */
  maxSafeProbes: 6,
  /** Below-threshold logs kept per chain scan for batch-distribution detection (no block headers are fetched for them). */
  maxSmallTransfers: 5000,
  /** After an outage, resume from the last fully scanned block, reading at most this many getLogs pages extra. */
  maxBackfillPages: 40,
  /** Ledgers, scan progress and gaps are kept this long (the multisig window). */
  ledgerMs: 72 * 3600_000,
  contractCacheMs: 7 * 24 * 3600_000,
  ruleVersion: PROBE_ATTRIBUTION_VERSION,
} as const;

type CaseRow = { id: string; symbol: string; perp: string; trigger: ProbeCase["trigger"]; openedAtMs: number; card: ProbeCase | null; pushed: string[] };

export function openProbeStore(path = getRuntimeDataPath(process.env, "market-alerts", "altcoin-probe.sqlite")) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS probe_cases (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, perp TEXT NOT NULL, trig TEXT NOT NULL,
      opened_at INTEGER NOT NULL, card_json TEXT, pushed_json TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS probe_cases_symbol ON probe_cases(symbol, opened_at);
    CREATE TABLE IF NOT EXISTS probe_contracts (symbol TEXT PRIMARY KEY, json TEXT, checked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS probe_headers (
      chain TEXT NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL, at_ms INTEGER NOT NULL,
      PRIMARY KEY(chain, height)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS probe_headers_time ON probe_headers(at_ms);
    CREATE TABLE IF NOT EXISTS probe_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  const headerAt = db.prepare("SELECT at_ms FROM probe_headers WHERE chain=? AND height=? AND hash=?");
  const saveHeaders = db.prepare(`INSERT OR REPLACE INTO probe_headers(chain,height,hash,at_ms)
    SELECT ?, value->>0, value->>1, value->>2 FROM json_each(?)`);
  const readCard = (json: unknown) => {
    const card = json ? JSON.parse(String(json)) as ProbeCase : null;
    return card?.attributionVersion === PROBE_ATTRIBUTION_VERSION ? card : null;
  };
  function cached<T>(k: string, nowMs: number, field: string): T | undefined {
    const raw = (db.prepare("SELECT v FROM probe_meta WHERE k=?").get(k) as { v: string } | undefined)?.v;
    if (!raw) return undefined;
    const row = JSON.parse(raw) as { observedAtMs: number } & Record<string, unknown>;
    return nowMs - row.observedAtMs > MULTISIG_RULES.ownerCacheMs ? undefined : row[field] as T;
  }
  const toRow = (r: Record<string, unknown>): CaseRow => ({
    id: String(r.id), symbol: String(r.symbol), perp: String(r.perp), trigger: r.trig as CaseRow["trigger"], openedAtMs: Number(r.opened_at),
    card: readCard(r.card_json), pushed: JSON.parse(String(r.pushed_json)) as string[],
  });
  return {
    db,
    headers: {
      get(chain: ProbeChain, height: number, hash: string) {
        const row = headerAt.get(chain, height, hash);
        return row ? Number(row.at_ms) : undefined;
      },
      save(chain: ProbeChain, rows: [number, string, number][]) {
        saveHeaders.run(chain, JSON.stringify(rows));
      },
      prune(before: number) { db.prepare("DELETE FROM probe_headers WHERE at_ms < ?").run(before); },
    },
    /** Open cases: opened within the TTL, or renewed within it because the coin kept triggering. */
    openCases(nowMs: number) {
      const cutoff = nowMs - PROBE_RULES.caseTtlMs;
      return (db.prepare(`SELECT * FROM probe_cases WHERE opened_at > ?
        OR id IN (SELECT substr(k, 9) FROM probe_meta WHERE k LIKE 'renewed:%' AND CAST(v AS INTEGER) > ?)
        ORDER BY opened_at DESC`).all(cutoff, cutoff) as Record<string, unknown>[]).map(toRow);
    },
    /** Keep an open case alive instead of opening a second card for the same coin. */
    renew(id: string, nowMs: number) {
      db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(`renewed:${id}`, String(nowMs));
    },
    lastOpened(symbol: string) {
      const r = db.prepare("SELECT MAX(opened_at) AS t FROM probe_cases WHERE symbol=?").get(symbol) as { t: number | null };
      return r.t;
    },
    open(row: Omit<CaseRow, "card" | "pushed">) {
      db.prepare("INSERT OR IGNORE INTO probe_cases (id,symbol,perp,trig,opened_at) VALUES (?,?,?,?,?)").run(row.id, row.symbol, row.perp, row.trigger, row.openedAtMs);
    },
    saveCard(id: string, card: ProbeCase | null, pushed: string[]) {
      db.prepare("UPDATE probe_cases SET card_json=?, pushed_json=? WHERE id=?").run(card ? JSON.stringify(card) : null, JSON.stringify(pushed), id);
    },
    contracts(symbol: string, nowMs: number) {
      const r = db.prepare("SELECT json, checked_at FROM probe_contracts WHERE symbol=?").get(symbol) as { json: string | null; checked_at: number } | undefined;
      if (!r || nowMs - r.checked_at > PROBE_RULES.contractCacheMs) return undefined;
      return r.json ? JSON.parse(r.json) as { chain: ProbeChain; address: string }[] : null;
    },
    saveContracts(symbol: string, list: { chain: ProbeChain; address: string }[] | null, nowMs: number) {
      db.prepare("INSERT OR REPLACE INTO probe_contracts (symbol,json,checked_at) VALUES (?,?,?)").run(symbol, list ? JSON.stringify(list) : null, nowMs);
    },
    /**
     * Per-coin ledger (batch distributions + Safe withdrawals), independent of case life: a reopened case continues it.
     * JSON in probe_meta; entries older than PROBE_RULES.ledgerMs are pruned.
     */
    ledger(key: string): ProbeLedger {
      const raw = (db.prepare("SELECT v FROM probe_meta WHERE k=?").get(`ledger:${key}`) as { v: string } | undefined)?.v;
      const parsed = raw ? JSON.parse(raw) as Partial<ProbeLedger> : {};
      return { dispersals: parsed.dispersals ?? [], clusterEntries: parsed.clusterEntries ?? [] };
    },
    saveLedger(key: string, ledger: ProbeLedger) {
      db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(`ledger:${key}`, JSON.stringify(ledger));
    },
    /** Signer-set cache: `address` (current state) or `address@block` (state at that block); null means "not a Safe". */
    safe(chain: ProbeChain, address: string, nowMs: number): SafeOwnerSnapshot | null | undefined {
      return cached<SafeOwnerSnapshot | null>(`safe:${chain}:${address.toLowerCase()}`, nowMs, "snapshot");
    },
    saveSafe(chain: ProbeChain, address: string, snapshot: SafeOwnerSnapshot | null, nowMs: number) {
      db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(`safe:${chain}:${address.toLowerCase()}`, JSON.stringify({ observedAtMs: nowMs, snapshot }));
    },
    /** Token balance cache, keyed by chain, token contract and holder (never shared across tokens). */
    balance(chain: ProbeChain, token: string, address: string, nowMs: number): { balance: number; block: number; observedAtMs: number } | undefined {
      return cached(`bal:${chain}:${token.toLowerCase()}:${address.toLowerCase()}`, nowMs, "value") ?? undefined;
    },
    saveBalance(chain: ProbeChain, token: string, address: string, value: { balance: number; block: number }, nowMs: number) {
      db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(`bal:${chain}:${token.toLowerCase()}:${address.toLowerCase()}`,
        JSON.stringify({ observedAtMs: nowMs, value: { ...value, observedAtMs: nowMs } }));
    },
    /** Last fully scanned block per chain and contract, plus gaps that could not be backfilled. */
    progress(chain: ProbeChain, contract: string): ScanProgress | null {
      const raw = (db.prepare("SELECT v FROM probe_meta WHERE k=?").get(`progress:${chain}:${contract.toLowerCase()}`) as { v: string } | undefined)?.v;
      return raw ? JSON.parse(raw) as ScanProgress : null;
    },
    saveProgress(chain: ProbeChain, contract: string, progress: ScanProgress) {
      db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(`progress:${chain}:${contract.toLowerCase()}`, JSON.stringify(progress));
    },
    pruneMeta(nowMs: number) {
      const cutoff = nowMs - PROBE_RULES.ledgerMs;
      for (const { k, v } of db.prepare("SELECT k, v FROM probe_meta WHERE k LIKE 'ledger:%'").all() as { k: string; v: string }[]) {
        const ledger = JSON.parse(v) as ProbeLedger;
        const kept = {
          dispersals: (ledger.dispersals ?? []).filter(e => e.updatedMs > cutoff),
          clusterEntries: (ledger.clusterEntries ?? []).filter(e => e.atMs > cutoff),
        };
        if (!kept.dispersals.length && !kept.clusterEntries.length) db.prepare("DELETE FROM probe_meta WHERE k=?").run(k);
        else db.prepare("UPDATE probe_meta SET v=? WHERE k=?").run(JSON.stringify(kept), k);
      }
      db.prepare(`DELETE FROM probe_meta WHERE (k LIKE 'safe:%' OR k LIKE 'bal:%') AND json_extract(v, '$.observedAtMs') < ?`).run(nowMs - MULTISIG_RULES.ownerCacheMs);
      // Scan cursors are tiny (one per contract) and outlive the ledger, so a long outage still leaves a recorded gap.
      db.prepare(`DELETE FROM probe_meta WHERE k LIKE 'progress:%' AND json_extract(v, '$.atMs') < ?`).run(nowMs - PROBE_RULES.contractCacheMs);
      db.prepare(`DELETE FROM probe_meta WHERE k LIKE 'renewed:%' AND CAST(v AS INTEGER) < ?`).run(nowMs - PROBE_RULES.caseTtlMs);
    },
    meta(k: string) { return (db.prepare("SELECT v FROM probe_meta WHERE k=?").get(k) as { v: string } | undefined)?.v ?? null; },
    setMeta(k: string, v: string) { db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(k, v); },
    close() { db.close(); },
  };
}
export type ProbeStore = ReturnType<typeof openProbeStore>;
export type ProbeLedger = { dispersals: DispersalEvent[]; clusterEntries: ClusterEntry[] };
export type ScanProgress = { block: number; hash: string | null; atMs: number; gaps: { fromMs: number; toMs: number; fromBlock: number; toBlock: number }[] };

/** What the /alerts page renders. Cases without a card (nothing notable on chain) are left out. */
export function readProbeSnapshot(nowMs = Date.now(), store?: ProbeStore): ProbeSnapshot {
  const own = !store;
  const s = store ?? openProbeStore();
  try {
    // One card per coin: overlapping cases from before case renewal keep only the most recently updated card.
    const latest = new Map<string, ProbeCase>();
    for (const card of s.openCases(nowMs).map(r => r.card)) {
      if (!card) continue;
      const prev = latest.get(card.symbol);
      if (!prev || card.updatedAtMs > prev.updatedAtMs) latest.set(card.symbol, card);
    }
    const cases = [...latest.values()].sort((a, b) => b.amountUsd - a.amountUsd);
    return {
      generatedAtMs: Number(s.meta("generatedAt") ?? 0) || nowMs,
      dayVerdict: cases.length ? s.meta(PROBE_ATTRIBUTION_VERSION + ":dayVerdict") : null,
      cases, calendar: JSON.parse(s.meta("calendar") ?? "[]"), errors: JSON.parse(s.meta("errors") ?? "[]"),
      coverage: JSON.parse(s.meta("coverage") ?? "[]"),
    };
  } finally { if (own) s.close(); }
}

type Trigger = { perp: string; trigger: ProbeCase["trigger"] };

/** Coins to open: new 主升中 / 庄撤退 on the runner board, then the biggest 24h gainers ≥ 40%. */
export function pickTriggers(board: { symbol: string; stage: string }[], tickers: { symbol: string; priceChangePercent: string }[]): Trigger[] {
  const out = new Map<string, Trigger>();
  for (const c of board) if (c.stage === "running" || c.stage === "exit") out.set(c.symbol, { perp: c.symbol, trigger: c.stage === "exit" ? "exit" : "running" });
  for (const t of [...tickers].sort((a, b) => Number(b.priceChangePercent) - Number(a.priceChangePercent))) {
    if (!t.symbol.endsWith("USDT") || Number(t.priceChangePercent) < PROBE_RULES.gain24hPct) break;
    if (!out.has(t.symbol)) out.set(t.symbol, { perp: t.symbol, trigger: "gain24h" });
  }
  return [...out.values()];
}

export type SafeProbeOutcome = { cached: number; probed: number; unprobed: number; failed: string[]; historicalFallback: number };

/** State that a public (pruned) node cannot serve for an old block; the current state is used and marked as such. */
const HISTORY_UNAVAILABLE = /missing trie node|header not found|state .*(?:not available|pruned|unavailable)|historical state|archive|block not found|old data/i;

/**
 * Wrap the label DB with Safe probing. Candidates are flow sources and withdrawal recipients, each with the block of
 * its first withdrawal in this scan (signers are read at that block when the node still has the state). Cached results
 * do not use the per-scan probe allowance, so the next scan reaches candidates beyond the first PROBE_RULES.maxSafeProbes.
 * Signer sets and token balances are cached separately; balances are keyed by token. Calls count against the reader budget.
 */
async function enrichSources(chain: ProbeChain, base: LabelLookup, candidates: { address: string; block?: number }[], ctx: {
  env: EnvLike; store: ProbeStore; nowMs: number; reader: ChainReader; token: string; decimals: number;
}): Promise<{ lookup: LabelLookup; safes: Map<string, SafeOwnerSnapshot>; outcome: SafeProbeOutcome }> {
  const safes = new Map<string, SafeOwnerSnapshot>();
  const outcome: SafeProbeOutcome = { cached: 0, probed: 0, unprobed: 0, failed: [], historicalFallback: 0 };
  const rpcUrls = { [chain]: probeRpcUrls(chain, ctx.env)[0] };
  const probe = (address: string, blockTag?: string) => probeSafe(chain, address, { rpcUrls, blockTag, fetcher: ctx.reader.budgetedFetch });
  for (const { address: a, block } of candidates) {
    if (base(chain, a)?.walletSimple) continue;
    const key = block === undefined ? a : `${a}@${block}`;
    let snapshot = ctx.store.safe(chain, key, ctx.nowMs);
    if (snapshot !== undefined) outcome.cached++;
    else if (outcome.probed >= PROBE_RULES.maxSafeProbes) { outcome.unprobed++; continue; }
    else {
      outcome.probed++;
      try {
        let ownersAt: "event" | "current" = "current";
        let info = null;
        if (block !== undefined) {
          try { info = await probe(a, `0x${block.toString(16)}`); ownersAt = "event"; }
          catch (error) {
            if (!HISTORY_UNAVAILABLE.test(error instanceof Error ? error.message : String(error))) throw error;
            outcome.historicalFallback++;
            info = await probe(a);
          }
        } else info = await probe(a);
        snapshot = info ? { chain, address: a, threshold: info.threshold, owners: info.owners, balance: null, observedAtMs: ctx.nowMs, ownersAt, ...(block !== undefined && ownersAt === "event" ? { block } : {}) } : null;
        ctx.store.saveSafe(chain, key, snapshot, ctx.nowMs);
      } catch (error) {
        outcome.failed.push(error instanceof Error ? error.message : String(error));
        continue; // not cached: retried next scan
      }
    }
    if (!snapshot) continue;
    let balance = ctx.store.balance(chain, ctx.token, a, ctx.nowMs);
    if (!balance) {
      try {
        const raw = BigInt(await ctx.reader.rpc<string>("eth_call", [{ to: ctx.token, data: `0x70a08231${a.slice(2).padStart(64, "0")}` }, "latest"]));
        const scale = BigInt(10) ** BigInt(ctx.decimals);
        balance = { balance: Number(raw / scale) + Number(raw % scale) / Number(scale), block: ctx.reader.lastScan?.toBlock ?? 0, observedAtMs: ctx.nowMs };
        ctx.store.saveBalance(chain, ctx.token, a, balance, ctx.nowMs);
      } catch { /* balance is optional */ }
    }
    const withBalance = { ...snapshot, balance: balance?.balance ?? null, observedAtMs: balance?.observedAtMs ?? snapshot.observedAtMs };
    safes.set(key, withBalance);
    if (!safes.has(a) || key === a) safes.set(a, withBalance);
  }
  const lookup: LabelLookup = (c, address) => {
    const known = base(c, address);
    const safe = safes.get(address);
    if (!safe) return known;
    const shared = [...safes].filter(([o]) => o !== address && !o.includes("@")).flatMap(([, s]) => sharedOwners(safe, s));
    const entity: ProbeEntity = {
      ...(known ?? { address, chain: c, label: "多签", role: "multisig" as const, source: "safe_probe" as const }),
      safe: { threshold: safe.threshold, owners: safe.owners.length, sharedOwnersWith: [...new Set(shared)] },
    };
    if (entity.role === "unknown") entity.role = "multisig";
    return entity;
  };
  return { lookup, safes, outcome };
}

/** Activity can annotate a large receipt only after the exchange trace has found no qualifying deposit. */
export async function activeReceipts(reader: ChainReader, trace: TraceResult, transfers: ProbeTransfer[], price: number) {
  if (trace.flows.some(flow => flow.amount * price >= CASE_RULES.minUsd)) return [];
  const candidates = [...trace.nodes.values()]
    .filter(n => n.kind === "sink" && !n.entity && n.inflow * price >= CASE_RULES.minUsd)
    .sort((a, b) => b.inflow - a.inflow).slice(0, 6);
  for (const candidate of candidates) {
    const receipts = transfers.filter(t => !t.inventoryOnly && t.to === candidate.address);
    if (receipts.reduce((sum, t) => sum + t.amount, 0) * price < CASE_RULES.minUsd) continue;
    try {
      const block = receipts.reduce((latest, t) => Math.max(latest, t.blockNumber), 0);
      const count = await reader.rpc<string>("eth_getTransactionCount", [candidate.address, `0x${block.toString(16)}`]);
      if (Number(count) >= 200_000) return receipts.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    } catch { /* Activity is optional. */ }
  }
  return [];
}

type ProgressUpdate = { chain: ProbeChain; contract: string; value: ScanProgress };
async function buildCard(row: CaseRow, ctx: { nowMs: number; fetchImpl: FetchLike; env: EnvLike; store: ProbeStore; lookup: LabelLookup; change24h: Map<string, number>; ledger: ProbeLedger; notes: string[]; warnings: string[]; progress: ProgressUpdate[] }) {
  const { asset } = perpBase(row.perp);
  let contracts = ctx.store.contracts(asset, ctx.nowMs);
  if (contracts === undefined) {
    const info = await lookupContracts(asset, ctx.fetchImpl);
    contracts = info?.contracts.length ? info.contracts : null;
    ctx.store.saveContracts(asset, contracts, ctx.nowMs);
    ctx.store.setMeta(`unsupported:${asset}`, JSON.stringify(info?.unsupported ?? []));
  }
  const unsupported = JSON.parse(ctx.store.meta(`unsupported:${asset}`) ?? "[]") as string[];
  const unsupportedNote = unsupported.length ? `暂不支持的链：${unsupported.slice(0, 4).join("、")}，这些链上的转账未追踪` : null;
  if (!contracts) {
    ctx.notes.push(`${asset}：${unsupportedNote ?? "未找到 ETH/BSC/Base 合约"}，未做链上追踪`);
    return null;
  }
  const closes = await binanceCloses(row.perp, ctx.fetchImpl);
  const { factor } = perpBase(row.perp);
  const price = (closes.at(-1)?.[1] ?? 0) / factor;
  if (!(price > 0)) return null;
  const tokenCloses = closes.map(([t, p]) => [t, p / factor] as [number, number]);
  const positioning = await binancePositioning(row.perp, ctx.fetchImpl);
  let best: ProbeCase | null = null;
  for (const { chain, address } of contracts) {
    const reader = new ChainReader(chain, probeRpcUrls(chain, ctx.env), ctx.fetchImpl, 200, ctx.store.headers);
    const decimals = await reader.decimals(address);
    let totalSupply: number | null = null;
    try { totalSupply = Number(BigInt(await reader.rpc<string>("eth_call", [{ to: address, data: "0x18160ddd" }, "latest"])) / BigInt(10) ** BigInt(decimals)); } catch { /* optional */ }
    // Resume from the last fully scanned block (bounded backfill); anything older than the bound is recorded as a gap.
    const progress = ctx.store.progress(chain, address);
    const stale = progress !== null && progress.atMs <= ctx.nowMs - PROBE_RULES.ledgerMs;
    const resume = progress && !stale ? progress.block + 1 : undefined;
    const watch = batchRecipients(ctx.ledger.dispersals, chain, address);
    const collect: TransferCollector = { small: [], max: PROBE_RULES.maxSmallTransfers, minFanout: DISPERSAL_RULES.minRecipients, watch, truncated: false };
    const transfers = await reader.transfers(address, decimals, ctx.nowMs - PROBE_RULES.windowMs, PROBE_RULES.minTransferUsd / price, collect,
      { fromBlock: resume, maxBlocks: CHAIN_SPAN[chain] * PROBE_RULES.maxBackfillPages });
    const scan = reader.lastScan!;
    const gaps = (progress?.gaps ?? []).filter(g => g.toMs > ctx.nowMs - PROBE_RULES.ledgerMs);
    // Heights between the last completed scan and this one that were not read (beyond the backfill bound or the 72h
    // ledger) stay recorded as gaps and are shown on the card.
    if (progress && scan.fromBlock > progress.block + 1) {
      gaps.push({ fromBlock: progress.block + 1, toBlock: scan.fromBlock - 1, fromMs: progress.atMs, toMs: await reader.blockTime(scan.fromBlock) });
    }
    ctx.progress.push({ chain, contract: address, value: { block: scan.toBlock, hash: scan.toHash, atMs: scan.toMs, gaps } });
    const stored = ctx.ledger.clusterEntries.some(e => e.chain === chain && e.contract === address)
      || ctx.ledger.dispersals.some(d => d.chain === chain && d.contract === address);
    if (!transfers.length && !collect.small.length && !stored) continue;
    const labelled = ctx.lookup;
    const first = traceTransfers(chain, transfers, labelled);
    const sources = first.flows.flatMap(f => f.sources);
    // Every tracked withdrawal (≥ the log threshold) to an unlabelled holder is a Safe candidate, at its first block.
    const firstBlock = new Map<string, number>();
    for (const w of first.withdrawals) {
      if (first.nodes.get(w.to)?.entity) continue;
      firstBlock.set(w.to, Math.min(firstBlock.get(w.to) ?? Infinity, w.transfer.blockNumber));
    }
    const recipients = [...firstBlock].sort((a, b) =>
      first.withdrawals.filter(w => w.to === b[0]).reduce((s, w) => s + w.amount, 0) - first.withdrawals.filter(w => w.to === a[0]).reduce((s, w) => s + w.amount, 0));
    const candidates = [
      ...sources.filter(a => !firstBlock.has(a)).map(address => ({ address })),
      ...recipients.map(([address, block]) => ({ address, block })),
    ];
    const enriched = candidates.length
      ? await enrichSources(chain, labelled, candidates, { ...ctx, reader, token: address, decimals })
      : { lookup: labelled, safes: new Map<string, SafeOwnerSnapshot>(), outcome: null };
    const lookup = enriched.lookup;
    const traceAll = candidates.length ? traceTransfers(chain, transfers, lookup) : first;
    // A resumed scan may reach below the 24h window (backfill); the ledger takes all of it, the card only the window.
    const inWindow = transfers.filter(t => t.atMs >= ctx.nowMs - PROBE_RULES.windowMs);
    const trace = inWindow.length === transfers.length ? traceAll : traceTransfers(chain, inWindow, lookup);
    // Batch distributions and same-signer Safe withdrawals accumulate in the per-coin ledger (bounded, in SQLite).
    const scanned = [...transfers, ...collect.small];
    const detectInput = { chain, contract: address, trace: traceAll, transfers, small: collect.small, lookup, nowMs: ctx.nowMs };
    const blockTimes = await resolveDispersalWindows(detectInput, blocks => reader.verifiedTimes(blocks));
    ctx.ledger.dispersals = mergeDispersals(ctx.ledger.dispersals, detectDispersals({ ...detectInput, blockTimes }), ctx.nowMs)
      .map(e => e.chain === chain && e.contract === address ? trackFollowUps(e, scanned, lookup) : e);
    ctx.ledger.clusterEntries = mergeClusterEntries(ctx.ledger.clusterEntries,
      clusterEntries({ chain, contract: address, trace: traceAll, safes: enriched.safes }), ctx.nowMs);
    const entries = ctx.ledger.clusterEntries.filter(e => e.chain === chain && e.contract === address);
    const balances = new Map<string, SafeOwnerSnapshot>();
    // Balances come only from this token's balance cache (keyed by chain, token and Safe), with their read time.
    for (const e of entries) {
      const held = ctx.store.balance(chain, address, e.safe, ctx.nowMs);
      if (held) balances.set(e.safe, { chain, address: e.safe, threshold: e.threshold, owners: [], balance: held.balance, observedAtMs: held.observedAtMs });
    }
    const hl = sources[0] ? await hyperliquidPosition(sources[0], asset, ctx.fetchImpl) : null;
    const outcome = enriched.outcome;
    if (outcome?.failed.length) ctx.warnings.push(`${asset}: 多签探测失败 ${outcome.failed.length} 个（${outcome.failed[0].slice(0, 60)}），下轮重试`);
    const coverage = [
      ...(unsupportedNote ? [unsupportedNote] : []),
      ...(collect.truncated ? [`小额转账超过 ${PROBE_RULES.maxSmallTransfers} 笔，批量分发只统计前 ${PROBE_RULES.maxSmallTransfers} 笔`] : []),
      ...(outcome?.unprobed ? [`多签探测：还有 ${outcome.unprobed} 个提币地址本轮未探测（每轮上限 ${PROBE_RULES.maxSafeProbes}，下轮继续），多签合计可能偏低`] : []),
      ...(outcome?.failed.length ? [`多签探测失败 ${outcome.failed.length} 个（节点限流或报错），多签合计可能偏低`] : []),
      ...(outcome?.historicalFallback ? [`${outcome.historicalFallback} 个多签取不到事件发生时的签名人，只按当前签名人比对`] : []),
      ...(entries.length >= MULTISIG_RULES.maxEntries ? [`多签记录超过 ${MULTISIG_RULES.maxEntries} 条，合计为至少`] : []),
      ...gaps.map(g => `节点中断：${fmtUtc8(g.fromMs)}–${fmtUtc8(g.toMs)} 的转账未扫描，合计可能偏低`),
    ];
    const card = buildProbeCase({
      symbol: asset, chain, contract: address, trigger: row.trigger, nowMs: ctx.nowMs, openedAtMs: row.openedAtMs, price,
      change24hPct: ctx.change24h.get(row.perp) ?? 0, totalSupply, closes: tokenCloses, trace, positioning, hlPosition: hl,
      activeReceipts: await activeReceipts(reader, trace, inWindow, price),
      dispersals: ctx.ledger.dispersals.filter(d => d.chain === chain && d.contract === address),
      clusters: buildClusters(entries, balances), coverage,
    });
    if (!card) continue;
    if (!best) best = card;
    else if ((card.tag === "大额转入") === (best.tag === "大额转入")) {
      if (card.amountUsd > best.amountUsd) best = card;
    } else if (best.tag === "大额转入") best = card;
  }
  return best;
}

const fmtUtc8 = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ");
const CHAIN_SPAN: Record<ProbeChain, number> = { ethereum: 2_000, base: 5_000, bsc: 5_000 };

/** Reason text for a failed case scan; rate limits and spent budgets keep the previous card. */
export function describeScanError(symbol: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const limited = /budget used up|HTTP 429|rate.?limit|too many requests/i.test(message);
  return `${symbol}: ${limited ? `节点限流或请求预算用尽（${message}），本轮保留上一版卡片` : message}`.slice(0, 200);
}

/** MiniMax rewrites verdict / why / next from the card's own facts; on any failure the rule text stays. */
export async function aiRewrite(card: ProbeCase, env: EnvLike, fetchImpl: FetchLike): Promise<ProbeCase> {
  // Rule text is enough for the new on-chain cards; only the original inflow/withdrawal cards spend a model call.
  if (["大额转入", "交易所内部归集", "集中提币后批量分发", "批量分发", "多签集中提币"].includes(card.tag)) return card;
  const providers = getAlphaSummaryProviderCandidates(env);
  if (!providers.length) return card;
  const facts = { symbol: card.symbol, tag: card.tag, headline: card.headline, detail: card.detail, change24hPct: card.change24hPct,
    path: card.path.map(p => `${p.from} → ${p.to} ${p.amountText}`), derivatives: card.derivatives, ruleWhy: card.why, ruleNext: card.next };
  const prompt = [
    "你是链上异动分析员。只根据下面 JSON 里的事实写，不得编造任何数字、地址、人名或事件；不给买卖建议。",
    "返回 JSON：{\"verdict\":\"一句话判断（≤40字）\",\"why\":[\"3条依据，每条≤30字，可用**加粗**\"],\"next\":[\"3条接下来看，每条≤30字\"]}",
    JSON.stringify(facts),
  ].join("\n");
  try {
    const { value } = await runWithAiProviderFallback({
      providers,
      request: async (provider) => {
        const res = await fetchImpl(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST", headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: provider.model, temperature: 0.2, messages: [{ role: "user", content: prompt }] }),
          signal: AbortSignal.timeout(45_000),
        });
        const payload = await res.json().catch(() => ({})) as { choices?: { message?: { content?: string } }[] };
        if (!res.ok) throw new Error(`altcoin probe AI HTTP ${res.status}`);
        return parseAi(payload.choices?.[0]?.message?.content ?? "");
      },
    });
    return { ...card, verdict: value.verdict, why: value.why, next: value.next, verdictSource: "minimax" };
  } catch { return card; }
}

export function parseAi(content: string) {
  const text = content.replace(/<think>[\s\S]*?<\/think>/g, "");
  const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { verdict?: unknown; why?: unknown; next?: unknown };
  const lines = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, 3) : []);
  if (typeof json.verdict !== "string" || !json.verdict.trim() || lines(json.why).length < 2 || lines(json.next).length < 2) throw new Error("AI output incomplete");
  return { verdict: json.verdict.trim(), why: lines(json.why), next: lines(json.next) };
}

export function buildProbePush(card: ProbeCase, nowMs: number): PushEvent {
  const at = new Date(nowMs).toISOString();
  return {
    id: `probe:${card.id}:${card.tag}`.slice(0, 200), source: "signals", episodeId: `probe:${card.id}`.slice(0, 200),
    stage: "altcoin_probe", priority: 1, title: `${card.symbol} 尽调：${card.tag}`, body: `${card.headline}\n${card.verdict}`,
    target: "/alerts", occurredAt: at, expiresAt: new Date(nowMs + 6 * 3600_000).toISOString(), sourcePublishedAt: at,
    ruleVersion: PROBE_RULES.ruleVersion, evidence: card.path.slice(0, 5).map(p => `${p.from}->${p.to}:${p.amountText}`),
  };
}

export async function runAltcoinProbeCycle(input: { env?: EnvLike; fetchImpl?: FetchLike; nowMs?: number; store?: ProbeStore } = {}) {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.nowMs ?? Date.now();
  const store = input.store ?? openProbeStore();
  const errors: string[] = [];
  const pushEnabled = !["0", "false", "off", "no"].includes(env.ALTCOIN_PROBE_PUSH?.trim().toLowerCase() ?? "");
  let opened = 0, carded = 0, pushed = 0;
  try {
    store.headers.prune(nowMs - PROBE_RULES.windowMs);
    store.pruneMeta(nowMs);
    const notes: string[] = [];
    const signals = openMarketSignalsStore(marketSignalsDbPath(env));
    let board: { symbol: string; stage: string }[] = [];
    try { board = signals.readRunnerSnapshot()?.coins ?? []; } finally { signals.close(); }
    const tickersRes = await fetchImpl("https://fapi.binance.com/fapi/v1/ticker/24hr", { signal: AbortSignal.timeout(20_000) });
    const tickers = tickersRes.ok ? await tickersRes.json() as { symbol: string; priceChangePercent: string }[] : [];
    const change24h = new Map(tickers.map(t => [t.symbol, Number(t.priceChangePercent)]));
    const open = store.openCases(nowMs);
    for (const t of pickTriggers(board, tickers)) {
      const symbol = perpBase(t.perp).asset;
      // A coin that keeps triggering keeps its one case (and card) alive rather than opening a duplicate.
      const current = open.find(r => r.symbol === symbol);
      if (current) { store.renew(current.id, nowMs); continue; }
      if (opened >= PROBE_RULES.maxNewCasesPerCycle) continue;
      const last = store.lastOpened(symbol);
      if (last && nowMs - last < PROBE_RULES.reopenAfterMs) continue;
      store.open({ id: `${symbol}-${nowMs}`, symbol, perp: t.perp, trigger: t.trigger, openedAtMs: nowMs });
      opened++;
    }
    const labelDb = openProbeLabelDb();
    try {
      const lookup = createLabelLookup(labelDb);
      for (const row of store.openCases(nowMs).slice(0, PROBE_RULES.maxCasesPerCycle)) {
        try {
          // Ledgers are per coin, so a renewed or reopened case keeps the batches and Safe withdrawals already seen.
          const key = `coin:${row.symbol}`;
          const ledger = store.ledger(key);
          const warnings: string[] = [], progress: ProgressUpdate[] = [];
          let card = await buildCard(row, { nowMs, fetchImpl, env, store, lookup, change24h, ledger, notes, warnings, progress });
          store.saveLedger(key, ledger);
          // Advance the scan cursor only once the ledger built from that scan is stored.
          for (const p of progress) store.saveProgress(p.chain, p.contract, p.value);
          errors.push(...warnings);
          if (card) {
            card = row.card?.verdictSource === "minimax"
              && card.tag === row.card.tag
              && card.headline === row.card.headline
              && Math.round(card.amountTokens) === Math.round(row.card.amountTokens)
              ? { ...card, verdict: row.card.verdict, why: row.card.why, next: row.card.next, verdictSource: "minimax" }
              : await aiRewrite(card, env, fetchImpl);
            carded++;
          }
          store.saveCard(row.id, card, row.pushed);
          if (pushEnabled && card && shouldPush(card) && !row.pushed.includes(card.tag)) {
            const signals = openMarketSignalsStore(marketSignalsDbPath(env));
            try { signals.queueWatchCoinPush(buildProbePush(card, nowMs)); } finally { signals.close(); }
            row.pushed.push(card.tag);
            store.saveCard(row.id, card, row.pushed);
            pushed++;
          }
        } catch (error) { errors.push(describeScanError(row.symbol, error)); }
      }
    } finally { labelDb.close(); }
    store.setMeta("generatedAt", String(nowMs));
    store.setMeta("errors", JSON.stringify(errors.slice(0, 5)));
    store.setMeta("coverage", JSON.stringify(notes.slice(0, 8)));
  } finally { if (!input.store) store.close(); }
  return { opened, carded, pushed, errors };
}
