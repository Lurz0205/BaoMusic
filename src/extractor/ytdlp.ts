import { execFile } from 'child_process';
import { YouTube } from 'youtube-sr';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ensureYtDlp, resolveFfmpegBinary } from './binaries.js';
import { classifyYtDlpError, ExtractorError } from './errors.js';
import { MediaMetadata } from './types.js';

let youTube429CooldownUntil = 0;

export function isYouTubeCooldownActive(): boolean {
  return Date.now() < youTube429CooldownUntil;
}

export function triggerYouTubeCooldown(durationMs = 180_000, reason = 'rate-limit (429)'): void {
  youTube429CooldownUntil = Math.max(youTube429CooldownUntil, Date.now() + durationMs);
  logger.warn(
    `[YTDLP] YouTube ${reason} detected — bypassing YouTube scraping for ${Math.round(durationMs / 1000)}s and using fallback.`,
    'YTDLP'
  );
}

export function isYouTubeUrl(url: string): boolean {
  return /^(https?:\/\/)?(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(url.trim());
}

export function extractYouTubeVideoId(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    // ignore invalid URL
  }
  return null;
}

export function isSpotifyUrl(url: string): boolean {
  return /open\.spotify\.com\/(?:intl-[a-zA-Z-]+\/)?(track|playlist|album)\//i.test(url.trim());
}

export function formatDuration(durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '0:00';
  const total = Math.floor(durationSec);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function cleanTitleForSearch(title: string): string {
  return title
    .replace(/\(Official\s*(Music\s*)?(Video|Audio|M\/?V)\)/gi, '')
    .replace(/\[Official\s*(Music\s*)?(Video|Audio|M\/?V)\]/gi, '')
    .replace(/\(Lyric(s)?\s*(Video)?\)/gi, '')
    .replace(/\[Lyric(s)?\s*(Video)?\]/gi, '')
    .replace(/\[(M\/?V|HD|4K|Audio)\]/gi, '')
    .replace(/\((M\/?V|HD|4K(\s*Remaster)?|Audio|Visualizer)\)/gi, '')
    .replace(/\|\s*(Official\s*)?(Music\s*)?(Video|Audio|Lyrics?|M\/?V|Visualizer)\b.*$/gi, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Generates up to 3 progressive SoundCloud search queries from a noisy YouTube title.
 * Example: "Món quà - Thỏ Da LAB ft. Hoàng Tôn, OSAD (Lyrics Video)"
 * -> ["Món quà - Thỏ Da LAB ft. Hoàng Tôn, OSAD", "Món quà - Thỏ Da LAB", "Món quà"]
 */
export function buildSoundCloudFallbackQueries(title: string): string[] {
  const base = cleanTitleForSearch(title);
  if (!base) return [];

  const seen = new Set<string>();
  const queries: string[] = [];
  const push = (q: string) => {
    const cleaned = q.replace(/[\s-]+$/, '').replace(/^[\s-]+/, '').replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length < 3) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(cleaned);
  };

  // 1. Full cleaned title
  push(base);

  // 2. Strip featuring / collab tails (ft., feat., x ..., comma-separated artists)
  const noFeat = base
    .replace(/\s+(ft\.?|feat\.?|featuring)\s+.+$/i, '')
    .replace(/\s+[x×]\s+.+$/i, '')
    .trim();
  if (noFeat && noFeat !== base) {
    push(noFeat);
  }

  // 3. Core song title before separator (if reasonably descriptive)
  const sepSource = noFeat || base;
  const parts = sepSource.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const first = parts[0].trim();
    if (first.length >= 4) {
      push(first);
    }
    const noDash = sepSource.replace(/\s+[-–—]\s+/g, ' ').trim();
    if (noDash.length >= 4) {
      push(noDash);
    }
  }

  return queries.slice(0, 3);
}

export interface BuildYtDlpArgsOptions {
  useCookies?: boolean;
  includeJsRuntime?: boolean;
}

/**
 * Builds clean 2026 yt-dlp flags:
 * - No hardcoded Chrome/121 UA or --impersonate chrome
 * - No stale android,web player_client overrides
 * - Uses Node.js JS runtime + remote EJS solver for YouTube n-sig solving
 * - Supports YTDLP_COOKIES_PATH / YTDLP_COOKIES_BASE64 and YTDLP_PROXY
 */
export async function buildYtDlpArgs(
  baseArgs: string[],
  options: BuildYtDlpArgsOptions = {}
): Promise<string[]> {
  const args = [...baseArgs];

  args.push('--force-ipv4');
  args.push('--socket-timeout', '10');
  args.push('--retries', '2');
  args.push('--fragment-retries', '2');

  if (options.includeJsRuntime !== false) {
    args.push('--js-runtimes', `node:${process.execPath}`);
    args.push('--remote-components', 'ejs:github');
  }

  const ffmpegBin = await resolveFfmpegBinary();
  if (ffmpegBin) {
    args.push('--ffmpeg-location', ffmpegBin);
  }

  if (options.useCookies) {
    const cookieInfo = config.resolvedCookieSource;
    if (cookieInfo.path) {
      args.push('--cookies', cookieInfo.path);
    }
  }

  if (config.ytdlpProxy) {
    args.push('--proxy', config.ytdlpProxy);
  }

  return args;
}

export async function runYtDlp(args: string[], timeoutMs = 20_000): Promise<string> {
  const binaryPath = await ensureYtDlp(false);

  return new Promise((resolve, reject) => {
    execFile(
      binaryPath,
      args,
      { maxBuffer: 15 * 1024 * 1024, timeout: timeoutMs },
      (error, stdout, stderr) => {
        const stderrText = (stderr || '').trim();

        if (stderrText) {
          const classified = classifyYtDlpError(stderrText);
          if (classified.category === 'BOT_OR_IP_BLOCK') {
            if (/429|too many requests/i.test(stderrText)) {
              triggerYouTubeCooldown(180_000, 'rate-limit (429)');
            } else if (args.includes('--cookies')) {
              triggerYouTubeCooldown(180_000, 'cookie bot/IP block');
            }
          }
          if (error) {
            logger.warn(`[YTDLP][${classified.category}] ${classified.summary}\n${stderrText}`, 'YTDLP');
          }
        }

        if (error) {
          if (stdout && stdout.trim().length > 0) {
            return resolve(stdout);
          }
          const errText = stderrText || error.message || 'yt-dlp execution failed';
          return reject(new ExtractorError(classifyYtDlpError(errText)));
        }

        resolve(stdout || '');
      }
    );
  });
}

export async function resolveYouTubeOEmbed(
  url: string
): Promise<{ title: string; thumbnail: string } | null> {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { title?: string; thumbnail_url?: string };
    if (!data.title) return null;
    return {
      title: data.title,
      thumbnail: data.thumbnail_url || '',
    };
  } catch {
    return null;
  }
}

function parseJsonLinesMetadata(output: string, fallbackUrl: string, limit: number): MediaMetadata[] {
  const lines = output.trim().split('\n');
  const results: MediaMetadata[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item._type === 'playlist' && item.url && (item.url.includes('channel/') || item.url.includes('@'))) {
        continue;
      }
      const id = String(item.id || '');
      const url = String(
        item.webpage_url ||
          item.url ||
          (id ? `https://www.youtube.com/watch?v=${id}` : fallbackUrl)
      );
      if (!url) continue;
      const duration = Number(item.duration) || 0;
      const source: MediaMetadata['source'] = isYouTubeUrl(url)
        ? 'youtube'
        : url.includes('soundcloud.com')
          ? 'soundcloud'
          : 'unknown';

      results.push({
        id,
        title: String(item.title || item.fulltitle || 'Unknown Title'),
        url,
        thumbnail: String(item.thumbnails?.[0]?.url || item.thumbnail || ''),
        duration,
        durationString: String(item.duration_string || formatDuration(duration)),
        source,
      });
    } catch {
      // Skip non-JSON diagnostic lines
    }
    if (results.length >= limit) break;
  }

  return results;
}

/**
 * Resolves metadata for a URL (YouTube video/playlist, SoundCloud, Bandcamp) or searches by keyword.
 * Never passes Spotify URLs to yt-dlp.
 */
export async function searchMedia(query: string, limit = 5): Promise<MediaMetadata[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  const isUrl = /^https?:\/\//i.test(cleanQuery);
  if (isUrl && isSpotifyUrl(cleanQuery)) {
    throw new Error('Link Spotify phải được xử lý qua Spotify API, không truyền trực tiếp vào yt-dlp.');
  }

  // 1. Keyword search: fast youtube-sr first (low RAM/CPU)
  if (!isUrl) {
    try {
      const srResults = await YouTube.search(cleanQuery, { limit, type: 'video' });
      if (srResults && srResults.length > 0) {
        return srResults.map((v) => {
          const sec = (v.duration || 0) / 1000;
          return {
            id: v.id || '',
            title: v.title || 'Unknown Title',
            url: v.url,
            thumbnail: v.thumbnail?.url || '',
            duration: sec,
            durationString: v.durationFormatted || formatDuration(sec),
            source: 'youtube' as const,
          };
        });
      }
    } catch (err: any) {
      logger.warn(`youtube-sr search failed for "${cleanQuery}": ${err?.message || err}`, 'YTDLP');
    }

    // Fallback keyword search via yt-dlp (if not rate-limited)
    if (!isYouTubeCooldownActive()) {
      try {
        const args = await buildYtDlpArgs(
          [`ytsearch${limit}:${cleanQuery}`, '--flat-playlist', '--dump-json', '--no-warnings'],
          { useCookies: false }
        );
        const output = await runYtDlp(args, 15_000);
        const parsed = parseJsonLinesMetadata(output, '', limit);
        if (parsed.length > 0) return parsed;
      } catch (err: any) {
        logger.warn(`yt-dlp ytsearch failed for "${cleanQuery}": ${err?.message || err}`, 'YTDLP');
      }
    }

    // Final keyword fallback: SoundCloud search via yt-dlp
    try {
      const args = await buildYtDlpArgs(
        [`scsearch${limit}:${cleanQuery}`, '--flat-playlist', '--dump-json', '--no-warnings'],
        { useCookies: false, includeJsRuntime: false }
      );
      const output = await runYtDlp(args, 15_000);
      const parsed = parseJsonLinesMetadata(output, '', limit);
      if (parsed.length > 0) return parsed;
    } catch (err: any) {
      logger.warn(`SoundCloud metadata search failed for "${cleanQuery}": ${err?.message || err}`, 'YTDLP');
    }

    return [];
  }

  // 2. Direct URL (YouTube, SoundCloud, Bandcamp, etc.)
  const ytUrl = isYouTubeUrl(cleanQuery);
  const tryOrder: boolean[] =
    ytUrl && config.hasCookies ? [true, false] : [false];

  if (!ytUrl || !isYouTubeCooldownActive()) {
    for (const useCookies of tryOrder) {
      try {
        const args = await buildYtDlpArgs(
          [cleanQuery, '--flat-playlist', '--dump-json', '--no-warnings'],
          { useCookies, includeJsRuntime: ytUrl }
        );
        const output = await runYtDlp(args, 20_000);
        const parsed = parseJsonLinesMetadata(output, cleanQuery, limit);
        if (parsed.length > 0) return parsed;
      } catch (err: any) {
        if (err instanceof ExtractorError && err.classified.category === 'BOT_OR_IP_BLOCK') {
          if (ytUrl && useCookies) {
            logger.warn('Cookie metadata fetch hit bot/IP block, retrying cookie-free...', 'YTDLP');
            continue;
          }
          break;
        }
        logger.warn(`yt-dlp metadata failed (${useCookies ? 'cookies' : 'cookie-free'}): ${err?.message || err}`, 'YTDLP');
      }
    }
  }

  // Fast YouTube oEmbed fallback so single YouTube video URLs still resolve title for SoundCloud fallback
  if (ytUrl && !cleanQuery.includes('/playlist')) {
    const oembed = await resolveYouTubeOEmbed(cleanQuery);
    if (oembed) {
      logger.info(`Resolved YouTube URL metadata via oEmbed: "${oembed.title}"`, 'YTDLP');
      return [
        {
          id: cleanQuery,
          title: oembed.title,
          url: cleanQuery,
          thumbnail: oembed.thumbnail,
          duration: 0,
          durationString: '--:--',
          source: 'youtube',
        },
      ];
    }
  }

  return [];
}

export async function getSuggestions(query: string): Promise<string[]> {
  try {
    const sr = await YouTube.getSuggestions(query);
    return sr
      .map((item: any) => (typeof item === 'string' ? item : item?.title || ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}
