// Turn a replay recording (scripts/onchain-scan-replay.mjs --record) into a compact offline fixture for the tests.
// Requests and non-log responses are kept verbatim. eth_getLogs results keep every log that touches an address the
// replay found relevant (batch sources and recipients, withdrawal ends, probed Safes, their counterparties) plus every
// 20th other log as background, plus the newest transfer of each response (the time anchor); nothing is edited, only
// left out.
//   node --experimental-strip-types scripts/onchain-scan-fixture.mjs <record.json> <replay.sqlite> <out.json.gz>
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const [recordPath, dbPath, outPath] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });
const relevant = new Set();
const add = (rows, ...cols) => { for (const r of rows) for (const c of cols) if (r[c]) relevant.add(String(r[c]).toLowerCase()); };
add(db.prepare("SELECT source FROM batch").all(), "source");
add(db.prepare("SELECT to_addr FROM batch_leg").all(), "to_addr");
add(db.prepare("SELECT from_addr, to_addr FROM withdrawal").all(), "from_addr", "to_addr");
add(db.prepare("SELECT address FROM safe_queue").all(), "address");
db.close();
const topicAddress = (t) => `0x${t.slice(-40)}`.toLowerCase();
let kept = 0, dropped = 0, n = 0;
const out = JSON.parse(readFileSync(recordPath, "utf8")).map((entry) => {
  const req = JSON.parse(entry.body ?? "null");
  if (req?.method !== "eth_getLogs" || !entry.response) return entry;
  let res;
  try { res = JSON.parse(entry.response); } catch { return entry; }
  if (!Array.isArray(res?.result)) return entry;
  // The newest valid transfer of each response carries the span's time anchor (the cursor's chain time): always kept,
  // so the offline run has exactly the live run's chain time.
  const valid = (log) => log.topics?.length === 3 && log.data && !/^0x0*$/.test(log.data) && log.topics[1] !== log.topics[2];
  const anchorBlock = res.result.reduce((m, log) => (valid(log) ? Math.max(m, Number(log.blockNumber)) : m), -1);
  res.result = res.result.filter((log) => {
    const keep = relevant.has(topicAddress(log.topics[1])) || relevant.has(topicAddress(log.topics[2])) || Number(log.blockNumber) === anchorBlock || n++ % 20 === 0;
    if (keep) kept++; else dropped++;
    return keep;
  });
  return { ...entry, response: JSON.stringify(res) };
});
writeFileSync(outPath, gzipSync(JSON.stringify(out), { level: 9 }));
console.log(JSON.stringify({ relevant: relevant.size, kept, dropped, requests: out.length }));
