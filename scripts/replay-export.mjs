// Export the 妖币雷达 replay dataset (gzip JSON on stdout) from a signals.sqlite, read-only.
// Run it on the VPS without copying files there:
//   ssh -F ~/.ssh/signal-hub-orca/ssh_config signal-hub-vps \
//     'node - --db /home/ubuntu/signal-hub/.signal-hub/market-alerts/signals.sqlite' \
//     < scripts/replay-export.mjs > runner-replay-YYYYMMDD.json.gz
// Options: --from <ISO> --to <ISO> (default: everything stored, about 30 days), --symbols A,B (default: all).
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const dbPath = arg("db");
if (!dbPath) throw new Error("--db is required");
const fromMs = arg("from") ? Date.parse(arg("from")) : -Infinity;
const toMs = arg("to") ? Date.parse(arg("to")) : Infinity;
const only = arg("symbols") ? new Set(arg("symbols").split(",").map(s => s.trim()).filter(Boolean)) : null;

const db = new DatabaseSync(dbPath, { readOnly: true });
const coinSymbols = db.prepare("SELECT symbol FROM market_symbol_class WHERE underlying_type = 'COIN' ORDER BY symbol")
  .all().map(row => String(row.symbol)).filter(symbol => !only || only.has(symbol));
const coins = new Set(coinSymbols);
const series = {};
const num = (value) => (value === null || value === undefined ? null : Number(value));
const storedColumns = new Set(db.prepare("PRAGMA table_info(market_positioning_hourly)").all().map(row => row.name));
const volumeCols = ["quote_volume", "taker_buy_quote"].map(column => storedColumns.has(column) ? column : `NULL AS ${column}`);
for (const row of db.prepare(`SELECT symbol, hour_ms, close, high, low, oi_value, oi_quantity, funding, ${volumeCols.join(", ")}
  FROM market_positioning_hourly ORDER BY symbol, hour_ms`).iterate()) {
  const symbol = String(row.symbol), hourMs = Number(row.hour_ms);
  if (!coins.has(symbol) || hourMs < fromMs || hourMs > toMs) continue;
  (series[symbol] ??= []).push([hourMs, Number(row.close), num(row.high), num(row.low), num(row.oi_value), num(row.oi_quantity), num(row.funding), num(row.quote_volume), num(row.taker_buy_quote)]);
}
const events = db.prepare("SELECT event_json FROM market_runner_events ORDER BY at, symbol, kind").all()
  .map(row => JSON.parse(String(row.event_json))).filter(event => !only || only.has(event.symbol));
db.close();
const fixture = {
  format: "runner-replay-v1",
  columns: ["hourMs", "close", "high", "low", "oiValue", "oiQty", "funding", "quoteVolume", "takerBuyQuote"],
  exportedAt: new Date().toISOString(),
  coinSymbols,
  series,
  events,
};
process.stdout.write(gzipSync(JSON.stringify(fixture), { level: 9 }));
