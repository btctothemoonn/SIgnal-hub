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

## 链上增强一期（2026-12-14，未上线；第 1 轮审查修复 2026-12-14）

只做不花钱的部分：不接付费服务，不新增 RPC 提供方，不做 Sui，不改数据库结构。新状态都写进现有 `probe_meta` 表的 JSON 值里。

### 交易所标签与内部归集

`src/lib/altcoin-probe-exchange-labels.json` 是离线整理好的成品数据，共 1574 条，覆盖 Bybit、Bitget、Gate.io、OKX、KuCoin 在 ETH、BSC、Base 上的钱包。12-09 导入的旧库有 987 条，两者重叠 83 条，合并后 2478 条，实际新增 1491 条。按审查核对，其中 1340 条原来查不到、现在能匹配；另外 151 条原来就能通过借用 ETH 标签查到。生产上不做实时整理，只在首次查询时把这份文件读成一张约 1.6k 行的表。

| 来源键 | 来源 | 规则 |
| --- | --- | --- |
| `defillama:okex` / `kucoin` / `gate-io` | [DefiLlama-Adapters@59c2ae79](https://github.com/DefiLlama/DefiLlama-Adapters/tree/59c2ae794458cabb350313ecbdb8afc3bc0ab469/projects) 的交易所储备地址，按链列出 | 原样收录 |
| `defillama:bitget` | 同上，Bitget 的 `evmOwners` 写明用于 ethereum、bsc、base | 原样收录 |
| `*:eoa` | 上述地址用到其他链上，以及 dawsbot/eth-labels@d9b21aef 在 World Chain、Avalanche 上的 Bybit、OKX 等标签 | 2026-12-14 用 PublicNode 逐条核对：目标链上无合约代码，且至少一条链上有出账 nonce，确认是同一私钥控制的 EOA。合约地址不跨链借用。运行时等级为 `inferred`，标签后缀「（跨链推断）」，不当作本链已证实的热钱包 |
| `etherscan` / `basescan` | CAP 样本两端：`0xf89d…eaa40` 为 Bybit: Hot Wallet（Etherscan、BaseScan），`0x5cbd…267d` 为 ByBit Deposit（Etherscan，只用于 Ethereum） | 人工核对 |

整理脚本在 `scripts/offline-exchange-labels/`，只解析源文件文本，不执行上游代码。`verify.py` 记录核对时各链的区块高度，RPC 没返回结果的地址记为缺失。`build.py <目录> <输出> <日期>` 跳过缺失项，直接写出运行时读取的对象（`generatedAt`、`verifiedAtBlocks`、`sources`、`rows`）。查询优先级：手工 `own_db` → 已核实 Ethereum 地址 → 批量导入 `label_db` → 本表 → 从 Ethereum 借用的交易所标签。只按完整地址匹配，不按前缀认人。

充值地址或热钱包转入同一家交易所的热钱包，记为「交易所内部归集」，不计外部流入。充值地址要么带交易所充值标签，要么按行为推断：转入后 6 小时内转出至少 80%，而且转出不超过已见转入的 1.25 倍。转出远多于转入的地址算持有人，未解释的库存不归为内部归集。卡片的金额和笔数按全部归集计算，明细最多列 20 笔。已标注和行为推断的数量分开显示。上游来源能追到时，只在来源那一跳计一次。

未标注地址直接打进交易所、又没有上游时，仍按外部流入显示，来源写「未标注地址（身份待核实）」。这类地址也可能是该交易所未标注的充值地址。只有能追到上游或带标签的那部分达到推送门槛才推送，否则卡片标 `unverifiedSource`，不推送。ZETA 样本的发送方就是 Coinbase Prime 托管资助的普通 EOA，不能当成充值地址。

### 集中提币后批量分发

`altcoin-probe-dispersal.ts` 识别一种模式：同一来源在 6 小时链上时间内向至少 20 个未标注地址转账。时间先用节点随日志返回的 `blockTimestamp`；没有时按区块序二分，只核验边界块头（每个来源约 log₂n 个），不再按固定出块秒数折算。Base 真实 O 样本（2,478 条日志）回放结果为 230 → 292 → 500 个地址，同一事件，第三次合计 2,500,000 枚。

扫描范围：上游超过 3 个的地址按池子或路由处理，交易所地址的转出按提币处理。读链时，低于 2 万美元追踪门槛的转账不再丢弃，先保留扇出 ≥20 笔的来源，再保留其接收地址和账本里已有接收地址的后续小额转出。每条链每轮最多 5000 笔，超出就标截断。

起点和合并：起点是第一笔分发之前最早的那次交易所提币。事件按链、合约、起点交易加日志序号认定。后续扫描先按 ID 合并，再按共有明细合并，所以起点提币滑出 24 小时窗口后仍落在原批次上，保留原来源，不会重复记账。没有提币证据的批次单独标为「批量分发」，不声称已确认提币，也不给剩余量。之后的入账记为「其后另收」。超出已观测入账的转出记为「来自未观测到的库存」，不并入首笔提币。

后续动作：只认接收地址收币之后（按区块和日志序号）的转出，按日志身份去重，分类可以更新（例如之后补上交易所标签）。接收地址跨轮次保留，24 小时后的回流也能抓到。补 Gas 是原生币转账，本期没有采集，卡片上不显示。「首次收到」改成计数：在已扫描日志里此前没收过该币的地址数，不判断是否新钱包。

逐笔明细保留原始精度、交易序号、日志序号、区块哈希和链上时间。时间未知时存为 null，面板显示「时间未知」，不会显示成 1970 年。同一高度出现不同区块哈希时（小额日志也算），整轮作废重读。上限：每个事件 2000 笔、后续动作 500 条、保留 10 个事件。卡片最多列 200 笔明细，合计不受展示上限影响。触到上限时，地址数和金额显示「至少」，剩余量显示「—（有截断）」。

### 同签名人多签

`altcoin-probe-multisig.ts` 按签名人集合聚类，集合完全一致才合并，部分重合不合并。签名人按提币所在区块读取（eth_call 带 blockTag）。公共节点取不到历史状态时，退回读当前状态，并标为「仅当前签名人相同」，不确认当时就是同一组。签名人缓存（`safe:链:地址[@区块]`）和余额缓存（`bal:链:代币:地址`）分开存放，余额只对应本币，并显示读取时间。

Safe 探测每条链每轮最多查 6 个新地址。已缓存的地址不占名额，未查到的下轮轮转补上。候选是充值来源，加上全部被追踪的提币接收方（≥2 万美元日志门槛），不再另设 5 万美元门槛。探测失败（限流或报错）不缓存，错误写进 `errors`，卡面覆盖说明会写明。未探测的数量和失败次数也写进覆盖说明。这时总额显示「至少」，标签为「72h 观测到的提币」。探测请求计入该链读取器的 200 次请求预算。

账本按币种（`ledger:coin:<币>`）存放，滚动保留 72 小时，与案件生命周期无关。同一币持续触发时续用原案件（`renewed:<案件>`），不另开第二张卡。

### 覆盖说明与恢复

扫描进度按链和合约记录在 `progress:<链>:<合约>`：最后完整扫描的高度、哈希和时间。账本写入成功后才推进进度。节点中断后从上次高度续扫，最多多读 40 页日志。读不到的区段，包括停机超过 72 小时的部分，记为缺口，卡面显示「节点中断：…的转账未扫描，合计可能偏低」。卡片的 `coverage` 还写明：流通量或总供应量缺数据、暂不支持的链、小额转账截断、多签未探测或探测失败、只读到当前签名人。节点限流或请求预算用尽时，错误显示为「节点限流或请求预算用尽，本轮保留上一版卡片」。新的三类卡（批量分发、多签、内部归集）只用规则文案，不调用模型。

### 对 VPS 的影响（预估）

不新增常驻进程，全部在原尽调循环里按批计算，结果写进 SQLite，内存里不放跨轮缓存。

- 内存：单轮每条链额外保留不超过 5000 笔小额转账（约 1–2 MB），本轮结束即释放。标签表常驻约 1 MB。每个币的账本 JSON 有上限：10 个分发事件，每个最多 2000 笔，再加 500 条后续动作、2000 条多签记录。真实 O 规模（500 笔）约 150 KB；极端满额约 6 MB，只在处理该币时解析，处理完释放。卡片明细最多 200 笔，单卡约 20–60 KB。
- CPU：多出的部分是线性扫描、按区块排序和小表合并，相对日志拉取可以忽略。
- RPC：正常轮次与原来基本持平。Base 等节点随日志返回时间时，不读额外区块头；没有时每个分发来源约多读 log₂n 个边界块头，每轮最多 5 个来源。Safe 探测仍是每轮每链最多 6 个，并有 6 小时缓存。只有节点中断恢复后的那一轮会多读最多 40 页日志补扫。
