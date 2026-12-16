# 香港 VPS 的 Web 切换与耗时采集

基线 02b0a41，2026-12-14 SGT 核对过 release 标记、Caddy 2.6.2、Web unit 路径、监听和调度。上次诊断记录 06:03:27、:29 共四条到 Next 的 connection refused，与集中重启重合。2 vCPU、约 3.6 GiB 内存，短窗有换页，未证实持续饱和。保留现有资源控制。双 Web 仅在切换期并存，预检关注可用内存、swap 和磁盘，未在生产测量切换期峰值或提速。

## 调度审计

下表以脚本默认值为主，环境可覆盖。T 是各循环原先首次调用的时刻，随服务启动、连接及回补耗时变化。发布前 17 个服务同批 restart，多个启动轮和 60 秒循环容易聚集，整点还可能与 5、15 分钟任务和简报相遇。cron 的宿主负载不能据此归因给某一作业。现在 Web 单独预启动，其余按原单实例方式重启，trader 一直独立。除两项标明偏移外，前后相同。

|signal-hub- 服务|原时刻或频率 → 新时刻，保护条件|
|---|---|
|web|请求驱动，原随 worker 重启 → 先启动候选，复验再排空旧实例|
|alpha-summary|摘要缓存预热 T → T+37s，完成后仍等 35 分钟或配置值，保留缓存判断、running、停机和 --once 立即执行|
|telegram|仅媒体清理 T+6h×n → T+83s+6h×n，串行处理到期轮次，仍按运行时的保留天数和文件时间。实时监听、1s 差分、5min 回补和翻译原样|
|daily-brief|上海 00/08/16 时，盘中 45min，失败重试默认 15min 且让位给下一场|
|stocks-cache|现为海力士推送，启动及每轮结束后 60s|
|monitor985|实时、60s 补漏、1h 名单同步|
|tiger-holdings|启动及完成后 60s|
|holding-monitor|60s，慢轮至少等 1s|
|market-volatility-rest|60s、扩展 3min、日开价独立 60s 和退避，SGT 零点口径保留|
|market-volatility-ws|常连，排名刷新 30min，异常 3–60s 退避|
|market-squeeze|60s 扫描|
|market-opportunity|60s 主循环，信号和重点币各 5min，尽调 15min，旧 AI 仅开启时按 nextCheckAt 或 700s；整点和 15min 确认不移|
|watchdog|60s|
|web-push|5s，禁用或配置异常时 10s 心跳|
|x-pipeline|实时 6551，20s 心跳|
|x-owned-reader|生产约定 16min，沿用持久化调度、暂停、分层和限额|
|eqn-news|独立 WSS，15s 检查，按频道 15/30/120s 补漏|
|trader|独立 Python，poll 等待 10s，未纳入发布|

偏移取在启动后首个整分钟两侧，避开 :00、:15、:30、:45 附近的常见启动相位。每次进程冷启重新安排一轮，停机期间无跨进程补跑。连续短于偏移的进程可能来不及执行，不能承诺跨崩溃恰好一次。不会并行追赶，也不重排既有交易、结算、告警或数据库任务。

系统层只看到 auto-update.timer 启用，每五分钟 :00，AccuracySec=15s、随机 0–10s、Persistent，仍只查 origin/main。translation-watch.timer 禁用，模板开机 2min 后每 4h，不启用。用户级未见同名 timer。ubuntu/root crontab 仅见其他作业每分钟三条、每五分钟两条，/etc/crontab 与 /etc/cron.d 未命中 signal-hub，无法排除间接封装。复核时只列计划，不打印命令参数。

```bash
systemctl list-unit-files 'signal-hub*timer'
systemctl list-timers --all 'signal-hub*'
systemctl --user list-timers --all 'signal-hub*'
{ crontab -l; sudo -n crontab -l; } 2>/dev/null | awk '!/^#/ && NF>5 {print $1,$2,$3,$4,$5,($0~/signal-hub/?"hub":"other")}'
sudo -n grep -l signal-hub /etc/crontab /etc/cron.d/* || true
```

## 安全审查和本地测试

只审查请在独立工作树、Node 24、无生产环境文件或真实运行目录下执行。不要 source 部署入口。测试用临时 Git 仓库替换 sudo、systemctl、网络、磁盘路径和构建，绝不使用线上 unit。执行 bash -n 只检查语法。分支没有 GitHub 发布工作流。合并 main 会触发既有 timer，首次接入必须先安排维护。

```bash
git diff 02b0a41...HEAD -- deploy scripts src docs
for f in scripts/{auto-update-vps,deploy-vps,web-slots}.sh; do bash -n "$f" || exit; done
for t in scripts/{deploy-vps,deploy-vps-rollback-state,deploy-vps.integration,deployment-lock,auto-update-vps,auto-update-vps.integration,probe-web,background-phase,web-timing}.test.mjs; do
  node --experimental-strip-types --experimental-transform-types "$t" || exit
done
```

## 维护窗口的共同前提

接入、回滚和撤销都先停止 timer，查询 oneshot 的 ActiveState 并取得部署锁。只有查询成功且状态为 inactive 或 failed 才可继续。若为 failed，先查看 journal 确认原因，保留事故记录，经确认需要清除 systemd 的失败状态或启动速率限制时才用 `sudo -n systemctl reset-failed signal-hub-auto-update.service`。它不会删除 .signal-hub-auto-update-attempt（抑制相同 SHA 重试）或 .signal-hub/web-transition（中断恢复保护）。不要清标记绕过检查。若候选 Web 槽本身 failed，先检查对应 unit 的日志和端口，排障并另行批准后再对该空闲槽 reset-failed，绝不能把 failed 槽当成可直接复用的 inactive 槽。

更新器持有自身锁和部署锁之后才判断中断记录与当前版本。手动发布期间的 timer 检查会正常跳过。继承的文件描述符 9 在拉取、脚本重新执行和切换时保持同一把锁。首次从旧版拉取时仍由旧入口先取得部署锁，新版接管并复核。第一次更新前应严格执行下节维护窗口，避免旧版检查和手动操作并发。

## 首次接入（仅获发布授权后）

在 VPS 用 ubuntu 操作，需现有非交互 sudo 可管理这些 unit、安装 /etc 下文件、创建静态目录和 reload caddy。不给 Web 新的 root 权限。以下仅适用已运行 3000、单域名第一站点、第二站点重定向、已有 current 和版本 API 的这台机器。空机先按原运维流程准备健康基线。先暂停 timer，确认无在途更新及手动发布。本地在已核准提交上按下列清单导出，授权后单独传输、核对摘要，在 VPS 上用 ubuntu 解包到新的只读审查目录 R，保留路径。共 8 个文件，R 不需要 node_modules 或环境文件，不提前改线上检出。命令分段人工核对，任一步异常暂停。

```bash
# 仅在本地独立工作树导出，先核准 git rev-parse HEAD
git archive -o /tmp/hub-reviewed.tar HEAD deploy/caddy/hub-{3000,3001} deploy/caddy/hub.caddy deploy/systemd/web-{3000,3001}.conf scripts/{web-slots.sh,probe-web.mjs} src/lib/admin-auth.ts
sha256sum /tmp/hub-reviewed.tar
```

```bash
# 仅在 VPS 授权窗口，人工比对上一步的摘要。若 R 已存在，先核实内容，不要覆盖
sha256sum /home/ubuntu/hub-reviewed.tar
mkdir -m700 /home/ubuntu/hub-reviewed
tar -xf /home/ubuntu/hub-reviewed.tar -C /home/ubuntu/hub-reviewed
chmod -R a-w /home/ubuntu/hub-reviewed
```

```bash
set -euo pipefail
cd /home/ubuntu/signal-hub
R=/home/ubuntu/hub-reviewed
sudo -n systemctl stop signal-hub-auto-update.timer
update_state=$(systemctl show -p ActiveState --value signal-hub-auto-update) || { echo "Cannot query updater" >&2; exit 1; }
case "$update_state" in
  inactive|failed) ;;
  *) echo "Updater busy or unknown" >&2; exit 1 ;;
esac
exec 9>.signal-hub-deploy.lock
flock -n 9
old=$(readlink -f ../signal-hub-current)
cat "$old/.release-commit"
systemctl show signal-hub-web -p MainPID -p WorkingDirectory -p DropInPaths
systemctl is-enabled signal-hub-web
ss -Hltnp 'sport = :3000 or sport = :3001'
test -z "$(ss -Hltn 'sport = :3001')"
free -m; df -h . /var/lib
caddy version
u=/etc/systemd/system/signal-hub-web
test ! -e .signal-hub/web-transition
for f in /etc/caddy/{Caddyfile.before-hub,hub-live,hub-host,hub-3000,hub-3001,hub.caddy} \
  "$u-green.service" "$u-green.service.d" "$u.service.d/zzzzz-slot.conf" \
  "$u.service.d/zzzzzzz-exit-143.conf" \
  /var/lib/signal-hub-static ../signal-hub-web-{3000,3001}; do
  [[ ! -e "$f" && ! -L "$f" ]] || { echo "Unexpected existing path $f" >&2; exit 1; }
done
# 在改动任何配置前验证旧版，旧 Next 无须提供新指标或端口头
source "$R/scripts/web-slots.sh"
NODE_BIN=/usr/bin/node
APP_DIR=$R
web_probe 3000 "$old"
APP_DIR=$PWD
sudo -n cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-hub
sudo -n install -d -m 0755 -o ubuntu -g ubuntu /var/lib/signal-hub-static
test ! -e /var/lib/signal-hub-static/3000
test -z "$(find "$old/.next/static" -type l -print -quit)"
cp -R "$old/.next/static" /var/lib/signal-hub-static/3000
chmod -R a+rX /var/lib/signal-hub-static/3000
ln -s "$old" ../signal-hub-web-3000
sudo -n cp -a "$u.service" "$u-green.service"
sudo -n cp -a "$u.service.d" "$u-green.service.d"
sudo -n install -m644 "$R/deploy/systemd/web-3000.conf" "$u.service.d/zzzzz-slot.conf"
sudo -n install -m644 "$R/deploy/systemd/web-3001.conf" "$u-green.service.d/zzzzz-slot.conf"
sudo -n systemctl daemon-reload
systemctl show signal-hub-web signal-hub-web-green -p WorkingDirectory -p DropInPaths -p SuccessExitStatus
for unit in signal-hub-web signal-hub-web-green; do
  test "$(systemctl show "$unit" -p SuccessExitStatus --value)" = 143
done
sudo -n install -m644 "$R"/deploy/caddy/hub* /etc/caddy/
sudo -n ln -s hub-3000 /etc/caddy/hub-live
sudo -n awk 'NR==1 && $1~/^[A-Za-z0-9.-]+$/ {print $1}' /etc/caddy/Caddyfile | sudo -n tee /etc/caddy/hub-host >/dev/null
sudo -n chmod 644 /etc/caddy/hub-host
test -s /etc/caddy/hub-host
sudo -n sed -i -E 's|^([[:space:]]*)reverse_proxy 127\.0\.0\.1:3000[[:space:]]*$|\1import /etc/caddy/hub-live|' /etc/caddy/Caddyfile
sudo -n grep -q 'import /etc/caddy/hub-live' /etc/caddy/Caddyfile
sudo -n -u caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo -n systemctl reload caddy
# 此时端口头由 Caddy 写入，探针从 R 运行，静态对照路径从真实 APP_DIR 解析
APP_DIR=$R
web_probe 3000 "$old"
APP_DIR=$PWD
edge_probe 3000
exec 9>&-
```

保留原 EnvironmentFile（含独立新闻和交易配置）、安全设置与超时。两个槽位模板设置工作目录、端口、指标标记和成功退出码 143。今后基础 unit 或 drop-in 有变化要同步两边。首次接入不重启 Web，旧进程仍在原 release，重启会从固定链接启动。接入失败且尚未切走 3000 时，用下文撤销步骤。

经批准合并 main 后，在确认目标提交与检查通过的版本一致、无其他发布后，才可恢复原 timer（Persistent 可能立即检查）。不手工触发新任务。已有更新脚本会快进后重新执行部署，安装、全测、lint、build 在候选目录进行。已有失败标记会拦住同版本重试，需另行授权手动执行原部署入口。不要清理运行目录或放松 owned-reader 判定。

```bash
sudo -n systemctl start signal-hub-auto-update.timer
systemctl list-timers --all signal-hub-auto-update.timer
journalctl -u signal-hub-auto-update -n 60 --no-pager
```

## 已接入的网页槽补充退出码 143（事项 66 P0）

Next.js 收到 SIGTERM 并完成清理后可能主动退出，返回数值 143。两槽的 `SuccessExitStatus=143` 将这种退出记为成功。它也会接受非计划的 143，仍需监控异常重启。其他错误码、超时和 SIGKILL 保留原判定。不得自动清除失败状态。

常规发布不会重装网页槽模板。首次接入使用上面的新版模板即可。香港原有两个 `zzzzz-slot.conf` 与 `2ee7ea3` 的模板一致，另有定制配置，保留原文件。此次在两个网页槽的 `.service.d/` 目录各加一份独立的 `zzzzzzz-exit-143.conf`。

仅在获批窗口操作。先核对两槽的 `DropInPaths`、`SuccessExitStatus`、主进程及模板差异。确认无在途切换后执行一次，不重启在服进程。

```bash
set -euo pipefail
units=(signal-hub-web.service signal-hub-web-green.service)
for unit in "${units[@]}"; do
  dest="/etc/systemd/system/$unit.d/zzzzzzz-exit-143.conf"
  test -d "${dest%/*}"
  test ! -e "$dest"
  test ! -L "$dest"
  codes=$(systemctl show "$unit" -p SuccessExitStatus --value)
  test -z "$codes"
done
for unit in "${units[@]}"; do
  dest="/etc/systemd/system/$unit.d/zzzzzzz-exit-143.conf"
  printf '[Service]\nSuccessExitStatus=143\n' | sudo -n install -o root -g root -m 0644 /dev/stdin "$dest"
  printf '[Service]\nSuccessExitStatus=143\n' | cmp - "$dest"
done
sudo -n systemctl daemon-reload
systemctl show "${units[@]}" -p Id -p DropInPaths -p SuccessExitStatus -p NeedDaemonReload -p MainPID
```

确认两槽均为 `SuccessExitStatus=143`、`NeedDaemonReload=no`，在服 PID 不变。下一次自然切换后，按下节核对新旧槽。失败时保留现场报告。单独回退本项时，经批准核对文件内容后仅撤去两份独立配置，再重载并核对原值。日后改用新版模板时一并撤去独立配置。

## 切换顺序和验证

1. 部署锁覆盖拉取到清理。未接入、旧端口或当前版本不匹配、空闲槽被占用都会中止。按非活动端口更新静态文件和固定 release 链接，写入 .signal-hub/web-transition 三行（旧端口、旧目录、新目录）。启用候选 Web，最多 15 次检查，每次网络上限 4s、间隔 2s。核对 systemd PID、cwd、环回端口、登录页完整 HTML 和经认证的构建版本。检查只在 VPS 本地生成会话，不向外转发。
2. 候选达标后才原子换 current 并按原单元重启后台，保留原登录、feed、Web Push、6551 和自有读者检查以及连续三次服务稳定条件。此阶段 current 可能领先于对外版本，两版需兼容同一数据与会话。本次无数据库变更。旧 Web 和旧静态目录始终固定，不能在此时手动重启任何 worker。
3. Caddy 用 hub-live 相对链接选择端口，原子改链后 reload。在本机按站点域名用可信 TLS 访问 /login，校验 200、X-Hub-Port 及静态 JS 内容。旧端口连接等到清零或 30s 截止，再次核对 PID、版本、响应和静态文件。SSE 等超长连接可能重连。最后停用旧槽并把记录移至 web-previous。两代静态文件以端口分目录，下一次复用非活动槽会淘汰更旧页面的资源，长期开着的标签页仍需按更新提示刷新。
4. ERR、EXIT、TERM、INT、HUP 在提交点前回滚。若新路由可能已经生效，先验旧端并切回，复验通过才排空和停用候选。恢复路由失败保留双 Web 和记录，需人工核对。强杀、掉电、提交点后停止旧槽失败也会留下记录，两个入口拒绝继续发布。systemd enabled 状态、固定目录和 Caddy 文件使已切换目标可在重启后保留。没有为双实例同时崩溃、主机重启期间或数据库不兼容提供零中断保证。

以下网络验收命令仅限授权上线窗口。查看日志时不得外传原始业务内容或任何环境文件。

```bash
cd /home/ubuntu/signal-hub
APP_DIR=$PWD; NODE_BIN=/usr/bin/node
source scripts/web-slots.sh
port=$(readlink /etc/caddy/hub-live); port=${port#hub-}
unit=$(slot_unit "$port")
active=$(readlink -f ../signal-hub-current)
cat "$active/.release-commit"
systemctl is-enabled "$unit"
web_probe "$port" "$active" && edge_probe "$port"
# 发布完成后，旧槽应为 inactive、Result=success、MainPID=0，旧端口无监听
case "$port" in 3000) old_port=3001 ;; 3001) old_port=3000 ;; *) exit 1 ;; esac
systemctl show "$(slot_unit "$old_port")" -p ActiveState -p Result -p MainPID -p ExecMainCode -p ExecMainStatus
ss -Hltn "sport = :$old_port"
systemctl list-units --type=service --state=running 'signal-hub-*'
journalctl -u "$unit" -u caddy --since '10 minutes ago' --no-pager
test ! -e .signal-hub/web-transition
```

## 中断恢复或退回上一版

先停 timer 并确认更新进程退出，禁止和自动回滚并发。trader 独立不动。以原部署清单、.env.local 与 unit 实际状态共同决定恢复范围。web-push 仅 WEB_PUSH_ENABLED 严格为 true，x-pipeline 看 X_6551_WS_ENABLED，x-owned-reader 看 X_OWNED_READER_ENABLED（后两者接受 1、true、yes、on）。eqn-news 由独立配置管理，仅恢复原先在运行的单元。三项环境开关以本机 .env.local 为准，若另有环境覆盖则停下人工复核。四个可选项都须确认此前已启用且需要运行，脚本再筛选当前 enabled 且 active 的单元。禁用、缺失或停机的可选项不会被拉起。若与原清单不一致，在恢复前人工查明原因；涉及配置或启停变更另行审批。以下命令还需 sudo 只读核对各 MainPID 的工作目录，应全部指向 release 实体。若开关、凭据、工作目录约定、worker 清单或数据库变更，先独立审查恢复范围。核对记录里的目标 SHA、链接和目录仍存在，失败重试可能已复用槽位，校验不符不能强切。恢复入口使用当前检出中的工具，回退的是运行版本。不要回退 Git main 或清理失败标记。

```bash
set -euo pipefail
cd /home/ubuntu/signal-hub
sudo -n systemctl stop signal-hub-auto-update.timer
update_state=$(systemctl show -p ActiveState --value signal-hub-auto-update) || { echo "Cannot query updater" >&2; exit 1; }
case "$update_state" in
  inactive|failed) ;;
  *) echo "Updater busy or unknown" >&2; exit 1 ;;
esac
exec 9>.signal-hub-deploy.lock; flock -n 9
APP_DIR=$PWD; NODE_BIN=/usr/bin/node
source scripts/web-slots.sh
j=.signal-hub/web-transition
if [[ ! -e "$j" ]]; then j=.signal-hub/web-previous; fi
test -f "$j"
mapfile -t state < "$j"
test "${#state[@]}" = 3
p=${state[0]}; old=${state[1]}; new=${state[2]}
u=$(slot_unit "$p"); q=$((6001-p)); v=$(slot_unit "$q")
test "$(readlink -f "$APP_DIR-web-$p")" = "$old"
test "$(readlink -f "$APP_DIR-web-$q")" = "$new"
active=$(readlink -f ../signal-hub-current)
[[ "$old" != "$new" && ( "$active" == "$old" || "$active" == "$new" ) ]]
cat "$old/.release-commit" "$new/.release-commit"
# 核对 old 是批准回退的版本，核实旧版后台清单及开关。普通回滚也先写入中断保护
if [[ "$j" == .signal-hub/web-previous ]]; then
  mv -T "$j" .signal-hub/web-transition
  j=.signal-hub/web-transition
fi
sudo -n systemctl enable --now "$u"
for n in {1..15}; do web_probe "$p" "$old" && break; sleep 2; done
web_probe "$p" "$old"
route_web "$p"
drain_web "$q"
edge_probe "$p"
ln -s "$old" "../signal-hub-current.restore-$$"
mv -Tf "../signal-hub-current.restore-$$" ../signal-hub-current
# 恢复清单。只打印 unit 名，避免读取或打印其他配置值
workers=(signal-hub-{stocks-cache,alpha-summary,daily-brief,telegram,monitor985,tiger-holdings,holding-monitor,market-volatility-rest,market-volatility-ws,market-squeeze,market-opportunity,watchdog})
optional=$(env -i "$NODE_BIN" --env-file=.env.local -e '
  const env = process.env;
  const on = value => ["1","true","yes","on"].includes((value || "").trim().toLowerCase());
  if (env.WEB_PUSH_ENABLED === "true") console.log("signal-hub-web-push");
  if (on(env.X_6551_WS_ENABLED)) console.log("signal-hub-x-pipeline");
  if (on(env.X_OWNED_READER_ENABLED)) console.log("signal-hub-x-owned-reader");
  console.log("signal-hub-eqn-news");
') || exit 1
while read -r worker; do
  enabled=$(systemctl show -p UnitFileState --value "$worker") || exit 1
  running=$(systemctl show -p ActiveState --value "$worker") || exit 1
  if [[ "$enabled" == enabled && "$running" == active ]]; then
    workers+=("$worker")
  else
    printf 'Skip optional unit, verify manually: %s\n' "$worker"
  fi
done <<< "$optional"
check_worker() {
  local pid enabled
  enabled=$(systemctl show -p UnitFileState --value "$1") || return 1
  [[ "$enabled" == enabled ]] && systemctl is-active --quiet "$1" || return 1
  pid=$(systemctl show -p MainPID --value "$1") || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  worker_dir=$(sudo -n readlink -e "/proc/$pid/cwd") || return 1
  [[ "$worker_dir" == "$old" || "$worker_dir" == "$new" ]]
}
restore=()
for worker in "${workers[@]}"; do
  check_worker "$worker" || exit 1
  if [[ "$worker_dir" != "$old" ]]; then restore+=("$worker"); fi
done
if (( ${#restore[@]} )); then
  printf 'Review restart list: %s\n' "${restore[@]}"
  read -r -p '确认清单与权限后键入 RESTORE 继续 ' answer
  test "$answer" = RESTORE
  for worker in "${restore[@]}"; do check_worker "$worker" || exit 1; done
  sudo -n systemctl try-restart "${restore[@]}"
fi
for worker in "${workers[@]}"; do
  check_worker "$worker" && [[ "$worker_dir" == "$old" ]] || exit 1
done
web_probe "$p" "$old"
edge_probe "$p"
sudo -n systemctl disable --now "$v"
systemctl list-units --type=service --state=running 'signal-hub-*'
# 确认全部恢复后归档记录
mv -T "$j" .signal-hub/web-restored
exec 9>&-
```

回滚后保持 timer 停止，直至修复获批。如回滚日志中有 daemon-reload 失败，先查明原因，经批准后重新执行 `sudo -n systemctl daemon-reload` 并核实单元定义生效，再继续。若恢复中断，保留 web-transition，排除问题后从本节开头重新核验。不要在未经核实的情况下重启清单内的单元。

## 撤销接入及再次接入

仅适用于已经创建 Caddyfile.before-hub 且此后无其他站点、unit 和静态目录变更的接入。先确认健康流量与 current 均在 3000，若已切至 3001 先按上节回退。若在首次预检中断且还未创建备份，不执行下列归档。核对以下路径均由本次接入创建，避免移动他人配置。目录归档保留在 root 专用位置，不能随交付单外传。

```bash
set -euo pipefail
cd /home/ubuntu/signal-hub
sudo -n systemctl stop signal-hub-auto-update.timer
update_state=$(systemctl show -p ActiveState --value signal-hub-auto-update) || { echo "Cannot query updater" >&2; exit 1; }
case "$update_state" in
  inactive|failed) ;;
  *) echo "Updater busy or unknown" >&2; exit 1 ;;
esac
exec 9>.signal-hub-deploy.lock; flock -n 9
test ! -e .signal-hub/web-transition
R=/home/ubuntu/hub-reviewed
source "$R/scripts/web-slots.sh"
NODE_BIN=/usr/bin/node
APP_DIR=$R
old=$(readlink -f ../signal-hub-current)
web_probe 3000 "$old"
APP_DIR=$PWD
u=/etc/systemd/system/signal-hub-web
if [[ -L /etc/caddy/hub-live ]]; then test "$(readlink /etc/caddy/hub-live)" = hub-3000; fi
if systemctl is-active --quiet signal-hub-web-green; then exit 1; fi
test -z "$(ss -Hltn 'sport = :3001')"
sudo -n -u caddy caddy validate --config /etc/caddy/Caddyfile.before-hub --adapter caddyfile
sudo -n cp -a /etc/caddy/Caddyfile.before-hub /etc/caddy/Caddyfile
sudo -n systemctl reload caddy
# 旧代理没有 X-Hub-Port，仍须验证本机 TLS 和登录页
host=$(sudo -n awk 'NR==1 && $1~/^[A-Za-z0-9.-]+$/ {print $1}' /etc/caddy/Caddyfile)
test -n "$host"
test "$(curl -q -fsS --noproxy '*' --max-time 6 --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$host/login")" = 200
if [[ -f "$u-green.service" ]]; then sudo -n systemctl disable --now signal-hub-web-green; fi
backup=$(sudo -n mktemp -d /var/backups/hub-retired.XXXXXXXX)
echo "$backup"
for f in "$u.service.d/zzzzz-slot.conf" "$u.service.d/zzzzzzz-exit-143.conf" "$u-green.service" "$u-green.service.d" \
  /etc/caddy/{hub-live,hub-host,hub-3000,hub-3001,hub.caddy} \
  ../signal-hub-web-{3000,3001} /var/lib/signal-hub-static /etc/caddy/Caddyfile.before-hub; do
  if [[ -e "$f" || -L "$f" ]]; then sudo -n mv -T "$f" "$backup/${f##*/}"; fi
done
sudo -n systemctl daemon-reload
test "$(systemctl show -p WorkingDirectory --value signal-hub-web)" = /home/ubuntu/signal-hub-current
APP_DIR=$R
web_probe 3000 "$old"
APP_DIR=$PWD
exec 9>&-
```

撤销不删除 release、.signal-hub 或 R。归档中断时先按打印的备份路径核对已移动项目，确保 Caddy 已使用原配置、3000 正常，再补齐归档并 daemon-reload。再次接入可复用经校验的相同 R，若版本变化需另建目录并相应改 R。重新从首次接入的暂停 timer、加锁和路径预检开始，不能直接恢复 timer。

若要**彻底放弃双端口并恢复自动更新**，必须在 timer 保持停止时先经批准在 main 提交 revert，撤回双端口发布依赖，并核验远端 main 和 VPS 将执行的更新入口均已恢复单端口兼容。仅撤销 Caddy 和 unit 会让后续双端口预检失败。完成上述归档、复验 3000 与静态文件、核对版本和失败记录后，才可另行批准恢复 timer。本手册没有执行 revert 或授权发布。

## 响应耗时

仅生产 Web 设置 SIGNAL_HUB_WEB_PORT，Node diagnostics_channel 从 HTTP 请求开始到 ServerResponse finish 计时，含渲染、流式正文及向本机代理写出，无法覆盖 Caddy 到客户端、TLS、浏览器加载。2xx 完成才记，异常中断、未结束的 SSE、重定向、静态资源和未知路径跳过。包含部署探测和 RSC 请求。只允许构建 manifest 中的页面和 API 模板，动态 ID、文件名和币种回写为占位符，不记原始 URL、query、IP、cookie、请求头或正文。异步队列每端口最多 512 条，拥塞或磁盘失败会丢样并告警，进程退出可能损失尾部样本。

两端口各 4 MiB 当前文件和一个 .1 备份，共约 16 MiB。目录 0700，日志 0600，ubuntu 在当前 release 下只读汇总，按路径合并状态和两个端口，用升序第 ceil(n×p) 项。忽略坏行和当前构建不再识别的路由，轮转同时读取可能遇到边界误差。不要把原始日志发群。

```bash
cd /home/ubuntu/signal-hub-current
du -h .signal-hub/web-timing
node --experimental-strip-types scripts/web-percentiles.mjs .signal-hub/web-timing/*.jsonl*
```
