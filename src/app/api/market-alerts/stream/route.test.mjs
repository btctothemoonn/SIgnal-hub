import assert from "node:assert/strict";
import { closeMarketAlertsStore, getMarketAlertsStore } from "../../../../lib/market-alerts-store.ts";
import { closeSnapshotEventStreams } from "../../../../lib/snapshot-event-stream.ts";
import { GET } from "./route.ts";

process.env.MARKET_ALERTS_DB = ":memory:";
const store = getMarketAlertsStore();
assert.strictEqual(getMarketAlertsStore(), store);
const originalInterval = globalThis.setInterval;
const abort = new AbortController();
let poll;
let intervals = 0;
globalThis.setInterval = (fn) => { poll = fn; intervals++; return { unref() {} }; };
try {
  const url = "http://localhost/api/market-alerts/stream";
  const revisionResponse = await GET(new Request(url + "?updates=revision", { signal: abort.signal }));
  assert.match(revisionResponse.headers.get("content-type"), /text\/event-stream/);
  const revision = revisionResponse.body.getReader();
  const snapshot = (await GET(new Request(url))).body.getReader();
  const read = async (reader) => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(revision), /"changed":true/);
  assert.match(await read(snapshot), /"events":\[/);
  assert.equal(intervals, 1, "both clients share one interval");
  poll();
  assert.match(await read(revision), /event: heartbeat/);
  assert.match(await read(snapshot), /event: heartbeat/);
  store.setMarketAlertsHeartbeat({ worker: "volatility-ws", status: "live", detail: "test update" });
  poll();
  assert.match(await read(revision), /"changed":true/);
  assert.match(await read(snapshot), /test update/);
  abort.abort();
  assert.equal((await revision.read()).done, true);
  closeSnapshotEventStreams();
  assert.equal((await snapshot.read()).done, true);
} finally {
  globalThis.setInterval = originalInterval;
  closeSnapshotEventStreams();
  closeMarketAlertsStore();
}
console.log("ok - market alerts share a single SSE revision poll and close on shutdown");
