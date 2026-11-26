# Halo

Halo 是一个使用 Pi Durable 的个人 Agent。网页支持任务委托、后台执行、公开资料调研、Markdown 报告、笔记审批和定时交付。

## 本地运行

准备 Node.js 24 和 npm。复制 `.env.example` 为 `.env`，填写 `OPENAI_API_KEY`、模型名和 API 地址。

```sh
npm ci
npm run build
npm start
```

打开 http://127.0.0.1:8788，直接进入个人工作台，无需登录。默认使用真实模型。把报告存为笔记后，可在设置里复制笔记编号，在对话中输入 `更新笔记 <编号> <新内容>`，再从任务页或收件箱审批。

输入框左侧的“＋”支持添加 PDF、Word（DOCX）、UTF-8 文本/代码和 PNG、JPEG、WebP、GIF 图片；可以只发送附件。每条消息最多 5 个文件，单个文件不超过 5 MB，总计不超过 20 MB。PDF 最多 500 页，提取后的文档文字最多 100 万字符，较长文件可由 Halo 分段读取。附件随消息保存在 `app.sqlite`，可从消息卡片下载，删除会话时一并清理，现有数据库备份也会包含附件。

普通文字、代码、DOCX 和 PDF 正文由 Halo 后端提取并保存，模型通过 `read_attachment` 分段读取。PDF 会记录未提取到文字的页码（可能是扫描页，也可能是空白页），Agent 通过 `analyze_pdf` 将原始 PDF 发给供应商分析。需要分析 PDF 图表、图片或布局时，即使已有正文，也使用这个工具；可直接提问“分析附件第 2 页的图表”。供应商返回的是针对问题的分析，不会替换 Halo 保存的提取文字。解析失败或超出供应商限制时会说明，无法读取的视觉内容不会当作已读取。DOCX 的本地解析仅含文字，需要查看其中图片或图表时请改传 PDF 或图片。

PDF 分析沿用当前模型、API 地址和密钥，独立调用 `/responses`，因此供应商或代理必须支持 Responses API 的 PDF 文件输入，普通聊天仍可使用 Chat Completions。OpenAI 兼容接口直接接收内联 PDF；DeepSeek 官方的 `deepseek-flash` 先通过 Files API 做图文混排解析，再引用文件编号。DeepSeek 文件设置 1 小时有效期，分析结束后请求删除；取消或清理失败时仍依赖有效期清除。演示模式不调用供应商分析 PDF。独立 PDF 分析和上传解析费用以供应商账单为准，目前不计入主会话的 token 统计。[OpenAI 文件输入](https://developers.openai.com/api/docs/guides/file-inputs)、[DeepSeek 文件解析](https://api-docs.deepseek.com/zh-cn/guides/document_parsing/)

图片直接交给支持视觉的模型识别，Halo 不先做 OCR。DeepSeek Flash 使用其当前的[原生视觉能力](https://api-docs.deepseek.com/guides/vision/)。使用远程模型时，本地提取的文字仍会发送给供应商；PDF 视觉分析则发送原文件。

接入真实服务时设置 `HALO_DEMO=0` 和 `OPENAI_API_KEY`。`HALO_MODEL` 填写服务支持的模型 ID，默认是 `gpt-6-sol`。用 `OPENAI_BASE_URL` 指定 API 地址，例如 `https://api.openai.com/v1`。默认 `HALO_MODEL_API=responses`，Chat Completions 兼容服务设置为 `HALO_MODEL_API=chat-completions`。自定义模型的费用统计仅记录 token 用量，金额需以供应商账单为准。网页搜索通过同一模型服务的 `/responses` 接口执行，服务需要支持搜索工具并返回来源。默认使用原生 `web_search` 工具。 [OpenAI 网页搜索文档](https://developers.openai.com/api/docs/guides/tools-web-search)

DeepSeek 官方 API 使用 `OPENAI_BASE_URL=https://api.deepseek.com`、`HALO_MODEL=deepseek-flash` 和 `HALO_MODEL_API=chat-completions`。Halo 会为该服务和模型自动声明 `deepseek_web_search` 与 `deepseek_read_url`，普通对话仍使用配置的 Chat Completions 接口。DeepSeek Flash 的联网工具由服务端模型决定是否调用；Halo 仍要求返回已完成的工具调用及公开来源，才视为搜索成功。此适配按官方域名和模型 ID 识别；代理服务需支持默认的 `web_search` 协议。[DeepSeek 联网工具文档](https://api-docs.deepseek.com/guides/web_tools/)

模型连接目前通过服务端 `.env` 配置，修改后重启服务生效。尚未提供网页模型配置或厂商订阅授权接入。设置页目前管理个人偏好和笔记。

设置页的“外观”支持浅色、深色、跟随系统和四种主题色，立即生效并保存在当前浏览器。同一浏览器的其他 Halo 标签页会同步外观；关闭浏览器本地存储时仍可切换，但刷新后恢复默认。

“第三方连接”首批支持 GitHub。创建 fine-grained personal access token，只选择需要访问的仓库，并为 Metadata 和 Issues 授予只读权限；在设置中输入后，Halo 会实际校验账号，再加密保存令牌。支持检查连接、替换令牌和断开连接。可在对话中要求“列出我的 GitHub 仓库”或“读取 owner/repo 的 Issue”。工具仅向 GitHub 官方 API 发起读取请求，结果可能包含私有数据，并会发送给配置的模型服务。令牌不会交给模型或返回网页。断开连接删除本地凭据；撤销 GitHub 令牌需前往 GitHub 设置。

连接加密密钥位于数据目录的 `connector.key`，仅服务进程所属用户可读写。备份命令会一并保存该文件，恢复连接时需与同批数据库共同恢复。密钥和密文均在同一数据目录中，加密不防护已取得整个数据目录访问权的人；实例仍应仅在本机或有访问控制的私有网络中使用。

“权限中心”管理公开搜索、来源读取和 GitHub 读取的允许、每次询问、禁止策略，笔记覆盖可设为每次审批或禁止。默认允许公开搜索，GitHub 每次询问，覆盖笔记每次审批。询问会让任务在执行工具前暂停，授权绑定本次调用的参数，GitHub 授权还绑定当前连接；请求保存在 SQLite 中，重启后仍可在收件箱、任务详情或设置中处理。授权有效期为一天，拒绝、过期或停止任务后不会执行。禁止某类操作会拒绝其待处理授权；正在读取的结果也会在交给模型前重新校验。已发送的外部请求无法撤回。将策略改为允许不会自动批准已经暂停的操作。

“数据管理”支持导出记忆 JSON、导入记忆、导出业务数据 NDJSON 和重置工作台。记忆导入先预览，再追加笔记；可选择覆盖回答偏好。同一次提交重试不会重复导入。单份记忆 JSON 最多 8 MB、2000 篇笔记，每篇正文最多 60000 字符，格式如下：

```json
{
  "version": 1,
  "notes": [{ "title": "示例笔记", "markdown": "需要记住的内容" }],
  "preferences": { "language": "简体中文", "format": "简洁", "topics": "数据库" }
}
```

业务导出按 NDJSON 逐行输出版本清单、全部业务记录和可见会话历史，包含附件原文件的 Base64 数据，最后以 `{"kind":"end","completed":true}` 标记完整结束。导出不受网页最近 200 项任务的展示限制。业务导出不包含连接令牌、连接加密密钥或 Pi 底层检查点，也不用于恢复任务执行状态；恢复整个实例仍使用下方的数据库快照。浏览器通过文件下载保存导出，较大文件需要相应的可用内存。

业务导出和重置要求没有活跃任务或其他正在处理的写请求。操作期间暂停新任务调度和数据修改，结束后恢复。重置必须在确认框中输入 `重置 Halo`，并删除两个数据库中的记录、附件、连接凭据和服务端偏好；浏览器外观设置仍由本地存储管理。新工作台启动失败时恢复原数据；文件恢复失败时健康检查返回 503，需检查服务日志及数据目录中的 `.reset-` 文件夹。此功能不会被安装或更新流程自动调用。

每次任务开始时，Halo 都会向模型提供服务器当前时间、时区、本地日期和星期，供日期与时间问题直接使用；同一会话的新任务也会刷新时间。默认时区跟随服务器运行环境，可通过 `TZ` 环境变量配置，例如 `TZ=Asia/Singapore`。

最近对话右侧的菜单支持置顶、重命名、归档和删除。通过侧栏的“已归档”入口查看或恢复归档对话。删除需确认，并要求先停止该会话的活跃任务；删除会清理 Halo 中的会话、相关任务和报告，保留已存为笔记的内容。Pi Durable 当前没有逐会话清除接口，其底层运行日志仍保留在 `pi.sqlite` 中。

开发时可分别运行 `npm run dev` 和 `npm run dev:web`，通过 Vite 的开发地址打开网页。运行 `npm run check` 和 `npm test` 验证类型、接口和任务恢复。

## 单机部署与备份

使用 Docker Compose 部署时，在 `.env` 设置 `HALO_DOMAIN`，将域名指向宿主机，然后运行 `docker compose up -d --build`。Caddy 提供 HTTPS，Halo 服务单独持有数据卷。默认的 `halo.localhost` 使用 Caddy 本地证书，浏览器需要信任该证书。

Halo 不提供登录验证，任何能访问实例的人都可以读取数据和执行任务。请部署在本机或私有网络；需要公网访问时，在反向代理层配置访问控制。写请求仍校验请求标识和来源，这项校验不限制实例的访问者。

`app.sqlite` 保存业务状态，`pi.sqlite` 保存会话和任务检查点。先关闭 Halo，再运行 `npm run backup -- ./backups`，可将两份库保存为一组快照。Compose 部署可以暂停应用后通过一次性容器备份数据卷：

```sh
mkdir -p backups
docker compose stop halo
docker compose run --rm --no-deps --user root -v "$PWD/backups:/backups" halo \
  sh -c 'backup_path=$(node apps/server/backup.ts /backups) &&
    chown -R "$1" "$backup_path" && printf "%s\n" "$backup_path"' sh "$(id -u):$(id -g)"
docker compose start halo
```

恢复时停止 Halo，将同一批次的两个快照复制进一个空数据目录或新数据卷，再重新启动。

[项目设计与实施方案](doc/implementation-plan.md)
