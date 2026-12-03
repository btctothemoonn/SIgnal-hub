import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { LIQUIDATION_ROLLUP_GRACE_MS, initializeLiquidationHourly, readRecentLiquidations, rollupLiquidationHours } from "./market-liquidation-hourly.ts";

const M = 60_000, H = 60 * M;
const h0 = Date.parse("2026-12-03T00:00:00Z");
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE market_liquidation_minutes (minute_at INTEGER NOT NULL, symbol TEXT NOT NULL, short_notional_usdt REAL NOT NULL,
  long_notional_usdt REAL NOT NULL, short_snapshots INTEGER NOT NULL, long_snapshots INTEGER NOT NULL, PRIMARY KEY (minute_at, symbol))`);
initializeLiquidationHourly(db);
const minute = (at, symbol, longUsdt, shortUsdt) => db.prepare("INSERT INTO market_liquidation_minutes VALUES (?,?,?,?,?,?)")
  .run(at, symbol, shortUsdt, longUsdt, shortUsdt ? 1 : 0, longUsdt ? 1 : 0);
const cover = (from, minutes) => { for (let k = 0; k < minutes; k++) db.prepare("INSERT OR IGNORE INTO market_liquidation_coverage VALUES (?)").run(from + k * M); };
const hourly = () => db.prepare("SELECT hour_ms, symbol, long_usdt, short_usdt, long_orders, short_orders FROM market_liquidation_hourly ORDER BY hour_ms, symbol").all().map(r => ({ ...r }));
const coverage = () => db.prepare("SELECT hour_ms, minutes FROM market_liquidation_hour_coverage ORDER BY hour_ms").all().map(r => ({ ...r }));

assert.equal(rollupLiquidationHours(db, h0 + 5 * H), 0, "nothing stored yet");

// Hour 0: two symbols over a few minutes, the stream connected for 50 minutes. Hour 1: one order. Hour 2 still running.
minute(h0 + 3 * M, "AUSDT", 1000.4, 0);
minute(h0 + 4 * M, "AUSDT", 500, 250);
minute(h0 + 30 * M, "BUSDT", 0, 80);
minute(h0 + H + 10 * M, "AUSDT", 70, 0);
minute(h0 + 2 * H + M, "AUSDT", 999, 0);
cover(h0, 50);
cover(h0 + H, 60);
cover(h0 + 2 * H, 30);

// Just after hour 1 ends, the grace period keeps it open.
assert.equal(rollupLiquidationHours(db, h0 + 2 * H + LIQUIDATION_ROLLUP_GRACE_MS - 1), 1);
assert.deepEqual(hourly(), [
  { hour_ms: h0, symbol: "AUSDT", long_usdt: 1500, short_usdt: 250, long_orders: 2, short_orders: 1 },
  { hour_ms: h0, symbol: "BUSDT", long_usdt: 0, short_usdt: 80, long_orders: 0, short_orders: 1 },
]);
assert.equal(rollupLiquidationHours(db, h0 + 2 * H + LIQUIDATION_ROLLUP_GRACE_MS), 1);
assert.equal(rollupLiquidationHours(db, h0 + 2 * H + 30 * M), 0, "each hour is rolled up once");
assert.deepEqual(coverage(), [{ hour_ms: h0, minutes: 50 }, { hour_ms: h0 + H, minutes: 60 }]);
assert.equal(hourly().filter(row => row.hour_ms === h0 + 2 * H).length, 0, "the running hour waits");

// The minutes can now be pruned without losing the hourly copy; later hours continue after the last one.
db.exec("DELETE FROM market_liquidation_minutes WHERE minute_at < " + (h0 + 2 * H));
assert.equal(rollupLiquidationHours(db, h0 + 4 * H + LIQUIDATION_ROLLUP_GRACE_MS), 2);
assert.deepEqual(coverage().map(row => row.hour_ms), [h0, h0 + H, h0 + 2 * H, h0 + 3 * H]);
assert.equal(hourly().length, 4);
// A long backlog is capped per call.
assert.equal(rollupLiquidationHours(db, h0 + 40 * H, 5), 5);

// Last 60 whole minutes: null while the stream has gaps, otherwise sums with zeros for quiet symbols.
const t = h0 + 10 * H;
cover(t - H, 40);
assert.equal(readRecentLiquidations(db, ["AUSDT", "CUSDT"], t + 5_000), null, "40 of 60 minutes covered");
cover(t - H, 60);
minute(t - 10 * M, "AUSDT", 300, 0);
minute(t - 5 * M, "AUSDT", 0, 40);
minute(t - H - M, "AUSDT", 9999, 0);
minute(t, "AUSDT", 8888, 0);
assert.deepEqual(readRecentLiquidations(db, ["AUSDT", "CUSDT"], t + 5_000),
  { AUSDT: { longUsdt: 300, shortUsdt: 40 }, CUSDT: { longUsdt: 0, shortUsdt: 0 } }, "the current minute and older ones are outside the window");
assert.deepEqual(readRecentLiquidations(db, [], t + 5_000), {});

console.log("ok - liquidation minutes roll up into a long-term hourly table and the last hour reads per symbol");
