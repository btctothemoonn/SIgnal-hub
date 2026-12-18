# 洛杉矶 X 读取器接入方案（PM #78）

**A 首次实测已获原则同意，待 Claude 复核。** 由运维在洛杉矶手动执行一次，仅查一个已知公开作者、至多 24 小时的固定窗口，与香港采集错开，只看本机摘要。PM #80 已实现一次性入口和离线安装脚本，尚未安装或实测。回传、入库和 B 常驻补位均未批准。6551、985 和香港自有读者的分工、路由、预算、健康检查与部署策略均保持原样。

## 证据边界

- 来自交接：洛杉矶即 Orca 节点，独立用户 `xreader-la` 的隔离环境曾用第二账号的 UserTweets 探针读到一条公开推文。6551 实时令牌被拒，暂不续费。链上结果已有洛杉矶到香港的签名推送。这里没有核查任一机器的生产状态。
- 仓库基线 `ff0ea38`：`scripts/x-owned-reader-worker.mjs` 调度，`src/lib/x-owned-reader-cycle.ts` 管理路由、暂停、逐作者检查点和写入。`src/lib/x-owned-reader-protocol.ts` 在本机启动 Python，经 stdin 发送 v1 任务，按行验证 stdout。改香港本地路径无法启动洛杉矶进程。
- 本次仅验证模拟事件与已有离线测试。时效、连续轮询、全名单覆盖、重启后会话复用、完整回复、自动切换、跨机回传及生产入库均无实测结论。没有自动切换计划。

## 调用与数据流（拟议，未接线）

```text
首次本机实测：运维核对预审作者、读取窗口与错峰时段（无需联系香港）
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
| A 按需核对 | 首次使用本机预审作者及执行前生成的窗口。若将来批准入库，香港 Node 先留存计划，运维在两端人工对齐签名计划摘要，执行器只认已批准的本地计划 | 无常驻进程，授权用完即停。人工对齐适合低频，批量操作容易错漏。无法对齐就不回传 |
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

PM #78 已改 `src/lib/x-reader-la.ts`、`src/lib/x-reader-la.test.mjs`、本设计及 `docs/COLLAB_STATUS.md`。只有测试调用 `simulateLaReader`，必须显式传 `enabled: true`。输入为已知作者 ID 的模拟窗口、本地状态快照和内存传输函数。模拟传输返回数字退出码或超时、中断，SDK 错误由事件表达。输出仅为去重数量、覆盖候选和停止原因，不保存正文、不操作任何锁或数据库。真实计时、持锁、HTTP 限制和持久化继续由原 bridge 的离线套件验证。

```sh
node --experimental-strip-types --experimental-transform-types --test src/lib/x-reader-la.test.mjs scripts/x-reader-la-once.test.mjs
bash -n scripts/install-x-reader-la-once.sh
node --experimental-strip-types --experimental-transform-types --test scripts/x-owned-reader*.test.mjs src/lib/x-owned-reader*.test.mjs
python scripts/x-owned-reader-bridge.test.py
node scripts/run-tests.mjs
node_modules/.bin/tsc --noEmit
node_modules/.bin/eslint
```

Python 使用独立测试环境及 `scripts/requirements-x-owned-reader.txt`，已有 HTTPx 测试使用本机回环临时模拟服务。未调用真实 doctor 或读取。

| 后续阶段 | 涉及文件及状态 | 缺少的授权或条件 |
| --- | --- | --- |
| A 安装与所有权 | PM #80 新增 `scripts/install-x-reader-la-once.sh`、`scripts/x-reader-la-once.py`、`scripts/x-reader-la-once.mjs`，将纯协议原因码拆到 `src/lib/x-owned-reader-reasons.ts`，复用 `scripts/x-owned-reader-bridge.py`、`scripts/x-owned-reader-bridge-core.py` 和协议校验 | 固定入口、两份 Python 脚本、venv 及其解释器、Node 运行时、全部依赖、计划及其父目录均由 root 持有，`orca` 和 `xreader-la` 均不可写或替换。若 `orca` 能改代码，就能在独立用户执行时窃取第二账号会话。禁止直接运行 Orca 工作树、用户家目录下的 Node 或可写 venv |
| A 身份与授权 | 仅限运维本机手动执行 | **不给 orca 添加 `sudo -u xreader-la` 权限**。root/授权运维审核并安装制品，固定入口拒绝参数，确认一次性计划、作者、窗口和错峰时段。禁止给 agent 交付独立用户的 shell |
| 香港出站与代理 | 本机核对不需要到香港的出站 | 现有链上推送所用的 `orca` 代理环境不授予 `xreader-la`。若由后者直推，需另行批准到香港的 HTTPS 出站和专属代理配置或凭据。不得复制 `orca` 凭据、改防火墙或全局代理。缺授权就不回传 |
| 结果回传 | 拟新增 `src/lib/x-reader-la-push.ts`、`src/app/api/x-reader-la/ingest/route.ts`，改 `src/proxy.ts` 及路径隔离测试 | 独立密钥、两端默认关闭开关、时钟核对、接口变更审批、重放和超限测试 |
| 香港入库 | 拟改 `scripts/x-owned-reader-worker.mjs`，新增 `src/lib/x-reader-la-ingest.ts` 和幂等测试，复用 `src/lib/x-pipeline-store.ts` | 收件表、计划和回执表迁移审批，区分收件与业务写权限，演练重投、事务失败与重启，单独取得香港发布授权 |
| B | 另案评审本地执行器与计划管理 | 需独立批准常驻、监控、停机与过期策略。本次无此权限 |

若另行选择由 `orca` 代投，需由运维设置隔离的单向交接目录，`xreader-la` 只发布已按白名单重建并签名的不可变结果包，`orca` 仅能读取该包并原样转发。禁止传递会话、目录访问权、私钥或可回写的指令。代价是多一套文件权限、原子交接、过期清理与回执核对流程。首期不设交接目录。

**回退**：本分支未接生产，可直接不合入。将来先关闭洛杉矶独立入口并停止下发计划，等待在途作业退出。关闭 X 专用接收及消费开关，冻结待发和未处理批次，撤销专用密钥与代理授权。移除 X 专用路由和对应的精确白名单项，核验链上推送、香港读者与 985 路由不受影响。保留会话、锁、冷却、已入库推文、来源、检查点和去重回执。不重置共享库。

## 实测操作单 · A 本机一次（PM #80）

**待 Claude 审查本分支，由获准运维在洛杉矶本机的受信任 root 控制台执行。** 审查、制品来源、出网或排班有一项未确认就停。不给 orca 加 sudo 或读目录权限，不让 agent 代跑，不改香港或本机全局网络设置。

入口固定只查 `@elonmusk`（`44196397`）。由 root 在执行前按第 2 步生成计划，读取**批准执行起点前最近两小时**的公开主帖。CLI 和环境不能修改作者、窗口或命令。样本随窗口更新，从本轮通过校验的非回复帖中取最新一条，核对其 ID 解出的时间和 bridge 的秒级发布时间。五页够不到完整窗口或没有主帖均未通过，不扩大预算。

### 1. 核对发行材料并安装（不访问 X）

- 使用可信 Linux x86_64 系统、Bash、GNU 工具、`acl`（getfacl）、`python3.12` 和 `python3.12-venv`、procps、cron、systemd 系统管理器。核对系统程序、Python 标准库和父目录的 root 所有权、ACL 与挂载，均不可被两位普通用户写入或替换。先确认本地独立账号无登录、无多余组权限。不要沿用私有目录下的 venv。
- 由可信发布方从 Claude 审定的精确提交制作离线目录，运维独立取得提交号、材料清单哈希及发行记录。目录由 root 安全接收到 **全新** 的 `/root/x-reader-la-release`，不用 orca 的工作树、缓存、解释器或凭据。仅含下面列出的文件和目录，全部 root 持有，禁止链接及非 root 写权限。
  - `scripts/` 中的 `install-x-reader-la-once.sh`、`x-reader-la-once.py`、`x-reader-la-once.mjs`、`x-owned-reader-bridge.py`、`x-owned-reader-bridge-core.py`、`requirements-x-owned-reader.txt`，`src/lib/` 中的 `x-owned-reader-{config,protocol,reasons}.ts` 三份文件。
  - `node` 为已独立验证官方签名及哈希的 Node v24.22.3 Linux x64 可执行文件。只放二进制。`wheels/` 仅放审核过的 Python 3.12 离线 wheel 集，含上述 requirements 的两个固定版本和所有传递依赖，每包一个版本。禁止现场联网补包。
  - 发布方在上述目录执行 `export LC_ALL=C`，再执行 `find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS`，将 `sha256sum SHA256SUMS` 的首列另存到独立可信记录。运维不能从待验目录自己生成信任值。

以下 Bash 段逐段执行，只在上一步成功后继续。安装器拒绝覆盖已有目录，先在 0700 目录内构建独立 venv，再开放只读使用权限。安装阶段无会话访问或联网任务。

```bash
(
  set +x
  set -euo pipefail
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
  test "$(id -u)" = 0
  cd /root/x-reader-la-release
  read -r -p '输入独立发行记录中的材料清单 SHA256 ' expected
  [[ $expected =~ ^[a-f0-9]{64}$ ]]
  printf '%s  SHA256SUMS\n' "$expected" | sha256sum --check --strict --status
  sha256sum --check --strict --status SHA256SUMS
  /usr/bin/env -i PATH="$PATH" LC_ALL=C /bin/bash ./scripts/install-x-reader-la-once.sh
)
```

安装成功最后输出一行 **安装清单 SHA256** 和文件名 `SHA256SUMS`。将首列与审定提交、材料哈希和安装时间一起另存到 root 控制的独立发布记录。此值覆盖安装后的 Node、venv、入口及固定作者、校验器和两份正式 bridge。它不包含执行前生成的私有计划、代理或会话。失败禁止执行，可按第 5 步清理残留。

### 2. 选定执行时段和出网方式

从已有值班记录核对香港上一轮**实际结束**及下一轮最早启动时间，扣除时钟偏差、延迟、补采和人工任务，挑连续 10 分钟空档，两端均留余量。不要只按默认间隔推算。核对本机 UTC 已同步。香港有异常、限流或挑战，空档不明或无负责人保证此时段独占，都取消。全程不登录、不暂停香港。

确认没有用其他身份或脚本间接调起本机探针的排程，检查私有会话沿用的冷却文件确为同目录 `cooldown.json`，无其他未到期暂停，库为独立账号所有的 0600 常规文件，私有目录 0700。不要重命名、复制或重置原状态。若路径不同或库内存有代理，先停并另行评审。

临近执行时，由 root 在控制台运行下面的命令。输入批准的 **10 分钟执行空档起点**（UTC，精确到秒），命令自动生成截至该起点的前两小时窗口。将打印的起止时间与排班复核。代理隐藏输入，不经命令行、环境或 shell 历史传递。只在已确认允许且能够直连时留空。本机据交接通常需要代理，须由运维单独提供已授权给 xreader-la 的 HTTP CONNECT 代理 URL，带显式端口，例如 `http://proxy.example.invalid:8080`。有凭据时仅用专属短期凭据并按 URL 编码。不得借用 orca 的通道或凭据，不改全局代理和防火墙，无合适出口则停。

```bash
(
  set +x
  set -eu
  umask 077
  test "$EUID" = 0
  cd /etc/x-reader-la
  /usr/bin/python3.12 -ISB -c '
import getpass, json
from datetime import datetime, timedelta
fmt = "%Y-%m-%dT%H:%M:%SZ"
start = datetime.strptime(input("UTC start YYYY-MM-DDTHH:MM:SSZ ").strip(), fmt)
proxy = getpass.getpass("Dedicated proxy URL (empty for direct) ")
data = {"startUtc": start.strftime(fmt), "throughAt": start.strftime(fmt),
        "fromAt": (start - timedelta(hours=2)).strftime(fmt)}
if proxy:
    data["proxy"] = proxy
with open("once.json", "x") as file:
    json.dump(data, file)
print("UTC window", data["fromAt"], data["throughAt"])
'
)
```

固定目录 0700，配置 root:root 0600。必填 `startUtc`、`fromAt`、`throughAt`，另可填 `proxy`。入口要求 UTC 窗口长度大于零且不超过 24 小时，窗口上界不晚于 `startUtc`，执行时刻不早于 `startUtc`。`startUtc` 或窗口上界距当前超过 6 小时均拒绝，防止只改执行时刻重用旧窗口。实际执行仍限批准的 10 分钟空档，登记前复核有效期和剩余时间。

调用前 `env -i`，入口仅向正式 read 子进程传入代理配置。直连时不设代理变量，选代理时显式设 `TWS_PROXY`、`HTTPS_PROXY`、`HTTP_PROXY`。twscrape 0.20.1 自定义 HTTPx 传输，单设 HTTPS_PROXY 不足以保证使用代理。入口还会以独立用户只读检查账号表，拒绝非空 proxy。doctor 无网络，不能证明出口可用。

### 3. 开始时复核并执行一次

仅在批准的空档内、确保剩余至少 260 秒时开始。不转存标准流。使用空白环境启动受信任入口，它自行完成需要 root 的预检、登记名额和永久降权，不在外层加 `runuser`。

```bash
(
  set +x
  set -euo pipefail
  umask 077
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
  test "$(id -u)" = 0
  test "$(id -u xreader-la)" -gt 0
  for parent in / /usr /usr/local /usr/local/libexec /usr/bin /usr/bin/python3.12 /etc; do
    test -O "$parent" && test ! -L "$parent" || exit 1
    bad=$(find "$parent" -maxdepth 0 -perm /022 -print)
    test -z "$bad"
  done
  test ! -L /usr/local/libexec/x-reader-la
  cd /usr/local/libexec/x-reader-la
  bad=$(find . \( ! -user root -o -perm /022 -o \( ! -type f ! -type d \) \) -print -quit)
  test -z "$bad"
  bad=$(getfacl -R -s -p .)
  test -z "$bad"
  read -r -p '输入另存的安装清单 SHA256 ' expected
  [[ $expected =~ ^[a-f0-9]{64}$ ]]
  printf '%s  SHA256SUMS\n' "$expected" | sha256sum --check --strict --status
  find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum | cmp -s - SHA256SUMS
  test -x ./once
  date -u '+BUNDLE_OK UTC %Y-%m-%dT%H:%M:%SZ'
  read -r -p '确认作者、窗口、出口、香港空档与独占授权，输入 ONCE ' confirm
  test "$confirm" = ONCE
  if /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=UTC \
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

入口拒绝参数。先检查 `pgrep -u xreader-la`、该用户的 crontab、系统 cron 条目、linger、已装及已加载的系统 timer 和实际触发服务的身份与命令。随后启动子进程，清空附属组并永久降权。仅降权后才接触私有目录。子进程在无网络 doctor 前后检查私有目录与文件权限、用户自有 systemd 单元目录（存在即停）、其他进程、已有读者锁及库内代理。只读打开账号库和已存在的锁，不创建锁文件。SQLite 的 WAL 模式即使只读连接也可能新建辅助文件，因此在连接前核对库头，发现 WAL 模式、残留 WAL 或格式不明即报 `session_format` 并保留名额，不切换日志模式、不清理文件。doctor 确认协议、SDK、唯一活跃会话及无冷却。

**预检失败不登记、不消耗名额、不请求 X。** root 父进程等待子进程正常通过，再复查进程、计划和剩余时间，才排他创建并同步 `/etc/x-reader-la/pm80.used`。登记后永久降权执行一次 read，名额跨重启、卸载和重装保留。read 获正式锁后仍复查会话和冷却，若此时状态变化则停止，不退还已登记名额。两次 runId 不同，维持 80 次、180 秒、2 秒间隔和主帖加回复共 5 页限制。无生产库、无回传。

### 4. 判定与停止

下例的 ID、时间、长度和次数均为示意，实际 ID 和时间取自本轮窗口。长度按 Unicode 码点计。成功仅表示本轮未收到暂停事件，不能据此断言下轮额度、回复覆盖或长期稳定性。

```text
DOCTOR_OK requests=0 coolingDown=false
READ_OK author=@elonmusk tweetId=<本轮主帖ID> createdAt=<本轮UTC发布时间> textLength=42 requests=3 coolingDown=false
ENTRY_EXIT=0
```

三行齐全且匹配才通过。要求 v1 逐条合法、主窗口完整、至少一条该作者的窗口内主帖且 ID 时间匹配、去重数一致、唯一终止事件、正常退出、无暂停或错误。0 条、仅回复、身份异常、超时、暂停或任一 STOP 均失败。仅上报安全摘要。429 等到 SDK 和本地冷却的最晚期限，认证挑战按无限暂停交给运维；无可用会话不等于认证失败。任何失败都不自动重试、不切号、不补跑、不删除名额。

确认前可直接取消。运行时按一次 Ctrl+C，等待退出。bridge 独立进程组，入口收到中断或超过阶段时限（含 5 秒收尾余量）先发整组 SIGTERM，2 秒未退出再发 SIGKILL 并回收后代。中断可能没有终止事件，SDK 队列锁可能留到自然到期，未知冷却不能当作可重试。退出后由 root 用 `pgrep -u xreader-la >/dev/null` 核查，只有退出码 1 表示无进程。异常、残留或清理失败交运维隔离，禁止另起读取。

### 5. 回滚

确认入口与子进程全部退出，核对以下目录仅含本次材料、没有其他挂载后，由 root 移除本次制品和专属配置，撤销专属代理授权。保留独立发行记录、`pm80.used`、会话、锁、诊断和冷却，禁止删除整个配置或私有目录。

```bash
(
  set -eu
  test "$EUID" = 0
  cd /
  /usr/bin/rm -rf --one-file-system -- /usr/local/libexec/x-reader-la /root/x-reader-la-release
  /usr/bin/rm -f -- /etc/x-reader-la/once.json
)
```
