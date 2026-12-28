import { Readable } from 'stream';
import { StreamType } from '@discordjs/voice';

export interface MediaMetadata {
  id: string;
  title: string;
  url: string;
  thumbnail: string;
  duration: number; // in seconds
  durationString: string;
  source?: 'youtube' | 'soundcloud' | 'unknown';
}

export type YtDlpErrorCategory =
  | 'EXTRACTION'
  | 'BOT_OR_IP_BLOCK'
  | 'TIMEOUT_NETWORK'
  | 'UNKNOWN';

export interface ClassifiedYtDlpError {
  category: YtDlpErrorCategory;
  rawMessage: string;
  summary: string;
}

export type AudioPipelineMode =
  | 'passthrough-opus'
  | 'ffmpeg-libopus'
  | 'ffmpeg-raw-pcm';

export interface AudioFilterOptions {
  volume?: number; // 0-120 (default 100)
  bassBoostDb?: number; // 0-6 dB (default 0)
  normalize?: boolean; // optional 1-pass loudnorm (default false)
  channelBitrateBps?: number | null; // Discord voice channel bitrate
}

export interface AudioStreamMeta {
  sourceLabel: 'yt' | 'sc' | 'direct';
  formatId: string;
  acodec: string;
  ext: string;
  abr: number | null;
  asr: number | null;
  mode: AudioPipelineMode;
  encoder: string;
  bitrateKbps: number;
  filterSummary: string;
  channelBitrateKbps: number | null;
}

export interface AudioStreamHandle {
  stream: Readable;
  inputType: StreamType;
  sourceUsed: 'youtube' | 'soundcloud' | 'direct';
  meta: AudioStreamMeta;
  kill: () => void;
}

export interface DaveSupportStatus {
  loaded: boolean;
  version: string | null;
  protocolVersion: number | null;
}

export interface CookieFileMetadata {
  path: string;
  exists: boolean;
  sizeBytes: number;
  validBasic: boolean;
  lastUpdated: string | null;
}

export interface RuntimeDiagnostics {
  environment: {
    nodeEnv: string;
    runtimeHost: 'ai-studio' | 'render' | 'local';
  };
  nodeVersion: string;
  jsRuntime: string;
  ytDlpPath: string | null;
  ytDlpVersion: string;
  ffmpegPath: string | null;
  ffmpegVersion: string;
  dave: DaveSupportStatus;
  voice: {
    discordJsVersion: string | null;
    voiceLibVersion: string | null;
    dave: DaveSupportStatus;
  };
  secrets: {
    BOT_TOKEN: boolean;
    CLIENT_ID: boolean;
    YTDLP_COOKIES_BASE64: boolean;
    DASHBOARD_API_KEY: boolean;
    SPOTIFY_CLIENT_ID: boolean;
    SPOTIFY_CLIENT_SECRET: boolean;
    YTDLP_PROXY: boolean;
  };
  cookieFile: CookieFileMetadata;
  cookiePriority: string;
  cookiesSource: 'base64' | 'file' | 'none';
  proxyConfigured: boolean;
}
