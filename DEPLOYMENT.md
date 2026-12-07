# Deployment and backups

English · [简体中文](DEPLOYMENT.zh-CN.md)

[Back to README](README.md)

## Docker deployment

Run from the repository root, with ports 80 and 443 available on the host:

```sh
docker compose up -d --build
```

For local deployment, leave `HALO_DOMAIN` unset and open <https://halo.localhost> on the Docker host. If the variable is set, use the configured domain instead. Local HTTPS requires trusting Caddy's root certificate on the host or in your browser. See [Caddy's local HTTPS documentation](https://caddyserver.com/docs/automatic-https#local-https).

To use a custom domain, set `HALO_DOMAIN` in `.env` at the repository root, point the domain to the host, make ports 80 and 443 externally accessible, and run the command above. Configure access control at the reverse proxy before exposing the service publicly. Halo has no built-in web login authentication.

Caddy provides HTTPS. Databases are stored in the `halo-data` volume, while the agent workspace at `/home/node/.halo/workspace` is stored in the `halo-workspace` volume. Both volumes are preserved when rebuilding the image or recreating containers.

Stop the services with `docker compose stop` and start them again with `docker compose start`.

## Backups

For a local backup, stop Halo first, then run `npm run backup -- ./backups`. Each snapshot includes `app.sqlite`, `pi.sqlite`, `connector.key` if present, and `workspace/` if present. Back up deployment configuration such as `.env`, absolute paths outside the workspace, and external files targeted by symbolic links separately.

For Compose deployments, stop the application before backing up the two data volumes. When running as root to write to a host backup directory, explicitly set HOME to the application user's home directory:

```sh
mkdir -p backups
docker compose stop halo
docker compose run --rm --no-deps --user root -e HOME=/home/node \
	-v "$PWD/backups:/backups" halo \
	sh -c 'backup_path=$(node apps/server/storage/backup.ts /backups) &&
	  chown -R "$1" "$backup_path" && printf "%s\n" "$backup_path"' sh "$(id -u):$(id -g)"
docker compose start halo
```

## Recovery

Stop Halo before restoring. Restore both databases and the connection key from the same snapshot to the data directory, and restore the contents of `workspace/` to `~/.halo/workspace`. For Docker deployments, restore to `/data` and `/home/node/.halo/workspace` respectively, ensure that the restored files are owned by the `node` user, then start the service. Do not run `docker compose down -v`; it deletes data volumes.
