import express from 'express';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import multer from 'multer';
import ffmpegStatic from 'ffmpeg-static';
import { createServer as createViteServer } from 'vite';
import { config } from './src/config/index.js';
import {
  collectRuntimeDiagnostics,
  ensureYtDlp,
  getYtDlpVersion,
  logStartupDiagnostics,
} from './src/extractor/index.js';
import {
  startBot,
  stopBot,
  getBotStatus,
  getBotClient,
  setBotStateChangeListener,
} from './src/music/bot-client.js';
import { getLastVoiceEvent } from './src/music/voice-diagnostics.js';
import { playerManager } from './src/music/PlayerManager.js';
import { registerHealthRoutes } from './src/server/health.js';
import {
  createSyncHub,
  registerCorsMiddleware,
  requireDashboardKeyIfConfigured,
} from './src/server/sync.js';
import { logger } from './src/utils/logger.js';

dotenv.config();

// Fallback ffmpeg location for local dev when system ffmpeg is absent
if (!process.env.FFMPEG_PATH && ffmpegStatic) {
  process.env.FFMPEG_PATH = ffmpegStatic;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

function sanitizeEnvValue(val: string): string {
  return val.replace(/[\r\n"]/g, '').trim();
}

async function bootstrap() {
  const app = express();
  const PORT = config.port;

  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ limit: '2mb' }));

  // --- CORS for two-way sync across Render & AI Studio preview ---
  registerCorsMiddleware(app);

  // Build unified snapshot shared by /api/state and SSE /api/events
  const getConfigPayload = () => ({
    isConfigured: config.isConfigured,
    hasCookies: config.hasCookies,
    clientId: config.clientId,
    cookiePath: config.cookiePath,
    tokenSet: config.token.length > 0,
    dashboardUrl: config.dashboardUrl,
    keyProtected: config.dashboardApiKey.length > 0,
  });

  const getGuildsPayload = () => {
    const client = getBotClient();
    if (!client) return [];
    return client.guilds.cache.map((guild) => ({
      id: guild.id,
      name: guild.name,
      channels: guild.channels.cache
        .filter((c) => c.type === 2)
        .map((c) => ({ id: c.id, name: c.name })),
      textChannels: guild.channels.cache
        .filter((c) => c.type === 0)
        .map((c) => ({ id: c.id, name: c.name })),
    }));
  };

  const getSnapshot = () => ({
    timestamp: Date.now(),
    status: getBotStatus(),
    queues: playerManager.listStates(),
    config: getConfigPayload(),
    guilds: getGuildsPayload(),
  });

  const syncHub = createSyncHub(getSnapshot);
  const unsubscribeQueues = playerManager.subscribe(() => syncHub.broadcast('queue'));
  setBotStateChangeListener(() => syncHub.broadcast('discord'));

  // --- Lightweight Health Endpoint (registered first) ---
  registerHealthRoutes(app);

  // --- Real-time SSE Sync Stream ---
  syncHub.registerEventsRoute(app);

  // --- API ENDPOINTS ---

  app.get('/api/state', (_req, res) => {
    res.json(getSnapshot());
  });

  app.get('/api/config', (_req, res) => {
    res.json(getConfigPayload());
  });

  app.post('/api/config', requireDashboardKeyIfConfigured, async (req, res) => {
    const rawToken = typeof req.body?.token === 'string' ? req.body.token : '';
    const rawClientId = typeof req.body?.clientId === 'string' ? req.body.clientId : '';
    const token = sanitizeEnvValue(rawToken);
    const clientId = sanitizeEnvValue(rawClientId);

    if (!token || !clientId) {
      return res.status(400).json({ success: false, message: 'Thiếu Token hoặc Client ID!' });
    }

    try {
      const envPath = path.join(process.cwd(), '.env');
      const envContent = [
        `BOT_TOKEN="${token}"`,
        `CLIENT_ID="${clientId}"`,
        `YTDLP_COOKIES_PATH="${sanitizeEnvValue(config.cookiePath)}"`,
        `PORT=${config.port}`,
        '',
      ].join('\n');

      fs.writeFileSync(envPath, envContent, { encoding: 'utf8', mode: 0o600 });
      config.updateCredentials(token, clientId);

      logger.success('New bot credentials saved to .env.');

      await stopBot();
      const botStarted = await startBot();
      syncHub.broadcast('config');

      res.json({
        success: true,
        message:
          'Cập nhật cấu hình thành công! ' +
          (botStarted ? 'Bot đã kết nối lại.' : 'Đang chờ khởi động bot.'),
      });
    } catch (err: any) {
      logger.error('Failed to update credentials or restart bot:', err);
      res.status(500).json({ success: false, message: `Lỗi lưu cấu hình: ${err.message}` });
    }
  });

  // Cookie management endpoints
  app.get('/api/settings/cookies', (_req, res) => {
    const resolved = config.resolvedCookieSource;
    const cookieFile = config.cookieFileInfo;
    let lastUpdated: string | null = null;

    if (resolved.path && fs.existsSync(resolved.path)) {
      try {
        lastUpdated = fs.statSync(resolved.path).mtime.toISOString();
      } catch {
        lastUpdated = null;
      }
    }

    res.json({
      exists: resolved.source !== 'none',
      source: resolved.source,
      lastUpdated,
      path: config.cookiePath,
      hasBase64: config.hasBase64Cookies,
      cookieFile,
      priority:
        'File cookies/cookie.txt được ưu tiên nếu mới hơn lúc khởi động; xóa file để quay về YTDLP_COOKIES_BASE64.',
    });
  });

  app.delete('/api/settings/cookies', requireDashboardKeyIfConfigured, (_req, res) => {
    try {
      const targetPath = config.writableCookiePath;
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        logger.info(`Removed local cookie file at ${config.cookiePath}`);
      }
      syncHub.broadcast('cookies');
      const resolved = config.resolvedCookieSource;
      res.json({
        success: true,
        source: resolved.source,
        message:
          resolved.source === 'base64'
            ? 'Đã xóa file cookies/cookie.txt tạm. Bot đã quay về dùng YTDLP_COOKIES_BASE64.'
            : 'Đã xóa file cookies/cookie.txt.',
      });
    } catch (err: any) {
      logger.error('Failed to delete local cookie file:', err);
      res.status(500).json({ success: false, message: `Lỗi xóa file cookie: ${err.message}` });
    }
  });

  app.post('/api/settings/cookies', requireDashboardKeyIfConfigured, upload.single('cookieFile'), async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Không có file nào được tải lên!' });
    }

    try {
      const content = req.file.buffer.toString('utf8');
      if (!content.trim()) {
        return res.status(400).json({ success: false, message: 'File cookies.txt trống!' });
      }

      const targetPath = config.writableCookiePath;
      const cookieDir = path.dirname(targetPath);
      if (!fs.existsSync(cookieDir)) {
        fs.mkdirSync(cookieDir, { recursive: true });
      }

      fs.writeFileSync(targetPath, req.file.buffer, { mode: 0o600 });
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // Ignore on filesystems that don't support chmod
      }

      logger.success(`Updated cookies.txt at ${config.cookiePath}`);
      syncHub.broadcast('cookies');
      res.json({ success: true, message: 'Đã cập nhật file cookies.txt thành công!' });
    } catch (err: any) {
      logger.error('Failed to save cookie file:', err);
      res.status(500).json({ success: false, message: `Lỗi khi lưu file cookie: ${err.message}` });
    }
  });

  app.post('/api/cookie', requireDashboardKeyIfConfigured, async (req, res) => {
    const cookieText = typeof req.body?.cookieText === 'string' ? req.body.cookieText : '';
    if (!cookieText.trim()) {
      return res.status(400).json({ success: false, message: 'Nội dung cookie trống!' });
    }

    try {
      const targetPath = config.writableCookiePath;
      const cookieDir = path.dirname(targetPath);
      if (!fs.existsSync(cookieDir)) {
        fs.mkdirSync(cookieDir, { recursive: true });
      }

      fs.writeFileSync(targetPath, cookieText, { encoding: 'utf8', mode: 0o600 });
      logger.success(`Custom cookies.txt saved to ${config.cookiePath}`);
      syncHub.broadcast('cookies');
      res.json({ success: true, message: 'Lưu cookie.txt thành công!' });
    } catch (err: any) {
      logger.error('Failed to save cookie file:', err);
      res.status(500).json({ success: false, message: `Lỗi ghi file cookie: ${err.message}` });
    }
  });

  app.get('/api/status', (_req, res) => {
    res.json(getBotStatus());
  });

  app.get('/api/diagnostics', async (_req, res) => {
    try {
      const diag = await collectRuntimeDiagnostics();
      const status = getBotStatus();
      const client = getBotClient();
      res.json({
        ...diag,
        discord: {
          online: status.online,
          username: status.username,
          tag: client?.user?.tag || null,
          guildsCount: status.guildsCount,
          latency: status.latency,
          lastVoiceEvent: getLastVoiceEvent(),
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err?.message || String(err) });
    }
  });

  app.post('/api/restart-bot', requireDashboardKeyIfConfigured, async (_req, res) => {
    try {
      await stopBot();
      await startBot();
      syncHub.broadcast('restart');
      res.json({ success: true, message: 'Đã khởi động lại bot' });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/guilds', (_req, res) => {
    const client = getBotClient();
    if (!client) return res.status(503).json({ success: false, message: 'Bot chưa kết nối' });
    res.json(getGuildsPayload());
  });

  app.get('/api/queues', (_req, res) => {
    res.json(playerManager.listStates());
  });

  app.post('/api/control', requireDashboardKeyIfConfigured, (req, res) => {
    const { guildId, action, value } = req.body || {};

    if (!guildId || !action) {
      return res.status(400).json({ success: false, message: 'Thiếu guildId hoặc hành động điều khiển!' });
    }

    const queue = playerManager.get(guildId);
    if (!queue) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy hàng đợi cho server này!' });
    }

    try {
      if (action === 'previous') {
        const ok = queue.previous();
        return res.json({
          success: ok,
          message: ok ? 'Đã quay lại bài hát trước đó!' : 'Không có bài trước đó.',
        });
      }
      if (action === 'skip') {
        queue.skip();
        return res.json({ success: true, message: 'Đã bỏ qua bài hát hiện tại!' });
      }
      if (action === 'pause') {
        queue.pause();
        return res.json({ success: true, message: 'Đã tạm dừng trình phát nhạc!' });
      }
      if (action === 'resume') {
        queue.resume();
        return res.json({ success: true, message: 'Đã tiếp tục phát nhạc!' });
      }
      if (action === 'stop') {
        queue.stop();
        return res.json({ success: true, message: 'Đã dừng phát và làm trống hàng đợi!' });
      }
      if (action === 'volume') {
        const vol = parseInt(String(value), 10);
        if (!Number.isNaN(vol)) {
          queue.setVolume(vol);
          return res.json({
            success: true,
            message: `Đã đặt âm lượng ${queue.volume}%${queue.currentResource?.volume ? '' : ' (áp dụng từ bài tiếp theo để giữ Opus passthrough sạch tiếng)'}`,
          });
        }
      }
      if (action === 'bassboost') {
        const db = parseInt(String(value), 10);
        if (!Number.isNaN(db)) {
          queue.setBassBoost(db);
          return res.json({
            success: true,
            message:
              queue.bassBoostDb > 0
                ? `Đã bật Bass +${queue.bassBoostDb}dB (kèm pre-gain & alimiter, áp dụng từ bài tiếp theo).`
                : 'Đã tắt Bass Boost (áp dụng từ bài tiếp theo).',
          });
        }
      }
      if (action === 'normalize') {
        queue.setNormalize(Boolean(value));
        return res.json({
          success: true,
          message: queue.normalize
            ? 'Đã bật chuẩn hóa âm lượng (loudnorm, áp dụng từ bài tiếp theo).'
            : 'Đã tắt chuẩn hóa âm lượng (áp dụng từ bài tiếp theo).',
        });
      }
      if (action === 'loop') {
        if (value === 'off' || value === 'track' || value === 'queue') {
          queue.setLoopMode(value);
          return res.json({ success: true, message: `Đã đổi chế độ lặp thành ${value.toUpperCase()}` });
        }
      }
      if (action === '247') {
        queue.set247(Boolean(value));
        return res.json({ success: true, message: 'Đã cập nhật chế độ 24/7' });
      }
      if (action === 'shuffle') {
        queue.shuffle();
        return res.json({ success: true, message: 'Đã xáo trộn hàng chờ!' });
      }
      res.status(400).json({ success: false, message: 'Hành động không hợp lệ' });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/music/play', requireDashboardKeyIfConfigured, async (req, res) => {
    const { guildId, query, voiceChannelId, textChannelId } = req.body || {};
    if (!guildId || !query) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin!' });
    }

    try {
      const client = getBotClient();
      if (!client) throw new Error('Bot chưa kết nối!');

      const guild = client.guilds.cache.get(guildId);
      if (!guild) throw new Error('Không tìm thấy server!');

      let queue = playerManager.get(guildId);

      if (!queue) {
        if (!voiceChannelId) throw new Error('Thiếu kênh thoại để join!');

        const { joinVoiceChannel } = await import('@discordjs/voice');
        const channel = guild.channels.cache.get(voiceChannelId);
        if (!channel || channel.type !== 2) throw new Error('Kênh thoại không hợp lệ!');

        const connection = joinVoiceChannel({
          channelId: channel.id,
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
          selfDeaf: true,
          selfMute: false,
        });

        queue = playerManager.create(
          guild.id,
          guild.name,
          connection,
          channel.id,
          channel.name,
          textChannelId || undefined
        );
      } else if (textChannelId) {
        queue.textChannelId = textChannelId;
      }

      const { Track } = await import('./src/music/Track.js');
      const tracks = await Track.from(String(query), { username: 'Dashboard' });
      if (tracks.length === 0) throw new Error('Không tìm thấy kết quả!');

      await queue.addTracks(tracks);
      syncHub.broadcast('play');

      res.json({
        success: true,
        message: `Đã thêm: ${tracks[0].title}${tracks.length > 1 ? ` và ${tracks.length - 1} bài khác` : ''}`,
      });
    } catch (err: any) {
      logger.error('API Play Error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/deploy-commands', requireDashboardKeyIfConfigured, async (_req, res) => {
    try {
      const { deploySlashCommands } = await import('./src/utils/deploy-commands.js');
      const result = await deploySlashCommands();
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/settings/update-ytdlp', requireDashboardKeyIfConfigured, async (_req, res) => {
    try {
      logger.info('Manual yt-dlp update requested from dashboard');
      const binaryPath = await ensureYtDlp(true);
      const version = await getYtDlpVersion();
      res.json({
        success: true,
        message: `Đã cập nhật yt-dlp lên phiên bản mới nhất: ${version}`,
        path: binaryPath,
        version,
      });
    } catch (err: any) {
      logger.error('Manual yt-dlp update failed:', err);
      res.status(500).json({ success: false, message: `Lỗi cập nhật yt-dlp: ${err.message}` });
    }
  });

  app.get('/api/settings/ytdlp-version', async (_req, res) => {
    try {
      const version = await getYtDlpVersion();
      res.json({ version });
    } catch {
      res.status(500).json({ version: 'Unknown' });
    }
  });

  // Always return JSON 404 for unknown /api/* endpoints instead of falling through to SPA HTML
  app.use('/api', (req, res) => {
    res.status(404).json({ success: false, message: `API endpoint not found: ${req.originalUrl}` });
  });

  // --- Vite Middleware / Static Production Assets ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.success(`Server listening on http://0.0.0.0:${PORT} (health: /health)`);

    // Do not block port binding/health checks while initializing yt-dlp & Discord
    void (async () => {
      try {
        await ensureYtDlp(false);
        await logStartupDiagnostics();
        await startBot();
        syncHub.broadcast('startup');
      } catch (err) {
        logger.error('Startup sequence failed:', err);
      }
    })();
  });

  // Graceful shutdown for Render/Docker SIGTERM & Ctrl+C SIGINT
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    unsubscribeQueues();
    setBotStateChangeListener(null);
    syncHub.closeAll();
    try {
      await stopBot();
    } catch (err) {
      logger.error('Error during bot shutdown:', err);
    }
    server.close(() => {
      logger.info('HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection:', reason);
});
process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
});

void bootstrap();
