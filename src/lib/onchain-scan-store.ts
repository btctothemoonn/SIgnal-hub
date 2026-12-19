// Local SQLite for the independent on-chain scanner (Orca compute node only). Holds the per-chain cursors, the raw
// Transfer logs (7 days of chain time, never before every detector has read them), the event tables (exchange
// withdrawals, batch distributions and their legs, Safe signer sets per event block, accumulation episodes, per-token
// Safe balances), the sub-wallet tracking state, the 90-day address profiles and the RPC usage log. Nothing here is
// read by the HK VPS: results reach it only through the signed push.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { contractsOn, scanDataDir, SCAN_RULES } from "./onchain-scan-config.ts";
import type { EnvLike } from "./important-push-types.ts";

export type StoredLog = {
  chain: ProbeChain;
  contract: string;
  tx: string;
  logIndex: number;
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  atMs: number;
  /** 1 when the time came from the log or the block header, 0 when interpolated between two known headers. */
  atExact: boolean;
  /** Token decimals of the contract; rawAmount keeps full precision. */
  decimals: number;
  from: string;
  to: string;
  rawAmount: string;
  amount: number;
};

/** `atMs` is the cursor block's time: exact (header or log) or estimated from the chain's block time (`atExact` false). */
export type Cursor = { block: number; hash: string | null; atMs: number | null; atExact: boolean; updatedMs: number };

export type SubwalletRow = {
  eventId: string;
  chain: ProbeChain;
  contract: string;
  address: string;
  sinceMs: number;
  untilMs: number;
  nativeWei: string | null;
  tokenRaw: string | null;
  firstNativeWei: string | null;
  gasSeenMs: number | null;
  checkedMs: number | null;
};

export type LockHolder = { owner: string; pid: number; host: string; atMs: number };

export const DAY_MS = 24 * 3600_000;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Per-contract progress marks of the detectors (blocks fully processed); logs above any of them are never pruned. */
export const MARK_KINDS = ["withdrawalMark", "batchMark", "profileBlock"] as const;

/** The contract mark can pass a batch waiting for missing evidence. Pin just its source and follow-up logs,
 * including candidates not yet in batch_leg. Never hold the entire chain at a permanently missing prefix. */
function pruneLogs(db: DatabaseSync, chain: ProbeChain, before: number, through: number) {
  const remove = "DELETE FROM transfer_log WHERE chain=$chain AND at_ms < $before AND block <= $through";
  const bounds = { $chain: chain, $before: before, $through: through };
  if (!db.prepare(`SELECT 1 FROM batch_rebuild r JOIN batch b ON b.id=r.batch_id
    WHERE r.status='incomplete' AND b.chain=? LIMIT 1`).get(chain)) {
    db.prepare(remove).run(bounds);
    return;
  }
  // Drive both indexed lookups from the few gaps. A reordered join can visit every sender on the chain.
  db.prepare(`WITH gaps AS MATERIALIZED (
      SELECT b.id, b.contract, b.source, b.start_block, b.start_ms + $life AS end_ms
      FROM batch_rebuild r JOIN batch b ON b.id=r.batch_id
      WHERE b.chain=$chain AND r.status='incomplete' AND (b.status='active' OR
        COALESCE(json_extract(b.summary, '$.throughMs'),-1) < COALESCE(json_extract(b.summary, '$.lastLegMs'), b.start_ms + $life) + $track)
    ), recipients AS MATERIALIZED (
      SELECT g.contract, l.to_addr AS addr, l.block, l.at_ms + $track AS end_ms
        FROM gaps g CROSS JOIN batch_leg l WHERE l.batch_id=g.id
      UNION ALL
      SELECT g.contract, t.to_addr, t.block, t.at_ms + $track
        FROM gaps g CROSS JOIN transfer_log t INDEXED BY transfer_log_from WHERE t.chain=$chain AND t.contract=g.contract
          AND t.from_addr=g.source AND t.block>=g.start_block AND t.at_ms<=g.end_ms
          AND NOT EXISTS (SELECT 1 FROM batch_flow f WHERE f.chain=t.chain AND f.tx=t.tx AND f.log_index=t.log_index
            AND f.batch_id=g.id AND f.kind IN ('to_exchange','other_out'))
    )
    ${remove}
    AND NOT EXISTS (SELECT 1 FROM gaps g WHERE g.contract=transfer_log.contract AND transfer_log.block>=g.start_block
      AND transfer_log.at_ms<=g.end_ms AND g.source IN (transfer_log.from_addr, transfer_log.to_addr))
    AND NOT EXISTS (SELECT 1 FROM recipients r WHERE r.contract=transfer_log.contract AND r.addr IN (transfer_log.from_addr,transfer_log.to_addr)
      AND transfer_log.block>=r.block AND transfer_log.at_ms<=r.end_ms)`)
    .run({ ...bounds, $life: SCAN_RULES.batchLifeMs, $track: SCAN_RULES.subwalletTrackMs });
}

export function openScanStore(path?: string, env: EnvLike = process.env) {
  const file = path ?? (env.ONCHAIN_SCAN_DB?.trim() || join(scanDataDir(env), "onchain-scan.sqlite"));
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS scan_cursor (chain TEXT PRIMARY KEY, block INTEGER NOT NULL, hash TEXT, at_ms INTEGER,
      at_exact INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS transfer_log (
      chain TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, contract TEXT NOT NULL, block INTEGER NOT NULL,
      block_hash TEXT NOT NULL, tx_index INTEGER NOT NULL, at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL, decimals INTEGER NOT NULL,
      from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, raw TEXT NOT NULL, amount REAL NOT NULL,
      PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS transfer_log_contract ON transfer_log(chain, contract, block, log_index);
    CREATE INDEX IF NOT EXISTS transfer_log_from ON transfer_log(chain, contract, from_addr, block);
    -- Cover the detector's 6h sender window. WITHOUT ROWID indexes also contain tx and log_index.
    CREATE INDEX IF NOT EXISTS transfer_log_sender_time ON transfer_log(chain, contract, from_addr, at_ms, block, to_addr);
    CREATE INDEX IF NOT EXISTS transfer_log_to ON transfer_log(chain, contract, to_addr, block);
    CREATE INDEX IF NOT EXISTS transfer_log_time ON transfer_log(chain, at_ms);
    CREATE TABLE IF NOT EXISTS rpc_usage (day TEXT NOT NULL, chain TEXT NOT NULL, method TEXT NOT NULL, calls INTEGER NOT NULL,
      cu INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, chain, method));
    CREATE TABLE IF NOT EXISTS rpc_daily_detail (day TEXT, chain TEXT, limited INTEGER NOT NULL, opens INTEGER NOT NULL,
      PRIMARY KEY (day, chain));
    CREATE TABLE IF NOT EXISTS usage_events (at_ms INTEGER NOT NULL, chain TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_events_time ON usage_events(at_ms);
    CREATE TABLE IF NOT EXISTS withdrawal (chain TEXT NOT NULL, contract TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL,
      block INTEGER NOT NULL, block_hash TEXT NOT NULL, tx_index INTEGER NOT NULL, at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL,
      exchange TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, amount REAL NOT NULL, raw TEXT NOT NULL, decimals INTEGER NOT NULL,
      PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS withdrawal_time ON withdrawal(chain, contract, at_ms);
    CREATE INDEX IF NOT EXISTS withdrawal_to ON withdrawal(chain, contract, to_addr, block);
    -- What is known about an address's code: deployed at or before code_from, absent at or before nocode_to.
    CREATE TABLE IF NOT EXISTS addr_code (chain TEXT NOT NULL, address TEXT NOT NULL, code_from INTEGER, nocode_to INTEGER, checked_ms INTEGER NOT NULL,
      PRIMARY KEY (chain, address)) WITHOUT ROWID;
    -- status: pending (next_ms = earliest retry) | inferred (signers only from latest; history re-read at next_ms) | done | not_safe
    CREATE TABLE IF NOT EXISTS safe_queue (chain TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, history_attempts INTEGER NOT NULL DEFAULT 0, next_ms INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, updated_ms INTEGER NOT NULL, PRIMARY KEY (chain, address, block)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS safe_queue_due ON safe_queue(chain, status, next_ms);
    CREATE TABLE IF NOT EXISTS safe_signers (chain TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, threshold INTEGER NOT NULL,
      owners TEXT NOT NULL, owner_key TEXT NOT NULL, source TEXT NOT NULL, observed_ms INTEGER NOT NULL,
      PRIMARY KEY (chain, address, block)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS safe_balance (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL,
      raw TEXT NOT NULL, amount REAL NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (chain, contract, address)) WITHOUT ROWID;
    -- Accumulation episodes of one exact signer set: id fixed at creation, entries assigned once (merges keep the oldest id).
    CREATE TABLE IF NOT EXISTS safe_episode (id TEXT PRIMARY KEY, chain TEXT NOT NULL, contract TEXT NOT NULL, owner_key TEXT NOT NULL,
      basis TEXT NOT NULL, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, status TEXT NOT NULL, merged_into TEXT,
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS safe_episode_key ON safe_episode(chain, contract, owner_key, basis, status);
    CREATE TABLE IF NOT EXISTS safe_episode_entry (chain TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, episode_id TEXT NOT NULL,
      basis TEXT NOT NULL, owner_key TEXT NOT NULL, PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS safe_episode_entry_episode ON safe_episode_entry(episode_id);
    CREATE TABLE IF NOT EXISTS scan_backfill (chain TEXT NOT NULL, first_block INTEGER NOT NULL, last_block INTEGER NOT NULL,
      PRIMARY KEY (chain, first_block)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS scan_discovery (event_id TEXT PRIMARY KEY, detected_ms INTEGER, backfill INTEGER);
    CREATE TABLE IF NOT EXISTS batch (id TEXT PRIMARY KEY, chain TEXT NOT NULL, contract TEXT NOT NULL, source TEXT NOT NULL,
      origin_tx TEXT, origin_log INTEGER, origin_block INTEGER, origin_exchange TEXT, origin_amount REAL,
      start_block INTEGER NOT NULL, start_log INTEGER NOT NULL, start_ms INTEGER NOT NULL, opened_ms INTEGER NOT NULL,
      status TEXT NOT NULL, summary TEXT, updated_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS batch_source ON batch(chain, contract, source);
    CREATE TABLE IF NOT EXISTS batch_leg (batch_id TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, block INTEGER NOT NULL,
      at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL, to_addr TEXT NOT NULL, amount REAL NOT NULL, raw TEXT NOT NULL,
      PRIMARY KEY (batch_id, tx, log_index)) WITHOUT ROWID;
    -- The source's other transfers of a batch (inflows, and outflows that are not legs), one owner per transfer.
    -- kind: exchange_in | other_in | to_exchange | other_out. Funds are summed from here, so pruned logs never shrink them.
    CREATE TABLE IF NOT EXISTS batch_flow (chain TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, batch_id TEXT NOT NULL,
      kind TEXT NOT NULL, amount REAL NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS batch_flow_batch ON batch_flow(batch_id);
    -- Local migration journal. An incomplete settlement stays readable exactly as recorded, including throughMs.
    CREATE TABLE IF NOT EXISTS batch_rebuild (batch_id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('pending','incomplete')));
    CREATE TABLE IF NOT EXISTS subwallet (event_id TEXT NOT NULL, chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL,
      since_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL, native_wei TEXT, token_raw TEXT, first_native_wei TEXT,
      gas_seen_ms INTEGER, checked_ms INTEGER, PRIMARY KEY (event_id, address));
    CREATE INDEX IF NOT EXISTS subwallet_until ON subwallet(chain, until_ms);
    CREATE TABLE IF NOT EXISTS subwallet_event (event_id TEXT PRIMARY KEY, chain TEXT NOT NULL, contract TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0, last_run_ms INTEGER, stopped TEXT);
    CREATE TABLE IF NOT EXISTS focus_addr (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, reason TEXT NOT NULL,
      label TEXT, since_ms INTEGER NOT NULL, last_active_ms INTEGER, prev_active_ms INTEGER, backfilled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chain, contract, address));
    CREATE TABLE IF NOT EXISTS profile_daily (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, day TEXT NOT NULL,
      in_amt REAL NOT NULL DEFAULT 0, out_amt REAL NOT NULL DEFAULT 0, in_n INTEGER NOT NULL DEFAULT 0, out_n INTEGER NOT NULL DEFAULT 0,
      cex_in REAL NOT NULL DEFAULT 0, cex_out REAL NOT NULL DEFAULT 0, PRIMARY KEY (chain, contract, address, day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS price (coin TEXT NOT NULL, at_ms INTEGER NOT NULL, usd REAL NOT NULL, change24h REAL, PRIMARY KEY (coin, at_ms));
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);

  const insertLog = db.prepare(`INSERT OR IGNORE INTO transfer_log (chain, tx, log_index, contract, block, block_hash, tx_index, at_ms,
    at_exact, decimals, from_addr, to_addr, raw, amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const setCursor = db.prepare("INSERT OR REPLACE INTO scan_cursor (chain, block, hash, at_ms, at_exact, updated_ms) VALUES (?,?,?,?,?,?)");
  const toLog = (r: Record<string, unknown>): StoredLog => ({
    chain: r.chain as ProbeChain, contract: String(r.contract), tx: String(r.tx), logIndex: Number(r.log_index), blockNumber: Number(r.block),
    blockHash: String(r.block_hash), transactionIndex: Number(r.tx_index), atMs: Number(r.at_ms), atExact: Number(r.at_exact) === 1, decimals: Number(r.decimals),
    from: String(r.from_addr), to: String(r.to_addr), rawAmount: String(r.raw), amount: Number(r.amount),
  });
  const toSub = (r: Record<string, unknown>): SubwalletRow => ({
    eventId: String(r.event_id), chain: r.chain as ProbeChain, contract: String(r.contract), address: String(r.address),
    sinceMs: Number(r.since_ms), untilMs: Number(r.until_ms), nativeWei: r.native_wei as string | null, tokenRaw: r.token_raw as string | null,
    firstNativeWei: r.first_native_wei as string | null, gasSeenMs: r.gas_seen_ms === null ? null : Number(r.gas_seen_ms),
    checkedMs: r.checked_ms === null ? null : Number(r.checked_ms),
  });
  const meta = (k: string) => (db.prepare("SELECT v FROM meta WHERE k=?").get(k) as { v: string } | undefined)?.v ?? null;
  const setMeta = (k: string, v: string) => db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)").run(k, v);
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (error) {
      // A SQLite ROLLBACK conflict can already have ended the transaction. Preserve the initiating error.
      if (!("isTransaction" in db) || db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };
  // Both pre-flow databases and an interrupted V1 claim need reconciliation. Opening the store only schedules it.
  // Advance the version and queue the affected rows together, without invalidating a single historical summary.
  if (!meta("batchFlowV2") || !meta("batchFlowV1")) tx(() => {
    if (meta("batchFlowV2") && meta("batchFlowV1")) return;
    db.exec("INSERT OR IGNORE INTO batch_rebuild SELECT id, 'pending' FROM batch");
    setMeta("batchFlowV1", "1");
    setMeta("batchFlowV2", "1");
  });
  // Legacy episodes can have existed with a single Safe before qualifying. Never invent
  // their recognition time from created_ms. Batch opened_ms already meant recognition.
  if (!meta("discoveryV1")) tx(() => {
    db.exec(`INSERT OR IGNORE INTO scan_discovery SELECT id, opened_ms, NULL FROM batch;
      INSERT OR IGNORE INTO scan_discovery SELECT e.episode_id, NULL, NULL FROM safe_episode_entry e
      JOIN withdrawal w ON w.chain=e.chain AND w.tx=e.tx AND w.log_index=e.log_index
      GROUP BY e.episode_id HAVING COUNT(DISTINCT w.to_addr) >= ${SCAN_RULES.minSafes}`);
    setMeta("discoveryV1", "1");
  });
  const cursorOf = (chain: ProbeChain): Cursor | null => {
    const r = db.prepare("SELECT * FROM scan_cursor WHERE chain=?").get(chain) as Record<string, unknown> | undefined;
    return r ? { block: Number(r.block), hash: (r.hash as string | null) ?? null, atMs: r.at_ms === null ? null : Number(r.at_ms), atExact: Number(r.at_exact) === 1, updatedMs: Number(r.updated_ms) } : null;
  };

  return {
    db,
    path: file,
    meta,
    // The cursor advances monotonically. Extend only adjacent/overlapping windows,
    // leaving any live blocks in between outside the historical ranges.
    markBackfill(chain: ProbeChain, first: number, last: number) {
      if (last < first) return;
      tx(() => {
        const previous = db.prepare("SELECT first_block, last_block FROM scan_backfill WHERE chain=? ORDER BY first_block DESC LIMIT 1").get(chain);
        const start = previous && first <= Number(previous.last_block) + 1 ? Number(previous.first_block) : first;
        db.prepare(`INSERT INTO scan_backfill VALUES (?,?,?) ON CONFLICT(chain, first_block)
          DO UPDATE SET last_block=MAX(last_block,excluded.last_block)`).run(chain, start, last);
      });
    },
    recognize(id: string, chain: ProbeChain, qualifyingBlock: number, nowMs: number) {
      // Never advance the legacy high-water mark. It can only describe pre-upgrade history.
      const range = db.prepare("SELECT last_block FROM scan_backfill WHERE chain=? AND first_block<=? ORDER BY first_block DESC LIMIT 1")
        .get(chain, qualifyingBlock);
      const backfill = qualifyingBlock <= Number(range?.last_block ?? meta(`backfillThrough:${chain}`) ?? -1);
      db.prepare("INSERT OR IGNORE INTO scan_discovery VALUES (?,?,?)").run(id, nowMs, Number(backfill));
    },
    discovery(id: string) {
      const row = db.prepare("SELECT detected_ms, backfill FROM scan_discovery WHERE event_id=?").get(id);
      return {
        firstDetectedMs: row?.detected_ms == null ? null : Number(row.detected_ms),
        historicalBackfill: row?.backfill == null ? null : Boolean(row.backfill),
      };
    },
    setMeta,
    tx,
    cursor: cursorOf,
    /**
     * Store one span's logs and move the cursor past it in a single transaction. A crash before COMMIT leaves both
     * unchanged (the span is read again); logs are keyed by (chain, tx, log index), so a re-read never duplicates.
     * The cursor only moves forward: a second process that read an older cursor cannot move it back.
     */
    commitSpan(chain: ProbeChain, logs: readonly StoredLog[], cursor: Omit<Cursor, "updatedMs">, nowMs: number) {
      return tx(() => {
        let added = 0;
        for (const l of logs) {
          const r = insertLog.run(l.chain, l.tx, l.logIndex, l.contract, l.blockNumber, l.blockHash, l.transactionIndex, l.atMs,
            l.atExact ? 1 : 0, l.decimals, l.from, l.to, l.rawAmount, l.amount);
          added += Number(r.changes);
        }
        const current = cursorOf(chain);
        if (!current || cursor.block >= current.block) setCursor.run(chain, cursor.block, cursor.hash, cursor.atMs, cursor.atExact ? 1 : 0, nowMs);
        return added;
      });
    },
    /**
     * Chain time of the scanned head: the cursor block's time (exact or estimated). Detection, closing and pruning use
     * this, never the machine clock, so a scanner that is catching up judges every window by the blocks it has read.
     */
    chainNow(chain: ProbeChain): number | null {
      const c = cursorOf(chain);
      if (c?.atMs !== null && c?.atMs !== undefined) return c.atMs;
      const r = db.prepare("SELECT MAX(at_ms) AS t FROM transfer_log WHERE chain=?").get(chain) as { t: number | null };
      return r.t === null ? null : Number(r.t);
    },
    /** Bound a detector transaction by block, jumping over empty gaps (including a cold start at block -1). */
    detectionEnd(chain: ProbeChain, contract: string, from: number, target: number) {
      const span = 32_000;
      if (target - from <= span) return target;
      const first = db.prepare("SELECT block FROM transfer_log WHERE chain=? AND contract=? AND block>? AND block<=? ORDER BY block LIMIT 1")
        .get(chain, contract, from, target);
      return first ? Math.min(target, Number(first.block) + span - 1) : target;
    },
    /** Logs of one contract from `fromMs` on, in chain order. */
    logs(chain: ProbeChain, contract: string, fromMs: number, toMs = Number.MAX_SAFE_INTEGER): StoredLog[] {
      return Array.from(db.prepare("SELECT * FROM transfer_log WHERE chain=? AND contract=? AND at_ms>=? AND at_ms<=? ORDER BY block, log_index")
        .iterate(chain, contract, fromMs, toMs), toLog);
    },
    /** Logs of one contract in a block range (fromBlock exclusive, toBlock inclusive), in chain order. */
    *logsBetween(chain: ProbeChain, contract: string, fromBlock: number, toBlock: number) {
      const q = db.prepare("SELECT * FROM transfer_log WHERE chain=? AND contract=? AND block>? AND block<=? ORDER BY block, log_index");
      for (const row of q.iterate(chain, contract, fromBlock, toBlock)) yield toLog(row);
    },
    /** One ordered stream, even for >500 recipients. json_each uses one bind variable for the entire address list. */
    *logsFrom(chain: ProbeChain, contract: string, senders: readonly string[], bounds: {
      afterBlock: number; fromMs?: number; toMs: number;
    }) {
      if (!senders.length) return;
      const q = db.prepare(`SELECT * FROM transfer_log INDEXED BY transfer_log_from WHERE chain=? AND contract=?
        AND from_addr IN (SELECT value FROM json_each(?)) AND block>? AND at_ms>=? AND at_ms<=?
        ORDER BY block, log_index`);
      for (const row of q.iterate(chain, contract, JSON.stringify(senders), bounds.afterBlock,
        bounds.fromMs ?? Number.MIN_SAFE_INTEGER, bounds.toMs)) yield toLog(row);
    },
    logCount(chain?: ProbeChain) {
      const r = (chain ? db.prepare("SELECT COUNT(*) AS n FROM transfer_log WHERE chain=?").get(chain) : db.prepare("SELECT COUNT(*) AS n FROM transfer_log").get()) as { n: number };
      return Number(r.n);
    },
    /** Lowest detector mark of a chain (every contract, every detector): logs above it are still unprocessed. */
    processedThrough(chain: ProbeChain) {
      let low = Number.MAX_SAFE_INTEGER;
      for (const c of contractsOn(chain)) {
        for (const kind of MARK_KINDS) low = Math.min(low, Number(meta(`${kind}:${chain}:${c.address}`) ?? -1));
        // A later range can still need the first range's legs and inbound counterparties after a restart.
        low = Math.min(low, Number(meta(`batchReplayFrom:${chain}:${c.address}`) ?? low));
      }
      // Another chain may trigger cleanup between upgrade and the first detection pass on this chain.
      const pending = db.prepare(`SELECT MIN(b.start_block) AS start FROM batch_rebuild r JOIN batch b ON b.id=r.batch_id
        WHERE b.chain=? AND r.status='pending'`).get(chain) as { start: number | null };
      return pending.start === null ? low : Math.min(low, pending.start - 1);
    },
    // ── single instance ───────────────────────────────────────────────────────────────────────────────────────────
    /**
     * Take the scanner lock (one writer per DB). A holder that is still alive and has refreshed within `staleMs` keeps
     * it; `alive` lets the caller check the holder's PID on this host.
     */
    acquireLock(holder: LockHolder, staleMs: number, alive: (h: LockHolder) => boolean = () => true): { ok: true } | { ok: false; holder: LockHolder } {
      return tx(() => {
        const raw = meta("lock");
        const current = raw ? JSON.parse(raw) as LockHolder | null : null;
        if (current && current.owner !== holder.owner && holder.atMs - current.atMs < staleMs && alive(current)) return { ok: false as const, holder: current };
        setMeta("lock", JSON.stringify(holder));
        return { ok: true as const };
      });
    },
    /** Renew the lease; false when another process holds the lock now (the caller must stop). */
    refreshLock(owner: string, atMs: number) {
      return tx(() => {
        const current = JSON.parse(meta("lock") ?? "null") as LockHolder | null;
        if (current?.owner !== owner) return false;
        setMeta("lock", JSON.stringify({ ...current, atMs }));
        return true;
      });
    },
    releaseLock(owner: string) {
      tx(() => {
        const current = JSON.parse(meta("lock") ?? "null") as LockHolder | null;
        if (current?.owner === owner) setMeta("lock", "null");
      });
    },
    // ── sub-wallets ────────────────────────────────────────────────────────────────────────────────────────────────
    /** Register addresses, each tracked for `trackMs` from its own first leg (late recipients get their full window). */
    trackSubwallets(eventId: string, chain: ProbeChain, contract: string, rows: readonly { address: string; sinceMs: number }[], trackMs: number) {
      db.prepare("INSERT OR IGNORE INTO subwallet_event (event_id, chain, contract) VALUES (?,?,?)").run(eventId, chain, contract);
      const ins = db.prepare("INSERT OR IGNORE INTO subwallet (event_id, chain, contract, address, since_ms, until_ms) VALUES (?,?,?,?,?,?)");
      let added = 0;
      for (const r of rows) added += Number(ins.run(eventId, chain, contract, r.address.toLowerCase(), r.sinceMs, r.sinceMs + trackMs).changes);
      return added;
    },
    subwallets(eventId: string): SubwalletRow[] {
      return (db.prepare("SELECT * FROM subwallet WHERE event_id=? ORDER BY address").all(eventId) as Record<string, unknown>[]).map(toSub);
    },
    subwalletEvent(eventId: string) {
      const r = db.prepare("SELECT * FROM subwallet_event WHERE event_id=?").get(eventId) as Record<string, unknown> | undefined;
      return r ? { eventId: String(r.event_id), chain: r.chain as ProbeChain, contract: String(r.contract), calls: Number(r.calls), lastRunMs: r.last_run_ms === null ? null : Number(r.last_run_ms), stopped: (r.stopped as string | null) ?? null } : null;
    },
    /** Events with at least one address still inside its tracking window, newest first (expired events never crowd out live ones). */
    liveSubwalletEvents(chain: ProbeChain, nowMs: number, limit: number) {
      return (db.prepare(`SELECT e.event_id, e.contract, e.calls, e.stopped, MAX(s.since_ms) AS newest FROM subwallet_event e
        JOIN subwallet s ON s.event_id=e.event_id WHERE e.chain=? AND s.until_ms>? GROUP BY e.event_id ORDER BY newest DESC LIMIT ?`)
        .all(chain, nowMs, limit) as Record<string, unknown>[]).map((r) => ({
        eventId: String(r.event_id), contract: String(r.contract), calls: Number(r.calls), stopped: (r.stopped as string | null) ?? null,
      }));
    },
    saveBalances(eventId: string, rows: readonly { address: string; nativeWei: string; tokenRaw: string }[], nowMs: number) {
      const up = db.prepare(`UPDATE subwallet SET native_wei=?, token_raw=?, checked_ms=?,
        first_native_wei=COALESCE(first_native_wei, ?),
        gas_seen_ms=CASE WHEN gas_seen_ms IS NULL AND first_native_wei IS NOT NULL AND CAST(? AS INTEGER) > CAST(first_native_wei AS INTEGER) THEN ? ELSE gas_seen_ms END
        WHERE event_id=? AND address=?`);
      tx(() => { for (const r of rows) up.run(r.nativeWei, r.tokenRaw, nowMs, r.nativeWei, r.nativeWei, nowMs, eventId, r.address); });
    },
    noteSubwalletRun(eventId: string, calls: number, nowMs: number, stopped: string | null = null) {
      db.prepare("UPDATE subwallet_event SET calls=calls+?, last_run_ms=?, stopped=COALESCE(stopped, ?) WHERE event_id=?").run(calls, nowMs, stopped, eventId);
    },
    // ── 90-day profiles ────────────────────────────────────────────────────────────────────────────────────────────
    /** Mark a focus address; a new one is flagged for backfill from the stored logs (done in the same run, or after a restart). */
    focus(chain: ProbeChain, contract: string, address: string, reason: string, label: string | null, nowMs: number) {
      return Number(db.prepare(`INSERT INTO focus_addr (chain, contract, address, reason, label, since_ms) VALUES (?,?,?,?,?,?)
        ON CONFLICT (chain, contract, address) DO UPDATE SET label=COALESCE(excluded.label, focus_addr.label),
        reason=CASE WHEN instr(focus_addr.reason, excluded.reason) > 0 THEN focus_addr.reason ELSE focus_addr.reason || ',' || excluded.reason END`)
        .run(chain, contract, address.toLowerCase(), reason, label, nowMs).changes);
    },
    focusList(chain: ProbeChain, contract: string) {
      return (db.prepare("SELECT * FROM focus_addr WHERE chain=? AND contract=? ORDER BY since_ms").all(chain, contract) as Record<string, unknown>[]).map((r) => ({
        address: String(r.address), reason: String(r.reason), label: (r.label as string | null) ?? null, sinceMs: Number(r.since_ms),
        lastActiveMs: r.last_active_ms === null ? null : Number(r.last_active_ms), prevActiveMs: r.prev_active_ms === null ? null : Number(r.prev_active_ms),
        backfilled: Number(r.backfilled) === 1,
      }));
    },
    addProfileFlow(chain: ProbeChain, contract: string, address: string, atMs: number, side: "in" | "out", amount: number, viaExchange: boolean) {
      db.prepare(`INSERT INTO profile_daily (chain, contract, address, day, in_amt, out_amt, in_n, out_n, cex_in, cex_out) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT (chain, contract, address, day) DO UPDATE SET in_amt=in_amt+excluded.in_amt, out_amt=out_amt+excluded.out_amt,
        in_n=in_n+excluded.in_n, out_n=out_n+excluded.out_n, cex_in=cex_in+excluded.cex_in, cex_out=cex_out+excluded.cex_out`)
        .run(chain, contract, address, utcDay(atMs), side === "in" ? amount : 0, side === "out" ? amount : 0, side === "in" ? 1 : 0, side === "out" ? 1 : 0,
          side === "in" && viaExchange ? amount : 0, side === "out" && viaExchange ? amount : 0);
      // prev_active_ms: the last activity before the most recent silence of 30+ days (沉睡地址苏醒); null if none seen.
      db.prepare(`UPDATE focus_addr SET prev_active_ms=CASE WHEN last_active_ms IS NOT NULL AND ? - last_active_ms >= ? THEN last_active_ms ELSE prev_active_ms END,
        last_active_ms=MAX(COALESCE(last_active_ms, 0), ?) WHERE chain=? AND contract=? AND address=?`).run(atMs, 30 * DAY_MS, atMs, chain, contract, address);
    },
    profileDays(chain: ProbeChain, contract: string, address: string) {
      return (db.prepare("SELECT * FROM profile_daily WHERE chain=? AND contract=? AND address=? ORDER BY day").all(chain, contract, address) as Record<string, unknown>[]).map((r) => ({
        day: String(r.day), inAmt: Number(r.in_amt), outAmt: Number(r.out_amt), inN: Number(r.in_n), outN: Number(r.out_n), cexIn: Number(r.cex_in), cexOut: Number(r.cex_out),
      }));
    },
    // ── prices ────────────────────────────────────────────────────────────────────────────────────────────────────
    savePrice(coin: string, atMs: number, usd: number, change24h: number | null) {
      db.prepare("INSERT OR REPLACE INTO price (coin, at_ms, usd, change24h) VALUES (?,?,?,?)").run(coin, atMs, usd, change24h);
    },
    lastPrice(coin: string): { atMs: number; usd: number; change24h: number | null } | null {
      const r = db.prepare("SELECT * FROM price WHERE coin=? ORDER BY at_ms DESC LIMIT 1").get(coin) as Record<string, unknown> | undefined;
      return r ? { atMs: Number(r.at_ms), usd: Number(r.usd), change24h: r.change24h === null ? null : Number(r.change24h) } : null;
    },
    /**
     * Retention. Raw logs: 7 days of CHAIN time, and only below every detector's mark (a lagging scanner never loses
     * unprocessed logs). Profiles, withdrawals, batches and episodes 90 days; sub-wallet rows 7 days after tracking;
     * usage events 30 days.
     */
    prune(nowMs: number, chains: readonly ProbeChain[]) {
      for (const chain of chains) {
        const t = this.chainNow(chain);
        if (t === null) continue;
        pruneLogs(db, chain, t - SCAN_RULES.logRetentionMs, this.processedThrough(chain));
      }
      const keep = nowMs - SCAN_RULES.profileRetentionDays * DAY_MS;
      db.prepare("DELETE FROM profile_daily WHERE day < ?").run(utcDay(keep));
      db.prepare("DELETE FROM focus_addr WHERE COALESCE(last_active_ms, since_ms) < ?").run(keep);
      db.prepare("DELETE FROM subwallet WHERE until_ms < ?").run(nowMs - 7 * DAY_MS);
      db.prepare("DELETE FROM subwallet_event WHERE event_id NOT IN (SELECT DISTINCT event_id FROM subwallet)").run();
      db.prepare("DELETE FROM usage_events WHERE at_ms < ?").run(nowMs - 30 * DAY_MS);
      db.prepare("DELETE FROM rpc_daily_detail WHERE day < ?").run(utcDay(nowMs - 400 * DAY_MS));
      db.prepare("DELETE FROM rpc_usage WHERE day < ?").run(utcDay(nowMs - 400 * DAY_MS));
      db.prepare("DELETE FROM price WHERE at_ms < ?").run(nowMs - 7 * DAY_MS);
      db.prepare("DELETE FROM safe_episode_entry WHERE episode_id IN (SELECT id FROM safe_episode WHERE last_ms < ?)").run(keep);
      db.prepare("DELETE FROM safe_episode WHERE last_ms < ?").run(keep);
      // Withdrawals of an episode that is still live stay (its first date and total must not shrink while it runs).
      db.prepare(`DELETE FROM withdrawal WHERE at_ms < ? AND NOT EXISTS (SELECT 1 FROM safe_episode_entry e JOIN safe_episode s ON s.id=e.episode_id
        WHERE e.chain=withdrawal.chain AND e.tx=withdrawal.tx AND e.log_index=withdrawal.log_index AND s.status='open' AND s.last_ms >= ?)`).run(keep, keep);
      tx(() => {
        for (const table of ["batch_leg", "batch_flow", "batch_rebuild"]) {
          db.prepare(`DELETE FROM ${table} WHERE batch_id IN (SELECT id FROM batch WHERE start_ms < ?)`).run(keep);
        }
        db.prepare("DELETE FROM batch WHERE start_ms < ?").run(keep);
        db.exec(`DELETE FROM scan_discovery WHERE event_id NOT IN (SELECT id FROM batch)
          AND event_id NOT IN (SELECT id FROM safe_episode)`);
      });
      db.prepare("DELETE FROM safe_queue WHERE updated_ms < ? AND status IN ('done','not_safe')").run(keep);
      // A re-check (e.g. the daily one for a node without history) ends once every withdrawal it was queued for is gone.
      db.prepare(`DELETE FROM safe_queue WHERE status IN ('pending','inferred') AND NOT EXISTS (SELECT 1 FROM withdrawal w
        WHERE w.chain=safe_queue.chain AND w.to_addr=safe_queue.address AND w.block=safe_queue.block)`).run();
    },
    close() { db.close(); },
  };
}

export type ScanStore = ReturnType<typeof openScanStore>;
