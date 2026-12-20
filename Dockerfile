FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig*.json ./
RUN npm ci
COPY .oxlintrc.json ./
COPY apps ./apps
COPY packages ./packages
RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim
ENV NODE_ENV=production HALO_HOST=0.0.0.0 HALO_DATA_DIR=/data
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ripgrep socat && rm -rf /var/lib/apt/lists/*
RUN mkdir -m 0700 /data && chown node:node /data
RUN mkdir -p /home/node/.halo/workspace && chown -R node:node /home/node/.halo && chmod 0700 /home/node/.halo/workspace
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/server ./apps/server
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/dist/web ./dist/web
USER node
EXPOSE 8788
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HALO_PORT || 8788) + '/health').then(r => process.exit(r.status === 200 ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "apps/server/main.ts"]
