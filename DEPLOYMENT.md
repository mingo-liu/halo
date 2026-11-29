# 部署与备份

[返回 README](README.md)

## Docker 部署

首次部署时，在 `.env` 设置 `HALO_DOMAIN`，将域名指向宿主机，然后运行。已有旧版容器需先完成[工作目录迁移](#迁移旧容器的工作目录)。

```sh
docker compose up -d --build
```

Caddy 提供 HTTPS，数据库保存在 `halo-data` 数据卷中，Agent 工作目录 `/home/node/.halo/workspace` 保存在 `halo-workspace` 数据卷中；重建镜像或重新创建容器会保留这两个卷。默认域名 `halo.localhost` 使用本地证书，浏览器需信任该证书。

## 迁移旧容器的工作目录

旧版容器的工作目录尚未挂载数据卷，首次升级前必须先从旧容器复制文件，再重建。确认复制成功后执行后续命令：

```sh
migration_dir="$PWD/backups/workspace-before-volume-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$migration_dir" &&
docker compose stop halo &&
docker compose cp halo:/home/node/.halo/workspace/. "$migration_dir" &&
docker compose build halo &&
docker compose run --rm --no-deps --user root \
	-v "$migration_dir:/restore:ro" halo \
	sh -c 'cp -a /restore/. /home/node/.halo/workspace/ && chown -R node:node /home/node/.halo/workspace' &&
docker compose up -d
```

## 备份

本地备份前先停止 Halo，再执行 `npm run backup -- ./backups`。每组快照包含 `app.sqlite`、`pi.sqlite`、`connector.key`（如有）及 `workspace/`（如有）。工作目录以外的绝对路径文件和符号链接指向的外部文件需另行备份。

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
