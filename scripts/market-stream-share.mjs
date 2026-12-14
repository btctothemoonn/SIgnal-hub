import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { createConnection } from "node:net";

const base = "wss://fstream.binance.com/market/stream?streams=";

// Replay/validation only. The live worker stays direct: a source reset during a
// universe change loses intrabar alerts that REST cannot recreate.
// A new universe always gets a new handshake. On either leg's failure, let the
// normal worker restore its entire REST seed and reconnect directly.
export function sharedSocketFactory(path, direct = (url) => new WebSocket(url), silenceMs = 15000) {
  let retryAfter = 0;
  return (url) => {
    if (!url.startsWith(base) || Date.now() < retryAfter) return direct(url);
    const wanted = url.slice(base.length).split("/");
    const events = new EventTarget();
    let closed = false;
    let opened = false;
    const queued = [];
    let queuedBytes = 0;
    let shared;
    let remote;
    let buffer = "";
    let expectRemoteFrames = false;
    let lastRemote = Date.now();
    let lastShared = lastRemote;
    let local;
    try {
      const dir = lstatSync(dirname(path));
      const socket = lstatSync(path);
      if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
          !socket.isSocket() || socket.uid !== process.getuid()) return direct(url);
      local = createConnection(path);
    } catch {
      return direct(url);
    }
    local.setEncoding("utf8");
    const handshake = setTimeout(fallback, 500);
    const watchdog = setInterval(() => {
      if (!shared) return;
      if (Date.now() - lastShared > silenceMs || (expectRemoteFrames && Date.now() - lastRemote > silenceMs)) fail();
    }, Math.min(silenceMs, 1000));

    function close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      queued.length = 0;
      if (code !== 1000) retryAfter = Date.now() + 60_000;
      clearTimeout(handshake);
      clearInterval(watchdog);
      local.destroy();
      remote?.close();
      events.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }
    function fail() {
      if (closed) return;
      close(4003, "market leg disconnected");
    }
    function message(data) {
      if (closed) return;
      if (!opened) {
        queuedBytes += Buffer.byteLength(data);
        if (queued.length >= 4096 || queuedBytes > 1024 * 1024) return fail();
        queued.push(data);
        return;
      }
      events.dispatchEvent(new MessageEvent("message", { data }));
    }
    function open() {
      if (closed || opened) return;
      opened = true;
      events.dispatchEvent(new Event("open"));
      for (const frame of queued) message(frame);
      queued.length = 0;
    }
    function connect(streams) {
      if (!streams.length) return open();
      try {
        // Liquidations alone have no regular cadence.
        expectRemoteFrames = streams.some((stream) => !stream.startsWith("!"));
        remote = direct(base + streams.join("/"));
        remote.addEventListener("open", open);
        remote.addEventListener("message", ({ data }) => {
          lastRemote = Date.now();
          if (!closed) message(data);
        });
        remote.addEventListener("close", fail);
        remote.addEventListener("error", fail);
      } catch {
        fail();
      }
    }
    function fallback() {
      if (closed || remote) return;
      retryAfter = Date.now() + 60_000;
      clearTimeout(handshake);
      local.destroy();
      connect(wanted);
    }
    function onLoss() {
      if (shared) fail();
      else if (!remote) fallback();
    }
    local.on("error", onLoss);
    local.on("close", onLoss);
    local.on("data", (chunk) => {
      buffer += chunk;
      try {
        let end;
        while (!closed && !local.destroyed && (end = buffer.indexOf("\n")) >= 0) {
          const raw = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          const row = JSON.parse(raw);
          if (!shared) {
            if (row.v !== 1 || !row.upstream?.startsWith(base)) return fallback();
            const offered = new Set(row.upstream.slice(base.length).split("/"));
            const overlap = wanted.filter((s) => offered.has(s) && /@(ticker|kline_1m|kline_5m)$/.test(s));
            if (!overlap.length) return fallback();
            shared = new Set(overlap);
            clearTimeout(handshake);
            console.log(JSON.stringify({ event: "market.shared", streams: shared.size, total: wanted.length }));
            connect(wanted.filter((s) => !shared.has(s)));
          } else if (shared.has(row.stream)) {
            lastShared = Date.now();
            message(raw);
          }
        }
        if (buffer.length > 1024 * 1024) fail();
      } catch {
        onLoss();
      }
    });
    events.close = close;
    return events;
  };
}
