import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sharedSocketFactory } from "./market-stream-share.mjs";
import { createKlineSource } from "../deploy/vol-monitor/kline-source.mjs";

const dir = mkdtempSync(join(tmpdir(), "hub-ws-"));
const path = join(dir, "source");
const source = createKlineSource(path);
const base = "wss://fstream.binance.com/market/stream?streams=";
const urls = [];
let leg;
function direct(url) {
  urls.push(url);
  const target = leg = new EventTarget();
  target.close = () => {};
  queueMicrotask(() => target.dispatchEvent(new Event("open")));
  return target;
}
try {
  for (let i = 0; i < 100 && !existsSync(path); i++) await sleep(5);
  const create = sharedSocketFactory(path, direct);
  source.reset(base + "btc@ticker/eth@ticker");
  const url = base + "btc@ticker/sol@kline_1m/!forceOrder@arr";
  const socket = create(url);
  await once(socket, "open");
  assert.deepEqual(urls, [base + "sol@kline_1m/!forceOrder@arr"]);
  const frames = [];
  socket.addEventListener("message", ({ data }) => frames.push(data));
  const expected = JSON.stringify({ stream: "btc@ticker", data: { s: "BTC", c: "1.00" } });
  source.frame(JSON.stringify({ stream: "eth@ticker" }));
  source.frame(expected);
  await once(socket, "message");
  leg.dispatchEvent(new MessageEvent("message", { data: "native" }));
  assert.deepEqual(frames, [expected, "native"]);
  source.reset();
  assert.equal((await once(socket, "close"))[0].code, 4003);
  assert.equal(create(url), leg);
  assert.equal(urls.at(-1), url);
  const noOverlap = sharedSocketFactory(path, direct)(url);
  await once(noOverlap, "open");
  assert.equal(urls.at(-1), url);
  noOverlap.close();
  source.reset(url);
  const silent = sharedSocketFactory(path, direct, 50)(url);
  await once(silent, "open");
  assert.equal((await once(silent, "close"))[0].code, 4003);
  // A stalled complementary WebSocket must never let the relay grow unbounded.
  source.reset(base + "btc@ticker");
  let started;
  const connecting = new Promise((resolve) => { started = resolve; });
  const stalled = sharedSocketFactory(path, (url) => {
    urls.push(url);
    const socket = new EventTarget();
    socket.close = () => {};
    started();
    return socket;
  });
  const delayed = stalled(url);
  await connecting;
  let premature = 0;
  delayed.addEventListener("message", () => { premature++; });
  const disconnected = once(delayed, "close");
  const large = JSON.stringify({ stream: "btc@ticker", data: "x".repeat(64 * 1024) });
  for (let n = 0; n < 17; n++) {
    source.frame(large);
    await sleep(3);
  }
  assert.equal((await disconnected)[0].code, 4003);
  assert.equal(premature, 0);
  const retry = stalled(url);
  assert.equal(urls.at(-1), url, "overflow must force full direct on retry");
  retry.close();
  console.log("ok - exact intersection, native extras, reset, fallback, silence and queue limit");
} finally {
  source.close();
  rmSync(dir, { recursive: true, force: true });
}
