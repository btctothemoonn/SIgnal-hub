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
for t in scripts/{deploy-vps,deploy-vps-rollback-state,deploy-vps.integration,auto-update-vps,auto-update-vps.integration,background-phase,web-timing}.test.mjs; do
  node --experimental-strip-types --experimental-transform-types "$t" || exit
done
```

## 首次接入（仅获发布授权后）

在 VPS 用 ubuntu 操作，需现有非交互 sudo 可管理这些 unit、安装 /etc 下文件、创建静态目录和 reload caddy。不给 Web 新的 root 权限。以下仅适用已运行 3000、单域名第一站点、第二站点重定向、已有 current 和版本 API 的这台机器。空机先按原运维流程准备健康基线。先暂停 timer，确认无在途更新及手动发布。将经独立审查的本分支 deploy 目录与 scripts/web-slots.sh、probe-web.mjs、src/lib/admin-auth.ts 按路径放在单独的只读审查目录（例如用 git archive 导出），不提前改线上检出。命令分段人工核对，任一步异常暂停。

```bash
set -euo pipefail
cd /home/ubuntu/signal-hub
R=/home/ubuntu/hub-reviewed
sudo -n systemctl stop signal-hub-auto-update.timer
test "$(systemctl show -p ActiveState --value signal-hub-auto-update)" = inactive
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
test ! -e /etc/caddy/hub-live
test ! -e /etc/systemd/system/signal-hub-web-green.service
sudo -n cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-hub
sudo -n install -d -m 0755 -o ubuntu -g ubuntu /var/lib/signal-hub-static
test ! -e /var/lib/signal-hub-static/3000
test -z "$(find "$old/.next/static" -type l -print -quit)"
cp -R "$old/.next/static" /var/lib/signal-hub-static/3000
chmod -R a+rX /var/lib/signal-hub-static/3000
ln -s "$old" ../signal-hub-web-3000
u=/etc/systemd/system/signal-hub-web
sudo -n cp -a "$u.service" "$u-green.service"
sudo -n cp -a "$u.service.d" "$u-green.service.d"
sudo -n install -m644 "$R/deploy/systemd/web-3000.conf" "$u.service.d/zzzzz-slot.conf"
sudo -n install -m644 "$R/deploy/systemd/web-3001.conf" "$u-green.service.d/zzzzz-slot.conf"
sudo -n systemctl daemon-reload
systemctl show signal-hub-web signal-hub-web-green -p WorkingDirectory -p DropInPaths
sudo -n install -m644 "$R"/deploy/caddy/hub* /etc/caddy/
sudo -n ln -s hub-3000 /etc/caddy/hub-live
sudo -n awk 'NR==1 && $1~/^[A-Za-z0-9.-]+$/ {print $1}' /etc/caddy/Caddyfile | sudo -n tee /etc/caddy/hub-host >/dev/null
sudo -n chmod 644 /etc/caddy/hub-host
test -s /etc/caddy/hub-host
sudo -n sed -i -E 's|^([[:space:]]*)reverse_proxy 127\.0\.0\.1:3000[[:space:]]*$|\1import /etc/caddy/hub-live|' /etc/caddy/Caddyfile
sudo -n grep -q 'import /etc/caddy/hub-live' /etc/caddy/Caddyfile
sudo -n -u caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo -n systemctl reload caddy
source "$R/scripts/web-slots.sh"
NODE_BIN=/usr/bin/node
APP_DIR=$R
web_probe 3000 "$old"
APP_DIR=$PWD
edge_probe 3000
exec 9>&-
```

保留原 EnvironmentFile（含独立新闻和交易配置）、安全设置与超时，两个 unit 最后一个 drop-in 只改工作目录、端口及指标标记。今后基础 unit 或 drop-in 有变化要同步两边。首次接入不重启 Web，旧进程仍在原 release，重启会从固定链接启动。接入失败且尚未切走 3000 时，用下文撤销步骤。

经批准合并 main 后，在确认目标提交与检查通过的版本一致、无其他发布后，才可恢复原 timer（Persistent 可能立即检查）。不手工触发新任务。已有更新脚本会快进后重新执行部署，安装、全测、lint、build 在候选目录进行。已有失败标记会拦住同版本重试，需另行授权手动执行原部署入口。不要清理运行目录或放松 owned-reader 判定。

```bash
sudo -n systemctl start signal-hub-auto-update.timer
systemctl list-timers --all signal-hub-auto-update.timer
journalctl -u signal-hub-auto-update -n 60 --no-pager
```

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
systemctl list-units --type=service --state=running 'signal-hub-*'
journalctl -u "$unit" -u caddy --since '10 minutes ago' --no-pager
test ! -e .signal-hub/web-transition
```

## 中断恢复或退回上一版

先停 timer 并确认更新进程退出，禁止和自动回滚并发。以下为本次 18 服务拓扑，16 个后台单元原来都 active，trader 独立不动。若开关、凭据、worker 清单或数据库变更，先独立审查恢复范围。核对记录里的目标 SHA、链接和目录仍存在，失败重试可能已复用槽位，校验不符不能强切。恢复入口使用当前检出中的工具，回退的是运行版本。不要回退 Git main 或清理失败标记。

```bash
set -euo pipefail
cd /home/ubuntu/signal-hub
sudo -n systemctl stop signal-hub-auto-update.timer
test "$(systemctl show -p ActiveState --value signal-hub-auto-update)" = inactive
exec 9>.signal-hub-deploy.lock; flock -n 9
APP_DIR=$PWD; NODE_BIN=/usr/bin/node
source scripts/web-slots.sh
j=.signal-hub/web-transition
if [[ ! -e "$j" ]]; then j=.signal-hub/web-previous; fi
mapfile -t state < "$j"
p=${state[0]}; old=${state[1]}; new=${state[2]}
u=$(slot_unit "$p"); q=$((6001-p)); v=$(slot_unit "$q")
test "$(readlink -f "$APP_DIR-web-$p")" = "$old"
test "$(readlink -f "$APP_DIR-web-$q")" = "$new"
cat "$old/.release-commit" "$new/.release-commit"
# 人工核对 old 是批准回退的版本后才继续
sudo -n systemctl enable --now "$u"
for n in {1..15}; do web_probe "$p" "$old" && break; sleep 2; done
web_probe "$p" "$old"
route_web "$p"
drain_web "$q"
edge_probe "$p"
ln -s "$old" "../signal-hub-current.restore-$$"
mv -Tf "../signal-hub-current.restore-$$" ../signal-hub-current
# 确认本次曾经切换后台时才执行以下 restart。仅候选启动失败跳过。
sudo -n systemctl restart signal-hub-{stocks-cache,alpha-summary,daily-brief,telegram,monitor985,tiger-holdings,holding-monitor,market-volatility-rest,market-volatility-ws,market-squeeze,market-opportunity,watchdog,web-push,x-pipeline,x-owned-reader,eqn-news}
web_probe "$p" "$old"
edge_probe "$p"
sudo -n systemctl disable --now "$v"
systemctl list-units --type=service --state=running 'signal-hub-*'
# 确认全部恢复后归档记录
mv -T "$j" .signal-hub/web-restored
exec 9>&-
```

回滚后保持 timer 停止，直至修复获批。需要撤销首次接入时，先核对流量、current 和健康实例全在 3000、绿色槽已停用、未发生其他站点配置变更。如仍在 3001，先按上节安全退到 3000。

```bash
sudo -n cp -a /etc/caddy/Caddyfile.before-hub /etc/caddy/Caddyfile
sudo -n -u caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo -n systemctl reload caddy
sudo -n mv /etc/systemd/system/signal-hub-web.service.d/zzzzz-slot.conf /etc/systemd/system/signal-hub-web.service.d/zzzzz-slot.conf.off
sudo -n systemctl daemon-reload
systemctl show signal-hub-web -p WorkingDirectory
```

## 响应耗时

仅生产 Web 设置 SIGNAL_HUB_WEB_PORT，Node diagnostics_channel 从 HTTP 请求开始到 ServerResponse finish 计时，含渲染、流式正文及向本机代理写出，无法覆盖 Caddy 到客户端、TLS、浏览器加载。2xx 完成才记，异常中断、未结束的 SSE、重定向、静态资源和未知路径跳过。包含部署探测和 RSC 请求。只允许构建 manifest 中的页面和 API 模板，动态 ID、文件名和币种回写为占位符，不记原始 URL、query、IP、cookie、请求头或正文。异步队列每端口最多 512 条，拥塞或磁盘失败会丢样并告警，进程退出可能损失尾部样本。

两端口各 4 MiB 当前文件和一个 .1 备份，共约 16 MiB。目录 0700，日志 0600，ubuntu 在当前 release 下只读汇总，按路径合并状态和两个端口，用升序第 ceil(n×p) 项。忽略坏行和当前构建不再识别的路由，轮转同时读取可能遇到边界误差。不要把原始日志发群。

```bash
cd /home/ubuntu/signal-hub-current
du -h .signal-hub/web-timing
node --experimental-strip-types scripts/web-percentiles.mjs .signal-hub/web-timing/*.jsonl*
```
