import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMarketAlertsStore } from "./market-alerts-store.ts";
import { pruneAlertsRetention } from "./market-alerts-retention.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  const path = join(dir, "alerts.sqlite");
  const store = openMarketAlertsStore(path);
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, db };
}

test("a 245-minute-old backfill survives the next hourly pull, then expires", (t) => {
  const { store, db } = fixture(t);
  const now = 1800000000000;
  const bar = { at: now - 245 * 60000, symbol: "BTCUSDT", open: 10, high: 11, low: 9,
    close: 10, quoteVolume: 100, observeVolume: true };
  store.recordCardMinutes([bar, { ...bar, at: bar.at - 60000 }], now);
  const count = () => db.prepare("SELECT count(*) n FROM market_card_minutes").get().n;
  assert.equal(count(), 1);
  store.pruneMarketAlertsRetention(now + 70 * 60000);
  assert.equal(count(), 1);
  store.pruneMarketAlertsRetention(now + 181 * 60000);
  assert.equal(count(), 0);
});

test("ticker revisions retain 10,12,10 even at the same timestamp and honour rollback", (t) => {
  const { store, db } = fixture(t);
  for (const price of [10, 12, 10, 10]) {
    store.upsertMarketTickers([{ symbol: "BTCUSDT", price, pct24h: 1, quoteVolume: 100,
      updatedAt: "2026-12-01T01:00:00.000Z" }]);
  }
  db.exec("BEGIN; UPDATE market_alert_tickers SET price=25; ROLLBACK");
  const changes = db.prepare("SELECT seq,at_ms,payload FROM archive_changes ORDER BY seq").all();
  assert.deepEqual(changes.map(c => JSON.parse(c.payload).price), [10, 12, 10]);
  assert.ok(changes.every(c => c.at_ms > 0));
  db.exec("UPDATE archive_changes SET at_ms=0 WHERE seq=1");
  for (let i=0; i<255; i++) db.exec("UPDATE market_alert_tickers SET price=price+1");
  assert.equal(db.prepare("SELECT min(seq) n FROM archive_changes").get().n, 2);
});

test("legacy scan time correction survives pruning in the same maintenance pass", (t) => {
  const { db } = fixture(t);
  const now = 1800000000000;
  const old = now - 9 * 86400000;
  db.prepare("INSERT INTO important_push_market_scans(symbol,participant_key,scan_id) VALUES ('BTCUSDT','key',?)")
    .run("squeeze:" + old);
  pruneAlertsRetention(db, now, { force: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM important_push_market_scans").get().n, 0);
  assert.equal(db.prepare("SELECT json_extract(payload,'$.scanned_at') n FROM archive_changes ORDER BY seq DESC").get().n, old);
});
