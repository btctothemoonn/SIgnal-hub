// 洛杉矶 X 读取器定时入口：由 root 持有的 x-reader-la-cycle.timer 以 xreader-la 身份调起（默认不安装、不启用）。
// 路径全部固定；拒绝参数；拒绝以 root 运行。推送密钥由 systemd LoadCredential 交给本进程（root 持有，orca 读不到），
// 读入后立刻从环境里去掉凭据目录，bridge 子进程拿不到。cycle.json 的 enabled=false 时不读状态、不联网、立即退出。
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
    oversizeDropped: result.oversizeDropped, push: result.push,
  });
}

main().catch(error => {
  const reason = /^[a-z_]{1,40}$/.test(error?.message ?? "") ? error.message : "cycle_failed";
  log("la.cycle.failed", { reason });
  process.exitCode = 1;
});
