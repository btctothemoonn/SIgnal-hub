// Optional, local, raw public market data only. Never await a reader in the alert loop.
import { createServer } from "node:net";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

export function createKlineSource(path) {
  let upstream;
  const readers = new Set();
  function reset(url) {
    upstream = url;
    for (const reader of readers) reader.destroy();
    readers.clear();
  }
  const server = createServer((reader) => {
    reader.on("error", () => reader.destroy());
    reader.on("close", () => readers.delete(reader));
    if (!upstream || readers.size >= 2) return reader.destroy();
    readers.add(reader);
    reader.write(JSON.stringify({ v: 1, upstream }) + "\n");
  });
  server.on("error", () => console.error("[market-share] listener unavailable"));
  try {
    const dir = dirname(path);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
    server.listen(path).unref();
  } catch {
    return;
  }
  return {
    reset,
    frame(raw) {
      for (const reader of readers) {
        if (reader.writableLength > 512 * 1024) reader.destroy();
        else reader.write(raw + "\n");
      }
    },
    close() { reset(); server.close(); },
  };
}
