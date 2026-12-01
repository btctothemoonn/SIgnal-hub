import assert from "node:assert/strict";
import { countRecent, freshTicker, holdingStatusLabel, HOME_SIGNAL_WINDOW_MS } from "./home-kpis.ts";

const now = Date.parse("2026-12-01T03:00:00.000Z");
const at = (minutesAgo) => ({ createdAt: new Date(now - minutesAgo * 60_000).toISOString() });

assert.equal(countRecent([at(1), at(59), at(61), at(600), { createdAt: "bad" }], now), 2);
assert.equal(countRecent([at(-30)], now), 0, "future-dated items beyond clock skew are ignored");
assert.equal(countRecent([at(120)], now, 3 * HOME_SIGNAL_WINDOW_MS), 1);

const tickers = [
  { symbol: "BTCUSDT", price: 97000, pct24h: 1.8, updatedAt: new Date(now - 30_000).toISOString() },
  { symbol: "ETHUSDT", price: 3600, pct24h: 2.3, updatedAt: new Date(now - 10 * 60_000).toISOString() },
];
assert.equal(freshTicker(tickers, "BTCUSDT", now, 120_000)?.price, 97000);
assert.equal(freshTicker(tickers, "ETHUSDT", now, 120_000), null, "stale ticker hidden");
assert.equal(freshTicker(tickers, "SOLUSDT", now, 120_000), null);

assert.deepEqual(holdingStatusLabel("live"), { label: "监控正常", tone: "success" });
assert.equal(holdingStatusLabel("error").label, "部分数据不完整");
assert.equal(holdingStatusLabel(undefined).label, "监控不可用");

console.log("ok - home KPI helpers count recent signals, hide stale tickers and label holding status");
