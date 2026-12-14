# 独立链上扫描（山寨异动二期）

重计算在 Orca 本机，香港 VPS 只接收和展示。两边不互查数据库，只有 Orca → 香港的单向签名推送。

```
Orca 本机（6 核 8G）                                               香港 VPS（2 核，只收不算）
┌───────────────────────────────────────────────┐            ┌──────────────────────────────────┐
│ scripts/onchain-scan-worker.mjs（systemd 用户单元）│            │ Next.js web（现有服务，不新增进程） │
│  每 30 s 看哪条链到点：BSC/ETH 15 分钟、Base 3 分钟 │            │                                  │
│  ├ reader：同链 8 合约合并一次 eth_getLogs，       │            │ POST /api/onchain-scan/ingest     │
│  │  游标续扫（只读新块，事务提交，不漏不重）         │  HMAC 签名  │  ├ 验签（±5 分钟，常量时间比较）   │
│  ├ meter：每日 CU 硬上限 + 连续失败熔断 + 区块头上限 │ ─────────▶ │  ├ 只写 4 张新表 onchain_scan_*   │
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

## 判定（与一期的区别）

- **扫描**：按游标只读「链头 − 确认数」之前的新块；每段日志和游标在一个事务里提交，中断后从游标续扫。节点报区间过大时自动减半。
- **提币**：交易所热钱包 → 非交易所，且金额 ≥ $20k，写入 `withdrawal` 表。
- **批量分发**：未标注地址在 6 小时链上时间内转给 ≥ N 个新地址时，生成一条事件，id 固定为「来源提币 tx:log」。腿数只增不减，72 小时后关闭并保留汇总；后续动作只统计接收方自己那条腿之后的转账。
- **同签名人多签**：签名人在提币当时的区块上读取；节点没有历史时退回最新状态，并标注「latest」。余额按（链、代币、Safe）分别记录，不跨币。收筹段的规则：相邻两笔提币间隔 ≤ 72h 就连成一段，最后一笔之后 72h 不再显示（最多回看 14 天）。
- **一期代码只按接口复用**：标签、ownerKeyOf、buildClusters、probeSafe(blockTag)、DISPERSAL_RULES。一期文件一行未改。

## 成本控制与用量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `ONCHAIN_SCAN_DAILY_CU_CAP` | 300000 | 每日 CU 硬上限（UTC 日）；发请求前先计价，超限拒发并熔断到次日 |
| `ONCHAIN_SCAN_DAILY_HEADER_CAP` | 1000 | 每日按块查时间戳的次数上限，超出部分插值并标注 |
| `ONCHAIN_SCAN_BREAKER_FAILURES` / `_COOLDOWN_MIN` | 5 / 15 | 连续失败多少次后熔断，以及冷却分钟数 |
| `ONCHAIN_SCAN_{BSC,ETH,BASE}_INTERVAL_MIN` | 15/15/3 | 各链扫描间隔 |
| `ONCHAIN_SCAN_SUBWALLET_INTERVAL_MIN` | 15 | 子钱包余额轮询间隔 |
| `ONCHAIN_SCAN_BACKFILL_HOURS` | 24 | 首次启动时回补多少小时 |
| `ONCHAIN_SCAN_{BSC,ETH,BASE}_RPC` | — | 指定节点（优先于 Alchemy） |
| `ONCHAIN_SCAN_DATA_DIR` / `ONCHAIN_SCAN_DB` / `ONCHAIN_SCAN_LABEL_DB` | `~/.signal-hub-onchain` | 本机存储 |
| `ONCHAIN_SCAN_PUSH_URL` / `ONCHAIN_SCAN_PUSH_SECRET`（或 `_SECRET_FILE`，默认 `~/.config/signal-hub/onchain-push-secret`） | — | 推送目标和共享密钥（≥ 32 字符） |

查看当日用量：`node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-usage.mjs [YYYY-MM-DD] [--reset-breaker]`。会按链、按方法列出调用数、CU、失败数、被拒数，以及熔断状态。

用量估算（Alchemy，$0.5 / 百万 CU）：Base 每 3 分钟一次，每次 blockNumber+getLogs 共 70 CU，约 3.4 万 CU/天；BSC 与 ETH 每 15 分钟一次，合计约 1.3–2 万 CU/天；Safe 识别、余额 multicall 和子钱包轮询每天几千 CU；区块头最多 1000 次 × 20 = 2 万 CU/天。正常情况每天约 6–8 万 CU，即每月约 $1–1.2。硬上限 30 万 CU/天，对应每月最多约 $4.5。

## 香港新表：迁移与回滚

第一次收到合法推送时，`ensureOnchainTables()` 在现有 `altcoin-probe.sqlite` 里执行 `CREATE TABLE IF NOT EXISTS`，新建以下 4 张表，不改任何已有表：

- `onchain_scan_batches`：已收批次（去重、防回退）
- `onchain_scan_events`：事件（保留 90 天）
- `onchain_scan_profiles`：地址档案（每次整体替换）
- `onchain_scan_status`：扫描状态

未签名、签名错误或过期的请求不会创建数据库文件。

回滚：
1. 从 `.env.local` 删除 `ONCHAIN_SCAN_PUSH_SECRET` 并重启 web。接口随即返回 503，面板显示最后状态并标为过期。
2. 如需清表：`sqlite3 <数据目录>/market-alerts/altcoin-probe.sqlite "DROP TABLE onchain_scan_batches; DROP TABLE onchain_scan_events; DROP TABLE onchain_scan_profiles; DROP TABLE onchain_scan_status;"`。表不存在时，面板不显示。
3. 回滚代码只需撤掉本分支提交；`src/proxy.ts` 只多放行了这一条精确路径。

## 上线步骤

### Orca 本机
1. 放置 Alchemy key：`~/.config/signal-hub/alchemy-key`（权限 600，只写 key 一行），或设环境变量 `ALCHEMY_API_KEY`。key 不进仓库。
2. 生成共享密钥：`openssl rand -hex 32 > ~/.config/signal-hub/onchain-push-secret && chmod 600 ~/.config/signal-hub/onchain-push-secret`。
3. 写 `~/.config/signal-hub/onchain-scan.env`，至少包含 `ONCHAIN_SCAN_PUSH_URL=https://<站点>/api/onchain-scan/ingest`；成本上限和间隔按需填写。
4. （可选）从 VPS 复制一份标签库到 `~/.signal-hub-onchain/probe-labels.sqlite`。不复制也能运行，只用代码自带的交易所标签。
5. 先空跑一次：`NODE_USE_ENV_PROXY=1 node --experimental-strip-types --experimental-transform-types scripts/onchain-scan-worker.mjs --once --no-push`，再用 `onchain-scan-usage.mjs` 看用量。
6. 安装 systemd 用户单元（`Environment=NODE_USE_ENV_PROXY=1`，`ExecStart` 用 Node 24 运行 worker，`Restart=on-failure`），然后 `systemctl --user enable --now`。

### 香港 VPS
1. 合并、发布本分支（走现有自动更新流程，不新增服务）。
2. 在 `.env.local` 加入 `ONCHAIN_SCAN_PUSH_SECRET=<与 Orca 同一密钥>`，重启 web。
3. 验证：不带签名请求该接口应返回 401；Orca 推送一次后，`/alerts/probe` 应出现「独立链上扫描」面板。
