# PM #72 香港回测数据归档

Orca 本机用户 `orca` 的 `~/signal-hub-archive/history.sqlite` 保存香港 10 个库的 38 张表。2026-12-17 实查生产代码 `ab553d0`。仅在 Orca 安装，香港用现有 SSH 和 Python 3 标准库只读访问 `~/signal-hub/.signal-hub/`。数据含持仓、新闻内容及用量，目录 0700，库文件 0600，不放进仓库。

## 香港清理规则与流量

全仓检索 `retention`、`prune`、跨行 `DELETE FROM`、级联与调用方。下表库名相对于上述香港数据目录，行数取首轮各表导出时点。日行数按 2026-12-17 09:30 UTC 前 24 小时仍可见的时间列估算，短窗口等比外推，小时采样表按当前活跃键外推。日期聚合按当天，新闻子表按主表时间，关联表和状态表只代表可观察量。日 KiB 是日行数乘最多 300 行紧凑 UTF-8 JSON 平均长度，四舍五入，未计索引或压缩。零表示样本期没观察到新增。写入覆盖、回补、停用、交易日和行情冷热均会影响估值。

**落盘预算约 65–80 MiB/日，约 23–29 GiB/年**。据首轮本机 dbstat 表和索引页估算，扫描约 29 MiB/日，分钟 K 线约 24 MiB/日，区块头约 5.7 MiB/日，其余预留给快照、版本与页分裂。首轮磁盘 353 MiB，压缩数据 38,472,475 字节，Orca 所在分区当时余 83 GiB，另有其他任务共用。按月检查 `df -h ~; du -sh ~/signal-hub-archive`，不足时扩盘或迁库。归档不自动删数据。

### market-alerts/alerts.sqlite

规则见 `market-alerts-{core,store,retention}.ts`、`market-opportunity-config.ts` 和 `market-{volume-observations,card-window}.ts`。扫描等清理每小时分批进行。

| 表 | 清理条件 | 首轮 | 行/日约 | KiB/日约 |
|---|---|---:|---:|---:|
| market_alert_tickers | 距最新 updated_at 7 天，按 symbol 覆盖，小时采样 | 446 | 7,968 | 1,004 |
| important_push_market_scans | scanned_at 7 天，NULL 先尝试回填 | 1,382,890 | 195,880 | 14,347 |
| market_opportunity_diagnostics | created_at 14 天 | 0 | 0 | 0 |
| market_opportunity_ai_runs | created_at 30 天 | 134 | 0 | 0 |
| market_liquidation_minutes | minute_at 30 天，清理前聚合小时 | 615,317 | 18,366 | 843 |
| market_liquidation_coverage | minute_at 30 天 | 38,318 | 1,381 | 20 |
| market_alert_events | occurred_at 和 created_at 均超过 90 天 | 10,297 | 95 | 40 |
| market_card_minutes | at 245 分钟，每 5 分钟触发清理 | 52,039 | 约 305,900 | 23,301 |
| market_volatility_state | 恢复持续默认 15 分钟后删除，也可释放空状态，小时采样 | 13 | 168 | 18 |
| market_squeeze_delivery_guard | sending 默认 5 分钟后下次尝试清理，也可按状态释放 | 0 | 0 | 0 |

其他库由通用 outbox 创建的同名扫描表（signals、daily-investment-brief、ops-watchdog、hynix-premium-push）实查为空，未调用该时间清理。仅按状态、来源键或整批替换的表（如 market_squeeze_active、market_alert_charts、market_opportunity_selection）不属于按时间淘汰。Telegram 媒体默认 60 天属文件，Hynix 保留最近可用快照、浏览器已读缓存也无对应时删表。

### 其他香港库

规则见 `market-signals{,-worker}.ts`、`market-runners.ts`、`market-alert-outcomes.ts`、`watch-coin-store.ts`、`altcoin-probe-worker.ts`、`onchain-scan-ingest.ts`、`holding-monitor-store.ts`、`rpc-local-meter.ts`、`ai-usage.ts`、`x-985-audit.ts`、`important-news-push.ts`、`daily-brief-intraday.ts`、`eqn-news-store.ts`。

| 库文件 | 表 | 清理条件 | 首轮 | 行/日约 | KiB/日约 |
|---|---|---|---:|---:|---:|
| market-alerts/signals.sqlite | market_runner_events | 最新数据时间前 30 天 | 91 | 3 | <1 |
| market-alerts/signals.sqlite | market_equity_hourly | hour_ms 90 天 | 242,757 | 3,335 | 143 |
| market-alerts/signals.sqlite | market_positioning_hourly | hour_ms 180 天 | 284,371 | 4,360 | 332 |
| market-alerts/signals.sqlite | market_alert_outcomes | occurred_at 90 天，日量按 updated_at | 4,725 | 208 | 40 |
| market-alerts/watch-coin.sqlite | wc_points | at_ms 90 天 | 6,055 | 584 | 63 |
| market-alerts/watch-coin.sqlite | wc_reserves | at_ms 90 天 | 5,467 | 584 | 684 |
| market-alerts/watch-coin.sqlite | wc_transfers | at_ms 1,095 天 | 6,694 | 28 | 6 |
| market-alerts/watch-coin.sqlite | wc_flow_hourly | hour_ms 1,095 天 | 3,334 | 48 | 4 |
| market-alerts/altcoin-probe.sqlite | probe_headers | at_ms 24 小时 | 36,171 | 35,918 | 3,508 |
| market-alerts/altcoin-probe.sqlite | onchain_scan_batches | received_ms 7 天 | 807 | 503 | 33 |
| market-alerts/altcoin-probe.sqlite | onchain_scan_events | updated_ms 90 天 | 8 | 8 | 13 |
| market-alerts/altcoin-probe.sqlite | onchain_scan_status | 仅 receipt:* 90 天，其余键覆盖，整表采样 | 3 | 3 | 4 |
| market-alerts/rpc-local-usage.sqlite | rpc_local_usage | UTC 日期前 400 天 | 16 | 8 | <1 |
| holding-monitor.sqlite | holding_monitor_events | at 15 天 | 980 | 14 | 6 |
| holding-monitor.sqlite | holding_monitor_outbox | JSON expiresAt 过期后 15 天 | 146 | 4 | 3 |
| holding-monitor.sqlite | holding_monitor_cooldowns | at 15 天 | 60 | 2 | <1 |
| ai-usage.sqlite | ai_usage_events | 上海日期前 8 天 | 3,460 | 403 | 30 |
| x-pipeline.sqlite | x_985_post_rechecks | created_at 48 小时 | 0 | 0 | 0 |
| daily-investment-brief.sqlite | daily_brief_cache | date_key 90 天 | 91 | 2 | 90 |
| daily-investment-brief.sqlite | important_news_push_identity | evidence_json.generatedAt 90 天 | 24 | 0 | 0 |
| daily-investment-brief.sqlite | important_news_push_alias | 随 identity 90 天 | 53 | 0 | 0 |
| daily-investment-brief.sqlite | important_news_push_edition | generated_at 90 天 | 12 | 0 | 0 |
| daily-investment-brief.sqlite | daily_brief_intraday_candidate | published_ms 12 小时 | 151 | 298 | 246 |
| eqn-news/news.sqlite | eqn_news | published 30 天，另限 10 万 | 3,559 | 53 | 60 |
| eqn-news/news.sqlite | eqn_news_coins | 级联随主表 | 3,129 | 50 | <1 |
| eqn-news/news.sqlite | eqn_news_channels | 级联随主表 | 3,609 | 54 | <1 |
| eqn-news/news.sqlite | eqn_news_alias | 级联随主表 | 27 | 1 | <1 |
| eqn-news/news.sqlite | eqn_news_state | detailRetry:* 随失效主键清理，整表采样 | 73 | ≤73 | ≤4 |

eqn_news_fts 及其 shadow 表由触发器同步搜索索引，可从 eqn_news.search 重建，没有独立时限或独立原始事件。

## 另行盘点的本机链上扫描库

`onchain-scan-store.ts` 和 `onchain-scan-config.ts` 针对独立扫描器。香港数据目录无此库，Orca 的 `~/signal-hub-onchain-shadow/data/onchain-scan.sqlite` 在用。本次只盘点该本机库，不改变其保留策略或二次归档，以下不计入香港归档预算。时间按事件或最近活动，日聚合按当天。

| 表 | 清理条件 | 行/日约 | KiB/日约 |
|---|---|---:|---:|
| transfer_log | 链时间 7 天且不超过检测器进度 | 280,479 | 96,962 |
| profile_daily | day 90 天 | 15 | 2 |
| focus_addr | 最后活跃或起始时间 90 天 | 26 | 4 |
| subwallet | until_ms 后 7 天，日量按 since_ms | 66 | 23 |
| subwallet_event | 无关联 subwallet 后清理，日量按 last_run_ms | 8 | 2 |
| usage_events | 30 天 | 0 | 0 |
| rpc_daily_detail | 400 天 | 0 | 0 |
| rpc_usage | 400 天 | 11 | <1 |
| price | 7 天 | 685 | 31 |
| safe_episode | last_ms 90 天 | 0 | 0 |
| safe_episode_entry | 随 safe_episode | 0 | 0 |
| withdrawal | 90 天，仍属活跃 episode 则保留 | 29 | 10 |
| batch | start_ms 90 天，日量按 updated_ms | 8 | 11 |
| batch_leg | 随 batch | 194 | 58 |
| batch_flow | 随 batch | 76 | 21 |
| batch_rebuild | 随 batch | 0 | 0 |
| scan_discovery | batch 和 safe_episode 均消失后清理 | 当前库无表 | — |
| safe_queue | 完成或非 Safe 90 天，待查记录随 withdrawal 消失 | 34 | 3 |

## 传输与恢复

- `signal-hub-archive@daily.timer` 每天 03:13 UTC（北京 11:13）处理全部表。另设 `@short.timer` 每小时第 43 分补 6 张短窗口或原地更新的表，即 market_card_minutes、market_alert_tickers、market_volatility_state、market_squeeze_delivery_guard、probe_headers、daily_brief_intraday_candidate。245 分钟的 K 线和 12 小时的候选仅靠日拉会漏。两者共享文件锁，均启用 Persistent，用户已启用 Linger。
- SSH 强制已知主机和批处理。香港用 `nice -n 19 ionice -c 3` 运行临时 Python 命令，连接 `mode=ro` 和 `query_only`，内存临时表，不写脚本、数据库备份或服务配置。分页取完释放读锁再压缩、传输和休眠，目标压缩流量 ≤1 MiB/s、平均约 0.2 核，允许单页短时突发。各页非全局同一快照，期间新增下轮补。
- 最大的扫描表按自增 rowid 分页，校验上次末行，失效则重读留存范围。其余表按索引时间段、主键日期或 rowid 范围做 SHA-256 页摘要比对，能识别旧时间回填、同主键更新及部分删除。香港重新读这些页以校验，只有变化页经 zlib 发送。首轮后重跑约 132 万行参与比对，传回 4,157 行。数据没有离开这两台机器。
- 本机 SQLite WAL，按表事务同时提交数据、`_runs` 统计和 `_cursor` 进度。不可变扫描、分钟 K 线与覆盖表按原主键去重，其余按原主键加行内容 SHA-256 前 128 位 `_version` 保存不同版本。仅进度元数据覆盖。重跑不增加相同版本，值改回历史完全相同的行也只存一次。表结构漂移会失败并记录，需要按新 schema 迁移后再跑。
- 本机 MemoryMax=512M、MemorySwapMax=0、CPUQuota=75%、Nice=15、空闲 I/O。失败以非零状态入 journal，每 10 分钟重试，45 分钟内最多启动 4 次，下一定时周期继续。中途断开只回滚当前未完表。源端已删或覆盖的历史、两次采样之间短暂存在的状态（例如 5 分钟发送保护）、断网超过保留窗口的缺口无法恢复。ticker 的 7 天是过期阈值，每个 symbol 只保留最新值，小时采样无法还原逐笔行情。单机长期库仍需独立备份以防磁盘故障。

## 安装、检查与读取

在 Orca 以 orca 用户从仓库根目录运行。依赖 Linux、用户 systemd、Python 3、既有 SSH 配置与已信任的主机密钥。安装复制脚本到用户目录，不依赖 worktree 常驻。安装或更新时会立即异步执行一次全表增量。

```sh
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
ops/backtest-archive/install.sh
systemctl --user list-timers 'signal-hub-archive@*'
journalctl --user -u 'signal-hub-archive@*' -n 60 --no-pager
# 手动补拉及只读审计
systemctl --user start signal-hub-archive@daily.service
python3 -B ops/backtest-archive/check.py
python3 -B ops/backtest-archive/test_archive.py
```

回测示例，读取 UTC 2026-12-01 的告警，每个事件取库里最后采到的不同版本。事件时间来自香港业务列，`_archived_ms` 是 Orca 首次看到该版本的毫秒时间。做时点回测要在排序前加 `_archived_ms <= ?` 并传入决策时刻，避免使用未来更新，首次补库以前的状态没有这样的观测证据。分钟类表使用 Unix 毫秒时间。

```python
import sqlite3
from pathlib import Path

path = Path.home() / "signal-hub-archive/history.sqlite"
db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
for row in db.execute("""
    WITH versions AS (
        SELECT symbol, occurred_at, price,
               row_number() OVER (PARTITION BY id ORDER BY _archived_ms DESC) AS rn
        FROM market_alert_events
        WHERE occurred_at >= ? AND occurred_at < ?
    )
    SELECT symbol, occurred_at, price FROM versions WHERE rn=1 ORDER BY occurred_at
""", ("2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z")):
    print(row)
db.close()
```

## 2026-12-17 验收

1. 09:32:47–09:34:11 UTC 首轮 38 表，源端分页实读、接收、新增各 2,705,327 行。另以香港只读 COUNT 与本机对照，快速滚动的 7 表取共同固定区间，其他表用全量或首轮截止点。扫描 12 月 11–16 日 1,187,232 行，K 线 12 月 17 日 06–09 UTC 37,945 行。链上批次复查时已新增 1 行，按首轮 received_ms ≤ 1797500004624 两边均为 807，重跑后本机 808。38 表各自口径一致。
2. 日任务实机重跑，传输 110,103 字节，新增 1,056 行或新版本，24 表零新增。短任务另实跑新增 412 行或新版本。累计 2,706,795 行，与各表日志累计新增一致，quick_check 通过。09:35 UTC 查到早于 7 天的扫描 822 行，示例返回 124 条告警。
3. 临时源库测试覆盖无变化重跑零传输、补旧时间新键、同键更新、源库删行及 rowid 重置、短任务筛选、结构漂移和传一页后模拟 SSH 退出 255。断开后当前表和进度原样，下轮自动收齐两条新增。未断开生产网络。

## 回滚

仅停用 Orca 定时任务并移除安装文件，保留归档，香港无回滚操作。重装可续传。

```sh
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user disable --now signal-hub-archive@daily.timer signal-hub-archive@short.timer
systemctl --user stop signal-hub-archive@daily.service signal-hub-archive@short.service
rm -f ~/.config/systemd/user/signal-hub-archive@.service \
      ~/.config/systemd/user/signal-hub-archive@daily.timer \
      ~/.config/systemd/user/signal-hub-archive@short.timer
systemctl --user daemon-reload
rm -f ~/.local/lib/signal-hub-archive/{archive.py,export.py,daily.conf,short.conf}
```
