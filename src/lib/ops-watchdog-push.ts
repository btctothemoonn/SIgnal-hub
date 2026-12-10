import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import { runPushSources, type PushCycleInput } from "./web-push-worker.ts";
import type { PushEvent } from "./important-push-types.ts";

export function openOpsPushOutbox(path = getRuntimeDataPath(process.env, "ops-watchdog.sqlite")) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
    const outbox = createImportantPushOutbox(db);
    return {
      appendEvent: outbox.appendEvent,
      readAfter: outbox.readAfter,
      revalidate: (event: PushEvent, nowMs: number) => event.source === "ops" && Date.parse(event.expiresAt) > nowMs,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function runOpsPushFallback(input: PushCycleInput & { opsSource: ReturnType<typeof openOpsPushOutbox> }) {
  // Claim the same outbox cursor and delivery leases as the regular worker.
  // A successful fallback send is not a new heartbeat for that worker.
  return runPushSources(input, { ops: input.opsSource });
}
