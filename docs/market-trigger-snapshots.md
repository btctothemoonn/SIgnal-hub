# 异动触发样本

启用新版本后才开始记录，不用旧 K 线或当前配置反填历史。仅在产生新事件时写入：不是全市场逐笔行情库，不记录每轮未触发的候选，也不记录单纯的页面排行和每小时看板刷新。

| 数据库（现有运行目录） | 事件 | 回执 |
| --- | --- | --- |
| `market-alerts/alerts.sqlite` | WS/REST 涨跌、轧空站内事件，以及生成重要推送时的结构确认和轧空加速 | Telegram 首次确认 |
| `market-alerts/signals.sqlite` | 已落库的信号（含站内观察），以及 15 分钟跟踪线跌破和退出确认 | 有 Web Push 时用推送事件 ID 作样本主键 |
| `web-push.sqlite` | 不复制行情样本 | 市场及信号 Web Push 首次成功回执，只记事件 ID 和时间，不记设备、订阅地址或密钥 |

- 信号记分卡（`docs/signal-scorecard.md`）在 `signals.sqlite` 记录每条新信号时，同一事务写一条样本：`event_id` 为 `ledger:<账本 ID>`，`kind` 为 `ledger_runner_run`、`ledger_runner_watch`、`ledger_runner_exit`、`ledger_equity_breakdown`、`ledger_equity_gap`、`ledger_equity_offhours`、`ledger_equity_strong`，`rule_version` 为 `ledger-v1`。载荷是入场时的依据和价格，事后结算结果只存在账本表 `signal_ledger`，不回写样本。
- `market_trigger_snapshots` 每个事件 ID 只写一次，同业务事件一起提交，不随 90 天线上看板清理。相同币种可能分别触发站内事件和推送，按策略分组分析，不能把两个事件当成两次成交。
- `occurred_at` 是来源定义的时间：涨跌事件可能是 5 分钟 K 线开盘，轧空扫描可能是扫描开始，信号也可能是 K 线收盘。**不要拿它当用户可以行动的时间**。
- `recorded_at` 是样本首次写入时的 UTC 毫秒时间（ISO 8601），比一轮扫描开始时间更接近站内信号实际可用时刻。载荷保留触发依据、已知指标和来源提供的时间，不含事后收益或 AI 补充说明。价格为当时的参考价，不是可保证成交的价格。
- `market_trigger_receipts.accepted_ms` 是通道成功返回后系统记录的 Unix 毫秒时间，不代表人已读或手机已收到。按事件 ID 关联；无回执为未知或未发送，不用触发时间代填。
- `kind`、`rule_version` 用来分开策略和版本。修改判定逻辑时同时更新对应版本；涨跌和轧空的可调判定参数随样本保存。旧缓存缺失的指标不猜测。

回测只读查询示例（对两个生产者数据库分别执行，范围参数为 UTC ISO 字符串）：

```sql
SELECT event_id, kind, symbol, rule_version, occurred_at, recorded_at, payload_json
FROM market_trigger_snapshots
WHERE recorded_at >= :from_utc AND recorded_at < :to_utc
ORDER BY recorded_at, event_id;
```

容量参考：本机独立 SQLite 文件每类写入 3,000 条合成样本，用文件增长量除以条数。含样本、索引和每条一份成功回执，普通涨跌约 1,177 B/条，单模型结构确认约 4,253 B/条。多模型同次确认、更长的依据等会增大记录；这两个数不是上下限。每天 1,000 条、30 天约 35–128 MB（十进制），未计 WAL 和备份。写入复用原有 worker，不启动常驻进程或将历史样本读入内存。

容量核对：在 SQLite 支持 `dbstat` 时，下式统计样本及索引占用的页字节数；不含 WAL、备份和原有业务数据。历史长期留存，按磁盘而不是内存做预算。迁往研究机请使用一致的 SQLite 备份或只读导出，勿在线只复制主文件而漏掉 WAL。仅需研究数据时导出上述表，不传整个推送数据库。

```sql
SELECT name, SUM(pgsize) AS bytes FROM dbstat
WHERE name IN ('market_trigger_snapshots','sqlite_autoindex_market_trigger_snapshots_1',
               'idx_trigger_recorded','market_trigger_receipts') GROUP BY name;
```
