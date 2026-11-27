# Halo

基于 Pi Durable 的个人 Agent，支持网页对话、后台任务、公开资料调研、附件分析、笔记审批和定时交付。

## 快速开始

需要 Node.js 24+ 和 npm。

```sh
cp .env.example .env
npm ci
```

在 `.env` 中填写 `OPENAI_API_KEY`，按供应商设置模型和 API 地址，然后启动：

```sh
npm run build
npm start
```

访问 <http://127.0.0.1:8788>。无需模型调用的演示模式可设置 `HALO_DEMO=1`。

首页默认打开固定的“主会话”，消息和上下文在刷新页面及服务重启后保留。侧栏的“新对话”可创建独立会话，定时任务也使用独立会话。主会话不能归档或删除；全量重置会清除其历史并创建新的主会话。

Halo 不提供登录验证。请在本机或私有网络使用；公网部署需在反向代理层配置访问控制。

Halo 已接入 Pi Durable 的 `read`、`write`、`edit`、`bash` 工具，可读取、创建、修改本地文件及执行命令。Agent 默认工作目录为 `~/.halo/workspace`，启动时自动创建，相对路径以此目录为准，也可指定绝对路径。这些工具以服务进程的系统权限运行，不受现有权限中心审批；Docker 部署时访问的是容器内文件及挂载目录。

对话输入框支持浏览器语音输入：点击麦克风说话，停止后编辑识别文字，再手动发送；取消可恢复原草稿。默认识别中文，单次最多 60 秒。需要支持 `SpeechRecognition` 的浏览器以及 HTTPS 或本机 localhost；不支持时可继续键盘输入或使用系统听写。识别由浏览器提供，可能依赖网络并将音频发送至浏览器的识别服务，Halo 不接收或保存录音。

## 配置

修改 `.env` 后重启服务生效。

| 变量 | 说明 |
| --- | --- |
| `OPENAI_API_KEY` | 模型服务密钥 |
| `OPENAI_BASE_URL` | API 地址，如 `https://api.openai.com/v1` |
| `HALO_MODEL` | 模型 ID，默认 `gpt-6-sol` |
| `HALO_MODEL_API` | 默认 `responses`；兼容服务可用 `chat-completions` |
| `HALO_MODEL_MAX_TOKENS` | 可选，覆盖模型输出预算（包含推理 token）；未知模型默认 16384 |
| `HALO_DEMO` | 默认 `0`，设为 `1` 启用演示模式 |
| `TZ` | 时区，默认跟随服务器，如 `Asia/Singapore` |

模型、网页搜索与 PDF 分析的供应商要求见本地 `doc/usage.md`。

## 开发

分别运行 `npm run dev` 和 `npm run dev:web`，通过 Vite 地址访问网页。

```sh
npm run check
npm test
```

## 部署与备份

在 `.env` 设置 `HALO_DOMAIN`，将域名指向宿主机，然后运行：

```sh
docker compose up -d --build
```

Caddy 提供 HTTPS，数据保存在 Docker 数据卷中。默认域名 `halo.localhost` 使用本地证书，浏览器需信任该证书。

本地备份前先停止 Halo，再执行 `npm run backup -- ./backups`。恢复时需使用同批数据库及连接密钥，操作步骤见本地 `doc/usage.md`。

## 本地文档

`doc/` 仅在本地保留，不随 Git 仓库提交。

- `doc/usage.md`：使用、部署和备份恢复。
- `doc/implementation-plan.md`：项目设计与实施方案。
