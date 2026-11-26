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

接入真实服务时设置 `HALO_DEMO=0` 和 `OPENAI_API_KEY`。`HALO_MODEL` 填写服务支持的模型 ID，默认是 `gpt-6-sol`。用 `OPENAI_BASE_URL` 指定 API 地址，例如 `https://api.openai.com/v1`。默认 `HALO_MODEL_API=responses`，Chat Completions 兼容服务设置为 `HALO_MODEL_API=chat-completions`。自定义模型的费用统计仅记录 token 用量，金额需以供应商账单为准。网页搜索通过同一模型服务的 `/responses` 接口执行，服务需要支持搜索工具并返回来源。默认使用原生 `web_search` 工具。 [OpenAI 网页搜索文档](https://developers.openai.com/api/docs/guides/tools-web-search)

DeepSeek 官方 API 使用 `OPENAI_BASE_URL=https://api.deepseek.com`、`HALO_MODEL=deepseek-flash` 和 `HALO_MODEL_API=chat-completions`。Halo 会为该服务和模型自动声明 `deepseek_web_search` 与 `deepseek_read_url`，普通对话仍使用配置的 Chat Completions 接口。DeepSeek Flash 的联网工具由服务端模型决定是否调用；Halo 仍要求返回已完成的工具调用及公开来源，才视为搜索成功。此适配按官方域名和模型 ID 识别；代理服务需支持默认的 `web_search` 协议。[DeepSeek 联网工具文档](https://api-docs.deepseek.com/guides/web_tools/)

模型连接目前通过服务端 `.env` 配置，修改后重启服务生效。尚未提供网页模型配置或厂商订阅授权接入。设置页目前管理个人偏好和笔记。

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
