// Today's (or a given UTC day's) RPC usage of the independent scanner, with the month so far, breaker and cap events.
// Reads the same settings file as the worker, so a custom ONCHAIN_SCAN_DB / DATA_DIR opens the same database.
//   node --experimental-strip-types scripts/onchain-scan-usage.mjs [YYYY-MM-DD] [--reset-breaker]
import { openScanStore } from "../src/lib/onchain-scan-store.ts";
import { USD_PER_MILLION_CU } from "../src/lib/onchain-scan-config.ts";
import { usageBetween } from "../src/lib/onchain-scan-meter.ts";
import { loadScanEnv } from "./onchain-scan-env.mjs";

loadScanEnv();
const day = process.argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) ?? new Date().toISOString().slice(0, 10);
const store = openScanStore();
try {
  console.log("db", store.path);
  if (process.argv.includes("--reset-breaker")) {
    store.setMeta("breaker", "null");
    store.db.prepare("INSERT INTO usage_events (at_ms, chain, kind, detail) VALUES (?,?,?,?)").run(Date.now(), "*", "breaker_reset", "manual reset");
    console.log("breaker reset");
  }
  const rows = store.db.prepare("SELECT chain, method, calls, cu, failures, blocked FROM rpc_usage WHERE day=? ORDER BY chain, method").all(day);
  const total = rows.reduce((s, r) => s + Number(r.cu), 0);
  console.log(`day ${day} (UTC)  total ${total} CU  ≈ $${((total / 1e6) * USD_PER_MILLION_CU).toFixed(4)}`);
  console.table(rows);
  const month = usageBetween(store, `${day.slice(0, 7)}-01`, `${day.slice(0, 7)}-31`);
  console.log(`month ${day.slice(0, 7)}  total ${month.cu} CU  ≈ $${((month.cu / 1e6) * USD_PER_MILLION_CU).toFixed(4)}  by day`, month.byDay);
  const start = Date.parse(`${day}T00:00:00Z`);
  const events = store.db.prepare("SELECT at_ms, chain, kind, detail FROM usage_events WHERE at_ms>=? AND at_ms<? ORDER BY at_ms").all(start, start + 86_400_000);
  if (events.length) console.table(events.map((e) => ({ at: new Date(Number(e.at_ms)).toISOString(), chain: e.chain, kind: e.kind, detail: e.detail })));
  const breaker = JSON.parse(store.meta("breaker") ?? "null");
  console.log("breaker:", breaker && breaker.until > Date.now() ? breaker : "closed");
  for (const chain of ["bsc", "ethereum", "base"]) console.log(chain, "cursor", store.cursor(chain)?.block ?? null, "logs", store.logCount(chain));
} finally { store.close(); }
