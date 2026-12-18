# Signal Hub

面向自己的投资信息与持仓工作台。页面只读缓存，采集与模型调用在独立 worker 进程中运行。

现行架构边界与运维规则以 [AGENTS.md](./AGENTS.md) 为准。

## 现行数据流

- **X 信号流**：生产由 Linux VPS 自有读者（`signal-hub-x-owned-reader`）与 985（`signal-hub-monitor985`）采集，按推文 ID 合并并保留首采来源。6551 实时推送已关闭（`X_6551_WS_ENABLED=false`，`signal-hub-x-pipeline` 已停用）。6551 令牌暂留给新增作者回补等普通接口，剩余积分用完后下线。`TWITTER_CONNECTOR_ENABLED` 和 `X_HYBRID_ENABLED` 关闭。作者覆盖以生产库和 `/api/x/coverage` 为准。
- **自有读者间隔**：未设置 `X_OWNED_READER_INTERVAL_MS` 时默认 10 分钟，代码下限 5 分钟；生产环境设为 `960000`（16 分钟），并开启 `X_OWNED_READER_ACTIVITY_TIERS=true`。回复补采仅使用主帖之后的剩余请求预算。
- **Telegram**：MTProto 用户会话加独立 worker（`signal-hub-telegram`）。
- **AI 模型**：共享 AI（`AI_SUMMARY_*`：盘中巡检、新闻推送、财报、告警等）只用 MiniMax-M3；首页信号总结可经 `ALPHA_SUMMARY_*` 单独指定模型（生产试用 OpenAI），额度耗尽自动回退 MiniMax-M3。
- **每日简报**：`/intel` 使用独立新闻源（`signal-hub-daily-brief`），不复制 Signal 信息流。手动和定时生成默认复用首页 `ALPHA_SUMMARY_*` 的 OpenAI 密钥和模型（`https://api.openai.com/v1`），配置不完整或额度耗尽时使用共享 AI。设置 `DAILY_BRIEF_PROVIDER=shared` 可单独切回，修改后重启 Web 和简报服务。
- **美股看板**：STOCKS 投研页已于 2026-12-08 下线，美股看 `/alerts/equities`。网站的企业微信同步与抖音采集也已下线（独立 Mac 企微项目不受影响）。
- **Web Push**：生产开启 `WEB_PUSH_ENABLED=true`（`signal-hub-web-push`），使用固定 VAPID。
- **自动部署**：VPS 定时从 GitHub `main` 每 5 分钟检查并原子发布，详见 [AGENTS.md](./AGENTS.md)。

## 本地运行

需要 Node.js >= 22.5.0（依赖内置 `node:sqlite`）。

```bash
cp .env.example .env.local
pnpm install
npm run dev
```

浏览器打开 [http://localhost:3000](http://localhost:3000)。

- 登录限流默认忽略客户端 IP 头，按共享失败次数限制。仅在服务经由可信反向代理访问、且代理以 `proxy_set_header X-Real-IP $remote_addr;` 覆盖该头时，才启用 `ADMIN_LOGIN_TRUST_PROXY=true`；应用不会信任 `X-Forwarded-For` 首地址。
- 在持仓面板切换 Binance API Key 时，旧账户快照与净值历史会归档到 `.signal-hub/binance-account-archive/`，新账户独立记账；同一 Key 更新 Secret 会保留原历史。

## Telegram 登录步骤

Telegram 监控使用 MTProto 用户会话，适合读取当前账号已加入的公开/私有频道并做历史回补。

### 1. 申请开发者凭据

前往 [my.telegram.org](https://my.telegram.org) 创建应用，获取 `TELEGRAM_API_ID` 与 `TELEGRAM_API_HASH`。

### 2. 生成会话串

先将 `TELEGRAM_API_ID` 和 `TELEGRAM_API_HASH` 写入 `.env.local`，再运行：

```bash
npm run telegram:login
```

按提示输入手机号、验证码和两步验证密码，将输出的 `TELEGRAM_SESSION` 写入 `.env.local`。

### 3. 配置频道列表

```dotenv
TELEGRAM_API_ID=123456
TELEGRAM_API_HASH=your_api_hash
TELEGRAM_SESSION=your_string_session
TELEGRAM_CHANNELS=@durov,https://t.me/telegram
TELEGRAM_MESSAGES_PER_CHANNEL=3
TELEGRAM_FEED_ITEMS=12
TELEGRAM_TRANSLATE_ENABLED=true
TELEGRAM_TRANSLATE_TARGET=zh-CN
```

说明：

- `TELEGRAM_CHANNELS` 支持 `@username` 与 `t.me/...` 链接。
- 私有频道要求当前登录账号已加入该频道。
- 图片、贴纸等消息会尽量同步为面板预览图，外文文本自动补充中文翻译。
- 页面通过 `GET /api/telegram` 读取历史快照，通过 `GET /api/telegram/stream` 接收实时更新。
