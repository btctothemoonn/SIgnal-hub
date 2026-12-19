// 洛杉矶 X 读取器定时入口：由 root 持有的 x-reader-la-cycle.timer 以 xreader-la 身份调起（默认不安装、不启用）。
// 路径全部固定；拒绝参数；拒绝以 root 运行。推送密钥由 systemd LoadCredential 交给本服务（root 持有的 0600 文件，
// orca 读不到）。读入后从环境里去掉凭据目录变量，只是避免子进程无意继承路径；同一服务、同一 UID 的 bridge 子进程
// 理论上仍能访问凭据目录，这是接受的风险（bridge 是同一份 root 审定制品）。
// 三种「不跑」可区分：timer 未启用 = 没有日志；push.key 不存在 = systemd 条件跳过（ConditionPathExists）；
// cycle.json enabled=false = 日志 la.cycle.disabled，且不读状态、不联网。
// 日志只写阶段、原因码、计数与时间，不写正文、凭据、请求头或私有路径。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runOwnedReaderBridge } from "../src/lib/x-owned-reader-protocol.ts";
import { parseLaCycleConfig, runLaCycle } from "../src/lib/x-reader-la-cycle.ts";
import { createLaFileStore } from "../src/lib/x-reader-la-store.ts";

const CONFIG_PATH = "/etc/x-reader-la-cycle/cycle.json";
const STATE_DIR = "/var/lib/xreader-la/la-cycle";
const BUNDLE = dirname(dirname(fileURLToPath(import.meta.url)));
const log = (event, fields = {}) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...fields }));

async function main() {
  if (process.argv.length !== 2) throw new Error("arguments_refused");
  if (process.getuid?.() === 0) throw new Error("root_refused");
  const config = parseLaCycleConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
  if (!config.enabled) { log("la.cycle.disabled"); return; }
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  let secret = null;
  try { secret = credentials ? readFileSync(join(credentials, "push-key"), "utf8").trim() : null; } catch { secret = null; }
  delete process.env.CREDENTIALS_DIRECTORY;
  const bridgeConfig = { pythonPath: join(BUNDLE, "venv", "bin", "python3.12"), bridgePath: join(BUNDLE, "scripts", "x-owned-reader-bridge.py") };
  const result = await runLaCycle({
    config, secret, store: createLaFileStore(STATE_DIR),
    bridge: (task, onEvent) => runOwnedReaderBridge(task, bridgeConfig, onEvent),
    fetchImpl: (url, init) => fetch(url, init),
  });
  log("la.cycle.done", {
    status: result.status, reason: result.reason, requests: result.requests, tweets: result.tweets,
    completed: result.completedAuthors.length, incomplete: result.incompleteAuthors.length, queued: result.queued,
    oversizeDropped: result.oversizeDropped, missing: result.missing, push: result.push,
  });
}

main().catch(error => {
  const reason = /^[a-z_]{1,40}$/.test(error?.message ?? "") ? error.message : "cycle_failed";
  log("la.cycle.failed", { reason });
  process.exitCode = 1;
});
