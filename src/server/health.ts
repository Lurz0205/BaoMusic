import { Express } from 'express';
import { playerManager } from '../music/PlayerManager.js';
import { getBotStatus } from '../music/bot-client.js';

/**
 * Registers lightweight health check endpoint for Render Free / small VPS uptime monitors.
 * Zero disk I/O, zero external requests, minimal CPU/RAM overhead.
 */
export function registerHealthRoutes(app: Express): void {
  app.get('/health', (_req, res) => {
    const status = getBotStatus();
    const mem = process.memoryUsage();
    res.status(200).json({
      status: 'ok',
      uptimeSec: Math.floor(process.uptime()),
      botOnline: status.online,
      daveLoaded: status.daveLoaded ?? false,
      activeQueues: playerManager.activeCount,
      rssMb: Math.round(mem.rss / (1024 * 1024)),
    });
  });
}
