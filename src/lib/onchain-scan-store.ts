// Local SQLite for the independent on-chain scanner (Orca compute node only). Holds the per-chain cursors, the raw
// Transfer logs (7 days), the event tables (exchange withdrawals, batch distributions and their legs, Safe signer
// sets per event block, per-token Safe balances), the sub-wallet tracking state, the 90-day address profiles and the
// RPC usage log. Nothing here is read by the HK VPS: results reach it only through the signed push.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { scanDataDir, SCAN_RULES } from "./onchain-scan-config.ts";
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

export type Cursor = { block: number; hash: string | null; atMs: number | null; updatedMs: number };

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

export const DAY_MS = 24 * 3600_000;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function openScanStore(path?: string, env: EnvLike = process.env) {
  const file = path ?? (env.ONCHAIN_SCAN_DB?.trim() || join(scanDataDir(env), "onchain-scan.sqlite"));
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS scan_cursor (chain TEXT PRIMARY KEY, block INTEGER NOT NULL, hash TEXT, at_ms INTEGER, updated_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS transfer_log (
      chain TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, contract TEXT NOT NULL, block INTEGER NOT NULL,
      block_hash TEXT NOT NULL, tx_index INTEGER NOT NULL, at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL, decimals INTEGER NOT NULL,
      from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, raw TEXT NOT NULL, amount REAL NOT NULL,
      PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS transfer_log_contract ON transfer_log(chain, contract, block, log_index);
    CREATE INDEX IF NOT EXISTS transfer_log_from ON transfer_log(chain, contract, from_addr, block);
    CREATE INDEX IF NOT EXISTS transfer_log_time ON transfer_log(at_ms);
    CREATE TABLE IF NOT EXISTS rpc_usage (day TEXT NOT NULL, chain TEXT NOT NULL, method TEXT NOT NULL, calls INTEGER NOT NULL,
      cu INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, chain, method));
    CREATE TABLE IF NOT EXISTS usage_events (at_ms INTEGER NOT NULL, chain TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_events_time ON usage_events(at_ms);
    CREATE TABLE IF NOT EXISTS withdrawal (chain TEXT NOT NULL, contract TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL,
      block INTEGER NOT NULL, block_hash TEXT NOT NULL, tx_index INTEGER NOT NULL, at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL,
      exchange TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, amount REAL NOT NULL, raw TEXT NOT NULL, decimals INTEGER NOT NULL,
      PRIMARY KEY (chain, tx, log_index)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS withdrawal_time ON withdrawal(chain, contract, at_ms);
    CREATE INDEX IF NOT EXISTS withdrawal_to ON withdrawal(chain, contract, to_addr, block);
    CREATE TABLE IF NOT EXISTS addr_kind (chain TEXT NOT NULL, address TEXT NOT NULL, is_contract INTEGER NOT NULL, checked_ms INTEGER NOT NULL,
      PRIMARY KEY (chain, address)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS safe_queue (chain TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_ms INTEGER NOT NULL, PRIMARY KEY (chain, address, block)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS safe_signers (chain TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, threshold INTEGER NOT NULL,
      owners TEXT NOT NULL, owner_key TEXT NOT NULL, source TEXT NOT NULL, observed_ms INTEGER NOT NULL,
      PRIMARY KEY (chain, address, block)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS safe_balance (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL,
      raw TEXT NOT NULL, amount REAL NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (chain, contract, address)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS batch (id TEXT PRIMARY KEY, chain TEXT NOT NULL, contract TEXT NOT NULL, source TEXT NOT NULL,
      origin_tx TEXT, origin_log INTEGER, origin_block INTEGER, origin_exchange TEXT, origin_amount REAL,
      start_block INTEGER NOT NULL, start_log INTEGER NOT NULL, start_ms INTEGER NOT NULL, opened_ms INTEGER NOT NULL,
      status TEXT NOT NULL, summary TEXT, updated_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS batch_source ON batch(chain, contract, source);
    CREATE TABLE IF NOT EXISTS batch_leg (batch_id TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, block INTEGER NOT NULL,
      at_ms INTEGER NOT NULL, at_exact INTEGER NOT NULL, to_addr TEXT NOT NULL, amount REAL NOT NULL, raw TEXT NOT NULL,
      PRIMARY KEY (batch_id, tx, log_index)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS subwallet (event_id TEXT NOT NULL, chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL,
      since_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL, native_wei TEXT, token_raw TEXT, first_native_wei TEXT,
      gas_seen_ms INTEGER, checked_ms INTEGER, PRIMARY KEY (event_id, address));
    CREATE TABLE IF NOT EXISTS subwallet_event (event_id TEXT PRIMARY KEY, chain TEXT NOT NULL, contract TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0, last_run_ms INTEGER, stopped TEXT);
    CREATE TABLE IF NOT EXISTS focus_addr (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, reason TEXT NOT NULL,
      label TEXT, since_ms INTEGER NOT NULL, last_active_ms INTEGER, prev_active_ms INTEGER, PRIMARY KEY (chain, contract, address));
    CREATE TABLE IF NOT EXISTS profile_daily (chain TEXT NOT NULL, contract TEXT NOT NULL, address TEXT NOT NULL, day TEXT NOT NULL,
      in_amt REAL NOT NULL DEFAULT 0, out_amt REAL NOT NULL DEFAULT 0, in_n INTEGER NOT NULL DEFAULT 0, out_n INTEGER NOT NULL DEFAULT 0,
      cex_in REAL NOT NULL DEFAULT 0, cex_out REAL NOT NULL DEFAULT 0, PRIMARY KEY (chain, contract, address, day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS price (coin TEXT NOT NULL, at_ms INTEGER NOT NULL, usd REAL NOT NULL, change24h REAL, PRIMARY KEY (coin, at_ms));
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);

  const insertLog = db.prepare(`INSERT OR IGNORE INTO transfer_log (chain, tx, log_index, contract, block, block_hash, tx_index, at_ms,
    at_exact, decimals, from_addr, to_addr, raw, amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const setCursor = db.prepare("INSERT OR REPLACE INTO scan_cursor (chain, block, hash, at_ms, updated_ms) VALUES (?,?,?,?,?)");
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

  return {
    db,
    path: file,
    meta,
    setMeta,
    cursor(chain: ProbeChain): Cursor | null {
      const r = db.prepare("SELECT * FROM scan_cursor WHERE chain=?").get(chain) as Record<string, unknown> | undefined;
      return r ? { block: Number(r.block), hash: (r.hash as string | null) ?? null, atMs: r.at_ms === null ? null : Number(r.at_ms), updatedMs: Number(r.updated_ms) } : null;
    },
    /**
     * Store one span's logs and move the cursor past it in a single transaction. A crash before COMMIT leaves both
     * unchanged (the span is read again); logs are keyed by (chain, tx, log index), so a re-read never duplicates.
     */
    commitSpan(chain: ProbeChain, logs: readonly StoredLog[], cursor: Omit<Cursor, "updatedMs">, nowMs: number) {
      db.exec("BEGIN IMMEDIATE");
      try {
        let added = 0;
        for (const l of logs) {
          const r = insertLog.run(l.chain, l.tx, l.logIndex, l.contract, l.blockNumber, l.blockHash, l.transactionIndex, l.atMs,
            l.atExact ? 1 : 0, l.decimals, l.from, l.to, l.rawAmount, l.amount);
          added += Number(r.changes);
        }
        setCursor.run(chain, cursor.block, cursor.hash, cursor.atMs, nowMs);
        db.exec("COMMIT");
        return added;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    /** Logs of one contract from `fromMs` on, in chain order. */
    logs(chain: ProbeChain, contract: string, fromMs: number, toMs = Number.MAX_SAFE_INTEGER): StoredLog[] {
      return (db.prepare("SELECT * FROM transfer_log WHERE chain=? AND contract=? AND at_ms>=? AND at_ms<=? ORDER BY block, log_index")
        .all(chain, contract, fromMs, toMs) as Record<string, unknown>[]).map(toLog);
    },
    /** Outgoing logs of the given senders after a block (sub-wallet secondary transfers; no RPC). */
    logsFrom(chain: ProbeChain, contract: string, senders: readonly string[], afterBlock: number): StoredLog[] {
      if (!senders.length) return [];
      const out: StoredLog[] = [];
      const q = db.prepare(`SELECT * FROM transfer_log WHERE chain=? AND contract=? AND block>? AND from_addr IN (SELECT value FROM json_each(?))
        ORDER BY block, log_index`);
      for (let i = 0; i < senders.length; i += 500) {
        out.push(...(q.all(chain, contract, afterBlock, JSON.stringify(senders.slice(i, i + 500))) as Record<string, unknown>[]).map(toLog));
      }
      return out;
    },
    logCount(chain?: ProbeChain) {
      const r = (chain ? db.prepare("SELECT COUNT(*) AS n FROM transfer_log WHERE chain=?").get(chain) : db.prepare("SELECT COUNT(*) AS n FROM transfer_log").get()) as { n: number };
      return Number(r.n);
    },
    // ── sub-wallets ────────────────────────────────────────────────────────────────────────────────────────────────
    trackSubwallets(eventId: string, chain: ProbeChain, contract: string, addresses: readonly string[], sinceMs: number, untilMs: number) {
      db.prepare("INSERT OR IGNORE INTO subwallet_event (event_id, chain, contract) VALUES (?,?,?)").run(eventId, chain, contract);
      const ins = db.prepare("INSERT OR IGNORE INTO subwallet (event_id, chain, contract, address, since_ms, until_ms) VALUES (?,?,?,?,?,?)");
      let added = 0;
      for (const a of addresses) added += Number(ins.run(eventId, chain, contract, a.toLowerCase(), sinceMs, untilMs).changes);
      return added;
    },
    subwallets(eventId: string): SubwalletRow[] {
      return (db.prepare("SELECT * FROM subwallet WHERE event_id=? ORDER BY address").all(eventId) as Record<string, unknown>[]).map(toSub);
    },
    subwalletEvents(): { eventId: string; chain: ProbeChain; contract: string; calls: number; lastRunMs: number | null; stopped: string | null }[] {
      return (db.prepare("SELECT * FROM subwallet_event ORDER BY event_id").all() as Record<string, unknown>[]).map((r) => ({
        eventId: String(r.event_id), chain: r.chain as ProbeChain, contract: String(r.contract), calls: Number(r.calls),
        lastRunMs: r.last_run_ms === null ? null : Number(r.last_run_ms), stopped: (r.stopped as string | null) ?? null,
      }));
    },
    saveBalances(eventId: string, rows: readonly { address: string; nativeWei: string; tokenRaw: string }[], nowMs: number) {
      const up = db.prepare(`UPDATE subwallet SET native_wei=?, token_raw=?, checked_ms=?,
        first_native_wei=COALESCE(first_native_wei, ?),
        gas_seen_ms=CASE WHEN gas_seen_ms IS NULL AND first_native_wei IS NOT NULL AND CAST(? AS INTEGER) > CAST(first_native_wei AS INTEGER) THEN ? ELSE gas_seen_ms END
        WHERE event_id=? AND address=?`);
      db.exec("BEGIN");
      try {
        for (const r of rows) up.run(r.nativeWei, r.tokenRaw, nowMs, r.nativeWei, r.nativeWei, nowMs, eventId, r.address);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    noteSubwalletRun(eventId: string, calls: number, nowMs: number, stopped: string | null = null) {
      db.prepare("UPDATE subwallet_event SET calls=calls+?, last_run_ms=?, stopped=COALESCE(stopped, ?) WHERE event_id=?").run(calls, nowMs, stopped, eventId);
    },
    // ── 90-day profiles ────────────────────────────────────────────────────────────────────────────────────────────
    focus(chain: ProbeChain, contract: string, address: string, reason: string, label: string | null, nowMs: number) {
      db.prepare(`INSERT INTO focus_addr (chain, contract, address, reason, label, since_ms) VALUES (?,?,?,?,?,?)
        ON CONFLICT (chain, contract, address) DO UPDATE SET label=COALESCE(excluded.label, focus_addr.label),
        reason=CASE WHEN instr(focus_addr.reason, excluded.reason) > 0 THEN focus_addr.reason ELSE focus_addr.reason || ',' || excluded.reason END`)
        .run(chain, contract, address.toLowerCase(), reason, label, nowMs);
    },
    focusList(chain: ProbeChain, contract: string) {
      return (db.prepare("SELECT * FROM focus_addr WHERE chain=? AND contract=? ORDER BY since_ms").all(chain, contract) as Record<string, unknown>[]).map((r) => ({
        address: String(r.address), reason: String(r.reason), label: (r.label as string | null) ?? null, sinceMs: Number(r.since_ms),
        lastActiveMs: r.last_active_ms === null ? null : Number(r.last_active_ms), prevActiveMs: r.prev_active_ms === null ? null : Number(r.prev_active_ms),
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
    priceSeries(coin: string, fromMs: number): [number, number][] {
      return (db.prepare("SELECT at_ms, usd FROM price WHERE coin=? AND at_ms>=? ORDER BY at_ms").all(coin, fromMs) as { at_ms: number; usd: number }[])
        .map((r) => [Number(r.at_ms), Number(r.usd)]);
    },
    /** Retention: logs 7 days; profiles, withdrawals and batches 90 days; sub-wallet rows 7 days after tracking; usage events 30 days. */
    prune(nowMs: number) {
      db.prepare("DELETE FROM transfer_log WHERE at_ms < ?").run(nowMs - SCAN_RULES.logRetentionMs);
      db.prepare("DELETE FROM profile_daily WHERE day < ?").run(utcDay(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS));
      db.prepare("DELETE FROM focus_addr WHERE COALESCE(last_active_ms, since_ms) < ?").run(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS);
      db.prepare("DELETE FROM subwallet WHERE until_ms < ?").run(nowMs - 7 * DAY_MS);
      db.prepare("DELETE FROM subwallet_event WHERE event_id NOT IN (SELECT DISTINCT event_id FROM subwallet)").run();
      db.prepare("DELETE FROM usage_events WHERE at_ms < ?").run(nowMs - 30 * DAY_MS);
      db.prepare("DELETE FROM rpc_usage WHERE day < ?").run(utcDay(nowMs - 90 * DAY_MS));
      db.prepare("DELETE FROM price WHERE at_ms < ?").run(nowMs - 7 * DAY_MS);
      db.prepare("DELETE FROM withdrawal WHERE at_ms < ?").run(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS);
      db.prepare("DELETE FROM batch_leg WHERE batch_id IN (SELECT id FROM batch WHERE start_ms < ?)").run(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS);
      db.prepare("DELETE FROM batch WHERE start_ms < ?").run(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS);
      db.prepare("DELETE FROM safe_queue WHERE updated_ms < ? AND status <> 'pending'").run(nowMs - SCAN_RULES.profileRetentionDays * DAY_MS);
    },
    close() { db.close(); },
  };
}

export type ScanStore = ReturnType<typeof openScanStore>;
