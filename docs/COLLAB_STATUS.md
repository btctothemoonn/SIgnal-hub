# Signal Hub 多 Agent 协作状态表

> 开工前先看一眼避免改重文件；完成阶段性改动后顺手更新一行。
> 协作规则见根目录 `AGENTS.md` 与 `signal-hub/AGENTS.md`：平时各自在独立 worktree + feature 分支开发并只推 feature 分支，等用户点名后再合并 `main` 并部署 VPS。

## 当前进行中

| Agent | 分支 | Worktree 路径 | 当前任务 | 正在修改的关键文件（防冲突） | 状态 | 更新时间 |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | `codex/holding-position-monitor` | `.worktrees/holding-position-monitor` | Holding 持仓后台监控与 Web Push；用户已授权由 Codex 合并上线 | `holding-monitor*`、Holding/API、Web Push、Binance 超时、部署服务清单；不改交易下单 | 实现与复核完成：328 个测试文件、生产构建、桌面/手机布局通过；准备合并发布 | 2026-11-30 |
| Claude Code | `claude/ui-redesign-dashboard` | RackNerd `signal-hub-ui-redesign` | 全站 UI 改版（用户选定方案 C「模块仪表盘」）：石墨深色 + 荧光绿品牌色，保留浅色模式；顶部胶囊导航替代侧边栏；Manrope 本地字体；圆角放大 | `src/app/globals.css`、`src/app/layout.tsx`、`src/app/fonts/`、`app-shell.tsx`、`signal-logo.tsx`、`theme-toggle.tsx`、登录页、图表配色（新闻 K 线、海力士溢价、STOCKS），以及各组件的 `rounded-[4-6px]` 圆角；相关 UI 契约测试。不改数据、API、Worker、schema、lockfile | 用户 2026-11-30 授权上线：本机 328 个测试文件、tsc、ESLint（0 错误）、生产构建通过；快进合入 `main`，由 VPS 自动部署，结果以 VPS 实际 release 核对为准 | 2026-11-30 |
| Claude Code | `claude/holding-news-health` | RackNerd `signal-hub-holding-news-health` | 修复持仓监控误报「新闻采集延迟或离线」：EquationNews 单个频道（`cz`）上游失败不再判定持仓数据不完整；提醒需连续 3 轮正常才解除，避免状态反复时重复推送 | `scripts/holding-monitor-worker.mjs`、`src/lib/holding-monitor-store.ts`、新增 `src/lib/holding-news-health.ts` 及相关测试；不改交易、持仓读取、推送服务和 schema | 本机 329 个测试文件、tsc、ESLint（0 错误）通过；用户 2026-11-30 授权上线，快进合入 `main` 由 VPS 自动部署，结果以 VPS 实际 release 核对为准 | 2026-11-30 |
| Claude Code | `claude/eqn-disable-cz` | RackNerd `signal-hub-eqn-disable-cz` | 用户要求关闭 EquationNews `cz` 频道监控（11-30 起上游持续失败）：worker 不再轮询 `cz`，新闻页「更多频道」移除 CZ 选项；其他频道带 `cz` 标签的新闻仍正常入库和评分 | `src/lib/eqn-news-worker.ts`、`src/components/news-terminal.tsx`、`src/lib/eqn-news-worker.test.mjs` | 本机 329 个测试文件、tsc、ESLint（0 错误）通过；用户 2026-12-01 授权上线，快进合入 `main` 并立即触发 VPS 部署，结果以 VPS 实际 release 核对为准 | 2026-12-01 |
| Claude Code | `claude/alerts-dashboard` | RackNerd `signal-hub-alerts-dashboard` | 异动页第二阶段（方案 C）：顶部总览数字条（活跃信号/突发异动/启动转弱/近14天胜率/BTC 24h，美股为强暴涨/强暴跌）、卡片 S/A/B 等级方块、右侧 24h 涨跌排行与服务状态；手机端数字条横向滑动 | `market-signals-board.tsx`、`market-focus-page.tsx`、`market-focus-win-rates.tsx`、新增 `market-board-overview.tsx` 与 `src/lib/market-board-overview.ts`（含测试）；不改数据、API、worker、schema | 本机 330 个测试文件、tsc、ESLint（0 错误）、生产构建、异动相关浏览器测试（20 通过/1 默认跳过）通过；用户本会话授权直接上线 | 2026-12-01 |
| Claude Code | `claude/phase2-shell-home-holding` | RackNerd `signal-hub-phase2` | 第二阶段收尾：手机底栏「更多」菜单、首页数字条、Holding 总览模块卡片、荧光绿 App/推送图标；测试交接见 `docs/codex-test-handoff-2026-12-01.md`（请 Codex 用真实 Chrome 跑全量 e2e） | `app-shell.tsx`、`app-shell-navigation.ts`、`src/app/page.tsx`、新增 `home-kpi-strip.tsx`/`home-kpis.ts`、`holding-panel.tsx`（仅总览卡片样式）、`public/sw.js`（仅图标路径）、`public/brand/signal-lime-*`、`assets/brand/signal-lime-*`、favicon/manifest；不改数据、API、worker、schema、VAPID | 本机 331 个测试文件、tsc、ESLint（0 错误）、生产构建、相关浏览器测试（Chromium）通过；用户本会话授权直接上线 | 2026-12-01 |
| Claude Code | `claude/phase2-pages` | RackNerd `signal-hub-pages` | 其余页面第二阶段：新闻 K 线下常驻价格反应、情报站主卡与模块化、STOCKS 研究池数字条、共享 `kpi-tile` | `news-terminal.tsx`/`.module.css`（仅选中新闻页脚）、`daily-brief-panel.tsx`（样式与来源数）、`alpha-research-page.tsx`、新增 `kpi-tile.tsx`/`stocks-pool-kpis.*`、`home-kpi-strip.tsx`；基于 Codex `d621d04`，未改其修改的层叠与对比度 | 本机 332 个测试文件、tsc、ESLint、构建、相关 Chromium e2e 23 项通过；用户本会话授权直接上线 | 2026-12-01 |
| Claude Code | `claude/telegram-skip-translation-ingest` | RackNerd `signal-hub-pages` | 修复 Telegram 翻译持续 `unusable_output`：免翻译频道（EquationNews/BWE）在入库路径也跳过 MiniMax（此前只在补翻译路径跳过，每次频道回填都会把 EquationNews 送去翻译） | `scripts/telegram-pipeline-worker.mjs`、`src/lib/telegram-quoted-translation.test.mjs` | 本机 332 个测试文件、tsc、ESLint（0 错误）通过；新测试在旧逻辑下失败。12-01 14:40 首次部署 `487a6ef` 在 owned-reader 就绪检查超时后自动回滚（X 返回 unexpected_api_response 暂停至 14:46，非代码问题），随下一提交重新部署 | 2026-12-01 |
| Claude Code | `claude/stocks-kpi-fixes` | RackNerd `signal-hub-pages` | 按 Codex 验收修 STOCKS 数字条：缺失 K 线时的 7 日涨跌（占位 0）不参与最强/最弱；超过 2 小时的报价（含过期浏览器缓存）不计入实时涨跌家数；仅 1 只有效样本时不同时列为最弱 | `src/lib/stocks-pool-kpis.ts`(+测试)、`src/components/stocks-pool-kpis.tsx` | 本机 332 个测试文件、tsc、ESLint、构建通过；测试复现 Codex 的 33 只无 K 线场景 | 2026-12-01 |
| Claude Code | `claude/owned-reader-pause-diagnostics` | RackNerd `signal-hub-pages` | 排查 X 自有读者 12-01 14:30 起持续 `unexpected_api_response` 暂停：bridge 对持久化暂停追加只含检查项/状态码/操作名/错误码的诊断行（`owned-reader-pause-diagnostics.jsonl`），不发额外 X 请求、不改协议和 readiness | `scripts/x-owned-reader-bridge-core.py`、`scripts/x-owned-reader-bridge.py`、`scripts/x-owned-reader-bridge.test.py`、`docs/x-owned-reader-operations.md` | 本机 bridge 80 项（含 httpx 线级测试）、332 个测试文件、tsc、ESLint 通过 | 2026-12-01 |
| Claude Code | `claude/stocks-live-clock` | RackNerd `signal-hub-stocks-clock` | 按 Codex 验收 3227a82：① STOCKS 数字条改用每 60 秒更新的时钟（切回标签页也立即更新），页面长时间打开、刷新失败超过 2 小时会显示「缓存行情已过期」；② Telegram 中英双语帖（如 @mmsnews，中文一行加英文原文）视为自带翻译，入库和补翻译都不再调用 MiniMax；只对 Telegram 生效，X 规则不变 | `src/components/stocks-pool-kpis.tsx`、新增 `src/lib/live-clock.ts`；`src/lib/translation-quality.ts`、`src/lib/telegram-pipeline-store.ts`、`scripts/telegram-pipeline-worker.mjs` 及相关测试 | 本机 333 个测试文件、tsc、ESLint、生产构建通过；用生产数据回放：Telegram 30 天中 mmsnews 11 次调用变为 0，英文频道不变；X 14 天结果不变。用户 2026-12-01 授权上线 | 2026-12-01 |


| Codex | `codex/claude-handoff-verification` | Claude handoff managed worktree | 核查 `ca39b10` 线上版本及 Claude 交接验收 | `e2e/news-terminal.spec.ts` 深浅 K 线画布断言 | Chrome 默认套件 45 通过／1 失败／1 跳过，推送 3 项通过。手机新闻详情返回按钮被顶部导航遮挡，临时解除层叠后验证能返回。浅色橄榄绿小字对比度约 4.48:1。默认跳过的自选清单用例仍期待旧异动摘要界面。VPS `ca39b10` 已上线，16 个常驻服务运行 | 2026-12-01 |

## 已完成 / 待合并分支

| Agent | 分支 | 改动摘要 | 验证状态 | 是否已合并 `main` & 部署 VPS |
| --- | --- | --- | --- | --- |
| Antigravity | `agy/ui-redesign-linear` → `main` (`d62c8aa`) | 全站 UI 重新设计（方案 2 · Linear Minimal + Bento 独立浮起卡片 + 顶部深邃靛紫炫光 + 全宽磨砂玻璃 KPI 卡条）：深炭黑微紫+极净冷白双主题、极细滚动条、极简侧边栏与磨砂顶栏、新闻交易 Bento 卡片工作台与 K 线薄荷绿/玫瑰红配色、异动/AI 情报圈圆角微光卡片、STOCKS 曲线同步配色 | VPS 全量 318 个测试文件通过、ESLint 0 错误、TypeScript 检查与生产构建通过 | 是，已合入 `main` 并部署 VPS（`.release-commit` 为 `d62c8aa`） |
| Codex | `codex/isolate-binance-trade-account` (`1acc5eb`) | 移除交易状态对 Holding 账户的回退；未连接不显示余额和持仓。项目配置和历史备份未核实到小号凭据 | 318 个测试文件、类型检查、生产构建、新闻页浏览器测试通过；未触发真实订单 | 否，仅推 feature 分支；线上独立 trader 未运行 |
| Codex | `codex/quiet-macro-news-push` → `main` (`48af4b8`) | 默认暂停独立简报新闻的通知并拦截队列；保留方程式新闻推送及全量简报 | 318 个 VPS 测试文件及生产构建通过；12 条历史通知通过拦截验证，线上活动版本的方程式推送测试通过 | 已合入并部署；2026-11-30 19:52 实际运行 `48af4b8`，相关服务正常 |
| Antigravity | `agy/fix-deleted-thread-parent` (`fc06b2d`) | 修复 X 自回复线程中父帖已删/墓碑节点（`TimelineTombstone` / `TweetTombstone`）在 `VerticalConversation` 核实阶段误判 `unknown_conversation_module`；补充 `EquationNews` 到 Telegram 免翻译频道白名单 | 本机/Linux `x-owned-reader-bridge.test.py` 78/78 通过；VPS 全量 318 个测试文件、ESLint、类型检查、生产构建及 owned-reader readiness 通过 | 是，已快进合并 `main`（`fc06b2d`）并部署 VPS（线上已同步至包含 `fc06b2d` 的 `48af4b8`），并已在 VPS 切换 `BWEtradfi` → `EquationNews` |
| Antigravity | `agy/news-intel-p0-p1` (`e38b451`) | AI 情报圈 4 项 P0 修复 + 前端筛选；新闻交易新币行情放行 + 二次确认修复 + K 线头部决策指标 + SSE/图表防重建 + 余额校验/草稿持久化 | 9 个单测套件全过，修改文件 `tsc --noEmit` 0 错误 | 是，`main` 和 VPS 均为 `259d127` |
| Codex | `codex/alerts-news-backend-p0` (`07b9368`) | 异动 SQLite/SSE、WS 重连、90 天保留期与胜率看板；新闻版本分离、重连补洞、分级轮询与币对识别。Schema 新增 `eqn_news_status_revision`，升级空币对迁移标记。对照 Antigravity 分支确认文件无交集。 | 314 个测试文件、12 条浏览器用例、类型检查、ESLint、生产构建通过 | 是，`main` 和 VPS 均为 `259d127` |
| Codex（发布） | `codex/release-news-alerts` → `main` (`259d127`) | 2026-11-30 基于 `88e29e1` 无冲突合并上述两分支；同步更新胜率表与移动导航 E2E 断言 | 本机/VPS 全部 314 个测试文件通过，类型检查及生产构建通过；默认浏览器套件 45 通过、1 项未启用 | VPS 实际 release 与版本 API 均为 `259d127bd2fd2f914f5534c27c3d00c7f04e31f0`；三个页面、两路 SSE、相关服务正常。自有读者首轮 29/29，`kovainvest` 结构性隔离告警保留 |
| Antigravity | `agy/batch2-intel-trade-ux` (`a492e41`) | 第二批（任务 1/2/6/9）：AI 情报圈财经关键词去水 + 跨源聚类去重 + 英文断源 GDELT 兜底 + 币种/多空芯片直跳 `/news` 与 `/alerts`；新闻交易下单面板限价快填/止盈止损触发价预览/余额比例仓位按钮；异动卡片跳 `/news` 带触发时间/方向/涨跌幅上下文横幅 | 5 个相关单测套件全过（含新增回归测试），修改文件 `tsc --noEmit` 0 错误 | 是，第二批已合入 `main` 并部署 `22645b7` |
| Codex | `codex/batch2-push-search-cleanup` (`ed0b3e4`，基线 `259d127`) | 45 分钟独立源盘中巡检、AI 用量与耗时、90 天快照清理、EQN 重要新闻 Web Push、TradFi 识别与 FTS5、停旧雷达排行榜写入但保留推送生产者。运行说明：功能分支 docs/batch2-push-search.md。与 Antigravity 第二批文件零交集。 | 318 个测试文件通过，浏览器 45 通过/1 默认跳过，tsc 与生产构建通过；ESLint 仅 2 条旧警告 | 是，第二批已合入 `main` 并部署 `22645b7` |
| Codex（发布） | `codex/release-batch2` → `main` (`22645b7`) | 基于 `259d127` 合并两个第二批分支，修正看盘链接误用触发后价格变化判断预警方向的问题 | 318 个测试文件本机/VPS 均通过，类型检查及生产构建通过；浏览器 45 通过、1 项默认跳过；ESLint 0 错误、2 条既有警告 | 2026-11-30，VPS .release-commit、版本 API 与 GitHub main 一致：`22645b7b91bfc35155ad72c0057d7bc8f2d6228a`。10 个相关服务 active，搜索索引与 SSE 正常；盘中首次 24 条评估、7 条入队。X 自有读者 readiness=rate_limited_cooldown，验收时 30 个账号冷却，计划北京时间 19:02:37 重试。 |
| Codex（配置核对，只读） | 无开发分支 | 核对小号交易配置；11 月 17 日交接为待配置，当前 VPS 未安装独立 trader 服务，已核验的本机与线上配置均为同一 Holding API Key | 项目配置与 VPS 实机交叉核对；仅记状态，无密钥值 | 无应用改动、推送或部署 |

## 交接与注意事项

- 本轮双 Agent 任务已按**文件零交集**切分，请各自只修改上表对应范围的文件，避免合并冲突。
- 合并到 `main` 前，如涉及 `package.json`、`pnpm-lock.yaml`、数据库 schema 或共享类型文件，请在上方表格提前标注。
