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

# --- Stage 2: Slim runtime with ffmpeg + latest yt-dlp (pip, NOT apt) + Node 22 JS runtime ---
FROM node:22-slim AS runner

ENV NODE_ENV=production \
    PORT=3000 \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    NODE_OPTIONS="--max-old-space-size=384"

# Install ffmpeg, python3 + pip (to install latest yt-dlp[default]), ca-certificates, and curl.
# Deliberately do NOT install yt-dlp from apt (Debian packages are always outdated for YouTube).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      python3 \
      python3-pip \
      ca-certificates \
      curl \
    && pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]" \
    && yt-dlp --version \
    && ffmpeg -version | head -n 1 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install production-only dependencies (includes @discordjs/voice + @snazzah/davey native prebuilds)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled frontend + server bundle
COPY --from=builder /app/dist ./dist

# Create writable runtime directories for optional uploaded cookies
RUN mkdir -p /app/cookies /app/uploads && chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "dist/server.cjs"]
