FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY apps ./apps
COPY packages ./packages
RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim
ENV NODE_ENV=production HALO_HOST=0.0.0.0 HALO_DATA_DIR=/data
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ripgrep socat && rm -rf /var/lib/apt/lists/*
RUN mkdir -m 0700 /data && chown node:node /data
RUN mkdir -p /home/node/.halo/workspace && chown -R node:node /home/node/.halo && chmod 0700 /home/node/.halo/workspace
COPY --from=build --chown=node:node /app/ ./
USER node
EXPOSE 8788
CMD ["node", "apps/server/main.ts"]
