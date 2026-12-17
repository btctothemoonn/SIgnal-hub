import { captureArchiveChanges } from "./backtest-archive.ts";
// SQLite for the watched coin: its own file, so the coin page never contends with the signals database.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EnvLike } from "./important-push-types.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import type { HourFlow, Transfer, TransferKind } from "./watch-coin-flows.ts";

export function watchCoinDbPath(env: EnvLike = process.env) {
  return env.WATCH_COIN_DB?.trim() || getRuntimeDataPath(env, "market-alerts", "watch-coin.sqlite");
}

export type StoredTransfer = Transfer & { kind: TransferKind; usd: number | null; viaExchange: string | null };

/** One 5-minute sample of the market and the key balances. */
export type WatchPoint = {
  atMs: number;
  price: number | null;
  oiUsd: number | null;
  funding: number | null;
  globalLongShort: number | null;
  topLongShort: number | null;
  takerBuySell: number | null;
  premiumPct: number | null;
  vestingBalance: number | null;
};

type Row = Record<string, unknown>;
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const parse = <T>(value: unknown): T | null => {
  try { return typeof value === "string" ? (JSON.parse(value) as T) : null; } catch { return null; }
};

export function openWatchCoinStore(path = watchCoinDbPath()) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS wc_cursor (coin TEXT PRIMARY KEY, block INTEGER NOT NULL, at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wc_transfers (
      coin TEXT NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL,
      block INTEGER NOT NULL, at_ms INTEGER NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
      amount REAL NOT NULL, usd REAL, kind TEXT NOT NULL, via_exchange TEXT,
      PRIMARY KEY(coin, tx, log_index)
    );
    CREATE INDEX IF NOT EXISTS idx_wc_transfers_time ON wc_transfers(coin, at_ms);
    CREATE INDEX IF NOT EXISTS idx_wc_transfers_to ON wc_transfers(coin, to_addr, at_ms);
    CREATE TABLE IF NOT EXISTS wc_flow_hourly (
      coin TEXT NOT NULL, hour_ms INTEGER NOT NULL,
      ex_in REAL NOT NULL, ex_out REAL NOT NULL, dex_buy REAL NOT NULL, dex_sell REAL NOT NULL, transfers INTEGER NOT NULL,
      PRIMARY KEY(coin, hour_ms)
    );
    -- Coverage of the hourly totals: the free node keeps ~1.5 days of logs, so a long outage leaves real gaps.
    CREATE TABLE IF NOT EXISTS wc_gaps (coin TEXT NOT NULL, from_block INTEGER NOT NULL, to_block INTEGER NOT NULL, at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wc_points (
      coin TEXT NOT NULL, at_ms INTEGER NOT NULL, price REAL, oi_usd REAL, funding REAL,
      global_ls REAL, top_ls REAL, taker REAL, premium_pct REAL, vesting_balance REAL,
      PRIMARY KEY(coin, at_ms)
    );
    CREATE TABLE IF NOT EXISTS wc_snapshot (
      coin TEXT NOT NULL, key TEXT NOT NULL, json TEXT, ok_at INTEGER, tried_at INTEGER NOT NULL, error TEXT,
      PRIMARY KEY(coin, key)
    );
    CREATE TABLE IF NOT EXISTS wc_address_probe (
      address TEXT PRIMARY KEY, nonce INTEGER NOT NULL, is_contract INTEGER NOT NULL, checked_at INTEGER NOT NULL
    );
    -- Balance history of the tracked wallets (top holders + known addresses), one row per change.
    CREATE TABLE IF NOT EXISTS wc_balances (
      coin TEXT NOT NULL, address TEXT NOT NULL, at_ms INTEGER NOT NULL, balance REAL NOT NULL,
      PRIMARY KEY(coin, address, at_ms)
    );
    -- Archive backfill, newest first: blocks [floor_block, next_block] are still to do; until_block is where live began.
    CREATE TABLE IF NOT EXISTS wc_history (
      coin TEXT PRIMARY KEY, next_block INTEGER NOT NULL, floor_block INTEGER NOT NULL, until_block INTEGER NOT NULL,
      started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, covered_from_ms INTEGER,
      history_days INTEGER
    );
    -- Exchange hot-wallet balances each cycle: { address: tokens } plus their total.
    CREATE TABLE IF NOT EXISTS wc_reserves (
      coin TEXT NOT NULL, at_ms INTEGER NOT NULL, total REAL NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(coin, at_ms)
    );
    CREATE TABLE IF NOT EXISTS wc_events (
      coin TEXT NOT NULL, at_ms INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(coin, kind, key)
    );
  `);

  // Databases created before history_days existed.
  try { db.exec("ALTER TABLE wc_history ADD COLUMN history_days INTEGER"); } catch { /* already there */ }

  function transaction<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try { const value = fn(); db.exec("COMMIT;"); return value; } catch (error) { db.exec("ROLLBACK;"); throw error; }
  }

  captureArchiveChanges(db, ["wc_points", "wc_reserves", "wc_transfers", "wc_flow_hourly"]);
  const insertTransfer = db.prepare(`INSERT OR IGNORE INTO wc_transfers
    (coin, tx, log_index, block, at_ms, from_addr, to_addr, amount, usd, kind, via_exchange) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const upsertFlow = db.prepare(`INSERT INTO wc_flow_hourly (coin, hour_ms, ex_in, ex_out, dex_buy, dex_sell, transfers)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(coin, hour_ms) DO UPDATE SET
      ex_in = ex_in + excluded.ex_in, ex_out = ex_out + excluded.ex_out, dex_buy = dex_buy + excluded.dex_buy,
      dex_sell = dex_sell + excluded.dex_sell, transfers = transfers + excluded.transfers`);

  const rowToTransfer = (row: Row): StoredTransfer => ({
    block: Number(row.block), txHash: String(row.tx), logIndex: Number(row.log_index), atMs: Number(row.at_ms),
    from: String(row.from_addr), to: String(row.to_addr), amount: Number(row.amount), usd: num(row.usd),
    kind: String(row.kind) as TransferKind, viaExchange: row.via_exchange ? String(row.via_exchange) : null,
  });

  return {
    close: () => db.close(),
    transaction,
    readCursor(coin: string) {
      const row = db.prepare("SELECT block, at_ms FROM wc_cursor WHERE coin = ?").get(coin) as Row | undefined;
      return row ? { block: Number(row.block), atMs: Number(row.at_ms) } : null;
    },
    /** One batch of blocks: the large transfers, the hourly totals and the cursor move together or not at all. */
    commitBlocks(coin: string, input: { toBlock: number; nowMs: number; large: StoredTransfer[]; flows: HourFlow[]; gap?: { from: number; to: number } }) {
      transaction(() => {
        for (const t of input.large) {
          insertTransfer.run(coin, t.txHash, t.logIndex, t.block, t.atMs, t.from, t.to, t.amount, t.usd, t.kind, t.viaExchange);
        }
        for (const f of input.flows) upsertFlow.run(coin, f.hourMs, f.exIn, f.exOut, f.dexBuy, f.dexSell, f.transfers);
        if (input.gap) db.prepare("INSERT INTO wc_gaps VALUES (?,?,?,?)").run(coin, input.gap.from, input.gap.to, input.nowMs);
        db.prepare(`INSERT INTO wc_cursor (coin, block, at_ms) VALUES (?,?,?)
          ON CONFLICT(coin) DO UPDATE SET block = excluded.block, at_ms = excluded.at_ms`).run(coin, input.toBlock, input.nowMs);
      });
    },
    writeReserves(coin: string, atMs: number, balances: Record<string, number>) {
      const total = Object.values(balances).reduce((sum, value) => sum + value, 0);
      db.prepare("INSERT OR REPLACE INTO wc_reserves VALUES (?,?,?,?)").run(coin, atMs, total, JSON.stringify(balances));
    },
    /** The latest reserves row at or before `atMs`. */
    reservesAt(coin: string, atMs: number) {
      const row = db.prepare("SELECT * FROM wc_reserves WHERE coin = ? AND at_ms <= ? ORDER BY at_ms DESC LIMIT 1").get(coin, atMs) as Row | undefined;
      return row ? { atMs: Number(row.at_ms), total: Number(row.total), balances: parse<Record<string, number>>(row.json) ?? {} } : null;
    },
    listReserves(coin: string, sinceMs: number) {
      return (db.prepare("SELECT at_ms, total FROM wc_reserves WHERE coin = ? AND at_ms >= ? ORDER BY at_ms").all(coin, sinceMs) as Row[])
        .map(row => ({ atMs: Number(row.at_ms), total: Number(row.total) }));
    },
    readHistory(coin: string) {
      const row = db.prepare("SELECT * FROM wc_history WHERE coin = ?").get(coin) as Row | undefined;
      return row ? {
        nextBlock: Number(row.next_block), floorBlock: Number(row.floor_block), untilBlock: Number(row.until_block),
        startedAt: Number(row.started_at), updatedAt: Number(row.updated_at), doneAt: num(row.done_at), coveredFromMs: num(row.covered_from_ms),
        days: num(row.history_days),
      } : null;
    },
    /**
     * Starts the archive backfill of [floorBlock, untilBlock]. Everything stored so far came from those blocks, so the
     * hourly totals and gap records are cleared and rebuilt by the backfill; adding them up again would double count.
     * Stored transfers stay (inserts are idempotent and keep their deposit-address marks).
     */
    startHistory(coin: string, input: { floorBlock: number; untilBlock: number; nowMs: number; days: number }) {
      transaction(() => {
        db.prepare("DELETE FROM wc_flow_hourly WHERE coin = ?").run(coin);
        db.prepare("DELETE FROM wc_gaps WHERE coin = ?").run(coin);
        db.prepare(`INSERT OR REPLACE INTO wc_history (coin, next_block, floor_block, until_block, started_at, updated_at, history_days)
          VALUES (?,?,?,?,?,?,?)`).run(coin, input.untilBlock, input.floorBlock, input.untilBlock, input.nowMs, input.nowMs, input.days);
      });
    },
    /** A longer window: lower the floor and resume below where the backfill stopped (next_block is kept). */
    extendHistory(coin: string, input: { floorBlock: number; days: number; nowMs: number }) {
      db.prepare("UPDATE wc_history SET floor_block = ?, history_days = ?, done_at = NULL, updated_at = ? WHERE coin = ?")
        .run(input.floorBlock, input.days, input.nowMs, coin);
    },
    /** Transfers found by the key-address scan, older than the backfill window: stored, but not in the hourly totals. */
    insertTransfers(coin: string, transfers: StoredTransfer[]) {
      transaction(() => {
        for (const t of transfers) insertTransfer.run(coin, t.txHash, t.logIndex, t.block, t.atMs, t.from, t.to, t.amount, t.usd, t.kind, t.viaExchange);
      });
    },
    /** One backfilled batch [fromBlock, toBlock]: transfers, hourly totals and the history cursor move together. */
    commitHistory(coin: string, input: { fromBlock: number; nowMs: number; large: StoredTransfer[]; flows: HourFlow[]; coveredFromMs: number | null }) {
      transaction(() => {
        for (const t of input.large) {
          insertTransfer.run(coin, t.txHash, t.logIndex, t.block, t.atMs, t.from, t.to, t.amount, t.usd, t.kind, t.viaExchange);
        }
        for (const f of input.flows) upsertFlow.run(coin, f.hourMs, f.exIn, f.exOut, f.dexBuy, f.dexSell, f.transfers);
        db.prepare(`UPDATE wc_history SET next_block = ?, updated_at = ?,
            covered_from_ms = COALESCE(?, covered_from_ms),
            done_at = CASE WHEN ? < floor_block THEN ? ELSE NULL END
          WHERE coin = ?`).run(input.fromBlock - 1, input.nowMs, input.coveredFromMs, input.fromBlock - 1, input.nowMs, coin);
      });
    },
    /** The exchange-bound transfer `address` made within the window, if any: a deposit address sweeping later. */
    sweptFrom(coin: string, address: string, fromMs: number, toMs: number) {
      const row = db.prepare(`SELECT to_addr FROM wc_transfers WHERE coin = ? AND from_addr = ? AND kind = 'deposit'
        AND at_ms >= ? AND at_ms <= ? ORDER BY at_ms LIMIT 1`).get(coin, address, fromMs, toMs) as Row | undefined;
      return row ? String(row.to_addr) : null;
    },
    /** Latest transfers of the given kinds, newest first: worth `minUsd`, or unpriced (before any pool) but `minTokens`. */
    transfersOfKinds(coin: string, kinds: readonly TransferKind[], minUsd: number, minTokens: number, limit: number) {
      const marks = kinds.map(() => "?").join(",");
      return (db.prepare(`SELECT * FROM wc_transfers WHERE coin = ? AND kind IN (${marks})
        AND (COALESCE(usd, 0) >= ? OR (usd IS NULL AND amount >= ?))
        ORDER BY at_ms DESC LIMIT ?`).all(coin, ...kinds, minUsd, minTokens, limit) as Row[]).map(rowToTransfer);
    },
    /** Largest transfers of the given kinds since `sinceMs`. */
    topTransfers(coin: string, kinds: readonly TransferKind[], sinceMs: number, limit: number) {
      const marks = kinds.map(() => "?").join(",");
      return (db.prepare(`SELECT * FROM wc_transfers WHERE coin = ? AND kind IN (${marks}) AND at_ms >= ? ORDER BY COALESCE(usd, 0) DESC LIMIT ?`)
        .all(coin, ...kinds, sinceMs, limit) as Row[]).map(rowToTransfer);
    },
    /** Large transfers into `address` since `sinceMs` that are not yet attributed to an exchange. */
    unattributedInto(coin: string, address: string, sinceMs: number) {
      return (db.prepare(`SELECT * FROM wc_transfers WHERE coin = ? AND to_addr = ? AND at_ms >= ? AND kind = 'transfer'`)
        .all(coin, address, sinceMs) as Row[]).map(rowToTransfer);
    },
    markDepositVia(coin: string, txHash: string, logIndex: number, exchange: string) {
      db.prepare("UPDATE wc_transfers SET kind = 'deposit_via', via_exchange = ? WHERE coin = ? AND tx = ? AND log_index = ?")
        .run(exchange, coin, txHash, logIndex);
    },
    listTransfers(coin: string, sinceMs: number, minUsd: number, limit = 200) {
      return (db.prepare(`SELECT * FROM wc_transfers WHERE coin = ? AND at_ms >= ? AND COALESCE(usd, 0) >= ?
        ORDER BY at_ms DESC, log_index DESC LIMIT ?`).all(coin, sinceMs, minUsd, limit) as Row[]).map(rowToTransfer);
    },
    listFlows(coin: string, sinceMs: number): HourFlow[] {
      return (db.prepare("SELECT * FROM wc_flow_hourly WHERE coin = ? AND hour_ms >= ? ORDER BY hour_ms").all(coin, sinceMs) as Row[])
        .map(row => ({
          hourMs: Number(row.hour_ms), exIn: Number(row.ex_in), exOut: Number(row.ex_out),
          dexBuy: Number(row.dex_buy), dexSell: Number(row.dex_sell), transfers: Number(row.transfers),
        }));
    },
    listGaps(coin: string, sinceMs: number) {
      return (db.prepare("SELECT * FROM wc_gaps WHERE coin = ? AND at_ms >= ? ORDER BY at_ms DESC").all(coin, sinceMs) as Row[])
        .map(row => ({ fromBlock: Number(row.from_block), toBlock: Number(row.to_block), atMs: Number(row.at_ms) }));
    },
    writePoint(coin: string, point: WatchPoint) {
      db.prepare(`INSERT OR REPLACE INTO wc_points VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        coin, point.atMs, point.price, point.oiUsd, point.funding, point.globalLongShort, point.topLongShort,
        point.takerBuySell, point.premiumPct, point.vestingBalance,
      );
    },
    listPoints(coin: string, sinceMs: number): WatchPoint[] {
      return (db.prepare("SELECT * FROM wc_points WHERE coin = ? AND at_ms >= ? ORDER BY at_ms").all(coin, sinceMs) as Row[])
        .map(row => ({
          atMs: Number(row.at_ms), price: num(row.price), oiUsd: num(row.oi_usd), funding: num(row.funding),
          globalLongShort: num(row.global_ls), topLongShort: num(row.top_ls), takerBuySell: num(row.taker),
          premiumPct: num(row.premium_pct), vestingBalance: num(row.vesting_balance),
        }));
    },
    readSnapshot<T>(coin: string, key: string) {
      const row = db.prepare("SELECT * FROM wc_snapshot WHERE coin = ? AND key = ?").get(coin, key) as Row | undefined;
      if (!row) return null;
      return { value: parse<T>(row.json), okAt: num(row.ok_at), triedAt: Number(row.tried_at), error: row.error ? String(row.error) : null };
    },
    writeSnapshot(coin: string, key: string, value: unknown, nowMs: number) {
      db.prepare(`INSERT INTO wc_snapshot (coin, key, json, ok_at, tried_at, error) VALUES (?,?,?,?,?,NULL)
        ON CONFLICT(coin, key) DO UPDATE SET json = excluded.json, ok_at = excluded.ok_at, tried_at = excluded.tried_at, error = NULL`)
        .run(coin, key, JSON.stringify(value), nowMs, nowMs);
    },
    markSnapshotError(coin: string, key: string, error: string, nowMs: number) {
      db.prepare(`INSERT INTO wc_snapshot (coin, key, json, ok_at, tried_at, error) VALUES (?,?,NULL,NULL,?,?)
        ON CONFLICT(coin, key) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`).run(coin, key, nowMs, error);
    },
    readProbe(address: string) {
      const row = db.prepare("SELECT * FROM wc_address_probe WHERE address = ?").get(address) as Row | undefined;
      return row ? { nonce: Number(row.nonce), isContract: Number(row.is_contract) === 1, checkedAt: Number(row.checked_at) } : null;
    },
    writeProbe(address: string, probe: { nonce: number; isContract: boolean }, nowMs: number) {
      db.prepare("INSERT OR REPLACE INTO wc_address_probe VALUES (?,?,?,?)").run(address, probe.nonce, probe.isContract ? 1 : 0, nowMs);
    },
    allProbes() {
      return (db.prepare("SELECT * FROM wc_address_probe").all() as Row[])
        .map(row => ({ address: String(row.address), nonce: Number(row.nonce), isContract: Number(row.is_contract) === 1 }));
    },
    /** Records a balance only when it changed, so the table is a change log. Returns the previous balance. */
    recordBalance(coin: string, address: string, balance: number, nowMs: number) {
      const last = db.prepare("SELECT balance FROM wc_balances WHERE coin = ? AND address = ? ORDER BY at_ms DESC LIMIT 1")
        .get(coin, address) as Row | undefined;
      const previous = last ? Number(last.balance) : null;
      if (previous === null || Math.abs(previous - balance) >= 1) {
        db.prepare("INSERT OR REPLACE INTO wc_balances VALUES (?,?,?,?)").run(coin, address, nowMs, balance);
      }
      return previous;
    },
    /** Latest balance and the balance as of `sinceMs` (for the 24h change column). */
    balanceChange(coin: string, address: string, sinceMs: number) {
      const latest = db.prepare("SELECT balance, at_ms FROM wc_balances WHERE coin = ? AND address = ? ORDER BY at_ms DESC LIMIT 1")
        .get(coin, address) as Row | undefined;
      const before = db.prepare("SELECT balance FROM wc_balances WHERE coin = ? AND address = ? AND at_ms <= ? ORDER BY at_ms DESC LIMIT 1")
        .get(coin, address, sinceMs) as Row | undefined;
      const first = db.prepare("SELECT MIN(at_ms) AS first FROM wc_balances WHERE coin = ? AND address = ?").get(coin, address) as Row | undefined;
      return {
        balance: latest ? Number(latest.balance) : null,
        changedAt: latest ? Number(latest.at_ms) : null,
        before: before ? Number(before.balance) : null,
        trackedSince: first?.first == null ? null : Number(first.first),
      };
    },
    recordEvent(coin: string, event: { atMs: number; kind: string; key: string; detail: unknown }) {
      const result = db.prepare("INSERT OR IGNORE INTO wc_events VALUES (?,?,?,?,?)")
        .run(coin, event.atMs, event.kind, event.key, JSON.stringify(event.detail));
      return Number(result.changes) > 0;
    },
    listEvents(coin: string, sinceMs: number) {
      return (db.prepare("SELECT * FROM wc_events WHERE coin = ? AND at_ms >= ? ORDER BY at_ms DESC").all(coin, sinceMs) as Row[])
        .map(row => ({ atMs: Number(row.at_ms), kind: String(row.kind), key: String(row.key), detail: parse<Record<string, unknown>>(row.json) }));
    },
    prune(coin: string, nowMs: number) {
      // Points every 5 minutes: 90 days is ~26k rows. Transfers (≥ $20k) and hourly flows are small; kept three years
      // so the archive backfill back to the token's deployment stays.
      db.prepare("DELETE FROM wc_points WHERE coin = ? AND at_ms < ?").run(coin, nowMs - 90 * 86_400_000);
      db.prepare("DELETE FROM wc_reserves WHERE coin = ? AND at_ms < ?").run(coin, nowMs - 90 * 86_400_000);
      db.prepare("DELETE FROM wc_transfers WHERE coin = ? AND at_ms < ?").run(coin, nowMs - 3 * 365 * 86_400_000);
      db.prepare("DELETE FROM wc_flow_hourly WHERE coin = ? AND hour_ms < ?").run(coin, nowMs - 3 * 365 * 86_400_000);
    },
  };
}

export type WatchCoinStore = ReturnType<typeof openWatchCoinStore>;
