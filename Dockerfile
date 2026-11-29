FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY apps ./apps
COPY packages ./packages
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production HALO_HOST=0.0.0.0 HALO_DATA_DIR=/data
WORKDIR /app
RUN mkdir -m 0700 /data && chown node:node /data
RUN mkdir -p /home/node/.halo/workspace && chown -R node:node /home/node/.halo && chmod 0700 /home/node/.halo/workspace
COPY --from=build --chown=node:node /app/ ./
USER node
EXPOSE 8788
CMD ["node", "apps/server/main.ts"]
