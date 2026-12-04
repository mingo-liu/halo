# Halo

基于 Pi Durable 的个人 Agent，支持网页对话、附件分析、公开资料调研、GitHub 读取、笔记审批、子代理和定时交付。

## 快速开始

需要 Node.js 24+ 和 npm。

```sh
cp .env.example .env
npm ci
```

在 `.env` 中填写 `OPENAI_API_KEY`，设置模型和 API 地址，然后启动：

```sh
npm run build
npm start
```

访问 <http://127.0.0.1:8788>。设置 `HALO_DEMO=1` 可使用不调用模型的演示模式。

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
| `GITHUB_CLIENT_ID` | GitHub App 的 Client ID，与 Client Secret 配套设置，启用网页授权 |
| `GITHUB_CLIENT_SECRET` | GitHub App 的 Client Secret，仅保存在服务端 |
| `HALO_ORIGIN` | 浏览器访问 Halo 的地址，例如 `https://halo.example.com`；GitHub 回调地址据此生成，本地默认 `http://127.0.0.1:8788` |

网页搜索和 PDF 分析需要供应商支持相应的 Responses API 能力。

## 连接 GitHub

在“设置 → 第三方连接”点击“连接 GitHub”，前往 GitHub 官方页面完成确认，最后自动返回连接设置。页面只保留连接操作，已连接时显示账号和“断开”按钮，不显示部署提示、令牌输入或连接说明。已有手动令牌连接继续有效。

首次连接无需手动创建令牌或填写客户端密钥。Halo 使用 [GitHub 官方应用清单注册流程](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)，在 GitHub 页面让你确认创建一个私有应用、选择允许读取的仓库，再完成账号授权。应用只申请 **Metadata: Read-only** 和 **Issues: Read-only** 权限，不启用 Webhook。应用由你的 GitHub 账号持有，Halo 自动加密保存应用配置，后续连接直接复用。应用安装尚未完成时，再次点击会继续安装。

账号授权采用 OAuth 授权码流程，校验浏览器绑定的 `state` 和 PKCE。应用密钥、访问凭据及刷新凭据均在服务端加密保存，不发送给浏览器或模型；访问凭据到期前自动续期。应用配置随数据库和 `connector.key` 一同备份，业务数据导出不含凭据。

可选：部署者也可复用已有 GitHub App，环境变量配置优先于自动注册的配置：

1. 在 [GitHub Apps 设置](https://github.com/settings/apps/new) 注册应用。Homepage URL 填 Halo 的访问地址；Callback URL 填 `http://127.0.0.1:8788/api/connectors/github/oauth/callback`，远程部署将地址前缀替换为 `HALO_ORIGIN`。Webhook 可关闭。
2. Repository permissions 设置 **Metadata: Read-only** 和 **Issues: Read-only**，其余权限不启用；保留用户访问凭据过期功能。注册完成后在“Install App”中安装到所需账号，选择允许访问的仓库。
3. 在 `.env` 设置应用的 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`（不是 App ID 或私钥）。通过域名、其他主机名或端口访问时，同时设置 `HALO_ORIGIN`，并同步修改 GitHub 的 Callback URL。凭据不要放进前端代码或 Git。
4. 重启 Halo。Docker Compose 部署执行 `docker compose up -d`；本地执行 `npm start`。从与 `HALO_ORIGIN` 一致的地址打开 Halo，再点击“连接 GitHub”。开发模式通过 Vite 访问时，可将 `HALO_ORIGIN` 设置为 Vite 地址，`/api` 代理会转发回调。

通过域名、其他主机名或端口访问时，先将 `HALO_ORIGIN` 设为浏览器实际访问的地址，远程部署需使用 HTTPS；本机默认地址为 `http://127.0.0.1:8788`。自动注册的应用回调地址与首次连接时的地址绑定，迁移域名后需在 GitHub 修改回调地址并使用环境变量配置应用。

每一步确认需在 10 分钟内完成；期间重启、重置工作台、断开连接或发起新的连接会使旧请求失效，需要重新点击。“断开”清除本地账号凭据并保留应用配置；彻底撤销授权或更改可访问仓库需前往 GitHub 的应用设置。工作台重置清理本地应用配置，不会删除 GitHub 上的应用。部署代理应避免记录回调请求的查询参数，其中包含临时授权码。

## 使用说明

- 输入框右下角显示模型名称与推理级别，点击可选择当前模型支持的级别。选择按模型保存在服务端，刷新和重启后保留，从新任务开始生效；运行中的任务及其要求调整、自动重试继续使用原级别。级别沿用 Pi 模型目录；DeepSeek Flash 支持关闭、低、高和最高，默认高。不在目录中的兼容模型显示“默认”，暂不提供级别选择。模型本身仍通过 `.env` 配置。
- 在“设置 → 常规 → 界面语言”中切换简体中文或 English，即时生效并保存在当前浏览器，默认中文。日期显示和语音识别语言随界面切换；“回答偏好 → 语言”通过下拉选择简体中文或 English，点击“保存”后单独控制模型回复语言，会话与笔记原文保持不变。已有的其他回答语言会保留为当前选项，直到选择新的语言并保存。
- 主会话和独立会话的历史在重启后保留。主会话不能删除或归档。删除普通会话会清理其子代理及 Pi 原始历史，保留已保存笔记；删除前需停止相关任务，清理失败会自动重试。
- 前台子代理完成后由主 Agent 综合回答，随原任务停止。后台子代理独立运行，结果交付到原会话和收件箱。每项任务最多创建 3 个子代理；子代理不能执行本地命令、修改文件或笔记，也不能继续委派。
- 临时模型故障最多自动重试 2 次，重启保留重试状态。任务执行预算为 15 分钟，审批等待不计入。执行过 `write`、`edit` 或 `bash` 后不会自动重试整项任务，手动重试前需核实已发生的效果。
- 本地工具以服务进程的系统权限运行，不受权限中心审批。默认工作目录为 `~/.halo/workspace`，也可使用绝对路径；Docker 中访问的是容器文件及挂载目录。
- 语音输入需浏览器支持 `SpeechRecognition`，并使用 HTTPS 或 localhost。识别由浏览器提供，可能向其识别服务发送音频；Halo 不接收或保存录音。

## 部署与备份

Docker 部署前在 `.env` 设置 `HALO_DOMAIN`。**已有旧版容器时，先按[迁移步骤](DEPLOYMENT.md#迁移旧容器的工作目录)复制工作目录，再重建。**

```sh
docker compose up -d --build
```

数据库和 Agent 文件分别保存在 `halo-data`、`halo-workspace` 数据卷中。不要使用 `docker compose down -v`，该命令会删除数据卷。

本地备份前停止 Halo，再执行 `npm run backup -- ./backups`。快照包含两份数据库、连接密钥及工作目录。Docker 备份和恢复命令见 [DEPLOYMENT.md](DEPLOYMENT.md)。

## 开发

分别运行 `npm run dev` 和 `npm run dev:web`，通过 Vite 地址访问网页。

```sh
npm run check
npm test
npm run build
```

Pi Durable、Pi AI、Pi Schema 和 Chord 固定为 `1.7.0`。升级前停止服务并备份，验证旧会话、审批和任务恢复。

项目结构及开发约定见 [AGENTS.md](AGENTS.md)。`doc/` 是不随 Git 提交的本地补充文档。
