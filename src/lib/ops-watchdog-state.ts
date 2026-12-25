import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PushEvent } from "./important-push-types.ts";
import type { WatchdogState } from "./ops-watchdog.ts";

export type StoredWatchdogState = WatchdogState & { pending: PushEvent[] };

/**
 * Reads the watchdog state. A damaged or unreadable file must not silence every
 * later round, so it is moved to `<path>.bad` and the watchdog starts afresh.
 */
export async function loadWatchdogState(path: string, onDamaged: (code: string) => void): Promise<StoredWatchdogState | null> {
  try {
    const stored = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(stored?.observations)) throw new Error("Invalid watchdog state");
    const pending = Array.isArray(stored.pending) ? stored.pending : [];
    return { ...stored, pending: pending.filter((event: PushEvent | null) =>
      event?.source === "ops" && typeof event.id === "string" && typeof event.title === "string" && Number.isFinite(Date.parse(event.expiresAt))) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    onDamaged(code ?? "invalid_state");
    // Saving replaces the file anyway if it cannot be moved aside.
    await rename(path, `${path}.bad`).catch(() => {});
    return null;
  }
}

export async function saveWatchdogState(path: string, state: StoredWatchdogState) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
