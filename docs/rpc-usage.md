# RPC 额度与用量（只读）

入口在「设置 → 信息健康 → RPC 用量」。管理员打开 `/settings/rpc` 时读取一次 `GET /api/rpc-usage`。切换占比与报错周期（今日 / 本月）复用同一快照，不重复请求。响应禁止客户端缓存，服务进程内缓存两个本地数据源 60 秒，UTC 日期和过期判断在每次返回时重新计算。没有余额查询、节点探测、提醒或新的后台任务。

## 面板展示与口径（Step 1A + 1B 统一视图）

- 页面统一按**提供商 / 节点角色 / 覆盖链**展示，不再按部署地域区分「香港 / Orca」。
- **顶部剩余额度看板**：
  - 始终展示 BlockPI 套餐剩余额度、BlockPI 本地授权名义余量。
  - 当本地计量有 Ankr 数据且环境变量配置了正整数 `ANKR_MONTHLY_CAP`（如 `200000000` Credits/月）时，追加「Ankr · 月度估算剩余额度」看板，所有文案显式标注**「估算」「非官方余额」**；未配置 `ANKR_MONTHLY_CAP` 时不展示卡片也不编造上限百分比。
  - 当多链扫描有任一链启用 `alchemy` 或 `custom` 模式时，追加「多链扫描 · 自设预算剩余」看板，明确标示为 **BSC / ETH / Base 三链共用的自设 CU 上限（非第三方账号套餐总额）**，不拆分为单链独立配额。
- **节点与提供商明细（全行百分比可视化）**：
  - **BlockPI（RU）**：显示套餐剩余 % 进度条及今日/本月占套餐 %；若站点本地计量捕获到 BlockPI 调用（次），按链客观列示「另含站点本地调用（BSC 今日 X 次 / 本月 Y 次；未计入上方 RU）」，不推断角色、绝不与官方 RU 账本相加。
  - **Ankr（Credits 估算）**：本地计量有数据时从「未接入」升级为「已采集 / 已过期」（按 `flushedMs` 满 15 分钟判过期），展示调用次数、按 JSON-RPC 请求项估算（200 Credits/项，批量按项计）的 Credits、报错与 429；仅在配置 `ANKR_MONTHLY_CAP` 时展示「月余估算 %」进度条与占上限估算 %（超限时剩余截为 0%、已用保留真实超额值与 >100%）。
  - **三链自设预算（CU）**：有链切换至 `alchemy`/`custom` 时展示三链共用自设预算剩余 % 与日/月占上限 %。
  - **无配额上限公共节点行（PublicNode · BSC / ETH / Base）**：当同链扫描处于 `public` 模式（或无扫描快照）时，按同链合并多链扫描与站点本地的 PublicNode 调用（单位均为 `次`，各周期按实际贡献来源独立判定新鲜度，单边过期或缺失时不互相掩盖或清零），显示同周期占公共调用 % 与报错率/正常率 %；若该链扫描已切至 `alchemy`/`custom`，站点侧 PublicNode 调用拆分为独立行且不计入扫描统计。
  - **其他本地提供商（dRPC / 站点 Alchemy / 站点自定义节点）**：本地计量出现对应记录时诚实展示，站点侧 Alchemy 标注「未接入上限」，不隐藏、不混淆单位。
  - **缺失周期 vs 真实 0 次**：跨 UTC 午夜/跨月或旧格式缺月导致 `row[period] == null` 时展示「该周期未统计」（并保留「快照已过期」提示），仅在统计对象存在且 `calls === 0` 时展示「今日 0 次 / 本月 0 次」。

## 接入顺序（另行批准发布后执行）

1. 先发布接收端。站点只读运行目录里的 `market-alerts/altcoin-probe.sqlite` 中 `onchain_scan_status` 的 `status` 单行，以及运行目录根下的 `rpc-blockpi.json`。缺源、锁等待超过 100 毫秒或内容无效时，仅相应数据不可用。未部署导出脚本时可以先看多链扫描快照。
2. 后更新多链扫描发送端。沿用原来的签名、变化推送、15 分钟心跳和批次去重。旧包保留各链当日调用和报错。新包带可选的 `status.usage.totals`，按生成时间覆盖，不累加重传。超过 2 小时标过期。支持展示 `public`、`alchemy`、`custom` 三种模式；统计按链汇总，若当月切换提供商，历史调用无法归属到单个端点，面板显式标注口径提示。
3. 独立采集器用户在保护目录之外放置 `scripts/export-rpc-usage.py`，在已有约 5 分钟周期任务之后独立调用。唯一参数是站点实际运行目录的绝对路径。由调度环境提供该路径，确保采集器用户可写且站点能读其 0600 文件。不得开放采集器私有目录。若用户不同，部署前需单独安排受限文件交接。导出失败不能影响原任务退出状态或触发重试、通知。

```sh
python3 /path/to/export-rpc-usage.py "$SIGNAL_HUB_RUNTIME_DIR"
```

导出使用 Python 标准库、SQLite `mode=ro`、`query_only`、150 毫秒锁等待和单次读事务。只读用户目录下的 `.hermes/btw-shadow/muse-gap/bsc.sqlite3` 和审核文件 `.config/btw-shadow/bsc-package-policy.json`。仅输出数值，时间单位为毫秒，同目录临时文件原子替换。缺失审核文件或样本不在审核有效期内时省略套餐总量和到期时间。账本读取失败保留旧文件，快照满 15 分钟标过期。回退时撤掉这次附加调用即可，不需要改采集器、配置或账本。

## 统计边界

- BlockPI 今日和本月取 `BLOCKPI` 全部通道的保守 RU，含 WS 通知、套餐检查和未回调的预扣。套餐余量来自最后样本，样本满 6 小时标过期。授权只在样本与 grant 匹配时展示。名义余量按授权上限扣除完整账本，最低为零。剩余授权时间不超过 15 秒也标过期。这里只展示读数，不能判断实际放行状态。
- 多链扫描（BSC / ETH / Base）的 calls 和 failures 来自 `rpc_usage`，按重试逐次计，排除 blocked。失败按响应日记，跨午夜可能与发送日不同。只有明确 HTTP 429 或 RPC 429 才进入 429 子项。熔断开启归到触发链，拒绝和连续退避不重复计。有效 result 才刷新最近成功。
- 首次启动从仍完整保留的最近 29 个 UTC 日及当日使用事件回填分类，后续按日持久化到 `rpc_daily_detail`，和 `rpc_usage` 一起保留约 400 天。统计起点按链最早记录显示，分类起点更晚时另标。过期快照保留原时间，同一月跨日只展示月值，跨月不沿用旧值。
- `dRPC` 在未启用共享池且无本地调用时展示「未启用」；启用 Step 2 租约共享池并配置本地密钥文件后按 CU 独立核算并强制 `eth_getLogs ≤ 100` 区块分段。

## 网站侧本地计量（Step 1B）

`market-opportunity-worker` 里的重点币（`watch-coin`）和山寨尽调（`altcoin-probe`）的 RPC 调用由 `src/lib/rpc-local-meter.ts` 计量，写入 `$SIGNAL_HUB_RUNTIME_DIR/market-alerts/rpc-local-usage.sqlite` 的 `rpc_local_usage` 表，按 UTC 日、提供商、链、消费方聚合。该库与 `rpc_usage`、BlockPI 账本互不相干。

- 钩子包在两处客户端所用的 fetch 外面：`watch-coin-worker.ts` 的 BSC（实时与归档）和 ETH 客户端，以及 `altcoin-probe-chain.ts` 的 `ChainReader`，包括 Safe 探测。节点选择、回退顺序、预算和重试都不变。响应对象原样返回，只观察调用方本来就会做的 `json()`，不会重复解析响应体。worker 启动时调用 `startRpcLocalMeter()` 才开始计量。未启动时钩子直接透传，测试和其他进程不会写库。
- 提供商只按请求 host 归类：`ankr`、`blockpi`、`alchemy`、`publicnode`、`drpc`，其余归 `custom`。库里只有这个分类、链名和计数，不存 URL、path、query 或 key，日志里也没有。
- `calls` 按每次 HTTP 尝试计，回退到下一节点算新的一次。`failures` 也按尝试计，每次尝试最多记一次，判定规则与调用方自己的解析一致，也就是凡是会让客户端换下一个节点的尝试都算失败：连接失败、超时、非 2xx、响应体无法解析都算。另外按请求形状区分：
  - 单条请求：`ChainReader` 遇到带 error、缺 `result` 或不是对象（比如收到数组）的响应算失败；watch-coin 客户端只在带 error 或响应为 null 时算失败。
  - 批量请求（JSON 数组，只有 `ChainReader` 读区块头时用）：响应不是数组，或数组里有 null 项（`loadHeaders` 读 `r.id` 时会抛错并换节点）时算失败。其他出错的项会交给后续的单条补查，不算这次尝试失败。但只要批内有一项明确限流，这次尝试就记一次失败和一次 limited。
- `limited` 只算三种情况：HTTP 429、JSON-RPC `code=429`，以及错误文本按整词出现 rate limit 或 too many requests。合约回滚（`code=3` 或含 execution reverted）即使原因里写了 rate limit 也只记失败。区间超限（如 separate limit for log ranges）也只记失败，不算限流。
- 成功和失败分别按发出日和响应日记，跨午夜时可能分到相邻两天。
- `est_units` 是估算，不是账单。Ankr 按官方 EVM 统一价每次调用 200 credits 计，批量请求按项数计。Alchemy 按方法 CU 计，表与二期扫描器相同。BlockPI、PublicNode、dRPC 和 custom 按 JSON-RPC 调用数计，BlockPI 的真实 RU 仍以采集器账本为准。失败的尝试也计入。
- 计数先在内存累计，每 60 秒启动一个短命子进程（`node -e`，不带环境变量，计数经 IPC 传入），由它在一个短事务里写库后退出。实测每次约 0.1 秒，几乎都是子进程启动开销。SQLite 的锁等待（最多 1 秒）和磁盘停顿都发生在子进程里，worker 的事件循环不受影响：另一个连接持锁时，测试实测 5 毫秒定时器最多晚约 3 毫秒。同一时间最多只有一次写库在进行，超过 30 秒还没写完的子进程直接 SIGKILL。不用 worker 线程，是因为线程卡在原生 SQLite 调用里时，Node 退出前会一直等它结束；实测一条慢 SQL 能让已经触发 exit 事件的进程多活 60 秒以上。
- 统计宁可少记，不能多记。子进程明确回报事务已回滚（锁超时、磁盘错误等）时，计数退回内存等下一分钟再写，最多保留 2000 个分组，超出时丢弃最旧的。子进程没能启动（如 EAGAIN、ENOMEM）或计数没能发出去时，同样算未写，退回内存。只要结果说不清（子进程崩溃、被杀、超时、没回报，或者在 COMMIT 时出错），这批计数就直接丢弃，不再重写。子进程从启动到退出一直挂着 error 监听，启动失败和 IPC 写入错误（EPIPE）都不会变成未捕获异常。日志最多每 10 分钟一行 `rpc.local_meter.write_failed`，只带错误码。
- 进程退出：worker 的循环正常结束（包括收到 SIGTERM）后，会调用 `stopRpcLocalMeter()`。它在同一个 2 秒总期限内等进行中的写库、写剩余计数，到期就 SIGKILL 写库子进程、放开它的句柄、丢掉剩余计数并返回，不再等任何东西；被杀的写库在 IPC 断开或进程退出时立即结算，丢掉的计数记在 droppedCalls 里。在途写库结果不明时，排空也返回 false。测试中写库被人为卡死时，默认停机 2.004 秒返回，整个进程连启动在内约 2.7 秒退出。`process.exit` 和 SIGKILL 都不做任何写库，最多丢失约 1 分钟计数。写库进行中会让进程多停留片刻（最多到写库超时），空闲时不影响退出。计量不会抛进 RPC 调用，不改调用结果，不增加重试，不改退出码。
- 每次写库（约每分钟一次）时，在同一事务里顺带删除 400 天以前的行，与 `rpc_usage` 保留期一致。`day` 是主键首列，删除只扫过期部分，没有过期行时几乎没有开销。
- 读取函数是 `readLocalRpcUsage(root, now, env?)`。它只读打开库，锁等待 100 毫秒，按提供商和链汇总今日和本月（UTC）的全部消费方，同时返回最后写库时间和最早记录日。缺库、锁住或内容无效时返回 null。额度只读环境变量 `ANKR_MONTHLY_CAP`（正整数，单位 credits），默认不设，此时 `caps.ankrMonthly` 为 null，页面不应显示任何上限数字。

回退：撤掉 `scripts/market-opportunity-worker.mjs` 里的 `startRpcLocalMeter()` 和 `stopRpcLocalMeter()` 调用，或在 worker 环境中设 `RPC_LOCAL_METER=off` 后重启，计量即停止，钩子变为透传。如需彻底移除，撤掉两处 `meterRpcFetch` 包装即可。库文件可以留着或直接删除，其他功能都不读它。

## Step 2：预算租约中心与跨机共享池（方案 A，默认关闭）

- **控制面与数据面分离**：控制面通过独立 HMAC-SHA256 鉴权接口 `POST /api/rpc-quota/lease`（`x-rpc-lease-timestamp` + `x-rpc-lease-signature`，密钥 `RPC_LEASE_SECRET` 或 `~/.config/signal-hub/rpc-lease-secret`，独立于管理员 cookie 与 `ONCHAIN_SCAN_PUSH_SECRET`）与轻量 SQLite 账本 `$SIGNAL_HUB_RUNTIME_DIR/market-alerts/rpc-lease-broker.sqlite` 协调配额；数据面由各机器直连上游 RPC（BlockPI / Ankr / dRPC / PublicNode），不经香港转发全量流量。
- **独立单位与动态上限**：
  - **BlockPI（RU）**：上限可配（`RPC_BLOCKPI_MONTHLY_CAP`），并动态读取 `rpc-blockpi.json` 套餐样本与到期时间，套餐缩容或到期自动收紧发放（`RPC_BLOCKPI_POST_EXPIRY_CAP`，默认 `0`）。
  - **Ankr（Credits）**：上限可配（`RPC_ANKR_MONTHLY_CAP` / `ANKR_MONTHLY_CAP`，默认 `200,000,000`）。
  - **dRPC（CU）**：上限可配（`RPC_DRPC_MONTHLY_CAP`，默认 `50,000,000`）；密钥仅从 `~/.config/signal-hub/drpc-key`（或 `RPC_DRPC_KEY_FILE` / `DRPC_API_KEY`）读取，永不入库或回传；客户端强制 `eth_getLogs` 单次不超过 **100 区块**，超出自动分段并合并结果。
  - **PublicNode（次）**：无配额免费兜底（不用于深历史归档）。
  - 四家提供商严格按各自单位核算，绝不横向相加，在 `/settings/rpc` 以百分比与状态统一呈现。
- **`btw-shadow` 独立水位预留**：`btw-shadow` 不受租约中心控制；租约中心只读 `rpc-blockpi.json` 的实际日用量（兼顾当月历史日均），按 **2 倍**（`RPC_BTW_SHADOW_RESERVE_MULTIPLIER`，默认 `2.0`）预留 BlockPI 水位（样本不足时按 `RPC_BTW_SHADOW_FALLBACK_DAILY_RU × 倍率` 安全兜底），其他所有任务（含 P0）均不可挪用预留额度。
- **分级优先级（P0 / P1 / P2）与容错**：
  - `P0`（`watch-coin` 实时监控）：优先放行（仍不突破 `btw-shadow` 预留水位）。
  - `P1`（`altcoin-probe` 尽调、`onchain-scan` 实时扫描）：池可分配余量 `> 20%` 放行，否则降级至其他可用节点或 PublicNode。
  - `P2`（`watch-coin` 历史补抓、`onchain-scan` 子钱包/重扫）：池可分配余量 `> 40%` 放行，否则优先降级或暂停保留游标。
  - 租约超时（默认 3 分钟，上限 5 分钟）自动回收未用额度；控制面不可达时客户端进入冷却并优雅降级（P1/P2 切 PublicNode 或暂停批处理，P0 走小额本地兜底/PublicNode），不卡死业务。
- **默认开关与回滚**：默认 `RPC_POOL_MODE=off` 且不配置 `RPC_LEASE_SECRET`（接口返回 `503`），零回归。启用时先在控制面配置 `RPC_LEASE_SECRET`，再在各 worker 逐个配置 `RPC_POOL_MODE=lease`、`RPC_LEASE_URL`、`RPC_LEASE_SECRET` 与对应节点 Key 文件；随时将 `RPC_POOL_MODE=off` 即可一键回退。

## PM #95：路由顺序、dRPC 适配、BlockPI 采样与租约并发（2026-12-22）

- **路由**（`rpc-pool-config.ts` 默认值；HK、Orca 均无 `rpc-pool.json`，环境变量不覆盖路由）：
  - 最新数据 live：`bsc` = PublicNode → BlockPI → dRPC → Ankr；`ethereum` / `base` = PublicNode → dRPC → Ankr。
  - 历史 archive：`bsc` = BlockPI → Ankr（dRPC 免费档 BSC 历史返回 code 19/27，`ARCHIVE_UNSUPPORTED` 连 `rpc-pool.json` 覆盖也剔除）；`ethereum` / `base` = dRPC → Ankr。Ankr 一律最后。
- **历史判定**：同一进程按 `eth_blockNumber` 记录各链见过的最高高度，只升不降、不过期（R2：旧高度仍是下限，一轮追赶超过 15 分钟或刷新链头失败时，已判成历史的区块照样走 archive；代价是若曾读到虚高的链头，之后读取会多走付费节点）。读取的区块比最新高度老过 PublicNode 实测保留窗口即走 archive：BSC 日志/状态 6,000 块（约 45 分钟；实测 1 小时可读、2 小时拒绝）；ETH 日志 9,000 块（实测 24 小时可读、7 天拒绝）、状态 64 块（实测 64 可读、127 拒绝）；Base 3,024,000 块（200 毫秒一块的 7 天；12-25 实测 3,024,000 块前的日志、块头、eth_call 都可读。12-25 之前误按 2 秒一块写成 302,400 块，只有 16.8 小时，见末节）。可用 `RPC_LIVE_WINDOW_<BSC|ETH|BASE>_<LOGS|STATE>` 调整。高度未知或 PublicNode 仍答「历史数据」（如 `Archive requests require a personal token`）时，这次读取改走 archive 路由，不会当成空结果。按块龄判成历史的读取只走 archive 节点：全部失败、没有 archive 节点或控制面不可达时直接报可重试错误（R1 起不再回落 PublicNode），调用方保留游标、Safe 队列保持待查。Safe 的 `eth_call` 结果必须是十六进制，`null` 或乱码按节点故障重试。
- **dRPC**：code 15 按限流（记 limited、上报共享熔断、换节点）；code 19（实测随 HTTP 500）按节点故障换节点；code 27（实测随 HTTP 400）按缺历史改走下一个 archive 节点；三者都不会变成「没有日志」。`eth_getLogs` 的结果不是数组一律算失败。单次最多 100 块（含首尾），分段逐段先占额度，任何一段失败整次换节点、不返回部分结果。同一进程对 dRPC 的请求至少间隔 `RPC_DRPC_MIN_INTERVAL_MS`（默认 1,000 毫秒，上限 60 秒）。
- **dRPC 日上限**：`floor(月上限 × 0.9 / 31)`，默认 50,000,000 → 1,451,612 CU/天，31 天合计不超过 4,500 万。R1 起 dRPC 租约**授予即记账**（记在授予当天，`rpc_leases.prepaid_units`）：正常归还只退客户端确认「没用、也没在途」的部分（随 release 上报 `inFlightUnits`），过期或没带在途数的归还一分不退。R2 起 dRPC 租约（领取和续租）有效期不超过授予当天的 UTC 零点，当天剩不到 15 秒时不发新租约（`day_rollover`，大于客户端提前 10 秒退租的余量，避免反复领取）；客户端本地到期 = 发送时刻 + 相对有效期，不晚于 broker 的零点，所以一份租约的请求都在记账当天发出，任一 UTC 日实际发出的 CU 不超过当天日限，账面不少于实际发出量。用满拒发（`daily_cap_reached`），UTC 零点重置。`RPC_DRPC_DAILY_CAP` 只能调低。控制面不可达时 dRPC 停用（P0 离线兜底只剩 Ankr，BlockPI 照旧排除）。估算单价（20–60 CU/次）不低于 dRPC 现行实际计价。看板上 dRPC 的「今日/本月已用」因此包含在外租约的预记额度。
- **PublicNode 429**：共享熔断只开 2 分钟（`RPC_PUBLICNODE_RATE_LIMIT_COOLDOWN_MS`），其他节点仍按 15 分钟。
- **BlockPI 采样**：`scripts/blockpi-sample.mjs <运行目录>`，`deploy/systemd/signal-hub-blockpi-sample.{service,timer}` 每 5 分钟原子重写 `rpc-blockpi.json`（原格式，`today/month/spent` = 0，即 btw-shadow 停用后的账本），成功后每小时最多调一次官方只读 `blockpi_packageExpiration`。R1 起采样失败立即关闭 BlockPI：快照不带套餐字段（各读取端都当作「无样本」，不再发新租约），旧样本只留在 `rpc-blockpi-sampler.json` 供诊断；之后每 15 分钟重试一次，成功即恢复。代价是一次短暂失败最多让 BlockPI 停约 15 分钟（按「失败即停」处理）。失败原因只记固定类别（`timeout`、`network`、`http_<状态码>`、`rpc_<数字码>`、`bad_answer`、`error`），不写上游原文。BlockPI 租约有效期不超过套餐到期、样本失效（采样后 6 小时）和快照过期（写入后 15 分钟）三者最早的时刻，客户端发送前再核对一次。采样器停了 15 分钟文件即过期。套餐到期或接口报告「没有套餐」后每天只问一次（持续成功时采样器每天最多 24 次查询，到期/空套餐后每天 1 次；采样失败时每 15 分钟重试一次，一天约 96 次尝试），broker 静默拒发；`/settings/rpc` 也保留已过期的套餐并标为过期。`~/.hermes/btw-shadow/muse-gap/bsc.sqlite3` 存在时让位给原导出、不写文件。btw-shadow 2 倍预留不变。
- **租约并发**：`RpcLeaseClient.ensureLease` 对同一（链、优先级、候选列表）只发一次 acquire，其余调用等它；每次调用在租约上先占自己的额度，合计不超过授予量。被替换、用尽或临近过期的租约先上报用量再归还；归还后才记账的调用仍按原租约补报。本地模式的账本改为跟随客户端自己的运行目录。
- **租约收尾（R1）**：`releaseAll()` 表示本周期结束：此后该客户端不再领新租约（`client_closed`，调用直接失败，不回落），在途的领取先等完再一起归还；归还要等 broker 确认才算完成，失败在同一次 `releaseAll` 内最多试 3 次（broker 对重复归还幂等），仍失败的留待过期（dRPC 按全额记账）。R2：归还时还有在途请求（客户端预留未结清）的租约，broker 保持 active、额度缩到「已用 + 在途」，BlockPI 等非预付节点在请求结清前仍按在外占用计，不会高估余额；在途请求结清后客户端再补报用量并发最终归还。上报确认以发送时的载荷为准，发送后新增的用量幂等补报。领取应答丢失时，下一次领取沿用同一 `requestId`（4 分钟内），broker 去重返回原租约。watch-coin 的并发读取改为等所有分支结束再报错。手工回放（`onchain-scan-replay`）固定不走共享池，只读它指定的节点。
- **发送前复查（R1）**：排队等 dRPC 发送间隔后、真正发送前，再查一次本地限流冷却和租约（未过期、未归还、未遇限流）；不满足就退回预占、不发送，换租约或换节点。缓存里有次选节点的租约时，只有首选刚被 broker 拒过（30 秒内）才直接用次选，否则先向 broker 续领首选。批量请求的 HTTP 错误体、顶层对象和数组逐项都按单发规则分类：限流（15/429）熔断换节点，节点故障（19、5xx）换节点，缺历史（27）报 history，其余逐项错误原样交给调用方补查。

## PM #95 Base 线路与山寨异动只读新增区块（2026-12-25，未上线）

- **根因**：Base 现在约 200 毫秒一个块（12-25 实测 432,000 块正好 24 小时），代码按 2 秒算。Base 的 live 窗口因此写成了 302,400 块（按 2 秒算的 7 天，实际只有 16.8 小时）；山寨异动找 24 小时窗口起点时按 2 秒的步长倍增往回探（43,200、129,600、302,400、648,000 块），第 4 次越过窗口被判成历史，整段 24 小时读取都去了 archive（dRPC 每次只给 100 块，单币 200 次预算很快用完）。
- **出块时间只有一处定义**：`rpc-pool-config.ts` 的 `CHAIN_BLOCK_MS`（BSC 450、ETH 12,000、Base 200 毫秒），山寨异动和链上扫描都从这里取。它只作初始估计：要求准确的地方（按时间找窗口起点）用链上块头时间实测。
- **Base live 窗口**：3,024,000 块（200 毫秒的 7 天）。24 小时窗口约 432,000 块，全部走 PublicNode。
- **找窗口起点**：先读约一小时前（按典型出块时间估算）的块头，实测出块速度，再按实测速度外推到目标时间（多留 5%），然后在两端之间插值查找。探测不越过 live 窗口下沿，除非下沿本身还比目标新（这时窗口确实比 PublicNode 保留得老，才去 archive）。出块时间再变也能找对，代价最多多读一两个块头。
- **路由记录**：读取因块龄转 archive（`age`）或 live 节点答「历史数据」转 archive（`history_answer`）时，在 worker 标准输出写一行 `{"event":"rpc.pool.route", at, rule, chain, client, method, block, head, age, window, suppressed}`；同一客户端、链和规则 10 分钟最多一行，期间省略的次数记在下一行 `suppressed`。不记 URL、密钥或上游原文。
- **山寨异动只读新增区块**：每个币按链在 `altcoin-probe.sqlite` 的 `probe_scan_state` / `probe_scan_transfers` 保存一段连续区块内的全部转账（原始字段，阈值和价格每轮现算）。不变量只有一条：库里存的是 [起点, 锚块] 的全部转账，锚块的哈希一并存下；只有本轮已核对过锚块哈希，锚块及以下的区块才跳过不读，锚块以上一律重读。
  - 每轮先记下「链头减重叠」那一块（重叠约 2 分钟：Base 600、BSC 267、ETH 64 块）的哈希，再核对锚块、查窗口起点、分段读到链头。提交前再查一次这块的哈希，没变才说明本轮读到的都在同一条分叉上，然后把转账和新锚块在一个事务里提交。重叠部分只供本轮使用，不存。
  - 首次补齐每 20 段、预算快用完时、某段失败时都会提交一次，所以下轮从断点续读。锚块哈希变了（比重叠更深的重组）就清空重读；节点落后于锚块则按未读完处理，不删数据。
  - 每次提交和最后读取都在事务里核对库里状态仍是本轮看到的那份。两轮重叠时，状态被改过的一轮按未读完处理。
  - 没读到链头或任何一步失败，都报「链上转账未读完……本轮保留上一版卡片」，不出部分结果。滑出 24 小时窗口的转账在提交时删掉；一个币 24 小时没读就整个删掉；单币超过 20 万笔改回每轮整段读取，全部合计超过 100 万笔先删最久没读的。旧版本不认识这两张表，回退时忽略它们；`ALTCOIN_PROBE_INCREMENTAL=0` 可不回退代码恢复整段重读。
- **山寨异动的请求间隔**：该模块在本进程内的上游请求至少间隔 175 毫秒（`ALTCOIN_PROBE_RPC_MIN_INTERVAL_MS` 可改，0 为关闭），避免首次补齐连发触发 PublicNode 429。等待是异步的，不影响同进程其他任务，也不改其他模块和线路池的间隔。8 个币都用满 200 次预算时，间隔合计约 280 秒。
- **山寨异动的 dRPC 份额**：每个 UTC 日最多 200,000 CU（broker 估算表口径，`ALTCOIN_PROBE_DRPC_DAILY_CU` 可改），用量记在 `probe_meta` 的 `drpc-cu:<日期>`，重启不清零；记账是一条 SQL 原子累加，两个进程同时记账也不会超额。用完后当天 dRPC 不进山寨异动的线路：live 读取用 PublicNode 或其他节点，历史读取用剩下的 archive 节点，取不到按未读完处理。broker 对所有客户端的 dRPC 日上限不变。
