# Halo

基于 Pi Durable 的个人 Agent，支持网页对话、附件分析、公开资料调研、GitHub、Gmail 与 Google Calendar 读取、子代理和定时交付。

## 快速开始

需要 Node.js 24+ 和 npm。

```sh
cp .env.example .env
npm ci
```

在 `.env` 中填写 `OPENAI_API_KEY`，按需设置模型和 API 地址，然后启动：

```sh
npm run build
npm start
```

访问 <http://127.0.0.1:8788>。设置 `HALO_DEMO=1` 可使用不调用模型的演示模式。

左侧导航栏从对话入口开始，依次提供任务、收件箱、定时任务和设置，菜单垂直居中；新对话入口位于会话列表中。

Halo 不提供登录验证。请在本机或私有网络使用，公网部署需在反向代理层配置访问控制。

## 配置

本地服务读取 `.env`，修改后重启生效。

| 变量 | 说明 |
| --- | --- |
| `OPENAI_API_KEY` | 模型服务密钥 |
| `OPENAI_BASE_URL` | API 地址，默认 `https://api.openai.com/v1` |
| `HALO_MODEL` | 模型 ID，默认 `gpt-6-sol` |
| `HALO_MODEL_API` | 默认 `responses`，兼容服务可用 `chat-completions` |
| `HALO_MODEL_MAX_TOKENS` | 输出预算，包含推理 token；未知模型默认 16384 |
| `HALO_DEMO` | 设为 `1` 启用演示模式，默认 `0` |
| `TZ` | 时区，默认跟随服务器，例如 `Asia/Singapore` |
| `HALO_ORIGIN` | 浏览器访问地址；第三方授权回调据此生成，默认 `http://127.0.0.1:8788` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | 可选，复用已有 GitHub App 时配套设置 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 连接 Google 服务所需的 Web OAuth 客户端凭据 |

网页搜索和 PDF 分析需要供应商支持相应的 Responses API 能力。客户端密钥仅保存在服务端，不要提交到 Git。

## 第三方连接

在“设置 → 第三方连接”中授权。使用域名、其他主机名或端口时，将 `HALO_ORIGIN` 设为实际访问地址，远程部署需使用 HTTPS。

### GitHub

点击“连接”，按 GitHub 页面提示创建私有应用、选择仓库并完成授权，无需手动创建令牌或填写客户端密钥。应用仅申请 **Metadata: Read-only** 和 **Issues: Read-only** 权限，不启用 Webhook。已有手动令牌连接继续有效。

复用已有 GitHub App 时：

1. 在 [GitHub Apps 设置](https://github.com/settings/apps/new) 配置上述权限，保留访问凭据过期功能，并将应用安装到所需仓库。
2. Callback URL 设置为 `HALO_ORIGIN` 加 `/api/connectors/github/oauth/callback`。
3. 在 `.env` 设置 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`（不是 App ID 或私钥），重启后连接。环境变量优先于自动注册配置。

自动注册的回调地址与首次连接地址绑定；迁移域名后需修改 GitHub 回调地址，并通过环境变量配置应用。

### Gmail 和 Google Calendar

每个工作台连接一个 Google 账号，两项服务分别启用。支持邮件搜索、会话及正文读取、日历列表和日程查询；暂不支持邮件附件、发送邮件或修改日程，子代理不能直接调用。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 启用 **Gmail API** 和 **Google Calendar API**，配置 OAuth 同意屏幕；External Testing 模式需添加测试用户。
2. 申请 `openid`、`email`、`https://www.googleapis.com/auth/gmail.readonly`、`https://www.googleapis.com/auth/calendar.calendarlist.readonly` 和 `https://www.googleapis.com/auth/calendar.events.readonly`。
3. 创建 **Web application** OAuth 客户端，回调地址为 `HALO_ORIGIN` 加 `/api/connectors/google/oauth/callback`。
4. 在 `.env` 设置 `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET`，重启后在设置中连接；另一项服务使用同一账号补充授权。

权限中心默认对每次读取询问，查询结果会发送给当前模型服务。两项服务都断开后可更换 Google 账号。Testing 模式下刷新令牌通常七天过期；对外发布前需核对 [OAuth 令牌有效期](https://developers.google.com/identity/protocols/oauth2#expiration)和 [Gmail 权限验证要求](https://developers.google.com/workspace/gmail/api/auth/scopes)。

任务审批集中在最右侧助理面板的“审批”页签，待审批事项优先显示，并保留已处理状态。聊天中的“查看审批”可直接打开此面板；窄屏也可通过右上角面板按钮打开。“动态”页签保留执行计划和会话动态。

审批卡片默认显示读取范围和状态，邮件 ID、截止时间及原始参数收进“详情”。待审批时提示“仅限本次读取”，私有资料另有简短的模型处理提示，操作按钮为“允许读取 / 拒绝”。读取邮件正文时，仅复用当前任务已保存结果中的主题和发件人；没有匹配信息时显示通用范围，不会为生成审批卡片提前访问 Gmail。

## 人格与长期记忆

首次启动在 `~/.halo/workspace/` 创建以下文件，已有文件会保留。可在“设置 → 人格与记忆”中编辑，关闭设置时自动保存，下一项适用任务生效。

- `SOUL.md`：人格、价值观和沟通风格，上限 8 KiB；内置规则、当前要求和显式偏好优先。
- `MEMORY.md`：经确认的长期事实、决定和约定，上限 32 KiB。可要求 Halo 记住、纠正或忘记条目；主动发现的候选记忆会先征求确认。

文件须为 UTF-8 普通文件。手动编辑时保留 `MEMORY.md` 的 `## Memories` 标题。冲突时核对最新内容；工具写入结果不确定时，检查文件后在新任务中继续。

普通会话加载两份文件，定时任务仅加载 `SOUL.md`，子代理通过任务说明获取背景。同一任务的重试和重启恢复复用首次快照。记忆内容不授予操作权限。

完整备份包含这两个文件。设置 → 数据管理的 `halo-memory.json` 导出回答偏好和已有的旧笔记，导入时仅恢复回答偏好。旧笔记也随工作台数据导出。任务报告仍可在任务详情下载为 Markdown。重置工作台保留工作目录文件，删改记忆不清除既有会话和任务快照。

## 部署与备份

Docker 部署前在 `.env` 设置 `HALO_DOMAIN`。**旧版容器需先完成[工作目录迁移](DEPLOYMENT.md#迁移旧容器的工作目录)，再重建。**

```sh
docker compose up -d --build
```

数据库和 Agent 文件分别保存在 `halo-data`、`halo-workspace` 数据卷中。不要使用 `docker compose down -v`，该命令会删除数据卷。

本地备份前停止 Halo，再执行 `npm run backup -- ./backups`。快照包含两份数据库、连接密钥及工作目录；工作目录外的文件需另行备份。Docker 备份和恢复见 [DEPLOYMENT.md](DEPLOYMENT.md)。

## 开发

分别运行 `npm run dev` 和 `npm run dev:web`，通过 Vite 地址访问网页。

```sh
npm run check
npm test
npm run build
```

Pi Durable、Pi AI、Pi Schema 和 Chord 固定为 `1.7.0`。升级前停止服务并备份，验证旧会话、审批和任务恢复。

代码按职责组织：

- `apps/server/connectors/`：GitHub、Google 连接器和共用凭据加密；授权与服务读取代码分别放在 `github/`、`google/` 中。
- `apps/server/agent/`、`models/`、`storage/`、`attachments/`：Agent 执行、模型适配、持久化和附件处理。
- `apps/web/app/`：应用初始化和工作台布局；`main.tsx` 保留挂载入口。
- `apps/web/conversation/`：聊天页面和会话组件；`pages/`：任务、收件箱和定时任务页面。
- `apps/web/shared/`：跨页面共用的 API 客户端、导航和 UI；`i18n/`：语言切换与词典。
- `apps/web/settings/`、`speech/`：设置和语音输入。
- `packages/contracts/`：前后端共享类型及校验；`test/`：测试和 fixtures。

开发约定见 [AGENTS.md](AGENTS.md)。
