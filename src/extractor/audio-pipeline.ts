import { spawn, ChildProcess } from 'child_process';
import { PassThrough, Readable } from 'stream';
import { StreamType } from '@discordjs/voice';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ensureYtDlp, resolveFfmpegBinary } from './binaries.js';
import { classifyYtDlpError, ExtractorError } from './errors.js';
import { AudioStreamHandle } from './types.js';
import {
  buildYtDlpArgs,
  cleanTitleForSearch,
  isSpotifyUrl,
  isYouTubeCooldownActive,
  isYouTubeUrl,
  resolveYouTubeOEmbed,
  triggerYouTubeCooldown,
} from './ytdlp.js';

const DIRECT_AUDIO_EXT_RE = /\.(mp3|ogg|opus|m4a|wav|flac|aac|webm)(\?.*)?$/i;

function isDirectAudioUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && !isYouTubeUrl(url) && !url.includes('soundcloud.com') && DIRECT_AUDIO_EXT_RE.test(url);
}

/**
 * Forcefully but safely terminates a child process (SIGTERM then SIGKILL fallback).
 * Prevents zombie ffmpeg/yt-dlp processes and RAM bloat on Render Free.
 */
function killChildProcess(child: ChildProcess | null): void {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // Already exited
  }

  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Already exited
    }
  }, 1500);

  if (typeof killTimer.unref === 'function') {
    killTimer.unref();
  }
}

/**
 * Waits for the first audio bytes from ffmpeg stdout before handing the stream to @discordjs/voice.
 * Ensures broken pipes, 403/429 errors, or bad formats fail fast so fallback sources can run cleanly.
 */
function waitForFirstAudioBytes(
  source: Readable,
  timeoutMs: number,
  getStderr: () => string,
  onAbortCleanup: () => void
): Promise<PassThrough> {
  return new Promise((resolve, reject) => {
    const pass = new PassThrough({ highWaterMark: 1 << 16 });
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      detach();
      onAbortCleanup();
      const stderrText = getStderr();
      const detail = stderrText || `Stream timed out after ${timeoutMs}ms waiting for first audio bytes`;
      reject(new ExtractorError(classifyYtDlpError(detail)));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      pass.write(chunk);
      source.pipe(pass);
      source.on('error', (err) => {
        if (!pass.destroyed) pass.destroy(err);
      });
      pass.on('close', () => {
        if (!source.destroyed) source.destroy();
        onAbortCleanup();
      });
      resolve(pass);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      onAbortCleanup();
      const stderrText = getStderr();
      reject(new ExtractorError(classifyYtDlpError(stderrText || err.message)));
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      onAbortCleanup();
      const stderrText = getStderr();
      reject(new ExtractorError(classifyYtDlpError(stderrText || 'Stream ended with 0 bytes')));
    };

    const detach = () => {
      source.removeListener('data', onData);
      source.removeListener('error', onError);
      source.removeListener('end', onEnd);
    };

    source.on('data', onData);
    source.on('error', onError);
    source.on('end', onEnd);
  });
}

/**
 * Spawns ffmpeg reading directly from an HTTP(S) audio URL with reconnect/timeout flags.
 */
async function spawnDirectFfmpegStream(url: string): Promise<AudioStreamHandle> {
  const ffmpegBin = await resolveFfmpegBinary();
  if (!ffmpegBin) {
    throw new Error('Không tìm thấy ffmpeg binary trên hệ thống.');
  }

  let cleaned = false;
  const stderrChunks: string[] = [];

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-rw_timeout', '15000000',
    '-i', url,
    '-vn',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1',
  ];

  logger.info(`[FFMPEG] Streaming direct audio URL with reconnect enabled`, 'FFMPEG');
  const ffmpegProc = spawn(ffmpegBin, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpegProc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) {
      stderrChunks.push(text);
      logger.warn(`[FFMPEG] ${text}`, 'FFMPEG');
    }
  });

  const kill = () => {
    if (cleaned) return;
    cleaned = true;
    killChildProcess(ffmpegProc);
    if (!ffmpegProc.stdout.destroyed) ffmpegProc.stdout.destroy();
  };

  ffmpegProc.on('error', (err) => {
    stderrChunks.push(err.message);
    logger.error(`[FFMPEG] Failed to spawn: ${err.message}`, undefined, 'FFMPEG');
  });

  ffmpegProc.on('exit', (code, signal) => {
    if (code !== 0 && code !== null && !cleaned) {
      logger.warn(`[FFMPEG] exited code=${code} signal=${signal}`, 'FFMPEG');
    }
  });

  const pass = await waitForFirstAudioBytes(
    ffmpegProc.stdout,
    15_000,
    () => stderrChunks.join('\n'),
    kill
  );

  return {
    stream: pass,
    inputType: StreamType.Raw,
    sourceUsed: 'direct',
    kill,
  };
}

/**
 * Spawns a cleanly managed yt-dlp -> ffmpeg pipeline outputting raw 48kHz stereo PCM
 * (StreamType.Raw), eliminating hidden prism-media ffmpeg spawns and guaranteeing zero
 * zombie processes when skipped, stopped, errored, or disconnected.
 */
async function spawnYtDlpFfmpegPipeline(
  target: string,
  sourceUsed: 'youtube' | 'soundcloud' | 'direct',
  useCookies: boolean
): Promise<AudioStreamHandle> {
  const [ytDlpBin, ffmpegBin] = await Promise.all([ensureYtDlp(false), resolveFfmpegBinary()]);
  if (!ffmpegBin) {
    throw new Error('Không tìm thấy ffmpeg binary trên hệ thống.');
  }

  const isScSearch = target.startsWith('scsearch');
  const ytDlpBaseArgs = isScSearch
    ? [
        '-f', 'bestaudio[format_id!*=preview]',
        '--ignore-errors',
        '--max-downloads', '1',
        '--no-part',
        '--no-progress',
        '--no-warnings',
        '-o', '-',
        target,
      ]
    : [
        '-f', 'bestaudio[acodec=opus]/bestaudio/best',
        '--no-playlist',
        '--no-part',
        '--no-progress',
        '--no-warnings',
        '-o', '-',
        target,
      ];

  const ytDlpArgs = await buildYtDlpArgs(ytDlpBaseArgs, {
    useCookies,
    includeJsRuntime: !isScSearch && isYouTubeUrl(target),
  });

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:0',
    '-vn',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1',
  ];

  logger.info(
    `[YTDLP] Spawning pipeline (${sourceUsed}, ${useCookies ? 'cookies' : 'cookie-free'}): "${target}"`,
    'YTDLP'
  );

  const ytDlpProc = spawn(ytDlpBin, ytDlpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const ffmpegProc = spawn(ffmpegBin, ffmpegArgs, { stdio: ['pipe', 'pipe', 'pipe'] });

  const ytDlpStderr: string[] = [];
  const ffmpegStderr: string[] = [];
  let cleaned = false;

  const kill = () => {
    if (cleaned) return;
    cleaned = true;

    try {
      ytDlpProc.stdout.unpipe(ffmpegProc.stdin);
    } catch {
      // ignore
    }
    try {
      if (!ffmpegProc.stdin.destroyed) ffmpegProc.stdin.end();
    } catch {
      // ignore
    }

    killChildProcess(ytDlpProc);
    killChildProcess(ffmpegProc);

    try {
      if (!ytDlpProc.stdout.destroyed) ytDlpProc.stdout.destroy();
      if (!ffmpegProc.stdout.destroyed) ffmpegProc.stdout.destroy();
    } catch {
      // ignore
    }
  };

  ytDlpProc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (!text) return;
    ytDlpStderr.push(text);
    if (/http error 429|too many requests/i.test(text) && sourceUsed === 'youtube') {
      triggerYouTubeCooldown();
    }
    logger.warn(`[YTDLP stderr]: ${text}`, 'YTDLP');
  });

  ffmpegProc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (!text) return;
    ffmpegStderr.push(text);
    // Avoid noisy "Broken pipe" logs during intentional skip/stop cleanup
    if (!cleaned) {
      logger.warn(`[FFMPEG stderr]: ${text}`, 'FFMPEG');
    }
  });

  // Ignore EPIPE when ffmpeg exits early on skip/stop
  ffmpegProc.stdin.on('error', () => {
    // Expected during cleanup
  });

  ytDlpProc.stdout.on('error', () => {
    // Expected during cleanup
  });

  ytDlpProc.on('error', (err) => {
    ytDlpStderr.push(err.message);
    logger.error(`[YTDLP] Spawn error: ${err.message}`, undefined, 'YTDLP');
    kill();
  });

  ffmpegProc.on('error', (err) => {
    ffmpegStderr.push(err.message);
    logger.error(`[FFMPEG] Spawn error: ${err.message}`, undefined, 'FFMPEG');
    kill();
  });

  ytDlpProc.on('exit', (code, signal) => {
    // Exit code 101 is expected from yt-dlp when --max-downloads 1 finishes on scsearch
    if (code !== 0 && code !== 101 && code !== null && !cleaned) {
      const raw = ytDlpStderr.join('\n') || `yt-dlp exited with code ${code}`;
      const classified = classifyYtDlpError(raw);
      logger.warn(`[YTDLP][${classified.category}] ${classified.summary} (code=${code}, signal=${signal})`, 'YTDLP');
      try {
        if (!ffmpegProc.stdin.destroyed) ffmpegProc.stdin.end();
      } catch {
        // ignore
      }
    }
  });

  ffmpegProc.on('exit', (code, signal) => {
    if (code !== 0 && code !== null && !cleaned) {
      logger.warn(`[FFMPEG] exited code=${code} signal=${signal}`, 'FFMPEG');
    }
    if (!cleaned) {
      killChildProcess(ytDlpProc);
    }
  });

  ytDlpProc.stdout.pipe(ffmpegProc.stdin);

  const pass = await waitForFirstAudioBytes(
    ffmpegProc.stdout,
    18_000,
    () => ytDlpStderr.join('\n') || ffmpegStderr.join('\n'),
    kill
  );

  return {
    stream: pass,
    inputType: StreamType.Raw,
    sourceUsed,
    kill,
  };
}

/**
 * Primary 2026 audio stream resolver:
 * 1. Direct audio URL (.mp3/.opus/.ogg/...) -> ffmpeg with reconnect flags
 * 2. YouTube URL -> yt-dlp (cookies if configured, then cookie-free) -> ffmpeg pipeline
 * 3. Automatic fallback to SoundCloud (scsearch5, non-preview) if YouTube fails with
 *    bot/IP block, 429, extraction error, or timeout
 * 4. Non-YouTube URLs (SoundCloud, Bandcamp) -> yt-dlp -> ffmpeg pipeline
 */
export async function createAudioStream(
  url: string,
  fallbackTitle?: string
): Promise<AudioStreamHandle> {
  const cleanUrl = url.trim();
  if (isSpotifyUrl(cleanUrl)) {
    throw new Error('Không thể stream trực tiếp URL Spotify (DRM). Phải phân giải sang YouTube/SoundCloud trước.');
  }

  if (isDirectAudioUrl(cleanUrl)) {
    return spawnDirectFfmpegStream(cleanUrl);
  }

  if (isYouTubeUrl(cleanUrl)) {
    let lastError: ExtractorError | Error | null = null;

    if (!isYouTubeCooldownActive()) {
      const cookieAttempts: boolean[] = config.hasCookies ? [true, false] : [false];
      for (const useCookies of cookieAttempts) {
        try {
          return await spawnYtDlpFfmpegPipeline(cleanUrl, 'youtube', useCookies);
        } catch (err: any) {
          lastError = err instanceof ExtractorError ? err : new ExtractorError(classifyYtDlpError(err?.message || String(err)));
          logger.warn(
            `[YTDLP] YouTube stream failed (${useCookies ? 'cookies' : 'cookie-free'}): ${lastError.message}`,
            'YTDLP'
          );
          if (err instanceof ExtractorError && err.classified.category === 'BOT_OR_IP_BLOCK' && useCookies) {
            logger.info('[YTDLP] Retrying YouTube stream without cookies...', 'YTDLP');
            continue;
          }
          break;
        }
      }
    } else {
      logger.info('[YTDLP] Skipping YouTube stream during 429 cooldown; falling back to SoundCloud.', 'YTDLP');
    }

    // Fallback to SoundCloud to keep music playing when YouTube blocks datacenter IPs
    const titleCandidate = fallbackTitle || (await resolveYouTubeOEmbed(cleanUrl))?.title;
    if (titleCandidate) {
      const scQuery = cleanTitleForSearch(titleCandidate);
      if (scQuery) {
        try {
          logger.info(`[FALLBACK] Trying SoundCloud for: "${scQuery}"`, 'YTDLP');
          return await spawnYtDlpFfmpegPipeline(`scsearch5:${scQuery}`, 'soundcloud', false);
        } catch (scErr: any) {
          logger.warn(`[FALLBACK] SoundCloud fallback failed for "${scQuery}": ${scErr?.message || scErr}`, 'YTDLP');
        }
      }
    }

    throw (
      lastError ||
      new ExtractorError(
        classifyYtDlpError('Không thể phát luồng âm thanh từ YouTube hoặc nguồn dự phòng SoundCloud.')
      )
    );
  }

  // Non-YouTube sources (SoundCloud, Bandcamp, etc.)
  return spawnYtDlpFfmpegPipeline(cleanUrl, cleanUrl.includes('soundcloud.com') ? 'soundcloud' : 'direct', false);
}
