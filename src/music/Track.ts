import { LoadType, Track as ShoukakuTrack } from 'shoukaku';
import { TrackData, TrackSource } from '../types.js';
import { logger } from '../utils/logger.js';
import { SpotifyUtils } from '../utils/spotify.js';
import { formatDurationMs, resolveWithNodeLink } from './lavalink.js';

function mapSourceName(sourceName?: string, url?: string): TrackSource {
  const s = (sourceName || '').toLowerCase();
  const u = (url || '').toLowerCase();
  if (s.includes('youtube') || u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  if (s.includes('soundcloud') || u.includes('soundcloud.com')) return 'soundcloud';
  if (s.includes('spotify') || u.includes('spotify.com')) return 'spotify';
  return 'unknown';
}

export class Track implements TrackData {
  public encoded: string;
  public readonly identifier?: string;
  public readonly title: string;
  public readonly author?: string;
  public readonly url: string;
  public readonly thumbnail?: string;
  public readonly duration: number; // seconds
  public readonly durationString: string;
  public readonly isStream: boolean;
  public readonly requestedBy: {
    username: string;
    avatarUrl?: string;
  };
  public source: TrackSource;

  constructor(
    data: TrackData & {
      encoded: string;
      identifier?: string;
    }
  ) {
    this.encoded = data.encoded;
    this.identifier = data.identifier;
    this.title = data.title;
    this.author = data.author;
    this.url = data.url;
    this.thumbnail = data.thumbnail;
    this.duration = data.duration;
    this.durationString = data.durationString;
    this.isStream = Boolean(data.isStream);
    this.requestedBy = data.requestedBy;
    this.source = data.source;
  }

  public static fromShoukakuTrack(
    raw: ShoukakuTrack,
    requestedBy: { username: string; avatarUrl?: string }
  ): Track {
    const info = raw.info;
    const isStream = Boolean(info.isStream);
    const durationSec = isStream ? 0 : Math.max(0, Math.floor((info.length || 0) / 1000));
    const url = info.uri || `https://www.youtube.com/watch?v=${info.identifier}`;
    const source = mapSourceName(info.sourceName, url);

    // Build fallback YouTube thumbnail if NodeLink didn't attach artworkUrl
    let thumbnail = info.artworkUrl || undefined;
    if (!thumbnail && source === 'youtube' && /^[a-zA-Z0-9_-]{11}$/.test(info.identifier)) {
      thumbnail = `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg`;
    }

    return new Track({
      encoded: raw.encoded,
      identifier: info.identifier,
      title: info.title || 'Unknown Title',
      author: info.author && info.author !== 'Unknown artist' ? info.author : undefined,
      url,
      thumbnail,
      duration: durationSec,
      durationString: formatDurationMs(info.length || 0, isStream),
      isStream,
      requestedBy,
      source,
    });
  }

  /**
   * Ensures a track has a valid Lavalink encoded string before calling player.playTrack().
   * (Spotify fallback tracks are lazily resolved on NodeLink right before playback.)
   */
  public async ensureEncoded(): Promise<string> {
    if (this.encoded) return this.encoded;

    logger.info(`[NODELINK] Resolving lazy track "${this.title}"...`, 'NODELINK');
    const result = await resolveWithNodeLink(this.title, { allowFallbackSearch: true });
    if (result.loadType === LoadType.TRACK) {
      this.encoded = result.data.encoded;
      this.source = mapSourceName(result.data.info.sourceName, result.data.info.uri);
      return this.encoded;
    }
    if (result.loadType === LoadType.SEARCH && result.data.length > 0) {
      this.encoded = result.data[0].encoded;
      this.source = mapSourceName(result.data[0].info.sourceName, result.data[0].info.uri);
      return this.encoded;
    }
    throw new Error(`Không tìm thấy nguồn phát trên NodeLink cho "${this.title}".`);
  }

  public toJSON(): TrackData {
    return {
      title: this.title,
      author: this.author,
      url: this.url,
      thumbnail: this.thumbnail,
      duration: this.duration,
      durationString: this.durationString,
      isStream: this.isStream,
      requestedBy: this.requestedBy,
      source: this.source,
    };
  }

  /**
   * Resolves a URL or search query through NodeLink / Lavalink v4 (with optional Spotify API metadata fallback).
   */
  public static async from(
    input: string,
    requestedBy: { username: string; avatarUrl?: string }
  ): Promise<{ tracks: Track[]; playlistName?: string }> {
    const cleanInput = input.trim();
    if (!cleanInput) {
      return { tracks: [] };
    }

    // 1. Try NodeLink directly first (supports YouTube, SoundCloud, Bandcamp, and Spotify if LavaSrc is enabled)
    let nodeLinkError: string | null = null;
    try {
      const response = await resolveWithNodeLink(cleanInput);

      switch (response.loadType) {
        case LoadType.TRACK:
          return {
            tracks: [Track.fromShoukakuTrack(response.data, requestedBy)],
          };

        case LoadType.PLAYLIST:
          return {
            playlistName: response.data.info?.name || 'Playlist',
            tracks: response.data.tracks.map((t) => Track.fromShoukakuTrack(t, requestedBy)),
          };

        case LoadType.SEARCH:
          if (response.data.length > 0) {
            return {
              tracks: [Track.fromShoukakuTrack(response.data[0], requestedBy)],
            };
          }
          break;

        case LoadType.ERROR:
          nodeLinkError = response.data?.message || 'NodeLink load error';
          logger.warn(`[NODELINK] Load error for "${cleanInput}": ${nodeLinkError}`, 'NODELINK');
          break;

        case LoadType.EMPTY:
        default:
          break;
      }
    } catch (err: any) {
      nodeLinkError = err?.message || String(err);
      // If no node is connected at all, fail fast with a clear message
      if (nodeLinkError.includes('Chưa có NodeLink')) {
        throw err;
      }
      logger.warn(`[NODELINK] Resolve exception for "${cleanInput}": ${nodeLinkError}`, 'NODELINK');
    }

    // 2. Fallback for blocked YouTube URLs: fetch title via public oEmbed API and resolve on SoundCloud via NodeLink
    const isYouTubeUrl = /(?:youtube\.com|youtu\.be)/i.test(cleanInput);
    if (isYouTubeUrl) {
      const oembedTitle = await Track.fetchYouTubeOEmbedTitle(cleanInput);
      if (oembedTitle) {
        logger.info(
          `[NODELINK] YouTube URL blocked/failed; trying SoundCloud fallback for "${oembedTitle}"...`,
          'NODELINK'
        );
        try {
          const scResult = await resolveWithNodeLink(oembedTitle, {
            allowFallbackSearch: false,
            forcePrefix: 'scsearch',
          });
          if (scResult.loadType === LoadType.TRACK) {
            return {
              tracks: [Track.fromShoukakuTrack(scResult.data, requestedBy)],
            };
          }
          if (scResult.loadType === LoadType.SEARCH && scResult.data.length > 0) {
            return {
              tracks: [Track.fromShoukakuTrack(scResult.data[0], requestedBy)],
            };
          }
        } catch (scErr: any) {
          logger.warn(
            `[NODELINK] SoundCloud fallback failed for "${oembedTitle}": ${scErr?.message || scErr}`,
            'NODELINK'
          );
        }
      }
    }

    // 3. Fallback for Spotify URLs using Spotify Web API metadata (lazy-resolved on NodeLink before play)
    if (SpotifyUtils.isSpotifyUrl(cleanInput)) {
      if (cleanInput.includes('/track/')) {
        const info = await SpotifyUtils.getTrackInfo(cleanInput);
        if (info) {
          return {
            tracks: [
              new Track({
                encoded: '',
                title: `${info.title} - ${info.artist}`,
                author: info.artist,
                url: info.url,
                duration: 0,
                durationString: '--:--',
                requestedBy,
                source: 'spotify',
              }),
            ],
          };
        }
      } else if (cleanInput.includes('/playlist/')) {
        const tracks = await SpotifyUtils.getPlaylistTracks(cleanInput);
        if (tracks.length > 0) {
          return {
            playlistName: 'Spotify Playlist',
            tracks: tracks.map(
              (t) =>
                new Track({
                  encoded: '',
                  title: `${t.title} - ${t.artist}`,
                  author: t.artist,
                  url: t.url,
                  duration: 0,
                  durationString: '--:--',
                  requestedBy,
                  source: 'spotify',
                })
            ),
          };
        }
      } else if (cleanInput.includes('/album/')) {
        const tracks = await SpotifyUtils.getAlbumTracks(cleanInput);
        if (tracks.length > 0) {
          return {
            playlistName: 'Spotify Album',
            tracks: tracks.map(
              (t) =>
                new Track({
                  encoded: '',
                  title: `${t.title} - ${t.artist}`,
                  author: t.artist,
                  url: t.url,
                  duration: 0,
                  durationString: '--:--',
                  requestedBy,
                  source: 'spotify',
                })
            ),
          };
        }
      }
      throw new Error(
        'NodeLink không hỗ trợ trực tiếp link Spotify này và thiếu/lỗi SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET.'
      );
    }

    if (nodeLinkError) {
      throw new Error(`NodeLink không thể tải nguồn nhạc: ${nodeLinkError}`);
    }

    return { tracks: [] };
  }

  private static async fetchYouTubeOEmbedTitle(url: string): Promise<string | null> {
    try {
      const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const data = (await res.json()) as { title?: string; author_name?: string };
      const title = (data.title || '').trim();
      if (!title) return null;
      const author = (data.author_name || '').trim();
      return author && !title.toLowerCase().includes(author.toLowerCase())
        ? `${title} ${author}`
        : title;
    } catch {
      return null;
    }
  }
}
