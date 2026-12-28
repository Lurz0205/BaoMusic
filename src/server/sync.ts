import { Express, Request, Response, NextFunction } from 'express';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

const DEFAULT_ALLOWED_ORIGIN_PATTERNS: RegExp[] = [
  /^https:\/\/[a-z0-9-]+\.onrender\.com$/i,
  /^https:\/\/[a-z0-9-]+\.run\.app$/i,
  /^http:\/\/localhost(:\d+)?$/i,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/i,
];

function isAllowedOrigin(origin: string): boolean {
  if (config.allowedOrigins.includes('*') || config.allowedOrigins.includes(origin)) {
    return true;
  }
  return DEFAULT_ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

/**
 * Enables safe cross-origin access so both the Render dashboard and AI Studio preview
 * can control and stay in sync with the SAME single bot backend without running two
 * competing Discord bot instances.
 */
export function registerCorsMiddleware(app: Express): void {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Dashboard-Key');
      res.setHeader('Access-Control-Max-Age', '86400');
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }

    next();
  });
}

/**
 * Optional API key guard for mutating endpoints when DASHBOARD_API_KEY is configured.
 */
export function requireDashboardKeyIfConfigured(req: Request, res: Response, next: NextFunction): void {
  if (!config.dashboardApiKey) return next();
  const headerKey = typeof req.headers['x-dashboard-key'] === 'string' ? req.headers['x-dashboard-key'].trim() : '';
  if (headerKey === config.dashboardApiKey) return next();
  res.status(401).json({ success: false, message: 'Thiếu hoặc sai khóa truy cập DASHBOARD_API_KEY.' });
}

export interface SyncHub {
  registerEventsRoute: (app: Express) => void;
  broadcast: (reason?: string) => void;
  closeAll: () => void;
}

const MAX_SSE_CLIENTS = 50;

/**
 * Lightweight Server-Sent Events hub that pushes live bot & queue state to every
 * open dashboard tab simultaneously (Render, AI Studio, desktop, mobile).
 */
export function createSyncHub(getSnapshot: () => unknown): SyncHub {
  const clients = new Set<Response>();
  let debounceTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;

  const ensureHeartbeat = () => {
    if (heartbeatTimer || clients.size === 0) return;
    heartbeatTimer = setInterval(() => {
      if (clients.size === 0) {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        return;
      }
      const payload = `event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`;
      for (const res of clients) {
        try {
          res.write(payload);
        } catch {
          clients.delete(res);
        }
      }
    }, 15_000);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  };

  const flushBroadcast = () => {
    debounceTimer = null;
    if (clients.size === 0) return;
    const payload = `event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  };

  const broadcast = () => {
    if (clients.size === 0 || debounceTimer) return;
    debounceTimer = setTimeout(flushBroadcast, 80);
  };

  const registerEventsRoute = (app: Express) => {
    app.get('/api/events', (req: Request, res: Response) => {
      if (clients.size >= MAX_SSE_CLIENTS) {
        return res.status(503).json({ success: false, message: 'Quá nhiều kết nối đồng bộ đồng thời.' });
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      clients.add(res);
      ensureHeartbeat();

      try {
        res.write(`event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`);
      } catch {
        clients.delete(res);
        return;
      }

      const cleanup = () => {
        clients.delete(res);
        if (clients.size === 0 && heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };

      req.on('close', cleanup);
      res.on('error', cleanup);
    });
  };

  const closeAll = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    clients.clear();
    logger.info('Closed all SSE dashboard clients.');
  };

  return { registerEventsRoute, broadcast, closeAll };
}
