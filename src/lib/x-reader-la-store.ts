// 洛杉矶本机状态与待推队列（xreader-la 私有目录，0700/0600）。每次写入先写临时文件、fsync、再原子改名。
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { emptyLaState, type LaState, type LaStore } from "./x-reader-la-cycle.ts";

function atomicWrite(path: string, text: string) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

const safeId = (id: string) => {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("invalid batch id");
  return id;
};

export function createLaFileStore(dir: string, clock: () => number = Date.now): LaStore {
  const outbox = join(dir, "outbox");
  const quarantine = join(dir, "quarantine");
  for (const d of [dir, outbox, quarantine]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const statePath = join(dir, "state.json");
  const entries = () => readdirSync(outbox).filter(name => /^\d{13}-[0-9a-f-]{36}\.json$/.test(name)).sort();
  return {
    load() {
      try { return { ...emptyLaState(), ...(JSON.parse(readFileSync(statePath, "utf8")) as Partial<LaState>) }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLaState(); throw error; }
    },
    save(state) { atomicWrite(statePath, JSON.stringify(state)); },
    list() { return entries().map(name => ({ id: name.slice(14, -5), body: readFileSync(join(outbox, name), "utf8") })); },
    enqueue(id, body) { atomicWrite(join(outbox, `${String(clock()).padStart(13, "0")}-${safeId(id)}.json`), body); },
    remove(id) { for (const name of entries()) if (name.slice(14, -5) === safeId(id)) rmSync(join(outbox, name)); },
    quarantine(id, reason) {
      for (const name of entries()) {
        if (name.slice(14, -5) !== safeId(id)) continue;
        renameSync(join(outbox, name), join(quarantine, name));
        atomicWrite(join(quarantine, `${name}.reason`), `${reason.replace(/[^a-z0-9_ -]/gi, "").slice(0, 64)}\n`);
      }
    },
  };
}
