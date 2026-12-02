type StreamRegistry = { closers: Set<() => void>; listening: boolean; shuttingDown?: boolean };
const globalRegistry = globalThis as typeof globalThis & { signalHubStreams?: StreamRegistry };
const registry = globalRegistry.signalHubStreams ??= { closers: new Set(), listening: false };

// Once the server is stopping, browsers reconnect through Caddy's kept-alive
// upstream connections. Streams opened then end right away instead of pinning
// the old process open.
export function isSnapshotEventStreamShutdown() {
  return registry.shuttingDown === true;
}

export function registerSnapshotEventStream(close: () => void) {
  if (registry.shuttingDown) {
    // Let the caller finish wiring the stream before it is closed.
    queueMicrotask(close);
    return () => {};
  }
  registry.closers.add(close);
  return () => { registry.closers.delete(close); };
}

export function closeSnapshotEventStreams() {
  for (const close of registry.closers) close();
}

function shutdownSnapshotEventStreams() {
  registry.shuttingDown = true;
  closeSnapshotEventStreams();
}

if (!registry.listening) {
  registry.listening = true;
  process.on("SIGTERM", shutdownSnapshotEventStreams);
  process.on("SIGINT", shutdownSnapshotEventStreams);
}

export function createSnapshotEventStream({
  event, pollMs, signal, getRevision, getSnapshot, getEvent,
}: {
  event: string;
  pollMs: number;
  signal?: AbortSignal;
  getRevision: () => string | null;
  getSnapshot: (updatedSince: string | null) => unknown;
  getEvent?: (revision: string | null, cursor: string | null) => string;
}) {
  const encoder = new TextEncoder();
  let dispose = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor: string | null = null;
      let initial = true;
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (timer) clearInterval(timer);
        registry.closers.delete(close);
        signal?.removeEventListener("abort", close);
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      dispose = () => { closed = true; cleanup(); };
      const poll = () => {
        if (closed) return;
        if ((controller.desiredSize ?? 0) <= 0) { close(); return; }
        try {
          const revision = getRevision();
          const changed = initial || revision !== cursor;
          const payload = changed ? getSnapshot(cursor) : { servedAt: new Date().toISOString() };
          const eventName = changed ? getEvent?.(revision, cursor) ?? event : "heartbeat";
          controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`));
          // Capture the revision before querying so concurrent writes are replayed next poll.
          if (changed) { cursor = revision; initial = false; }
        } catch (error) {
          dispose();
          controller.error(error);
        }
      };
      if (registry.shuttingDown) { close(); return; }
      registry.closers.add(close);
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted) { close(); return; }
      poll();
      if (!closed) timer = setInterval(poll, pollMs);
    },
    cancel() { dispose(); },
  });
}
