# Halo

基于 Pi Durable 的个人 Agent，支持网页对话、附件分析、公开资料调研、GitHub、Gmail 与 Google Calendar 读取、子代理和定时交付。

## 快速开始

需要 Node.js 24+ 和 npm。

```sh
cp .env.example .env
npm ci
```

启动服务后，在“设置 → 模型与提供商”中连接提供商、填写 API Key 或登录账号，再选择默认模型：

```sh
npm run build
npm start
```

访问 <http://127.0.0.1:8788>。设置 `HALO_DEMO=1` 可使用不调用模型的演示模式。

左侧导航栏从对话入口开始，依次提供任务、收件箱、定时任务和设置，菜单垂直居中；新对话入口位于会话列表中。

Halo 不提供登录验证。请在本机或私有网络使用，公网部署需在反向代理层配置访问控制。

## 配置

本地服务读取 `.env`，修改后重启生效。

如果 Node.js 直连 OpenAI 频繁超时或断开，且系统已设置 HTTPS 代理，可在本地 `.env` 中配置 `NODE_OPTIONS=--use-env-proxy` 和同一个 `HTTPS_PROXY`。这个选项需要 Node.js 24.5+。已有小写 `https_proxy` 时应更新该变量。用 `NO_PROXY` 或现有的 `no_proxy` 保留本地模型地址的直连。

| 变量 | 说明 |
| --- | --- |
| `HALO_DEMO` | 设为 `1` 启用演示模式，默认 `0` |
| `TZ` | 时区，默认跟随服务器，例如 `Asia/Singapore` |
| `HALO_ORIGIN` | 浏览器访问地址；第三方授权回调据此生成，默认 `http://127.0.0.1:8788` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | 可选，复用已有 GitHub App 时配套设置 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 连接 Google 服务所需的 Web OAuth 客户端凭据 |

网页搜索和 PDF 分析需要供应商支持相应的 Responses API 能力。客户端密钥仅保存在服务端，不要提交到 Git。

## 模型与提供商

“设置 → 模型与提供商”列出当前 Pi AI 1.8.0 的全部 43 个内置提供商和自定义端点。模型凭据和模型选择只通过设置页面配置；不会读取任何提供商的环境 API Key，也不会自动发现本机云凭据。支持 DeepSeek、OpenAI、Anthropic、Google、Azure、Bedrock、Vertex、Cloudflare、OpenRouter、Kimi、MiniMax、Qwen、Z.AI、MiMo 等；TypeSafe 仅提供分类模型，不能设为对话模型。

1. 可按名称或 ID 搜索提供商，不区分大小写，忽略首尾空格。下拉框和连接详情只显示匹配结果；原选择不匹配时展示第一个结果，没有匹配时显示空状态。搜索和浏览不会修改默认模型。选择提供商和接入方式，填写额外配置，点击“连接服务”。连接步骤会替换初始表单，输入框与继续、取消按钮集中显示；只有一种接入方式时不再显示单选框。API Key、云凭据和账号授权都在同一向导中处理；Azure 需填写端点，Bedrock 需填写区域，其他字段按提示填写。
2. 账号登录会显示授权链接或设备码。登录方式、授权提示与进度跟随“常规 → 界面语言”；提供商名称、模型 ID、授权码和回调地址保持原样。ChatGPT 浏览器授权后会进入 Halo 风格的结果页，沿用界面主题与语言，显示校验、保存及最终连接结果；可点击“返回 Halo”进入模型设置，或关闭结果页回到原标签页。结果页不会发送授权码或令牌；成功仅表示连接信息已保存，仍需选择模型并测试。在远程或 Docker 实例中，如果本机回调无法到达服务端，按提示粘贴完整回调地址；支持设备码的服务可选择设备授权。离开该提供商、关闭设置、取消、超时或服务重启会终止未完成的登录。
3. 连接完成后，在“模型选择”中选择模型并点击“应用模型”，设为默认对话模型；可通过“刷新模型目录”获取最新选项。ChatGPT 登录后首次加载模型列表时会自动获取账号专属目录，后续优先使用已保存的目录；获取失败时可手动刷新重试。“测试连接”会发送一条短请求，消耗少量额度；“已配置”只表示存在认证配置，并不表示已经联网测试或拥有所有模型权限。接入说明可按需展开。

模型设置只显示提供商连接和默认对话模型。原生搜索和 PDF 分析的能力限制由运行时检查，能力不支持时明确报错，不会自动转发到其他服务。已有工具模型配置继续保留。

点击聊天输入框旁的模型名称可打开选择浮层。拖动滑杆或用方向键调整推理级别，档位随模型而定，选定后自动保存。再次点击浮层中的模型名称可直接从已连接提供商的可用模型中切换默认对话模型。

每个提供商保存一种当前认证方式，多个提供商可同时连接。修改默认模型仅影响新任务；排队、自动重试、重启恢复和子代理沿用已保存的模型及工具模型。定时任务在生成本次任务时保存当前默认选择。存在活跃依赖任务时不能替换或删除该提供商凭据。模型刷新失败不会自动改用其他提供商或付费 API Key。

Key、OAuth 凭据和提供商配置在 `app.sqlite` 中通过 `connector.key` 加密保存。完整备份同时包含数据库与该密钥；网页业务数据导出不包含这些凭据。断开连接只清除 Halo 本地凭据，不会撤销提供商端授权；需要时到提供商账号设置中撤销。旧的模型环境配置已不再生效；通过设置保存的凭据会继续保留，曾使用环境配置的默认模型需在设置中重新选择。

账号接入范围：

- OpenAI 提供 API Key 和 **Continue with ChatGPT**。ChatGPT 使用公开 Responses API、PKCE、稳定安装标识、已签名身份令牌校验和账号专属模型目录。适用条件见 [OpenAI 的开源／本地托管接入文档](https://developers.openai.com/siwc/token-sharing-open-source)；付费或远程托管场景需另行核对。旧版 OpenAI Codex 入口单独保留。
- Copilot、Kimi Code、Meta、xAI 使用 Pi AI 提供的兼容账号登录，具体权限、额度及第三方客户端支持由提供商决定。OpenRouter 和 Radius 的 OAuth 是账号连接，不表示订阅额度；部分 Coding Plan／Token Plan 通过套餐专用 API Key 接入。
- Anthropic 使用 API Key 或支持的云平台。根据 [Anthropic 当前规定](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)，Halo 不提供 Claude.ai 订阅账号登录，不提供 Claude OAuth／Bearer 令牌的环境变量入口。

Ollama、vLLM、LM Studio 和其他 OpenAI 兼容服务可通过“添加自定义端点”配置名称、完整 API 基地址、协议、模型 ID、图片能力和输出预算。本机无认证服务可将 Key 留空。表单底部提供“保存连接”和“取消”，取消时清空未保存的内容并返回提供商设置。自定义服务的模型能力由用户配置，费用目录不可用；不会把缺失的费用数据视为真实免费额度。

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

Pi Durable、Pi AI、Pi Schema 和 Chord 固定为 `1.8.0`。升级前停止服务并备份，验证旧会话、审批和任务恢复。Pi Durable 1.8.0 首次打开旧数据库时会将 SQLite schema 升到版本 3；回退到 1.7.0 时需同时恢复升级前的完整备份，不能直接用旧版本打开已迁移的数据库。

依赖更新规则见 [.github/dependabot.yml](.github/dependabot.yml)。配置合入 GitHub 默认分支后，Dependabot 每周一新加坡时间 09:00 检查 npm、GitHub Actions、Docker 基础镜像和 Compose 服务镜像。常规版本更新将 Pi 相关包、React 与类型包分别分组，其余 npm 的次版本和补丁更新合并为一组，主版本更新单独提出。更新通过 PR 审查，并运行现有 CI 的构建和测试；Pi 分组仍需确认四个包版本一致并完成恢复验证。

漏洞告警和自动安全更新需在仓库的 Settings → Advanced Security → Dependabot 中分别开启，不由此文件启用。安全更新独立于每周的版本检查触发；详见 [GitHub Dependabot 配置指南](https://docs.github.com/en/code-security/tutorials/secure-your-dependencies/dependabot-quickstart)。

代码按职责组织：

- `apps/server/connectors/`：GitHub、Google 连接器和共用凭据加密；授权与服务读取代码分别放在 `github/`、`google/` 中。
- `apps/server/agent/`、`models/`、`storage/`、`attachments/`：Agent 执行、模型适配、持久化和附件处理。
- `apps/web/app/`：应用初始化和工作台布局；`main.tsx` 保留挂载入口。
- `apps/web/conversation/`：聊天页面和会话组件；`pages/`：任务、收件箱和定时任务页面。
- `apps/web/shared/`：跨页面共用的 API 客户端、导航和 UI；`i18n/`：语言切换与词典。
- `apps/web/settings/`、`speech/`：设置和语音输入。
- `packages/contracts/`：前后端共享类型及校验；`test/`：测试和 fixtures。

开发约定见 [AGENTS.md](AGENTS.md)。
