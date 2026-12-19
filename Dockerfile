# ── 构建阶段 ──
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json tsconfig.web.json vite.config.ts vite.share.config.ts ./
COPY src ./src
COPY web ./web
RUN npm run build

# ── 运行阶段 ──
FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache ripgrep
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force && rm -f package-lock.json
COPY --from=builder /app/dist ./dist
ENV VAULT_PATH=/vault \
    SNAPSHOT_DIR=/snapshots \
    PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD sh -c 'wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1'
CMD ["node", "dist/index.js"]
