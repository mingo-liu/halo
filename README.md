# Halo

Halo 是一个使用 Pi Durable 的个人 Agent。网页支持任务委托、后台执行、公开资料调研、Markdown 报告、笔记审批和定时交付。

## 本地运行

准备 Node.js 24 和 npm。复制 `.env.example` 为 `.env`，设置至少 12 个字符的 `HALO_OWNER_PASSWORD`。

```sh
npm ci
npm run build
npm start
```

打开 http://127.0.0.1:8788，使用刚设置的密码登录。示例配置启用演示模式，可直接体验报告生成和审批。把报告存为笔记后，可在设置里复制笔记编号，在对话中输入 `更新笔记 <编号> <新内容>`，再从任务页或收件箱审批。

接入真实服务时设置 `HALO_DEMO=0`、`OPENAI_API_KEY` 和 `TAVILY_API_KEY`。如需更换模型，设置 `HALO_MODEL` 为 Pi 的 OpenAI 模型目录中可用的 ID。公开资料的检索词和链接会发送给 Tavily，当前任务的上下文会发送给模型供应商。

开发时可分别运行 `npm run dev` 和 `npm run dev:web`，通过 Vite 的开发地址打开网页。运行 `npm run check` 和 `npm test` 验证类型、接口和任务恢复。

## 单机部署与备份

使用 Docker Compose 部署时，在 `.env` 设置 `HALO_DOMAIN`，将域名指向宿主机，然后运行 `docker compose up -d --build`。Caddy 提供 HTTPS，Halo 服务单独持有数据卷。默认的 `halo.localhost` 使用 Caddy 本地证书，浏览器需要信任该证书。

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
