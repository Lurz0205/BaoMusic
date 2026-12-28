# syntax=docker/dockerfile:1

# --- Stage 1: Build frontend (Vite) & backend bundle (esbuild) ---
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY server.ts ./

RUN npm run build

# --- Stage 2: Ultra-slim runtime (no ffmpeg, no python, no yt-dlp — audio runs on NodeLink) ---
FROM node:22-slim AS runner

ENV NODE_ENV=production \
    PORT=3000 \
    NODE_OPTIONS="--max-old-space-size=256"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
RUN chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "dist/server.cjs"]
