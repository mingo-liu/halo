# Halo — 个人 AI 助理

[English](README.md) · 简体中文

Halo 是一款基于 [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) 构建的个人 AI 助理，对话、任务和计划保存在你自己的机器上，模型由你选择。你可以把调研、文件分析和例行工作交给 Halo，在浏览器中查看进度、处理审批并接收结果。

[快速开始](#快速开始) · [能做什么](#能做什么) · [模型与提供商](#模型与提供商) · [部署与备份](#部署与备份) · [参与开发](#参与开发)

## 能做什么

| 你想完成的事 | Halo 提供的能力 |
| --- | --- |
| 连续讨论、逐步完善要求 | 流式对话、执行中调整要求、切换模型与推理级别、保留会话和任务历史 |
| 调研公开资料 | 原生网页搜索、来源阅读、带来源的 Markdown 报告 |
| 理解一份文件 | PDF、Word、文本、代码及图片附件；支持 PDF 图表和扫描页分析，取决于模型能力 |
| 处理本地工作 | 读取、编辑和写入文件，执行 shell 命令，查看工具调用及执行结果 |
| 同时推进独立工作 | 前台或后台子代理，隔离上下文，汇总调研和附件分析结果 |
| 整理已有信息 | 读取授权范围内的 GitHub 仓库与 Issue、Gmail 邮件及会话、Google 日历与日程、Google Drive / Docs / Sheets、Figma 文件结构、节点、评论和导出的节点图片、Slack 频道、消息历史、线索回复与搜索，以及飞书云文档、知识库与聊天消息；可选在显式审批后发送纯文本 Gmail 邮件或执行 Drive / Docs / Sheets / Figma / Slack / 飞书写入操作 |
| 定期获得更新 | 设置一次性、每日、每周或每月计划，立即试跑、暂停或编辑，在站内收件箱接收交付 |
| 下次继续协作 | 持久化对话、审批和任务状态，以及可编辑的人格与长期记忆 |

## 快速开始

### 从源码运行

需要 **Node.js 24+** 和 npm。在本机或受保护的私有环境中运行：

```sh
git clone https://github.com/mingo-liu/halo.git
cd halo
test -e .env || cp .env.example .env
npm ci
npm run build
npm start
```

上述命令会保留已有的 `.env`。打开 <http://127.0.0.1:8788>，然后：

1. 进入“设置 → 模型与提供商”，选择提供商，填写 API Key 或完成账号登录，点击“连接服务”。
2. 在“模型选择”中选择模型，点击“应用模型”。“测试连接”会发送短请求并消耗少量额度。
3. 新建对话，试试：“帮我把这份文档整理成一页摘要，列出需要我确认的问题。”然后上传一份文件。

只想体验界面和任务流程，可以在 `.env` 设置 `HALO_DEMO=1` 后启动。演示模式不会调用真实模型，也不能用于验证真实的搜索或 PDF 视觉分析能力。

停止服务时，在运行 `npm start` 或 `npm run dev` 的终端按 `Ctrl+C`。

### 使用 Docker Compose

仓库包含 Halo 和 Caddy 的 Compose 配置，Caddy 负责 HTTPS 和请求转发。需要 Docker Compose，并确保宿主机的 80、443 端口可用。获取仓库后，在仓库根目录运行：

```sh
docker compose up -d --build
```

本地部署无需准备域名。未设置 `HALO_DOMAIN` 时，在运行 Docker 的宿主机上访问 <https://halo.localhost>，再按上面的步骤连接模型。本地 HTTPS 需要在宿主机或浏览器中信任 Caddy 的根证书，参见 [Caddy 本地 HTTPS 说明](https://caddyserver.com/docs/automatic-https#local-https)。

如需通过自定义域名访问，在仓库根目录的 `.env` 中设置：

```dotenv
HALO_DOMAIN=halo.example.com
```

将域名解析到宿主机，确保外部可访问 80、443 端口，再运行上面的启动命令，通过 `https://halo.example.com` 访问。

停止服务使用 `docker compose stop`，再次启动使用 `docker compose start`。

**Halo 当前没有 Web 登录验证。** 对外开放前，需在反向代理层配置访问控制；HTTPS 本身不限制谁能访问。应用能够读写文件和执行命令，请只向可信用户开放。

Docker 部署、备份与恢复操作见[部署与备份指南](DEPLOYMENT.zh-CN.md)。

## 开始使用

左侧导航提供对话、任务、收件箱、自动化和设置。对话适合提出要求，任务页查看执行记录，收件箱集中查看交付和待确认事项。长任务的详情优先显示最新消息，任务结束后可点击“加载较早消息”查看之前的步骤。

待确认进展的跟进会保留在收件箱首页，标为已读后仍可处理。其他通知每页显示 200 条，点击“加载更早记录”翻页。角标统计所有页面的未读通知和待审批事项。

### 调研与后台任务

可以直接提出具体要求，例如：

> 在后台调研 Obsidian、Notion 和 Logseq，优先查阅官方资料，比较离线使用、数据导出和同步方式，完成后给我一份带来源的报告。

Halo 可将独立工作交给子代理。前台子代理的结果会用于当前回答，后台子代理完成后会送回结果。每个父任务最多创建 3 个子代理；子代理不能写本地文件、运行命令或继续委派，也不能直接读取 Gmail 和 Google Calendar。

### 例行交付

在对话中说“30 分钟后提醒我给 John 打电话”或“每个工作日早上九点整理邮件”。在“自动化”中可以按类型或状态筛选提醒、智能任务和持续关注，也可以编辑、暂停、取消计划，预览下次执行时间和查看触发记录。新计划自动使用浏览器所在时区，已有计划保留原定时间。工作日按周一至周五计算，包含节假日。每月不存在的日期和夏令时跳过的时间会跳过，重复的本地时间只执行一次。

提醒到期直接进入收件箱，不调用模型。稍后提醒只影响当次通知。智能任务会调用模型，可能产生费用。在对话中创建的周期性智能任务，编辑保存后仍需确认。请在“自动化”中点击“启用”。建议先“立即试跑”检查权限。取消计划仅停止未来触发。

请保持 Halo 服务运行。停机期间错过的一次性提醒会补发，超过 24 小时的一次性智能任务会提示已错过，周期计划仅补最近 24 小时内的最后一次。在支持 Web Push 的可信设备上，通过 HTTPS 或 localhost 打开 Halo，在“设置 → 常规”中开启“设备通知”。关闭页面后可接收不含正文的通知，需要服务端能够访问浏览器推送服务。投递失败时仍可查看收件箱。订阅和签名密钥保存在数据库中，请保护好备份。

定时任务或试跑失败、取消后，点击“重试”仍按计划任务执行，结果送到收件箱。新派发的任务和试跑会保存原时区，删除计划后重试仍沿用该时区。重试时不会加载长期记忆，也不能修改记忆或起草邮件。

展开自动化条目即可查看「执行历史」。计划显示最近 100 条触发记录，已派发的任务会显示关联任务的实际状态，包括执行失败。持续关注显示变化和检查异常，可按需加载更早的事件。

### 主动跟进

在对话中告诉 Halo 你的目标，例如“每周日晚上八点问我这周读了几章”。在「自动化 → 主动跟进」中核对草案后手动启用，每个目标选择一种进展来源。

- **定期问我** 支持单次或周期回访，无需连接器或模型。在收件箱填写进度，选择「继续跟进」后才安排下一轮。停机错过的回访只补问一次。
- **Gmail** 仅读取已发邮件线程的元数据，发现新回复或到期复查后请你确认。期限已过时，继续跟进需要填写新期限。
- **GitHub** 检查单个 Issue 是否关闭或重新打开，可设置复查期限。即使 Issue 已关闭，仍由你判断问题是否解决。
- **Google Calendar** 检查单个会议实例是否改期、取消或到达结束时间。已取消或结束的会议不能继续跟进。

外部检查沿用持续关注的账号、读取权限和轮询规则。等待确认期间暂停检查，继续时与上轮状态比较，期间发生又撤回的变化可能无法发现。标为已读不影响进度。备注保存在跟进历史中，包含在业务数据导出内。「继续处理」只在对话中预填可编辑文本。跟进不会自动发信或修改外部数据。

### 持续关注

在对话中告诉 Halo 需要关注的对象，再到“自动化 → 持续关注”核对并启用草案。Halo 会静默轮询，检查过程不调用模型、不读取长期记忆、不执行外部写入：
- **Gmail 邮件回复与截止提醒**：仅读取线程最小元数据（消息 ID、线程 ID、时间戳、标签与 `From` 头），不下载正文、附件和摘要。
- **GitHub Issue 状态**：仅读取单个 Issue 的资源 ID、编号和 `open`/`closed` 状态（支持 `ETag` 条件请求），排除 Pull Request。
- **Google Calendar 单次日程实例**：仅读取单次事件或已展开重复实例的状态、标题与起止时间，拦截重复系列主事件。

检查频率可选 5、15、30 或 60 分钟（默认约每 15 分钟），仅在对应服务已连接、“设置 → 权限中心”为“允许”且由你逐条确认启用后才运行。主对话提案（`propose_watch`）始终生成待启用草案，未确认前不发起网络请求。权限改为“每次询问”或“禁止”、断开连接或更换账号时会立即阻塞活跃关注，更换账号后不能沿用旧目标和基线。

停机期间不逐次补跑错过的轮询，恢复后只做一次最新核对（Gmail 停机后若收到晚到回复会合并为“截止后新来信”，避免误报催办）。运行 `npm run backup` 创建备份时，备份副本中的活跃关注会自动隔离为“已暂停”，避免恢复旧备份后重复触发历史通知。取消关注会停止检查并保留历史；删除会同时清理关注规则、变化历史与待推送队列（已读事件默认保留 90 天后自动清理）。站内通知支持“继续处理”，仅在主对话预填可编辑草稿，不会自动发送。

### 读取审批

在“设置 → 权限中心”中，为公开搜索、GitHub、Gmail、Google Calendar、Google Drive、Google Docs、Google Sheets、Figma、Slack 和飞书分别选择“允许”“每次询问”或“禁止”。默认允许公开搜索，私有服务读取默认每次询问；Drive、Docs、Sheets、Figma、Slack 和飞书的外部写入操作仅限用户发起的主对话调用，即使在允许读取时也始终强制每次单独审批，设为“禁止”时会被直接阻止。

待审批时，打开右侧助理面板的“审批”页签，或点击聊天中的“查看审批”；窄屏可用右上角面板按钮打开。核对范围后选择“允许读取 / 拒绝”。本次批准仅适用于该次读取，处理状态会保留；“动态”页签展示执行计划和会话动态。

读取范围和状态直接显示在卡片上，原始参数等信息收在“详情”中。邮件主题与发件人仅复用当前任务已保存的信息，Halo 不会为了生成审批卡片提前读取 Gmail。

任务等待读取审批时会释放执行名额，其他会话和定时任务可以继续运行。Halo 会保存审批决定，在有可用名额时继续原任务。活跃任务、待审批的访问请求和待审或待发送的邮件草稿不受历史列表条数限制。

## 模型与提供商

模型凭据和默认模型都在“设置 → 模型与提供商”管理。Halo 不读取提供商的环境 API Key，也不会自动发现本机云凭据。

| 接入方式 | 适用服务 |
| --- | --- |
| API Key 或云平台配置 | OpenAI、Anthropic、Google、DeepSeek、Azure、Bedrock、Vertex、Cloudflare、OpenRouter、Kimi、MiniMax、Qwen、Z.AI、MiMo 等 |
| 账号登录 | Continue with ChatGPT，以及 Pi AI 支持的 Copilot、Kimi Code、Meta、xAI 等兼容登录方式 |
| 自定义端点 | Ollama、vLLM、LM Studio 和其他 OpenAI 兼容服务 |

连接后先“应用模型”，再通过“测试连接”验证。“已配置”只表示保存了认证信息。聊天输入框旁的模型名称可打开选择浮层，切换已连接服务的模型，并按模型支持的档位调整推理级别。

<details>
<summary>连接、授权和模型目录</summary>

- 可按名称或 ID 搜索提供商。搜索和浏览不会修改默认模型；连接向导统一处理 API Key、云凭据和账号授权。Azure 需填写端点，Bedrock 需填写区域，其余字段按界面提示配置。
- 账号登录会显示授权链接或设备码。提示与进度跟随界面语言；授权码、模型 ID 和回调地址保持原样。远程或 Docker 实例无法接收本机回调时，按提示粘贴完整回调地址，或选择服务支持的设备授权。
- ChatGPT 授权结果页只显示校验、保存和连接结果，不会发送授权码或令牌。连接成功后仍需选择模型并测试。离开提供商、关闭设置、取消、超时或重启服务会终止未完成的登录。
- “刷新模型目录”获取最新选项。ChatGPT 登录后首次加载会获取账号专属目录，后续优先使用已保存目录，失败时可手动刷新。刷新失败不会自动切换提供商或改用付费 API Key。
- 每个提供商保存一种当前认证方式，多个提供商可同时连接。存在活跃依赖任务时，不能替换或删除该提供商的凭据。
- 修改默认模型仅影响新任务；排队、自动重试、重启恢复和子代理沿用已保存的模型与工具模型。定时任务在生成当次任务时保存当前选择。
- 搜索与 PDF 工具默认跟随任务模型。若需单独指定，请在“模型选择”中选择兼容模型并点击“设为搜索与 PDF 工具模型”。该提供商会收到搜索请求和获批外发的 PDF。点击“工具模型跟随任务”可恢复默认行为。工具模型不能使用 OAuth 连接，且需支持对应的 Responses API 功能。Halo 不会自动转发到其他服务。
- 自定义端点需填写名称、完整 API 基地址、协议、模型 ID、图片能力和输出预算。本机无认证服务可将 Key 留空。费用目录不可用时，不会将缺失数据视为真实免费额度。

</details>

<details>
<summary>账号接入范围与凭据保存</summary>

- OpenAI 支持 API Key 和 **Continue with ChatGPT**。ChatGPT 接入使用公开 Responses API、PKCE、稳定安装标识、已签名身份令牌校验和账号专属模型目录。适用条件见 [OpenAI 开源／本地托管接入文档](https://developers.openai.com/siwc/token-sharing-open-source)；付费或远程托管场景需另行核对。
- Copilot、Kimi Code、Meta、xAI 使用 Pi AI 提供的兼容登录，第三方客户端支持、权限和额度由提供商决定。OpenRouter 和 Radius 的 OAuth 是账号连接，不表示订阅额度；部分 Coding Plan／Token Plan 使用套餐专用 API Key。
- Anthropic 使用 API Key 或支持的云平台。依据 [Anthropic 的认证与凭据使用规定](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)，Halo 不提供 Claude.ai 订阅登录，也不提供 Claude OAuth／Bearer 令牌的环境变量入口。

Key、OAuth 凭据和提供商配置通过 `connector.key` 加密保存在 `app.sqlite` 中。完整备份需同时保留数据库和密钥；网页业务数据导出不含这些凭据。断开连接只删除 Halo 本地凭据，需要撤销提供商端授权时，请到对应账号设置中操作。

</details>

## 第三方连接

在“设置 → 第三方连接”中授权。使用其他域名、主机名或端口时，将 `HALO_ORIGIN` 设为实际浏览器访问地址；远程部署使用 HTTPS。

### GitHub

点击“连接”，按 GitHub 提示创建私有应用、选择仓库并授权，无需手动创建令牌或填写客户端密钥。应用仅申请 **Metadata: Read-only** 和 **Issues: Read-only**，不启用 Webhook。

<details>
<summary>使用自己的 GitHub App</summary>

1. 在 [GitHub Apps 设置](https://github.com/settings/apps/new) 配置上述权限，保留访问凭据过期功能，并将应用安装到所需仓库。
2. Callback URL 设置为 `HALO_ORIGIN` 加 `/api/connectors/github/oauth/callback`。
3. 在 `.env` 设置 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`，重启后连接。这里使用 Client ID 和 Client Secret，不是 App ID 或私钥；环境变量优先于自动注册配置。

GitHub App 的回调地址必须与 `HALO_ORIGIN` 对应。修改访问域名时，同步更新应用回调地址，并通过上述环境变量配置应用。

</details>

### Google Workspace（Gmail、Calendar、Drive、Docs 与 Sheets）

每个工作台连接一个 Google 账号，Gmail 读取、可选的 Gmail 发信、Google Calendar、Google Drive、Google Docs 和 Google Sheets 通过增量 OAuth 分别启用。支持邮件搜索与正文读取、在已授权浏览器中经人工显式审批后起草并发送纯文本邮件、日历列表与日程查询、云端硬盘文件检索/读取/新建/更新元数据、Google Docs 文档读取/新建/追加与替换文本，以及 Google Sheets 表格读取/新建/更新与追加行数据；不支持永久删除、移入回收站、邮件附件或修改日程。Drive、Docs 和 Sheets 的所有外部写入操作仅限用户发起的主对话执行，且每次调用均强制一次性审批。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 启用所需 API（**Gmail API**、**Google Calendar API**、**Google Drive API**、**Google Docs API** 和 **Google Sheets API**），配置 OAuth 同意屏幕；External Testing 模式需添加测试用户。
2. 按需配置权限：`openid`、`email`、`https://www.googleapis.com/auth/gmail.readonly`、`https://www.googleapis.com/auth/calendar.calendarlist.readonly`、`https://www.googleapis.com/auth/calendar.events.readonly`、`https://www.googleapis.com/auth/drive`、`https://www.googleapis.com/auth/documents` 和 `https://www.googleapis.com/auth/spreadsheets`；如需启用 Gmail 发信，另需添加 `https://www.googleapis.com/auth/gmail.send`。
3. 创建 **Web application** OAuth 客户端，回调地址设为 `HALO_ORIGIN` 加 `/api/connectors/google/oauth/callback`。
4. 在 `.env` 设置 `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET`，重启后连接；其余 Google 服务可使用同一账号增量授权。

如果 Google 暂时无法完成撤销，Halo 会在本地停用所有 Google 服务。可在第三方连接列表中点击“重试撤销 Google 授权”，重启后仍可重试。Halo 不会自动重试撤销操作。

如果 Halo 无法读取已保存的 Google 凭据，点击“撤销整个 Google 授权”会在本地断开所有 Google 服务，并提示无法确认授权是否已撤销。请前往 Google 账号设置检查并移除仍然有效的授权。

读取结果会发送给当前模型服务。断开所有 Google 服务（或撤销整个 Google 授权）后可更换 Google 账号。Testing 模式下刷新令牌通常七天过期；对外发布前核对 [OAuth 令牌有效期](https://developers.google.com/identity/protocols/oauth2#expiration)和 [Google Workspace 权限验证要求](https://developers.google.com/workspace/gmail/api/auth/scopes)。

### Figma

通过 OAuth 2.0 连接 Figma 账号，支持读取精简后的设计稿与节点结构、查看评论、导出 PNG/SVG 节点图片链接，以及在显式单次审批后发表评论或回复。

1. 在 [Figma Developer Apps](https://www.figma.com/developers/apps) 创建 OAuth 应用，回调地址设为 `HALO_ORIGIN` 加 `/api/connectors/figma/oauth/callback`。
2. 配置细粒度权限：`current_user:read`、`file_content:read`、`file_comments:read` 和 `file_comments:write`。
3. 在 `.env` 设置 `FIGMA_CLIENT_ID` 和 `FIGMA_CLIENT_SECRET`，重启后在“设置 → 第三方连接”中连接。

Figma 文件和节点数据会在返回给模型前进行结构化精简与数量限制。发表评论（`figma__post_comment`）仅允许在用户发起的主对话中执行，且即使 Figma 权限设为“允许”也始终需要逐次人工确认。

### Slack

通过 Slack OAuth v2 连接 Slack 工作区，支持列出频道、读取频道历史与线索回复、搜索消息，以及经逐次人工审批后发送消息。

1. 确保 `HALO_ORIGIN` 配置为 **HTTPS** 地址（Slack OAuth v2 强制要求 HTTPS 回调地址；使用本地 Docker Compose 时，Caddy 默认提供 `https://halo.localhost`）。
2. 在 [Slack API Apps](https://api.slack.com/apps) 创建应用，进入 **OAuth & Permissions**，在 **Redirect URLs** 中添加 `<HALO_ORIGIN>/api/connectors/slack/oauth/callback`。
3. 在 **User Token Scopes** 中配置权限：`channels:read`、`groups:read`、`im:read`、`mpim:read`、`channels:history`、`groups:history`、`im:history`、`mpim:history`、`search:read`、`chat:write` 和 `users:read`。
4. 从 **Basic Information** 复制 **Client ID** 和 **Client Secret**，在 `.env` 中设置 `SLACK_CLIENT_ID` 和 `SLACK_CLIENT_SECRET`，重启 Halo 后在“设置 → 第三方连接”中点击“连接”。

同时支持开启令牌轮换（自动刷新）和永不过期的用户令牌。读取结果会发送给当前模型服务；发送消息（`slack__send_message`）仅限用户发起的主对话使用，每次发送前都必须经人工一次性审批确认。

### 飞书（国内版 `open.feishu.cn`）

通过 OAuth 2.0（PKCE）连接飞书国内版（`open.feishu.cn`）账号，支持搜索与分页读取云文档、浏览知识库空间和节点、列出会话与读取聊天记录，以及经人工逐次审批后发送文本消息。

1. 在[飞书开放平台](https://open.feishu.cn/app)（`open.feishu.cn`）创建企业自建应用。
2. 在**安全设置 → 重定向 URL**中添加 `HALO_ORIGIN` 加 `/api/connectors/feishu/oauth/callback`（本地开发默认为 `http://127.0.0.1:8788/api/connectors/feishu/oauth/callback`）。
3. 为应用开通以下用户身份权限并发布版本：`offline_access`、`contact:user.base:readonly`、`drive:drive:readonly`、`docx:document:readonly`、`wiki:wiki:readonly`、`im:chat:readonly`、`im:message:readonly`、`im:message.p2p_msg:get_as_user`、`im:message.group_msg:get_as_user`、`im:message`、`im:message.send_as_user`。
4. 在 `.env` 设置 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`，重启 Halo 后在“设置 → 第三方连接”中连接飞书。

飞书的 `refresh_token` 为一次性刷新令牌，服务端会在刷新时串行去重并立即轮换保存新凭据。读取结果会发送给当前模型服务；发送飞书消息仅限用户发起的主对话，并始终需要逐次审批。

## 人格与长期记忆

首次启动会在 `~/.halo/workspace/` 创建以下文件，已有文件会保留。可在“设置 → 人格与记忆”中编辑，关闭设置时自动保存，下一项适用任务生效。

| 文件 | 用途 | 大小上限 |
| --- | --- | --- |
| `SOUL.md` | 人格、价值观和沟通风格；内置规则、当前要求和显式偏好优先 | 8 KiB |
| `MEMORY.md` | 经确认的长期事实、决定和约定 | 32 KiB |

你可以要求 Halo 记住、纠正或忘记条目；主动发现的候选记忆会先征求确认。普通会话加载两份文件，定时任务仅加载 `SOUL.md`，子代理通过任务说明获取背景。同一任务重试和重启恢复复用首次快照，记忆内容不授予操作权限。

手动编辑时使用 UTF-8 普通文件，并保留 `MEMORY.md` 的 `## Memories` 标题。出现冲突时核对最新内容；工具写入结果不确定时，先检查文件，再在新任务中继续。

完整备份包含这两个文件。“设置 → 数据管理”的 `halo-memory.json` 用于导出和导入回答偏好，不包含 `SOUL.md` 和 `MEMORY.md` 的文件内容。任务报告可在任务详情下载为 Markdown。重置工作台会保留工作目录文件，删改记忆不会清除既有会话和任务快照。

## 配置

本地 `npm start` 和 `npm run dev` 读取仓库根目录的 `.env`，修改后重启生效。模型凭据通过网页设置，不在 `.env` 中填写。

| 变量 | 默认值或用途 |
| --- | --- |
| `HALO_HOST` | 监听地址，默认 `127.0.0.1`；容器中为 `0.0.0.0` |
| `HALO_PORT` | HTTP 端口，默认 `8788` |
| `HALO_DATA_DIR` | 数据目录，默认仓库下的 `data/`；容器中为 `/data` |
| `HALO_SANDBOX_CONFIG` | 可选，指向由部署者管理的 SRT 审批策略 JSON 文件 |
| `HALO_ORIGIN` | 浏览器访问地址，用于第三方授权回调；默认本地地址为 `http://127.0.0.1:8788` |
| `HALO_MAX_ACTIVE_RUNS` | 最大同时运行任务数，默认 `2`，范围 `1–8` |
| `HALO_DEMO` | 设为 `1` 启用演示模式，默认 `0` |
| `TZ` | 服务器时区，默认跟随系统，例如 `Asia/Singapore`；定时计划另有自己的时区 |
| `HALO_DOMAIN` | Compose 中的访问域名，默认 `halo.localhost` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | 可选，使用自己的 GitHub App 时成对设置 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 连接 Google 服务所需的 Web OAuth 客户端凭据 |
| `FIGMA_CLIENT_ID` / `FIGMA_CLIENT_SECRET` | 可选，连接 Figma 所需的 OAuth 2.0 客户端凭据 |
| `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | 可选，连接 Slack 所需的 OAuth v2 客户端凭据（需要 HTTPS 的 `HALO_ORIGIN`） |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 可选，连接飞书国内版（`open.feishu.cn`）所需的 OAuth 应用凭据 |

Compose 会显式传入其中部分变量，完整配置以 [compose.yaml](compose.yaml) 为准。客户端密钥只保存在服务端，不要提交到 Git。

省略策略文件时，Halo 默认使用 Full 模式，只允许在工作区内操作，SRT 出站网络关闭。可用 `HALO_SANDBOX_CONFIG` 指定初始模式和两种模式的资源清单。使用 Compose 时，以只读方式挂载策略文件，文件里的路径使用服务容器内看到的绝对路径。

```json
{
  "mode": "manual",
  "manual": { "writePaths": ["/srv/shared/notes.md"], "domains": ["registry.npmjs.org:443"] },
  "full": { "writePaths": [], "domains": [] }
}
```

Manual 下，工作区内的离线操作直接进 SRT。Manual 清单中的现有普通文件和指定主机及端口可按次申请。执行 `bash` 需要申请额外资源时，通过 `sandbox.writePaths` 和 `sandbox.domains` 声明。公开网页工具联网也需要按次审批。Full 下，本地工具直接使用固定清单。两种模式均保留 SRT 外的连接器和云端 PDF 外发审批。

在 **设置 → 执行安全**选择 Manual 或 Full，变更会立即保存并应用于新任务，重启后仍然有效。已排队、正在执行或等待审批的任务沿用原模式。页面同时展示 SRT 状态、工作目录和当前模式对应的联网范围。

同一实例可以同时启用 Gmail 发信和本地编码工具。SRT 隔离 Halo 的凭据文件和本机回环服务。发送 Gmail 草稿仍需在已授权的浏览器中审批。

如果 Node.js 直连 OpenAI 经常超时或断开，且系统已配置 HTTPS 代理，可在本地 `.env` 设置 `NODE_OPTIONS=--use-env-proxy` 和同一个 `HTTPS_PROXY`。该选项需要 Node.js 24.5+；已有小写 `https_proxy` 时更新该变量，用 `NO_PROXY` 或现有 `no_proxy` 保留本地模型地址直连。

## 安全与限制

- **访问控制**：Halo 没有内置 Web 登录。原生运行默认仅监听本机，Compose 通过 Caddy 暴露服务；远程使用需自行配置访问控制。
- **本地工具沙箱。** Pi Durable 的 `read`、`write`、`edit` 和 `bash` 在 Anthropic SRT 中运行，Docker 部署同样使用 SRT。工具的工作目录为 `~/.halo/workspace/`。出站网络默认关闭，访问范围由部署策略决定。沙箱限制对 Halo 数据目录、`SOUL.md` 和 `MEMORY.md` 的访问。SRT 启动自检失败时，本地工具停用。macOS 原生部署使用 Seatbelt，需要 `ripgrep`。Linux 需要 `bubblewrap`、`socat` 和 `ripgrep`，服务镜像已包含这些依赖。Docker 宿主机需允许 bubblewrap 在服务容器内创建命名空间。
- **数据边界**：自托管保留应用状态，云端模型仍会收到对话及任务使用的资料。连接凭据加密不等于数据库、附件或整个工作目录加密。
- **恢复边界**：对话、审批和任务状态会持久化。恢复时复用已完成操作的回执；文件写入或命令执行结果不确定时，停止自动重放，需要核实后手动发起任务。
- **能力范围**：GitHub 和 Google Calendar 连接目前只读；Gmail 支持可选的纯文本发信，每封草稿均需在已授权浏览器中经用户显式审批；Google Drive、Google Docs、Google Sheets、Figma、Slack 和飞书支持读取（含 Figma 节点图片导出）与非破坏性写入，且每次外部写入均需在用户发起的主对话中完成一次性审批。搜索、图片理解和 PDF 视觉分析受模型能力约束。子代理有独立的工具限制，定时任务不能修改长期记忆或执行外部写入操作。

## 部署与备份

| 内容 | 本地运行 | Docker Compose |
| --- | --- | --- |
| 业务数据库、执行历史与连接密钥 | `data/`，可用 `HALO_DATA_DIR` 修改 | `halo-data` 卷，挂载至 `/data` |
| Agent 文件、人格与记忆 | `~/.halo/workspace/` | `halo-workspace` 卷，挂载至 `/home/node/.halo/workspace` |

本地备份前先停止 Halo，再从仓库根目录运行：

```sh
npm run backup -- ./backups
```

快照包含 `app.sqlite`、`pi.sqlite`、连接密钥 `connector.key`（如有）和 `workspace/`（如有）。`.env` 等部署配置、工作目录以外的文件及符号链接指向的外部文件需要另行备份。网页数据导出不能替代完整备份。

数据库版本 14 为收件箱历史和未读统计添加索引，并根据仍存在的计划为旧定时任务和试跑补齐缺失的时区。升级前请停服并完成全量备份，旧版本无法打开升级后的数据库。

数据库版本 13 新增跟进事项、轮次、事件及请求回执。升级前请停服并完成全量备份，旧版本无法直接打开升级后的数据库。备份副本会暂停等待中的跟进及其检查，恢复后需手动确认启用。

如果工作台重置在提交前中断，下次启动或运行备份命令时会一并恢复原来的数据库和连接密钥。重置提交后，Halo 会使用新工作台并继续清理暂存文件。如果重置记录无效，或 `.reset-*` 目录缺少对应记录，Halo 会保留文件并报告路径，以便手动恢复。

恢复时先停止服务，再恢复同批快照中的两份数据库、连接密钥和工作目录。**不要执行 `docker compose down -v`，该命令会删除数据卷。** 容器备份与恢复操作见 [DEPLOYMENT.zh-CN.md](DEPLOYMENT.zh-CN.md)。

## 参与开发

技术栈为 Node.js 24+、TypeScript、Fastify、SQLite、React 和 Vite。安装依赖后，在两个终端分别启动服务端和前端：

```sh
npm run dev
```

```sh
npm run dev:web
```

通过 Vite 输出的地址访问开发界面。Vite 已启用 React Fast Refresh，兼容的组件修改会保留当前状态。开发验证使用临时数据目录、假提供商或演示模式，避免影响真实数据和调用真实模型。

Halo 使用 Pi Durable、Pi AI、Pi Schema 和 Chord，具体依赖版本以 [package.json](package.json) 和 [package-lock.json](package-lock.json) 为准。

| 命令 | 用途 |
| --- | --- |
| `npm ci` | 按锁文件安装依赖 |
| `npm run lint` | 使用 Oxlint 检查 React Hooks 和常见错误 |
| `npm run check` | 运行静态检查，分别检查服务端、浏览器和测试的 TypeScript 类型 |
| `npm test` | 运行全部测试 |
| `node --test test/<name>.test.ts` | 运行指定测试文件 |
| `npm run build` | 运行全部静态检查并构建前端 |
| `npm start` | 启动服务，提供 API 和已构建的前端 |
| `npm run backup -- ./backups` | 停服后创建完整快照 |

### 仓库结构

| 路径 | 内容 |
| --- | --- |
| `apps/server/agent/` | Agent 执行、工具、子代理和工作目录记忆 |
| `apps/server/models/` | 模型提供商、认证、目录及能力适配 |
| `apps/server/connectors/` | GitHub、Google、Figma、Slack、飞书授权与 MCP 服务，共用凭据加密 |
| `apps/server/storage/`、`apps/server/attachments/` | 持久化、备份和附件处理 |
| `apps/web/app/`、`apps/web/conversation/` | 工作台布局、对话和会话组件 |
| `apps/web/pages/`、`apps/web/settings/` | 任务、收件箱、自动化和设置 |
| `apps/web/shared/`、`apps/web/i18n/`、`apps/web/speech/` | API 客户端、共用 UI、语言和语音输入 |
| `packages/contracts/` | 前后端共享类型和校验 schema |
| `test/` | Node.js 测试及 fixtures |

开发约定见 [AGENTS.md](AGENTS.md)。

## 致谢

Halo 的 Agent 执行与模型接入基于 [Pi](https://github.com/earendil-works/pi) 生态。
