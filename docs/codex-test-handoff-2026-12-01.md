# Codex 测试交接：2026-11-30 至 12-01 的 Claude Code 改动

本次需要 Codex 做完整测试。Claude Code 的验证环境是 RackNerd Linux 主机，用 Node 24.22.3、pnpm 11.1.1 和 Playwright **Chromium headless shell**，没有安装 Google Chrome。所以仓库默认要求 `channel: "chrome"` 的浏览器测试，Claude 是用临时覆盖配置改跑 Chromium 的。请在装有 Chrome 的环境按仓库默认配置跑一遍。

## 已上线的提交（按顺序）

| 提交 | 内容 |
| --- | --- |
| `75a9ee9` / `dc98db1` | 全站 UI 改版第一阶段（方案 C「模块仪表盘」）：石墨深色加荧光绿品牌色，保留浅色模式；顶部胶囊导航替代侧边栏；Manrope 字体放在仓库里通过 `next/font/local` 加载；`globals.css` 的元素基础样式移入 `@layer base`；SVG Logo；登录页；图表配色；`rounded-[4-6px]` 改为主题圆角 |
| `edf35a7` / `0372f3e` | 持仓监控误报修复：EquationNews 单个频道失败不再判定「新闻采集延迟或离线」；提醒需连续 3 轮正常才解除，避免状态反复时重复推送 |
| `0f5ea62` / `615832b` | 不再轮询上游持续失败的 EquationNews `cz` 频道；新闻页「更多频道」移除 CZ 选项 |
| `c589584` | 异动页第二阶段：总览数字条、S/A/B 等级方块、24h 涨跌排行、服务状态 |
| 本分支 `claude/phase2-shell-home-holding` | 手机底栏改为「信号/异动/新闻/Holding/更多」，「更多」里是情报站、STOCKS、设置；首页顶部数字条（BTC、ETH、近 1 小时信号、近 1 小时异动、持仓监控）；Holding 总览改为模块卡片；荧光绿 App 图标和推送图标（`signal-lime-*`，紫色旧图保留但不再引用） |

## Claude 已完成的验证

- 每次上线前都跑过：`pnpm test`（最新为 331 个测试文件全过）、`pnpm exec tsc --noEmit`、`pnpm lint`（0 错误，2 个原有警告）、`pnpm build`。
- 浏览器测试用 Chromium，覆盖相关的 spec。共有 5 个失败，**在未改动的 `main`（`c7f07b2`）上同样失败**，判断为环境原因：
  - `e2e/important-push.spec.ts` 3 个：headless shell 没有可用的推送 / Service Worker 订阅，「开启通知」按钮不出现。
  - `e2e/news-terminal.spec.ts:84`：像素检查期待上涨色 `rgb(73,198,141)` 和下跌色 `rgb(239,107,115)`。这两个颜色在改版前后都不是新闻 K 线的颜色，测试本身可能已经过时。改版后 K 线读取主题色：深色模式涨 `#4ade80`、跌 `#f87171`；浅色模式涨 `#15803d`、跌 `#dc2626`。
  - `e2e/news-terminal.spec.ts:126`：手机端「返回新闻列表」按钮一直不稳定，在 `main` 上同样失败。
- 每次上线后都用 SSH 核对过 VPS 当前 release、16 个常驻服务、`/login`，以及对应功能的日志或样式。

## 请 Codex 重点测试

1. **真实 Chrome 跑全量 e2e**：`pnpm test:e2e`。确认上面 5 个失败在 Chrome 下是否仍然存在。如果 `news-terminal.spec.ts:84` 仍然失败，请把期待颜色改为新闻 K 线实际使用的主题色。
2. **手机端导航**：底栏 5 个按钮。在「更多」里点「AI+币圈情报站」应该整页跳转（`window.location.assign`），STOCKS 和设置正常跳转；Esc 和点遮罩都能关闭面板。当前页在「更多」里时，「更多」按钮应高亮。
3. **深浅两种模式**：每个页面检查文字对比度，尤其是浅色模式下橄榄绿 `--accent` 的文字、`bg-brand` 按钮上的深色文字，以及新闻 K 线切换主题后的颜色。
4. **首页数字条**：BTC/ETH 来自本地行情表，超过 30 分钟视为过期，显示「行情暂不可用」。「近 1 小时信号」是服务端渲染时的计数，页面打开期间不会实时更新，刷新后更新，这是已知限制。持仓监控的状态文字有四种：监控正常、部分数据不完整、监控延迟、等待首次扫描。
5. **持仓监控推送**：上线后不应再出现「新闻采集延迟或离线」误报。真正断开（worker 心跳超时，或 10 分钟内没有任何频道读取成功）时，仍应推送一次。
6. **PWA 与推送图标**：手机重新添加到主屏后，图标应为荧光绿方块加脉冲线；推送通知的小图标（badge）应为单色脉冲线。已安装的旧 PWA 可能需要删除后重新添加，才会更新图标。
7. **异动页**：数字条在手机上可以横向滑动；S/A/B 方块和等级 L3/L2/L1 对应正确；排行点击后跳到新闻页对应币种。

## 本地复现辅助（可选）

- 预览种子数据和截图脚本只放在 Claude 主机的临时目录，没有入库。需要时可以参考 `e2e/market-volume-card.spec.ts` 的写库方式造数据。
- 部署照旧：合入 `main` 后由 VPS 自动更新。也可以执行 `sudo systemctl start signal-hub-auto-update.service` 立即触发，流程与自动触发完全相同。

## 追加：其余页面第二阶段（`claude/phase2-pages`）

本批在 Codex 的修复（`d621d04`）之后，基于最新 `main` 开发。

- 新闻交易：选中新闻后，K 线下方常驻显示 1 分钟、5 分钟、15 分钟、1 小时价格反应，与「详情」面板使用同一份数据。
- 情报站：简报标题改为荧光绿渐变主卡；历史简报、分类、市场背景改为无边框模块；「今日主线」改为强调色小卡；多来源情报显示「N 个来源」。
- STOCKS：研究池数字条，包括池子规模、今日涨跌、7 日最强/最弱、财报窗口。**只统计实时行情**，缓存或模拟价格不计入。
- 新增共享组件 `src/components/kpi-tile.tsx`，首页数字条也改为使用它。
- 设置页已符合 C 风格，且契约测试锁定了现有类名，本批未改。
- 本机验证：332 个测试文件、tsc、ESLint（0 错误）、构建全部通过；Chromium 跑 news-terminal、smoke、retired-integrations、market-volume-card、holding-monitor、signal-feed-aggregation 共 23 项全过（含此前失败的两项新闻测试）。

请 Codex 补测：新闻页选中不同新闻时反应小卡是否跟着更新；情报站手机端「展开背景」的展开和收起；STOCKS 在有实时行情的线上环境下，涨跌和最强/最弱数字是否正确。
