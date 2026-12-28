import { Message } from 'discord.js';
import {
  Band,
  LoadType,
  Player,
  PlayerUpdate,
  TrackEndEvent,
  TrackExceptionEvent,
  TrackStuckEvent,
  WebSocketClosedEvent,
} from 'shoukaku';
import { config } from '../config/index.js';
import { QueueState } from '../types.js';
import { buildNowPlayingEmbed, buildPlayerControls } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { getBotClient } from './bot-client.js';
import { getShoukaku, resolveWithNodeLink } from './lavalink.js';
import { Track } from './Track.js';

const MAX_PREVIOUS_TRACKS = 20;
const NOW_PLAYING_REFRESH_MS = 15_000;

function buildBassBoostBands(db: number): Band[] {
  if (db <= 0) return [];
  // Lavalink v4 15-band EQ (gain range: -0.25 .. +1.0)
  const level = db >= 6 ? 0.25 : 0.14;
  return [
    { band: 0, gain: level },
    { band: 1, gain: level * 0.85 },
    { band: 2, gain: level * 0.5 },
    { band: 3, gain: level * 0.2 },
    { band: 4, gain: -0.02 },
  ];
}

export class GuildQueue {
  public readonly guildId: string;
  public readonly guildName: string;
  public player: Player;

  public tracks: Track[] = [];
  public previousTracks: Track[] = [];
  public currentTrack: Track | null = null;

  public loopMode: 'off' | 'track' | 'queue' = 'off';
  public volume = 100;
  public bassBoostDb = 0;
  public is247 = false;
  public voiceChannelId: string;
  public channelName = '';
  public textChannelId?: string;
  public playbackDuration = 0;
  public isPlaying = false;
  public isPaused = false;

  private isDisconnecting = false;
  private isProcessing = false;
  private isTransitioningPrevious = false;
  private isRecoveringFallback = false;
  private readonly fallbackAttempted = new WeakSet<Track>();
  private nowPlayingMessage: Message | null = null;
  private lastNpRefreshAt = 0;

  private idleTimer?: NodeJS.Timeout;
  private emptyChannelTimer?: NodeJS.Timeout;
  private errorAdvanceTimer?: NodeJS.Timeout;

  private readonly onDestroy?: () => void;
  private readonly onChange?: () => void;

  // Bound listeners for clean teardown
  private readonly handleTrackStart: () => void;
  private readonly handleTrackEnd: (event: TrackEndEvent) => void;
  private readonly handleTrackException: (event: TrackExceptionEvent) => void;
  private readonly handleTrackStuck: (event: TrackStuckEvent) => void;
  private readonly handleWsClosed: (event: WebSocketClosedEvent) => void;
  private readonly handlePlayerUpdate: (data: PlayerUpdate) => void;

  constructor(
    guildId: string,
    guildName: string,
    player: Player,
    voiceChannelId: string,
    channelName: string,
    textChannelId?: string,
    onDestroy?: () => void,
    onChange?: () => void
  ) {
    this.guildId = guildId;
    this.guildName = guildName;
    this.player = player;
    this.voiceChannelId = voiceChannelId;
    this.channelName = channelName;
    this.textChannelId = textChannelId;
    this.onDestroy = onDestroy;
    this.onChange = onChange;

    this.handleTrackStart = () => {
      if (this.isDisconnecting) return;
      this.isPlaying = true;
      this.isPaused = false;
      this.lastNpRefreshAt = Date.now();
      this.emitChange();
      if (this.currentTrack) {
        void this.sendNowPlayingEmbed(this.currentTrack);
      }
    };

    this.handleTrackEnd = (event) => {
      if (this.isDisconnecting) return;
      if (this.isRecoveringFallback) return;
      if (event.reason === 'replaced') return;
      if (event.reason === 'stopped' && !this.isTransitioningPrevious && !this.currentTrack) {
        // Explicit stop() already cleared state
        return;
      }
      if (event.reason === 'cleanup') return;

      logger.music(`Track ended (${event.reason}) in "${this.guildName}".`, 'end');
      this.isPlaying = false;
      this.playbackDuration = 0;
      void this.handleTrackFinished();
    };

    this.handleTrackException = (event) => {
      if (this.isDisconnecting) return;
      const failedTrack = this.currentTrack;
      const failedTitle = failedTrack?.title || 'bài hát';
      const msg = event.exception?.message || event.exception?.cause || 'NodeLink playback exception';
      logger.error(`[NODELINK] Track exception for "${failedTitle}" in "${this.guildName}": ${msg}`);

      // If a YouTube track failed playback (e.g. Render IP bot block), try SoundCloud fallback once automatically
      if (
        failedTrack &&
        failedTrack.source === 'youtube' &&
        !this.fallbackAttempted.has(failedTrack)
      ) {
        this.fallbackAttempted.add(failedTrack);
        void this.trySoundCloudFallback(failedTrack, msg);
        return;
      }

      void this.notifyTextChannel(
        `⚠️ Không thể phát **${failedTitle}**\n> Lý do: ${msg.slice(0, 220)}\nĐang tự động chuyển sang bài tiếp theo...`
      );
    };

    this.handleTrackStuck = (event) => {
      if (this.isDisconnecting) return;
      const failedTitle = this.currentTrack?.title || 'bài hát';
      logger.warn(
        `[NODELINK] Track stuck (${event.thresholdMs}ms) for "${failedTitle}" in "${this.guildName}". Skipping...`,
        'NODELINK'
      );
      void this.notifyTextChannel(`⚠️ Luồng âm thanh **${failedTitle}** bị đứng. Đang chuyển bài tiếp theo...`);
      void this.skip();
    };

    this.handleWsClosed = (event) => {
      if (this.isDisconnecting) return;
      logger.warn(
        `[NODELINK] Voice WS closed in "${this.guildName}" | code=${event.code} | byRemote=${event.byRemote} | reason=${event.reason || 'none'}`,
        'NODELINK'
      );
      if (event.code === 4014 || event.code === 4004) {
        this.destroy();
      }
    };

    this.handlePlayerUpdate = (data) => {
      if (this.isDisconnecting) return;
      const nextSec = Math.max(0, Math.floor((data.state?.position || 0) / 1000));
      this.playbackDuration = nextSec;

      // Refresh the live progress bar in Discord smoothly every ~15s
      if (
        this.isPlaying &&
        !this.isPaused &&
        this.currentTrack &&
        this.nowPlayingMessage &&
        Date.now() - this.lastNpRefreshAt >= NOW_PLAYING_REFRESH_MS
      ) {
        this.lastNpRefreshAt = Date.now();
        void this.refreshNowPlayingMessage();
      }
    };

    this.bindPlayerListeners(this.player);
  }

  private bindPlayerListeners(player: Player): void {
    player.on('start', this.handleTrackStart);
    player.on('end', this.handleTrackEnd);
    player.on('exception', this.handleTrackException);
    player.on('stuck', this.handleTrackStuck);
    player.on('closed', this.handleWsClosed);
    player.on('update', this.handlePlayerUpdate);
  }

  private unbindPlayerListeners(player: Player): void {
    try {
      player.off('start', this.handleTrackStart);
      player.off('end', this.handleTrackEnd);
      player.off('exception', this.handleTrackException);
      player.off('stuck', this.handleTrackStuck);
      player.off('closed', this.handleWsClosed);
      player.off('update', this.handlePlayerUpdate);
    } catch {
      // ignore
    }
  }

  public get nodeName(): string | null {
    return this.player?.node?.name || null;
  }

  public get playerPing(): number {
    return typeof this.player?.ping === 'number' ? this.player.ping : -1;
  }

  /**
   * Moves the bot seamlessly to another voice channel without cutting playback.
   */
  public moveToChannel(voiceChannelId: string, channelName: string): void {
    this.voiceChannelId = voiceChannelId;
    this.channelName = channelName;
    try {
      const client = getBotClient();
      const guild = client?.guilds.cache.get(this.guildId);
      guild?.shard.send({
        op: 4,
        d: {
          guild_id: this.guildId,
          channel_id: voiceChannelId,
          self_deaf: true,
          self_mute: false,
        },
      });
    } catch (err: any) {
      logger.warn(`Failed to move voice channel in "${this.guildName}": ${err?.message || err}`, 'VOICE');
    }
    this.emitChange();
  }

  private async notifyTextChannel(content: string): Promise<void> {
    if (!this.textChannelId) return;
    try {
      const client = getBotClient();
      if (!client) return;
      const channel =
        client.channels.cache.get(this.textChannelId) ||
        (await client.channels.fetch(this.textChannelId).catch(() => null));
      if (channel && channel.isTextBased() && 'send' in channel) {
        await (channel as any).send({ content: content.slice(0, 1900) });
      }
    } catch (err: any) {
      logger.warn(`Failed to notify text channel ${this.textChannelId}: ${err?.message || err}`, 'QUEUE');
    }
  }

  private async trySoundCloudFallback(failedTrack: Track, originalError: string): Promise<void> {
    this.isRecoveringFallback = true;
    try {
      const query = failedTrack.author && !failedTrack.title.toLowerCase().includes(failedTrack.author.toLowerCase())
        ? `${failedTrack.title} ${failedTrack.author}`
        : failedTrack.title;
      logger.info(`[NODELINK] Attempting SoundCloud playback fallback for "${query}"...`, 'NODELINK');

      const scResult = await resolveWithNodeLink(query, {
        allowFallbackSearch: false,
        forcePrefix: 'scsearch',
      });

      const match =
        scResult.loadType === LoadType.TRACK
          ? scResult.data
          : scResult.loadType === LoadType.SEARCH && scResult.data.length > 0
            ? scResult.data[0]
            : null;

      if (match && !this.isDisconnecting && this.currentTrack === failedTrack) {
        const replacement = Track.fromShoukakuTrack(match, failedTrack.requestedBy);
        this.fallbackAttempted.add(replacement);
        if (this.tracks[0] === failedTrack) {
          this.tracks[0] = replacement;
        }
        this.currentTrack = replacement;
        this.playbackDuration = 0;
        await this.player.update({
          track: { encoded: replacement.encoded },
          position: 0,
          volume: this.volume,
          paused: false,
          filters: {
            equalizer: buildBassBoostBands(this.bassBoostDb),
          },
        });
        this.isPlaying = true;
        this.isPaused = false;
        this.emitChange();
        logger.success(`[NODELINK] SoundCloud fallback succeeded for "${failedTrack.title}" -> "${replacement.title}"`);
        return;
      }
    } catch (err: any) {
      logger.warn(`[NODELINK] SoundCloud playback fallback failed: ${err?.message || err}`, 'NODELINK');
    } finally {
      this.isRecoveringFallback = false;
    }

    if (this.isDisconnecting) return;
    await this.notifyTextChannel(
      `⚠️ Không thể phát **${failedTrack.title}**\n> Lý do: ${originalError.slice(0, 220)}\nKhông tìm thấy bản dự phòng SoundCloud. Đang chuyển sang bài tiếp theo...`
    );
    await this.handleTrackFinished();
  }

  public async setNowPlayingMessage(message: Message | null): Promise<void> {
    const prev = this.nowPlayingMessage;
    this.nowPlayingMessage = message;
    if (prev) {
      await prev.delete().catch(() => null);
    }
  }

  public async refreshNowPlayingMessage(): Promise<void> {
    if (this.isDisconnecting || !this.nowPlayingMessage || !this.currentTrack) return;
    try {
      await this.nowPlayingMessage.edit({
        embeds: [buildNowPlayingEmbed(this, this.currentTrack)],
        components: buildPlayerControls(this),
      });
    } catch {
      // Message may have been deleted manually
      this.nowPlayingMessage = null;
    }
  }

  private async sendNowPlayingEmbed(track: Track): Promise<void> {
    await this.setNowPlayingMessage(null);
    if (this.isDisconnecting || !this.textChannelId) return;

    try {
      const client = getBotClient();
      if (!client) return;
      const channel =
        client.channels.cache.get(this.textChannelId) ||
        (await client.channels.fetch(this.textChannelId).catch(() => null));
      if (channel && channel.isTextBased() && 'send' in channel) {
        const msg = await (channel as any).send({
          embeds: [buildNowPlayingEmbed(this, track)],
          components: buildPlayerControls(this),
        });
        this.nowPlayingMessage = msg;
      }
    } catch (err: any) {
      logger.warn(`Failed to send Now Playing embed: ${err?.message || err}`, 'QUEUE');
    }
  }

  public async play(): Promise<void> {
    if (this.isDisconnecting || this.isProcessing) return;

    // Only resume if the SAME track is currently loaded and paused
    if (
      this.isPaused &&
      this.currentTrack !== null &&
      this.tracks[0] === this.currentTrack
    ) {
      await this.resume();
      return;
    }

    if (this.tracks.length === 0) {
      logger.music(`Queue is empty for "${this.guildName}".`, 'info');
      this.currentTrack = null;
      this.isPlaying = false;
      this.isPaused = false;
      this.playbackDuration = 0;
      if (!this.is247) this.startIdleLeaveTimer();
      this.emitChange();
      return;
    }

    this.isProcessing = true;
    try {
      this.currentTrack = this.tracks[0];
      this.playbackDuration = 0;
      this.isPaused = false;
      this.emitChange();
      await this.playTrack(this.currentTrack);
    } finally {
      this.isProcessing = false;
    }
  }

  private async playTrack(track: Track): Promise<void> {
    if (this.isDisconnecting) return;

    try {
      const encoded = await track.ensureEncoded();
      if (this.isDisconnecting || this.currentTrack !== track) return;

      await this.player.update({
        track: { encoded },
        position: 0,
        volume: this.volume,
        paused: false,
        filters: {
          equalizer: buildBassBoostBands(this.bassBoostDb),
        },
      });

      this.isPlaying = true;
      this.isPaused = false;
      logger.success(
        `Now playing "${track.title}" [${track.source.toUpperCase()} @ ${this.nodeName || 'nodelink'}] in "${this.guildName}"`
      );
      this.emitChange();
    } catch (err: any) {
      if (this.isDisconnecting) return;
      const reason = String(err?.message || err).slice(0, 220);
      logger.error(`Playback failed for "${track.title}" in "${this.guildName}": ${reason}`);

      await this.notifyTextChannel(
        `⚠️ Không thể phát **${track.title}**\n> Lý do: ${reason}\nĐang tự động chuyển sang bài tiếp theo...`
      );

      if (this.tracks[0] === track) {
        this.tracks.shift();
      }
      this.currentTrack = null;
      this.isPlaying = false;
      this.isPaused = false;
      this.emitChange();

      if (this.errorAdvanceTimer) clearTimeout(this.errorAdvanceTimer);
      this.errorAdvanceTimer = setTimeout(() => {
        this.errorAdvanceTimer = undefined;
        if (this.isDisconnecting) return;
        if (this.tracks.length > 0) {
          void this.play();
        } else if (!this.is247) {
          this.startIdleLeaveTimer();
        }
      }, 900);
    }
  }

  private async handleTrackFinished(): Promise<void> {
    if (this.isDisconnecting || !this.currentTrack) return;

    await this.setNowPlayingMessage(null);

    if (this.isTransitioningPrevious) {
      this.isTransitioningPrevious = false;
      await this.play();
      return;
    }

    this.previousTracks.push(this.currentTrack);
    if (this.previousTracks.length > MAX_PREVIOUS_TRACKS) {
      this.previousTracks.shift();
    }

    if (this.loopMode === 'track') {
      logger.music(`Loop active (track): re-playing "${this.currentTrack.title}"`, 'loop');
      await this.play();
      return;
    }

    if (this.loopMode === 'queue') {
      const played = this.tracks.shift();
      if (played) this.tracks.push(played);

      if (this.tracks.length > 0) {
        this.emitChange();
        await this.play();
      } else {
        this.currentTrack = null;
        this.isPlaying = false;
        this.isPaused = false;
        this.playbackDuration = 0;
        if (!this.is247) this.startIdleLeaveTimer();
        this.emitChange();
      }
      return;
    }

    this.tracks.shift();
    if (this.tracks.length > 0) {
      this.emitChange();
      await this.play();
    } else {
      this.currentTrack = null;
      this.isPlaying = false;
      this.isPaused = false;
      this.playbackDuration = 0;
      logger.music(`Queue ended for "${this.guildName}".`, 'ended');
      if (!this.is247) {
        this.startIdleLeaveTimer();
      }
      this.emitChange();
    }
  }

  private startIdleLeaveTimer(): void {
    this.clearIdleLeaveTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.isDisconnecting && this.tracks.length === 0 && !this.currentTrack && !this.is247) {
        logger.music(`Left voice channel due to inactivity in "${this.guildName}"`, 'idle_leave');
        this.destroy();
      }
    }, config.idleLeaveMs);
  }

  private clearIdleLeaveTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  public scheduleEmptyChannelLeave(onTimeout: () => boolean): void {
    if (this.emptyChannelTimer || this.is247 || this.isDisconnecting) return;
    logger.music(
      `Voice channel "${this.channelName}" is empty. Leaving in ${Math.round(config.emptyChannelLeaveMs / 1000)}s.`,
      'idle'
    );
    this.emptyChannelTimer = setTimeout(() => {
      this.emptyChannelTimer = undefined;
      if (this.isDisconnecting || this.is247) return;
      if (onTimeout()) {
        logger.music(`Leaving empty voice channel "${this.channelName}".`, 'empty_leave');
        this.destroy();
      }
    }, config.emptyChannelLeaveMs);
  }

  public cancelEmptyChannelLeave(): void {
    if (this.emptyChannelTimer) {
      clearTimeout(this.emptyChannelTimer);
      this.emptyChannelTimer = undefined;
    }
  }

  private emitChange(): void {
    try {
      this.onChange?.();
    } catch {
      // ignore
    }
  }

  public async addTracks(newTracks: Track[]): Promise<void> {
    if (this.isDisconnecting || newTracks.length === 0) return;
    this.clearIdleLeaveTimer();
    this.tracks.push(...newTracks);
    this.emitChange();

    if (!this.currentTrack && !this.isProcessing) {
      await this.play();
    } else {
      void this.refreshNowPlayingMessage();
    }
  }

  public async skip(): Promise<boolean> {
    if (!this.currentTrack) return false;
    logger.music(`Skipping: "${this.currentTrack.title}"`, 'skip');
    this.isTransitioningPrevious = false;
    this.isPaused = false;
    await this.player.stopTrack().catch(() => null);
    this.emitChange();
    return true;
  }

  public async pause(): Promise<boolean> {
    if (!this.currentTrack || this.isPaused) return false;
    this.isPaused = true;
    await this.player.setPaused(true).catch(() => null);
    logger.music(`Paused playback in "${this.guildName}"`, 'pause');
    this.emitChange();
    void this.refreshNowPlayingMessage();
    return true;
  }

  public async resume(): Promise<boolean> {
    if (!this.currentTrack || !this.isPaused) return false;
    this.isPaused = false;
    await this.player.setPaused(false).catch(() => null);
    logger.music(`Resumed playback in "${this.guildName}"`, 'resume');
    this.emitChange();
    void this.refreshNowPlayingMessage();
    return true;
  }

  public async previous(): Promise<boolean> {
    if (this.previousTracks.length === 0) return false;
    const lastTrack = this.previousTracks.pop();
    if (!lastTrack) return false;

    logger.music(`Re-playing previous track: "${lastTrack.title}"`, 'previous');
    this.isTransitioningPrevious = true;
    this.isPaused = false;

    if (this.currentTrack) {
      this.tracks.unshift(lastTrack, this.currentTrack);
    } else {
      this.tracks.unshift(lastTrack);
    }

    await this.player.stopTrack().catch(() => null);
    this.emitChange();
    return true;
  }

  public setLoopMode(mode: 'off' | 'track' | 'queue'): void {
    this.loopMode = mode;
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(120, Math.round(vol)));
    void this.player.setGlobalVolume(this.volume).catch(() => null);
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public setBassBoost(db: number): void {
    const clean = Math.max(0, Math.min(6, Math.round(db)));
    this.bassBoostDb = clean;
    void this.player.setEqualizer(buildBassBoostBands(clean)).catch(() => null);
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public shuffle(): void {
    if (this.tracks.length <= 2) return;
    const [playing, ...remaining] = this.tracks;
    for (let i = remaining.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
    }
    this.tracks = [playing, ...remaining];
    logger.music(`Shuffled queue for "${this.guildName}"`, 'shuffle');
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public removeTrack(index: number): Track | null {
    if (index <= 0 || index >= this.tracks.length) return null;
    const removed = this.tracks.splice(index, 1)[0];
    if (removed) {
      logger.music(`Removed "${removed.title}" at index ${index} in "${this.guildName}"`, 'remove');
      this.emitChange();
      void this.refreshNowPlayingMessage();
    }
    return removed;
  }

  public clear(): void {
    if (this.tracks.length > 1) {
      this.tracks = this.currentTrack ? [this.currentTrack] : [];
      logger.music(`Cleared queue (except current song) in "${this.guildName}"`, 'clear');
    } else {
      this.tracks = [];
    }
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public stop(): void {
    logger.music(`Stopping playback and clearing queue in "${this.guildName}"`, 'stop');
    if (this.errorAdvanceTimer) {
      clearTimeout(this.errorAdvanceTimer);
      this.errorAdvanceTimer = undefined;
    }
    this.tracks = [];
    this.previousTracks = [];
    this.currentTrack = null;
    this.playbackDuration = 0;
    this.isPlaying = false;
    this.isPaused = false;
    this.isProcessing = false;
    this.isTransitioningPrevious = false;
    void this.setNowPlayingMessage(null);
    void this.player.setPaused(false).catch(() => null);
    void this.player.stopTrack().catch(() => null);
    if (!this.is247) this.startIdleLeaveTimer();
    this.emitChange();
  }

  public set247(enable: boolean): void {
    this.is247 = enable;
    if (enable) {
      this.clearIdleLeaveTimer();
      this.cancelEmptyChannelLeave();
      logger.music(`24/7 mode enabled in "${this.guildName}"`, '247');
    } else {
      logger.music(`24/7 mode disabled in "${this.guildName}"`, '247');
      if (this.tracks.length === 0 && !this.currentTrack) {
        this.startIdleLeaveTimer();
      }
    }
    this.emitChange();
    void this.refreshNowPlayingMessage();
  }

  public async seek(seconds: number): Promise<boolean> {
    if (!this.currentTrack || this.currentTrack.isStream) return false;
    const clampedMs = Math.max(0, Math.min(seconds * 1000, this.currentTrack.duration * 1000));
    await this.player.seekTo(clampedMs);
    this.playbackDuration = Math.floor(clampedMs / 1000);
    this.emitChange();
    void this.refreshNowPlayingMessage();
    return true;
  }

  public destroy(): void {
    if (this.isDisconnecting) return;
    this.isDisconnecting = true;

    logger.music(`Destroying GuildQueue for "${this.guildName}"`, 'destroy');
    this.clearIdleLeaveTimer();
    this.cancelEmptyChannelLeave();
    if (this.errorAdvanceTimer) {
      clearTimeout(this.errorAdvanceTimer);
      this.errorAdvanceTimer = undefined;
    }

    void this.setNowPlayingMessage(null);

    this.playbackDuration = 0;
    this.isPlaying = false;
    this.isPaused = false;
    this.tracks = [];
    this.previousTracks = [];
    this.currentTrack = null;

    this.unbindPlayerListeners(this.player);

    const shoukaku = getShoukaku();
    if (shoukaku) {
      void shoukaku.leaveVoiceChannel(this.guildId).catch(() => null);
    } else {
      void this.player.destroy().catch(() => null);
    }

    if (this.onDestroy) {
      this.onDestroy();
    }
  }

  public getQueueState(): QueueState {
    return {
      guildId: this.guildId,
      guildName: this.guildName,
      currentTrack: this.currentTrack ? this.currentTrack.toJSON() : null,
      tracks: this.tracks.map((t) => t.toJSON()),
      previousTracks: this.previousTracks.map((t) => t.toJSON()),
      isPlaying: this.isPlaying,
      isPaused: this.isPaused,
      loopMode: this.loopMode,
      volume: this.volume,
      bassBoostDb: this.bassBoostDb,
      is247: this.is247,
      channelName: this.channelName,
      voiceChannelId: this.voiceChannelId,
      playbackDuration: this.playbackDuration,
      nodeName: this.nodeName,
      playerPing: this.playerPing,
    };
  }
}
