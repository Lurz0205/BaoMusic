import express from 'express';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { config } from './src/config/index.js';
import {
  getBotClient,
  getBotStatus,
  setBotStateChangeListener,
  startBot,
  stopBot,
} from './src/music/bot-client.js';
import { getLavalinkNodesStatus } from './src/music/lavalink.js';
import { playerManager } from './src/music/PlayerManager.js';
import { Track } from './src/music/Track.js';
import { registerHealthRoutes } from './src/server/health.js';
import {
  createSyncHub,
  registerCorsMiddleware,
  requireDashboardKeyIfConfigured,
} from './src/server/sync.js';
import { logger } from './src/utils/logger.js';

dotenv.config();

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

  // Unified snapshot shared by /api/state and SSE /api/events
  const getConfigPayload = () => ({
    isConfigured: config.isConfigured,
    clientId: config.clientId,
    tokenSet: config.token.length > 0,
    dashboardUrl: config.dashboardUrl,
    keyProtected: config.dashboardApiKey.length > 0,
    searchSource: config.searchSource,
    nodesCount: config.lavalinkNodes.length,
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
    nodes: getLavalinkNodesStatus(),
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

  app.get('/api/nodes', (_req, res) => {
    res.json({ nodes: getLavalinkNodesStatus() });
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

  app.get('/api/status', (_req, res) => {
    res.json(getBotStatus());
  });

  app.get('/api/diagnostics', (_req, res) => {
    const status = getBotStatus();
    const client = getBotClient();
    const nodes = getLavalinkNodesStatus();
    res.json({
      environment: config.environmentInfo,
      nodeVersion: process.version,
      audioEngine: 'NodeLink / Lavalink v4 (Shoukaku)',
      searchSource: config.searchSource,
      secrets: config.secretsPresence,
      nodes,
      discord: {
        online: status.online,
        username: status.username,
        tag: client?.user?.tag || null,
        guildsCount: status.guildsCount,
        latency: status.latency,
      },
    });
  });

  app.post('/api/restart-bot', requireDashboardKeyIfConfigured, async (_req, res) => {
    try {
      await stopBot();
      await startBot();
      syncHub.broadcast('restart');
      res.json({ success: true, message: 'Đã khởi động lại bot & kết nối NodeLink' });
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

  app.post('/api/control', requireDashboardKeyIfConfigured, async (req, res) => {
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
        const ok = await queue.previous();
        return res.json({
          success: ok,
          message: ok ? 'Đã quay lại bài hát trước đó!' : 'Không có bài trước đó.',
        });
      }
      if (action === 'skip') {
        const ok = await queue.skip();
        return res.json({ success: ok, message: ok ? 'Đã bỏ qua bài hát hiện tại!' : 'Không có bài đang phát.' });
      }
      if (action === 'pause') {
        await queue.pause();
        return res.json({ success: true, message: 'Đã tạm dừng trình phát nhạc!' });
      }
      if (action === 'resume') {
        await queue.resume();
        return res.json({ success: true, message: 'Đã tiếp tục phát nhạc!' });
      }
      if (action === 'stop') {
        queue.stop();
        return res.json({ success: true, message: 'Đã dừng phát và làm trống hàng đợi!' });
      }
      if (action === 'seek') {
        const sec = parseInt(String(value), 10);
        if (!Number.isNaN(sec)) {
          const ok = await queue.seek(sec);
          return res.json({ success: ok, message: ok ? `Đã tua tới ${sec}s` : 'Bài này không hỗ trợ tua.' });
        }
      }
      if (action === 'volume') {
        const vol = parseInt(String(value), 10);
        if (!Number.isNaN(vol)) {
          queue.setVolume(vol);
          return res.json({ success: true, message: `Đã đặt âm lượng ${queue.volume}%` });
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
                ? `Đã bật Bass +${queue.bassBoostDb} dB (EQ trực tiếp trên NodeLink).`
                : 'Đã tắt Bass Boost.',
          });
        }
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
      return res.status(400).json({ success: false, message: 'Hành động không hợp lệ' });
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

      const existingQueue = playerManager.get(guildId);
      const targetVoiceId = voiceChannelId || existingQueue?.voiceChannelId;
      if (!targetVoiceId) throw new Error('Thiếu kênh thoại để join!');

      const channel = guild.channels.cache.get(targetVoiceId);
      if (!channel || channel.type !== 2) throw new Error('Kênh thoại không hợp lệ!');

      const { tracks, playlistName } = await Track.from(String(query), { username: 'Dashboard' });
      if (tracks.length === 0) throw new Error('Không tìm thấy kết quả!');

      const queue = await playerManager.connect({
        guildId: guild.id,
        guildName: guild.name,
        shardId: guild.shardId,
        voiceChannelId: channel.id,
        channelName: channel.name,
        textChannelId: textChannelId || undefined,
      });

      await queue.addTracks(tracks);
      syncHub.broadcast('play');

      res.json({
        success: true,
        message:
          tracks.length > 1
            ? `Đã thêm playlist "${playlistName || 'Playlist'}" (${tracks.length} bài)`
            : `Đã thêm: ${tracks[0].title}`,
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

    void (async () => {
      try {
        await startBot();
        syncHub.broadcast('startup');
      } catch (err) {
        logger.error('Startup sequence failed:', err);
      }
    })();
  });

  // Graceful shutdown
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
