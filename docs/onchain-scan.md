# 独立链上扫描（山寨异动二期）

重计算在 Orca 本机，香港 VPS 只接收和展示。两边不互查数据库，只有 Orca → 香港的单向签名推送。

```
Orca 本机（6 核 8G）                                               香港 VPS（2 核，只收不算）
┌───────────────────────────────────────────────┐            ┌──────────────────────────────────┐
│ scripts/onchain-scan-worker.mjs（systemd 用户单元）│            │ Next.js web（现有服务，不新增进程） │
│  每 30 s 看哪条链到点：BSC/ETH 15 分钟、Base 3 分钟 │            │                                  │
│  ├ reader：同链 8 合约合并一次 eth_getLogs，       │            │ POST /api/onchain-scan/ingest     │
│  │  游标续扫（只读新块，事务提交，不漏不重）         │  HMAC 签名  │  ├ 验签（±5 分钟，常量时间比较）   │
│  ├ meter：日/月 CU 硬上限 + 熔断 + 区块头上限       │ ─────────▶ │  ├ 只写 4 张新表 onchain_scan_*   │
│  ├ detect：交易所提币 → Safe 队列（事件块签名人）    │  事件+档案  │  └ 重复/过期批次忽略              │
│  │  批量分发事件表、同签名人多签收筹段              │  +状态      │                                  │
│  ├ subwallets：拆分子钱包 multicall 余额，72h       │            │ /alerts/probe「独立链上扫描」面板  │
│  ├ profile：90 天地址档案（本机）                   │            │  （读新表；表不存在即不显示）       │
│  └ ~/.signal-hub-onchain/onchain-scan.sqlite      │            └──────────────────────────────────┘
└───────────────────────────────────────────────┘
节点：ONCHAIN_SCAN_<CHAIN>_RPC → Alchemy（ALCHEMY_API_KEY 或 ~/.config/signal-hub/alchemy-key）→ 公共节点（小样本）。
不读 PROBE_* / WATCH_COIN_BSC_RPC，不碰 BTW 的 BlockPI/Ankr。
```

## 范围

| 币 | 链 / 合约 |
| --- | --- |
| BTW | bsc `0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa` |
| PIEVERSE | bsc、eth `0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9` |
| CT | bsc、eth `0x0a092e544da31150b439a1aaa1a3a2214a867f46` |
| O | bsc `0x500a02a20b0b0a3f3efccfc0559543f5743bd1c4`，base `0x182fa643e5f29d5eca75e7b9cf9336a3fe4620b2` |
| LAB | bsc `0x7ec43cf65f1663f820427c62a5780b8f2e25593a` |

## 判定（二期自带，不依赖一期的拆分/多签逻辑）

二期只从一期借用标签库（`altcoin-probe-labels`）和类型定义；拆分、多签、Safe 读取、阈值全部在 `onchain-scan-*` 里自带（`SCAN_RULES`）。一期将来只保留标签和内部归集也不影响二期。

- **扫描**：按游标只读「链头 − 确认数」之前的新块；每段日志和游标在一个事务里提交，中断后从游标续扫。首次启动先把起点写进游标再读，第一段就被限流也不会丢前缀。节点报区间过大时自动减半，连续 10 段成功后再翻倍回到默认值。
- **时间**：所有判定按**链上时间**（游标所在块的时间），不按本机时钟。每个检测器有自己的块标记（提币、分发、档案），追赶、停机重启、补扫都从标记继续；原始日志只有在所有标记都越过之后、且早于链上时间 7 天才删除。
- **提币**：交易所热钱包 → 非交易所，且金额 ≥ $20k，写入 `withdrawal` 表。没有价格时不做判定、标记不前进（分发判定也排在提币标记之后），有价格后补判，来源不会丢；状态里显示「暂无价格」。
- **批量分发**：未标注地址在 6 小时链上时间内转给 ≥ 20 个新地址时，生成一条事件，id 固定为「来源提币 tx:log」（无提币来源时为第一条腿；之后找到来源会原地补上，id 不变）。每批从开始起 72 小时（链上时间）内收腿，之后关闭；同一来源 72 小时之后的新一轮分发是下一批，补扫时按链上顺序逐批开出，全部开完才推进标记；不像分发钱包（入账对手 > 3 个）的窗口只跳过该窗口，后面的窗口照常判定。同一来源的各批互不共享任何一笔转账：前一批窗口内的腿、流入和转出都归前一批，后一批只收前一批窗口之后的部分；后一批的来源提币即使落在前一批窗口内，也只算后一批的来源。非分发腿的流入和转出逐笔记入 `batch_flow`（每笔只有一个归属批次），金额由此汇总：前一批先结算、后一批后出现时，这笔提币从前一批移出并重算前一批的余额，分轮扫描和一次补扫算出的每批金额一致。来源给自己的转账不计流入。腿数只增不减。后续动作（回交易所、二次转出等）按每个接收方自己那条腿起算 72 小时，批次关闭后仍继续统计，晚到的腿也会登记子钱包跟踪；是否还要统计按「上次统计到的链上时间」判断，越过截止点后的第一次扫描仍做最后一次结算。
- **同签名人多签**：
  - 代码和签名人都在**提币当时的区块**上读取；「当时没有代码」只对那个块及更早的块成立，之后部署的 Safe 照样识别。
  - 节点没有当时的状态时，先用当前签名人存为「推断」（单独成段，标题注明「仅按当前状态推断」，不与已核实的段混合），6 小时后按当时区块重读，读到后移入已核实的段。当前状态是阴性（现在没有代码，或现在不是 Safe）也不下结论，同样 6 小时后按当时区块重查；8 次仍查不到当时状态就保持「无法判定」（不判为非 Safe），改为每天重查一次，状态里显示为覆盖缺口，节点恢复后照样补查；对应的提币全部过了 90 天保留期被清理后，这项重查随之删除。getCode / getLogs 返回 null 或非法值算失败重试，不当作「没有代码」「没有日志」。
  - 429、HTTP、网络错误只退避（1 分钟起翻倍，最长 6 小时），不会把条目判死；失败 ≥ 5 次的条目在状态里显示「多次失败，退避重试中」。
  - 收筹段：同一组签名人（完全一致）、同一代币，相邻提币间隔 ≤ 72h 就连成一段，持久化在 `safe_episode`。段的 id 在创建时固定，补来的早期提币并入原段，桥接两段时并入较早的段；某笔提币的签名人证据变了（改读为别组签名人，或证实不是 Safe），它就移出原段，原段按 72h 间隔重新切分：含该段 id 来源那笔提币的一截保留原 id（已显示的卡片不换 id），其余各截各自另起不重复的新 id。最后一笔之后 72h（链上时间）不再显示；仍在进行的段，其提币记录不受 90 天清理影响。
  - 余额按（链、代币、Safe）分别记录，事件里写明「已查 x/y」。
- **推送内容**：每次推送的 `events` 就是「当前事件集合」。香港按这份集合显示，不在集合里的事件不再显示，但仍保留 90 天存档。单个字段超长时截断并写「等 N 项」；单个坏事件只被跳过，其余照常入库。

### 一期关联与子钱包金额（#55）

香港端按 `chain`、`contract`、`facts.originTx` 和 `facts.originLog` 核对一期转账，另校验收款人等于 `facts.source`。补认来源沿用原事件 ID。页面读卡和一期 worker 都读香港本地存档，无须调用节点。命中后一期沿用原案 ID 和中性「大额转入」标签，通过 `ProbeCase.dispersals[]` 提供 `eventId`、`originTx`、`originLog`、`source`、`recipients`、`distributed`、`remaining`。提币数量和美元价值保持原值。分发额是后续流水，源地址余量含本批窗口内其他收支。证据变化后立即改用规则说明，下一次尽调再按新证据生成解读。分发卡的金额取自结构化流水，模型只补充定性解读。新输出和旧缓存均检查判断、依据和后续观察。仅单批判断可原样复述系统生成的分发与余额短句，其他数字表述回退规则，不复用该解读。分发不触发提醒。

二期事件的 `facts` 按以下口径展示。地址数按实际观察到的动作统计。

| 动作 | 钱包总转出（观察值） | 本批可归因上限（按链上顺序分配） |
| --- | --- | --- |
| 全部 | `walletTotalOut` | `attributableTotalUpper` |
| 回交易所 | `walletExchangeAmount` | `exchangeAmount` |
| 兑换 | `walletSwapAmount` | `swapAmount` |
| 普通转账 | `walletSecondaryAmount` | `secondaryAmount` |
| 退回源地址 | `walletBackToSource` | `backToSource` |

每个子钱包只有一份本批余额。按区块和日志序号依次加入直接分发，四类转出共用这份余额。后来的分发不能抵扣更早的转出。其他转入和钱包间互转不增加额度。观察到混款或超额转出时 `attributionUncertain=true`，应标注「归因不确定」。本批汇总保留首次收款前已有其他来款的地址及已判定的不确定标记，七天原始日志清理和重启不撤销提示。即使没有观察到混款，扫描窗口外也可能有旧库存。各类别数值只表示按上述顺序分配的上限，无法证明实际用途。旧汇总缺少归因时上限为 `null`，旧推送缺少新字段时只展示观察值。

### 首次发现与升级（#55）

事件顶层 `firstSeenMs` 是链上起点，`firstDetectedMs` 是本机首次识别批次或达到多签归组门槛的时间，`firstReceivedMs` 由香港首次收到包含该事件的有效快照时填写。乱序旧包只为未见过的事件暂存接收时间，不覆盖当前快照。补证和重发不改后两者。`historicalBackfill` 根据满足门槛的区块判断。首次启动回扫、指定范围回放，以及落后超过两个轮询周期估算块数后的追赶范围，均标为历史补扫。本机自动建表 `scan_backfill`，按链保存补扫起止块，合并相邻或重叠的区间。即使等到下一次追赶才有价格，区间之间的实时块也仍按实时识别。旧版只有补扫终点，无法从中还原此前的实时区间，已有事件不改写。离线回放时扫描器使用模拟时钟。以上时间均不代表通知或送达时间，不据此计算领先量。

发布时先在线备份两个 SQLite 库，先更新香港接收端与尽调 worker，再更新本机扫描器。香港沿用四张原表和版本 1 的事件 JSON。本机首次打开自动创建 `scan_discovery` 并登记 `discoveryV1`。存量批次沿用 `opened_ms`，历史多签识别时间、历史补扫标记和旧事件首次接收时间无可靠记录时保留空值。沿用原有游标、用量账本和提醒开关，无须手工 SQL 或全库重扫。若旧版本已经改写历史余额或删除了流水，需从备份恢复缺失的原始证据后复核，不能靠金额相等推回原交易。

### 本机批次恢复与历史兼容

同一合约的开批、补认来源、从旧批移出流水、重算两批金额和推进 `batchMark` 在同一个 SQLite 写事务内完成。中断会整组回滚。提币和 Safe 各自的事务仍独立。汇总中的 `throughMs` 表示已经统计到的链上时间，`updated_ms` 表示本机写入或修正时间。比较两轮结果时按事件 ID 对齐金额。

七天是最早允许清理的时间。原始流水只要还在库里就能补算，包括等待价格超过七天的情况。刷新时只替换仍有同一条原始记录的流水。每条流水按链、交易哈希和日志序号去重。

升级前先用 SQLite 在线备份保留本机数据库。继续使用原库和原用量账本。从 `63e382b` 或 `b64a1d6` 升级时，首次打开只登记待核对的批次，`meta` 表中的 `batchFlowV2` 表示已登记。每个合约首次检测时还会核对旧版（含 `65ce587`）留下的重复扣款和待补证批次。核对和写入 `batchFlowV3:<链>:<合约>` 标记在同一事务完成。标记只表示已执行本轮检查，未补齐的批次仍可在 `batch_rebuild` 查到。

- **已记入 `batch_leg` 的转账只扣一次。** 接收方后来补了交易所标签，也不会重复扣款。已完成 V2 事务且没有重建任务的旧批次若同时将它记入 `batch_flow`，清除重复的转出记录。分发额与转出额能和两份账本核对一致时，可直接更正余额，保留原来的入账、回流和进度。待补证批次保留原汇总和账本，证据齐全才原子重算。同一交易的其它日志和同一地址的后续转账分别判断。
- **地址分类变化不会单独造成证据缺口。** 先核对来源、分发、已有流水的原始记录，再按方向核对收支和后续转账。证据齐全才重算并移出核对队列。确有缺口时标为 `incomplete`，保留原汇总和 `throughMs`。尚未结算完的批次会在后续检测时重查。清理时为它保留相应窗口的来源地址及接收地址流水，包括未计入的新分发及其后续转账，直至恢复或该批次的 90 天存档到期。另一批已经入账的普通流入不排除本批的候选接收人。旧库已经丢失的原始记录仍需另行补齐。
- **展示期限按链上时间计算。** 从批次开始算起，超过 72 小时关闭，超过 144 小时退出待推送集合。补证不延长展示或子钱包余额追踪时间。即使合约进度已经前移，证据恢复后也能补算历史金额，过期批次不会重新进入待推送集合。

影子试跑保留 `--no-push`。以下查询只读本机扫描库，按链核对 `pending` 和 `incomplete` 数量。所有合约完成核对且没有缺口时返回零行。

```sql
SELECT b.chain, r.status, COUNT(*) AS batches
FROM batch_rebuild r JOIN batch b ON b.id = r.batch_id
GROUP BY b.chain, r.status;

-- 分发与转出不得使用同一条日志。应返回 0。
SELECT COUNT(*) AS duplicate_debits
FROM batch_flow f JOIN batch_leg l USING (batch_id, tx, log_index)
WHERE f.kind IN ('to_exchange', 'other_out');
```

## 成本控制与用量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `ONCHAIN_SCAN_DAILY_CU_CAP` | 300000 | 每日 CU 硬上限（UTC 日，按每个请求发出时的时钟计）；发请求前在事务里原子预留，超限拒发并熔断到次日 |
| `ONCHAIN_SCAN_MONTHLY_CU_CAP` | 9000000 | 每月 CU 硬上限（UTC 自然月，≈ $4.5）；超限熔断到下月 1 日 |
| `ONCHAIN_SCAN_DAILY_HEADER_CAP` | 1000 | 每日按块查时间戳的次数上限，超出部分插值并标注 |
| `ONCHAIN_SCAN_BREAKER_FAILURES` / `_COOLDOWN_MIN` | 5 / 15 | 连续失败多少次后熔断，以及冷却分钟数。HTTP 200 里的 JSON-RPC 限流错误也算失败；熔断原因只记类别和状态码（如 `rpc 429`），不记原始报错、URL 或 key |
| `ONCHAIN_SCAN_RPC_ATTEMPTS` / `_RPC_BACKOFF_MS` | 1 / 1500 | 单个请求遇到 429/网络错误时的尝试次数（每次尝试都计价）和递增退避毫秒数 |
| `ONCHAIN_SCAN_{BSC,ETH,BASE}_INTERVAL_MIN` | 15/15/3 | 各链扫描间隔 |
| `ONCHAIN_SCAN_SUBWALLET_INTERVAL_MIN` | 15 | 子钱包余额轮询间隔 |
| `ONCHAIN_SCAN_BACKFILL_HOURS` | 24 | 首次启动时回补多少小时 |
| `ONCHAIN_SCAN_{BSC,ETH,BASE}_RPC` | — | 指定节点（优先于 Alchemy） |
| `ONCHAIN_SCAN_DATA_DIR` / `ONCHAIN_SCAN_DB` / `ONCHAIN_SCAN_LABEL_DB` | `~/.signal-hub-onchain` | 本机存储（目录 700，文件 600） |
| `ONCHAIN_SCAN_ENV_FILE` | `~/.config/signal-hub/onchain-scan.env` | worker 和用量命令都读这个文件（已有的环境变量优先），保证打开同一个数据库 |
| `ONCHAIN_SCAN_PUSH_URL` / `ONCHAIN_SCAN_PUSH_SECRET`（或 `_SECRET_FILE`，默认 `~/.config/signal-hub/onchain-push-secret`） | — | 推送目标和共享密钥（≥ 32 字符） |

查看用量：`node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-usage.mjs [YYYY-MM-DD] [--reset-breaker]`。先打印所用数据库路径，再按链、按方法列出当日调用数、CU、失败数、被拒数，以及本月累计和熔断状态。每次失败另记一条 `usage_events`（kind `rpc_failure`，内容为「错误类型 方法 类别」，如 `rate_limit eth_getLogs HTTP 429`，保留 30 天），可按天统计 429；熔断记为 `breaker_open`。worker 的启动行和每轮日志带 `rpc` 字段（每条链用的是 public / alchemy / custom），每轮重新判断，Alchemy key 文件出现后下一轮自动切换，并单独记一行 `onchain.scan.rpc_mode`。

单实例：worker 启动时在数据库里取锁（同机按 PID 判断持有者是否存活，15 分钟未刷新视为失效），运行中每分钟续租一次，单轮再长也不会失效；万一发现锁已被别的进程拿走，立即退出。手动 `--once` 撞上正在运行的服务会直接退出，不会两个进程一起扫、一起花预算。

回放：`scripts/onchain-scan-replay.mjs` 只有在官方公共节点（PublicNode、rpc.mevblocker.io）或离线夹具上才不受预算限制。设了其他 `ONCHAIN_SCAN_<CHAIN>_RPC`（可能是付费节点）时，每个请求还要通过生产预算（worker 的数据库、真实 UTC 日和月），超限就拒发。

### 成本估算（按实测计量，2026-12-14）

三条链都用真实区块回放，经扫描器自己的计价器统计（`scripts/onchain-scan-replay.mjs` 输出的 `usage`）。每一次尝试都计入，包括起点区块头和 429 之后的重试；多日回放按每个模拟日分别累加（上一版只取了最后一天，低估了用量）。价格按 Alchemy $0.5 / 百万 CU 计。

| 链 | 回放 | 实测 CU | 折合每天 |
| --- | --- | --- | --- |
| Base（O） | 70,300,000–70,345,000，150 分钟，51 轮（每 3 分钟） | 3,710 | ≈ 3.5 万 |
| Ethereum（CT/PIEVERSE） | 26,600,000–26,630,000，4.2 天，401 轮；公共节点不稳，含 43 次重试（6 次 HTTP 429、37 次超时） | 32,130（逐日：3,150 / 7,324 / 8,238 / 7,738 / 5,680）；同区间另一次回放 95 次重试，33,686 | 最高 ≈ 0.9 万 |
| BSC（5 个合约） | 139,350,000–139,366,000，2 小时，9 轮，9,485 条日志 | 716 | ≈ 0.9 万 |

另外几项按调用次数推算：

- 区块时间戳：公共节点的日志自带 `blockTimestamp`，实测几乎不查区块头。如果 Alchemy 的日志不带，最多每天 1,000 次 × 20 = 2 万 CU（上限 `ONCHAIN_SCAN_DAILY_HEADER_CAP`）。
- 子钱包：每 100 个地址 1 次 multicall（26 CU），每 15 分钟一轮。一个 500 地址的分发事件在 72 小时内每天约 1.25 万 CU；1,000 个地址约 2.5 万。单个事件最多 3,000 次调用（`maxBalanceCallsPerEvent`），这是容量边界：同时到达的 1,000 个地址正好跟满 72h（2,880 次）；接收方分批到达时，最后一批的 72h 会把总轮数拉长，超过 3,000 次后该事件停止余额轮询（日志和后续转出统计不受影响），状态里显示「已停止」。
- 关注地址余额：每 6 小时一轮，最多 8 个合约 × 300 个地址，每天 ≤ 2,500 CU。Safe 余额每小时一轮，每天几百 CU。

| 场景 | 每天 CU | 每月 CU | 每月费用 |
| --- | --- | --- | --- |
| 平常（三链扫描 + 余额） | ≈ 5.5 万 | ≈ 165 万 | ≈ $0.8 |
| 日志不带时间戳（区块头打满） | ≈ 7.5 万 | ≈ 225 万 | ≈ $1.1 |
| 再加一个 500 地址的分发事件整月持续跟踪 | ≈ 8.8 万 | ≈ 264 万 | ≈ $1.3 |
| 两批 500 地址事件整月并行 + 区块头打满 | ≈ 10 万 | ≈ 300 万 | ≈ $1.5 |
| 硬上限 | 30 万（日） | 900 万（月） | ≤ $4.5 |

以上是按样本外推的场景值，不是最坏情况：跨度减半、长时间补扫、重试和 Safe 数量增加都会多花；单次 72 小时事件只多约 $0.02。真正的上限是日、月硬上限，它只管同一个用量库，另起数据库或同一 Alchemy 账户的其他服务不在其内。

## 香港新表：迁移与回滚

数据库路径：`$SIGNAL_HUB_RUNTIME_DIR/market-alerts/altcoin-probe.sqlite`（未设 `SIGNAL_HUB_RUNTIME_DIR` 时为 web 工作目录下的 `.signal-hub/market-alerts/altcoin-probe.sqlite`），与一期同一个文件。

第一次收到合法推送时，`ensureOnchainTables()` 执行 `CREATE TABLE IF NOT EXISTS`，新建以下 4 张表，不改任何已有表：

- `onchain_scan_batches`：已收批次（去重、防回退；去重和过期判断在同一个 `BEGIN IMMEDIATE` 事务里）
- `onchain_scan_events`：事件存档（保留 90 天；内容没变的行不重写）
- `onchain_scan_profiles`：地址档案（推送里没有的删除，没变的不重写）
- `onchain_scan_status`：扫描状态、当前事件集合（`k='current'`）、最近一次接收结果（含被跳过的坏事件数）

接口检查顺序：密钥是否配置（503）→ 签名头格式和 ±5 分钟时间窗（401）→ 声明的 Content-Length（413）→ 按流读取，超过 2 MiB 立即中止（413）→ 常量时间验签（401）→ 打开数据库。前几步都不读请求体，也不创建数据库文件。

回滚：
1. 从 `.env.local` 删除 `ONCHAIN_SCAN_PUSH_SECRET` 并重启 web。接口随即返回 503，面板继续显示最后一次状态，2 小时没有新推送后标为过期。
2. 如需清表（先停 Orca worker 或确认密钥已删）。先按 web 服务的实际配置定位数据库：`SIGNAL_HUB_RUNTIME_DIR` 有值就用它，没有就用 web 工作目录下的 `.signal-hub`：

   ```sh
   DIR="${SIGNAL_HUB_RUNTIME_DIR:-<web 工作目录>/.signal-hub}"   # 先确认路径，再执行
   ls -l "$DIR/market-alerts/altcoin-probe.sqlite"
   sqlite3 "$DIR/market-alerts/altcoin-probe.sqlite" "BEGIN IMMEDIATE;
     DROP TABLE IF EXISTS onchain_scan_batches; DROP TABLE IF EXISTS onchain_scan_events;
     DROP TABLE IF EXISTS onchain_scan_profiles; DROP TABLE IF EXISTS onchain_scan_status; COMMIT;"
   ```

   表不存在时，面板不显示。一期的表不受影响。
3. 回滚代码只需撤掉本分支提交；`src/proxy.ts` 只多放行了这一条精确路径。

## 上线步骤

### Orca 本机
1. 放置 Alchemy key：`~/.config/signal-hub/alchemy-key`（权限 600，只写 key 一行），或设环境变量 `ALCHEMY_API_KEY`。key 不进仓库。
2. 生成共享密钥（先收紧 umask，文件一创建就是 600）：`(umask 077 && openssl rand -hex 32 > ~/.config/signal-hub/onchain-push-secret)`。
3. 写 `~/.config/signal-hub/onchain-scan.env`，至少包含 `ONCHAIN_SCAN_PUSH_URL=https://<站点>/api/onchain-scan/ingest`；成本上限和间隔按需填写。
4. （可选）从 VPS 复制一份标签库到 `~/.signal-hub-onchain/probe-labels.sqlite`。不复制也能运行，只用代码自带的交易所标签。
5. 如本机留有更早版本试跑出来的 `~/.signal-hub-onchain/onchain-scan.sqlite`，先改名备份，不要直接删除（表结构已变，`CREATE IF NOT EXISTS` 不会补列；但旧库的 `rpc_usage` 记着当月已用的付费额度，删掉会让月预算从零算起。用新库时，按旧库 `scripts/onchain-scan-usage.mjs` 的本月用量相应调低 `ONCHAIN_SCAN_MONTHLY_CU_CAP`）。然后先空跑一次：`NODE_USE_ENV_PROXY=1 node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-worker.mjs --once --no-push`，再用 `onchain-scan-usage.mjs` 看用量。
6. 安装 systemd 用户单元 `~/.config/systemd/user/signal-hub-onchain-scan.service`：

   ```ini
   [Unit]
   Description=Signal Hub independent on-chain scanner (Orca compute node)
   After=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=%h/Claude-Workspace/signal-hub
   Environment=NODE_USE_ENV_PROXY=1
   Environment=ONCHAIN_SCAN_ENV_FILE=%h/.config/signal-hub/onchain-scan.env
   UMask=0077
   ExecStart=%h/.local/share/signalhub-tools/node_modules/.bin/node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-worker.mjs
   Restart=on-failure
   RestartSec=60
   KillSignal=SIGTERM
   TimeoutStopSec=30
   Nice=10

   [Install]
   WantedBy=default.target
   ```

   然后 `systemctl --user daemon-reload && systemctl --user enable --now signal-hub-onchain-scan`。代理变量（`HTTPS_PROXY` 等）写在 `onchain-scan.env` 里，不改全局配置。worker 自身也会设 `umask 077`。

### 香港 VPS
1. 合并、发布本分支（走现有自动更新流程，不新增服务）。
2. 在 `.env.local` 加入 `ONCHAIN_SCAN_PUSH_SECRET=<与 Orca 同一密钥>`，重启 web。
3. 验证：不带签名请求该接口应返回 401；Orca 推送一次后，`/alerts/probe` 应出现「独立链上扫描」面板。
