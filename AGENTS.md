<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## 现行架构

生产由 Linux VPS 自有读者和 985 采集 X，按推文 ID 合并，保留首采来源和首次入库时间。6551 实时推送已关闭（`X_6551_WS_ENABLED=false`）。6551 令牌暂留给普通接口，剩余积分用完后下线。全名单 6551 REST 快照、付费补全、名单自动同步和 Jin10 继续关闭。设置页新增 X 作者后，默认按预算单次回补该作者的最近推文；开关和上限见 docs/x-owned-reader-operations.md。6551 token 只放 VPS 的 `.env.local`。网站的企微同步、抖音采集和 STOCKS 投研页（2026-12-08 下线，美股看 `/alerts/equities`）已下线，不要按历史交接文档重新启用。共享 AI（`AI_SUMMARY_*`：盘中巡检、新闻推送、财报、告警等）只使用 MiniMax-M3，不要恢复 DeepSeek 或另加付费回退。X 和 Telegram 翻译默认用 MiniMax-M3，可用 `AI_TRANSLATION_PROVIDER=openai` 单独切换到 GPT-5.4 mini，详见 docs/translation-health.md。首页信号总结可经 `ALPHA_SUMMARY_*` 单独指定模型。Google AI Studio 的接入见 docs/translation-health.md，Gemini 额度耗尽不切换其他服务商，OpenAI 额度耗尽时回退 MiniMax-M3；删掉这组变量即恢复 MiniMax。Web Push 保留固定 VAPID，不要轮换密钥，也不要清空 `.signal-hub` 或 owned-reader 会话/冷却文件。`/intel` 每日投资简报使用独立新闻源，不能把 Signal 信息流复制成简报。手动及定时简报优先复用首页 `ALPHA_SUMMARY_*` 的 OpenAI 或 Gemini 配置，可用 `DAILY_BRIEF_PROVIDER=shared` 单独切回。

自有读者未设置 `X_OWNED_READER_INTERVAL_MS` 时默认 10 分钟，代码下限仍是 5 分钟。生产环境自 2026-11-12 起设为 960000（16 分钟）：X 的 UserTweets 配额约每 15 分钟 50 次，28 位作者每轮约 28 次，10 分钟间隔会让两轮落进同一窗口而被限流，详见 docs/x-owned-reader-operations.md。不要为了通过发布检查关掉读者或放宽 readiness。

生产环境开启 `X_OWNED_READER_ACTIVITY_TIERS=true`：低频作者每 2 或 3 轮查一次，用来在 80 次单轮预算内容纳更多 VPS 作者。不要用多个 X 账号或并发来扩容。VPS 的 SSH 只开 22022 端口，用 `.private-handoffs/signal-hub-grokbot-2026-10-30/private-access` 下的 `SSH_CONFIG` 连接（`ssh -F ./SSH_CONFIG signal-hub-vps-grokbot`），直接 `ssh ubuntu@43.128.146.48` 会连到已关闭的 22 端口。本机 Orca 环境用 `ssh -F ~/.ssh/signal-hub-orca/ssh_config signal-hub-vps`。

## 改规则先回放

改妖币雷达或记分卡规则（`RUNNER_RULES`、`LEDGER_RULES` 及 `market-runners.ts`、`signal-ledger.ts` 的判定/结算函数）前，先用 `scripts/replay-rules.mjs --base origin/main` 在全量导出数据上回放，把对比表写进提交说明；确认改动有意后才运行 `--update-golden`。做法见 docs/rule-replay.md。

## 完成汇报

每次完成工作时，主动明确说明验证结果、GitHub 推送状态和 VPS 部署状态。仅本地完成、仅推送仓库、部署进行中与已验证上线应分别说明；未核对 VPS 实际运行版本和服务健康时，不宣称部署完成。发布受阻时说明原因和下一步，不等用户追问。
