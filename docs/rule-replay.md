# 规则回放（妖币雷达 + 记分卡结算）

改妖币雷达规则（`RUNNER_RULES`、`src/lib/market-runners.ts` 的判定函数）或记分卡结算（`LEDGER_RULES`、`src/lib/signal-ledger.ts` 的记账与结算函数）之前，先用真实小时线回放，看清新旧规则差在哪、结果是变好还是变坏，再上线。

回放直接调用 worker 用的同一批函数：`buildRunnerSnapshot` → `runnerLedgerCandidates` → `freshLedgerEntries`（72 小时内不重复记启动观察）→ `settleCryptoEntry` → `summarizeLedger`。回测和线上用的是同一份代码，不会出现两套实现各改各的。引擎在 `src/lib/runner-replay.ts`。

新导出的小时线会带上 `quoteVolume` 和 `takerBuyQuote`。有这两列时，回放也运行起涨点判定并沿用上一轮 E0 影子持仓计算冷却。旧导出仍可用于比较既有规则。阶段二研究数据的逐笔对照见 [起涨点回放](../research/runner-early/live-parity.md)。

## 三样东西

| 用途 | 文件 | 说明 |
| --- | --- | --- |
| 回归门禁 | `src/lib/runner-replay.test.mjs` | 随 `pnpm test` 运行，VPS 发布前也会跑。用固定样本回放，结果必须和 `runner-replay-golden.json` 完全一致。规则只要改动了任何一条信号或结算，测试就会失败 |
| 固定样本 | `src/lib/runner-replay-fixture.json.gz` | 生产 `market_positioning_hourly` 2026-11-10 至 12-10 的数据，挑了 20 个币（约 330 KB），覆盖主升、启动观察、庄撤退强/中，以及止损、移动止盈、反弹离场、到期四种平仓方式。其中 PAXG 用来验证剔除规则 |
| 对比工具 | `scripts/replay-rules.mjs` | 回放当前工作区的规则；加 `--base <ref>` 时，同一份数据再用那个版本的规则跑一遍，打印两版的差别 |

## 怎么用

```bash
N="node --experimental-strip-types --experimental-transform-types"

# 1. 导出全量数据（只读，不在 VPS 上留文件）。约 4 MB，415 个币，30 天
ssh -F ~/.ssh/signal-hub-orca/ssh_config signal-hub-vps \
  'node - --db /home/ubuntu/signal-hub/.signal-hub/market-alerts/signals.sqlite' \
  < scripts/replay-export.mjs > /tmp/runner-replay.json.gz

# 2. 改完规则后，和 main 对比（全量约 40 秒）
$N scripts/replay-rules.mjs --data /tmp/runner-replay.json.gz --base origin/main

# 3. 确认这次改动是有意的，更新 golden，并把第 2 步的对比表写进提交说明
$N scripts/replay-rules.mjs --update-golden
```

对比输出包括：每组信号数、交易数、胜率、均益、盈亏比的「旧 → 新」，以及新增、消失、结算结果变化的信号清单（信号 ID、入场价、平仓方式和收益）。

## 规矩

- 改上面列出的任何规则，提交说明里都要附 `--base origin/main` 的对比表（全量数据）。
- `--update-golden` 只在确认改动有意时运行。golden 文件的 diff 会进入代码审查。
- 规则改了，同时按原有约定升级 `LEDGER_RULE_VERSION` 和 `rule_version`（见 `docs/signal-scorecard.md`）。

## 和线上记账的一致性（2026-12-10 核对）

数据来自生产 `signals.sqlite`，从线上记账起点 `signal_ledger_meta.started_at`（2026-12-03）回放到 12-10，与线上 `signal_ledger` 的 145 条妖币雷达记录逐条比对：

| 模式 | 一致 | 只在线上 | 只在回放 |
| --- | --- | --- | --- |
| 带 15 分钟确认（`--with-15m-events`） | 133 | 12（全是启动观察） | 22（全是启动观察） |
| 只用小时线（默认，规则对比用这个） | 120 | 25 | 35 |

- **主升和庄撤退：带 15 分钟确认时全部对得上**，信号 ID 一致。133 条里有 129 条入场价完全相同；另外 4 条是线上晚一小时才看到起涨，按规则改用了看到时的价格。
- **启动观察有出入**：同一个币，回放往往比线上早 1～3 小时记到。推测原因：线上某一小时这个币的行情还没入库，比如成交量低于入库门槛，之后重新进入时补了 14 天历史。回放看到的是补齐后的数据，所以更早满足条件。这类差别来自数据到达时间，不是规则差异。
- **默认不带 15 分钟确认**：这些确认是按当时线上的阈值生成的，拿来比较新旧规则会偏向旧规则。只用小时线时，撤退会比线上晚一些、价格也不同，所以默认模式适合比较两版规则，不适合直接和线上记账对数。

## 不覆盖的

- 涨跌异动（WS/REST）、轧空、机会扫描：这些规则需要分钟级行情和盘口数据，生产没有完整留存，目前无法回放。要支持，得先在 worker 里补录输入数据。
- 资金费：回放只算毛收益，净收益要等线上结算时拉取资金费率。盈亏比口径与回测一致，都按毛收益。
- 生产小时线只保留 30 天。需要更长的样本，就定期导出全量数据并自行保存。
