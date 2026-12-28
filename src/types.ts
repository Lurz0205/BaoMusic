/**
 * Types representing the music track, queue state, and system configurations.
 */

export interface TrackData {
  title: string;
  url: string;
  thumbnail?: string;
  duration: number; // in seconds
  durationString: string;
  requestedBy: {
    username: string;
    avatarUrl?: string;
  };
  source: 'youtube' | 'unknown' | 'spotify' | 'soundcloud';
}

export interface QueueAudioMeta {
  sourceLabel: 'yt' | 'sc' | 'direct';
  formatId: string;
  acodec: string;
  ext: string;
  abr: number | null;
  asr: number | null;
  mode: 'passthrough-opus' | 'ffmpeg-libopus' | 'ffmpeg-raw-pcm';
  encoder: string;
  bitrateKbps: number;
  filterSummary: string;
  channelBitrateKbps: number | null;
}

export interface QueueState {
  guildId: string;
  guildName: string;
  currentTrack: TrackData | null;
  tracks: TrackData[];
  previousTracks: TrackData[];
  isPlaying: boolean;
  isPaused: boolean;
  loopMode: 'off' | 'track' | 'queue';
  volume: number;
  bassBoostDb: number;
  normalize: boolean;
  audioMode: QueueAudioMeta['mode'] | null;
  audioMeta: QueueAudioMeta | null;
  channelBitrateKbps: number | null;
  is247: boolean;
  channelName: string | null;
  voiceChannelId: string | null;
  playbackDuration: number;
}

export interface BotStatus {
  online: boolean;
  username: string | null;
  avatarUrl: string | null;
  latency: number;
  guildsCount: number;
  uptime: number; // in seconds
  activePlayersCount: number;
  hasCookies: boolean;
  isConfigured: boolean;
  daveLoaded?: boolean;
}

export interface CommandInfo {
  name: string;
  description: string;
  options?: any[];
}
