// Turn a replay recording (scripts/onchain-scan-replay.mjs --record) into a compact offline fixture for the tests.
// Requests and non-log responses are kept verbatim. eth_getLogs results keep every log that touches an address the
// replay found relevant (batch sources and recipients, withdrawal ends, probed Safes, their counterparties) plus every
// 20th other log as background; nothing is edited, only left out.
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
  if (req?.method !== "eth_getLogs") return entry;
  const res = JSON.parse(entry.response);
  if (!Array.isArray(res.result)) return entry;
  res.result = res.result.filter((log) => {
    const keep = relevant.has(topicAddress(log.topics[1])) || relevant.has(topicAddress(log.topics[2])) || n++ % 20 === 0;
    if (keep) kept++; else dropped++;
    return keep;
  });
  return { ...entry, response: JSON.stringify(res) };
});
writeFileSync(outPath, gzipSync(JSON.stringify(out), { level: 9 }));
console.log(JSON.stringify({ relevant: relevant.size, kept, dropped, requests: out.length }));
