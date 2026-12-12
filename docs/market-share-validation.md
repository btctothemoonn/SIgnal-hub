# 币安采集共享与低频调度验证

基线为 2026-12-12 UTC 的 931b98a。仅在隔离环境验证，未切生产。两种共享均可独立关闭。用户服务补丁不由 Hub 发布脚本安装。所有原有存储、规则、投递与回测保持分离。

## 采集边界

| 消费者 | 输入、时间和范围 | 恢复、去重与状态 |
| --- | --- | --- |
| 用户 vol-monitor-ws | fapi/v1/ticker/24hr 按 quoteVolume 取未屏蔽的 USDT 前 200，默认每 30 分钟重排。market/stream 每标的 kline_1m、kline_5m 的 t/T/o/h/l/c/v/x 和 ticker 的 c/P，随帧判定。 | 启动和异常断线后独立 REST 取 40/36 根与单币 ticker，按 t 覆盖。3 至 60 秒退避，23 小时主动重连。与 rapid 共用 alert-state.sqlite 的方向、日计数、消息链和投递保护。 |
| 用户 vol-monitor-rapid | market/ws/!miniTicker@arr 的 st=1、USDT 且排除 PORTAL，E/c 比较 60 至 65 秒锚点，o 补 24h 百分比。同币提示至少隔 3 秒。再按 exchangeInfo 和实时 REST 40/10 根核实 B、D。 | 最多 4 个并发、每分钟 40 个检查，5 秒入口时效，发送前要求同分钟且不超过 15 秒。60 秒恢复扫描，feed 结束由原服务重启。不用研究记录回补。 |
| 用户 rapid-discovery-shadow | 同一 miniTicker 原始数组，含 st=1 和 2、非 USDT，CM 单列。用 E/c 独立判定 3.5% 阈值。 | 15 秒接收超时，重连清锚，无跨缺口插值。shadow.sqlite3 单币 300 秒，全局每分钟 20 条，保留原清理策略。不投递。 |
| Hub market-volatility-ws | 交易中 USDT 永续、TradFi，排除稳定币和法币基币。默认前 200 加持仓、活跃告警，另有图表 1m 与爆仓流。需 ticker 的 E/c/P/q 和完整 K 线，含图表成交额。 | 每 30 分钟重选，首次帧超时 20 秒，静默 60 秒。独立补 81/36 根及图表长窗，缓冲水合期帧，按事件时间防回退。Hub alerts.sqlite 与 REST 共用告警状态、图表、覆盖记录。 |
| Hub market-volatility-rest | exchangeInfo、ticker/24hr 和 klines。默认每分钟前 50 加优先标的，扩展部分按 3 分钟分组，另有股票观察列表。1m/5m 为 40/36 根。 | 请求间距和限流跨 Hub 进程协调，429 退避。新加坡午夜开盘有独立预算和补取循环。保留独立确认层和记录。 |

只共享同一上游、同一完整 stream 名的原始帧。两个 200 并不代表同一集合，交集外由 Hub 直接订阅。REST 含未闭合 K 线，调用时点、窗口、并发预算、币池和恢复目的均不同，复用旧快照会影响判定。miniTicker 缺完整 ticker 及 K 线字段，不能替代它们。

## 低频任务

- daily-brief 常驻轻量时钟，整版与盘中各自串行等待子进程关闭，维持原来整版优先、盘中慢请求不推迟整版的行为。上海时间默认 0/8/16 点、盘中 45 分钟、失败 15 分钟并受下一整版截断。继续使用原 SQLite 候选、进度和 outbox 事务。保留 --once 仅整版。由同一个 systemd 服务启动，勿再加 cron。
- alpha-summary 可选同名服务定时执行。启动一次，完成后按原配置休眠，默认 35 分钟。独占 flock，重复主管退出 75。沿用原缓存、模型和受众。服务保持 active，避免干扰发布检查。每轮重新读取环境，变更配置仍按原服务重启流程。
- stocks-cache 实际为海力士溢价提醒，每轮结束后 60 秒。tiger-holdings 为 60 秒强制快照，涉及进程缓存。保留各自串行循环，避免每分钟冷启动或相互阻塞。
- x-owned-reader 用 960000 ms 起点间隔、限额、活动分层、冷却加抖动、异步翻译和会话文件。x-pipeline 是 6551 实时 WSS、心跳与重连、按推文 ID 合并。均保留，定时重启可能提前占用窗口或丢实时更新。

## 隔离验证和限制

- Node 24.22.1。27 个针对性测试文件，覆盖行情、定时、重试、进度、锁、X、持仓和推送模拟。tsc --noEmit、改动文件 ESLint、bash -n、Python websockets 16.0 传输测试、用户补丁 git apply --check 通过。
- 对照原版按分钟回放 7 天，默认和自定义时段共 20160 次盘中、40320 次整版等待判定完全相同。离线禁网替身、空缓存、启动后 4 秒抽样，进程树 RSS 单位 KiB，daily 123776 → 52728，alpha 100988 → 5256（含 bash 和 sleep）。daily 首轮执行 66 → 837 ms，均等待 900000 ms 重试。该抽样没有模拟真实模型耗时或峰值，VPS 会回收闲页，不能作为线上收益。
- 公共行情 78 秒，3 标的 9 流，756 帧加 245 根历史分钟线重建帧，1001 条逐字节同序。样本内共享可省 9 个重复订阅和 756 帧公网接收，Hub 仍需独立补流连接。历史分钟线没有原始到达时间及完整量字段，仅验证传输。测试了交集、缺源、断开、静默与重连转直连。
- 79 个 miniTicker 数组共 9277 行，原始字节和检测器状态相同，研究和 rapid 分别完成 1533、1473 次比较。可少一条公网 WS。历史 1424 个已存候选按锚点与事件价重建全部命中。将其中 1396 个符合 rapid 初筛的价格对与采样帧排序，离线运行改造前后 rapid-feed，输出一致。锚点用交易所时间模拟到达，o 用参考价代替。无全量非命中历史，未模拟真实 REST、投递、压力峰值或跨链路延迟，不能据此推定生产告警完全等价。
- 不宣称 CPU 改善。共享额外消耗本机 IPC、解析和调度。尤其是 Hub 可能因用户 WS 换池额外重新水合。上线前须独立审查，再以同主机无投递旁路覆盖换池、繁忙期、静默和恢复，核对延迟、缺帧、补数预算及 CPU。未达到条件保持直连。

## 可选启用与回退

1. 经审查后走原发布流程。daily 随 Hub 代码生效。alpha 可将 deploy/systemd/alpha-summary-timer.conf 作为原 unit 最后的 zzz-timer.conf，确认节点路径、运行目录和 KillMode=control-group。仅重载配置并重启该 unit。撤销该 drop-in 即恢复原守护进程，旧发布无脚本也自动走原命令。
2. 在发布树和备份树外按原相对路径单独暂存用户脚本，先保存原脚本及 unit。对暂存副本执行 git apply --check 和 git apply，补丁为 deploy/vol-monitor/consumer.patch。将 kline-source.mjs 放入暂存 scripts，mini_share.py 分别放在暂存 scripts 和 rapid-discovery-shadow。保持 shadow.py 所用原 state 路径，保留 rapid 对同一 Detector 的引用。验证后才按用户服务发布流程分别切换。仅先启用 rapid、再启用 shadow，后者共享失败会在原重连周期直连并重建检测器。
3. K 线需 vol-monitor-ws 的 VOL_SHARED_SOCKET 与 Hub WS 的 MARKET_VOLATILITY_SHARED_SOCKET 指向同一绝对 Unix socket 路径，单独 0700 目录、同一 UID。先提供源，再启消费者。握手超时 500 ms 直连，运行中任一链路异常关闭整个组合，按 Hub 原流程补数并至少 60 秒绕过共享。只有爆仓的补流无固定节拍。可用 market.shared 事件和 shadow health.transport 检查。
4. 异常先撤消费端共享配置或恢复 shadow 原脚本，重启对应消费 unit，再恢复提供端原文件和配置。Hub 代码回退原 release，必要时撤 alpha drop-in。只处理涉及的 unit，不改数据库、历史、推送、冷却、交易、看门狗或备份。生产部署前重新核验版本与备份，严禁把整个历史数据库回滚到旧时间点。
