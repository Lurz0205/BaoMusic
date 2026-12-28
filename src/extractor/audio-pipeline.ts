import { execFile, spawn, ChildProcess } from 'child_process';
import { PassThrough, Readable } from 'stream';
import { StreamType } from '@discordjs/voice';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import {
  detectOpusEncoder,
  ensureYtDlp,
  hasFfmpegLibopus,
  resolveFfmpegBinary,
} from './binaries.js';
import { classifyYtDlpError, ExtractorError } from './errors.js';
import {
  AudioFilterOptions,
  AudioPipelineMode,
  AudioStreamHandle,
  AudioStreamMeta,
} from './types.js';
import {
  buildSoundCloudFallbackQueries,
  buildYtDlpArgs,
  extractYouTubeVideoId,
  isSpotifyUrl,
  isYouTubeCooldownActive,
  isYouTubeUrl,
  resolveYouTubeOEmbed,
  triggerYouTubeCooldown,
} from './ytdlp.js';

const DIRECT_AUDIO_EXT_RE = /\.(mp3|ogg|opus|m4a|wav|flac|aac|webm)(\?.*)?$/i;
const STREAM_HIGH_WATER_MARK = 1 << 19; // 512 KB (~32s of 128k Opus / ~2.7s of 48kHz s16le PCM)
const YT_AUDIO_FORMAT =
  'ba[format_id=251]/ba[acodec=opus]/ba[ext=webm]/bestaudio[ext=m4a]/bestaudio/best';
const SC_AUDIO_FORMAT =
  'bestaudio[ext=opus][abr>=96]/bestaudio[format_id!*=preview][abr>=128]/bestaudio[format_id!*=preview][abr>=96]/bestaudio[format_id!*=preview]/bestaudio/best';

interface ProbedStreamInfo {
  streamUrl: string;
  formatId: string;
  acodec: string;
  ext: string;
  abr: number | null;
  asr: number | null;
  protocol: string;
  httpHeaders: Record<string, string>;
}

function isDirectAudioUrl(url: string): boolean {
  return (
    /^https?:\/\//i.test(url) &&
    !isYouTubeUrl(url) &&
    !url.includes('soundcloud.com') &&
    DIRECT_AUDIO_EXT_RE.test(url)
  );
}

/**
 * Forcefully but safely terminates a child process (SIGTERM then SIGKILL fallback).
 * Prevents zombie ffmpeg/yt-dlp processes and CPU/RAM bloat on small containers.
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

function normalizeFilters(options: AudioFilterOptions = {}): {
  volume: number;
  bassBoostDb: number;
  normalize: boolean;
  channelBitrateKbps: number | null;
  isNeutral: boolean;
  summary: string;
} {
  const volume = Math.max(
    0,
    Math.min(120, Number.isFinite(options.volume) ? Math.round(options.volume as number) : 100)
  );
  const bassBoostDb = Math.max(
    0,
    Math.min(6, Number.isFinite(options.bassBoostDb) ? Math.round(options.bassBoostDb as number) : 0)
  );
  const normalize = Boolean(options.normalize);
  const channelBitrateKbps =
    typeof options.channelBitrateBps === 'number' && options.channelBitrateBps > 0
      ? Math.round(options.channelBitrateBps / 1000)
      : null;

  const parts: string[] = [];
  if (volume !== 100) parts.push(`vol=${volume}%`);
  if (bassBoostDb > 0) parts.push(`bass=+${bassBoostDb}dB`);
  if (normalize) parts.push('loudnorm');

  return {
    volume,
    bassBoostDb,
    normalize,
    channelBitrateKbps,
    isNeutral: volume === 100 && bassBoostDb === 0 && !normalize,
    summary: parts.length > 0 ? parts.join(',') : 'none',
  };
}

function chooseTargetOpusBitrateKbps(channelBitrateKbps: number | null): number {
  if (!channelBitrateKbps) return 128;
  return Math.min(Math.max(channelBitrateKbps, 96), 160);
}

/**
 * Builds clean clipping-safe FFmpeg filter graph:
 * - Always resamples cleanly to 48 kHz stereo (Discord native)
 * - Applies negative pre-gain before bass boost to guarantee headroom
 * - Applies optional loudnorm only when explicitly enabled
 * - Always ends with alimiter=limit=0.95 to prevent hard clipping / crackling
 */
function buildAudioFilterGraph(filters: ReturnType<typeof normalizeFilters>): string {
  const chain: string[] = ['aresample=48000:async=1:first_pts=0'];

  if (filters.bassBoostDb > 0) {
    // Headroom pre-gain prevents >0 dBFS peaks when boosting low frequencies
    const preGainDb = Math.min(filters.bassBoostDb + 1, 7);
    chain.push(`volume=-${preGainDb}dB`);
    chain.push(`bass=g=${filters.bassBoostDb}:f=100:w=0.6`);
  }

  if (filters.volume !== 100) {
    // Smooth perceptual gain curve (supports 0–120% safely because alimiter follows)
    const gain = Math.pow(filters.volume / 100, 1.5);
    chain.push(`volume=${gain.toFixed(4)}`);
  }

  if (filters.normalize) {
    chain.push('loudnorm=I=-16:TP=-1.5:LRA=11');
  }

  chain.push('alimiter=limit=0.95:attack=5:release=50');
  return chain.join(',');
}

function isNative48kOpus(probe: ProbedStreamInfo | null): boolean {
  if (!probe) return false;
  const codec = probe.acodec.toLowerCase();
  const ext = probe.ext.toLowerCase();
  const isOpusCodec = codec === 'opus' || codec.startsWith('opus');
  const isOpusContainer = ext === 'webm' || ext === 'ogg' || ext === 'opus';
  const is48kOrUnspecified = probe.asr === null || probe.asr === 48000;
  return isOpusCodec && isOpusContainer && is48kOrUnspecified;
}

function formatHeaderBlock(headers: Record<string, string>): string | null {
  const entries = Object.entries(headers).filter(
    ([k, v]) => k && v && !/^host$/i.test(k) && !/^content-length$/i.test(k)
  );
  if (entries.length === 0) return null;
  return entries.map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
}

function logAudioLine(meta: AudioStreamMeta): void {
  logger.info(
    `[AUDIO] src=${meta.sourceLabel} | fmt=${meta.formatId} | acodec=${meta.acodec} | abr=${
      meta.abr !== null ? `${Math.round(meta.abr)}k` : '?'
    } | asr=${meta.asr !== null ? `${meta.asr}Hz` : '?'} | mode=${meta.mode} | enc=${
      meta.encoder
    } | filter=${meta.filterSummary} | out=${meta.bitrateKbps}k | ch=${
      meta.channelBitrateKbps !== null ? `${meta.channelBitrateKbps}kbps` : '?'
    }`,
    'AUDIO'
  );
}

/**
 * Waits for a small initial buffer (first chunk up to ~12 KB or 150ms after first byte)
 * before handing the stream to AudioPlayer, avoiding opening-second crackle/pops.
 */
function waitForInitialAudioBuffer(
  source: Readable,
  timeoutMs: number,
  getStderr: () => string,
  onAbortCleanup: () => void
): Promise<PassThrough> {
  return new Promise((resolve, reject) => {
    const pass = new PassThrough({ highWaterMark: STREAM_HIGH_WATER_MARK });
    let settled = false;
    let firstByteSeen = false;
    let bufferedBytes = 0;
    const initialChunks: Buffer[] = [];
    let flushTimer: NodeJS.Timeout | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (flushTimer) clearTimeout(flushTimer);
      detach();
      for (const chunk of initialChunks) {
        pass.write(chunk);
      }
      initialChunks.length = 0;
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

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (flushTimer) clearTimeout(flushTimer);
      detach();
      onAbortCleanup();
      reject(new ExtractorError(classifyYtDlpError(detail)));
    };

    const timeoutTimer = setTimeout(() => {
      const stderrText = getStderr();
      fail(stderrText || `Stream timed out after ${timeoutMs}ms waiting for first audio bytes`);
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      if (settled) return;
      initialChunks.push(chunk);
      bufferedBytes += chunk.length;
      if (!firstByteSeen) {
        firstByteSeen = true;
        flushTimer = setTimeout(finish, 150);
      }
      if (bufferedBytes >= 12 * 1024) {
        finish();
      }
    };

    const onError = (err: Error) => {
      fail(getStderr() || err.message);
    };

    const onEnd = () => {
      if (firstByteSeen && bufferedBytes > 0) {
        finish();
      } else {
        fail(getStderr() || 'Stream ended with 0 bytes');
      }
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
 * Probes real stream format metadata via yt-dlp without downloading audio bytes.
 * Lets us pick true Direct Opus Pass-through (e.g. YouTube 251) vs safe FFmpeg re-encode
 * (e.g. SoundCloud hls_aac_96k / M4A) with zero format mismatch!
 */
async function probeStreamWithYtDlp(
  target: string,
  formatSelector: string,
  useCookies: boolean,
  isYt: boolean
): Promise<ProbedStreamInfo> {
  const ytDlpBin = await ensureYtDlp(false);
  const isScSearch = target.startsWith('scsearch');
  const args = await buildYtDlpArgs(
    isScSearch
      ? [
          '-f', formatSelector,
          '--ignore-errors',
          '--dump-single-json',
          '--no-download',
          '--no-warnings',
          target,
        ]
      : [
          '-f', formatSelector,
          '--dump-single-json',
          '--no-download',
          '--no-playlist',
          '--no-warnings',
          '--playlist-items', '1',
          target,
        ],
    {
      useCookies,
      includeJsRuntime: isYt,
    }
  );

  return new Promise((resolve, reject) => {
    execFile(
      ytDlpBin,
      args,
      { maxBuffer: 12 * 1024 * 1024, timeout: 18_000 },
      (error, stdout, stderr) => {
        const stderrText = (stderr || '').trim();
        if (stderrText && isYt) {
          if (/http error 429|too many requests/i.test(stderrText)) {
            triggerYouTubeCooldown(180_000, 'rate-limit (429)');
          } else if (useCookies && classifyYtDlpError(stderrText).category === 'BOT_OR_IP_BLOCK') {
            triggerYouTubeCooldown(180_000, 'cookie bot/IP block');
          }
        }
        if (error && (!stdout || !stdout.trim())) {
          return reject(new ExtractorError(classifyYtDlpError(stderrText || error.message)));
        }

        try {
          const parsed = JSON.parse(stdout.trim());
          const entry = Array.isArray(parsed?.entries)
            ? parsed.entries.find(
                (e: any) =>
                  e &&
                  typeof e === 'object' &&
                  Boolean(
                    e.url ||
                      (Array.isArray(e.requested_formats) && e.requested_formats[0]?.url)
                  )
              )
            : parsed;
          if (!entry || typeof entry !== 'object') {
            return reject(
              new ExtractorError(classifyYtDlpError(stderrText || 'yt-dlp did not return a playable URL'))
            );
          }
          const requestedFormat =
            Array.isArray(entry?.requested_formats) && entry.requested_formats.length > 0
              ? entry.requested_formats[0]
              : entry;
          const streamUrl = String(requestedFormat?.url || entry?.url || '');
          if (!streamUrl) {
            return reject(
              new ExtractorError(classifyYtDlpError(stderrText || 'yt-dlp did not return a playable URL'))
            );
          }

          resolve({
            streamUrl,
            formatId: String(requestedFormat?.format_id || entry?.format_id || 'unknown'),
            acodec: String(requestedFormat?.acodec || entry?.acodec || 'unknown'),
            ext: String(requestedFormat?.ext || entry?.ext || 'unknown'),
            abr: typeof requestedFormat?.abr === 'number' ? requestedFormat.abr : typeof entry?.abr === 'number' ? entry.abr : null,
            asr: typeof requestedFormat?.asr === 'number' ? requestedFormat.asr : typeof entry?.asr === 'number' ? entry.asr : null,
            protocol: String(requestedFormat?.protocol || entry?.protocol || 'https'),
            httpHeaders: (requestedFormat?.http_headers || entry?.http_headers || {}) as Record<string, string>,
          });
        } catch (parseErr: any) {
          reject(new ExtractorError(classifyYtDlpError(stderrText || parseErr?.message || 'Failed to parse yt-dlp probe JSON')));
        }
      }
    );
  });
}

function buildFfmpegArgsForMode(
  input: string,
  mode: AudioPipelineMode,
  containerExt: 'webm' | 'ogg',
  isHttpInput: boolean,
  headers: Record<string, string>,
  filters: ReturnType<typeof normalizeFilters>,
  targetBitrateKbps: number
): { args: string[]; inputType: StreamType } {
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-probesize', '128k'];

  if (isHttpInput) {
    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-rw_timeout', '15000000'
    );
    const headerBlock = formatHeaderBlock(headers);
    if (headerBlock) {
      args.push('-headers', headerBlock);
    }
  }

  args.push('-i', input, '-vn');

  if (mode === 'passthrough-opus') {
    args.push('-c:a', 'copy', '-f', containerExt, 'pipe:1');
    return {
      args,
      inputType: containerExt === 'ogg' ? StreamType.OggOpus : StreamType.WebmOpus,
    };
  }

  const filterGraph = buildAudioFilterGraph(filters);

  if (mode === 'ffmpeg-libopus') {
    args.push(
      '-af', filterGraph,
      '-ar', '48000',
      '-ac', '2',
      '-c:a', 'libopus',
      '-b:a', `${targetBitrateKbps}k`,
      '-vbr', 'on',
      '-application', 'audio',
      '-frame_duration', '20',
      '-compression_level', '5',
      '-page_duration', '20000',
      '-f', 'ogg',
      'pipe:1'
    );
    return { args, inputType: StreamType.OggOpus };
  }

  // Fallback ONLY if ffmpeg lacks libopus
  args.push(
    '-af', filterGraph,
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  );
  return { args, inputType: StreamType.Raw };
}

/**
 * Spawns FFmpeg reading directly from a probed HTTP(S)/HLS audio URL.
 * Zero extra yt-dlp process running alongside FFmpeg during playback!
 */
async function spawnHybridFfmpegFromUrl(
  probe: ProbedStreamInfo,
  sourceUsed: 'youtube' | 'soundcloud' | 'direct',
  filters: ReturnType<typeof normalizeFilters>
): Promise<AudioStreamHandle> {
  const ffmpegBin = await resolveFfmpegBinary();
  if (!ffmpegBin) {
    throw new Error('Không tìm thấy ffmpeg binary trên hệ thống.');
  }

  const canPassThrough = filters.isNeutral && isNative48kOpus(probe);
  const libopusOk = await hasFfmpegLibopus();
  const mode: AudioPipelineMode = canPassThrough
    ? 'passthrough-opus'
    : libopusOk
      ? 'ffmpeg-libopus'
      : 'ffmpeg-raw-pcm';
  const containerExt: 'webm' | 'ogg' = probe.ext.toLowerCase() === 'ogg' ? 'ogg' : 'webm';
  const targetBitrateKbps =
    mode === 'passthrough-opus'
      ? Math.round(probe.abr || 128)
      : chooseTargetOpusBitrateKbps(filters.channelBitrateKbps);

  const { args, inputType } = buildFfmpegArgsForMode(
    probe.streamUrl,
    mode,
    containerExt,
    true,
    probe.httpHeaders,
    filters,
    targetBitrateKbps
  );

  const ffmpegProc = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrChunks: string[] = [];
  let cleaned = false;

  const kill = () => {
    if (cleaned) return;
    cleaned = true;
    killChildProcess(ffmpegProc);
    if (!ffmpegProc.stdout.destroyed) ffmpegProc.stdout.destroy();
  };

  ffmpegProc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text && !cleaned) {
      stderrChunks.push(text);
      logger.warn(`[FFMPEG] ${text}`, 'FFMPEG');
    }
  });

  ffmpegProc.on('error', (err) => {
    stderrChunks.push(err.message);
    logger.error(`[FFMPEG] Failed to spawn: ${err.message}`, undefined, 'FFMPEG');
    kill();
  });

  ffmpegProc.on('exit', (code, signal) => {
    if (code !== 0 && code !== null && !cleaned) {
      logger.warn(`[FFMPEG] exited code=${code} signal=${signal}`, 'FFMPEG');
    }
  });

  const pass = await waitForInitialAudioBuffer(
    ffmpegProc.stdout,
    15_000,
    () => stderrChunks.join('\n'),
    kill
  );

  const meta: AudioStreamMeta = {
    sourceLabel: sourceUsed === 'youtube' ? 'yt' : sourceUsed === 'soundcloud' ? 'sc' : 'direct',
    formatId: probe.formatId,
    acodec: probe.acodec,
    ext: probe.ext,
    abr: probe.abr,
    asr: probe.asr,
    mode,
    encoder: mode === 'ffmpeg-raw-pcm' ? detectOpusEncoder() : 'none',
    bitrateKbps: targetBitrateKbps,
    filterSummary: filters.summary,
    channelBitrateKbps: filters.channelBitrateKbps,
  };
  logAudioLine(meta);

  return {
    stream: pass,
    inputType,
    sourceUsed,
    meta,
    kill,
  };
}

/**
 * Fallback yt-dlp -> ffmpeg pipe (used when direct CDN HTTP streaming hits 403 or special protocol).
 */
async function spawnYtDlpPipeFallback(
  target: string,
  formatSelector: string,
  sourceUsed: 'youtube' | 'soundcloud' | 'direct',
  useCookies: boolean,
  filters: ReturnType<typeof normalizeFilters>,
  probe: ProbedStreamInfo | null
): Promise<AudioStreamHandle> {
  const [ytDlpBin, ffmpegBin] = await Promise.all([ensureYtDlp(false), resolveFfmpegBinary()]);
  if (!ffmpegBin) {
    throw new Error('Không tìm thấy ffmpeg binary trên hệ thống.');
  }

  const isScSearch = target.startsWith('scsearch');
  const ytDlpBaseArgs = isScSearch
    ? [
        '-f', formatSelector,
        '--ignore-errors',
        '--max-downloads', '1',
        '--no-part',
        '--no-progress',
        '--no-warnings',
        '-o', '-',
        target,
      ]
    : [
        '-f', formatSelector,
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

  const canPassThrough = filters.isNeutral && isNative48kOpus(probe);
  const libopusOk = await hasFfmpegLibopus();
  const mode: AudioPipelineMode = canPassThrough
    ? 'passthrough-opus'
    : libopusOk
      ? 'ffmpeg-libopus'
      : 'ffmpeg-raw-pcm';
  const containerExt: 'webm' | 'ogg' = probe?.ext.toLowerCase() === 'ogg' ? 'ogg' : 'webm';
  const targetBitrateKbps =
    mode === 'passthrough-opus'
      ? Math.round(probe?.abr || 128)
      : chooseTargetOpusBitrateKbps(filters.channelBitrateKbps);

  const { args: ffmpegArgs, inputType } = buildFfmpegArgsForMode(
    'pipe:0',
    mode,
    containerExt,
    false,
    {},
    filters,
    targetBitrateKbps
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
    if (sourceUsed === 'youtube') {
      if (/http error 429|too many requests/i.test(text)) {
        triggerYouTubeCooldown(180_000, 'rate-limit (429)');
      } else if (useCookies && classifyYtDlpError(text).category === 'BOT_OR_IP_BLOCK') {
        triggerYouTubeCooldown(180_000, 'cookie bot/IP block');
      }
    }
    if (!cleaned) logger.warn(`[YTDLP stderr]: ${text}`, 'YTDLP');
  });

  ffmpegProc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text && !cleaned) {
      ffmpegStderr.push(text);
      logger.warn(`[FFMPEG stderr]: ${text}`, 'FFMPEG');
    }
  });

  ffmpegProc.stdin.on('error', () => {
    // Expected on skip/stop
  });
  ytDlpProc.stdout.on('error', () => {
    // Expected on skip/stop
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
    if (!cleaned) killChildProcess(ytDlpProc);
  });

  ytDlpProc.stdout.pipe(ffmpegProc.stdin);

  const pass = await waitForInitialAudioBuffer(
    ffmpegProc.stdout,
    18_000,
    () => ytDlpStderr.join('\n') || ffmpegStderr.join('\n'),
    kill
  );

  const meta: AudioStreamMeta = {
    sourceLabel: sourceUsed === 'youtube' ? 'yt' : sourceUsed === 'soundcloud' ? 'sc' : 'direct',
    formatId: probe?.formatId || 'pipe',
    acodec: probe?.acodec || 'unknown',
    ext: probe?.ext || 'unknown',
    abr: probe?.abr ?? null,
    asr: probe?.asr ?? null,
    mode,
    encoder: mode === 'ffmpeg-raw-pcm' ? detectOpusEncoder() : 'none',
    bitrateKbps: targetBitrateKbps,
    filterSummary: filters.summary,
    channelBitrateKbps: filters.channelBitrateKbps,
  };
  logAudioLine(meta);

  return {
    stream: pass,
    inputType,
    sourceUsed,
    meta,
    kill,
  };
}

async function resolveWithHybridPipeline(
  target: string,
  formatSelector: string,
  sourceUsed: 'youtube' | 'soundcloud' | 'direct',
  useCookies: boolean,
  filters: ReturnType<typeof normalizeFilters>
): Promise<AudioStreamHandle> {
  const isYt = sourceUsed === 'youtube' && !target.startsWith('scsearch');
  let probe: ProbedStreamInfo | null = null;

  try {
    probe = await probeStreamWithYtDlp(target, formatSelector, useCookies, isYt);
  } catch (probeErr: any) {
    // Bubble up bot/429 immediately so outer loop handles cookie-free retry or SoundCloud fallback
    if (probeErr instanceof ExtractorError && probeErr.classified.category === 'BOT_OR_IP_BLOCK') {
      throw probeErr;
    }
    logger.warn(`[AUDIO] Probe failed for "${target}", trying direct pipe fallback: ${probeErr?.message || probeErr}`, 'AUDIO');
    return spawnYtDlpPipeFallback(target, formatSelector, sourceUsed, useCookies, filters, null);
  }

  // Primary: single FFmpeg process reading CDN URL directly with reconnect + probesize 128k
  try {
    return await spawnHybridFfmpegFromUrl(probe, sourceUsed, filters);
  } catch (directErr: any) {
    logger.warn(
      `[AUDIO] Direct FFmpeg URL stream failed (${probe.formatId}/${probe.acodec}), falling back to yt-dlp pipe: ${directErr?.message || directErr}`,
      'AUDIO'
    );
    return spawnYtDlpPipeFallback(target, formatSelector, sourceUsed, useCookies, filters, probe);
  }
}

async function resolveViaPiped(videoId: string): Promise<ProbedStreamInfo | null> {
  if (!config.pipedApiUrl) return null;
  try {
    const res = await fetch(`${config.pipedApiUrl}/streams/${encodeURIComponent(videoId)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      audioStreams?: Array<{
        url?: string;
        mimeType?: string;
        codec?: string;
        bitrate?: number;
        format?: string;
      }>;
    };
    const streams = (data.audioStreams || []).filter((s) => Boolean(s?.url));
    if (streams.length === 0) return null;

    streams.sort((a, b) => {
      const aOpus = /opus|webm/i.test(`${a.codec || ''} ${a.mimeType || ''}`) ? 1 : 0;
      const bOpus = /opus|webm/i.test(`${b.codec || ''} ${b.mimeType || ''}`) ? 1 : 0;
      if (aOpus !== bOpus) return bOpus - aOpus;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });

    const best = streams[0];
    const isOpus = /opus|webm/i.test(`${best.codec || ''} ${best.mimeType || ''}`);
    return {
      streamUrl: best.url!,
      formatId: 'piped',
      acodec: isOpus ? 'opus' : String(best.codec || 'aac'),
      ext: isOpus ? 'webm' : String(best.format || 'm4a').toLowerCase(),
      abr: typeof best.bitrate === 'number' ? Math.round(best.bitrate / 1000) : null,
      asr: isOpus ? 48000 : null,
      protocol: 'https',
      httpHeaders: {},
    };
  } catch (err: any) {
    logger.warn(`[ALT-YT] Piped resolver failed: ${err?.message || err}`, 'AUDIO');
    return null;
  }
}

async function resolveViaInvidious(videoId: string): Promise<ProbedStreamInfo | null> {
  if (!config.invidiousUrl) return null;
  try {
    const res = await fetch(
      `${config.invidiousUrl}/api/v1/videos/${encodeURIComponent(videoId)}?local=false`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      adaptiveFormats?: Array<{
        url?: string;
        type?: string;
        bitrate?: string | number;
        itag?: string | number;
        container?: string;
        audioSampleRate?: string | number;
      }>;
    };
    const audioOnly = (data.adaptiveFormats || []).filter(
      (f) => Boolean(f?.url) && /^audio\//i.test(f?.type || '')
    );
    if (audioOnly.length === 0) return null;

    audioOnly.sort((a, b) => {
      const aOpus = /opus|webm/i.test(`${a.type || ''} ${a.container || ''}`) ? 1 : 0;
      const bOpus = /opus|webm/i.test(`${b.type || ''} ${b.container || ''}`) ? 1 : 0;
      if (aOpus !== bOpus) return bOpus - aOpus;
      return Number(b.bitrate || 0) - Number(a.bitrate || 0);
    });

    const best = audioOnly[0];
    const isOpus = /opus|webm/i.test(`${best.type || ''} ${best.container || ''}`);
    const bps = Number(best.bitrate || 0);
    const asr = Number(best.audioSampleRate || 0);
    return {
      streamUrl: best.url!,
      formatId: `inv-${best.itag || 'audio'}`,
      acodec: isOpus ? 'opus' : 'aac',
      ext: isOpus ? 'webm' : String(best.container || 'm4a').toLowerCase(),
      abr: bps > 0 ? Math.round(bps / 1000) : null,
      asr: asr > 0 ? asr : isOpus ? 48000 : null,
      protocol: 'https',
      httpHeaders: {},
    };
  } catch (err: any) {
    logger.warn(`[ALT-YT] Invidious resolver failed: ${err?.message || err}`, 'AUDIO');
    return null;
  }
}

async function resolveViaCobalt(youtubeUrl: string): Promise<ProbedStreamInfo | null> {
  if (!config.cobaltApiUrl) return null;
  try {
    const res = await fetch(`${config.cobaltApiUrl}/`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: youtubeUrl,
        downloadMode: 'audio',
        audioFormat: 'opus',
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { status?: string; url?: string };
    if (!data?.url || (data.status && !['tunnel', 'redirect', 'stream'].includes(data.status))) {
      return null;
    }
    return {
      streamUrl: data.url,
      formatId: 'cobalt',
      acodec: 'opus',
      ext: 'ogg',
      abr: 128,
      asr: 48000,
      protocol: 'https',
      httpHeaders: {},
    };
  } catch (err: any) {
    logger.warn(`[ALT-YT] Cobalt resolver failed: ${err?.message || err}`, 'AUDIO');
    return null;
  }
}

async function tryConfiguredAltYouTube(
  youtubeUrl: string,
  filters: ReturnType<typeof normalizeFilters>
): Promise<AudioStreamHandle | null> {
  if (!config.pipedApiUrl && !config.invidiousUrl && !config.cobaltApiUrl) return null;
  const videoId = extractYouTubeVideoId(youtubeUrl);

  const attempts: Array<{ name: string; fn: () => Promise<ProbedStreamInfo | null> }> = [];
  if (config.pipedApiUrl && videoId) attempts.push({ name: 'Piped', fn: () => resolveViaPiped(videoId) });
  if (config.invidiousUrl && videoId) attempts.push({ name: 'Invidious', fn: () => resolveViaInvidious(videoId) });
  if (config.cobaltApiUrl) attempts.push({ name: 'Cobalt', fn: () => resolveViaCobalt(youtubeUrl) });

  for (const attempt of attempts) {
    const probe = await attempt.fn();
    if (!probe) continue;
    try {
      logger.info(`[ALT-YT] Streaming YouTube audio via ${attempt.name} (${probe.formatId}/${probe.acodec})`, 'AUDIO');
      return await spawnHybridFfmpegFromUrl(probe, 'youtube', filters);
    } catch (err: any) {
      logger.warn(`[ALT-YT] ${attempt.name} stream failed: ${err?.message || err}`, 'AUDIO');
    }
  }

  return null;
}

async function trySoundCloudFallback(
  youtubeUrl: string,
  fallbackTitle: string | undefined,
  filters: ReturnType<typeof normalizeFilters>
): Promise<AudioStreamHandle | null> {
  const titleCandidate = fallbackTitle || (await resolveYouTubeOEmbed(youtubeUrl))?.title;
  if (!titleCandidate) return null;

  const queries = buildSoundCloudFallbackQueries(titleCandidate);
  for (const scQuery of queries) {
    try {
      logger.info(`[FALLBACK] Trying SoundCloud for: "${scQuery}"`, 'YTDLP');
      return await resolveWithHybridPipeline(
        `scsearch5:${scQuery}`,
        SC_AUDIO_FORMAT,
        'soundcloud',
        false,
        filters
      );
    } catch (scErr: any) {
      logger.warn(`[FALLBACK] SoundCloud fallback failed for "${scQuery}": ${scErr?.message || scErr}`, 'YTDLP');
    }
  }
  return null;
}

/**
 * Primary 2026 Hybrid Audio Pipeline:
 * 1. Direct Opus Pass-through (YouTube format 251 WebM/Ogg Opus 48kHz, neutral filters)
 *    -> ZERO PCM decode/re-encode, inlineVolume=false, encoder=none.
 * 2. Clean FFmpeg libopus Re-encode (SoundCloud AAC/MP3/HLS, M4A, or custom volume/bass/loudnorm)
 *    -> 48kHz stereo, pre-gain headroom + alimiter=limit=0.95, OggOpus passthrough.
 * 3. Fallback Raw PCM (48kHz s16le stereo) ONLY if ffmpeg lacks libopus.
 */
export async function createAudioStream(
  url: string,
  fallbackTitle?: string,
  filterOptions: AudioFilterOptions | number = 100
): Promise<AudioStreamHandle> {
  const cleanUrl = url.trim();
  const filters = normalizeFilters(
    typeof filterOptions === 'number' ? { volume: filterOptions } : filterOptions
  );

  if (isSpotifyUrl(cleanUrl)) {
    throw new Error('Không thể stream trực tiếp URL Spotify (DRM). Phải phân giải sang YouTube/SoundCloud trước.');
  }

  if (isDirectAudioUrl(cleanUrl)) {
    const ext = (cleanUrl.split('?')[0].split('.').pop() || '').toLowerCase();
    const fakeProbe: ProbedStreamInfo = {
      streamUrl: cleanUrl,
      formatId: 'direct',
      acodec: ext === 'opus' || ext === 'ogg' ? 'opus' : ext || 'unknown',
      ext: ext || 'unknown',
      abr: null,
      asr: null,
      protocol: 'https',
      httpHeaders: {},
    };
    return spawnHybridFfmpegFromUrl(fakeProbe, 'direct', filters);
  }

  if (isYouTubeUrl(cleanUrl)) {
    let lastError: ExtractorError | Error | null = null;

    // Cookie-free priority mode: route YouTube requests to optional alt resolvers + SoundCloud first
    if (config.audioSourcePriority === 'soundcloud') {
      logger.info('[AUDIO] AUDIO_SOURCE_PRIORITY=soundcloud — avoiding YouTube cookie usage.', 'AUDIO');
      const altHandle = await tryConfiguredAltYouTube(cleanUrl, filters);
      if (altHandle) return altHandle;

      const scHandle = await trySoundCloudFallback(cleanUrl, fallbackTitle, filters);
      if (scHandle) return scHandle;

      // Last-resort cookie-free YouTube attempt only if not in cooldown
      if (!isYouTubeCooldownActive()) {
        try {
          return await resolveWithHybridPipeline(cleanUrl, YT_AUDIO_FORMAT, 'youtube', false, filters);
        } catch (err: any) {
          lastError =
            err instanceof ExtractorError
              ? err
              : new ExtractorError(classifyYtDlpError(err?.message || String(err)));
        }
      }

      throw (
        lastError ||
        new ExtractorError(
          classifyYtDlpError('Không tìm thấy bản phát SoundCloud cho bài hát YouTube này.')
        )
      );
    }

    // Standard mode: try YouTube (cookies -> cookie-free) unless in cooldown
    if (!isYouTubeCooldownActive()) {
      const cookieAttempts: boolean[] = config.hasCookies ? [true, false] : [false];
      for (const useCookies of cookieAttempts) {
        try {
          return await resolveWithHybridPipeline(
            cleanUrl,
            YT_AUDIO_FORMAT,
            'youtube',
            useCookies,
            filters
          );
        } catch (err: any) {
          lastError =
            err instanceof ExtractorError
              ? err
              : new ExtractorError(classifyYtDlpError(err?.message || String(err)));
          logger.warn(
            `[YTDLP] YouTube stream failed (${useCookies ? 'cookies' : 'cookie-free'}): ${lastError.message}`,
            'YTDLP'
          );
          if (err instanceof ExtractorError && err.classified.category === 'BOT_OR_IP_BLOCK' && useCookies) {
            triggerYouTubeCooldown(180_000, 'cookie bot/IP block');
            logger.info('[YTDLP] Retrying YouTube stream without cookies...', 'YTDLP');
            continue;
          }
          break;
        }
      }
    } else {
      logger.info('[YTDLP] Skipping YouTube stream during cooldown; using alternative/SoundCloud fallback.', 'YTDLP');
    }

    // Optional self-hosted Piped / Invidious / Cobalt backend before SoundCloud search
    const altHandle = await tryConfiguredAltYouTube(cleanUrl, filters);
    if (altHandle) return altHandle;

    // Progressive SoundCloud fallback with stripped feat./collab queries
    const scHandle = await trySoundCloudFallback(cleanUrl, fallbackTitle, filters);
    if (scHandle) return scHandle;

    throw (
      lastError ||
      new ExtractorError(
        classifyYtDlpError('Không thể phát luồng âm thanh từ YouTube hoặc nguồn dự phòng SoundCloud.')
      )
    );
  }

  // Non-YouTube sources (SoundCloud, Bandcamp, etc.)
  return resolveWithHybridPipeline(
    cleanUrl,
    SC_AUDIO_FORMAT,
    cleanUrl.includes('soundcloud.com') ? 'soundcloud' : 'direct',
    false,
    filters
  );
}
