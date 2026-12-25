import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { EnvLike } from "./important-push-types.ts";
import type { SystemdServiceState, SystemHealthItem } from "./system-health.ts";

const GIB = 1024 ** 3;
const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function shortCommit(value: string) {
  return value.slice(0, 12);
}

export function summarizeOpsHealth(env: EnvLike, now: Date, unit: SystemdServiceState): SystemHealthItem[] {
  const appDir = env.SIGNAL_HUB_APP_DIR || "/home/ubuntu/signal-hub";
  const current = env.SIGNAL_HUB_CURRENT_LINK || `${appDir}-current`;
  const deploying = unit.activeState === "activating" || unit.activeState === "active";
  const items: SystemHealthItem[] = [];
  const disk: SystemHealthItem = { id: "ops-disk", label: "发布磁盘", updatedAt: now.toISOString(), stale: false,
    status: "unknown", detail: "无法读取发布磁盘可用空间" };
  try {
    const fs = statfsSync(appDir);
    const bytes = fs.bavail * fs.bsize;
    disk.status = bytes < 8 * GIB ? "error" : bytes < 10 * GIB ? "warning" : "ok";
    disk.detail = `可用 ${(bytes / GIB).toFixed(1)} GiB${bytes < 8 * GIB ? "，自动发布将跳过" : ""}`;
  } catch {
    // The deployment directory may be absent on a development machine.
  }
  items.push(disk);

  const release: SystemHealthItem = { id: "ops-release", label: "自动发布", updatedAt: unit.changedAt ?? null,
    stale: false, status: deploying ? "unknown" : "ok", detail: deploying ? "发布任务进行中" : "未发现未完成的发布",
    meta: { deploying } };
  const started = Date.parse(unit.changedAt ?? "");
  const overrun = deploying && now.getTime() - started >= 30 * 60_000;
  items.push({ ...release, id: "ops-deploy-duration", label: "自动发布耗时", status: overrun ? "error" : "ok",
    detail: overrun ? "发布任务已运行至少 30 分钟" : deploying ? "发布尚未超时" : "当前没有运行中的发布" });
  if (!deploying) {
    const attempt = join(appDir, ".signal-hub-auto-update-attempt");
    if (existsSync(attempt)) {
      try {
        const wanted = readFileSync(attempt, "utf8").trim();
        const active = readFileSync(join(current, ".release-commit"), "utf8").trim();
        if (!REVISION.test(wanted) || !REVISION.test(active)) throw new Error("invalid revision");
        if (wanted !== active) {
          const { status } = spawnSync("git", ["merge-base", "--is-ancestor", wanted, active],
            { cwd: appDir, timeout: 1200, stdio: "ignore" });
          if (status === 1) {
            release.status = "error";
            release.meta = { deploying, failedCommit: wanted };
            release.detail = `提交 ${shortCommit(wanted)} 发布失败或中断，当前版本 ${shortCommit(active)}`;
          } else if (status !== 0) {
            throw new Error("revision comparison failed");
          }
        }
      } catch {
        release.status = "unknown";
        release.detail = "无法核对待发布提交与运行版本";
      }
    }
  }
  items.push(release);
  return items;
}
