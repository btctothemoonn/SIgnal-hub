// Offline only: JSON {candles:[[symbol,at,o,h,l,c,q],...]}, gzip 'k receipt_ms raw'.
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { sharedSocketFactory } from "../../scripts/market-stream-share.mjs";
import { createKlineSource } from "./kline-source.mjs";

const history = JSON.parse(readFileSync(process.argv[2])).candles.reverse().map(([s,t,o,h,l,c,q]) =>
  JSON.stringify({ stream: s.toLowerCase() + "@kline_1m", data: { s, e: "kline", k: { t,o,h,l,c,q,x:true,i:"1m" } } }));
const sample = gunzipSync(readFileSync(process.argv[3])).toString().split("\n")
  .filter(s => s.startsWith("k ")).map(s => s.slice(s.indexOf(" ", 2)+1));
const frames = history.concat(sample);
const streams = new Set(frames.map(s => JSON.parse(s).stream));
const url = "wss://fstream.binance.com/market/stream?streams=" + [...streams].join("/");
const dir = mkdtempSync(tmpdir() + "/share-replay-");
const path = dir + "/stream";
const source = createKlineSource(path);
try {
  source.reset(url);
  const socket = sharedSocketFactory(path, () => assert.fail("unexpected direct connection"))(url);
  await once(socket, "open");
  const actual = [];
  socket.addEventListener("message", e => actual.push(e.data));
  for (const [i, frame] of frames.entries()) {
    source.frame(frame);
    if (i % 64 === 0) await sleep(1);
  }
  for (let i=0; i<100 && actual.length<frames.length; i++) await sleep(5);
  assert.deepEqual(actual, frames);
  console.log({ historical: history.length, live: sample.length, matched: actual.length, bytes: frames.reduce((n,s) => n + Buffer.byteLength(s),0) });
  socket.close();
} finally {
  source.close();
  rmSync(dir, { recursive: true, force: true });
}
