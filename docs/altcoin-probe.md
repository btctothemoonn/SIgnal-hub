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
