# 香港与洛杉矶 X 采集互相顶班（PM #98）

**状态**：主人 2026-12-22 批准按方案第 2 版写代码。本文件对应分支 `claude/x-mutual-backup`，只有代码和模拟测试；**没有上线、没有安装、没有演练**。两边开关默认关闭，关闭时行为与 main 一致（唯一可见差别见「开关」）。

## 一句话

平时两边各读各的。香港停采约 45 分钟（或因登录、403 无限期停采），洛杉矶在下一轮接手香港的作者，先低用量再加到每轮 40 位、80 次请求；洛杉矶停采约 95 分钟，香港把洛杉矶的作者并入自己的轮换。停采的一边连续成功 2 轮后交还。

## 洛杉矶顶香港

**怎么知道**：洛杉矶每轮开始前向香港 `POST /api/x-reader-la/takeover` 发一次签名查询（`src/lib/x-reader-la-push.ts`）。洛杉矶主动出站，不开端口、不改防火墙。香港只回答「需要 / 不需要」和原因类别（`no_success`、`stopped`、`drill`、`none`），不能下发作者或指令。

- 查询：沿用推送的 HMAC 密钥，但签名域不同（推送签名不能拿来当查询用），时间戳 ±5 分钟，nonce 与推送共用香港的防重放表。
- 回答：同一密钥对回答正文签名，并绑定本次查询的 nonce；正文里还有 `queryId`、`node`、`answeredAt`（洛杉矶要求与本机时钟相差 ≤5 分钟）。伪造、改写、拿旧回答重放或过期都会被识破。
- 查询失败、超时（10 秒）、非 200、签名或字段不对：本轮按「不需要」处理，照常读自己的作者。香港整台连不上时同样如此，推文留在本机队列，恢复后补送。

**香港什么时候说「需要」**（`src/lib/x-mutual-backup.ts`）：

| 情况 | 回答 |
| --- | --- |
| 自有读者因登录挑战、403、会话不可用等**无限期**停采 | 立即需要（`stopped`） |
| 45 分钟没有成功的一轮（成功 = 本轮跑完，含只是用完预算或时限） | 需要（`no_success`） |
| 上次成功以来只有限流 | 多给一个调度间隔（现在 30 分钟），也就是一轮限流不会触发，连续限流到 75 分钟才触发 |
| worker 没在跑（一个间隔加 15 分钟没有任何一轮） | 不给限流宽限，45 分钟触发 |
| 已经需要之后 | 连续成功 2 轮才改回「不需要」。只成功 1 轮又失败，重新数 |
| 「未完成」的一轮一位作者都没读完（0/N） | 不算成功 |

判定状态存在 X 采集库的 `x_mutual_backup_state` 表，worker 每轮结束时写，Web 回答时读，进程重启或部署都不丢。worker 长时间没跑之后的第一轮成功，会补记一次「需要」，再等一轮才交还。

- **开始时间**固定为「最近一次成功 + 45 分钟」，不随限流宽限、worker 停摆变化；之后转成 403 也沿用它。通知按开始时间去重，所以故障持续期间不会出现「已恢复」或第二次「开始」。
- **本表记录过期时以 main 的表为准**：自有读者自己的记录（`x_owned_reader_state` 每位作者最近一次读完的时间、`x_owned_reader_control` 的停采状态）开关关闭时也照常更新。
  - 还没有本表记录（刚打开开关、worker 还没跑完一轮）：启动前已经 403 停采 → 需要；最近一次成功超过 45 分钟 → 需要；否则不需要。
  - 本表最后一轮之后，香港又成功读了超过一个间隔加 15 分钟（开关关过）：旧的「需要」和计数作废，按 main 的记录判断。worker 下一轮从 main 的记录重锚（只取本轮开始前的记录）。
  - 正在跑的那一轮里读完的作者不会触发作废，所以香港恢复后仍要连续成功 2 轮才交还。

**备用名单**：只写在洛杉矶 root 持有的 `/etc/x-reader-la-cycle/cycle.json` 的 `backup` 里，用户名和用户 ID 成对写死。与洛杉矶自己的 10 位不能重叠，最多 60 位，重点作者最多 10 位且必须在名单里，否则配置无效。香港收件仍只给**已关注且启用**的作者入库（现状如此，没有改）。

**加量与退回**（`src/lib/x-reader-la-backup.ts`）：

| 阶段 | 读谁 | 每轮上限 |
| --- | --- | --- |
| 1（刚开始，或限流、异常之后） | 先 10 位重点作者，再自己的作者 | 40 次请求，最多 40 位（现在约 20 位） |
| 2（第 1 阶段一轮正常之后） | 重点作者在前，其余按检查点从旧到新；6 小时内读到过新帖的每轮读，其余隔一轮读，没读过的先读 | 40 位、80 次请求 |

- 限流：照旧停到 bridge 给的到期时间，之后从第 1 阶段重新开始。
- 403、登录挑战：照旧整轮作废、无限期停，不重试、不清冷却。之后的查询会告诉香港「洛杉矶已停」。
- bridge 的 80 次、180 秒、每次至少间隔 2 秒的硬限制没有改；洛杉矶仍是每 30 分钟一轮，15 分钟硬下限不变。
- 顶班作者的读取窗口从上次上界减 15 分钟开始，但不早于本次顶班开始前 2 小时、不超过 24 小时；更早的缺口由香港恢复后的 48 小时回补负责。
- 交还：香港明确回答「不需要」就结束。查询失败只影响当轮，阶段保留，下次收到「需要」直接回到原阶段；超过 2 小时没再收到「需要」才作废。

**香港入库**：批次格式完全没变，只是状态里的 `authors` 多列了本轮读到的香港作者，所以旧版香港也照收。推文按 ID 去重，来源仍记为 `owned-reader-la`。

- 不影响香港的检查点、覆盖和 readiness：洛杉矶推文从来不写 `x_owned_reader_state`。
- 不影响活跃度分档：开关打开时，分档统计不算「只有洛杉矶读到」的帖子（`xOwnedReaderCheckRounds` 的 `excludeLaOnly`）。香港恢复后自己读到同一条，就照常计入。
- 香港恢复后的 48 小时回补照旧。

## 香港顶洛杉矶

worker 每轮开始时判定（`decideHkCoversLa`）。下面任一情况成立就开始：

- 超过 95 分钟没收到洛杉矶的状态；
- 洛杉矶状态里自报无限期停采；
- 洛杉矶 95 分钟没有成功的一轮。

成败以每轮的心跳为准：批次里带的是上一轮的原因，不算数。

- **读谁**：洛杉矶最新自报名单里，不属于香港自有读者、且在香港已关注并启用的作者。名单来自洛杉矶自报，但香港只读自己本来就关注的人。
- **怎么排**：任务里标 `purpose: "cover"`。bridge 把它们放在最后一段执行：香港主帖、985 对账、香港回复、985 临时接管、不可用重试都跑完之后，只用剩下的请求预算。和香港作者用同一套活跃度分档。
- **读多少**：只读主帖，每人最多 2 页，不读回复。窗口从洛杉矶最后正常的时刻往前 2 小时开始（最远不早于开始顶班前 4 小时），不用 48 小时的首轮回看；之后从上次上界减 15 分钟接着读。
- **不会让香港被判暂停**：这些作者不计入 bridge 的「必须读完的自有作者」。香港自己的作者都读完后，即使在洛杉矶作者上用完 80 次，也只是正常结束，不写暂停。没读完的洛杉矶作者顺延下一轮。
- **实测**（真实 bridge 核心、模拟 X，`src/lib/x-mutual-backup-bridge.test.mjs`）：香港 29 位作者加 1 位 985 对账，常规一轮用 60 次，剩 20 次。10 位洛杉矶作者（都要先查一次用户 ID，其中 2 位要翻 2 页）：
  - 第 1 轮用 20 次，读完 9 位；
  - 第 2 轮用 13 次，10 位全部读完。
  - 香港连续多轮自己用满 80 次或 40 位时，洛杉矶作者顺延到有余量的轮次。这是「不挤掉香港」的取舍，已接受。
- **上限**：一轮总共不超过 40 位作者，请求预算仍是 80 次。洛杉矶作者只用香港作者、985 对账、985 临时接管和重试之后剩下的名额。
- **不与 985 对账重复**：顶班期间，985 对账不抽正在由香港顶班的洛杉矶作者（bridge 对同一作者出现两次的任务整轮拒收）。
- **写入**：只写推文和观测，作者的备注、标签、名称不动。检查点写在 `x_owned_reader_state`，与 985 临时接管共用同一行。
- **覆盖页**：这些作者的路由仍是 `monitor985`，`temporaryCollector=owned-reader`。readiness 只统计香港自有读者。
- **交还**：洛杉矶连续成功 2 轮（看它推来的心跳）。
- **开关关过时不误判**：观察记录只在开关打开时写。「洛杉矶 95 分钟没有成功」只在观察记录跟得上收到的状态时才判断（允许 2 分钟乱序），否则只看「95 分钟没状态」和「自报停采」。95 分钟以上没观察过，旧观察作废、从下一条状态重新数。顶班记录 95 分钟以上没被 worker 刷新、而洛杉矶现在没停，就直接交还。

**和 985 断线同时发生**：985 临时接管照常，每轮最多 4 位、12 次请求，排在回复之后。正在由香港顶班的洛杉矶作者不再排进 985 接管，同一轮里不会重复读一个作者。洛杉矶作者排在 985 接管之后，只用剩余预算。如果香港自己也停了，两种顶班都不会发生，只剩 985。

**两边都停**：香港需要顶班（演练不算），同时洛杉矶也停了，就判定为两边都停。洛杉矶停了的依据：最近的查询里自报停采；如果 95 分钟内没有查询，就看它的状态是否停了。两边都停时健康页标红，推送一次通知，不会自动换号。

## 通知、健康页、开关

- **通知**：写进香港现有的运维推送队列（`ops-watchdog.sqlite`，由 Web Push worker 投递），与 12-11 关掉的看门狗弹窗不是一回事。事件 ID 固定为 `ops:xmb:<类型>:<本次顶班开始时间>`，推送队列按 ID 去重，另有已发标记，所以每段顶班只推一次。
  - 开始顶班：洛杉矶顶香港由 Web 在回答时发，香港顶洛杉矶由 worker 发。
  - 结束顶班：同上，只在推送过开始时才发。香港持续需要期间，原因变化（限流转 403、演练转真实）沿用同一段，不发结束。
  - 香港开始顶洛杉矶的通知写失败时，worker 下一轮重试（有已发标记，只发一次）。
  - 两边都停：Web 和 worker 谁先发现谁发。
- **健康页**：只在开关打开时多一项「X 互相顶班」，显示谁在替谁、洛杉矶在第几阶段、两边都停、演练状态，以及演练时间太远或格式不对。洛杉矶替香港时，「X 洛杉矶采集」项不再把香港作者算作名单重叠。

| 端 | 开关 | 默认 | 关闭时 |
| --- | --- | --- | --- |
| 香港 | `.env.local` 的 `X_MUTUAL_BACKUP_ENABLED=true`（Web 和自有读者 worker 都读，改后要重启这两类进程），还要求洛杉矶收件已开 | 关 | 查询接口回 503、不读正文、不开库；worker 不写新表、不并入洛杉矶作者；分档、覆盖、健康页与 main 一致 |
| 洛杉矶 | `cycle.json` 的 `backup.enabled=true` | 关（样例为 false，没有 `backup` 段也等于关） | 不发查询，任务、状态文件和日志与 main 一致 |

开关关闭时唯一可见的差别：`/api/x-reader-la/takeover` 这一条路径不再要求网页登录，没开开关时回 503（main 上同一路径是要登录的 401）。

**演练**：香港 `.env.local` 设 `X_MUTUAL_BACKUP_DRILL_UNTIL=<UTC 时间，如 2026-12-23T08:00:00Z>`，再重启两个 Web 槽位。

- 到期前对查询回答「需要」（原因 `drill`），香港照常采集。
- 到期时间必须在**第一次看到它时**的 6 小时以内（香港收到第一条查询时记下）。误设成明天这种，一直无效，不会等到剩 6 小时时自动生效；格式不对也不生效。两种情况健康页都会提示。
- 到期自动失效，不用回来关。

## 版本混用

批次格式没变，查询是新增的独立路径，所以任意组合都能工作：

| 香港 | 洛杉矶 | 行为 |
| --- | --- | --- |
| 新（开关关） | 旧 | 与现在完全一样 |
| 新（开关开） | 旧 | 洛杉矶不查询，香港永远不说「需要」；香港顶洛杉矶照常（只看状态）；健康页提示「洛杉矶尚未查询」 |
| 旧，或新但开关关 | 新（backup 开） | 查询得到 401 或 503，按「不需要」处理，只读自己的作者；推送照常 |
| 回滚香港代码，洛杉矶仍在顶班 | 新 | 已排队的顶班批次照常入库（格式没变）；之后的查询失败，洛杉矶退回只读自己的作者 |

---

# 执行单

每一段都是独立的，做完一段核对通过再做下一段。

- **A–C 段**：主人批准上线后才做。
- **D 段**：主人批准演练后才做。
- **E 段**：演练通过后才做。

洛杉矶的命令都在**受信任的 root 控制台**执行。agent 不代跑，也不提权。

## A. 香港发布代码（两边开关都保持关闭）

1. 按正常发布流程合入 main，香港自动部署。不改 `.env.local`。
2. 核对（香港，只读）：
   - 未登录 `curl -s -o /dev/null -w '%{http_code}' -X POST https://<站点>/api/x-reader-la/takeover` 得到 `503`。
   - 健康页没有「X 互相顶班」。
   - `journalctl -u signal-hub-x-owned-reader -n 3 -o cat` 的轮次日志没有 `laCover*` 字段，`attempted`、`requests` 与发布前同量级。
   - 「X 洛杉矶采集」照常刷新。

## B. 香港打开开关（洛杉矶还是旧版，不受影响）

1. `cp -a /home/ubuntu/signal-hub/.env.local /home/ubuntu/signal-hub/.env.local.bak-before-pm98`，然后在 `.env.local` 加一行 `X_MUTUAL_BACKUP_ENABLED=true`。
2. `sudo systemctl restart signal-hub-x-owned-reader`。按 `docs/web-cutover.md` 正常切换，让两个 Web 槽位都带新环境启动。
3. 核对：
   - 同一条 curl 改为得到 `401`（缺签名）。
   - 健康页出现「X 互相顶班」，内容是「两边正常」或「洛杉矶尚未查询」。
   - 下一轮之后，`x_mutual_backup_state` 里有 `hk` 一行。
   - 自有读者的 `attempted`、`requests` 和健康项不变。

## C. 洛杉矶升级（root 控制台，逐段执行）

现有安装器拒绝覆盖已有制品和单元，所以先把旧的挪到带日期的备份目录，再装新的。

- 会话、锁、冷却、`state.json`（检查点、暂停）、`outbox/`、`quarantine/` 都在 `/var/lib/xreader-la` 下，整个过程**不碰**。
- `cycle.json` 和 `push.key` 原地保留，安装器只核验。

**C0 发行材料**：由可信发布方从审定提交制作 `/root/x-reader-la-cycle-release`，做法同 PM #85。

- 文件清单比上次多一个 `src/lib/x-reader-la-backup.ts`。
- 核对独立记录的清单哈希后再继续。

**C1 停下 timer，等当前一轮结束**

```bash
systemctl disable --now x-reader-la-cycle.timer
while [ "$(systemctl is-active x-reader-la-cycle.service)" = active ] || [ "$(systemctl is-active x-reader-la-cycle.service)" = activating ]; do sleep 5; done
systemctl is-active x-reader-la-cycle.service   # 应为 inactive 或 failed
```

**C2 备份旧制品、单元和配置（不动 /var/lib/xreader-la）**

```bash
B=/root/x-reader-la-backup-$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 0700 -o root -g root "$B"
cp -a /etc/x-reader-la-cycle/cycle.json "$B/cycle.json"
mv /usr/local/libexec/x-reader-la-cycle "$B/libexec"
mv /etc/systemd/system/x-reader-la-cycle.service /etc/systemd/system/x-reader-la-cycle.timer "$B/"
systemctl daemon-reload
sha256sum /var/lib/xreader-la/la-cycle/state.json > "$B/state.sha256"   # 只记哈希，不打印内容
ls /var/lib/xreader-la/la-cycle/outbox | wc -l > "$B/outbox.count"
echo "$B"   # 记下备份目录
```

**C3 安装新版本**（与首次安装相同的命令）

```bash
cd /root/x-reader-la-cycle-release
env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C /bin/bash ./scripts/install-x-reader-la-cycle.sh
```

- 应打印 `cycle.json enabled=true authors=10 backup=off backupAuthors=0 priority=0`，以及新的清单 SHA256。把 SHA256 另存到发布记录。
- 任一核验失败，安装器就停止，什么都不启用。这时直接按 F2 恢复。

**C4 核对旧数据没动，先跑一轮（顶班仍关）**

```bash
B=/root/x-reader-la-backup-<C2 打印的时间>   # 新开控制台时重新设一次
sha256sum -c "$B/state.sha256"        # 应为 OK
ls /var/lib/xreader-la/la-cycle/outbox | wc -l; cat "$B/outbox.count"
systemctl start x-reader-la-cycle.service
journalctl -u x-reader-la-cycle -n 3 -o cat   # la.cycle.done，没有 backup 字段，status 与升级前一致
systemctl enable --now x-reader-la-cycle.timer
```

**C5 写入备用名单（仍保持 `backup.enabled=false`）**

1. 在香港（ubuntu，当前发布目录，只读）导出：

   ```bash
   node --experimental-strip-types --experimental-transform-types scripts/export-x-mutual-backup-authors.mjs > /tmp/xmb-backup.json
   ```

   - stderr 会列出被排除的作者（未关注或停用、没有用户 ID）和数量。12-22 实查：42 位都有用户 ID，其中 4 位未关注或已停用，会被排除。
   - 10 位重点作者都在名单里。
   - 不会包含 jason60704294、labubu_trader：它们不在香港名单里，主人也还没定。
2. 用安全渠道把 `/tmp/xmb-backup.json` 交给洛杉矶 root。内容不是密钥，但要保证没被改。然后在香港删掉这个文件。
3. 洛杉矶 root：先停 timer 等 service 退出（同 C1），再合并进 `cycle.json` 并用制品自带的解析器核验。新开的终端要先重新设 `B`（C2 打印的目录），下面第一行会检查：

   ```bash
   [[ -n "$B" && -d "$B" ]] || { echo "先设 B=/root/x-reader-la-backup-<C2 打印的时间>"; false; }
   cp -a /etc/x-reader-la-cycle/cycle.json "$B/cycle.before-backup.json"
   python3 -I - /root/xmb-backup.json <<'PY'
   import json, os, sys
   path = "/etc/x-reader-la-cycle/cycle.json"
   cfg = json.load(open(path))
   backup = json.load(open(sys.argv[1]))
   backup["enabled"] = False
   cfg["backup"] = backup
   tmp = path + ".tmp"
   with open(tmp, "w") as f:
       json.dump(cfg, f, ensure_ascii=False, indent=2); f.write("\n"); f.flush(); os.fsync(f.fileno())
   os.chown(tmp, 0, __import__("grp").getgrnam("xreader-la").gr_gid); os.chmod(tmp, 0o640)
   os.replace(tmp, path)
   PY
   /usr/local/libexec/x-reader-la-cycle/node --experimental-strip-types --experimental-transform-types --input-type=module -e '
   import { readFileSync } from "node:fs";
   import { parseLaCycleConfig } from "/usr/local/libexec/x-reader-la-cycle/src/lib/x-reader-la-cycle.ts";
   const c = parseLaCycleConfig(JSON.parse(readFileSync("/etc/x-reader-la-cycle/cycle.json", "utf8")));
   console.log(`enabled=${c.enabled} authors=${c.authors.length} backup=${c.backup?.enabled} backupAuthors=${c.backup?.authors.length} priority=${c.backup?.priority.length}`);'
   stat -c '%U:%G %a %h' /etc/x-reader-la-cycle/cycle.json   # root:xreader-la 640 1
   systemctl enable --now x-reader-la-cycle.timer
   ```

   - 解析失败（名单与自己的作者重叠、重点作者不在名单里、超过上限等）会报 `configuration_invalid`。这时用 `$B/cycle.before-backup.json` 原样放回。

## D. 演练（需主人另行批准；不用真的停香港）

1. 香港：`.env.local` 加 `X_MUTUAL_BACKUP_DRILL_UNTIL=<现在 + 2 小时的 UTC 时间>`，按 `docs/web-cutover.md` 切换两个 Web 槽位。健康页显示「演练：洛杉矶正在替香港」。
2. 洛杉矶 root：停 timer 等 service 退出，把 `cycle.json` 的 `backup.enabled` 改成 `true`（同 C5 的原子写法），再 `systemctl enable --now x-reader-la-cycle.timer`。
3. 观察洛杉矶 `journalctl -u x-reader-la-cycle -o cat` 的 `la.cycle.done`：
   - 日志的 `backup` 字段：`query`、`reason`、`cover`、`level`、`authors`（本轮读了几位香港作者）、`started`、`ended`。没开顶班时日志没有这个字段，与 main 一致。
   - 第 1 轮：`backup.query=needed reason=drill level=1`，请求 ≤40。
   - 第 2 轮：`level=2`，请求 ≤80，作者 ≤40。
   - 限流时看到 `rate_limited` 并退回第 1 阶段。
   - 遇到 403 或登录挑战就立即停，按 F1 关掉顶班，再按 `docs/x-reader-la-design.md` 的恢复步骤处理。
4. 香港核对：
   - 健康页显示第几阶段。
   - 收到一次「X 顶班演练：洛杉矶开始替香港采集」。
   - 香港自有读者的轮次、分档、readiness 不变。
   - 香港作者在信息流里没有重复（按推文 ID 合并）。
5. 到期后，下一次查询得到 `not_needed`，洛杉矶回到每轮 30 次，收到一次「X 顶班演练结束」。之后删掉 `X_MUTUAL_BACKUP_DRILL_UNTIL` 那一行，下次切换 Web 时生效。不删也已经失效。
6. 演练结论要写清：洛杉矶账号在 80 次请求下有没有被限流。这是方案里唯一没有实测过的前提。

## E. 正式打开

演练通过、主人点头后执行。

- 香港：`X_MUTUAL_BACKUP_ENABLED=true` 保持不变，确认已删掉演练变量。
- 洛杉矶：`backup.enabled=true` 保持不变。

## F. 回滚

**F1 只关功能，不换代码**（最快，任意顺序）：

- 洛杉矶：停 timer 等 service 退出，把 `backup.enabled` 改成 `false`，再启 timer。下一轮就不再查询。
- 香港：删掉 `X_MUTUAL_BACKUP_ENABLED`（或改成 `false`），重启 `signal-hub-x-owned-reader`，再切换两个 Web 槽位。之后的行为与 main 一致。
- `x_mutual_backup_state` 表留着无害：以后再打开开关时，过期的记录会按 main 的记录作废（见上文），不会误报。要删就在 worker 和 Web 都已重启后执行 `DROP TABLE x_mutual_backup_state`。
- 已入库的推文不删。

**F2 洛杉矶换回旧制品**（`$B` 为 C2 记下的目录）：

```bash
[[ -n "$B" && -d "$B/libexec" ]] || { echo "先设 B=/root/x-reader-la-backup-<C2 打印的时间>"; false; }
systemctl disable --now x-reader-la-cycle.timer   # 并等 service inactive（同 C1）。C3 中途失败、unit 还没装上时这一句报错可忽略
cp -a "$B/cycle.json" /etc/x-reader-la-cycle/cycle.json   # 旧解析器不认 backup 段，必须先恢复旧配置
rm -rf /usr/local/libexec/x-reader-la-cycle
mv "$B/libexec" /usr/local/libexec/x-reader-la-cycle
cp -a "$B/x-reader-la-cycle.service" "$B/x-reader-la-cycle.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl start x-reader-la-cycle.service && journalctl -u x-reader-la-cycle -n 3 -o cat
systemctl enable --now x-reader-la-cycle.timer
```

- `state.json` 里可能多出 `backup` 键，旧版会原样保留，不影响读取。
- 检查点、队列、隔离区、会话都没动。
- 顶班期间排队的批次格式没变，旧版照常推送。

**F3 香港换回旧代码**：按正常发布流程回滚。

- 洛杉矶的查询会收到 401，自动退回只读自己的作者。
- 已排队的顶班批次旧版香港照收。

## 测试

全部离线。用的是按 v1 协议吐事件的假 bridge、同进程的香港接口、内存或临时 SQLite，以及模拟时钟。香港顶洛杉矶的排序、预算和去重另用真实 bridge 核心来测（见第一项）。

- `src/lib/x-mutual-backup-bridge.test.mjs`（4 项）：真实的香港自有读者轮次，加真实的 Python bridge 核心（`validate_task`、`scan_cycle`、`RequestGate` 计数与 80 次预算、bridge 的暂停规则）。只有 X 的回应是模拟的（`scripts/x-mutual-backup-bridge-sim.test.py`）。
  - 洛杉矶作者排在最后、只读主帖、每人最多 2 页；常规剩约 20 次时两轮读完 10 位（打印实测次数）。
  - 香港用满预算时不判暂停，洛杉矶作者顺延。
  - `X_985_AUDIT_ENABLED=true` 时不与 985 对账重复，真实 `validate_task` 通过；对账照常抽其他 985 作者。
- `scripts/x-owned-reader-bridge.test.py` 新增 4 项：
  - `cover` 段在回复、接管、重试之后，只读主帖、最多 2 页；
  - `cover` 不计入必须读完的作者；
  - 接受 `cover`，同一作者出现两次仍拒收；
  - 真实 `bridge.run`（需要 twscrape 0.20.1 环境）在 `cover` 段用完预算不发暂停。

- `src/lib/x-mutual-backup-la.test.mjs`（18 项）：
  - 开关关闭时与 main 一致；配置校验。
  - 开始、加量、40 位上限、两轮内覆盖全部 52 位，交还（成功 1 轮不交还）。
  - 限流退回；403 停（不重试、不清冷却）、上报停采、两边都停只通知一次。
  - 抖动：查询失败一轮保留阶段，2 小时后作废。
  - 回答被伪造、改写、重放、过期、超时、网络失败。
  - 香港收查询：关闭时 503 且不开库；错签、推送签名冒充、重放、过期、错节点、坏正文。
  - 演练：生效、到期、太远。
  - 新旧版本混用；文件存储重启；查询地址推导；回答与查询绑定。
  - 复审第 1 轮补充 5 项：
    - 洛杉矶 403 后不再报告顶班，健康页只说两边都停；
    - 故障持续期间不误发「已恢复」、不重复「开始」；
    - 第 1 档 40 位硬上限；
    - 查询回应流式限长；
    - `la.cycle.done` 的 `backup` 字段，关闭时与 main 一致。
- `src/lib/x-mutual-backup-hk.test.mjs`（21 项）：
  - 轮次分类；短暂限流、持续限流、其他失败、403、worker 不跑。
  - 交还与抖动；SQLite 重启。
  - 开关关闭时与 main 一致。
  - 香港顶洛杉矶：开始、只取已关注且启用的作者、只写推文、覆盖与 readiness、交还（只看心跳）；自报停采；40 位上限不挤掉香港作者。
  - 985 同时断线时不重复。
  - 活跃度分档排除只有洛杉矶读到的帖子。
  - 两边都停与健康页；真实轮次 403 记成需要。
  - 复审第 1 轮补充 8 项：
    - 开关关 4 小时再开不误报（两种情况）；
    - 没有首轮记录时按 main 的记录回答；
    - 开始时间稳定；
    - 0/N 不算成功；
    - 开始通知失败后重试；
    - 演练按第一次看到时判定；
    - worker 只取本轮开始前的证据。
- `scripts/export-x-mutual-backup-authors.test.mjs`：只读导出、排除原因、洛杉矶解析器直接接受导出结果。

没有验证的部分见交卷报告。
