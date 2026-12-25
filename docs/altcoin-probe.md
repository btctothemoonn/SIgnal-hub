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

展开资金路径的「查看链上记录」可核对交易哈希、日志序号、区块时间（UTC）和链上原额。时间读取自对应区块头，节点返回不一致的区块哈希时，本轮扫描报错。新规则启用后，旧卡在重算前不参与展示，旧版待发事件停止投递，保留历史去重记录。归因版本号是 `PROBE_ATTRIBUTION_VERSION`，一期第 3 轮（12-14）升为 `altcoin-probe-v3`。

## 链上增强一期（2026-12-14，未上线）

12-14 主人决定：一期只保留交易所地址标签和内部归集识别（CAP 样本那部分）。批量拆分（O）和多签跨日归并（CT）改由二期独立扫描负责，见 `docs/onchain-scan.md`，一期不再有这两类卡，也没有对应的账本。只做不花钱的部分：不接付费服务，不新增 RPC 提供方，不做 Sui，不改数据库结构。

### 交易所标签

`src/lib/altcoin-probe-exchange-labels.json` 是离线整理好的成品数据，共 1574 条，覆盖 Bybit、Bitget、Gate.io、OKX、KuCoin 在 ETH、BSC、Base 上的钱包。12-09 导入的旧库有 987 条，两者重叠 83 条，合并后 2478 条，实际新增 1491 条。按审查核对，其中 1340 条原来查不到、现在能匹配；另外 151 条原来就能通过借用 ETH 标签查到。生产上不做实时整理，只在首次查询时把这份文件读成一张约 1.6k 行的表。

| 来源键 | 来源 | 规则 |
| --- | --- | --- |
| `defillama:okex` / `kucoin` / `gate-io` | [DefiLlama-Adapters@59c2ae79](https://github.com/DefiLlama/DefiLlama-Adapters/tree/59c2ae794458cabb350313ecbdb8afc3bc0ab469/projects) 的交易所储备地址，按链列出 | 原样收录 |
| `defillama:bitget` | 同上，Bitget 的 `evmOwners` 写明用于 ethereum、bsc、base | 原样收录 |
| `*:eoa` | 上述地址用到其他链上，以及 dawsbot/eth-labels@d9b21aef 在 World Chain、Avalanche 上的 Bybit、OKX 等标签 | 2026-12-14 用 PublicNode 核对：目标链上无合约代码，且至少一条链上有出账 nonce（同一私钥控制的 EOA）。合约地址不跨链借用。运行时等级为 `inferred`，标签后缀「（跨链推断）」，不当作本链已证实的交易所钱包（见下文） |
| `etherscan` / `basescan` | CAP 样本两端：`0xf89d…eaa40` 为 Bybit: Hot Wallet（Etherscan、BaseScan），`0x5cbd…267d` 为 ByBit Deposit（Etherscan，只用于 Ethereum） | 人工核对 |

整理脚本在 `scripts/offline-exchange-labels/`，只解析源文件文本，不执行上游代码。`verify.py` 按批固定区块高度核对（`eth_getCode`、`eth_getTransactionCount` 都带该高度），并把每个结果的高度写下来；RPC 没返回结果的记为缺失。`build.py <目录> <输出> <日期>` 跳过缺失项，写出运行时读取的对象（`generatedAt`、`verifiedAtBlocks`、`sources`、`rows`）。仓库里这份成品是改脚本之前生成的，还没有 `verifiedAtBlocks`；下次重建时会带上。查询优先级：手工 `own_db` → 已核实 Ethereum 地址 → 批量导入 `label_db` → 本表 → 从 Ethereum 借用的交易所标签。只按完整地址匹配，不按前缀认人。

### 内部归集与「待核实」

只在热钱包最终到账时计算。排除两端均已在本链确认的跨所业务后，下列三部分之和等于实际到账量。单独转进充值地址的第一跳不另计一次。

| 部分 | 含义 | 卡片 |
| --- | --- | --- |
| 外部流入 | 能沿路径追到上游发送方的份额，或本链已识别的持有人直接打入的份额。到账端必须有本链热钱包标签，最后一跳任一端为跨链推断时整笔待核实 | 计入「项目方充值 / 大户充值」 |
| 确认内部归集 | 充值地址或热钱包转入同一家交易所热钱包，两端都有本链标签，且没有被上游追到的份额 | 计入「交易所内部归集」，不算外部流入 |
| 待核实 | 其余部分：未标注地址直接打入又没有上游、中转地址或持有人转出多于已见转入的差额（来源未追溯）；按行为推断的充值地址里未追到上游的部分（推断充值地址）；任一端只有跨链推断标签的整笔（跨链推断标签，追到上游也一样） | 卡片 `pending` 字段和面板上的「待核实 … 枚」，不计外部流入，不推送 |

两个不同交易所钱包之间的转账属于交易所业务，不计入上面三类；只有两端（转出端是充值地址或热钱包）都有本链标签时才这样排除，有一端只是跨链推断的仍记待核实。行为推断的充值地址要同时满足：转入后 6 小时内转出至少 80%，而且转出不超过已见转入的 1.25 倍；转出更多的地址算持有人。没有可报告的外部流入、提币或内部归集，但待核实金额达到成卡门槛时，出一张「大户充值」卡并标 `unverifiedSource`，标题写「来源待核实」。

内部归集卡的金额和笔数按全部确认归集计算，明细最多列 20 笔；推断和跨链推断的归集在明细里标「待核实」。上游来源能追到时，只在来源那一跳计一次。

第一遍追踪会把缺少身份的直转列入待核实。若发送方在窗口内转出多于转入、被判为来源地址，且直达本链已标注热钱包，worker 会将它和已追溯的上游来源一起探测。相同完整地址只占一个名额。排名按各自实际归因份额加上可核对的直转额计算，共用中转地址时各算各的。已知 WalletSimple 跳过探测。门限和签名人都有效才按 Safe 多签重新追踪，无法确认的直转继续待核实。识别出 Safe 不能证明项目方身份。

ZETA 样本的发送方是由 Coinbase Prime 托管地址资助的普通 EOA。资助关系不足以认定它是交易所充值地址，因此整笔记待核实。

### 解读与通知

充值金额、美元价值、路径证据和推送门槛只计可归因的外部流入。跨链选卡时优先选可推送的卡。充值依据取自选中路径的实际收款钱包。同卡的待核实部分单列，通知使用当轮的标题和估值，末行只列一次待核实金额与原因。仅待核实的卡不调用模型，也不推送。

有模型解读时，原有 `card_json` 会保存一份链上证据摘要，用于判断能否复用解读。链、合约、标签、精确数量、路径或待核实明细变化都会让旧解读失效，模型不可用时显示规则文案。旧 v3 卡没有这份摘要，重算时不会复用它的模型文案。摘要不进入页面快照。

生产者、设备投递和浏览器通知都按「案件＋标签」去重。设备读到旧归因版本或已过期的探针事件时只推进游标。已经登记的旧记录保留，发送前仍会复查版本。同案不同标签可以分别送达，同一标签的金额变化不重发。

提币卡沿用单笔 5 万美元门槛，收款地址须无任何标签。路径和时间标记逐笔使用转出钱包的标签等级。同一家交易所同时出现本链和跨链推断钱包时，摘要分列两部分金额。含推断钱包的提币卡保留规则文案。

### 证据完整性与覆盖说明

同一高度的所有转账日志（小额的也算）必须指向同一个区块哈希，也必须和本轮已经读过的该高度块头一致，否则整轮作废，下轮重读。12-25 起（PM #95，未上线）每轮只读新增区块：已完整读过的区块和其中的转账按链保存，结果与整段重读 24 小时相同，规则、阈值、推送和案例选择不变；没读到链头前该币报未读完并保留上一版卡片。做法见 docs/rpc-usage.md 末节。卡片保留逐笔交易哈希、区块、区块哈希、交易序号、日志序号和原始精度金额，标签保留来源说明（`labelSource`）。卡片的 `coverage` 写明流通量或总供应量缺数据、暂不支持的链；节点限流或请求预算用尽时，错误显示为「节点限流或请求预算用尽，本轮保留上一版卡片」。Safe 探测计入该链读取器的请求预算。内部归集卡只用规则文案，不调用模型。

### 对 VPS 的影响（预估）

沿用原尽调循环和数据库，不增加常驻进程或账本。标签表预计常驻约 1 MB。每次读取一个币的一条链时，直转和中转来源共用最多 6 个 Safe 探测名额。每个地址最多查一次门限、一次签名人，合计最多 12 次请求，仍计入该链读取器的 200 次请求预算。恢复直转探测后，实际请求数可能比漏探测的版本增加。证据变化也可能触发新的模型解读。实际增量需在获批上线后观测。
