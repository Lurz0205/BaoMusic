import { Express } from 'express';
import { getBotStatus } from '../music/bot-client.js';
import { playerManager } from '../music/PlayerManager.js';

/**
 * Registers lightweight health check endpoint for Render Free / uptime monitors.
 */
export function registerHealthRoutes(app: Express): void {
  app.get('/health', (_req, res) => {
    const status = getBotStatus();
    const mem = process.memoryUsage();
    res.status(200).json({
      status: 'ok',
      uptimeSec: Math.floor(process.uptime()),
      botOnline: status.online,
      connectedNodes: status.connectedNodes,
      totalNodes: status.totalNodes,
      activeQueues: playerManager.activeCount,
      rssMb: Math.round(mem.rss / (1024 * 1024)),
    });
  });
}
