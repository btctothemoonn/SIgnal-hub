// PM #107: reads one 985 connection and gives it up when no byte comes. Used only with X_985_DETECT_ENABLED.
import { X_985_SILENT_MS } from "./x-985-outage.ts";

type StreamOptions = {
  open: (signal: AbortSignal) => Promise<Response>;
  parseBlock: (block: string) => { event: string; data: string };
  /** Awaited before the next read, like the previous loop. Must not throw. */
  onMessage: (event: string, data: string) => Promise<void>;
  /** The worker's records; must not throw either. */
  onReady: () => void;
  onBytes: () => void;
  silentMs?: number;
  /** Longest message in characters. */
  maxFrame?: number;
};

/** Never throws. `readyMs` is how long bytes kept coming after ready. `silent` is true when the connection was given up for want of bytes. */
export async function read985Stream({ open, parseBlock, onMessage, onReady, onBytes, silentMs = X_985_SILENT_MS, maxFrame = 1_000_000 }: StreamOptions) {
  const controller = new AbortController();
  let silent = false;
  let readyAt: number | null = null;
  let lastByte = performance.now();
  /** Only waiting for 985 is timed, not the work on a post. Data that arrived during that work, or while the process was held up, is read before the limit takes effect. */
  async function waitFor<T>(work: Promise<T>) {
    const giveUp = () => { silent = true; controller.abort(new Error("no_bytes")); };
    let timer = setTimeout(() => { timer = setTimeout(giveUp, Math.min(1_000, silentMs)); },
      Math.max(Math.min(5_000, silentMs), silentMs - (performance.now() - lastByte)));
    try { return await work; } finally { clearTimeout(timer); }
  }
  let error: string | null = null;
  try {
    const response = await waitFor(open(controller.signal));
    if (!response.ok) throw new Error(`985monitor SSE HTTP ${response.status}`);
    if (!response.body) throw new Error("985monitor SSE response has no body");
    const reader = response.body.getReader();
    // One listener per connection. Racing every read against a promise would keep something for each chunk.
    controller.signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, { once: true });
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await waitFor(reader.read());
      if (done || silent) break;
      if (!value.length) continue;
      lastByte = performance.now();
      onBytes();
      buffer += decoder.decode(value, { stream: true });
      for (let end = /\r?\n\r?\n/.exec(buffer); end; end = /\r?\n\r?\n/.exec(buffer)) {
        if (end.index > maxFrame) throw new Error("frame_too_large");
        const { event, data } = parseBlock(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
        if (event === "ready") { readyAt ??= performance.now(); onReady(); }
        else await onMessage(event, data);
      }
      if (buffer.length > maxFrame) throw new Error("frame_too_large");
    }
  } catch (cause) { error = String(cause); }
  controller.abort(); // frees the socket, whatever ended the reading
  return { error: silent ? "no_bytes" : error, silent, readyMs: readyAt === null ? 0 : Math.max(0, lastByte - readyAt) };
}

/** The configured wait first, doubling up to a minute. Only a connection that delivered for a minute and did not go silent starts over. */
export function next985Reconnect(attempt: number, { readyMs, silent }: { readyMs: number; silent: boolean }, baseMs: number) {
  const current = readyMs >= 60_000 && !silent ? 0 : attempt;
  return { attempt: current + 1, delayMs: Math.max(baseMs, Math.min(60_000, baseMs * 2 ** Math.min(current, 10))) };
}
