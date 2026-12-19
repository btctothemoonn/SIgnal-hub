import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// 入口只在 root 安装的制品里由 systemd 调起。这里只验证它在读任何文件之前就拒绝参数（不碰本机 /etc 或 /var/lib）。
test("x-reader-la-cycle 入口拒绝任何参数", () => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--experimental-transform-types", "scripts/x-reader-la-cycle.mjs", "--once"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(run.status, 1);
  const line = JSON.parse(run.stdout.trim());
  assert.deepEqual([line.event, line.reason], ["la.cycle.failed", "arguments_refused"]);
});
