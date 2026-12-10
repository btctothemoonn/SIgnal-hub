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

连续三轮 error 或持续 30 分钟的 warning 触发告警。首次启动时已有的异常直接汇总。同轮异常合并，已经报告的项目每隔 6 小时仍异常才提醒一次（已按 warning 报过、之后确认升级为 error 的会立即再报一次），确认恢复后汇总为一条恢复消息。发布期间抑制 systemd 服务未运行的告警，磁盘检查和发布超时仍生效。

状态保存在运行目录的 `ops-watchdog.json`，以原子替换写入。告警通过 `ops-watchdog.sqlite` 中的 `ops` outbox 加入 Web Push 的共享投递队列，点击可打开 `/settings`。Web Push 心跳失效或单元停止时，看门狗用同一发送函数、投递队列和租约直发。全局 Web Push 开关、已启用设备和订阅配置依旧适用。VAPID、网络或浏览器推送服务不可用时，唯一的 Web Push 通道也会受影响。

## 运行与关闭

在配置中设置 `OPS_WATCHDOG_ENABLED=false` 并重启看门狗单元即可暂停采样与生成新通知。单元继续运行并记录关闭状态。删除该设置或改回 `true` 并重启可恢复。已有投递仍按 Web Push 队列处理。

`node --experimental-strip-types --experimental-transform-types scripts/ops-watchdog-worker.mjs --once` 执行单轮正式检查，使用当前运行目录、通知状态和配置，可能产生实际通知。
