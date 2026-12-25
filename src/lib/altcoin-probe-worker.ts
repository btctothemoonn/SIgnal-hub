import { chatFetch } from "./google-free.ts";
import { captureArchiveChanges } from "./backtest-archive.ts";
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
// 山寨尽调 worker: open a case when the runner board flags a coin (主升中 / 庄撤退) or it gains ≥ 40% in 24h, then
// every cycle re-read its last 24h of large transfers on ETH/BSC/Base, trace them, and write a ProbeCase card.
import { redactRpcError, rpcSecrets } from "./rpc-error.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runWithAiProviderFallback } from "./ai-provider-fallback.ts";
import { getAlphaSummaryProviderCandidates } from "./alpha-summary.ts";
import { dispersalRule, linkDispersals, validDispersalText } from "./altcoin-probe-dispersal.ts";
import { buildProbeCase, CASE_RULES, shouldPush } from "./altcoin-probe-case.ts";
import { binanceCloses, binancePositioning, ChainReader, hyperliquidPosition, lookupContracts, perpBase, probeRpcUrls, type ChainReaderOptions, type FetchLike, MAX_STORED_TRANSFERS, ScanStateConflict, type StoredTransfer, type TransferScanState, type TransferScanStore } from "./altcoin-probe-chain.ts";
import { createLabelLookup, openProbeLabelDb } from "./altcoin-probe-labels.ts";
import { probeSafe, sharedOwners, type SafeInfo } from "./altcoin-probe-safe.ts";
import { traceTransfers, wan, type ProbeTransfer, type TraceResult } from "./altcoin-probe-trace.ts";
import type { LabelLookup, ProbeCase, ProbeChain, ProbeEntity, ProbeSnapshot } from "./altcoin-probe-types.ts";
import type { EnvLike, PushEvent } from "./important-push-types.ts";
import { marketSignalsDbPath, openMarketSignalsStore } from "./market-signals.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { estimatePoolUnits, type RpcPoolProvider } from "./rpc-pool-config.ts";

export const PROBE_RULES = {
  gain24hPct: 40,
  caseTtlMs: 48 * 3600_000,
  reopenAfterMs: 24 * 3600_000,
  windowMs: 24 * 3600_000,
  /** Transfers below this USD value are ignored (keeps log volume and trace noise down). */
  minTransferUsd: 20_000,
  maxNewCasesPerCycle: 4,
  maxCasesPerCycle: 8,
  maxSafeProbesPerChain: 6,
  contractCacheMs: 7 * 24 * 3600_000,
  ruleVersion: PROBE_ATTRIBUTION_VERSION,
} as const;

/**
 * PM #95 base-route storage bounds for the incremental transfer reads (not rules: they change no card). Rows of a
 * token idle for longer than the window are dropped; above the total cap the least recently read tokens go first.
 */
export const PROBE_SCAN_LIMITS = { maxTotalRows: 1_000_000, idleMs: PROBE_RULES.windowMs } as const;
/** Default daily dRPC share of altcoin-probe (CU, broker estimate table); ALTCOIN_PROBE_DRPC_DAILY_CU can change it. */
export const PROBE_DRPC_DAILY_CU = 200_000;

// Stored with model text in card_json. Older v3 cards without a digest must not supply a cached explanation.
type StoredCard = ProbeCase & { verdictEvidence?: string };
type CaseRow = { id: string; symbol: string; perp: string; trigger: ProbeCase["trigger"]; openedAtMs: number; card: ProbeCase | null; verdictEvidence?: string; pushed: string[] };

export function openProbeStore(path = getRuntimeDataPath(process.env, "market-alerts", "altcoin-probe.sqlite")) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
  // Scan tables of an unreleased PM #95 build (to_block column) are a cache: dropped and rebuilt.
  if (db.prepare("SELECT 1 FROM pragma_table_info('probe_scan_state') WHERE name='to_block'").get()) {
    db.exec("DROP TABLE IF EXISTS probe_scan_state; DROP TABLE IF EXISTS probe_scan_transfers;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS probe_cases (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, perp TEXT NOT NULL, trig TEXT NOT NULL,
      opened_at INTEGER NOT NULL, card_json TEXT, pushed_json TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS probe_cases_symbol ON probe_cases(symbol, opened_at);
    CREATE TABLE IF NOT EXISTS probe_contracts (symbol TEXT PRIMARY KEY, json TEXT, checked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS probe_headers (
      chain TEXT NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL, at_ms INTEGER NOT NULL,
      PRIMARY KEY(chain, height)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS probe_headers_time ON probe_headers(at_ms);
    CREATE TABLE IF NOT EXISTS probe_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS probe_scan_state (
      chain TEXT NOT NULL, token TEXT NOT NULL, first_block INTEGER NOT NULL, from_ms INTEGER NOT NULL,
      anchor_block INTEGER, anchor_hash TEXT, row_count INTEGER NOT NULL DEFAULT 0, overflow INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL,
      PRIMARY KEY(chain, token)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS probe_scan_transfers (
      chain TEXT NOT NULL, token TEXT NOT NULL, block INTEGER NOT NULL, log_index INTEGER NOT NULL, tx_index INTEGER NOT NULL,
      block_hash BLOB NOT NULL, tx BLOB NOT NULL, sender BLOB NOT NULL, receiver BLOB NOT NULL, raw TEXT NOT NULL,
      PRIMARY KEY(chain, token, block, log_index)) WITHOUT ROWID;`);
  captureArchiveChanges(db, ["probe_headers"]);
  const headerAt = db.prepare("SELECT at_ms FROM probe_headers WHERE chain=? AND height=? AND hash=?");
  const saveHeaders = db.prepare(`INSERT OR REPLACE INTO probe_headers(chain,height,hash,at_ms)
    SELECT ?, value->>0, value->>1, value->>2 FROM json_each(?)`);
  const readCard = (json: unknown) => {
    const saved = json ? JSON.parse(String(json)) as StoredCard : null;
    if (saved?.attributionVersion !== PROBE_ATTRIBUTION_VERSION) return { card: null };
    const { verdictEvidence, ...card } = saved;
    // A pre-upgrade cached explanation can be read before either worker runs.
    // Drop its digest too, so the next cycle retries with clean structured evidence.
    if (card.dispersals && card.verdictSource !== "rule" && !validDispersalText(card.dispersals, card)) {
      return { card: dispersalRule(card, card.dispersals) };
    }
    return { card, verdictEvidence };
  };
  const toRow = (r: Record<string, unknown>): CaseRow => ({
    id: String(r.id), symbol: String(r.symbol), perp: String(r.perp), trigger: r.trig as CaseRow["trigger"], openedAtMs: Number(r.opened_at),
    ...readCard(r.card_json), pushed: JSON.parse(String(r.pushed_json)) as string[],
  });
  return {
    db,
    scan: openTransferScanStore(db),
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
    openCases(nowMs: number) {
      return (db.prepare("SELECT * FROM probe_cases WHERE opened_at > ? ORDER BY opened_at DESC").all(nowMs - PROBE_RULES.caseTtlMs) as Record<string, unknown>[]).map(toRow);
    },
    lastOpened(symbol: string) {
      const r = db.prepare("SELECT MAX(opened_at) AS t FROM probe_cases WHERE symbol=?").get(symbol) as { t: number | null };
      return r.t;
    },
    open(row: Omit<CaseRow, "card" | "pushed">) {
      db.prepare("INSERT OR IGNORE INTO probe_cases (id,symbol,perp,trig,opened_at) VALUES (?,?,?,?,?)").run(row.id, row.symbol, row.perp, row.trigger, row.openedAtMs);
    },
    saveCard(id: string, card: StoredCard | null, pushed: string[]) {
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
    meta(k: string) { return (db.prepare("SELECT v FROM probe_meta WHERE k=?").get(k) as { v: string } | undefined)?.v ?? null; },
    setMeta(k: string, v: string) { db.prepare("INSERT OR REPLACE INTO probe_meta (k,v) VALUES (?,?)").run(k, v); },
    /** Adds `delta` to the integer counter `k` unless that takes it past `cap`; one statement, so atomic across processes. */
    addMetaUpTo(k: string, delta: number, cap: number) {
      if (delta > cap) return false;
      const r = db.prepare(`INSERT INTO probe_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = CAST(probe_meta.v AS INTEGER) + CAST(excluded.v AS INTEGER)
        WHERE CAST(probe_meta.v AS INTEGER) + CAST(excluded.v AS INTEGER) <= ?`).run(k, String(delta), cap);
      return Number(r.changes) === 1;
    },
    close() { db.close(); },
  };
}
export type ProbeStore = ReturnType<typeof openProbeStore>;

const hexToBlob = (hex: string) => Buffer.from(hex.slice(2), "hex");
const blobToHex = (value: unknown) => "0x" + Buffer.from(value as Uint8Array).toString("hex");

/**
 * PM #95 base-route: stored transfers per chain and token (tables probe_scan_state / probe_scan_transfers, created on
 * open; an older build ignores them). Invariant (TransferScanState): rows = every transfer of [first_block,
 * anchor_block]. Every write and the final read run in one transaction that first checks the state is still the one
 * the caller saw, so two overlapping cycles can only make each other incomplete, never mix their rows.
 */
function openTransferScanStore(db: DatabaseSync): TransferScanStore & {
  prune(nowMs: number): void;
} {
  const load = db.prepare("SELECT first_block, from_ms, anchor_block, anchor_hash, row_count, overflow FROM probe_scan_state WHERE chain=? AND token=?");
  const select = db.prepare(`SELECT block, log_index, tx_index, block_hash, tx, sender, receiver, raw FROM probe_scan_transfers
    WHERE chain=? AND token=? AND block BETWEEN ? AND ? ORDER BY block, log_index`);
  const dropBelow = db.prepare("DELETE FROM probe_scan_transfers WHERE chain=? AND token=? AND block < ?");
  const dropAbove = db.prepare("DELETE FROM probe_scan_transfers WHERE chain=? AND token=? AND block > ?");
  const insert = db.prepare(`INSERT OR REPLACE INTO probe_scan_transfers (chain, token, block, log_index, tx_index, block_hash, tx, sender, receiver, raw)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const saveState = db.prepare(`INSERT INTO probe_scan_state (chain, token, first_block, from_ms, anchor_block, anchor_hash, row_count, overflow, updated_ms)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(chain, token) DO UPDATE SET first_block=excluded.first_block, from_ms=excluded.from_ms,
    anchor_block=excluded.anchor_block, anchor_hash=excluded.anchor_hash, row_count=excluded.row_count, overflow=excluded.overflow, updated_ms=excluded.updated_ms`);
  const count = db.prepare("SELECT COUNT(*) AS n FROM probe_scan_transfers WHERE chain=? AND token=?");
  const dropToken = db.prepare("DELETE FROM probe_scan_transfers WHERE chain=? AND token=?");
  const dropState = db.prepare("DELETE FROM probe_scan_state WHERE chain=? AND token=?");
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const get = (chain: string, token: string): TransferScanState | null => {
    const r = load.get(chain, token) as Record<string, unknown> | undefined;
    if (!r) return null;
    const state: TransferScanState = {
      first: Number(r.first_block), fromMs: Number(r.from_ms), rows: Number(r.row_count), overflow: Number(r.overflow) === 1,
      anchor: r.anchor_block != null && typeof r.anchor_hash === "string" ? { block: Number(r.anchor_block), hash: r.anchor_hash } : null,
    };
    return [state.first, state.fromMs, state.rows].every(Number.isSafeInteger) ? state : null;
  };
  const same = (a: TransferScanState | null, b: TransferScanState | null) =>
    a === null || b === null ? a === b
      : a.first === b.first && a.fromMs === b.fromMs && a.overflow === b.overflow && a.anchor?.block === b.anchor?.block && a.anchor?.hash === b.anchor?.hash;
  const check = (chain: string, token: string, expected: TransferScanState | null) => {
    if (!same(get(chain, token), expected)) throw new ScanStateConflict();
  };
  return {
    load(chain, token) { return get(chain, token.toLowerCase()); },
    read(chain, token, expected, from, to) {
      token = token.toLowerCase();
      return tx(() => {
        check(chain, token, expected);
        if (!expected.anchor || from < expected.first || to > expected.anchor.block) throw new ScanStateConflict(`stored transfers do not cover ${from}–${to}`);
        return (select.all(chain, token, from, to) as Record<string, unknown>[]).map((r): StoredTransfer => ({
          block: Number(r.block), logIndex: Number(r.log_index), txIndex: Number(r.tx_index), blockHash: blobToHex(r.block_hash),
          tx: blobToHex(r.tx), from: blobToHex(r.sender), to: blobToHex(r.receiver), raw: String(r.raw),
        }));
      });
    },
    commit(chain, token, expected, next, rows, fresh, nowMs) {
      token = token.toLowerCase();
      return tx(() => {
        check(chain, token, expected);
        if (!fresh && (!expected?.anchor || next.first < expected.first || next.anchor.block < expected.anchor.block)) {
          throw new ScanStateConflict("commit does not extend the stored coverage");
        }
        if (fresh) dropToken.run(chain, token);
        else {
          dropBelow.run(chain, token, next.first);
          dropAbove.run(chain, token, expected!.anchor!.block);
        }
        for (const r of rows) {
          if (r.block < next.first || r.block > next.anchor.block || (!fresh && r.block <= expected!.anchor!.block)) throw new Error("transfer outside the committed range");
          insert.run(chain, token, r.block, r.logIndex, r.txIndex, hexToBlob(r.blockHash), hexToBlob(r.tx), hexToBlob(r.from), hexToBlob(r.to), r.raw);
        }
        const n = Number((count.get(chain, token) as { n: number }).n);
        if (n > MAX_STORED_TRANSFERS) {
          dropToken.run(chain, token);
          saveState.run(chain, token, 0, 0, null, null, 0, 1, nowMs);
          return { first: 0, fromMs: 0, anchor: null, rows: 0, overflow: true };
        }
        saveState.run(chain, token, next.first, next.fromMs, next.anchor.block, next.anchor.hash, n, 0, nowMs);
        return { first: next.first, fromMs: next.fromMs, anchor: next.anchor, rows: n, overflow: false };
      });
    },
    reset(chain, token, expected) {
      token = token.toLowerCase();
      return tx(() => {
        if (!same(get(chain, token), expected)) return false;
        dropToken.run(chain, token);
        dropState.run(chain, token);
        return true;
      });
    },
    /**
     * Drop tokens not read for a whole window (their rows are all outside it), then the least recently read beyond
     * the total cap. Rows and state are always written and dropped together, so no scan for orphan rows is needed.
     */
    prune(nowMs) {
      tx(() => {
        const states = db.prepare("SELECT chain, token, row_count, updated_ms FROM probe_scan_state ORDER BY updated_ms DESC").all() as { chain: string; token: string; row_count: number; updated_ms: number }[];
        let total = 0;
        for (const st of states) {
          total += Number(st.row_count);
          if (Number(st.updated_ms) < nowMs - PROBE_SCAN_LIMITS.idleMs || total > PROBE_SCAN_LIMITS.maxTotalRows) {
            dropToken.run(st.chain, st.token);
            dropState.run(st.chain, st.token);
          }
        }
      });
    },
  };
}

/**
 * Least time between two upstream RPC requests of altcoin-probe (ms; ALTCOIN_PROBE_RPC_MIN_INTERVAL_MS, default 175,
 * 0 = none). A first fill of a busy token sends up to 200 requests; at ~2 requests a second PublicNode already
 * answered 429 through the Orca proxy. 175 ms keeps a 200-request coin at ~35 s and the worst cycle (8 cases at full
 * budget) under 5 minutes, far below the 15-minute interval; the wait is asynchronous.
 */
export function probeRpcMinIntervalMs(env: EnvLike) {
  const raw = env.ALTCOIN_PROBE_RPC_MIN_INTERVAL_MS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 5_000 ? n : 175;
}

/** Incremental transfer reads are on unless ALTCOIN_PROBE_INCREMENTAL is 0/false/off/no (then every cycle reads 24 h). */
export function probeIncrementalEnabled(env: EnvLike) {
  return !["0", "false", "off", "no"].includes(env.ALTCOIN_PROBE_INCREMENTAL?.trim().toLowerCase() ?? "");
}

/**
 * altcoin-probe's own daily dRPC share (PM #95 base-route): CU per UTC day by the broker's estimate table, kept in
 * probe_meta so a restart does not reset it. Once spent, dRPC is left out of this worker's routes until UTC midnight;
 * reads then use PublicNode or the other archive nodes, or fail as incomplete (previous card kept). The broker's
 * daily ceiling for all clients is unchanged.
 */
export function probeDrpcShare(store: Pick<ProbeStore, "meta" | "addMetaUpTo">, env: EnvLike, clock: () => number = Date.now): NonNullable<ChainReaderOptions["paidGuard"]> {
  const raw = Number(env.ALTCOIN_PROBE_DRPC_DAILY_CU?.trim());
  const cap = Number.isSafeInteger(raw) && raw >= 0 && env.ALTCOIN_PROBE_DRPC_DAILY_CU?.trim() ? raw : PROBE_DRPC_DAILY_CU;
  const key = () => `drpc-cu:${new Date(clock()).toISOString().slice(0, 10)}`;
  const used = () => Number(store.meta(key()) ?? 0) || 0;
  // A batch is charged as 20 header reads (the most the header loader sends at once).
  const units = (method: string) => (method === "batch" ? estimatePoolUnits("drpc", Array(20).fill("eth_getBlockByNumber")) : estimatePoolUnits("drpc", method));
  return {
    allow: (provider: RpcPoolProvider, method: string) => provider !== "drpc" || used() + units(method) <= cap,
    // One atomic read-modify-write (a single SQLite statement): two processes cannot both spend the last units.
    charge: (provider: RpcPoolProvider, method: string) => provider !== "drpc" || store.addMetaUpTo(key(), units(method), cap),
  };
}

/** What the /alerts page renders. Cases without a card (nothing notable on chain) are left out. */
export function readProbeSnapshot(nowMs = Date.now(), store?: ProbeStore): ProbeSnapshot {
  const own = !store;
  const s = store ?? openProbeStore();
  try {
    const cases = s.openCases(nowMs).map(r => r.card && linkDispersals(s.db, r.card))
      .filter((c): c is ProbeCase => !!c).sort((a, b) => b.amountUsd - a.amountUsd);
    return {
      generatedAtMs: Number(s.meta("generatedAt") ?? 0) || nowMs,
      dayVerdict: cases.length ? s.meta(PROBE_ATTRIBUTION_VERSION + ":dayVerdict") : null,
      cases, calendar: JSON.parse(s.meta("calendar") ?? "[]"), errors: JSON.parse(s.meta("errors") ?? "[]").map((error: string) => redactRpcError(error)),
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

/** A direct sender can be identifiable even when it has no second route through a relay. */
function safeCandidates(trace: TraceResult) {
  const amounts = new Map<string, number>();
  for (const node of trace.nodes.values()) {
    if (node.creditedToExchange && !node.entity?.walletSimple) amounts.set(node.address, node.creditedToExchange);
  }
  for (const p of trace.pending) {
    // Probing a relay, an inferred destination or a sweep cannot verify the missing upstream.
    if (p.reason !== "来源未追溯" || trace.nodes.get(p.from)?.kind !== "source") continue;
    amounts.set(p.from, (amounts.get(p.from) ?? 0) + p.amount);
  }
  return [...amounts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, PROBE_RULES.maxSafeProbesPerChain).map(([address]) => address);
}

/** Wrap the label DB with Safe probing for the few source addresses that matter. */
export async function enrichSources(chain: ProbeChain, base: LabelLookup, trace: TraceResult, reader: ChainReader, env: EnvLike): Promise<LabelLookup> {
  // Safe probes count against the chain reader's request budget: with the shared pool on they go through the reader's
  // pooled client (same routing, ceilings and breakers; every HTTP attempt counted), otherwise its budgeted fetch.
  const safes = new Map<string, SafeInfo>();
  const via = reader.pooled
    ? { rpc: (method: string, params: unknown[]) => reader.rpc<unknown>(method, params) }
    : { rpcUrls: { [chain]: probeRpcUrls(chain, env)[0] }, fetcher: reader.budgetedFetch };
  for (const a of safeCandidates(trace)) {
    try {
      const info = await probeSafe(chain, a, { env, ...via });
      if (info) safes.set(a, info);
    } catch { /* not decisive; leave unlabelled */ }
  }
  if (!safes.size) return base;
  return (c, address) => {
    const known = base(c, address);
    const safe = safes.get(address);
    if (!safe) return known;
    const shared = [...safes].filter(([o]) => o !== address).flatMap(([, s]) => sharedOwners(safe, s));
    const entity: ProbeEntity = {
      ...(known ?? { address, chain: c, label: "多签", role: "multisig" as const, source: "safe_probe" as const }),
      safe: { threshold: safe.threshold, owners: safe.owners.length, sharedOwnersWith: [...new Set(shared)] },
    };
    if (entity.role === "unknown" || entity.role === "new_wallet") entity.role = "multisig";
    return entity;
  };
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

async function buildCard(row: CaseRow, ctx: {
  nowMs: number; fetchImpl: FetchLike; env: EnvLike; store: ProbeStore; lookup: LabelLookup; change24h: Map<string, number>; notes: string[];
  readerOptions?: ChainReaderOptions;
}): Promise<StoredCard | null> {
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
  const needsEvidence = (row.card && row.card.verdictSource !== "rule") || getAlphaSummaryProviderCandidates(ctx.env).length > 0;
  let best: { card: ProbeCase; evidence?: string } | null = null;
  for (const { chain, address } of contracts) {
    const reader = new ChainReader(chain, probeRpcUrls(chain, ctx.env), ctx.fetchImpl, 200, ctx.store.headers, ctx.env, ctx.readerOptions);
    try {
      const decimals = await reader.decimals(address);
      let totalSupply: number | null = null;
      try { totalSupply = Number(BigInt(await reader.rpc<string>("eth_call", [{ to: address, data: "0x18160ddd" }, "latest"])) / BigInt(10) ** BigInt(decimals)); } catch { /* optional */ }
      // PM #95 base-route: only blocks not read before (same result as reading the whole 24 h again).
      const transfers = probeIncrementalEnabled(ctx.env)
        ? await reader.transfersIncremental(address, decimals, ctx.nowMs - PROBE_RULES.windowMs, PROBE_RULES.minTransferUsd / price, ctx.store.scan, ctx.nowMs)
        : await reader.transfers(address, decimals, ctx.nowMs - PROBE_RULES.windowMs, PROBE_RULES.minTransferUsd / price);
      if (!transfers.length) continue;
      const labelled = ctx.lookup;
      const first = traceTransfers(chain, transfers, labelled);
      const lookup = await enrichSources(chain, labelled, first, reader, ctx.env);
      const trace = lookup === labelled ? first : traceTransfers(chain, transfers, lookup);
      const source = trace.flows[0]?.sources[0];
      const hl = source ? await hyperliquidPosition(source, asset, ctx.fetchImpl) : null;
      const base = buildProbeCase({
        symbol: asset, chain, contract: address, trigger: row.trigger, nowMs: ctx.nowMs, openedAtMs: row.openedAtMs, price,
        change24hPct: ctx.change24h.get(row.perp) ?? 0, totalSupply, closes: tokenCloses, trace, positioning, hlPosition: hl,
        activeReceipts: await activeReceipts(reader, trace, transfers, price),
        coverage: unsupportedNote ? [unsupportedNote] : [],
      });
      const card = base && linkDispersals(ctx.store.db, base);
      if (card && (!best || betterProbeCard(card, best.card))) {
        // Do not retain one chain's full trace while reading the next chain or awaiting the model.
        best = { card, evidence: needsEvidence ? modelEvidence(card, trace) : undefined };
      }
    } finally {
      await reader.close();
    }
  }
  if (!best) return null;
  const { card, evidence: verdictEvidence } = best;
  if (!verdictEvidence) return card;
  const previous = row.card;
  if (previous && previous.verdictSource !== "rule" && row.verdictEvidence === verdictEvidence) {
    return { ...card, verdict: previous.verdict, why: previous.why, next: previous.next, verdictSource: previous.verdictSource, verdictEvidence };
  }
  const explained = await aiRewrite(card, ctx.env, ctx.fetchImpl);
  return explained.verdictSource !== "rule" ? { ...explained, verdictEvidence } : card;
}

/** Across chains: a pushable card first, then non-大额转入, then verified over 待核实-only, then the bigger amount. */
export function betterProbeCard(a: ProbeCase, b: ProbeCase) {
  const key = (c: ProbeCase) => [Number(shouldPush(c)), Number(c.tag !== "大额转入" || !!c.dispersals), Number(!c.unverifiedSource), c.amountUsd];
  const ka = key(a), kb = key(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] > kb[i];
  return false;
}

/** Reason text for a failed case scan; rate limits and spent budgets keep the previous card. */
export function describeScanError(symbol: string, error: unknown, env: EnvLike = process.env) {
  const message = redactRpcError(error, rpcSecrets(env));
  const limited = /budget used up|HTTP 429|rate.?limit|too many requests/i.test(message);
  return `${symbol}: ${limited ? `节点限流或请求预算用尽（${message}），本轮保留上一版卡片` : message}`.slice(0, 200);
}

function canRewrite(card: ProbeCase) {
  return (card.tag !== "大额转入" || !!card.dispersals) && card.tag !== "交易所内部归集" && !card.unverifiedSource;
}

function modelEvidence(card: ProbeCase, trace: TraceResult) {
  if (!canRewrite(card)) return;
  // The per-wallet qualification must survive the model layer, including mixed-grade withdrawals.
  if ((card.tag === "提币新地址" || card.dispersals) && card.path.some(leg =>
    leg.transfers?.some(t => trace.nodes.get(t.from)?.entity?.source === "inferred"))) return;

  // Compare exact chain evidence, not a rounded headline. The mixed card only displays pending totals,
  // so include the underlying senders, recipients, reasons and log identities before discarding the trace.
  const hash = createHash("sha256").update(JSON.stringify([
    card.chain, card.contract, card.tag, card.headline, card.amountTokens, card.pending, card.stats[1], ...(card.dispersals ? [card.dispersals] : []),
  ]));
  for (const leg of card.path) hash.update(JSON.stringify(leg));
  for (const landing of trace.pending) hash.update(JSON.stringify(landing));
  return hash.digest("hex");
}

/** The configured model rewrites verdict / why / next from the card's own facts; on any failure the rule text stays. */
export async function aiRewrite(card: ProbeCase, env: EnvLike, fetchImpl: FetchLike): Promise<ProbeCase> {
  // Internal-sweep and 待核实-only cards keep their rule text: no model call.
  if (!canRewrite(card)) return card;
  const providers = getAlphaSummaryProviderCandidates(env);
  if (!providers.length) return card;
  const facts = { symbol: card.symbol, tag: card.tag, headline: card.headline, detail: card.detail, change24hPct: card.change24hPct,
    dispersals: card.dispersals, path: card.path.map(p => `${p.from} → ${p.to} ${p.amountText}`), derivatives: card.derivatives, ruleWhy: card.why, ruleNext: card.next };
  const prompt = [
    "你是链上异动分析员。只根据下面 JSON 里的事实写，不得编造任何数字、地址、人名或事件；不给买卖建议。",
    ...(card.dispersals ? ["分发是提币后的子流水。金额、余额和地址数由系统展示。判断、依据和后续观察只写定性解读，不写数字、数量或金额，不推断囤币或新地址。"]
      : card.tag === "提币新地址" ? ["只描述提币，不推断新地址或囤币动机。"] : []),
    "返回 JSON：{\"verdict\":\"一句话判断（≤40字）\",\"why\":[\"3条依据，每条≤30字，可用**加粗**\"],\"next\":[\"3条接下来看，每条≤30字\"]}",
    JSON.stringify(facts),
  ].join("\n");
  try {
    const { value, provider: used } = await runWithAiProviderFallback({
      providers,
      request: async (provider) => {
        const res = await chatFetch(env, provider.baseUrl.replace(/\/+$/, ""), {
          method: "POST", redirect: "error", headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: provider.model, temperature: 0.2,
            ...(provider.id === "gemini" ? { response_format: { type: "json_object" } } : {}), messages: [{ role: "user", content: prompt }] }),
          signal: AbortSignal.timeout(45_000),
        }, fetchImpl);
        const payload = await res.json().catch(() => ({})) as { choices?: { message?: { content?: string } }[] };
        if (!res.ok) throw new Error(`altcoin probe AI HTTP ${res.status}`);
        return parseAi(payload.choices?.[0]?.message?.content ?? "");
      },
    });
    if (card.dispersals && !validDispersalText(card.dispersals, value)) return card;
    if (card.tag === "提币新地址" && /囤币|新地址/.test(JSON.stringify(value))) return card;
    return { ...card, verdict: value.verdict, why: value.why, next: value.next, verdictSource: used.id === "gemini" ? "gemini" : "minimax" };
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
  // One notification per case and tag, including the browser's notification replacement key.
  const id = `probe:${card.id}:${card.tag}`.slice(0, 200);
  // Use this scan's structured amounts. The detail and model text can both mention pending transfers.
  const lines = card.pending
    ? [card.headline, card.stats?.[0]?.sub, `另有 ${wan(card.pending.amount)}枚待核实（${card.pending.reasons.join("、")}），未计入上面的金额`]
    : [card.headline, card.verdictSource !== "rule" ? card.detail : card.verdict];
  return {
    id, source: "signals", episodeId: id,
    stage: "altcoin_probe", priority: 1, title: `${card.symbol} 尽调：${card.tag}`,
    body: lines.filter(Boolean).join("\n"),
    target: "/alerts", occurredAt: at, expiresAt: new Date(nowMs + 6 * 3600_000).toISOString(), sourcePublishedAt: at,
    ruleVersion: PROBE_RULES.ruleVersion, evidence: card.path.slice(0, 5).map(p => `${p.from}->${p.to}:${p.amountText}`),
  };
}

export async function runAltcoinProbeCycle(input: { env?: EnvLike; fetchImpl?: FetchLike; nowMs?: number; store?: ProbeStore; clock?: () => number } = {}) {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.nowMs ?? Date.now();
  const store = input.store ?? openProbeStore();
  const errors: string[] = [];
  const pushEnabled = !["0", "false", "off", "no"].includes(env.ALTCOIN_PROBE_PUSH?.trim().toLowerCase() ?? "");
  let opened = 0, carded = 0, pushed = 0;
  try {
    store.headers.prune(nowMs - PROBE_RULES.windowMs);
    store.scan.prune(nowMs);
    const readerOptions: ChainReaderOptions = {
      paidGuard: probeDrpcShare(store, env, input.clock), minIntervalMs: probeRpcMinIntervalMs(env), ...(input.clock ? { clock: input.clock } : {}),
    };
    const notes: string[] = [];
    const signals = openMarketSignalsStore(marketSignalsDbPath(env));
    let board: { symbol: string; stage: string }[] = [];
    try { board = signals.readRunnerSnapshot()?.coins ?? []; } finally { signals.close(); }
    const tickersRes = await fetchImpl("https://fapi.binance.com/fapi/v1/ticker/24hr", { signal: AbortSignal.timeout(20_000) });
    const tickers = tickersRes.ok ? await tickersRes.json() as { symbol: string; priceChangePercent: string }[] : [];
    const change24h = new Map(tickers.map(t => [t.symbol, Number(t.priceChangePercent)]));
    for (const t of pickTriggers(board, tickers)) {
      if (opened >= PROBE_RULES.maxNewCasesPerCycle) break;
      const last = store.lastOpened(perpBase(t.perp).asset);
      if (last && nowMs - last < PROBE_RULES.reopenAfterMs) continue;
      store.open({ id: `${perpBase(t.perp).asset}-${nowMs}`, symbol: perpBase(t.perp).asset, perp: t.perp, trigger: t.trigger, openedAtMs: nowMs });
      opened++;
    }
    const labelDb = openProbeLabelDb();
    try {
      const lookup = createLabelLookup(labelDb);
      for (const row of store.openCases(nowMs).slice(0, PROBE_RULES.maxCasesPerCycle)) {
        try {
          const card = await buildCard(row, { nowMs, fetchImpl, env, store, lookup, change24h, notes, readerOptions });
          if (card) carded++;
          store.saveCard(row.id, card, row.pushed);
          if (pushEnabled && card && shouldPush(card) && !row.pushed.includes(card.tag)) {
            const signals = openMarketSignalsStore(marketSignalsDbPath(env));
            try { signals.queueWatchCoinPush(buildProbePush(card, nowMs)); } finally { signals.close(); }
            row.pushed.push(card.tag);
            store.saveCard(row.id, card, row.pushed);
            pushed++;
          }
        } catch (error) { errors.push(describeScanError(row.symbol, error, env)); }
      }
    } finally { labelDb.close(); }
    store.setMeta("generatedAt", String(nowMs));
    store.setMeta("errors", JSON.stringify(errors.slice(0, 5)));
    store.setMeta("coverage", JSON.stringify(notes.slice(0, 8)));
  } finally { if (!input.store) store.close(); }
  return { opened, carded, pushed, errors };
}
