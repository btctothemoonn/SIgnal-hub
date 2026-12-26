# 翻译健康与失败退避

翻译默认使用 MiniMax-M3（`src/lib/translate.ts`）。X（985 补译、6551 异步翻译）和 Telegram 共用同一套逻辑与 `translation-cooldown.sqlite`。

## Google AI Studio 免费层

在 VPS 的 `.env.local` 中配置 `ALPHA_SUMMARY_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`、`ALPHA_SUMMARY_MODEL=gemini-3.5-flash-lite`、`ALPHA_SUMMARY_API_KEY` 和 `AI_TRANSLATION_PROVIDER=gemini`。请使用 AI Studio 中显示为 Free Tier 的项目。Google 可能使用免费层输入和输出改进产品。

未开启分流时，X 和 Telegram 翻译使用 `gemini-3.1-flash-lite`，失败事件为 `gemini_translation_failure`。首页总结和每日简报使用配置的 Gemini 模型，新闻币种识别使用 `gemini-3.5-flash-lite`。这些请求在额度耗尽时不转给其他提供商。修改后重启运行中的 monitor985、x-pipeline、telegram、alpha-summary、daily-brief 和 web，或随正式发布生效。

### 按任务分配模型

设置 `GOOGLE_AI_FREE_ROUTING=true` 开启分流。该开关只用于上面的 Google 地址和免费项目。它不改变 Google 项目的计费设置。关闭开关并重启相应服务可恢复原分配。

| 任务 | 模型 | 本地每分钟请求 | 每分钟输入 token | 每日请求 |
| --- | --- | ---: | ---: | ---: |
| X、Telegram 翻译（主） | gemini-3.1-flash-lite | 12 | 240,000 | 480（与新闻识别共用，翻译需给新闻留份额） |
| X 翻译兜底 1 / Telegram 兜底 2（默认关闭） | gemma-4-31b-it | 24 | 15,000 | 13,800 |
| Telegram 翻译兜底 1 / X 兜底 2（默认关闭） | gemma-4-26b-a4b-it | 24 | 15,000 | 13,800 |
| 新闻币种识别 | gemini-3.1-flash-lite | 12 | 240,000 | 480（见下方保底份额） |
| 首页总结备用 | gemini-3.1-flash-lite | 12 | 200,000 | 40（含在上面的 480 内，见「首页总结备用模型」） |
| 首页总结、简报备用 | gemini-3.5-flash-lite | 12 | 240,000 | 480 |
| 每日简报 | gemini-3.8-flash | 4 | 240,000 | 18 |

**Gemma 兜底默认关闭**（2026-12-26 起）。2026-12-19～12-25 两个 Gemma 共 366 次调用只成功 6 次，失败是 Google 返回 503、超过 15 秒超时和译文不可用。它还会盖掉主模型的失败原因：主模型译文不可用时本应按文本退避，接着 Gemma 返回 503 或暂停，就不退避了，主模型每 5 分钟又被同一条文本调用一次。关闭后翻译只用 3.1 Flash-Lite，失败原因由它决定：译文不可用、截断或超时按文本退避，503 和限流暂停模型，份额用完等到太平洋零点，不转付费模型。要恢复，在 `.env.local` 设 `GOOGLE_AI_GEMMA_FALLBACK=true` 并重启 monitor985、x-pipeline、x-owned-reader、telegram 和 web；下文提到的 Gemma 行为仅在开启后适用。

同一服务器的各进程通过运行目录的 `google-free.sqlite` 按模型错开请求。仅统计启用后经过本应用的调用，无法统计其他客户端。请求前按字符估算输入 token：ASCII 每 3 个字符算 1 个，其它字符（中日韩、表情等）每个算 1 个，比实际略高；成功后按服务商返回的输入 token 修正。本分钟 token 或请求数不够时，在调用方的排队上限内等窗口空出；放不下就立即按容量跳过（翻译转下一个兜底模型），不暂停模型、不记单条文本退避。排队上限：翻译为本次请求超时的一半且不超过 12 秒（Gemma 7.5 秒），新闻识别 8 秒，其它普通请求 12 秒，首页总结和简报 65 秒；任何调用的排队总时长都不超过 65 秒。排队前或排队中调用方中止，同样算容量跳过。只有单次请求本身超过该模型每分钟上限时才本地拒发。每日按美国太平洋时间零点重置。Google 的实际限额以项目控制台为准。

**新闻识别保底份额**：3.1 Flash-Lite 每天 480 次由新闻识别和翻译共用。翻译调用会给新闻识别留 `GOOGLE_AI_NEWS_RESERVE` 次（默认 60），按当天剩余时间折算：中午还留 30 次，越接近太平洋零点留得越少，但至少留 5 次（不超过配置值），其余在零点前放给翻译。新闻识别本身不受这条限制。默认 60 次依据 2026-12-13～12-20 香港新闻库：每天需识别的新闻 9–29 条，取峰值约 2 倍容纳失败重试。翻译份额用完后停到太平洋零点（开启 Gemma 时转 Gemma），日志 `gemini_translation_skip`（reason=`reserved`）。

**暂停与日志**：5xx、404、每分钟 429、网络错误和超时会暂停该模型：至少 1 分钟，连续失败逐次翻倍，最长 `GOOGLE_AI_PAUSE_CAP_MS`（默认 600000，即 10 分钟），Retry-After 也受这个上限约束；成功一次后重新计数。按天额度的 429 不受上限，停到太平洋零点。每次置为暂停写一行 `google_free.paused`（model、reason、until），不含密钥和提示词。翻译跳过暂停模型时每个进程每次暂停记一行 `gemini_translation_skip`。已有更长的暂停（例如人工写入 `budget.blocked`）不会被缩短或清掉。

翻译用 3.1 Flash-Lite。开启 Gemma 兜底后，超时、繁忙、输出不可用、暂停或份额用完时，依次尝试本管线的 Gemma 和另一个 Gemma（Gemma 每次最多等 15 秒）。简报主模型最多等 100 秒，失败时尝试 3.5 Flash-Lite。鉴权失败不会轮换模型。普通请求排队最多 12 秒，长文本总结和简报最多 65 秒，均受各自请求超时约束。某一模型的限流不会暂停其他模型。翻译失败日志按单次模型调用记录，最终补译结果见各 worker 的补译统计。

### 首页总结备用模型

只用于首页 AI 总结。每日简报、盘中巡检、翻译和新闻识别不变，非 Gemini 模式也不变。

- **何时换**：主模型 3.5 Flash-Lite 返回 5xx、超时、网络错误、429，正在暂停，或当天额度用完时，同一次生成改用 `gemini-3.1-flash-lite` 请求一次。备用只请求一次，不重试，也不做 JSON 修复。400、401、403、404 和主模型输出不可用时不换。404 会按原规则暂停主模型，暂停期间的生成按「正在暂停」处理，会用备用。
- **每日上限**：`GOOGLE_AI_SUMMARY_BACKUP_DAILY`，默认 40，设 0 关闭备用。计数在 `google-free.sqlite` 的 `summary_backup` 表，网站和 worker 共用，按太平洋日期重置。旧版本忽略这张表。每次备用请求同时计入 3.1 的 480 次。
- **为什么是 40**：2026-12-19～26 香港每天约 22 次总结成功，按刷新间隔全天最多约 24 次，40 次够主模型停一整天，还余 16 次给失败重试和手动刷新。同期 3.1 每天最多 305 次，加 40 次是 345 次，低于翻译的停止线（480 减新闻保底，最低 420 次）。
- **不挤新闻**：备用和翻译一样给新闻留 `GOOGLE_AI_NEWS_RESERVE` 份额，每分钟还留出 40,000 个输入 token。备用请求失败不暂停 3.1，也不改它的连续失败次数，否则一次长总结超时会让新闻和翻译一起停。只有 Google 明确返回按天额度用完时，才停到太平洋零点。
- **时限**：主备共用 `AI_SUMMARY_TIMEOUT_MS`（默认 240 秒）。备用可用时主模型最多用 60%（144 秒，含排队），其余留给备用；备用不可用时主模型用满全部时限。同期总结成功请求最慢 19.5 秒。
- **刷新**：备用写的总结按正常间隔更新，到期后仍先试主模型。主备都失败时保留上次总结，5 分钟后才会再试。
- **日志**：`alpha_summary.fallback` 记录 scope、primary、reason、backup 和 result（`success`、`failed`、`skipped`），没成功时带 `backupReason`（例如 `backup_limit`、`reserved`、`paused`）。`alpha_summary.failed` 记录原始错误，密钥和长引文已去掉。页面只显示简短中文（`src/lib/summary-failure.ts`）。

### 暂停 MiniMax

生产设置 `AI_SUMMARY_PROVIDER=gemini`、`GOOGLE_AI_FREE_ROUTING=true`、`AI_TRANSLATION_PROVIDER=gemini` 和 `DAILY_BRIEF_MINIMAX_SEARCH_ENABLED=false`。移除生效环境中的 MiniMax、共享模型和付费回退密钥。盘中新闻筛选、市场告警、机会解释和链上异动解读共用首页 Gemini 3.5 Flash-Lite 的限额。缺少 Google 专用密钥、地址不匹配或关闭免费分流时，共享任务停止调用。独立新闻源保留，RSS 不可用时也不请求 MiniMax 搜索。应用开关不会变更服务商的订阅和续费设置。

## 临时切到 OpenAI

在 VPS 的 `.env.local` 设置 `AI_TRANSLATION_PROVIDER=openai`，仅切换 X 和 Telegram 翻译。模型固定为 `gpt-5.4-mini`，复用首页的 `ALPHA_SUMMARY_API_KEY`，要求 `ALPHA_SUMMARY_BASE_URL=https://api.openai.com/v1`。地址不匹配或缺少密钥时停止翻译，不跨服务商回退。保留已有的 MiniMax 配置，删除开关即可恢复。变更后重启 monitor985、x-pipeline、telegram 和 web 服务，或随正式版本发布生效。

OpenAI 按 `AI_TRANSLATION_MAX_TOKENS` 设置 `max_completion_tokens`，关闭推理。译文及用量的服务商为 `openai`，失败事件为 `openai_translation_failure`。切换后可用 `TRANSLATION_HEALTH_WINDOW='15 minutes ago' node --env-file=.env.local scripts/check-translation-health.mjs` 核对近期补译，窗口内包含切换前的记录。

## MiniMax 关闭推理（thinking）

MiniMax-M3 默认先推理再输出。长文本会把 `max_tokens` 全部用在推理上，返回 `finish_reason: "length"`，没有译文。2026-11-28 实测：1572 字推文在 2048 和 8192 token 下都只有推理、没有译文；关闭推理后 377 token、约 10 秒完成，质量正常。

- 请求默认带 `thinking: { type: "disabled" }`。需要恢复时设 `AI_TRANSLATION_THINKING=enabled`。
- `AI_TRANSLATION_MAX_TOKENS` 可调，默认 2048。
- `finish_reason: "length"` 记为 `truncated` 失败，不会写入半截译文。

## 按文本失败退避

模型对某条文本给不出可用译文（`unusable_output`、`truncated`、`timeout`）时，同一条文本重试也会一直失败。为此按「目标语言 + 原文」记录在 `translation-cooldown.sqlite` 的 `text_failure` 表，退避间隔依次为 5 分钟、30 分钟、2 小时、12 小时，之后每天最多重试一次；成功后清除记录。所有 worker 共享这张表。

- 退避期间不发请求。X 补译统计记为 `deferred`，Telegram 补译日志里也记为 `deferred`，都不算新失败。
- 额度、限流、鉴权、网络错误与文本无关，继续走全局冷却（`cooldown` 表），不计入按文本退避。
- 查看当前退避中的文本：`SELECT failures, last_failure, datetime(retry_at_ms/1000,'unixepoch') FROM text_failure ORDER BY updated_ms DESC LIMIT 20;`

## 是否需要翻译、译文是否可用

规则在 `src/lib/translation-quality.ts`：

- 钱包/合约地址（`0x` + 十六进制）不算外文；只有话题标签（`#Tag`）是外文时也不翻译。
- 英文原文、中文译文时，按「英文词数」与「汉字数 / 1.5」比较完整度，不再直接比字符数。之前完整的短句中文译文会因为「字符太少」被误判为不完整。双语原文只按其中英文部分计算。

## 6551 统计字段

`x_6551_translation` 事件里，`superseded` 表示已生成译文，但写入前这条推文已被其他来源（通常是 985 同时收到的版本）改了正文，写入被放弃。这一般是 985 与 6551 同时收到同一条推文造成的，不等于翻译丢失。

## 4 小时巡检

`scripts/check-translation-health.mjs` 对应 `signal-hub-translation-watch.timer`（每 4 小时巡检），单元文件在 `deploy/systemd/`。部署脚本不管理该 timer，需手动安装并启用（命令见 service 文件开头注释）；生产环境目前为 `disabled`。启用后脚本从活动 release 运行，逻辑会随正常发布更新。

检查内容：985、x-pipeline、telegram 三个 worker 是否运行，凭据，全局冷却，985 最近 15 分钟是否有活动，以及最近 4 小时各 worker 的成功数、按原因分类的失败数和退避中的文本数。

结果为一行 JSON，状态有 `ok`、`worker_inactive`、`key_missing`、`long_cooldown`、`no_worker_activity`、`failing_without_progress`（失败 ≥10 且无成功）、`excessive_failures`（失败超过 `TRANSLATION_HEALTH_MAX_FAILURES`，默认 60）。非 `ok` 时退出码为 1，单元会显示为 failed。

```bash
journalctl -u signal-hub-translation-watch.service -n 5 --no-pager
```
