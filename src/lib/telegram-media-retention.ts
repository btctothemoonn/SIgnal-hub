import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
export const TELEGRAM_MEDIA_RETENTION_DEFAULT_DAYS = 60;
export const TELEGRAM_MEDIA_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Channel avatars are refreshed in place and must survive any retention window.
const KEPT_DIRECTORIES = new Set(["avatars"]);

/** Days of message media to keep; 0 disables pruning. */
export function getTelegramMediaRetentionDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TELEGRAM_MEDIA_RETENTION_DAYS?.trim();
  if (!raw) return TELEGRAM_MEDIA_RETENTION_DEFAULT_DAYS;
  const days = Number(raw);
  return Number.isInteger(days) && days >= 0 ? days : TELEGRAM_MEDIA_RETENTION_DEFAULT_DAYS;
}

/**
 * Delete message previews older than the retention window. Only regular files one
 * level below a channel directory are touched; the feed falls back to the original
 * post link when an old preview is gone.
 */
export async function pruneTelegramMedia(
  mediaDir: string,
  { retentionDays, nowMs = Date.now() }: { retentionDays: number; nowMs?: number },
): Promise<{ removed: number; bytes: number }> {
  const result = { removed: 0, bytes: 0 };
  if (!(retentionDays > 0)) return result;
  const cutoff = nowMs - retentionDays * DAY_MS;
  let channels;
  try {
    channels = await readdir(mediaDir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const channel of channels) {
    if (!channel.isDirectory() || KEPT_DIRECTORIES.has(channel.name)) continue;
    const dir = join(mediaDir, channel.name);
    let files;
    try {
      files = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile()) continue;
      const path = join(dir, file.name);
      try {
        const info = await stat(path);
        if (info.mtimeMs >= cutoff) continue;
        await unlink(path);
        result.removed += 1;
        result.bytes += info.size;
      } catch {
        // A file removed or replaced concurrently is simply skipped.
      }
    }
  }
  return result;
}
