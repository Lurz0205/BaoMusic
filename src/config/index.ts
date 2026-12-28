import path from 'path';
import fs from 'fs';
import os from 'os';
import dotenv from 'dotenv';
import { logger } from '../utils/logger.js';

dotenv.config();

const ROOT_DIR = process.cwd();
const BASE64_COOKIE_RUNTIME_PATH = path.join(os.tmpdir(), 'baomusic-ytdlp-cookies.txt');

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

/**
 * Masks credentials in a proxy URL before logging.
 */
export function maskProxyUrl(proxyUrl: string): string {
  if (!proxyUrl) return '';
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '[configured-proxy]';
  }
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Materializes YTDLP_COOKIES_BASE64 into a restricted (0600) runtime file once.
 * Never logs cookie contents.
 */
function materializeBase64Cookies(rawBase64: string): string | null {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned) return null;

  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf-8');
    if (!decoded.trim()) return null;

    fs.writeFileSync(BASE64_COOKIE_RUNTIME_PATH, decoded, { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(BASE64_COOKIE_RUNTIME_PATH, 0o600);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
    return BASE64_COOKIE_RUNTIME_PATH;
  } catch (err: any) {
    logger.error(`Failed to decode YTDLP_COOKIES_BASE64: ${err?.message || err}`);
    return null;
  }
}

const initialToken = (process.env.BOT_TOKEN || '').trim();
const initialClientId = resolveClientId(initialToken, process.env.CLIENT_ID || '');
const rawCookieBase64 = process.env.YTDLP_COOKIES_BASE64 || '';
const materializedBase64Path = rawCookieBase64 ? materializeBase64Cookies(rawCookieBase64) : null;

export const config = {
  token: initialToken,
  clientId: initialClientId,
  port: Math.max(1, parseInt(process.env.PORT || '3000', 10) || 3000),
  cookiePath: (process.env.YTDLP_COOKIES_PATH || process.env.COOKIE_PATH || 'cookies/cookie.txt').trim(),
  ytdlpProxy: (process.env.YTDLP_PROXY || process.env.YT_PROXY || '').trim(),
  invidiousUrl: (process.env.INVIDIOUS_URL || '').trim().replace(/\/+$/, ''),
  pipedApiUrl: (process.env.PIPED_API_URL || '').trim().replace(/\/+$/, ''),
  cobaltApiUrl: (process.env.COBALT_API_URL || '').trim().replace(/\/+$/, ''),
  audioSourcePriority:
    (process.env.AUDIO_SOURCE_PRIORITY || 'youtube').trim().toLowerCase() === 'soundcloud'
      ? ('soundcloud' as const)
      : ('youtube' as const),
  ytdlpPathOverride: (process.env.YTDLP_PATH || '').trim(),
  ffmpegPathOverride: (process.env.FFMPEG_PATH || '').trim(),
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

  get isConfigured(): boolean {
    return this.token.length > 0 && this.clientId.length > 0;
  },

  /**
   * Writable path used when cookies are uploaded from the Web Dashboard.
   */
  get writableCookiePath(): string {
    return path.isAbsolute(this.cookiePath)
      ? this.cookiePath
      : path.join(ROOT_DIR, this.cookiePath);
  },

  /**
   * Resolves the active cookie file path:
   * 1. If cookies/cookie.txt (or YTDLP_COOKIES_PATH) was uploaded/saved AFTER startup (newer mtime), prefer it.
   * 2. Otherwise prefer YTDLP_COOKIES_BASE64 (if configured).
   * 3. Otherwise use YTDLP_COOKIES_PATH / COOKIE_PATH (default: cookies/cookie.txt) if present.
   */
  get resolvedCookieSource(): { source: 'base64' | 'file' | 'none'; path: string | null } {
    const primary = this.writableCookiePath;
    const hasPrimary = isNonEmptyFile(primary);
    const hasBase64 = Boolean(materializedBase64Path && isNonEmptyFile(materializedBase64Path));

    if (hasBase64 && materializedBase64Path) {
      if (hasPrimary) {
        try {
          const primaryMtime = fs.statSync(primary).mtimeMs;
          const base64Mtime = fs.statSync(materializedBase64Path).mtimeMs;
          if (primaryMtime > base64Mtime) {
            return { source: 'file', path: primary };
          }
        } catch {
          // fallback to base64
        }
      }
      return { source: 'base64', path: materializedBase64Path };
    }

    if (hasPrimary) {
      return { source: 'file', path: primary };
    }

    return { source: 'none', path: null };
  },

  get hasBase64Cookies(): boolean {
    return Boolean(materializedBase64Path && isNonEmptyFile(materializedBase64Path));
  },

  /**
   * Safe metadata check for the local cookies/cookie.txt file.
   * NEVER reads out or returns raw cookie values.
   */
  get cookieFileInfo(): {
    path: string;
    exists: boolean;
    sizeBytes: number;
    validBasic: boolean;
    lastUpdated: string | null;
  } {
    const target = this.writableCookiePath;
    try {
      if (!fs.existsSync(target)) {
        return {
          path: this.cookiePath,
          exists: false,
          sizeBytes: 0,
          validBasic: false,
          lastUpdated: null,
        };
      }
      const stat = fs.statSync(target);
      const raw = fs.readFileSync(target, 'utf8');
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const hasHeader = lines.some((l) => l.toLowerCase().includes('netscape http cookie file'));
      const hasNetscapeRow = lines.some((l) => !l.startsWith('#') && l.split('\t').length >= 6);
      return {
        path: this.cookiePath,
        exists: stat.isFile(),
        sizeBytes: stat.size,
        validBasic: stat.size > 0 && (hasHeader || hasNetscapeRow),
        lastUpdated: stat.mtime.toISOString(),
      };
    } catch {
      return {
        path: this.cookiePath,
        exists: false,
        sizeBytes: 0,
        validBasic: false,
        lastUpdated: null,
      };
    }
  },

  /**
   * Boolean-only presence map for environment secrets. NEVER exposes values.
   */
  get secretsPresence(): {
    BOT_TOKEN: boolean;
    CLIENT_ID: boolean;
    YTDLP_COOKIES_BASE64: boolean;
    DASHBOARD_API_KEY: boolean;
    SPOTIFY_CLIENT_ID: boolean;
    SPOTIFY_CLIENT_SECRET: boolean;
    YTDLP_PROXY: boolean;
  } {
    return {
      BOT_TOKEN: this.token.length > 0,
      CLIENT_ID: this.clientId.length > 0,
      YTDLP_COOKIES_BASE64: Boolean(process.env.YTDLP_COOKIES_BASE64 && process.env.YTDLP_COOKIES_BASE64.trim().length > 0),
      DASHBOARD_API_KEY: this.dashboardApiKey.length > 0,
      SPOTIFY_CLIENT_ID: Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_ID.trim().length > 0),
      SPOTIFY_CLIENT_SECRET: Boolean(process.env.SPOTIFY_CLIENT_SECRET && process.env.SPOTIFY_CLIENT_SECRET.trim().length > 0),
      YTDLP_PROXY: this.ytdlpProxy.length > 0,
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

  get hasCookies(): boolean {
    return this.resolvedCookieSource.source !== 'none';
  },

  get absoluteCookiePath(): string {
    return this.resolvedCookieSource.path || this.writableCookiePath;
  },
};

logger.info(
  `Config loaded | Env: ${config.environmentInfo.nodeEnv} (${config.environmentInfo.runtimeHost}) | Port: ${config.port} | SourcePriority: ${config.audioSourcePriority} | Secrets: BOT_TOKEN=${config.secretsPresence.BOT_TOKEN}, CLIENT_ID=${config.secretsPresence.CLIENT_ID}, YTDLP_COOKIES_BASE64=${config.secretsPresence.YTDLP_COOKIES_BASE64} | Cookies: ${config.resolvedCookieSource.source} | Proxy: ${config.ytdlpProxy ? maskProxyUrl(config.ytdlpProxy) : 'none'} | AltYT: piped=${Boolean(config.pipedApiUrl)},invidious=${Boolean(config.invidiousUrl)},cobalt=${Boolean(config.cobaltApiUrl)} | Client ID: ${config.clientId || 'unset'}`
);
