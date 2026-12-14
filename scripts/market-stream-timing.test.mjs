import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { sharedSocketFactory } from "./market-stream-share.mjs";
import { createKlineSource } from "../deploy/vol-monitor/kline-source.mjs";
import { startVolatilityWebSocketWorker } from "../src/lib/market-alerts-binance.ts";
import { openMarketAlertsStore } from "../src/lib/market-alerts-store.ts";

const root = mkdtempSync(join(tmpdir(), "hub-time-"));
process.env.SIGNAL_HUB_RUNTIME_DIR = root;
const path = join(root, "stream");
const base = "wss://fstream.binance.com/market/stream?streams=";
const source = createKlineSource(path);
const symbol = "BTCUSDT";
const t = Math.floor(Date.now() / 300000) * 300000;
const frame = (i, c, v, E, x = false) =>
  JSON.stringify({
    stream: "btcusdt@kline_" + i,
    data: {
      s: symbol,
      E,
      k: {
        t,
        T: t + (i === "1m" ? 60000 : 300000) - 1,
        o: "100",
        c: String(c),
        h: "113",
        l: "99",
        v: String(v),
        q: "1000",
        i,
        x,
      },
    },
  });
const trend = frame("5m", 102, 10, 1),
  spike = frame("1m", 106, 50, 2),
  flat = frame("1m", 100, 60, 3);
async function scenario(test) {
  const db = join(root, test + ".sqlite");
  const store = openMarketAlertsStore(db);
  let release;
  const gate = new Promise((r) => (release = r));
  const client = {
    getExchangeInfo: async () => ({
      symbols: [
        {
          symbol,
          status: "TRADING",
          baseAsset: "BTC",
          quoteAsset: "USDT",
          contractType: "PERPETUAL",
          underlyingType: "COIN",
        },
      ],
    }),
    getTickers24h: async () => [
      { symbol, lastPrice: "100", priceChangePercent: "0", quoteVolume: 1e9 },
    ],
    getKlines: async (s, i, n) => {
      if (["stale", "buffer"].includes(test)) await gate;
      const step = i === "1m" ? 60000 : 300000;
      return Array.from({ length: n }, (_, j) => [
        t - (n - 1 - j) * step,
        "100",
        "101",
        "99",
        "100",
        "10",
        t - (n - 1 - j) * step + step - 1,
        "1000",
      ]);
    },
  };
  const order = [];
  const direct = () => {
    const sock = new EventTarget();
    sock.close = (code = 1000, reason = "") =>
      sock.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    const send = (data) =>
      sock.dispatchEvent(new MessageEvent("message", { data }));
    setTimeout(
      () => sock.dispatchEvent(new Event("open")),
      ["delayed", "early"].includes(test) ? 60 : 1,
    );
    setTimeout(() => {
      if (test === "delayed") {
        source.frame(trend);
        source.frame(spike);
        return;
      }
      send(trend);
      if (test === "final") send(frame("1m", 100, 60, 3, true));
      else if (test !== "stale" && test !== "early") send(flat);
      send(test === "final" ? frame("1m", 106, 50, 4) : spike);
      if (test === "stale") sock.close(1000, "complete");
      release();
    }, 15);
    return sock;
  };
  source.reset(base + "btcusdt@kline_1m/btcusdt@kline_5m");
  const factory =
    test === "delayed" ? sharedSocketFactory(path, direct) : direct;
  let error;
  try {
    await startVolatilityWebSocketWorker({
      client,
      store,
      config: { wsTopN: 1, wsRankRefreshMs: 300, wsFirstMessageTimeoutMs: 140 },
      createWebSocket(url) {
        const ws = factory(url);
        for (const ev of ["open", "message", "close"])
          ws.addEventListener(ev, () => order.push(ev));
        return ws;
      },
    });
  } catch (e) {
    error = e.message;
  }
  const reader = new DatabaseSync(db, { readOnly: true });
  const count = reader
    .prepare("SELECT count(*) n FROM market_alert_events")
    .get().n;
  reader.close();
  store.close();
  return { test, error, order, count };
}
try {
  for (const test of ["delayed", "early", "stale", "buffer", "late", "final"]) {
    const result = await scenario(test);
    console.log(JSON.stringify(result));
    assert.equal(result.error, undefined);
    if (test === "delayed")
      assert.deepEqual(result.order, ["open", "message", "message", "close"]);
    assert.equal(result.count, ["delayed", "early"].includes(test) ? 1 : 0);
  }
} finally {
  source.close();
  rmSync(root, { recursive: true, force: true });
}
