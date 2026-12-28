import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { createRequire } from 'module';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import ffmpegStatic from 'ffmpeg-static';
import { config, maskProxyUrl } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { DaveSupportStatus, RuntimeDiagnostics } from './types.js';

const ROOT_DIR = process.cwd();
const LOCAL_YTDLP_DIR = path.join(ROOT_DIR, 'bin');
const LOCAL_YTDLP_PATH = path.join(LOCAL_YTDLP_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

let cachedYtDlpPath: string | null = null;
let cachedFfmpegPath: string | null = null;
let cachedDaveStatus: DaveSupportStatus | null = null;

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findOnPath(command: string): Promise<string | null> {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    execFile(lookupCmd, [command], { timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      resolve(firstLine && fs.existsSync(firstLine) ? firstLine : null);
    });
  });
}

function getSafeRequire(): NodeRequire {
  if (typeof require === 'function') {
    return require;
  }
  const url = typeof import.meta !== 'undefined' ? import.meta.url : undefined;
  return createRequire(url || path.join(process.cwd(), 'package.json'));
}

function execVersion(binaryPath: string, args: string[], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(binaryPath, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err && !stdout) {
        logger.warn(
          `Version check failed for ${binaryPath} ${args.join(' ')}: ${(stderr || err.message).trim().split('\n')[0]}`,
          'DIAG'
        );
        return resolve('Unknown');
      }
      const line = (stdout || stderr || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      resolve(line || 'Unknown');
    });
  });
}

/**
 * Resolves yt-dlp binary in priority order:
 * 1. YTDLP_PATH env override
 * 2. System yt-dlp on PATH (e.g. /usr/local/bin/yt-dlp installed via pip in Docker)
 * 3. Local <cwd>/bin/yt-dlp fallback
 */
export async function resolveYtDlpBinary(): Promise<string | null> {
  if (cachedYtDlpPath && isExecutable(cachedYtDlpPath)) {
    return cachedYtDlpPath;
  }

  if (config.ytdlpPathOverride && isExecutable(config.ytdlpPathOverride)) {
    cachedYtDlpPath = config.ytdlpPathOverride;
    return cachedYtDlpPath;
  }

  const pathBin = await findOnPath('yt-dlp');
  if (pathBin) {
    cachedYtDlpPath = pathBin;
    return cachedYtDlpPath;
  }

  if (isExecutable(LOCAL_YTDLP_PATH)) {
    cachedYtDlpPath = LOCAL_YTDLP_PATH;
    return cachedYtDlpPath;
  }

  return null;
}

/**
 * Resolves ffmpeg binary in priority order:
 * 1. FFMPEG_PATH env override
 * 2. System ffmpeg on PATH
 * 3. ffmpeg-static bundled binary
 */
export async function resolveFfmpegBinary(): Promise<string | null> {
  if (cachedFfmpegPath && isExecutable(cachedFfmpegPath)) {
    return cachedFfmpegPath;
  }

  if (config.ffmpegPathOverride && isExecutable(config.ffmpegPathOverride)) {
    cachedFfmpegPath = config.ffmpegPathOverride;
    process.env.FFMPEG_PATH = cachedFfmpegPath;
    return cachedFfmpegPath;
  }

  const pathBin = await findOnPath('ffmpeg');
  if (pathBin) {
    cachedFfmpegPath = pathBin;
    process.env.FFMPEG_PATH = cachedFfmpegPath;
    return cachedFfmpegPath;
  }

  if (ffmpegStatic && isExecutable(ffmpegStatic)) {
    cachedFfmpegPath = ffmpegStatic;
    process.env.FFMPEG_PATH = cachedFfmpegPath;
    return cachedFfmpegPath;
  }

  return null;
}

function getYtDlpReleaseAssetName(): string {
  if (process.platform === 'win32') return 'yt-dlp.exe';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.arch === 'arm64') return 'yt-dlp_linux_aarch64';
  return 'yt-dlp_linux';
}

/**
 * Ensures a usable yt-dlp binary exists.
 * - On Docker/VPS where yt-dlp is installed on PATH (or via YTDLP_PATH), skips downloading
 *   unless force=true AND the binary is our writable local bin/yt-dlp.
 * - Uses native fetch + stream pipeline (no shell curl interpolation).
 */
export async function ensureYtDlp(force = false): Promise<string> {
  const existing = await resolveYtDlpBinary();

  // If running with system/Docker yt-dlp (e.g. /usr/local/bin/yt-dlp via pip), avoid overwriting it
  if (existing && existing !== LOCAL_YTDLP_PATH) {
    if (force) {
      logger.info(`Attempting yt-dlp self-update on ${existing} (skipped if managed externally)...`);
      await new Promise<void>((resolve) => {
        execFile(existing, ['-U'], { timeout: 25000 }, (err, stdout, stderr) => {
          if (err) {
            logger.warn(`yt-dlp -U unavailable (normal for pip-managed Docker image): ${(stderr || err.message).trim()}`);
          } else if (stdout.trim()) {
            logger.info(`[YTDLP] ${stdout.trim().split('\n')[0]}`);
          }
          resolve();
        });
      });
    }
    return existing;
  }

  const stats = fs.existsSync(LOCAL_YTDLP_PATH) ? fs.statSync(LOCAL_YTDLP_PATH) : null;
  const isStale = !stats || Date.now() - stats.mtimeMs > 12 * 60 * 60 * 1000;

  if (!force && existing && !isStale) {
    return existing;
  }

  if (!fs.existsSync(LOCAL_YTDLP_DIR)) {
    fs.mkdirSync(LOCAL_YTDLP_DIR, { recursive: true });
  }

  const asset = getYtDlpReleaseAssetName();
  const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  const tempPath = `${LOCAL_YTDLP_PATH}.tmp`;

  logger.info(`${force ? 'Updating' : 'Downloading'} yt-dlp (${asset}) from official GitHub release...`);

  try {
    const res = await fetch(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(45_000),
    });

    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const writable = fs.createWriteStream(tempPath, { mode: 0o755 });
    await pipeline(Readable.fromWeb(res.body as any), writable);
    fs.chmodSync(tempPath, 0o755);
    fs.renameSync(tempPath, LOCAL_YTDLP_PATH);

    cachedYtDlpPath = LOCAL_YTDLP_PATH;
    const version = await getYtDlpVersion();
    logger.success(`yt-dlp ready (${version}) at ${LOCAL_YTDLP_PATH}`);
    return LOCAL_YTDLP_PATH;
  } catch (err: any) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    logger.error(`Failed to download yt-dlp binary: ${err?.message || err}`);
    if (existing) {
      logger.warn(`Falling back to existing yt-dlp binary: ${existing}`);
      return existing;
    }
    throw new Error(`Could not obtain yt-dlp binary: ${err?.message || err}`);
  }
}

export async function getYtDlpVersion(): Promise<string> {
  const bin = await resolveYtDlpBinary();
  if (!bin) return 'Not found';
  return execVersion(bin, ['--version']);
}

let cachedLibopusAvailable: boolean | null = null;

/**
 * Checks whether the resolved ffmpeg binary includes the native libopus encoder.
 */
export async function hasFfmpegLibopus(): Promise<boolean> {
  if (cachedLibopusAvailable !== null) return cachedLibopusAvailable;
  const bin = await resolveFfmpegBinary();
  if (!bin) {
    cachedLibopusAvailable = false;
    return false;
  }
  return new Promise((resolve) => {
    execFile(bin, ['-hide_banner', '-encoders'], { timeout: 5000 }, (_err, stdout, stderr) => {
      const text = `${stdout || ''}\n${stderr || ''}`;
      cachedLibopusAvailable = /\blibopus\b/.test(text);
      resolve(cachedLibopusAvailable);
    });
  });
}

/**
 * Detects which JS/native Opus encoder package @discordjs/voice would use if PCM encoding is needed.
 */
export function detectOpusEncoder(): string {
  const req = getSafeRequire();
  try {
    req.resolve('@discordjs/opus');
    return '@discordjs/opus';
  } catch {
    // not installed
  }
  try {
    req.resolve('opusscript');
    return 'opusscript';
  } catch {
    return 'none';
  }
}

export async function getFfmpegVersion(): Promise<string> {
  const bin = await resolveFfmpegBinary();
  if (!bin) return 'Not found';
  return execVersion(bin, ['-version']);
}

/**
 * Verifies that @snazzah/davey is loadable at runtime (required for Discord DAVE E2EE since March 2026).
 */
export function checkDaveSupport(): DaveSupportStatus {
  if (cachedDaveStatus) return cachedDaveStatus;
  try {
    const req = getSafeRequire();
    const davey = req('@snazzah/davey');
    const pkg = req('@snazzah/davey/package.json');
    cachedDaveStatus = {
      loaded: typeof davey?.DAVESession === 'function',
      version: pkg?.version || null,
      protocolVersion: typeof davey?.DAVE_PROTOCOL_VERSION === 'number' ? davey.DAVE_PROTOCOL_VERSION : null,
    };
  } catch (err: any) {
    logger.warn(`DAVE check failed: ${err?.message || err}`, 'DIAG');
    cachedDaveStatus = {
      loaded: false,
      version: null,
      protocolVersion: null,
    };
  }
  return cachedDaveStatus;
}

function readPackageVersion(pkgName: string): string | null {
  try {
    const req = getSafeRequire();
    const pkg = req(`${pkgName}/package.json`) as { version?: string };
    return pkg?.version || null;
  } catch {
    return null;
  }
}

export async function collectRuntimeDiagnostics(): Promise<RuntimeDiagnostics> {
  const [ytDlpPath, ytDlpVersion, ffmpegPath, ffmpegVersion] = await Promise.all([
    resolveYtDlpBinary(),
    getYtDlpVersion(),
    resolveFfmpegBinary(),
    getFfmpegVersion(),
  ]);
  const dave = checkDaveSupport();

  return {
    environment: config.environmentInfo,
    nodeVersion: process.version,
    jsRuntime: `node:${process.execPath}`,
    ytDlpPath,
    ytDlpVersion,
    ffmpegPath,
    ffmpegVersion,
    dave,
    voice: {
      discordJsVersion: readPackageVersion('discord.js'),
      voiceLibVersion: readPackageVersion('@discordjs/voice'),
      dave,
    },
    secrets: config.secretsPresence,
    cookieFile: config.cookieFileInfo,
    cookiePriority:
      'File cookies/cookie.txt được ưu tiên nếu mới hơn lúc khởi động; nếu không sẽ dùng YTDLP_COOKIES_BASE64; xóa file để quay về Base64.',
    cookiesSource: config.resolvedCookieSource.source,
    proxyConfigured: config.ytdlpProxy.length > 0,
  };
}

export async function logStartupDiagnostics(): Promise<RuntimeDiagnostics> {
  const diag = await collectRuntimeDiagnostics();
  logger.info('=== BaoMusic 2026 Runtime Diagnostics ===', 'DIAG');
  logger.info(`Node.js : ${diag.nodeVersion}`, 'DIAG');
  logger.info(`yt-dlp  : ${diag.ytDlpVersion} (${diag.ytDlpPath || 'missing'})`, 'DIAG');
  logger.info(`ffmpeg  : ${diag.ffmpegVersion} (${diag.ffmpegPath || 'missing'})`, 'DIAG');
  if (diag.dave.loaded) {
    logger.success(
      `DAVE    : @snazzah/davey v${diag.dave.version || '?'} loaded (protocol v${diag.dave.protocolVersion ?? '?'})`,
      'DIAG'
    );
  } else {
    logger.error(
      'DAVE    : @snazzah/davey NOT LOADED — Discord voice WILL fail with close code 4017!',
      undefined,
      'DIAG'
    );
  }
  logger.info(
    `Cookies : ${diag.cookiesSource} | Proxy: ${config.ytdlpProxy ? maskProxyUrl(config.ytdlpProxy) : 'none'}`,
    'DIAG'
  );
  logger.info('=========================================', 'DIAG');
  return diag;
}
