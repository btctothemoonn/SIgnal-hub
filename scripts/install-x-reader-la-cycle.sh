#!/bin/bash
# 洛杉矶 X 读取器定时采集：root 离线安装（不启用、不联网、不碰会话）。只从独立核验过的 root 暂存目录、在 env -i 下运行。
# 结果：/usr/local/libexec/x-reader-la-cycle（root 持有、只读）、两个 systemd 单元（已安装未启用）、
# /etc/x-reader-la-cycle/cycle.json（若不存在则写入 enabled=false 的样例）。推送密钥由运维另行放到 /etc/x-reader-la-cycle/push.key。
# 升级（PM #98）：本脚本仍拒绝覆盖已有制品和单元。按 docs/x-mutual-backup.md 的执行单先停 timer、把旧制品和单元挪到
# 带日期的备份位置，再运行本脚本；已有的 cycle.json、push.key 与 /var/lib/xreader-la 下的会话、检查点、队列都不动。
set -euo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[[ $EUID == 0 && $# == 0 ]]
stage=/root/x-reader-la-cycle-release
bundle=/usr/local/libexec/x-reader-la-cycle
[[ ! -L $stage && -d $stage && -O $stage ]]
cd "$stage"

trusted() {
  local bad
  bad=$(find "$@" \( ! -user root -o -perm /022 -o \( ! -type f ! -type d \) \) -print -quit)
  [[ -z $bad ]]
  bad=$(getfacl -R -s -p "$@")
  [[ -z $bad ]]
}
manifest() {
  find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum
}

for parent in / /root /usr /usr/local /usr/bin /usr/bin/python3.12 /etc /etc/systemd/system; do
  [[ -O $parent && ! -L $parent ]]
  bad=$(find "$parent" -maxdepth 0 -perm /022 -print)
  [[ -z $bad ]]
done
trusted .
manifest | cmp -s - SHA256SUMS
id -u xreader-la >/dev/null
[[ $(id -u xreader-la) -gt 0 ]]
[[ ! -e $bundle && ! -L $bundle ]]
if [[ ! -e /usr/local/libexec ]]; then mkdir /usr/local/libexec; fi
[[ -d /usr/local/libexec && ! -L /usr/local/libexec && -O /usr/local/libexec ]]
bad=$(find /usr/local/libexec -maxdepth 0 \( ! -group root -o -perm /022 \) -print)
[[ -z $bad ]]
bad=$(getfacl -s -p /usr/local/libexec)
[[ -z $bad ]]
# 独立配置目录（不动一次性入口的 /etc/x-reader-la）：root:xreader-la 0750，xreader-la 只能读。
if [[ ! -e /etc/x-reader-la-cycle ]]; then install -d -m 0750 -o root -g xreader-la /etc/x-reader-la-cycle; fi
[[ ! -L /etc/x-reader-la-cycle && -d /etc/x-reader-la-cycle && -O /etc/x-reader-la-cycle ]]
[[ $(stat -c '%a %G' /etc/x-reader-la-cycle) == '750 xreader-la' ]]
for unit in x-reader-la-cycle.service x-reader-la-cycle.timer; do
  [[ ! -e /etc/systemd/system/$unit && ! -L /etc/systemd/system/$unit ]]
done
bad=$(find /etc/systemd /etc/systemd/system -maxdepth 0 \( ! -user root -o ! -group root -o -perm /022 \) -print)
[[ -z $bad ]]
bad=$(getfacl -s -p /etc/systemd /etc/systemd/system)
[[ -z $bad ]]

mkdir -m 0700 "$bundle"
mkdir -p "$bundle/scripts" "$bundle/src/lib"
install -m 0555 node "$bundle/node"
[[ $("$bundle/node" --version) == v24.22.3 ]]
install -m 0444 scripts/x-reader-la-cycle.mjs scripts/x-owned-reader-bridge{,-core}.py "$bundle/scripts/"
install -m 0444 src/lib/x-owned-reader-{config,protocol,reasons}.ts src/lib/x-reader-la-{cycle,push,store,backup}.ts "$bundle/src/lib/"
/usr/bin/python3.12 -I -m venv --copies "$bundle/venv"
if [[ -L $bundle/venv/lib64 ]]; then unlink "$bundle/venv/lib64"; fi
python=$bundle/venv/bin/python3.12
"$python" -I -B -m pip --isolated --disable-pip-version-check install --no-cache-dir \
  --no-index --only-binary=:all: --find-links="$stage/wheels" --no-compile \
  -r scripts/requirements-x-owned-reader.txt >/dev/null
"$python" -I -B -m pip --isolated --disable-pip-version-check check >/dev/null
cd "$bundle"
TWS_TELEMETRY=0 "$python" -I -B -c 'import twscrape, httpx, importlib.metadata as m; assert m.version("twscrape") == "0.20.1"'
./node --experimental-strip-types --experimental-transform-types --input-type=module -e 'import "./src/lib/x-reader-la-cycle.ts"; import "./src/lib/x-reader-la-store.ts"; import "./src/lib/x-reader-la-backup.ts"'
trusted .
chmod -R a+rX,go-w scripts src venv
manifest > SHA256SUMS
chmod 0444 SHA256SUMS
trusted .
sha256sum --check --strict --status SHA256SUMS
chmod 0755 .

# 单元只安装不启用。cycle.json 已存在时只在核验通过后复用（保留运维的开关与作者名单），否则停止。
install -m 0644 "$stage/deploy/x-reader-la/x-reader-la-cycle.service" "$stage/deploy/x-reader-la/x-reader-la-cycle.timer" /etc/systemd/system/
config=/etc/x-reader-la-cycle/cycle.json
if [[ -e $config || -L $config ]]; then
  [[ ! -L $config && -f $config ]]
  [[ $(stat -c '%U:%G %a %h' "$config") == 'root:xreader-la 640 1' ]]
  bad=$(getfacl -s -p "$config")
  [[ -z $bad ]]
else
  install -m 0640 -o root -g xreader-la "$stage/deploy/x-reader-la/cycle.example.json" "$config"
fi
# 用制品自己的解析器严格核验（未知字段、越界预算、非 https 都拒），并打印当前开关。
"$bundle/node" --experimental-strip-types --experimental-transform-types --input-type=module -e '
import { readFileSync } from "node:fs";
import { parseLaCycleConfig } from "/usr/local/libexec/x-reader-la-cycle/src/lib/x-reader-la-cycle.ts";
const c = parseLaCycleConfig(JSON.parse(readFileSync("/etc/x-reader-la-cycle/cycle.json", "utf8")));
console.log(`cycle.json enabled=${c.enabled} authors=${c.authors.length} backup=${c.backup?.enabled ? "on" : "off"} backupAuthors=${c.backup?.authors.length ?? 0} priority=${c.backup?.priority.length ?? 0}`);'
key=/etc/x-reader-la-cycle/push.key
if [[ -e $key || -L $key ]]; then
  [[ ! -L $key && -f $key ]]
  [[ $(stat -c '%U:%G %a %h' "$key") == 'root:root 600 1' ]]
fi
systemctl daemon-reload
sha256sum SHA256SUMS
