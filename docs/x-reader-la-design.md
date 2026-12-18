# 洛杉矶 X 读取器接入方案（PM #78）

**A 首次实测已获原则同意，待 Claude 复核。** 由运维在洛杉矶手动执行一次，仅查一个已知公开作者、至多 24 小时的固定窗口，与香港采集错开，只看本机摘要。下方操作单约定的入口尚未实现或安装。回传、入库和 B 常驻补位均未批准。6551、985 和香港自有读者的分工、路由、预算、健康检查与部署策略均保持原样。

## 证据边界

- 来自交接：洛杉矶即 Orca 节点，独立用户 `xreader-la` 的隔离环境曾用第二账号的 UserTweets 探针读到一条公开推文。6551 实时令牌被拒，暂不续费。链上结果已有洛杉矶到香港的签名推送。这里没有核查任一机器的生产状态。
- 仓库基线 `ff0ea38`：`scripts/x-owned-reader-worker.mjs` 调度，`src/lib/x-owned-reader-cycle.ts` 管理路由、暂停、逐作者检查点和写入。`src/lib/x-owned-reader-protocol.ts` 在本机启动 Python，经 stdin 发送 v1 任务，按行验证 stdout。改香港本地路径无法启动洛杉矶进程。
- 本次仅验证模拟事件与已有离线测试。时效、连续轮询、全名单覆盖、重启后会话复用、完整回复、自动切换、跨机回传及生产入库均无实测结论。没有自动切换计划。

## 调用与数据流（拟议，未接线）

```text
首次本机实测：运维核对预审样本与错峰时段（无需联系香港）
生产另案：香港 Node worker 唯一调度，生成限次计划，固定 jobId、有效期、作者与窗口
  └─ A 由运维手动触发一次作业，B 可由洛杉矶主动拉取签名计划
       └─ xreader-la 固定入口 → 独占检查 → 本机 doctor → 复检 → 本机 read
            ├─ 仅本机解析解释器、bridge、会话、读者锁、SDK 锁、冷却
            └─ v1 JSONL → 本机校验并按白名单重新编码 → 核对摘要（首期到此）
                 └─ 后续可选：签名结果沿现有 HTTPS 出站方向推送至香港
                      → POST /api/x-reader-la/ingest → 验签、追加收件表 → received
                      → 香港 Node worker 轮询、复验计划与事件
                      → 同一事务写推文、覆盖和业务回执 → applied
```

目前由洛杉矶发起请求，仓库中的香港链上接收端只回结果状态，没有派单逻辑。HTTP 响应也能携带签名计划，无需香港主动连接洛杉矶。**本期选择不做计划拉取**，不共享数据库，不开放远程命令或新监听端口。

| 用途 | 触发和范围 | 代价与停用 |
| --- | --- | --- |
| A 按需核对 | 首次使用本机预审样本。若将来批准入库，香港 Node 先留存计划，运维在两端人工对齐签名计划摘要，执行器只认已批准的本地计划 | 无常驻进程，授权用完即停。人工对齐适合低频，批量操作容易错漏。无法对齐就不回传 |
| B 常驻补位 | 香港 Node 预排有限批次。洛杉矶主动拉取签名计划，仅执行已分配的时段和作者，无自行续期或接管权 | 减少人工错配，可动态撤回未取任务。需认证请求、验签响应、维护时钟、租约、轮询退避和重放记录。过期、漂移或无法互斥即停 |

B 若获批，优先另设独立签名 GET，绑定节点、请求随机数、计划摘要、一次性 ID、起止时间和预算，验签后仍受本机硬上限及作者白名单约束。消费状态需跨重启，计划失效或签名有误时拒绝执行。把计划放进 X 回执也可减少往返，但首轮和无回传期间无法及时取新任务，重送回执也容易与派单耦合。两种方法都保持洛杉矶主动出站，不复用链上响应。

第二账号不用来并发扩容、轮换绕限、补偿令牌失效或自动接管香港任务。香港限流、认证异常或主通道故障均不能触发 A/B。B 需要先验证 A 的时效、重启、回复缺口、额度与停止机制，不能从一次成功推断稳定性。

### 跨用户边界

1. A 仅由 root/授权运维在 `xreader-la` 身份内触发固定入口，独立用户只可写自己的运行状态。首期无签名推送、无代理凭据交接，不向 `orca` 开放私有目录。
2. 将来确需普通用户触发时，可由运维提供受限 Unix 域套接字，校验对端 UID、消息长度和一次性计划编号。多一个本地服务、权限策略与值守成本。共享目录轮询还需解决权限、链接替换、重复消费和清理，本期不采用。
3. 入口拒绝路径、命令、环境变量、参数列表、任意 URL 和未授权作者。固定解释器与脚本、禁用 shell、环境白名单。只在本机生成含私有路径的正式 v1 stdin。目录 700，库、冷却、锁和暂存 600；不得复制会话或放宽权限。日志仅记录阶段、匿名批次号、枚举原因、计数和下次允许时间，禁止原文、凭据、请求头、响应、异常原文和私有路径。

### 独立签名路径与香港收件表（仅方案）

已复核 `src/proxy.ts`、`src/app/api/onchain-scan/ingest/route.ts`、`src/lib/onchain-scan-{ingest,types}.ts`。现有 `POST /api/onchain-scan/ingest` 免网页登录，要求独立验签。可复用时间戳预检（±5 分钟）、声明和流式 2 MiB 双限、HMAC-SHA256、恒定时间比较与批次去重思路。现有处理器只认链上快照，会打开链上库，允许跳过坏项及丢弃过期快照。直接投递 X 事件不能获得安全的逐窗口提交语义。

拟沿用同一 HTTPS 主机、端口和出站方向。只在 `src/proxy.ts` 的 `SIGNED_INGEST_PATHS` 增加精确路径 `/api/x-reader-la/ingest`，不得按前缀放行。独立路由只接受 POST，绕过网页登录后必须自行验签。链上 URL、处理器、密钥和数据库均不改。独立路径多一条白名单记录，省去共用 URL 的协议分流和混签风险。

- X 用独立高熵密钥、独立开关及签名域，绑定用途、版本、方法、路径、时间戳与完整原始载荷。未配置即拒绝请求，禁止回落到链上签名。密钥由运维单独分发和轮换，沿用 HTTPS 证书校验，禁止重定向。
- 载荷限于 `kind=x-reader-la`、版本、计划 ID 与摘要、批次 ID、两次 runId 和白名单内的规范化结果及证据。嵌套媒体和引用也逐字段重建。拒绝不在计划内的作者、窗口、私密内容、路径、未知字段或坏项。超限整批停止，保留未完成状态，不能照搬链上截断逻辑。请求体和签名不进日志。
- 香港路由限流、限长、验签、校验结构后，只向独立收件表 `x_reader_la_inbox` 追加不可变批次，唯一键为节点和批次 ID，绑定计划 ID、摘要及接收时间。持久化成功回 `received`，仅代表收到。队列容量或保留期达到上限时停止接收并告警。无需新增 IPC 监听。
- 香港 Node worker 轮询未处理的收件，复验签名、计划在接收和消费时的有效性、当前关注、事件序列、身份及预算。仅该 worker 写业务数据。以计划 ID 防不同批次重复消费，在业务事务内写推文、覆盖与幂等回执，提交后才可报告 `applied`。校验失败记 `rejected`，事务失败不确认，重启按回执恢复。旧批次不得倒推或跨缺口前移检查点。
- 洛杉矶在有效期内按退避策略限次重签并重送同批次同正文，香港校验摘要一致后查回执返回 `received`、`applied` 或 `rejected`。同号异文拒绝。未收到 `applied` 不宣称入库，超时、禁用或拒绝即停，绝不因投递问题重读 X。若未批准新增路径与收件表，则保留 A 本机摘要。

## 一次作业如何判定

1. 默认关闭。启用后先检查同会话的读者进程、实际持锁状态和本机冷却。探针或其他读者在跑、锁被占、状态不明就停。不要凭锁文件存在判断占用，也不删除锁文件。入口串行保护两次任务，正式读取仍靠 Python 非阻塞 `flock` 和获锁后的复检消除竞态。
2. doctor 和 read 使用不同 runId。doctor 为无网络任务，需唯一 `doctor`、`cycle_complete(requests=0)` 和正常退出。协议版本 1、SDK `0.20.1`、`sessionAvailable=true`（Python 聚合计数为一条且活跃）、`coolingDown=false`、`nextRetryAt=null` 才可继续。现有 worker 的 `ok` 没有排除冷却，doctor 也不测试读者进程锁。两次任务之间再次检查；时间到了也要重做检查。
3. read 严守正式 bridge 单轮 **80 次 HTTP、180 秒、请求起点间隔至少 2 秒、每作者合计至多 5 页**。初始化、身份解析、跳转、详情和回复均共享预算。先主帖与引用，再用余量查回复。**A 本次实测额外收紧为一个作者、窗口至多 24 小时**。离线模拟沿用现有读者 48 小时上限。将来若做连续核对，按已确认的独立上界重叠 15 分钟，不跨缺口假定连续。
4. 每个 `tweet` 由 v1 校验作者、ID、时间窗、正文和证据。按 ID 去重，核对 `account_complete.accepted` 与逐作者去重数。逐作者只认一次结束，之后不得再发该作者的推文。显式 `complete=true` 且窗口匹配才产生主帖覆盖候选，回复单列。零条也要有完成证据。仅在正常结束且没有暂停或错误时，部分完成的轮次可保留已完成作者的候选。全部主窗口完成后，仅可选回复耗尽预算不影响主帖。
5. 只有唯一末尾 `cycle_complete` 和正常退出才可提交。超时、中断、跨任务事件、协议错或全局暂停使整批候选失效，包括预算耗尽时尚有必需作者未完成的情况。429 遵守 SDK 锁及冷却文件，等待最长已有期限、reset、Retry-After 和至少 60 秒，禁止清理或缩短暂停。显式认证挑战为 `login_or_access_challenge`，无限暂停并交运维处置。`NoAccountError` 表示无可用会话，不能单凭它断定认证失败。它走通用异常分支，依次发 `paused(network_error_paused)`、`error(library_or_network_error)`、`cycle_complete`，**进程退出码仍为 0**。以暂停事件为准，保留冷却，不推进任何检查点、不换号、不重试。
6. 生产写入只交给香港 Node。复用 `upsertXPipelineRealtimeUpdate` 及 `x_feed.id` 合并，保留首次入库 `inserted_at` 与首采 `first_source`，保留来源观测；沿用 `owned-reader` 分类，另记 LA 批次归属。先写已验证推文，再提交独立 LA 核对记录与连续完整窗口上界。未完成、缺失或写入失败不推进。不得借此推进香港正式覆盖、修改 985 迁移判定或通过 readiness。

## 本次落地与后续授权

已改 `src/lib/x-reader-la.ts`、`src/lib/x-reader-la.test.mjs`、本设计及 `docs/COLLAB_STATUS.md`。只有测试调用 `simulateLaReader`，必须显式传 `enabled: true`。输入为已知作者 ID 的模拟窗口、本地状态快照和内存传输函数。模拟传输返回数字退出码或超时、中断，SDK 错误由事件表达。输出仅为去重数量、覆盖候选和停止原因，不保存正文、不操作任何锁或数据库。真实计时、持锁、HTTP 限制和持久化继续由原 bridge 的离线套件验证。

```sh
node --experimental-strip-types --experimental-transform-types --test src/lib/x-reader-la.test.mjs
node --experimental-strip-types --experimental-transform-types --test scripts/x-owned-reader*.test.mjs src/lib/x-owned-reader*.test.mjs
python scripts/x-owned-reader-bridge.test.py
node scripts/run-tests.mjs
node_modules/.bin/tsc --noEmit
node_modules/.bin/eslint
```

Python 使用独立测试环境及 `scripts/requirements-x-owned-reader.txt`，已有 HTTPx 测试使用本机回环临时模拟服务。未调用真实 doctor 或读取。

| 后续阶段 | 拟改文件（本次均未改） | 缺少的授权或条件 |
| --- | --- | --- |
| A 安装与所有权 | 拟新增 `scripts/x-reader-la-once.mjs`，复用 `scripts/x-owned-reader-bridge.py`、`scripts/x-owned-reader-bridge-core.py` 和协议校验 | 固定入口、两份 Python 脚本、venv 及其解释器、Node 运行时、全部依赖、计划及其父目录均由 root 持有，`orca` 和 `xreader-la` 均不可写或替换。若 `orca` 能改代码，就能在独立用户执行时窃取第二账号会话。禁止直接运行 Orca 工作树、用户家目录下的 Node 或可写 venv |
| A 身份与授权 | 仅限运维本机手动执行 | **不给 orca 添加 `sudo -u xreader-la` 权限**。root/授权运维审核并安装制品，固定入口拒绝参数，确认一次性计划、样本、窗口和错峰时段。禁止给 agent 交付独立用户的 shell |
| 香港出站与代理 | 本机核对不需要到香港的出站 | 现有链上推送所用的 `orca` 代理环境不授予 `xreader-la`。若由后者直推，需另行批准到香港的 HTTPS 出站和专属代理配置或凭据。不得复制 `orca` 凭据、改防火墙或全局代理。缺授权就不回传 |
| 结果回传 | 拟新增 `src/lib/x-reader-la-push.ts`、`src/app/api/x-reader-la/ingest/route.ts`，改 `src/proxy.ts` 及路径隔离测试 | 独立密钥、两端默认关闭开关、时钟核对、接口变更审批、重放和超限测试 |
| 香港入库 | 拟改 `scripts/x-owned-reader-worker.mjs`，新增 `src/lib/x-reader-la-ingest.ts` 和幂等测试，复用 `src/lib/x-pipeline-store.ts` | 收件表、计划和回执表迁移审批，区分收件与业务写权限，演练重投、事务失败与重启，单独取得香港发布授权 |
| B | 另案评审本地执行器与计划管理 | 需独立批准常驻、监控、停机与过期策略。本次无此权限 |

若另行选择由 `orca` 代投，需由运维设置隔离的单向交接目录，`xreader-la` 只发布已按白名单重建并签名的不可变结果包，`orca` 仅能读取该包并原样转发。禁止传递会话、目录访问权、私钥或可回写的指令。代价是多一套文件权限、原子交接、过期清理与回执核对流程。首期不设交接目录。

**回退**：本分支未接生产，可直接不合入。将来先关闭洛杉矶独立入口并停止下发计划，等待在途作业退出。关闭 X 专用接收及消费开关，冻结待发和未处理批次，撤销专用密钥与代理授权。移除 X 专用路由和对应的精确白名单项，核验链上推送、香港读者与 985 路由不受影响。保留会话、锁、冷却、已入库推文、来源、检查点和去重回执。不重置共享库。

## 实测操作单 · A 本机一次

**仅供 Claude 复核后由 root/运维手动执行。本提交没有创建入口、安装包或计划。** 路径 `/usr/local/libexec/x-reader-la/once` 和输出均为拟议约定。缺入口或未验收时停在准备阶段，不临时改用探针、仓库脚本、香港 worker 或原始 bridge。

### 1. 现场准备，无 X 请求

- 运维先取得已审核、由 root 安装的独立制品。约定安装目录包含无参数入口 `once`、固定运行时与依赖、两份 bridge 文件、只读一次性计划及 `SHA256SUMS`。先从可信发布记录核对清单来源及完整性，确认父目录、依赖解析路径、链接目标及 ACL 满足上表。入口不得加载用户配置、用户包或工作目录下的脚本。检查不通过则不执行。
- 在操作记录核对一个已知公开作者的名称与稳定 ID、已知公开主帖 ID 及原发布时间、UTC 窗口和一次性计划有效期。样本需落在该窗口，窗口长度大于零且不超过 24 小时，上界不得晚于执行时刻。作者和时间均预先固定，命令行不能修改。无可靠样本时停止。
- 运维从已有排班记录确认香港采集空档，给预检、doctor、180 秒读取和退出清理留足余量。禁止为本次试验访问或暂停香港服务。空档不确定、香港限流或认证故障、已有本机采集或探针在运行，均取消本次。禁止并发启动或临时换账号。

### 2. 在洛杉矶本机受信任的 root 控制台执行

使用 Bash，关闭命令跟踪，不转存标准流。以下整段只运行一次。前半段仅核验公开安装制品和身份，唯一的业务命令由 `runuser` 降到 `xreader-la`，以空白环境和固定路径执行。入口在内部用不同 runId 依次运行 doctor 和至多一次 read，不把 JSONL、stderr 或私有路径交给终端。

```bash
(
  set +x
  set -eu
  umask 077
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  test "$(id -u)" = 0
  reader_uid=$(id -u xreader-la)
  test "$reader_uid" -gt 0
  date -u '+UTC %Y-%m-%dT%H:%M:%SZ'
  printf '%s\n' 'IDENTITY_OK'

  cd /usr/local/libexec/x-reader-la
  test -x ./once
  bad=$(find -L . \( ! -user root -o -perm /022 \) -print -quit 2>/dev/null)
  test -z "$bad"
  sha256sum --check --strict --status SHA256SUMS 2>/dev/null
  printf '%s\n' 'BUNDLE_OK'

  read -r -p '已核对样本、24h 上限和错峰授权，输入 ONCE 继续 ' confirm
  test "$confirm" = ONCE
  if /usr/sbin/runuser -u xreader-la -- /usr/bin/env -i \
       PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=UTC \
       /usr/local/libexec/x-reader-la/once </dev/null 2>/dev/null
  then
    printf '%s\n' 'ENTRY_EXIT=0'
  else
    rc=$?
    printf 'ENTRY_EXIT=%s STOP\n' "$rc"
    exit "$rc"
  fi
)
```

预期先看到当前 UTC、`IDENTITY_OK`、`BUNDLE_OK`。任一缺失或当前时间已不在批准时段，停止并通知运维。输入确认仅表示人工复核，入口仍须独立校验身份、固定计划和时段。在独立作业互斥保护下原子登记一次性计划已使用，重复运行或无法判断是否已用一律拒绝。入口检查进程、持锁、会话与冷却，doctor 通过后再次检查并确认剩余时段足够，再交给正式 bridge 获锁读取。失败不能释放已用名额以便重跑。

### 3. 只看摘要并收尾

以下为预期成功示例，次数为示意值。入口仅向 stdout 输出白名单摘要，日志同样禁止凭据、头部、响应、私有路径和推文正文。

```text
DOCTOR_OK protocol=1 sdk=0.20.1 sessionAvailable=true coolingDown=false nextRetryAt=null requests=0
READ_OK authors=1 windowHours=12 uniqueTweets=1 sampleMatched=true primaryComplete=true repliesComplete=false pages=2 requests=3 elapsedSeconds=7 cycleComplete=true
ENTRY_EXIT=0
```

- **成功**要求 doctor 全部条件成立，作者、时间和已知公开样本匹配，至少一条有效推文，主窗口完整，预算合规，唯一正常结束，无暂停或错误，入口退出码 0。回复独立标记。只记录脱敏摘要，不推送、不写业务库、不推进生产检查点。一次命中不能证明连续轮询、全名单、回复完整或重启复用。
- **未通过**包括零条、样本不符、窗口不完整、输出缺失、身份不符、超时、暂停或异常。即使 Python 返回 0，入口也应报告 `STOP reason=<枚举> nextRetryAt=<UTC或null>` 并以非零码退出。不得凭单个 `ok`、退出码或服务状态宣告成功。
- **如何停**：确认提示前直接取消，运行中遇到风险按一次 `Ctrl+C`。入口须停止后续请求并等待子进程清理退出，超时也走同一收尾流程。无法确认退出时由运维隔离该作业，不另起读取。保留会话、锁和冷却文件。429 等待最长期限，认证挑战交运维，任何失败均不自动重试、不切换账号。只上报安全原因和计数，后续实测另行授权。
