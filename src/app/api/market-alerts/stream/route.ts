import { getMarketAlertsConfig } from "../../../../lib/market-alerts-config.ts";
import { getMarketAlertsRevision, getMarketAlertsSnapshot } from "../../../../lib/market-alerts-store.ts";
import { registerSnapshotEventStream } from "../../../../lib/snapshot-event-stream.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Subscriber = { revisionOnly: boolean; send: (data: Uint8Array) => void; close: () => void };
const subscribers = new Set<Subscriber>();
const encoder = new TextEncoder();
const encode = (event: string, payload: unknown) =>
  encoder.encode("event: " + event + "\ndata: " + JSON.stringify(payload) + "\n\n");
let timer: ReturnType<typeof setInterval> | undefined;
let revision: number | undefined;
let snapshot: Uint8Array | undefined;

function poll() {
  const next = getMarketAlertsRevision();
  const changed = revision !== next;
  if (changed) snapshot = undefined;
  revision = next;
  const update = changed
    ? encode("market-alerts-snapshot", { changed: true })
    : encode("heartbeat", { servedAt: new Date().toISOString() });
  for (const subscriber of subscribers) {
    subscriber.send(changed && !subscriber.revisionOnly
      ? snapshot ??= encode("market-alerts-snapshot", getMarketAlertsSnapshot({ limit: 100 }))
      : update);
  }
}

export async function GET(request: Request) {
  const revisionOnly = new URL(request.url).searchParams.get("updates") === "revision";
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const { signal } = request;
      let unregister = () => {};
      let closed = false;
      const close = () => {
        if (closed) return;
        dispose();
        controller.close();
      };
      const subscriber: Subscriber = { revisionOnly, close, send(data) {
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(data);
        else close();
      } };
      dispose = () => {
        closed = true;
        unregister();
        signal.removeEventListener("abort", close);
        subscribers.delete(subscriber);
        if (subscribers.size === 0) {
          clearInterval(timer);
          timer = undefined;
          revision = undefined;
          snapshot = undefined;
        }
      };
      if (signal.aborted) { close(); return; }
      signal.addEventListener("abort", close, { once: true });
      unregister = registerSnapshotEventStream(close);
      subscribers.add(subscriber);
      try {
        if (!timer) revision = getMarketAlertsRevision();
        subscriber.send(revisionOnly ? encode("market-alerts-snapshot", { changed: true })
          : snapshot ??= encode("market-alerts-snapshot", getMarketAlertsSnapshot({ limit: 100 })));
        if (!timer) {
          timer = setInterval(() => {
            try { poll(); }
            catch { for (const client of subscribers) client.close(); }
          }, getMarketAlertsConfig().eventPollMs);
          timer.unref();
        }
      } catch (error) {
        dispose();
        controller.error(error);
      }
    },
    cancel() { dispose(); },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
