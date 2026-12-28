import { createAudioResource, AudioResource, StreamType } from '@discordjs/voice';
import { TrackData } from '../types.js';
import { logger } from '../utils/logger.js';
import {
  AudioFilterOptions,
  AudioStreamHandle,
  AudioStreamMeta,
  createAudioStream,
  ExtractorError,
  searchMedia,
} from '../extractor/index.js';
import { SpotifyUtils } from '../utils/spotify.js';

export interface ResolvedAudioResource {
  resource: AudioResource<Track>;
  streamHandle: AudioStreamHandle;
  sourceUsed: AudioStreamHandle['sourceUsed'];
  audioMeta: AudioStreamMeta;
}

export class Track implements TrackData {
  public readonly title: string;
  public readonly url: string;
  public readonly thumbnail?: string;
  public readonly duration: number;
  public readonly durationString: string;
  public readonly requestedBy: {
    username: string;
    avatarUrl?: string;
  };
  public readonly source: TrackData['source'];

  constructor(data: TrackData) {
    this.title = data.title;
    this.url = data.url;
    this.thumbnail = data.thumbnail;
    this.duration = data.duration;
    this.durationString = data.durationString;
    this.requestedBy = data.requestedBy;
    this.source = data.source;
  }

  /**
   * Resolves an AudioResource AND returns the underlying AudioStreamHandle so GuildQueue
   * can deterministically kill yt-dlp & ffmpeg child processes on skip/stop/disconnect.
   */
  public async createAudioResourceWithHandle(
    retryCount = 0,
    filterOptions: AudioFilterOptions | number = 100
  ): Promise<ResolvedAudioResource> {
    try {
      let playUrl = this.url;

      // Never pass open.spotify.com URLs directly to yt-dlp (DRM protected)
      if (this.source === 'spotify' || SpotifyUtils.isSpotifyUrl(playUrl)) {
        logger.info(`Resolving Spotify track to playable source: "${this.title}"`, 'QUEUE');
        const searchResults = await searchMedia(this.title, 1);
        if (searchResults.length > 0) {
          playUrl = searchResults[0].url;
          logger.info(`Resolved Spotify track -> ${playUrl}`, 'QUEUE');
        } else {
          throw new Error('Không tìm thấy bản nhạc tương ứng trên YouTube/SoundCloud cho bài hát Spotify này.');
        }
      }

      logger.info(`Creating audio stream for: "${this.title}" (${playUrl})`, 'QUEUE');
      const streamHandle = await createAudioStream(playUrl, this.title, filterOptions);

      // Disable inlineVolume for Opus passthrough streams so @discordjs/voice avoids
      // pure-JS VolumeTransformer + opusscript re-encoding (zero crackling & minimal CPU).
      const isOpusPassthrough =
        streamHandle.inputType === StreamType.OggOpus ||
        streamHandle.inputType === StreamType.WebmOpus;
      const resource = createAudioResource(streamHandle.stream, {
        inputType: streamHandle.inputType,
        metadata: this,
        inlineVolume: !isOpusPassthrough,
      });

      return {
        resource,
        streamHandle,
        sourceUsed: streamHandle.sourceUsed,
        audioMeta: streamHandle.meta,
      };
    } catch (err: any) {
      // Only retry once on transient network/timeout errors (bot blocks & extraction errors already used fallback)
      const isTransient =
        err instanceof ExtractorError && err.classified.category === 'TIMEOUT_NETWORK';

      logger.error(
        `Error creating audio resource for "${this.title}" (attempt ${retryCount + 1}): ${err?.message || err}`
      );

      if (isTransient && retryCount < 1) {
        await new Promise((r) => setTimeout(r, 1000));
        return this.createAudioResourceWithHandle(retryCount + 1, filterOptions);
      }
      throw err;
    }
  }

  public async createAudioResource(): Promise<AudioResource<Track>> {
    const resolved = await this.createAudioResourceWithHandle();
    return resolved.resource;
  }

  public toJSON(): TrackData {
    return {
      title: this.title,
      url: this.url,
      thumbnail: this.thumbnail,
      duration: this.duration,
      durationString: this.durationString,
      requestedBy: this.requestedBy,
      source: this.source,
    };
  }

  /**
   * Parses arbitrary user input or URL into Track objects.
   */
  public static async from(
    input: string,
    requestedBy: { username: string; avatarUrl?: string }
  ): Promise<Track[]> {
    const cleanInput = input.trim();

    // Spotify URLs are handled strictly via Spotify Web API
    if (SpotifyUtils.isSpotifyUrl(cleanInput)) {
      if (cleanInput.includes('/track/')) {
        const info = await SpotifyUtils.getTrackInfo(cleanInput);
        if (info) {
          return [
            new Track({
              title: `${info.title} - ${info.artist}`,
              url: info.url,
              duration: 0,
              durationString: '--:--',
              requestedBy,
              source: 'spotify',
            }),
          ];
        }
      } else if (cleanInput.includes('/playlist/')) {
        const tracks = await SpotifyUtils.getPlaylistTracks(cleanInput);
        if (tracks.length > 0) {
          return tracks.map(
            (t) =>
              new Track({
                title: `${t.title} - ${t.artist}`,
                url: t.url,
                duration: 0,
                durationString: '--:--',
                requestedBy,
                source: 'spotify',
              })
          );
        }
      } else if (cleanInput.includes('/album/')) {
        const tracks = await SpotifyUtils.getAlbumTracks(cleanInput);
        if (tracks.length > 0) {
          return tracks.map(
            (t) =>
              new Track({
                title: `${t.title} - ${t.artist}`,
                url: t.url,
                duration: 0,
                durationString: '--:--',
                requestedBy,
                source: 'spotify',
              })
          );
        }
      }
      throw new Error(
        'Không thể lấy thông tin từ link Spotify này (kiểm tra SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET hoặc đảm bảo playlist công khai).'
      );
    }

    // Direct URLs (YouTube, SoundCloud, Bandcamp, etc.)
    if (/^https?:\/\//i.test(cleanInput)) {
      logger.info(`Fetching metadata for URL: "${cleanInput}"`, 'QUEUE');
      const metadataList = await searchMedia(cleanInput, 50);
      if (metadataList.length > 0) {
        return metadataList.map(
          (item) =>
            new Track({
              title: item.title,
              url: item.url,
              thumbnail: item.thumbnail,
              duration: item.duration,
              durationString: item.durationString,
              requestedBy,
              source: item.source || 'youtube',
            })
        );
      }
      throw new Error('Không thể lấy thông tin bài hát từ đường dẫn này.');
    }

    // Keyword search
    logger.info(`Searching media for query: "${cleanInput}"`, 'QUEUE');
    const searchResults = await searchMedia(cleanInput, 1);
    if (searchResults.length > 0) {
      const v = searchResults[0];
      return [
        new Track({
          title: v.title,
          url: v.url,
          thumbnail: v.thumbnail,
          duration: v.duration,
          durationString: v.durationString,
          requestedBy,
          source: v.source || 'youtube',
        }),
      ];
    }

    throw new Error('Không tìm thấy bài hát nào phù hợp cho yêu cầu này.');
  }
}
