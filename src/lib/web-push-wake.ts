import { mkdirSync, watch, writeFileSync } from "node:fs";
import { getRuntimeDataPath } from "./runtime-storage.ts";

type Env = Record<string, string | undefined>;
// A producer in another process (the Telegram collector) touches a file in this directory right after
// it commits a push outbox event; the Web Push worker watches the directory and runs a cycle at once.
// When the watch is unavailable, the worker retains its regular news polling schedule.
export const pushWakeDir = (env: Env = process.env) => env.WEB_PUSH_WAKE_DIR?.trim() || getRuntimeDataPath(env, "web-push-wake");

export function touchPushWake(kind: string, env: Env = process.env) {
  try {
    const dir = pushWakeDir(env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/${kind.replace(/[^a-z0-9_-]/gi, "")}`, String(Date.now()));
    return true;
  } catch { return false; }
}

export function watchPushWake(onWake: () => void, env: Env = process.env): () => void {
  try {
    const dir = pushWakeDir(env);
    mkdirSync(dir, { recursive: true });
    const watcher = watch(dir, { persistent: false }, () => onWake());
    watcher.on("error", () => { /* Periodic polling continues. */ });
    return () => watcher.close();
  } catch { return () => {}; }
}

/** The Web Push loop's pause: ends after ms, on shutdown, or as soon as a producer touches the wake directory. */
export function createPushWaker(signal: AbortSignal, env: Env = process.env, watcher = watchPushWake) {
  let woken = false;
  let release: (() => void) | null = null;
  const stop = watcher(() => { woken = true; release?.(); }, env);
  return {
    wait(ms: number) {
      if (woken || signal.aborted) { const wake = woken; woken = false; return Promise.resolve(wake); }
      return new Promise<boolean>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); release = null; resolve(woken); woken = false; };
        const timer = setTimeout(done, Math.max(0, ms));
        release = done;
        signal.addEventListener("abort", done, { once: true });
      });
    },
    close: stop,
  };
}
