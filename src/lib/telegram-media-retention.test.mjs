import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TELEGRAM_MEDIA_RETENTION_DEFAULT_DAYS,
  getTelegramMediaRetentionDays,
  pruneTelegramMedia,
} from "./telegram-media-retention.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 7);
const fixture = mkdtempSync(join(tmpdir(), "telegram-media-retention-"));
const root = join(fixture, "media");
try {
  const write = (relative, ageDays) => {
    const path = join(root, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "12345");
    const at = new Date(now - ageDays * DAY);
    utimesSync(path, at, at);
    return path;
  };
  const oldPreview = write("100/1-photo.jpg", 61);
  const recentPreview = write("100/2-photo.jpg", 59);
  const oldAvatar = write("avatars/100.jpg", 400);
  const otherChannel = write("200/9-photo.jpg", 90);
  const outside = write("../outside/9-photo.jpg", 400);
  let link = join(root, "100", "link.jpg");
  try {
    symlinkSync(outside, link);
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    // Without Developer Mode a Windows directory junction can still exercise
    // the channel traversal boundary against a real, expired external file.
    link = join(root, "300");
    symlinkSync(join(fixture, "outside"), link, "junction");
  }

  assert.deepEqual(await pruneTelegramMedia(root, { retentionDays: 0, nowMs: now }), { removed: 0, bytes: 0 }, "0 disables pruning");
  assert.ok(existsSync(oldPreview));

  const result = await pruneTelegramMedia(root, { retentionDays: 60, nowMs: now });
  assert.deepEqual(result, { removed: 2, bytes: 10 });
  assert.ok(!existsSync(oldPreview), "previews past the window are removed");
  assert.ok(!existsSync(otherChannel), "every channel directory is pruned");
  assert.ok(existsSync(recentPreview), "previews inside the window stay");
  assert.ok(existsSync(oldAvatar), "avatars are never pruned");
  assert.ok(existsSync(outside), "symlinks are never followed");
  assert.ok(existsSync(link), "the link itself must also survive");

  assert.deepEqual(await pruneTelegramMedia(join(root, "missing"), { retentionDays: 60, nowMs: now }), { removed: 0, bytes: 0 });
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

assert.equal(getTelegramMediaRetentionDays({}), TELEGRAM_MEDIA_RETENTION_DEFAULT_DAYS);
assert.equal(getTelegramMediaRetentionDays({ TELEGRAM_MEDIA_RETENTION_DAYS: "30" }), 30);
assert.equal(getTelegramMediaRetentionDays({ TELEGRAM_MEDIA_RETENTION_DAYS: "0" }), 0);
assert.equal(getTelegramMediaRetentionDays({ TELEGRAM_MEDIA_RETENTION_DAYS: "-1" }), 60);
assert.equal(getTelegramMediaRetentionDays({ TELEGRAM_MEDIA_RETENTION_DAYS: "abc" }), 60);

console.log("ok - telegram media retention");
