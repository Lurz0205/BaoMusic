/**
 * Types representing tracks, queue state, NodeLink/Lavalink v4 nodes, and bot status.
 */

export type TrackSource = 'youtube' | 'soundcloud' | 'spotify' | 'unknown';

export interface TrackData {
  title: string;
  author?: string;
  url: string;
  thumbnail?: string;
  duration: number; // in seconds
  durationString: string;
  isStream?: boolean;
  requestedBy: {
    username: string;
    avatarUrl?: string;
  };
  source: TrackSource;
}

export interface LavalinkNodeConfig {
  name: string;
  host: string;
  port: number;
  password: string;
  secure: boolean;
  group?: string;
}

export interface LavalinkNodeStatus {
  name: string;
  host: string;
  port: number;
  url: string;
  secure: boolean;
  state: 'connected' | 'connecting' | 'disconnecting' | 'disconnected';
  players: number;
  playingPlayers: number;
  cpuLoad: number | null;
  memoryUsedMb: number | null;
  uptimeSec: number | null;
  penalties: number;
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
  is247: boolean;
  channelName: string | null;
  voiceChannelId: string | null;
  playbackDuration: number;
  nodeName: string | null;
  playerPing: number;
}

export interface BotStatus {
  online: boolean;
  username: string | null;
  avatarUrl: string | null;
  latency: number;
  guildsCount: number;
  uptime: number; // in seconds
  activePlayersCount: number;
  isConfigured: boolean;
  connectedNodes: number;
  totalNodes: number;
}

export interface CommandInfo {
  name: string;
  description: string;
  options?: any[];
}
