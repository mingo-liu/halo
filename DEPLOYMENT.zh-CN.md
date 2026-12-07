# 部署与备份

[English](DEPLOYMENT.md) · 简体中文

[返回 README](README.zh-CN.md)

## Docker 部署

在仓库根目录运行，确保宿主机的 80、443 端口可用：

```sh
docker compose up -d --build
```

本地部署无需设置 `HALO_DOMAIN`，可在 Docker 宿主机上访问 <https://halo.localhost>；如已设置该变量，则使用配置的域名。本地 HTTPS 需要在宿主机或浏览器中信任 Caddy 的根证书，参见 [Caddy 本地 HTTPS 说明](https://caddyserver.com/docs/automatic-https#local-https)。

如需自定义域名，在仓库根目录的 `.env` 设置 `HALO_DOMAIN`，将域名解析到宿主机，并确保外部可访问 80、443 端口，再运行上述命令。对外开放前需在反向代理层配置访问控制，Halo 没有内置 Web 登录验证。

Caddy 提供 HTTPS，数据库保存在 `halo-data` 数据卷中，Agent 工作目录 `/home/node/.halo/workspace` 保存在 `halo-workspace` 数据卷中；重建镜像或重新创建容器会保留这两个卷。

停止服务使用 `docker compose stop`，再次启动使用 `docker compose start`。

## 备份

本地备份前先停止 Halo，再执行 `npm run backup -- ./backups`。每组快照包含 `app.sqlite`、`pi.sqlite`、`connector.key`（如有）及 `workspace/`（如有）。`.env` 等部署配置、工作目录以外的绝对路径文件及符号链接指向的外部文件需另行备份。

Compose 部署在停止应用后备份两个数据卷；用 root 写入宿主机备份目录时，显式指定应用用户的 HOME：

```sh
mkdir -p backups
docker compose stop halo
docker compose run --rm --no-deps --user root -e HOME=/home/node \
	-v "$PWD/backups:/backups" halo \
	sh -c 'backup_path=$(node apps/server/storage/backup.ts /backups) &&
	  chown -R "$1" "$backup_path" && printf "%s\n" "$backup_path"' sh "$(id -u):$(id -g)"
docker compose start halo
```

## 恢复

恢复前停止 Halo，将同批快照中的两份数据库和连接密钥恢复至数据目录，将 `workspace/` 的内容恢复至 `~/.halo/workspace`。Docker 部署分别恢复至 `/data` 和 `/home/node/.halo/workspace`，并确保这些文件由 `node` 用户拥有，再启动服务。不要使用 `docker compose down -v`，该命令会删除数据卷。
