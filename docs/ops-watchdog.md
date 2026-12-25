# Signal Hub 运行看门狗

`signal-hub-watchdog` 每 60 秒读取系统健康快照。设置页健康面板和看门狗使用相同的 `getSystemHealthSnapshot` 与 systemd 读数。部署脚本管理该单元，资源上限为 192 MiB 内存与 25% CPU（10% 时一轮健康快照要算好几秒，会把期间写入的推送心跳误判为超前）。

## 检查项

| 项目 | 判定来源 |
| --- | --- |
| 常驻服务 | `systemctl is-active` 和服务注册表。EquationNews 在 active 或 enabled 时纳入。 |
| 合约持仓监控 | 沿用持仓状态库的错误和最后成功时间，超过 3 分钟过期。 |
| EquationNews | 10 分钟内心跳及消息仍有更新，且已连接。部分来源错误为 warning。 |
| 做单决策 | 读取行情库的 `opportunity` 心跳，沿用行情 worker 健康视图（默认 3 分钟）。 |
| 发布磁盘 | 查看部署目录所在文件系统对普通用户可用的空间。低于 10 GiB 为 warning，低于 8 GiB 为 error，自动更新脚本在 8 GiB 以下跳过构建。 |
| 自动发布 | 对比 `.signal-hub-auto-update-attempt` 和当前 release 的 `.release-commit`。没有发布进行时，如果待发布提交与运行提交不同，且经 Git 验证并非运行提交的祖先，判为失败或中断。 |
| 发布耗时 | 自动更新单元处于 activating 或 active 时，读取状态开始时间，满 30 分钟报告。 |

## 告警

分级在 `src/lib/ops-watchdog.ts` 的 `watchdogUrgency`。同一轮的异常合并成一条。系统健康页不受下面的等待影响，始终显示当前状态。

**马上推**（连续两轮确认，约 1 分钟）：

| 检查项 | 条件 |
| --- | --- |
| 常驻服务（`service-*`，含网站） | 单元不在 active |
| 自动发布 `ops-release` | 提交发布失败或中断。同一提交只推一次，重试不再推，也不定时提醒 |
| 发布耗时 `ops-deploy-duration` | 发布满 30 分钟。同一次发布只推一次 |
| X VPS 采集 `x-owned-reader` | 无限期停采（登录挑战、403 等没有重试时间的暂停），或状态读不出来 |
| X 洛杉矶采集 `x-reader-la` | 洛杉矶自报无限期停采，或状态读不出来 |
| X 互相顶班 `x-mutual-backup` | 两边都停，或状态读不出来 |
| 重要通知 `web-push` | 通知进程报错或心跳过期 |

**一般异常**（其余全部：AI 总结、合约持仓监控心跳、Telegram、X 采集、X 个别作者异常或逾期、老虎持仓、行情各心跳、EquationNews、ApeWire、发布磁盘）：

- error 连续 10 分钟才推，warning 连续 30 分钟才推。warning 与 error 互相切换不重新计时。
- 只按固定间隔刷新的检查项（`meta.refreshIntervalMs`：AI 总结 35 分钟、自有读者一轮的间隔）至少等到下一次刷新后 10 分钟，单次失败、下次就好的不推。
- 没推过异常的，恢复也不推。

**恢复、抖动与再次提醒**：

- 推过的异常连续正常 10 分钟才推一次恢复，期间再出问题算同一次。紧急情况解除但仍有一般异常时，推一次「紧急情况已解除，仍有：…」。
- 一般异常恢复后又出现：距上次提醒不满 6 小时不推（这次的恢复也不推），满 6 小时仍异常再推；从 warning 变成持续的 error 不受此限制。
- 紧急项恢复后 1 小时内又出现，要持续 10 分钟才推。
- 一直没恢复的，一般异常每 24 小时提醒一次，紧急项每 6 小时一次（发布类不提醒）。

合约持仓监控真正的数据中断提醒（`holding_health`）和持仓提醒由持仓监控自己推送，不经过看门狗。发布期间抑制服务未运行和通知心跳过期的告警，磁盘检查和发布超时仍生效。读数为 unknown 时既不算恢复也不清掉计时。

看门狗重启后接着原来的计时；停了 5 分钟以上时，要再多一轮确认才会推异常或恢复。首次运行（没有状态文件）按同样规则等待，不再把已有异常一次推出。

状态保存在运行目录的 `ops-watchdog.json`，以原子替换写入。告警通过 `ops-watchdog.sqlite` 中的 `ops` outbox 加入 Web Push 的共享投递队列，点击可打开 `/settings`。Web Push 心跳失效或单元停止时，看门狗用同一发送函数、投递队列和租约直发。全局 Web Push 开关、已启用设备和订阅配置依旧适用。VAPID、网络或浏览器推送服务不可用时，唯一的 Web Push 通道也会受影响。

## 运行与关闭

在配置中设置 `OPS_WATCHDOG_ENABLED=false` 并重启看门狗单元即可暂停采样与生成新通知。单元继续运行并记录关闭状态。删除该设置或改回 `true` 并重启可恢复。已有投递仍按 Web Push 队列处理。

`node --experimental-strip-types --experimental-transform-types scripts/ops-watchdog-worker.mjs --once` 执行单轮正式检查，使用当前运行目录、通知状态和配置，可能产生实际通知。
