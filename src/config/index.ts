import dotenv from 'dotenv';
import { LavalinkNodeConfig } from '../types.js';
import { logger } from '../utils/logger.js';

dotenv.config();

/**
 * Decodes Discord Application ID (first base64 segment) from a Bot Token.
 */
function getClientIdFromToken(token: string): string {
  try {
    const parts = token.trim().split('.');
    if (parts.length > 0 && parts[0]) {
      const decoded = Buffer.from(parts[0], 'base64').toString('utf-8');
      if (/^\d{17,21}$/.test(decoded)) {
        return decoded;
      }
    }
  } catch {
    // Ignore malformed token during startup
  }
  return '';
}

function resolveClientId(token: string, envClientId: string): string {
  const cleanToken = token.trim();
  let resolved = envClientId.trim();
  if (cleanToken) {
    const extracted = getClientIdFromToken(cleanToken);
    if (extracted) {
      if (resolved && resolved !== extracted) {
        logger.warn(
          `CLIENT_ID mismatch (${resolved} vs ${extracted}). Using token's application ID ${extracted}.`
        );
      }
      resolved = extracted;
    }
  }
  return resolved;
}

function parseBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

function parsePort(value: unknown, fallback = 2333): number {
  const parsed = parseInt(String(value ?? ''), 10);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return fallback;
}

function normalizeNodeEntry(raw: any, fallbackIndex: number): LavalinkNodeConfig | null {
  if (!raw || typeof raw !== 'object') return null;

  let host = String(raw.host || '').trim();
  let port = raw.port !== undefined ? parsePort(raw.port, 0) : 0;
  let secure = parseBool(raw.secure ?? raw.ssl ?? raw.tls, false);

  // Also allow { url: "host:port" } or { url: "https://host:port" }
  if (!host && typeof raw.url === 'string' && raw.url.trim()) {
    const rawUrl = raw.url.trim();
    if (/^https?:\/\//i.test(rawUrl) || /^wss?:\/\//i.test(rawUrl)) {
      try {
        const parsed = new URL(rawUrl);
        host = parsed.hostname;
        secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:' || secure;
        port = parsed.port ? parsePort(parsed.port, secure ? 443 : 2333) : secure ? 443 : 2333;
      } catch {
        return null;
      }
    } else {
      const idx = rawUrl.lastIndexOf(':');
      if (idx > 0) {
        host = rawUrl.slice(0, idx).trim();
        port = parsePort(rawUrl.slice(idx + 1), 2333);
      } else {
        host = rawUrl;
        port = secure ? 443 : 2333;
      }
    }
  }

  host = host.replace(/^https?:\/\//i, '').replace(/^wss?:\/\//i, '').replace(/\/+$/, '');
  if (!host) return null;

  if (!port) {
    port = secure ? 443 : 2333;
  }

  const password = String(raw.password ?? raw.auth ?? '').trim();
  if (!password) {
    logger.warn(`Skipping NodeLink node "${host}:${port}" because password/auth is missing.`);
    return null;
  }

  const name = String(raw.name || `nodelink-${fallbackIndex + 1}`).trim();
  const group = typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : undefined;

  return { name, host, port, password, secure, group };
}

/**
 * Loads one or more NodeLink / Lavalink v4 nodes from environment variables.
 * Priority:
 * 1. NODELINK_NODES / LAVALINK_NODES (JSON array of { name, host, port, password, secure })
 * 2. Indexed variables: NODELINK_1_HOST / NODELINK_1_PORT / NODELINK_1_PASSWORD / NODELINK_1_SECURE ...
 * 3. Single-node variables: NODELINK_HOST / LAVALINK_HOST, *_PORT, *_PASSWORD, *_SECURE
 */
export function parseLavalinkNodes(): LavalinkNodeConfig[] {
  const nodes: LavalinkNodeConfig[] = [];

  // 1. JSON array in NODELINK_NODES or LAVALINK_NODES
  const rawList = (process.env.NODELINK_NODES || process.env.LAVALINK_NODES || '').trim();
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        parsed.forEach((entry, i) => {
          const normalized = normalizeNodeEntry(entry, nodes.length + i);
          if (normalized) nodes.push(normalized);
        });
      } else {
        logger.warn('NODELINK_NODES / LAVALINK_NODES must be a JSON array.');
      }
    } catch (err: any) {
      logger.error(`Failed to parse NODELINK_NODES / LAVALINK_NODES JSON: ${err?.message || err}`);
    }
  }

  // 2. Indexed env vars (NODELINK_1_* or LAVALINK_1_* .. up to 10)
  if (nodes.length === 0) {
    for (let i = 1; i <= 10; i++) {
      const host = (process.env[`NODELINK_${i}_HOST`] || process.env[`LAVALINK_${i}_HOST`] || '').trim();
      if (!host) continue;
      const normalized = normalizeNodeEntry(
        {
          name: process.env[`NODELINK_${i}_NAME`] || process.env[`LAVALINK_${i}_NAME`] || `nodelink-${i}`,
          host,
          port: process.env[`NODELINK_${i}_PORT`] || process.env[`LAVALINK_${i}_PORT`],
          password: process.env[`NODELINK_${i}_PASSWORD`] || process.env[`LAVALINK_${i}_PASSWORD`],
          secure: process.env[`NODELINK_${i}_SECURE`] || process.env[`LAVALINK_${i}_SECURE`],
          group: process.env[`NODELINK_${i}_GROUP`] || process.env[`LAVALINK_${i}_GROUP`],
        },
        nodes.length
      );
      if (normalized) nodes.push(normalized);
    }
  }

  // 3. Single-node fallback env vars
  if (nodes.length === 0) {
    const singleHost = (process.env.NODELINK_HOST || process.env.LAVALINK_HOST || '').trim();
    if (singleHost) {
      const normalized = normalizeNodeEntry(
        {
          name: process.env.NODELINK_NAME || process.env.LAVALINK_NAME || 'primary',
          host: singleHost,
          port: process.env.NODELINK_PORT || process.env.LAVALINK_PORT,
          password: process.env.NODELINK_PASSWORD || process.env.LAVALINK_PASSWORD,
          secure: process.env.NODELINK_SECURE || process.env.LAVALINK_SECURE,
        },
        0
      );
      if (normalized) nodes.push(normalized);
    }
  }

  return nodes;
}

const initialToken = (process.env.BOT_TOKEN || '').trim();
const initialClientId = resolveClientId(initialToken, process.env.CLIENT_ID || '');
const initialNodes = parseLavalinkNodes();

export const config = {
  token: initialToken,
  clientId: initialClientId,
  port: Math.max(1, parseInt(process.env.PORT || '3000', 10) || 3000),
  lavalinkNodes: initialNodes,
  searchSource: (process.env.NODELINK_SEARCH_SOURCE || process.env.LAVALINK_SEARCH_SOURCE || 'ytsearch').trim(),
  idleLeaveMs: Math.max(10_000, parseInt(process.env.IDLE_LEAVE_MS || '120000', 10) || 120_000),
  emptyChannelLeaveMs: Math.max(5_000, parseInt(process.env.EMPTY_CHANNEL_LEAVE_MS || '30000', 10) || 30_000),
  dashboardUrl: (process.env.DASHBOARD_URL || 'https://baomusic-4rk8.onrender.com').trim(),
  allowedOrigins: (process.env.DASHBOARD_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  dashboardApiKey: (process.env.DASHBOARD_API_KEY || '').trim(),

  updateCredentials(token: string, clientId: string): void {
    this.token = token.replace(/[\r\n"]/g, '').trim();
    this.clientId = resolveClientId(this.token, clientId.replace(/[\r\n"]/g, '').trim());
  },

  refreshNodes(): LavalinkNodeConfig[] {
    this.lavalinkNodes = parseLavalinkNodes();
    return this.lavalinkNodes;
  },

  get isConfigured(): boolean {
    return this.token.length > 0 && this.clientId.length > 0;
  },

  /**
   * Boolean-only presence map for environment secrets. NEVER exposes values.
   */
  get secretsPresence(): {
    BOT_TOKEN: boolean;
    CLIENT_ID: boolean;
    NODELINK_NODES: boolean;
    DASHBOARD_API_KEY: boolean;
    SPOTIFY_CLIENT_ID: boolean;
    SPOTIFY_CLIENT_SECRET: boolean;
  } {
    return {
      BOT_TOKEN: this.token.length > 0,
      CLIENT_ID: this.clientId.length > 0,
      NODELINK_NODES: this.lavalinkNodes.length > 0,
      DASHBOARD_API_KEY: this.dashboardApiKey.length > 0,
      SPOTIFY_CLIENT_ID: Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_ID.trim().length > 0),
      SPOTIFY_CLIENT_SECRET: Boolean(process.env.SPOTIFY_CLIENT_SECRET && process.env.SPOTIFY_CLIENT_SECRET.trim().length > 0),
    };
  },

  get environmentInfo(): {
    nodeEnv: string;
    runtimeHost: 'ai-studio' | 'render' | 'local';
  } {
    const nodeEnv = (process.env.NODE_ENV || 'development').trim();
    const isRender = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_URL);
    const isCloudRun = Boolean(process.env.K_SERVICE);
    const runtimeHost: 'ai-studio' | 'render' | 'local' = isRender
      ? 'render'
      : isCloudRun
        ? 'ai-studio'
        : 'local';
    return { nodeEnv, runtimeHost };
  },
};

const nodeSummary =
  config.lavalinkNodes.length > 0
    ? config.lavalinkNodes.map((n) => `${n.name}(${n.secure ? 'tls' : 'ws'}://${n.host}:${n.port})`).join(', ')
    : 'none';

logger.info(
  `Config loaded | Env: ${config.environmentInfo.nodeEnv} (${config.environmentInfo.runtimeHost}) | Port: ${config.port} | SearchSource: ${config.searchSource} | Nodes(${config.lavalinkNodes.length}): ${nodeSummary} | Secrets: BOT_TOKEN=${config.secretsPresence.BOT_TOKEN}, CLIENT_ID=${config.secretsPresence.CLIENT_ID} | Client ID: ${config.clientId || 'unset'}`
);
