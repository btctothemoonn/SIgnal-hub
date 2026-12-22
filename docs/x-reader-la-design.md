# 洛杉矶 X 读取器接入方案

**本期（2026-12-19 主人批准）**：洛杉矶本机定时低频采集，签名推到香港入库，两端默认关闭。本期只交方案、代码和模拟测试；未安装、未启用、未请求 X、未读 `xreader-la` 目录、未动香港、未合 main。Claude 写，小三审，PM 点头才开。第 1 轮审查（`pm-84-review-r1.md`）的 6 个阻塞项已在本分支修复，见文末「第 1 轮修复记录」；第 2 轮（`pm-84-review-r2.md`）的两处见「第 2 轮修复记录」。启用参数主人 12-19 已定「按建议」，见下一节。

**PM #98 互相顶班**（2026-12-22 写代码，未上线）：洛杉矶每轮先向香港签名查询要不要顶班，香港停采时洛杉矶接手香港作者，洛杉矶停采时香港并入洛杉矶作者。批次格式不变，新增 `/api/x-reader-la/takeover`，洛杉矶制品多一个 `src/lib/x-reader-la-backup.ts`，`cycle.json` 多一个可选的 `backup` 段（默认关）。设计、升级执行单与回滚见 `docs/x-mutual-backup.md`。

分支 `claude/xreader-la-push`，基于 `codex/xreader-la-once`（b98023f），已合入 origin/main（4c37695）。PM #78/#80 的原方案和一次性实测操作单保留在文末附录。12-19 的一次性实测里，直连出网、会话、doctor、读取都正常，5 页预算内翻完了 2 小时窗口，共 6 次请求，没有冷却。

## 启用参数（主人 2026-12-19 定：按建议）

| 事项 | 定案 | 说明 |
| --- | --- | --- |
| 洛杉矶读哪些作者 | 只读**香港自有读者名单之外**的关注作者（现在只有 985 一路，或新作者靠回补）。首批 10 位（挑法见表下） | 同一作者不两边读。香港名单 = `X_OWNED_READER_USERNAMES`。健康页会提示重叠人数。名单重叠时，香港自有读者的活跃度分档会把洛杉矶入库的推文也算进去，间接改变香港的检查节奏，所以运维必须保证名单不重叠 |
| 多久一轮 | 30 分钟（定时器在上一轮结束 30 分钟后触发，加最多 2 分钟随机延迟；代码硬下限为距上一轮起点 ≥900 秒） | X 的 UserTweets 额度约每 15 分钟 50 次；按下一行的上限，最多用到 30 次/30 分钟。`intervalMs` 只用于状态与健康页的 stale 判断，节奏由 timer 决定 |
| 每轮预算 | 30 次请求，每作者至多 3 页，每轮至多 10 位作者，首轮回看 2 小时 | bridge 硬上限仍是 80 次、180 秒、5 页 |
| 何时开 | 先装好但不开（洛杉矶 `enabled=false`、timer 不启用；香港不装 drop-in）。主人点头后，**先开香港，再开洛杉矶** | 回退顺序相反 |
| 密钥 | 新建专用 HMAC 密钥，**不与链上推送共用** | 香港只给两个 Web 槽位（systemd 凭据，不进 `.env.local`）；洛杉矶在 `/etc/x-reader-la-cycle/push.key` |

**首批 10 位怎么挑**：
1. 候选 = 香港设置页里已关注、已启用，但**不在** `X_OWNED_READER_USERNAMES` 的作者。
2. 按价值排：先挑主人标过备注或标签的，再挑现在只靠 985 一路、最近常发帖的。
3. 取前 10 位，用户名和用户 ID 成对写进 `cycle.json` 的 `authors`。
4. 开启后看健康页的重叠人数，必须为 0；不为 0 就从洛杉矶名单删掉重叠的人。

样例 `deploy/x-reader-la/cycle.example.json` 已按定案写好 `intervalMs=1800000`、`maxRequests=30`、`maxPages=3`、`maxAuthorsPerRound=10`，只差 `pushUrl`、`authors` 和 `enabled`。

## 分工

- **作者不重叠**：洛杉矶名单写在 root 持有的 `/etc/x-reader-la-cycle/cycle.json`，用户名和用户 ID 成对写死。香港自有读者的名单不动。香港只给**已关注且启用**的作者写推文，不会因推送新增、重新启用或改写作者（备注、标签、名称都不动）。
- **香港不调度洛杉矶**：没有计划拉取，也没有远程命令。名单和频率改动由运维改 `cycle.json`。
- **与 985 的关系**：洛杉矶是 985 作者的第二来源，按推文 ID 合并。香港的 985 稽核和 985 断线时的故障切换照旧，可能偶尔读到同一作者，但频率很低，额度在两个账号上分开算。
- 香港的自有读者覆盖、检查点和 readiness **不受洛杉矶数据影响**，洛杉矶的覆盖只记在自己的收件表里。

## 洛杉矶：定时采集

入口 `scripts/x-reader-la-cycle.mjs`，逻辑 `src/lib/x-reader-la-cycle.ts`，状态 `src/lib/x-reader-la-store.ts`。由 root 持有的 `x-reader-la-cycle.timer` 和 `.service`（见 `deploy/x-reader-la/`）以 `User=xreader-la` 运行。服务不带附属组，`NoNewPrivileges`，空能力集，`ProtectSystem=strict`，只有 `/var/lib/xreader-la` 可写，整轮限时 420 秒。入口路径固定，不接受参数，拒绝以 root 运行。

「不跑」有三种，可以分辨：
- timer 未启用：没有任何日志。
- `push.key` 不存在：单元被 `ConditionPathExists` 跳过，`systemctl status` 显示条件未满足，不会在 Node 启动前失败。
- `cycle.json` 的 `enabled=false`：日志 `la.cycle.disabled`，不读状态、不联网。

开启后缺推送地址或会话路径时，日志 `la.cycle.done` 带 `reason=configuration_missing` 和 `missing=[push_url|session_paths|push_key]`，每轮重查，补齐后自动恢复。

一轮的步骤：

1. **开关**：同上。
2. **间隔**：上一轮起点按毫秒保存，距今不足 900 秒就跳过，没有余量。
3. **上一轮被杀**：读取前会先把 `inFlight` 落盘，正常结束时清掉。下一轮看到它，说明上一轮死在读取中（超时被杀、断电、OOM），按未知异常处理：从它的起点算停 1 小时，本轮不读，只推送已有批次。
4. **停在原地**：下表的暂停、读前用量已**达到**上限（待推 ≥48 批或 ≥16 MiB；待推 + 隔离 + 临时文件合计 ≥32 MiB；隔离 ≥96 批）时，本轮**不跑 doctor 和 bridge、不读 X**，只投递已有批次并上报状态。差一点没到（如 47 批）照常读。水位告警会显示在香港健康页。
5. **doctor**：无网络任务，要求 SDK 为 0.20.1、会话唯一且活跃、未冷却。
6. **read**：作者按检查点从旧到新，每轮至多 `maxAuthorsPerRound` 位。窗口是「上次完成时间减 15 分钟」到现在，首轮回看 2 小时，最远 24 小时，超出部分作为缺口接受，不补读。正式 bridge 照旧执行预算、请求间隔 2 秒、SDK 锁和冷却文件。
7. **落盘再推进**：
   - 先算整轮批次能否放进队列和磁盘水位，恰好填满（如 47+1=48 批）可以，超出就整轮作废（`outbox_full`），不推进任何检查点。
   - 每个批次文件写到全部字节写完，文件 fsync，原子改名，再 fsync 目录。短写会继续写，写 0 字节、磁盘满或 fsync 失败都会报错并清理临时文件。
   - 任一批写失败：本轮作废，检查点不动，停 1 小时（`outbox_write_failed`）。
   - 全部写成功后，才推进 `complete=true` 作者的检查点。保存状态之后才开始推送。
8. **推送**：按入队顺序发送，规则见下节。没有被香港叫停时，最后再发一次最新状态心跳（不入队、不重试），所以送完积压后健康页的待推数会立即归零。

| 情况 | 洛杉矶怎么做 | 何时再读 |
| --- | --- | --- |
| 正常 | 推文上送，完成的作者推进检查点 | 下一轮 |
| 预算或时限用完 | 已读推文上送；完成的作者推进，没完成的不推进，下轮排在前面 | 下一轮 |
| 限流 `rate_limited` | 已校验推文上送，完成的作者推进；暂停到 bridge 给的 `nextRetryAt` | 到期后 |
| doctor 报冷却 | 不发 read 任务，暂停到 doctor 的 `nextRetryAt` | 到期后 |
| 认证挑战 `login_or_access_challenge`、会话不可用、SDK 版本不对 | **整轮作废**，无限期暂停，健康页红色 | 运维按下文「恢复」处理后 |
| bridge 报 `error`、其他暂停（如 `network_error_paused`）、超时、中断、协议错误、缺终止事件、上一轮被杀 | **整轮作废**，不推进检查点，不入队，不推送本轮数据；停 1 小时，bridge 给的到期时间更晚就用更晚的 | 1 小时或更晚 |
| 写盘失败 | 整轮作废，检查点不动，停 1 小时 | 1 小时后 |
| 推送失败 | 批次留在队列，**不重读 X** | 下一轮照常读，同时先推旧批次 |

新暂停与已有暂停取更长的一个（无期限 > 更晚到期 > 更早到期）。任何情况都不重试读取、不换号，也不清除或缩短冷却。

## 签名推送

协议在 `src/lib/x-reader-la-push.ts`，两端共用。

- **路径**：`POST https://<香港站点>/api/x-reader-la/ingest`。`src/proxy.ts` 的 `SIGNED_INGEST_PATHS` 只加了这一条精确路径。真实代理测试确认：尾斜杠、子路径、`.json`、相似后缀和上级路径都需要登录。链上推送的路径、密钥和处理器都不变。
- **签名**：签名串是 `x-reader-la/v1\nPOST\n/api/x-reader-la/ingest\n<毫秒时间戳>\n<32 位十六进制 nonce>\n<sha256(原始正文字节)>`，用 HMAC-SHA256 计算，放在三个请求头里：`x-xreader-la-{timestamp,nonce,signature}`。香港对收到的原始字节验签并用恒定时间比较，之后才严格按 UTF-8 解码，无效 UTF-8 回 400。
- **洛杉矶密钥**：放在 `/etc/x-reader-la-cycle/push.key`（root:root 0600），由 systemd `LoadCredential` 交给服务。orca 不在 `xreader-la` 组，也读不到 0600 文件。入口读完后从环境里删掉 `CREDENTIALS_DIRECTORY`，只是为了避免路径被无意继承。同一服务、同一 UID 的 bridge 子进程**仍能访问**凭据目录。这是接受的风险：bridge 是同一份 root 审定的只读制品。
- **香港密钥**：只给两个 Web 槽位（`signal-hub-web`、`signal-hub-web-green`）。drop-in `deploy/systemd/web-x-reader-la.conf` 设开关，并用 `LoadCredential=x-reader-la-push-key:/etc/signal-hub/x-reader-la-push.key` 交付密钥（root:root 0600）。
  - **不放进共享 `.env.local`**：发布脚本把 `.env.local` 链接进 release，并作为 `EnvironmentFile` 交给所有 worker。香港自有读者的 Python 子进程也会继承它。
  - 代码只从 `$CREDENTIALS_DIRECTORY/x-reader-la-push-key` 读密钥。环境变量 `X_READER_LA_PUSH_SECRET` 即使存在也不用，健康页会提示移除。
  - 安装后必须核验其他进程拿不到，步骤见下文。
- **防重放**：时间戳与香港时钟相差超过 5 分钟就回 401。正文读完、开库之前，再按当前时间核一次，防止慢速上传拖过时间窗。nonce 在入库事务里检查并登记，保留 15 分钟，重复使用回 401 `replayed nonce`。每次重试都换新的时间戳和 nonce，正文不变。
- **限大小**：一次请求最多 1 MiB、400 条推文、40 个作者。香港先看声明的长度，再流式读取，超过 1 MiB 立即回 413，**不开库**。洛杉矶构包时按作者装箱，单个作者放不下就按推文切片，每片都带该作者的窗口。单条推文本身超过上限就丢弃并计数。
- **幂等**：`batchId` 是 UUID。同号同摘要回 `duplicate`，同号异文回 409。批次生成超过 48 小时，香港回 400 `batch_expired`。
- **不跟随重定向**，单次请求 20 秒超时。

| 香港回应 | 洛杉矶处理 |
| --- | --- |
| 200（`applied` 或 `duplicate`） | 从队列删除 |
| 400、409、413 | 移入 `quarantine/`，附上原因，永不重发。隔离区计入磁盘水位 |
| 401、403、404、405、429、503 | 留在队列，停止本轮推送（多半是密钥、时钟或开关问题，重试没用） |
| 5xx、网络错误、超时 | 同一批最多试 3 次，间隔 5 秒、15 秒；仍失败就留在队列，等下一轮 |

## 香港入库

接口 `src/app/api/x-reader-la/ingest/route.ts`，逻辑 `src/lib/x-reader-la-ingest.ts`。

**检查顺序**：

1. 开关和凭据。
2. 签名头齐全，时间戳在窗口内。
3. 声明长度，然后流式读取原始字节。
4. 对原始字节验 HMAC。
5. 按当前时间再核一次时间窗。
6. 严格 UTF-8 解码。
7. **纯解析与规范化**（不开库）：
   - 顶层、账号、推文、`feedItem`、`evidence`、媒体项和引用帖都按白名单校验，多一个字段就整批拒收。
   - 每条推文先过自有读者的 v1 校验器，再**只从已验证字段重建** `feedItem`、`media`（`playbackUrl` 可选，必须是 https）和 `quotedTweet`。
   - 每个窗口的作者必须在状态自报的 `authors` 名单里，每条推文的作者必须在本批窗口内。
8. 以上全部通过才开库。

任一项不过都**只拒收这一请求**：不开库、不建表、不影响现有采集。

**入库**：在一个 `BEGIN IMMEDIATE` 事务里，依次：
- 登记 nonce。
- 检查 batchId。
- **核对已有推文的作者**：同一 ID 已属于别的作者时，该条不写，计入冲突（`conflicts`、`conflict_ids_json`），健康页提示。不会改写历史归属。
- 用 `upsertXPipelineFeedOnly` 写推文与观测。
- 写收件行和状态行。

写入出错就整批回滚，回 500，洛杉矶下轮重送。

**去重与来源**：
- 按 `x_feed.id` 与自有读者、985 合并。两种顺序都保留首次入库时间 `inserted_at` 和首采来源 `first_source`：985 或自有读者先到就保持原样，洛杉矶先到则记为 `owned-reader`。
- 来源标在 `x_feed_observations.source = owned-reader-la` 和 `queryLabel = "owned-reader / la"`，后者在作者副标题里可见。
- 展示与现有 X 相同。

**不写账号行**：`upsertXPipelineFeedOnly` 只写推文、观测，以及作者的 `last_event_at`。不新增、不启用、不改写作者的备注、标签和名称。原来复用的 realtime 入口会顺带 upsert 账号，测试证明那样会把备注改成 `owned-reader`、清空标签，所以改用这个入口。

**新表**（第一次通过全部校验的推送时才建，`CREATE IF NOT EXISTS`，不改已有表）：
- `x_reader_la_inbox`：batch、摘要、runId、条数、入库数、跳过数、冲突数及 ID、覆盖窗口，保留 14 天。
- `x_reader_la_nonces`：保留 15 分钟。
- `x_reader_la_status`：每个节点存一行最新状态，乱序到达的旧批次不覆盖新状态。

接口跑在 Web 进程里，直接写 X 采集库（WAL，busy_timeout 5 秒），收件与入库在同一事务。

## 开关与健康页

| 端 | 开关 | 默认 | 关闭时 |
| --- | --- | --- | --- |
| 洛杉矶 | `cycle.json` 的 `"enabled": true`，`push.key` 存在，并启用 `x-reader-la-cycle.timer` | 关（样例 `enabled=false`、`pushUrl=""`，timer 只装不启用） | 不读状态、不联网、不跑 bridge |
| 香港 | 两个 Web 槽位装 `zz-x-reader-la.conf` drop-in（`X_READER_LA_INGEST_ENABLED=true` + 凭据），可选 `X_READER_LA_NODE`（默认 `la-1`） | 关（不装 drop-in） | 接口回 503，不读正文、不开库、不建表；健康页没有这一项，与现在完全一样 |

香港开启后，健康页多一项「X 洛杉矶采集」（`src/lib/system-health.ts`）。

正常时显示：
- 最后一次收到推送的时间。超过 max(3 轮，90 分钟) 没收到就标 stale。
- 近 24 小时的批次数、入库条数和未关注跳过数。
- 收件表还没有数据时显示「已开启接收，尚未收到洛杉矶推送」（黄色）。

以下情况变黄：
- 冷却中（显示原因和到期时间）。
- 待推积压（心跳在送完后刷新）。
- 作者冲突隔离。
- 本地存储告警（`outbox_full`、`disk_watermark`、`outbox_write_failed`）。
- 与香港自有读者名单重叠。
- 洛杉矶未配置作者。
- 共享环境里有 `X_READER_LA_PUSH_SECRET`。

认证或会话类停止时变红，需运维处理。

## 权限缺口与 root 手动安装步骤

orca 不能读会话，也不能提权到 `xreader-la`。所以以下步骤**都要由 root 或授权运维在受信任的控制台执行**，agent 不代跑，也不给 orca 加 sudo。本机防火墙只拦 orca 的直连，`xreader-la` 可以直连香港，不需要代理，也不改防火墙或全局网络。

**洛杉矶安装**

1. **发行材料**：由可信发布方从审定提交制作离线目录 `/root/x-reader-la-cycle-release`，做法同附录第 1 步。内容包括：
   - `scripts/`：`install-x-reader-la-cycle.sh`、`x-reader-la-cycle.mjs`、`x-owned-reader-bridge{,-core}.py`、`requirements-x-owned-reader.txt`
   - `src/lib/`：`x-owned-reader-{config,protocol,reasons}.ts`、`x-reader-la-{cycle,push,store,backup}.ts`（`backup` 自 PM #98 起）
   - `deploy/x-reader-la/` 下的三个文件
   - Node v24.22.3 二进制、`wheels/`、`SHA256SUMS`
2. **运行安装器**：核对独立记录的清单哈希后，执行 `env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C /bin/bash ./scripts/install-x-reader-la-cycle.sh`。安装器：
   - 拒绝覆盖已有的制品或单元。升级时先按 `docs/x-mutual-backup.md` 执行单 C 段把旧的挪到备份目录。
   - 核验 `/usr/local/libexec`、`/etc/systemd`、`/etc/systemd/system` 均为 root:root、无组写和他写、无扩展 ACL。
   - 建 root 持有的只读制品 `/usr/local/libexec/x-reader-la-cycle`，以及 `/etc/x-reader-la-cycle`（root:xreader-la 0750）。
   - **已有 `cycle.json` 时**：先核验它是普通文件、不是链接、`root:xreader-la 0640`、单链接、无 ACL，再用制品自带的解析器严格解析，并打印当前开关和作者数。任一项不符就停止。
   - **没有时**：写入 `enabled=false` 的样例。
   - 已有 `push.key` 时核验 `root:root 0600`。
   - 安装两个 systemd 单元，执行 `daemon-reload`，**不启用**。
   - 最后打印安装清单的 SHA256，另存到发布记录。
   - 不碰一次性入口的 `/etc/x-reader-la`、`pm80.used`、会话、锁或冷却。
3. **密钥**：先在香港生成 `openssl rand -hex 32`，通过安全渠道交给本机 root，用 `install -m 0600 -o root -g root` 写入 `/etc/x-reader-la-cycle/push.key`。不入仓库，不进日志。
4. **名单与参数**：root 编辑 `cycle.json`，填 `pushUrl`（https，路径固定）和 `authors`：首批 10 位，只取香港自有读者名单之外的关注作者，挑法见「启用参数」一节，用户名和用户 ID 成对写死。参数保持定案：`intervalMs=1800000`（30 分钟一轮）、`maxRequests=30`、`maxPages=3`、`maxAuthorsPerRound=10`。`enabled` 先保持 `false`，等第 11 步。

**开启顺序：先香港收件（5–9），确认收件正常后再开洛杉矶采集（10–13）。**

**香港先开**

5. 写入密钥：`sudo install -m 0600 -o root -g root <密钥文件> /etc/signal-hub/x-reader-la-push.key`，确认 `.env*` 里**没有** `X_READER_LA_PUSH_SECRET`。
6. 为两个槽位安装 drop-in：
   `for u in signal-hub-web signal-hub-web-green; do sudo install -D -m 0644 deploy/systemd/web-x-reader-la.conf /etc/systemd/system/$u.service.d/zz-x-reader-la.conf; done`
7. `sudo systemctl daemon-reload`，按 `docs/web-cutover.md` 的正常切换流程让两个槽位都以新配置启动，旧进程退出。
8. 核验只有 Web 拿到了密钥：
   - `systemctl show <unit> -p LoadCredential` 只有两个 Web 槽位列出 `x-reader-la-push-key`，所有其他 `signal-hub-*` 单元（含自有读者、985、Telegram、行情 worker）为空。
   - `sudo grep -l X_READER_LA_PUSH_SECRET /proc/[0-9]*/environ` 无输出。
   - `sudo grep -c X_READER_LA_INGEST_ENABLED /proc/<自有读者 PID>/environ` 为 0。
9. 健康页出现黄色的「尚未收到」，用错误签名 POST 一次，应得到 401。

**洛杉矶再开**

10. 确认没有一次性入口或其他读者在跑（`pgrep -u xreader-la` 返回 1）。
11. 把 `cycle.json` 改成 `"enabled": true`。
12. `systemctl start x-reader-la-cycle.service` 先跑一轮，用 `journalctl -u x-reader-la-cycle -n 5` 看 `la.cycle.done`。日志只有原因码和计数。
13. 再 `systemctl enable --now x-reader-la-cycle.timer`。

### 恢复（认证挑战、会话不可用、停在原地之后）

1. `systemctl disable --now x-reader-la-cycle.timer`，然后等 `systemctl is-active x-reader-la-cycle.service` 显示 `inactive`。不在一轮进行中改状态。
2. 运维处理会话。核对 bridge 自己的 `cooldown.json` 和本地 `state.json` 里的 `pause`：bridge 冷却未到期就不清本地暂停，两边都到期或已处理才继续。
3. 只清 `pause`，**保留检查点**。root 用 `python3 -I` 读出 `/var/lib/xreader-la/la-cycle/state.json`，把 `pause` 设为 `null`，写临时文件，`chown xreader-la:xreader-la`，`chmod 600`，再原子改名。不要删除整个 `state.json`：那样检查点会回到首轮回看 2 小时。
4. `systemctl start x-reader-la-cycle.service` 跑一轮看日志，正常后再 `systemctl enable --now x-reader-la-cycle.timer`。

## 回退

1. **洛杉矶**：
   - `systemctl disable --now x-reader-la-cycle.timer`，等 `x-reader-la-cycle.service` 显示 `inactive`。
   - 把 `cycle.json` 改成 `enabled=false`。
2. **香港**：
   - 删掉两个槽位的 `zz-x-reader-la.conf`，执行 `sudo systemctl daemon-reload`。
   - 按 `docs/web-cutover.md` **重启或切换两个 Web 槽位**，确认旧进程已退出：只删配置不会改变运行中进程的环境，旧进程仍会收件并可能重建表。
   - 核验：错误签名或任意 POST 得到 **503**，健康页「X 洛杉矶采集」**消失**。
   - 之后才删 `/etc/signal-hub/x-reader-la-push.key`，洛杉矶同时删 `push.key`。
3. **完全移除**：
   - 删除洛杉矶两个单元和 `/usr/local/libexec/x-reader-la-cycle`，执行 `systemctl daemon-reload`。
   - 回退代码：`proxy.ts` 的那一条路径、`/api/x-reader-la/ingest`、`web-x-reader-la.conf`。
   - 确认接口已不存在后，在一个事务里 DROP 三张 `x_reader_la_*` 表。
   - 已入库的推文、观测记录、会话、锁、冷却和 `pm80.used` 全部**保留**。
4. 核验链上推送、香港自有读者和 985 不受影响。

## 模拟测试

两个测试文件都不请求 X，不用会话：
- `src/lib/x-reader-la-cycle.test.mjs`（38 项）：用按 v1 协议吐事件的假 bridge，加同进程的香港 `handleLaIngest`、内存 SQLite 和可注入故障的真实文件存储。
- `src/lib/x-reader-la-route.test.mjs`（3 项）：用临时运行目录、临时 X 采集库和临时凭据目录，调用真实路由 `POST`、真实 `proxy` 和完整 `getSystemHealthSnapshot`。

另有 `scripts/x-reader-la-cycle.test.mjs`：入口在读任何文件前就拒绝参数。

| 场景 | 覆盖 |
| --- | --- |
| 采集 | 正常一轮（预算、窗口、检查点、入库来源、毫秒起点）；严格 ≥900 秒（870 秒、899.999 秒不读）；超时；bridge 未知异常序列（作废、停 1 小时、保留更长冷却）；限流冷却（保留成果、同会话恢复）；doctor 冷却；认证失败与会话不可用（作废、无限期）；部分作者；协议错误；上一轮读取中被杀；24 小时缺口 |
| 落盘 | 短写写满；写 0 字节、磁盘满、fsync 失败（作废、检查点不动、无临时残留）；入队后保存前中断再重启（批次仍在且照常推送，检查点未越过）；推送前已保存（第一次发请求时检查点已持久）；整轮放不下（47+2 批）；恰好填满（47+1 批照常读）；读前已满（48+0 批、满载连续两轮、待推恰好 16 MiB、合计恰好 32 MiB）不跑 doctor 和 bridge 但每轮仍投递最旧批次，差 1 字节照常读；隔离区水位停读并告警；文件存储用量含隔离与临时文件 |
| 推送 | 5xx 和网络错误重试成功（每次换 nonce、正文不变）；3 次失败留队，下轮补送；送完后待推数归零；503 不重试；重复 duplicate 和异文 409；错签与篡改 401 且不开库；时间戳过期、nonce 重放、读体过慢 401；48 小时隔离；无效 UTF-8 400；超大包 413 且不开库；构包拆分 |
| 香港 | 不可用时留队，积压满停读；去重两种顺序（985 或自有读者先到、洛杉矶先到）；冲突归属不改写；备注与标签保留；未关注或停用跳过且不被启用；顶层和嵌套多余字段、嵌套字段值类型错（媒体 kind 为数组或未知值、引用媒体 kind 为数组、引用 relation 非法、证据 sourceEntryId 为对象、requestKind 与 requestedTweetId 不配套、entryType/pinned 类型错、eventType 和 hashtags 类型错）、错节点、计划外作者、窗口外推文、自报名单不一致都 400，开库 0 次；合法媒体和引用只含已验证字段；写入失败回滚 500 |
| 关闭 | 洛杉矶缺省关闭时不读状态、不跑 bridge、不联网；缺密钥与缺配置可区分；样例配置可直接解析；香港 6 种未开状态都 503、开库 0 次；环境变量里的密钥不被使用；真实路由在关闭、错签、坏包时都不建库；真实健康快照在三种未齐全配置下都没有卡片；真实代理只放行精确路径 |

全量回归结果见本分支的 COLLAB 行和交卷说明。

## 第 1 轮修复记录（对应 `pm-84-review-r1.md`）

1. **密钥与回退**：
   - 香港密钥改为两个 Web 槽位的 systemd 凭据，代码不读环境变量。
   - 补了核验无关进程拿不到密钥的步骤。
   - 回退改为：先移除 drop-in、`daemon-reload`、重启或切换 Web，确认 503 和卡片消失，再撤密钥；卸载后 `daemon-reload`。
   - 文档不再承诺 bridge 读不到洛杉矶密钥。
   - 安装器补了 libexec 和 systemd 目录的组写、他写、ACL 检查，以及复用 `cycle.json` 前的类型、所有者、模式、链接、ACL 和严格解析。
2. **收件**：
   - 纯解析与规范化在开库之前。
   - 读完正文后再核时间窗。
   - 对原始字节验签，严格 UTF-8。
   - 嵌套对象只从已验证字段重建。
   - 窗口作者须在自报名单内。
3. **归属**：同一事务核对已有推文的作者，冲突的条目隔离计数。改用只写推文与观测的入口，账号的备注和标签保留。
4. **落盘**：
   - 写满全部字节，文件和目录都 fsync 后才推进检查点。
   - 隔离和临时文件计入磁盘水位，到水位停读并告警。
   - 整轮放不下时整轮作废。
   - 写盘失败时停 1 小时。
5. **调度**：
   - 起点按毫秒保存，严格 ≥900 秒。
   - bridge 报 `error` 或非限流、非预算的暂停时，整轮作废、停 1 小时，保留更长的冷却。
   - 读取前落盘 `inFlight`，被杀后下一轮按中断处理。
   - 恢复单改为先停 timer、等 service 退出。
6. **合并**：已合入 main 4c37695，协作表两边的记录都保留。

另外修复的非阻塞项：
- 样例配置改为可直接解析。
- 「缺密钥」改为单元条件跳过，缺配置时在日志里分项列出。
- 无作者的心跳不再显示绿色。
- 心跳改为在送完积压后发送，待推数会刷新。
- 补了真实代理、完整健康快照、临时库和故障落盘测试。

## 第 2 轮修复记录（对应 `pm-84-review-r2.md`）

1. **满队列停读**：读前判定改为「达到即停」（≥48 批、≥16 MiB、合计 ≥32 MiB、隔离 ≥96 批），达到时不跑 doctor 和 bridge，只投递旧批次；构包后的判定改为「超出才作废」，恰好填满可以入队。原测试实际堆到 49 批，已改为恰好 48 批。
2. **嵌套字段值**：洛杉矶入口在纯解析阶段逐项核值：媒体（含引用推文的媒体）的 kind 枚举和各字段类型、长度、https；引用的关系、来源和版本；证据的 entryType、selection 枚举，tweetId/userId 与推文一致，pinned 布尔，`requestKind=TweetDetail` 才允许 `requestedTweetId`（须等于本推文）和 `sourceEntryId`（字符串 ≤256）；推文的 eventType、hashtags、计数等。任一不符 400，开库 0 次。香港自有读者的协议校验（`x-owned-reader-protocol.ts`）未改。

---

# 附录：PM #78/#80 原方案与一次性实测（保留原文）

以下为 PM #78/#80 的原文。和本期有出入的地方以上文为准：
- 回传与入库已获原则批准。
- 计划拉取不做。
- 收件改为在接口内的同一事务里入库。
- 名单由本机 root 配置。

**A 首次实测已获原则同意，待 Claude 复核。** 由运维在洛杉矶手动执行一次，仅查一个已知公开作者、至多 24 小时的固定窗口，与香港采集错开，只看本机摘要。PM #80 已实现一次性入口和离线安装脚本，尚未安装或实测。回传、入库和 B 常驻补位均未批准。6551、985 和香港自有读者的分工、路由、预算、健康检查与部署策略均保持原样。

### 证据边界

- 来自交接：洛杉矶即 Orca 节点，独立用户 `xreader-la` 的隔离环境曾用第二账号的 UserTweets 探针读到一条公开推文。6551 实时令牌被拒，暂不续费。链上结果已有洛杉矶到香港的签名推送。这里没有核查任一机器的生产状态。
- 仓库基线 `ff0ea38`：`scripts/x-owned-reader-worker.mjs` 调度，`src/lib/x-owned-reader-cycle.ts` 管理路由、暂停、逐作者检查点和写入。`src/lib/x-owned-reader-protocol.ts` 在本机启动 Python，经 stdin 发送 v1 任务，按行验证 stdout。改香港本地路径无法启动洛杉矶进程。
- 本次仅验证模拟事件与已有离线测试。时效、连续轮询、全名单覆盖、重启后会话复用、完整回复、自动切换、跨机回传及生产入库均无实测结论。没有自动切换计划。

### 调用与数据流（拟议，未接线）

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

#### 跨用户边界

1. A 仅由 root/授权运维在 `xreader-la` 身份内触发固定入口，独立用户只可写自己的运行状态。首期无签名推送、无代理凭据交接，不向 `orca` 开放私有目录。
2. 将来确需普通用户触发时，可由运维提供受限 Unix 域套接字，校验对端 UID、消息长度和一次性计划编号。多一个本地服务、权限策略与值守成本。共享目录轮询还需解决权限、链接替换、重复消费和清理，本期不采用。
3. 入口拒绝路径、命令、环境变量、参数列表、任意 URL 和未授权作者。固定解释器与脚本、禁用 shell、环境白名单。只在本机生成含私有路径的正式 v1 stdin。目录 700，库、冷却、锁和暂存 600；不得复制会话或放宽权限。日志仅记录阶段、匿名批次号、枚举原因、计数和下次允许时间，禁止原文、凭据、请求头、响应、异常原文和私有路径。

#### 独立签名路径与香港收件表（仅方案）

已复核 `src/proxy.ts`、`src/app/api/onchain-scan/ingest/route.ts`、`src/lib/onchain-scan-{ingest,types}.ts`。现有 `POST /api/onchain-scan/ingest` 免网页登录，要求独立验签。可复用时间戳预检（±5 分钟）、声明和流式 2 MiB 双限、HMAC-SHA256、恒定时间比较与批次去重思路。现有处理器只认链上快照，会打开链上库，允许跳过坏项及丢弃过期快照。直接投递 X 事件不能获得安全的逐窗口提交语义。

拟沿用同一 HTTPS 主机、端口和出站方向。只在 `src/proxy.ts` 的 `SIGNED_INGEST_PATHS` 增加精确路径 `/api/x-reader-la/ingest`，不得按前缀放行。独立路由只接受 POST，绕过网页登录后必须自行验签。链上 URL、处理器、密钥和数据库均不改。独立路径多一条白名单记录，省去共用 URL 的协议分流和混签风险。

- X 用独立高熵密钥、独立开关及签名域，绑定用途、版本、方法、路径、时间戳与完整原始载荷。未配置即拒绝请求，禁止回落到链上签名。密钥由运维单独分发和轮换，沿用 HTTPS 证书校验，禁止重定向。
- 载荷限于 `kind=x-reader-la`、版本、计划 ID 与摘要、批次 ID、两次 runId 和白名单内的规范化结果及证据。嵌套媒体和引用也逐字段重建。拒绝不在计划内的作者、窗口、私密内容、路径、未知字段或坏项。超限整批停止，保留未完成状态，不能照搬链上截断逻辑。请求体和签名不进日志。
- 香港路由限流、限长、验签、校验结构后，只向独立收件表 `x_reader_la_inbox` 追加不可变批次，唯一键为节点和批次 ID，绑定计划 ID、摘要及接收时间。持久化成功回 `received`，仅代表收到。队列容量或保留期达到上限时停止接收并告警。无需新增 IPC 监听。
- 香港 Node worker 轮询未处理的收件，复验签名、计划在接收和消费时的有效性、当前关注、事件序列、身份及预算。仅该 worker 写业务数据。以计划 ID 防不同批次重复消费，在业务事务内写推文、覆盖与幂等回执，提交后才可报告 `applied`。校验失败记 `rejected`，事务失败不确认，重启按回执恢复。旧批次不得倒推或跨缺口前移检查点。
- 洛杉矶在有效期内按退避策略限次重签并重送同批次同正文，香港校验摘要一致后查回执返回 `received`、`applied` 或 `rejected`。同号异文拒绝。未收到 `applied` 不宣称入库，超时、禁用或拒绝即停，绝不因投递问题重读 X。若未批准新增路径与收件表，则保留 A 本机摘要。

### 一次作业如何判定

1. 默认关闭。启用后先检查同会话的读者进程、实际持锁状态和本机冷却。探针或其他读者在跑、锁被占、状态不明就停。不要凭锁文件存在判断占用，也不删除锁文件。入口串行保护两次任务，正式读取仍靠 Python 非阻塞 `flock` 和获锁后的复检消除竞态。
2. doctor 和 read 使用不同 runId。doctor 为无网络任务，需唯一 `doctor`、`cycle_complete(requests=0)` 和正常退出。协议版本 1、SDK `0.20.1`、`sessionAvailable=true`（Python 聚合计数为一条且活跃）、`coolingDown=false`、`nextRetryAt=null` 才可继续。现有 worker 的 `ok` 没有排除冷却，doctor 也不测试读者进程锁。两次任务之间再次检查；时间到了也要重做检查。
3. read 严守正式 bridge 单轮 **80 次 HTTP、180 秒、请求起点间隔至少 2 秒、每作者合计至多 5 页**。初始化、身份解析、跳转、详情和回复均共享预算。先主帖与引用，再用余量查回复。**A 本次实测额外收紧为一个作者、窗口至多 24 小时**。离线模拟沿用现有读者 48 小时上限。将来若做连续核对，按已确认的独立上界重叠 15 分钟，不跨缺口假定连续。
4. 每个 `tweet` 由 v1 校验作者、ID、时间窗、正文和证据。按 ID 去重，核对 `account_complete.accepted` 与逐作者去重数。逐作者只认一次结束，之后不得再发该作者的推文。显式 `complete=true` 且窗口匹配才产生主帖覆盖候选，回复单列。零条也要有完成证据。仅在正常结束且没有暂停或错误时，部分完成的轮次可保留已完成作者的候选。全部主窗口完成后，仅可选回复耗尽预算不影响主帖。
5. 只有唯一末尾 `cycle_complete` 和正常退出才可提交。超时、中断、跨任务事件、协议错或全局暂停使整批候选失效，包括预算耗尽时尚有必需作者未完成的情况。429 遵守 SDK 锁及冷却文件，等待最长已有期限、reset、Retry-After 和至少 60 秒，禁止清理或缩短暂停。显式认证挑战为 `login_or_access_challenge`，无限暂停并交运维处置。`NoAccountError` 表示无可用会话，不能单凭它断定认证失败。它走通用异常分支，依次发 `paused(network_error_paused)`、`error(library_or_network_error)`、`cycle_complete`，**进程退出码仍为 0**。以暂停事件为准，保留冷却，不推进任何检查点、不换号、不重试。
6. 生产写入只交给香港 Node。复用 `upsertXPipelineRealtimeUpdate` 及 `x_feed.id` 合并，保留首次入库 `inserted_at` 与首采 `first_source`，保留来源观测；沿用 `owned-reader` 分类，另记 LA 批次归属。先写已验证推文，再提交独立 LA 核对记录与连续完整窗口上界。未完成、缺失或写入失败不推进。不得借此推进香港正式覆盖、修改 985 迁移判定或通过 readiness。

### 本次落地与后续授权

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

### 实测操作单 · A 本机一次（PM #80）

**待 Claude 审查本分支，由获准运维在洛杉矶本机的受信任 root 控制台执行。** 审查、制品来源、出网或排班有一项未确认就停。不给 orca 加 sudo 或读目录权限，不让 agent 代跑，不改香港或本机全局网络设置。

入口固定只查 `@elonmusk`（`44196397`）。由 root 在执行前按第 2 步生成计划，读取**批准执行起点前最近两小时**的公开主帖。CLI 和环境不能修改作者、窗口或命令。样本随窗口更新，从本轮通过校验的非回复帖中取最新一条，核对其 ID 解出的时间和 bridge 的秒级发布时间。五页够不到完整窗口或没有主帖均未通过，不扩大预算。

#### 1. 核对发行材料并安装（不访问 X）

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

#### 2. 选定执行时段和出网方式

从已有值班记录核对香港上一轮**实际结束**及下一轮最早启动时间，扣除时钟偏差、延迟、补采和人工任务，挑连续 10 分钟空档，两端均留余量。不要只按默认间隔推算。核对本机 UTC 已同步。香港有异常、限流或挑战，空档不明或无负责人保证此时段独占，都取消。全程不登录、不暂停香港。

确认没有用其他身份或脚本间接调起本机探针的排程，检查私有会话沿用的冷却文件确为同目录 `cooldown.json`，无其他未到期暂停，库为独立账号所有的 0600 常规文件，私有目录 0700。不要重命名、复制或重置原状态。若路径不同或库内存有代理，先停并另行评审。

临近执行时，由 root 在控制台运行下面的命令。输入批准的 **10 分钟执行空档起点**（UTC，精确到秒），命令自动生成截至该起点的前两小时窗口。将打印的起止时间与排班复核。**本次使用直连，`once.json` 不填 `proxy` 字段。** 若无法直连就停，不切换代理，不借用 orca 的通道或凭据，不改全局代理和防火墙。

```bash
(
  set +x
  set -eu
  umask 077
  test "$EUID" = 0
  cd /etc/x-reader-la
  /usr/bin/python3.12 -ISB -c '
import json
from datetime import datetime, timedelta
fmt = "%Y-%m-%dT%H:%M:%SZ"
start = datetime.strptime(input("UTC start YYYY-MM-DDTHH:MM:SSZ ").strip(), fmt)
data = {"startUtc": start.strftime(fmt), "throughAt": start.strftime(fmt),
        "fromAt": (start - timedelta(hours=2)).strftime(fmt)}
with open("once.json", "x") as file:
    json.dump(data, file)
print("UTC window", data["fromAt"], data["throughAt"])
'
)
```

固定目录 0700，配置 root:root 0600。本次配置只含 `startUtc`、`fromAt`、`throughAt`。入口要求 UTC 窗口长度大于零且不超过 24 小时，窗口上界不晚于 `startUtc`，执行时刻不早于 `startUtc`。`startUtc` 或窗口上界距当前超过 6 小时均拒绝，防止只改执行时刻重用旧窗口。实际执行仍限批准的 10 分钟空档，登记前复核有效期和剩余时间。

调用前用 `env -i` 清空环境，本次入口不设置代理变量。入口还会以独立用户只读检查账号表，拒绝非空 proxy。doctor 无网络，不能证明出口可用。

#### 3. 开始时复核并执行一次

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

#### 4. 判定与停止

下例的 ID、时间、长度和次数均为示意，实际 ID 和时间取自本轮窗口。长度按 Unicode 码点计。成功仅表示本轮未收到暂停事件，不能据此断言下轮额度、回复覆盖或长期稳定性。

```text
DOCTOR_OK requests=0 coolingDown=false
READ_OK author=@elonmusk tweetId=<本轮主帖ID> createdAt=<本轮UTC发布时间> textLength=42 requests=3 coolingDown=false
ENTRY_EXIT=0
```

三行齐全且匹配才通过。要求 v1 逐条合法、主窗口完整、至少一条该作者的窗口内主帖且 ID 时间匹配、去重数一致、唯一终止事件、正常退出、无暂停或错误。0 条、仅回复、身份异常、超时、暂停或任一 STOP 均失败。仅上报安全摘要。429 等到 SDK 和本地冷却的最晚期限，认证挑战按无限暂停交给运维；无可用会话不等于认证失败。任何失败都不自动重试、不切号、不补跑、不删除名额。

确认前可直接取消。运行时按一次 Ctrl+C，等待退出。bridge 独立进程组，入口收到中断或超过阶段时限（含 5 秒收尾余量）先发整组 SIGTERM，2 秒未退出再发 SIGKILL 并回收后代。中断可能没有终止事件，SDK 队列锁可能留到自然到期，未知冷却不能当作可重试。退出后由 root 用 `pgrep -u xreader-la >/dev/null` 核查，只有退出码 1 表示无进程。异常、残留或清理失败交运维隔离，禁止另起读取。

#### 5. 回滚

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
