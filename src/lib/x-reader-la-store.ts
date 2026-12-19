// 洛杉矶本机状态与待推队列（xreader-la 私有目录，0700/0600）。
// 每次写入：写临时文件直到全部字节写完 → fsync 文件 → 原子改名 → fsync 所在目录。任何一步失败都抛错并清理临时文件，
// 调用方据此不推进检查点。usage() 把待推、隔离和残留临时文件都算进磁盘水位。
import * as nodeFs from "node:fs";
import { dirname, join } from "node:path";
import { emptyLaState, type LaState, type LaStore, type LaStoreUsage } from "./x-reader-la-cycle.ts";

/** 测试可注入的最小文件系统接口（缺省为 node:fs）。 */
export type LaFs = Pick<typeof nodeFs, "openSync" | "writeSync" | "fsyncSync" | "closeSync" | "renameSync" | "unlinkSync" | "mkdirSync" | "readdirSync" | "readFileSync" | "statSync" | "rmSync">;

function writeAll(fs: LaFs, path: string, text: string) {
  const data = Buffer.from(text, "utf8");
  const tmp = `${path}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(fd, data, offset, data.length - offset);
      if (!Number.isSafeInteger(written) || written <= 0) throw new Error("short_write");
      offset += written;
    }
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* keep original error */ }
    try { fs.unlinkSync(tmp); } catch { /* counted by usage() if it stays */ }
    throw error;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, path);
  const dirFd = fs.openSync(dirname(path), "r");
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

const safeId = (id: string) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("invalid batch id");
  return id;
};
const BATCH = /^\d{13}-[0-9a-f-]{36}\.json$/;

export function createLaFileStore(dir: string, clock: () => number = Date.now, fs: LaFs = nodeFs): LaStore {
  const outbox = join(dir, "outbox");
  const quarantine = join(dir, "quarantine");
  for (const d of [dir, outbox, quarantine]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const statePath = join(dir, "state.json");
  const names = (d: string) => (fs.readdirSync(d) as string[]);
  const entries = () => names(outbox).filter(name => BATCH.test(name)).sort();
  const size = (path: string) => { try { return Number(fs.statSync(path).size); } catch { return 0; } };
  return {
    load() {
      try { return { ...emptyLaState(), ...(JSON.parse(String(fs.readFileSync(statePath, "utf8"))) as Partial<LaState>) }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLaState(); throw error; }
    },
    save(state) { writeAll(fs, statePath, JSON.stringify(state)); },
    list() { return entries().map(name => ({ id: name.slice(14, -5), body: String(fs.readFileSync(join(outbox, name), "utf8")) })); },
    enqueue(id, body) { writeAll(fs, join(outbox, `${String(clock()).padStart(13, "0")}-${safeId(id)}.json`), body); },
    remove(id) {
      for (const name of entries()) if (name.slice(14, -5) === safeId(id)) fs.rmSync(join(outbox, name));
    },
    quarantine(id, reason) {
      for (const name of entries()) {
        if (name.slice(14, -5) !== safeId(id)) continue;
        fs.renameSync(join(outbox, name), join(quarantine, name));
        writeAll(fs, join(quarantine, `${name}.reason`), `${reason.replace(/[^a-z0-9_ -]/gi, "").slice(0, 64)}\n`);
      }
    },
    usage(): LaStoreUsage {
      const out = entries();
      const quarantined = names(quarantine);
      const tmp = [...names(dir).map(n => join(dir, n)), ...names(outbox).map(n => join(outbox, n)), ...quarantined.map(n => join(quarantine, n))]
        .filter(path => path.endsWith(".tmp"));
      return {
        outboxBatches: out.length,
        outboxBytes: out.reduce((n, name) => n + size(join(outbox, name)), 0),
        quarantineBatches: quarantined.filter(name => BATCH.test(name)).length,
        quarantineBytes: quarantined.filter(name => !name.endsWith(".tmp")).reduce((n, name) => n + size(join(quarantine, name)), 0),
        tmpBytes: tmp.reduce((n, path) => n + size(path), 0),
      };
    },
  };
}
