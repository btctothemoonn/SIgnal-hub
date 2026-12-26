# 自有X账号补采运行说明

正式采集由 Linux VPS 的 `signal-hub-x-owned-reader` 服务独立运行，Windows 电脑无需保持开启。种子名单与网站关注名单取交集，确认漏收后才会迁入 VPS；新关注默认 985。当前分流数量以 `/api/x/coverage` 为准，旧的「7 位 VPS、42 位 985」只是初期名单。博主静默、整个 985 源故障和账号限流不会触发永久迁移；985 持续故障时使用下述临时限额接管。

## 985 故障限额接管

`X_985_FAILOVER_ENABLED` 默认开启，仍要求自有读者和 985 采集都启用。985 SSE 连续断开 10 分钟，或心跳超时 3 分钟后又持续 10 分钟，在下一次正常轮询启动临时接管。断线起点和轮转顺序存入 SQLite，重启不会清空；首次部署后从新记录的断线起点开始计时。收到新连接或新鲜心跳后，下一轮退出，不改变原有路由和永久迁移名单。

- 先完成原有 VPS 作者的主帖、引用和回复，再使用剩余请求；同进程、同账号、同锁和同一套冷却，不增加并发。
- 每轮至多排 4 位仍订阅的 985 作者，按最久未排队轮转；临时部分总共最多 12 个真实 HTTP 请求，每作者最多 2 页，仅主帖及引用。用户 ID 查询、重定向和详情也计费。总上限仍为 80 次 / 180 秒，间隔至少 2 秒，生产轮询仍为 16 分钟。
- 初次窗口最多 48 小时；后续沿用检查点并重叠 15 分钟。已验证帖子先去重入库；翻页不足或额度耗尽不推进完整覆盖时间，也不宣称补齐。限流和登录挑战继续暂停所有请求，不自动换账号。
- `/api/x/coverage` 增加 `failover`，逐作者 `temporaryCollector` 表示排入临时采集范围；实际检查时间、状态和覆盖上界仍独立返回。轮次日志新增 `failoverActive/Attempted/Completed/Incomplete`，其中 Attempted 是排队数量，可能因主任务耗尽额度而没有发请求。网页同步展示上一轮完成数量或等待状态。
- 原有 readiness 统计仅包含正式 VPS 作者，不用临时接管完成数凑通过率。关闭 `X_985_FAILOVER_ENABLED` 并正常重启 worker 即停用临时接管，检查点保留。

23 位作者每轮排 4 位，至少需要 6 轮；16 分钟间隔下约 96 分钟才能轮到全部作者一次，实际补齐可能更慢。该模式以限制请求风险为优先，不保证实时或零遗漏。

### 985 断线判断（PM #107，`X_985_DETECT_ENABLED`，默认关闭）

关闭时 985 采集、接管门槛和健康页与上文完全一样。打开后（985 采集、自有读者、看门狗和网站都读这一个开关）：

- **分开记录**：长连接（`sse`）与定时补查（`rest`）各记最后可解析的新事件、关注作者的新帖 ID（985 第一次给出这个 ID 才算）、成功入库、补查成功时间；另记最后收到字节、断开时段和处理队列。解析不了的消息只记解析故障，不算新事件。只存 ID、时间和计数，在 X 采集库的 `x_985_detect` 表。旧表照旧写，旧版本能直接接着用。
- **先入库，后处理**：收到就写原文，补全文和翻译按 ID 排在 `x_985_pending` 表里，做完才删；没做完的按 1 到 30 分钟的间隔重试，24 小时后放弃并写日志。重启后接着做，等待超过 200 条只告警，不丢。单条最多等 2 分钟。
- **写库失败**：985 发来的原始消息存进采集库同目录的私有文件 `monitor985-unstored.jsonl`（权限 0600，最多 5000 条），数据库恢复后按顺序写入并删掉文件，强杀和重启都不丢。库里已有更新内容的不覆盖。文件也写不了、满了或 24 小时仍写不进去的，健康页报「N 条没能保存，无法自动补回」，ID 在日志 `monitor985_post_lost` 里，显示 24 小时。这个文件不要手工删。
- **截断重放**：985 再次送来以省略号结尾的短文时，不覆盖库里的全文和译文。没有省略号的改动照常更新。
- **锁库**：一次写入遇到锁库后，985 进程的状态写入都停 5 秒，读流不会每块等一次。
- **受控重连**：3 分钟没有任何字节，或单帧超过 100 万字符，就断开重连。间隔从 `MONITOR985_RECONNECT_MS`（5 秒）起翻倍，最长 60 秒，另加最多 20% 随机；连接维持满 1 分钟后从头计，但因为没有字节而断开的不算。补查请求 20 秒超时，不挡重连。

| 判断 | 条件 | 接管 | 推送 |
| --- | --- | --- | --- |
| 连接断开 / 连着但无数据 | 最近 10 分钟内累计 3 分钟没有可用的连接 | 具备条件 | 累计影响满 10 分钟推一次 |
| 收到了但本地没处理完 | 有帖子没写进库或没能保存；等待超过 200 条；或等待超过 3 分钟 | 否 | 前两种按一般异常。只是翻译慢不推 |
| 疑似漏收 | 其他读者已有关注作者的主帖或引用，985 在两次补查（返回范围覆盖该帖时间）里都没有。只看 985 确认在监控、已启用且未受保护的作者，近 60 分钟；补查失败或证据变化即撤销 | 否 | 只在健康页显示，不推 |
| 证据不足 | 没有上报、系统时间刚变动、补查连续失败 10 分钟、关注名单读不到 | 否 | 后两种按 warning |
| 正常 | 其余，包括没有新帖、只有旧帖、只有未关注作者 | 否 | 否 |

- **时长**：明确断开从断开时刻算，没有字节从最后一个字节算，进程被杀从最后一次上报算。读取方用整机运行时间核对，系统时间被往前调不会触发接管。
- **接管**：断开或无数据一经确认就具备条件，仍等原定轮次；每轮 4 位、12 次请求、整轮 80 次、冷却和永久归属都不变。**香港正在替洛杉矶的那一轮，仍按原来的 10/13 分钟条件和恢复方式**，顶班人数和请求余额与关开关时一致。没有可用的判断记录时（例如 985 采集还是旧版）也按原条件。
- **恢复**：同一条连接稳定满 10 分钟才算，期间接管继续、健康页显示「已重连，稳定满 10 分钟才算恢复」；若累计影响已满 10 分钟而还没推过，这时也会推。故障开始时间存库，进程重启不变。
- **全部来源失效**：985 实时流和定时补查都不可用，并且香港（服务停了、停采、没有一位有效，或 45 分钟没有成功的一轮）和洛杉矶（互相顶班的 95 分钟判断）都停了才算。重连后收到过心跳就不算实时流不可用。
- **退回**：删掉这个开关或设为 `false`，重启 985 采集、自有读者、看门狗和网站。不需要改数据库。

## 与洛杉矶互相顶班（PM #98，默认关）

`X_MUTUAL_BACKUP_ENABLED=true` 时：

- 每轮结束时记录本轮成败，Web 据此回答洛杉矶「要不要顶班」。45 分钟没有成功的一轮，或登录、403 无限期停采，就回答要；连续成功 2 轮后交还。
- 洛杉矶 95 分钟没状态、自报停采或 95 分钟没有成功的一轮时，把洛杉矶的作者并入本轮。
  - 只取已关注且启用、不属于自有读者名单的作者。
  - 任务里标 `purpose: "cover"`，bridge 在 main 原有全部任务（自有主帖、回复、985 对账与接管、不可用重试）之后才读，只用剩余请求预算；只读主帖，每人最多 2 页，回看到洛杉矶停采前约 2 小时；不计入必须读完的作者，用完预算不会让香港暂停。顶班期间 985 对账不抽这些作者。
  - 每轮总共不超过 40 位，请求预算仍是 80。
  - 只写推文和观测。路由仍是 `monitor985`，覆盖接口标 `temporaryCollector`，不计入 readiness。
  - 985 临时接管不再排这些作者。
- 活跃度分档不计「只有洛杉矶读到」的帖子。
- 关闭后重启 worker 和 Web，行为与关闭前一致。

细节、执行单与回滚见 `docs/x-mutual-backup.md`。

## 配置与私有数据

VPS私有 `.env.local` 使用以下非凭据配置：

```dotenv
X_6551_WS_ENABLED=false
MONITOR985_ENABLED=true
X_OWNED_READER_ENABLED=true
X_OWNED_READER_INTERVAL_MS=960000
X_OWNED_READER_ACTIVITY_TIERS=true
X_OWNED_READER_UNAVAILABLE_RETRY_MS=21600000
X_985_AUDIT_ENABLED=true
TWITTER_CONNECTOR_ENABLED=false
X_HYBRID_ENABLED=false
X_OWNED_READER_PYTHON=/home/ubuntu/signal-hub-owned-reader-pilot/venv/bin/python
X_OWNED_READER_SESSION_DB=/home/ubuntu/signal-hub-owned-reader-pilot/accounts.db
X_OWNED_READER_COOLDOWN_FILE=/home/ubuntu/signal-hub-owned-reader-pilot/cooldown.json
# 种子名单（逗号分隔）；实际作者数量和路由以生产库和 /api/x/coverage 为准
X_OWNED_READER_USERNAMES=...
```

会话数据库留在仓库外，目录权限700、文件600；源码和协议不包含Cookie。依赖固定 `twscrape==0.20.1`，复用已验证的隔离虚拟环境。默认功能关闭；`X_OWNED_READER_ENABLED=false` 后下一次正常部署停用该服务。不要同时运行临时probe和正式服务。

## 查询与验证

```bash
node --experimental-strip-types --experimental-transform-types scripts/x-owned-reader-worker.mjs --doctor
systemctl is-active signal-hub-x-owned-reader
journalctl -u signal-hub-x-owned-reader -n 30 --no-pager
```

doctor只检查协议、Python/SDK版本和会话可用性，不发X请求，不打印会话值。已登录网站管理员可读取 `/api/x/coverage`，核对作者路由（作者人数以生产库和 `/api/x/coverage` 为准）、补采完整检查、回复覆盖和逐作者audit状态。生产由 VPS 自有读者和 985 采集 X，按推文 ID 合并并保留首采来源，同 ID 多来源只显示一条。

原文先入库，翻译异步补齐；翻译模型失败不会阻塞主帖采集。未设置 `X_OWNED_READER_INTERVAL_MS` 时按开始到开始每 10 分钟调度；显式更小的值不会低于 5 分钟。生产环境自 2026-11-12 起设为 960000（16 分钟），不要再改回 5 或 10 分钟。原因：X 按接口、每 15 分钟一个固定窗口计配额，UserTweets 约 50 次/窗口；每轮对每位作者至少请求一次主帖，作者数为 N 时，间隔短于 15 分钟会让两轮落进同一窗口，需要 2N 次。11-11 至 11-12 在 10 分钟间隔、28 位作者下，132 轮中有 65 轮在第 25–29 次请求时被限流。间隔不少于 15 分钟时每个窗口只有一轮，主帖和回复（UserTweetsAndReplies，另一个配额）都能在 80 次预算内跑完，软冷却也会自动关闭。作者数接近 50 时需要重新评估（要么把部分作者交回 985，要么继续拉长间隔），不能靠并发或换账号绕过。twscrape 0.20.1 在响应头显示配额剩余 0 时会自己丢弃该页并锁定账号，所以桥接层同样在这时停止，不尝试保留该页。实际网络请求至少间隔 2 秒，最多 80 次/轮、180 秒截止、每作者最多 5 页。首次只回补最近 48 小时；后续从已覆盖上界前 15 分钟重叠，不做全历史抓取。

每轮先检查首位正式补采作者的主帖及引用，再执行有上限的对账，然后查其余正式补采作者，最后用剩余请求和页数补正式作者回复。回复覆盖不完整时不要为了补齐而提高频率或并发。主进度覆盖主帖及引用；可确认的回复独立补充。未知对话模块和预览先按具体ID核实canonical作者与原始发布时间，不能按模块到达时间伪造新帖；无法核实或预算不足时显示不完整，不宣称全部回复已覆盖。原生转发的独立事件暂不纳入自有采集首版。

覆盖范围为当前会话可读取的公开正文。详情接口确认“Subscribe to unlock”并链接该作者官方订阅入口的内容会单独排除，覆盖接口列出 `subscriberContentExcluded` 和 `subscriberExcludedTweetIds`，系统健康提示付费正文未覆盖；截断预览不会成为完整推文。其他未确认预览仍阻止推进窗口进度。

### 重启后沿用原时间表（PM #100）

常驻服务把每轮的开始和结束时间、结果分类（与 PM #98 相同：ok、rate_limit、stopped、fail）、间隔和下一次开始时间存进生产库 `x_owned_reader_schedule` 表。进程重启后从上一轮开始时间续算：没到间隔就等到点，已过点立刻跑。限流冷却照旧。下文时长按香港当前间隔 30 分钟（`1800000`）计算：逾期阈值 42 分钟，低频作者每 60 或 90 分钟查一次，逾期阈值相应放宽到 72 或 102 分钟。

- 重启时冷却文件或控制表里有无限期停采（403、登录挑战，或冷却文件损坏），就像以前一样马上跑一轮。这一轮在发请求前就返回暂停，PM #98 随即记成停采，不用等时间表。
- 首次部署本功能，或回滚旧版后又升级回来时，表里的开始时间会落后于各作者的 `last_attempt_at` 一分钟以上。这时以后者的最新值为准，上一轮结果从 `x_health` 的 `owned-reader` 行读出：`live`、只是用满请求这类暂停、部分作者完成的不完整轮记为 ok；进程异常记为 fail；看不出来的记为未知。表里旧的打断标记不会因此复活。正常重启时，作者尝试时间等于这一轮的开始时间，以表为准，结束时间不会被改早。全新安装没有任何记录时，立刻跑一轮。
- 时间无法解析就忽略。全部记录都在未来（例如时钟倒退）时，从现在起等一个间隔，不会无限期等，也不会马上跑。连续崩溃重启时，每轮开始前已经落盘，所以每次重启都会等到点。
- 被重启打断的一轮也算已经开始，不马上重跑。没读到的作者状态停在 `connecting`，覆盖上界不推进，由下一轮按时补读：worker 启动时去掉被打断那一轮自己开的待补窗口，下一轮从原覆盖上界前 15 分钟一直读到当时，不停在被打断的时刻（更早的积压窗口保持原终点）。
- 逾期宽限：被打断时还没逾期的作者，在下一轮结束前（最长两个间隔）多给一个间隔，覆盖接口对这些作者标 `restartGrace: true`。被打断前就已经逾期的作者不给宽限。
- PM #98：一次有效的重启等待不触发「需要顶班」，宽限到排定的下一轮开始后 5 分钟为止。有效是指：被打断时距上次成功不到 45 分钟、没有无限期停采、下一轮排在被打断那一轮开始后一个间隔内、被打断之后还没有一轮跑完。下一轮失败、又被打断（这时距上次成功已超过 45 分钟），或者 worker 到点没跑完，宽限都随之失效，照常需要顶班。顶班开关关闭时不读这张表。
- `--once` 和 `--doctor` 不读也不写这张表。`--once` 仍然立刻跑一轮。`/api/x/coverage` 返回 `schedule`，日志里有 `x_owned_reader_schedule_restored`。
- 部署检查 `scheduled_wait`：重启后的 worker 在等下一轮时，以下条件全部满足才放行，并提示下一轮时间：
  - 进程在本次激活后启动，上一轮由更早的进程开始；
  - 下一次开始在未来，且不超过一个间隔；
  - 上一轮结果为 ok；
  - 没有作者因进程类故障停在未完成；
  - 至少 80% 的作者检查仍在时效内，且不靠重启宽限。这里不能只凭种子作者放行。

  会话不可用、无限期停采、配置缺失和进程不可用仍然先判失败。激活后已经跑过一轮时，如果按分档跳过了任何一位种子作者，抽样就必须达到 80%，不能只凭剩下的种子作者放行。

### 按活跃度分档检查

`X_OWNED_READER_ACTIVITY_TIERS=true` 时，按本站 `x_feed` 里该作者最近 7 天的帖子数分档：6 小时内发过帖或 7 天不少于 21 条，每轮检查；7 到 20 条，每 2 轮检查一次；少于 7 条，每 3 轮检查一次。间隔 16 分钟时，分别是 16、32、48 分钟。作者一发帖就会在 6 小时内回到每轮检查。从未检查、上一轮不完整、有待补窗口或待重试的作者每轮都查。分档按本站推文数和各作者上次成功检查时间计算，都存在 SQLite 里，所以采集进程重启后第一轮沿用原分档，不额外全读（PM #100 之前重启首轮会查全部作者）。部署 readiness 的抽样不计「本轮未到期、上次检查完整且仍在各自时效内」的低频作者。低频作者的逾期判定按各自的检查周期放宽，覆盖接口逐作者给出 `checkRounds`，日志 `deferredQuiet` 是本轮跳过的人数。默认关闭；设为 `false` 并重启采集服务即恢复每轮全查。代价是低频作者沉默后的第一条帖子最多晚约 48 分钟入库。

### 作者账号不可用

X 明确返回目标作者 `UserUnavailable`、受保护、停用或不存在时，保留关注并标记 `status=unavailable`、`reason=account_unavailable`。管理员在 `/api/x/coverage` 可查看 `unavailableReason`（`protected`、`suspended`、`deactivated`、`not_found`、`unknown`）、首次确认时间 `unavailableSinceAt`、下次可重试时间 `nextRetryAt` 及 `counts.unavailable`。只收到 `{"data":{"user":{"result":{"__typename":"UserUnavailable"}}}}` 时原因保持 `unknown`。解析器核对响应中的用户名和已知用户 ID，身份冲突时首次资料查询按响应异常暂停，时间线标记 `author_mismatch`。空响应、普通用户缺失时间线、陌生模块和其他作者的私密内容不能据此判定该作者不可用。

`X_OWNED_READER_UNAVAILABLE_RETRY_MS` 默认 21600000（6 小时）。不可用作者不计入逾期、结构隔离或检查成功。普通轮次跳过，重启和窗口过期也不会提前重试。到期后排在正常主帖、回复、对账和临时接管之后，沿用全局 80 请求、180 秒及冷却约束。没有剩余预算时，下一轮继续排队。轮次日志的 `unavailable` 是本轮确认人数，`deferredUnavailable` 是未到重试时间的人数。

系统健康列出不可用的用户名、原因和首次确认时间。其余作者正常时该项为 `ok`，登录失效等全局异常仍会报错。旧版本已结构隔离的作者在原隔离到期或旧窗口过期后按新响应分类。只有结构隔离允许窗口过期时提前重试，已确认不可用的作者仍须等到 `nextRetryAt`。不可用期间不推进 `coveredThroughAt` 和 `lastSuccessfulCheckAt`。恢复后从上次覆盖上界前 15 分钟重新核查至当前轮，最多回补最近 48 小时。只有完整核查成功才推进检查点，窗口外的缺口继续通过 `historyGapFromAt` 和 `historyGapThroughAt` 展示，恢复后健康项仍会提示尚未确认的历史缺口。

## 失效、暂停和回滚

限流遵循服务端reset并保留冷却；登录失效/挑战暂停，更新私有会话后再恢复，不能轮换账号绕过。网络和结构错误不当作“没有新帖”。关注列表中已取消的博主下轮不再查询。

冷却文件或控制表里的暂停未到期时，本轮在准备账号之前返回，不调用 bridge，也不把作者标成 connecting。调度器睡到 `nextRetryAt`（加 1 秒抖动）。成功轮请求数达到预算 70% 且调度间隔短于 15 分钟时，默认再写一段 `rate_budget_soft_cooldown`，时长为 `max(minIntervalMs, min(intervalMs, 12min))`；`X_OWNED_READER_SOFT_COOLDOWN=false` 可关闭。只写带 `nextRetryAt` 的临时暂停。

逾期阈值默认 `max(10min, intervalMs + 12min)`，可用 `X_OWNED_READER_STALE_AFTER_MS` 覆盖。成功检查时间和实际覆盖上界都参与判定，刚扫完的旧窗口不算当前覆盖。限流类全局暂停期间，已有有效成功检查的作者只多给一个调度间隔的宽限，超出后仍算 stale。coverage 用 `counts.cooling` 独立标记等待；健康汇总使用 coverage 已经算好的 `stale`。从未成功或时间戳无效的作者仍算逾期。

连续 5 次（`X_OWNED_READER_STRUCTURAL_ISOLATE_AFTER`）`unknown_conversation_module` 或 `timeline_structure_unrecognized` 后，该作者跳过本轮，原因记为 `structural_isolated`，默认 6 小时（`X_OWNED_READER_STRUCTURAL_RETRY_MS`）后再试一次。coverage 用 `structuralIncomplete` 单列，不计入普通 incomplete。一次完整成功会解除隔离。手动解除只清该作者的 `next_retry_at` 并降低 `incomplete_count`，不要清共享库或其他表。

发布采用现有原子release流程。启用时必须通过doctor和web认证readiness。readiness 只在进程不可用、会话不可用、配置缺失，或抽样作者首检失败时回滚：抽样排除已确认不可用的作者、已知结构失败作者和本轮按分档未到期的低频作者，仍要求剩余种子作者全部在激活后完成检查，或剩余作者至少 80% 完成。worker 重启后按原时间表等待下一轮时，按上文 `scheduled_wait` 判定。账号不可用单独提示，不算作成功检查。`structural_isolated` 与已知结构失败、以及全局 `rate_limited` / 冷却类暂停只告警，不回滚已构建的包。失败仍回滚旧release并停止旧版没有的新服务。会话、冷却、检查点、来源观测和已入库推文保留，数据库只增加兼容表/列。

第一次采集通过只证明当前轮可用。24小时稳定性、限流和真实新帖延迟需要后续观察，不能由一次空结果或服务active推断。

## 低频985对账与自动补采

开启 X_985_AUDIT_ENABLED 后，按自有读者轮次每轮最多检查一位985作者，避免同一小时的整批对账被主采耗尽预算。疑似漏帖至少10分钟后复查。正常轮查按最近尝试时间轮转；不完整窗口或未检查作者不能宣称已覆盖。首次审计最近8小时，后续从独立X检查点前15分钟重叠；疑似帖子保留复查下界，最多48小时。

对账在985连续连接至少10分钟且心跳新鲜时排队。重连或超过3分钟的心跳中断会开启新的观测区间，区间用于判断能否确认985漏收。独立读取仍可补回订阅后、最近48小时内的已验证原帖，包括重连前的已知缺口。完整检查发现本站缺少的原帖即写入，同一 ID 去重。补回后，只有两次符合985观测证据要求的检查才能迁移作者。

巡检与正式采集共用一个Python进程、一个80请求/180秒/2秒间隔预算门，SDK详情、作者ID解析与重定向也计入。对账放在首位主采作者之后，最多使用总预算中的6次请求；有当前985名单证据时优先首查只有VPS负责的作者。普通轮次日志requests列出实际请求总数。Linux私有会话旁有600权限.reader.lock，重复进程不发请求。限流和认证挑战仍全局暂停；对账本地额度用完只标记该次对账不完整。

长期冻结的自有采集窗口超出48小时回补范围后，会重新从最近48小时开始，不再重复扫描已不可达的旧窗口。旧检查点不会被当作完成；覆盖接口返回 `historyGapFromAt` / `historyGapThroughAt`，系统健康继续提示尚未确认的历史缺口。新窗口验证成功也不会删除缺口或历史推文。旧窗口的结构隔离不阻挡新窗口的首次尝试；新窗口仍解析失败时照常计数和隔离。

**确认或撤销「已知、不补」**。经批准放弃回补后，在 `config/x-owned-reader-known-gaps.json` 增加一条记录。填写小写用户名 `username`（去掉 `@`），从 `/api/x/coverage` 原样复制 `historyGapFromAt` 和 `historyGapThroughAt`（UTC，保留毫秒），并注明确认日期 `acknowledgedOn`（北京时间 YYYY-MM-DD）和原因 `reason`。撤销时删除对应条目，全部撤销则保留 `[]`。两种变更都随代码发布生效。配置缺失、无法读取、JSON 语法错误或根节点不是数组时，服务仍可启动，所有缺口按未确认处理。数组内只忽略非法条目，对应缺口按原规则继续告警。

作者和起止时间完全匹配时，覆盖接口保留原区间，返回 `historyGapAcknowledged=true`、`historyGapAcknowledgedOn` 和 `historyGapAcknowledgmentReason`。系统健康只从 `historyGapCount` 排除该段。撤销确认或任一端点变化后，缺口按原规则告警。确认不改数据库、检查点、回补或其他告警规则。

985原始事件在过滤、正文解析和翻译前记录ID，媒体空正文也能证明已经收到。只在独立X主帖完整、原始ID/作者/时间验证、无私密标志、985连续SSE在线覆盖原始发帖时段且最近3分钟有活动、上游配置及REST正常、两次完整检查相隔至少10分钟仍无该ID的上游/raw/来源证据时，将作者写入x_985_promotions。未知上游事件结构阻止相关时段确认；付费正文、原生转发、未核实预览不作为确认漏收证据。

迁移名单位于生产SQLite，跨重启和部署保留，不改Cookie或env作者列表，不自动反复切回985。迟到的985事件仍按原始ID合并。覆盖API逐作者audit包含最后尝试、完整检查、状态、具体缺帖ID、迁移时间。若985收到但本站没入库，记local_processing，不把作者错误转入VPS。运维可调用 `request985PostRecheck` 提交已核实的公开帖子 ID，下一次常规轮转优先检查一次。人工报告不计为独立确认，也不增加每轮请求预算。

生产已关闭 6551 实时推送（`X_6551_WS_ENABLED=false`），部署脚本会停止并禁用 `signal-hub-x-pipeline`。令牌暂留给新增作者历史回补等普通接口，剩余积分用完后下线。985 截断推文仍可复用缓存，按 ID 付费补全受 `TWITTER_CONNECTOR_ENABLED` 控制，生产未开启。全名单 REST 快照、付费补全和前台积分/授权/补漏控件仍然关闭。旧的 6551 补缺服务 `signal-hub-x-hybrid` 已退役，代码已删除（2026-12），部署会停用并禁用残留的 unit；它留下的推文抓取工具改名为 `tweet-quality.ts`、`tweet-cache.ts`、`tweet-fetch.ts`，可供 985 补全使用。历史数据不删除，已有缓存仍参与引用合并和翻译。

若将来恢复 6551，WSS 按上游订阅名单推送，worker 再按本地作者名单过滤。只改变 985 或自有读者路由不会添加 6551 订阅。定向调整后分别核对上游账号状态、主帖/回复/引用开关、本地放行和新帖的 `x_feed_observations`。不要打开全名单自动同步。

**健康页「X 6551 实时通道」** 仅在开启 `X_6551_WS_ENABLED` 时显示。采集器把连续断线起点、上次成功订阅、最近一次收到心跳或有效推文的时间和最近失败时间写入 `x_health` 的 `6551-wss` 行（`detail` 为 JSON）。失败原因只保留握手 HTTP 状态码和 WebSocket 关闭码，不保存响应正文、关闭原因或连接 URL。旧版记录无法还原首次断线时间，升级时从最后一条断线记录开始计时。

- 连续断线前 3 分钟显示未知，超过 3 分钟报黄，超过 15 分钟报红。握手 HTTP 401 或 403 立即报红并提示「令牌或套餐可能失效」。429 和单独的 1006 按持续时长判断。阈值常量见 `src/lib/x-6551-health.ts` 的 `WARNING_MS`、`ERROR_MS`。
- 重连和订阅确认都不清零。成功订阅后收到 `pong` 或有效推文即转绿，无须等待名单内作者发帖。若采集器停止且未写断线记录，从最后心跳或数据起按相同阈值判断。
- X 总项保留原有异常信息。断线时，若近 15 分钟有 985 采集器的 `live` 记录或自有读者、985 的推文观测，追加「6551 断线，正由自有读者/985 补采」。否则提示暂无近期补采记录。补采不保证完整或实时。页面状态不会启用看门狗，仅启用实时推送时发布才需通过 `6551_wss_subscription_not_ready` 对应的订阅检查。

985 每轮只有一个复核名额时，人工报告优先，其次是有有效首次缺失证据、已经过 10 分钟的作者。两次优先复核之间至少安排一次普通轮巡。复核不增加总名额，调度本身不计作缺失证据，仍需两次独立检查才能确认。

从设置页保存新增账号会触发一次 6551 REST 历史回补，每号最多 20 条。该功能默认开启，可设置 `X_NEW_ACCOUNT_BACKFILL_ENABLED=false` 关闭。每次保存最多安排 10 个账号，每个 Web 进程最多保留 20 个待处理账号，超出的账号仍会保存，设置页会提示数量。429/503 冷却和待处理队列存在进程内，重启会清除两者。

每次回补请求前，SQLite 在同一事务中预留一份 `user_tweets` 估算积分及一个当日回补名额。失败的请求也占用名额。`X_NEW_ACCOUNT_BACKFILL_DAILY_ACCOUNTS` 默认每天 20 个，以积分账本时区计日。全局 `X_DAILY_POINT_LIMIT` 留空时照常记账，无积分上限。需要恢复每日 500 积分时，在 VPS 环境设置 `X_DAILY_POINT_LIMIT=500` 并重启读取这项配置的服务；当日已记积分计入上限。


## 暂停诊断（2026-12-01）

`unexpected_api_response` 涵盖多种情况：非 200 状态、非 JSON、GraphQL errors 结构异常、带未归类的错误码、缺 `data`、SDK 返回空。对 `UserByScreenName`、`UserTweets` 和 `UserTweetsAndReplies`，仅有一个错误码 50 或 63 且路径精确为 `["user","result"]` 时，可在无冲突用户资料的前提下分别判定作者不存在或停用。缺少路径时，顶层 `UserUnavailable` 必须提供可核实且与目标作者一致的身份。引用作者、嵌套字段、畸形路径或混合错误仍走原有暂停策略。发布检查遇到 `unexpected_api_response` 暂停时等待有效首检，不能按限流放行。bridge 的 stderr 不保留，所以每次**持久化的**暂停（写入冷却文件的那种）都会在冷却文件同目录追加一行 `owned-reader-pause-diagnostics.jsonl`（权限 600，超过 256KB 时只保留最近 200 行）。

记录字段只有：`at`、`reason`、`until`、`check`（触发的检查项，如 `http_status`、`graphql_errors`、`graphql_no_data`、`detail_response_none`）、`status`、`operation`（GraphQL 操作名）、`codes`（最多 10 个错误码）、`hasData`。不含 URL、查询参数、响应正文、错误消息或凭据。本地预算、截止时间这类不持久化的停止不会写入。worker 不读取这个文件，因此不影响协议和就绪判定。

解析器隔离 `unknown_conversation_module` 时，同一文件还会写一行 `kind: conversation_module_quarantined`，只记录结构：`username`（被扫描的作者）、`site`（`module_shape` 或 `focal_match`）、`displayType`、`hasFocal`、`allTweetIdCount`、`itemCount`、`itemTypes`（最多 8 个类型名）、`metadataKeys`（最多 10 个键名）、`focalCandidates`。不含推文正文、推文 ID、链接或媒体。

### 未确认组结构诊断（PM #102，2026-12-24）

为 @kawzinvests 连续 `unparsed_entry` 补充：每个时间线页在详情核实结束后，对**最终仍未确认**的每个组（每次隔离计数一组；能走详情的组按核实结果判定，不能走详情的直接算未确认），在同一文件写一行 `kind: unconfirmed_group`，把来源条目的形态和该组的详情核实结果放在同一行。已确认的组不写，只计入 `pageConfirmedGroups`。

- 页级：`timeline`（posts/replies）、`purpose`（owned/audit/failover/retry/cover）、`page`、`pageEntries`、`pageReason`（核实后的页原因）、`pageQuarantined`、`pageConfirmedGroups`、`pageGroups`、`pageShapes`、`unattributed`（隔离计数中没有对应组的部分，应为 0）、`interrupted`（详情核实中途因预算/暂停停止）、`precedingRecords`、`pageRecordIndex`、`count`、`firstEntryIndex`。
- 来源条目：`source`（`module_unfocused` 无焦点可核实模块、`module_unrecognized`、`module_focal_missing`、`module_focal_multiple`、`standalone_result_unusable` 独立项结果不可用、`standalone_entry_id_unmatched`、`focal_result_unusable`、`feed_invalid`、`feed_author_mismatch`、`cursor_invalid`、`entry_type_unknown`、`entry_not_object`、`content_not_object`、指令级与 `profile_mismatch`）、`groupReason`、`selection`、`entryType`、`itemType`、`tweetResults`/`resultShape`（missing/null/not_object/object/parent_not_object）、`resultType`、`innerType`、`displayType`、`hasFocal`、`itemsShape`、`inlineCount`、`itemTypes`、`candidateCount`、`inlineCandidates`、`feedError`、`requireAuthor`、`requiredCount`。
- 详情核实：`detailPath`（completed/interrupted/not_requested/not_applicable）、`lookups`、`cacheHits`（回复扫描复用主帖缓存时只有命中数，没有失败形态）、`outcomes`（固定键计数：feed_in_window、feed_outside_window、feed_other_author、no_feed、excluded_deleted、excluded_recorded_delete、excluded_subscriber、unconfirmed）、`failures`（最多 3 种：error、exactEntry、entryCount、itemType、tweetResults、resultShape、resultType、hasTombstone、recordedDelete、count）。

全部是固定枚举、布尔和封顶计数（≤50 或 ≤100），未知值记 `other`，缺失记 `missing`。同页相同形态合并为一行并计 `count`，每页最多 6 行。新记录**不含**作者名、正文、墓碑文字、推文 ID、entryId、URL、游标值、原始键名、请求头、cookie、令牌和异常原文。已有的 `conversation_module_quarantined`、`canonical_unresolved`、`deleted_by_recorded_evidence` 格式不变（仍带 `username`，后者仍带墓碑文字）。

对应作者：`precedingRecords` 是本页解析和核实期间写入的旧格式记录数。往上跳过本页更早的 `unconfirmed_group` 行（共 `pageRecordIndex` 行），再往上 `precedingRecords` 行就是同一作者同一页的带 `username` 记录。为 0 时（没有模块或新详情查询）按时间落在哪一轮，再对照该轮 `x_owned_reader_state` 里哪些作者不完整来定。只观察，不改解析结果、完整性判定、隔离计数、请求次数、预算、间隔或调度；写入失败直接忽略。

### 空结果帖子连续 3 轮后跳过（PM #102，2026-12-24）

@kawzinvests 的对话模块（`VerticalConversation`，无焦点）列了 2 个候选，只带了 1 条。去详情查另一条时，X 返回精确条目，但 `tweet_results` 是空对象，没有 `result`、没有墓碑，也不在我们记录的删除里。于是整组每轮被隔离，作者一直不完整。

- **只认这一种形态**：
  - 详情这边：只看 `TimelineAddEntries` / `TimelineReplaceEntry` 两种指令（与 `canonical_tweet` 一致），其中恰好一个 `tweet-<ID>` 条目。条目类型为 `TimelineTimelineItem`；`itemType` 和 `__typename` 至少一个是 `TimelineTweet`，另一个只能缺省或同为 `TimelineTweet`。没有 `tombstoneInfo`。`tweet_results` 是空对象，或者只含 `__typename`。
  - 模块这边：无焦点的模块要带非空的条目列表，而这条候选在列表里**没有任何条目**。内联了但内容为空、包装拆不开的条目，都算「模块里有它」。条目列表缺失、为空或不是列表时，什么都不算缺失。所在组也不能要求焦点作者。
  - 其余情况一律照旧报不完整，包括：独立条目、焦点模块、找不到条目、其他指令类型、类型冲突、`tweet_results` 缺失或不是对象、多了 `result` 或其他键、`result` 为 null、未知类型、不可解析。
  - 只对自有作者的主帖和回复生效。audit、failover、retry、cover 不计数，也不跳过。
- **按（帖子 ID，作者）分开记**：同一条帖子出现在两位作者的对话里，就是两条记录。一位作者的计数、清零、放行，都不影响另一位。
- **按轮计数**：bridge 每轮是一个新进程。同一轮里，同一作者的这条帖子不论在 posts、replies 还是多个模块里出现，都只算 1 次。
  - 本轮没查到它（预算、超时、403、限流、请求失败，或时间窗里没有它）：次数不变。
  - 查到别的形态或正常内容：记录删除，从头计数。
  - 时间线里直接出现它的正常内容：照常入库，并删除记录。
- **整轮判断**：自有作者的主帖和回复全部扫完后，才对这一轮统一判断。达到 3 次的那一轮结束时标为 `skipped`，**从下一轮起**才放行：可以跳过的组不再为它发详情请求，组里其他帖子照常核实和入库。
  - 放行不写进各组共用的详情缓存。同一轮里，只要有不能跳过的组也要这条帖子（同页、后面的页或回复），就照常查详情。内容回来了就入库，并删除记录；仍是同一形态的，也删除记录（换了语境）。
  - 一轮被停止或截断（任何 `ReaderStop`、超时），这一轮看到的形态一律不计数，但删除记录照常生效。
  - 同一轮里新出现这种形态的帖子超过 2 条（按不同帖子 ID 计），或者涉及超过 1 个作者，这一轮不计数也不标记，诊断文件写 `guard: true`。这样防止 X 改版时大面积误跳过。已经标记的跳过不受影响。
- **存储**：`owned-reader-empty-skips.json`，和冷却文件放在同一个私有目录（香港 `/home/ubuntu/signal-hub-owned-reader-pilot/`）。权限 600，先写临时文件再改名。
  - 同一个（帖子 ID，作者）只能有一条记录（作者名不分大小写），重复就整个文件不可用。顶层只能有 `version`（整数 1）和 `records` 两个键。每条记录只有 `tweetId`、`username`、`firstSeenAt`、`lastSeenAt`、`count`、`status`（counting 或 skipped）、`reason`（`detail_result_missing`）、`skippedAt`、`skippedRounds`，不存正文。
  - 最多 200 条（按帖子 ID 和作者计），文件不超过 128KB。存满时先挤掉最久没见的计数中记录，已跳过的记录不会因为满了被挤掉。全是已跳过的记录时，新帖不记，诊断文件写 `dropped`。已跳过的记录**只有一种情况会被移除**：连续 7 天没再遇到，这时它早已在 48 小时窗口之外。移除时诊断文件写 `expired`。
  - 文件缺失视为没有记录。文件读不了、格式不对或过大时，整个功能这一轮停用：不放行、不计数，文件保持原样（诊断写 `store_unreadable` / `store_too_large`），采集照旧。写入失败时，诊断写 `store_update_failed`，计数不前进。
  - 发布只替换 release 目录，不碰这个私有目录。冷却文件的读写和格式都没有改。
- **不是删除**：放行只表示不再等这条帖子，不发 DELETE，也不在网站上隐藏任何内容。worker、协议和数据库都没有改。
- 诊断（同一 jsonl，`kind: empty_result_skip`）只记计数：`event`、`posts`、`authors`、`completed`、`guard`、`counted`、`marked`、`cleared`、`expired`、`evicted`、`dropped`、`records`、`skipped`。不记帖子 ID 和作者。只在标记、清除、触发护栏、过期、挤出、丢弃或出错时写。**只计数的轮次不写**，所以第 1、2 轮在诊断里看不到 `counted` 行，第 3 轮才出现一行 `counted:1, marked:1`。前两轮要看跳过文件里的 `count`。放行本身也不写。
- 只读查看（以 ubuntu 登录）：`python3 -m json.tool /home/ubuntu/signal-hub-owned-reader-pilot/owned-reader-empty-skips.json`。
- 手动撤销某条：在两轮之间操作，因为一轮结束时会写回内存里的记录。按帖子 ID 删除，可以再指定作者，只删这位作者的记录。删掉后原子写回，下一轮就会重新查详情、从头计数（脚本见 PM #102 跳过报告）。删除整个文件等于撤销全部记录。

首条暂停证据（2026-12-01 16:02 CST）：`check: http_status, status: 503, operation: UserTweets`，即 X 服务端暂时不可用。当前的 5 分钟退避符合预期。

## 已删除父帖的证据规则（2026-12-01）

@kovainvest 自 11-28 起卡在 `unknown_conversation_module`。诊断显示：时间线里的对话模块列了 2 个 ID，只带了作者的自回复；用 TweetDetail 查另一个 ID（被删的父帖）时，X 返回了对应条目，但结果为空，也**没有**删除提示（`exactEntry: true, itemType: TimelineTweet, resultType: null, tombstoneText: null`）。

规则不变：空结果本身永远不算删除。新增的唯一例外：worker 把该作者在扫描窗口前后各 1 天内、由我们自己的管线记录过的 `DELETE` 事件 ID（`deletedTweetIds`，最多 200 个），随任务一起传给 bridge。只有当「条目存在、类型为 TimelineTweet、结果为空、没有删除提示」**并且**该 ID 在这份证据里时，才按已删除处理，并写一行 `kind: deleted_by_recorded_evidence`。证据不会覆盖 X 实际返回的推文，其他 ID 的证据也不会生效。`deletedTweetIds` 不会出现在 `account_complete` 回传里。

