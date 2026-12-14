# 山寨尽调

## 标签来源

| 上游 | 覆盖 | 仓库最后提交（UTC） | 导入文件最后提交（UTC） | 仓库许可 |
| --- | --- | --- | --- | --- |
| [brianleect/etherscan-labels](https://github.com/brianleect/etherscan-labels/tree/923aba72c7e2d0682f7ae6194b6140bd90668dc9) | Ethereum、BSC | 2023-10-01 | Ethereum 2023-06-17，BSC 2023-03-26 | [MIT](https://github.com/brianleect/etherscan-labels/blob/923aba72c7e2d0682f7ae6194b6140bd90668dc9/LICENSE) |
| [dawsbot/eth-labels](https://github.com/dawsbot/eth-labels/tree/d9b21aefeded56f7fce7208d6fa173d128526c1b) | Ethereum、BSC、Base | 2026-09-25 | 2026-07-10 | [MIT](https://github.com/dawsbot/eth-labels/blob/d9b21aefeded56f7fce7208d6fa173d128526c1b/LICENSE) |

两个仓库的 MIT 许可允许在保留许可和版权声明的条件下再分发其有权授权的材料。上游 README 均说明标签采自区块浏览器。[Etherscan 服务条款](https://etherscan.io/terms) 对复制地址标签设有授权要求，因此仓库只提供从固定 GitHub 提交下载、筛选和本地导入的脚本。部署方取得适用的标签使用许可后，在部署目录运行：

```sh
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/import-altcoin-probe-labels.mjs
```

默认写入 `$SIGNAL_HUB_RUNTIME_DIR/market-alerts/probe-labels.sqlite`，未设运行目录时使用 `.signal-hub`。可用 `PROBE_LABEL_DB` 或脚本的第一个参数指定数据库文件。采集端可用 `openProbeLabelDb()` 打开同一文件，再传给 `createLabelLookup(db)`。

导入仅保留带可识别交易所名的钱包、做市商、跨链桥和 DEX 路由。热钱包和冷钱包统一映射到契约的 `exchange_hot`。手工记录可用 `importProbeLabels(db, entries)` 写入，标为 `own_db`。同一链和地址的手工记录优先，重复导入会更新 `label_db` 记录。地址按链查询且忽略大小写。

2026-12-09 对临时 SQLite 实际导入 987 条，Ethereum 894 条、BSC 88 条、Base 5 条。Base 覆盖有限，上游的 Coinbase、Gate、Phemex 钱包条目使用截断地址，导入时跳过。

## Safe 识别与 EDEN 核对

`probeSafe(chain, address)` 默认使用对应链的 PublicNode RPC。可用 `rpcUrls` 覆盖端点，或用 `blockTag` 指定历史区块。函数通过 `getThreshold()`、`getOwners()` 检查 Safe 接口，返回门限和签名人地址。无有效接口结果时返回 `null`，RPC 请求失败时抛出错误供调用端重试。`sharedOwners(a, b)` 返回去重后的小写交集。

核对了 2026-12-08（美西时间）Ethereum 上 [OpenEden EDEN 合约](https://etherscan.io/token/0x24a3d725c37a8d1a66eb87f0e5d07fe67c120035) 的两笔转出和一笔收款。两只钱包分别在区块 `26586388`、`26586968` 转出。通过 dRPC 查询区块 `26586968` 的 Safe 状态，并用 PublicNode 核对 2026-12-09 的状态，结果相同。

| 地址 | 核对结果 |
| --- | --- |
| `0xac76d02b1d1ea4d37a7576504b800e113ff9a3bd` | Safe 1.5.0，3/4。[转出回执](https://etherscan.io/tx/0xb41f6ae7616f5c53a8ea73a963b1282ae99e360bc31dcca9c52b7cf490f0aa4c) |
| `0x107a0cdba237d6d8ea317f4f72e795bf912c6ebb` | Safe 1.5.0，3/4。[转出回执](https://etherscan.io/tx/0x8af9b5bf1e890e1983db57fe0c5be0a0785338987fe2cbba7da8e4b850f94c0f) |
| `0x58edf78281334335effa23101bbe3371b6a36a51` | SQLite 命中 `KuCoin 20`，`exchange=KuCoin`、`role=exchange_hot`、`source=label_db`。[收款回执](https://etherscan.io/tx/0xed06236957ee85b958992a80dd100f43fde02b998e9fb69d6656cf189e1e686a) |

两个 Safe 共用签名人 `0xcfc865258fdef9d03c9d6b31ee8d1b95bd52c2ca` 和 `0x5eb055295565c61ab8b59ec2c07b65fab75b854a`。`masterCopy()` 均返回 `0xff51a5898e281db6dfc7855790607438df2ca44b`，与 Safe 官方登记的 1.5.0 实现地址一致。[Safe 部署清单](https://github.com/safe-global/safe-deployments/blob/main/src/assets/v1.5.0/safe.json)

## 链上归因与逐笔复核

追踪器按区块和日志顺序处理 ERC-20 转账。中转地址按先入先出分配已观测的余额，小额转出同样扣减余额；超过已追溯余额的部分只计入该笔链上原额。归集卡的数量是沿这条路径可归因的金额。多方混款时，项目方与其他来源分别统计。高交易计数（nonce）不证明交易所身份，单独识别出多签也不证明项目方归属。

展开资金路径的「查看链上记录」可核对交易哈希、日志序号、区块时间（UTC）和链上原额。时间读取自对应区块头，节点返回不一致的区块哈希时，本轮扫描报错。新规则启用后，旧卡在重算前不参与展示，旧版待发事件停止投递，保留历史去重记录。

## 链上增强一期（2026-12-14，未上线）

只做不花钱的部分：不接付费服务，不新增 RPC 提供方，不做 Sui，不改数据库结构。新状态都写进现有 `probe_meta` 表的 JSON 值里。

### 交易所标签与内部归集

`src/lib/altcoin-probe-exchange-labels.json` 是离线整理好的成品数据，共 1574 条，覆盖 Bybit、Bitget、Gate.io、OKX、KuCoin 在 ETH、BSC、Base 上的钱包。和 12-09 导入的 987 条相比，新增 1491 条。生产上不做实时整理，只在首次查询时把这份文件读成一张约 1.6k 行的表。

| 来源键 | 来源 | 规则 |
| --- | --- | --- |
| `defillama:okex` / `kucoin` / `gate-io` | [DefiLlama-Adapters@59c2ae79](https://github.com/DefiLlama/DefiLlama-Adapters/tree/59c2ae794458cabb350313ecbdb8afc3bc0ab469/projects) 的交易所储备地址，按链列出 | 原样收录 |
| `defillama:bitget` | 同上，Bitget 的 `evmOwners` 写明用于 ethereum、bsc、base | 原样收录 |
| `*:eoa` | 上述地址用到其他链上，以及 dawsbot/eth-labels@d9b21aef 在 World Chain、Avalanche 上的 Bybit、OKX 等标签 | 2026-12-14 用 PublicNode 逐条核对：目标链上无合约代码，且至少一条链上有出账 nonce，确认是同一私钥控制的 EOA。合约地址不跨链借用 |
| `etherscan` / `basescan` | CAP 样本两端：`0xf89d…eaa40` 为 Bybit: Hot Wallet（Etherscan、BaseScan），`0x5cbd…267d` 为 ByBit Deposit（Etherscan，只用于 Ethereum） | 人工核对 |

整理脚本在 `scripts/offline-exchange-labels/`，只解析源文件文本，不执行上游代码。查询优先级：手工 `own_db` → 已核实 Ethereum 地址 → 批量导入 `label_db` → 本表 → 从 Ethereum 借用的交易所标签。只按完整地址匹配，不按前缀认人。

充值地址（有交易所充值标签，或按「转入后 6 小时内转出 ≥80%」推断）或热钱包转入同一家交易所热钱包，记为「交易所内部归集」。这部分不计外部流入，卡片的 `internalSweeps` 保留两端标签、标签来源和逐笔证据。上游来源能追到时，只在来源那一跳计一次。没有标签的直接转入仍按外部流入处理，来源显示「未标注地址（身份待核实）」。ZETA 样本的发送方就是 Coinbase Prime 托管资助的普通 EOA，不能当成充值地址。

### 集中提币后批量分发

`altcoin-probe-dispersal.ts` 识别同一来源在 6 小时内（按区块数折算）向至少 20 个未标注地址转账的模式。接收方超过 3 个上游的地址按池子或路由处理，交易所地址按提币处理。读链时，低于 2 万美元追踪门槛的转账不再丢弃，而是保留同一来源扇出 ≥20 笔的那部分。每条链每轮最多保留 5000 笔，不读区块头，因此不增加 RPC 调用。事件 ID 取首笔提币的交易哈希加日志序号。重复扫描按交易哈希加日志序号取并集，所以 230 个地址和 292 个地址两次快照仍是同一事件，不会相加。事件记录首笔提币量、已分发量、剩余量和接收地址数，后续动作挂在 `followUps` 上（回流交易所、二次转出、兑换和补 Gas）。补 Gas 是原生币转账，本期只搭好结构，还没有采集。

### 同签名人多签

`altcoin-probe-multisig.ts` 按签名人集合聚类，集合完全一致才合并。每笔提币记录首次观测时的签名人集合，之后签名人变更也不改写。账本滚动保留 72 小时，正好是开案时回看的 24 小时加上案件存续的 48 小时，列出各交易所的提币小计、总额和各 Safe 余额。Safe 探测仍是每条链每轮最多 6 个地址，先查充值来源，再查大额提币接收方。探测结果连同余额缓存在 `probe_meta` 中，有效期 6 小时，同一地址 6 小时内最多调用 3 次 eth_call。原来每 15 分钟要重查一次，现在调用量反而减少。不依赖行情的主动扫描需要付费 RPC，本期不做，只在妖币雷达已经开案的窗口内识别和归并。

### 覆盖说明与恢复

卡片的 `coverage` 会写明「流通量缺数据，占比按总供应量计算」或「总供应量读取失败」。另外还会写明暂不支持的链，以及小额转账超过上限而被截断的情况。节点限流或请求预算用尽时，错误显示为「节点限流或请求预算用尽，本轮保留上一版卡片」。账本按案件存在 `probe_meta` 的 `ledger:<caseId>` 键下，重启后接着合并。案件过期后清理对应账本，Safe 缓存过期后也一并清理。

### 对 VPS 的影响（预估）

不新增常驻进程，全部在原尽调循环里按批计算。单轮每条链额外保留不超过 5000 笔小额转账，约 1–2 MB，本轮结束后释放。标签表常驻约 1 MB。每个案件的账本 JSON 有上限：分发事件 10 个，每个最多 1000 笔，加上多签记录 500 条，通常只有几十 KB。CPU 方面只多了线性扫描和小表合并，相对现有的日志拉取可以忽略。
