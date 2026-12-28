import {
  Message,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js';
import {
  AudioPlayer,
  AudioPlayerStatus,
  createAudioPlayer,
  VoiceConnection,
  VoiceConnectionStatus,
  VoiceConnectionDisconnectReason,
  entersState,
  AudioResource,
  VoiceConnectionState,
  AudioPlayerError,
} from '@discordjs/voice';
import { config } from '../config/index.js';
import { AudioStreamHandle, AudioStreamMeta } from '../extractor/index.js';
import { QueueState } from '../types.js';
import { logger } from '../utils/logger.js';
import { getBotClient } from './bot-client.js';
import { Track } from './Track.js';
import { describeVoiceCloseCode, recordVoiceEvent } from './voice-diagnostics.js';

const MAX_REJOIN_ATTEMPTS = 3;
const MAX_PREVIOUS_TRACKS = 20;

export class GuildQueue {
  public readonly guildId: string;
  public readonly guildName: string;
  public connection: VoiceConnection;
  public readonly player: AudioPlayer;

  public tracks: Track[] = [];
  public previousTracks: Track[] = [];
  public currentTrack: Track | null = null;
  public currentResource: AudioResource<Track> | null = null;
  private activeStreamHandle: AudioStreamHandle | null = null;

  public loopMode: 'off' | 'track' | 'queue' = 'off';
  public volume = 100;
  public bassBoostDb = 0;
  public normalize = false;
  public currentAudioMeta: AudioStreamMeta | null = null;
  public is247 = false;
  public voiceChannelId: string;
  public channelName = '';
  public textChannelId?: string;
  public playbackDuration = 0;

  private isDisconnecting = false;
  private isProcessing = false;
  private isTransitioningPrevious = false;
  private isEnteringState = false;
  private isMessaging = false;
  private lastMessageTrackUrl: string | null = null;
  private lastMessageTime = 0;
  private nowPlayingMessage: Message | null = null;

  private reconnectTimeout?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private emptyChannelTimer?: NodeJS.Timeout;
  private messagingResetTimer?: NodeJS.Timeout;
  private errorAdvanceTimer?: NodeJS.Timeout;
  private playbackInterval: NodeJS.Timeout | null = null;

  private readonly onDestroy?: () => void;
  private readonly onChange?: () => void;

  // Bound listener references so we can attach once and detach cleanly without leaking
  private readonly handleConnectionStateChange: (
    oldState: VoiceConnectionState,
    newState: VoiceConnectionState
  ) => void;
  private readonly handleConnectionError: (error: Error) => void;
  private readonly handlePlayerIdle: () => void;
  private readonly handlePlayerError: (error: AudioPlayerError) => void;

  constructor(
    guildId: string,
    guildName: string,
    connection: VoiceConnection,
    voiceChannelId: string,
    channelName: string,
    textChannelId?: string,
    onDestroy?: () => void,
    onChange?: () => void
  ) {
    this.guildId = guildId;
    this.guildName = guildName;
    this.connection = connection;
    this.voiceChannelId = voiceChannelId;
    this.channelName = channelName;
    this.textChannelId = textChannelId;
    this.onDestroy = onDestroy;
    this.onChange = onChange;

    this.player = createAudioPlayer();

    this.handleConnectionStateChange = (oldState, newState) => {
      void this.onConnectionStateChange(oldState, newState);
    };
    this.handleConnectionError = (error) => {
      logger.error(`[VOICE] Connection error in "${this.guildName}": ${error.message}`, error, 'VOICE');
    };
    this.handlePlayerIdle = () => {
      if (this.isDisconnecting) return;
      logger.music(`Track finished in "${this.guildName}". Transitioning.`, 'idle');
      void this.handleTrackFinished();
    };
    this.handlePlayerError = (error) => {
      if (this.isDisconnecting) return;
      const failedTitle = this.currentTrack?.title || 'unknown track';
      logger.error(`[PLAYER] Stream error for "${failedTitle}" in "${this.guildName}": ${error.message}`, error, 'VOICE');
      this.cleanupActiveStream();
      void this.notifyTextChannel(`⚠️ Lỗi khi phát **${failedTitle}**: ${error.message}. Đang chuyển bài tiếp theo...`);
      void this.handleTrackFinished();
    };

    this.bindPlayerListeners();
    this.bindConnectionListeners(this.connection);
    this.connection.subscribe(this.player);

    this.playbackInterval = setInterval(() => {
      if (this.isDisconnecting) return;
      const state = this.player.state;
      if (state.status === AudioPlayerStatus.Playing && this.currentResource) {
        this.playbackDuration = Math.floor(this.currentResource.playbackDuration / 1000);
      } else if (state.status === AudioPlayerStatus.Idle) {
        this.playbackDuration = 0;
      }
    }, 500);
  }

  private bindPlayerListeners(): void {
    this.player.on(AudioPlayerStatus.Idle, this.handlePlayerIdle);
    this.player.on('error', this.handlePlayerError);
  }

  private bindConnectionListeners(conn: VoiceConnection): void {
    conn.on('stateChange', this.handleConnectionStateChange);
    conn.on('error', this.handleConnectionError);
  }

  private unbindConnectionListeners(conn: VoiceConnection): void {
    try {
      conn.off('stateChange', this.handleConnectionStateChange);
      conn.off('error', this.handleConnectionError);
    } catch {
      // Ignore if already destroyed
    }
  }

  /**
   * Cleanly replaces the active VoiceConnection (used by /join when moving channels)
   * without leaking listeners on the previous connection.
   */
  public replaceConnection(
    newConnection: VoiceConnection,
    voiceChannelId: string,
    channelName: string
  ): void {
    if (this.connection === newConnection) {
      this.voiceChannelId = voiceChannelId;
      this.channelName = channelName;
      return;
    }

    const oldConnection = this.connection;
    this.unbindConnectionListeners(oldConnection);
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    this.connection = newConnection;
    this.voiceChannelId = voiceChannelId;
    this.channelName = channelName;
    this.isEnteringState = false;

    this.bindConnectionListeners(newConnection);
    newConnection.subscribe(this.player);

    try {
      if (oldConnection.state.status !== VoiceConnectionStatus.Destroyed) {
        oldConnection.destroy();
      }
    } catch {
      // Ignore cleanup error
    }
  }

  private async onConnectionStateChange(
    oldState: VoiceConnectionState,
    newState: VoiceConnectionState
  ): Promise<void> {
    if (this.isDisconnecting) return;

    logger.info(
      `State: ${oldState.status} -> ${newState.status} in "${this.guildName}"`,
      'VOICE'
    );

    if (newState.status === VoiceConnectionStatus.Disconnected) {
      if (newState.reason === VoiceConnectionDisconnectReason.Manual) {
        recordVoiceEvent({
          guildName: this.guildName,
          status: 'disconnected',
          closeCode: null,
          label: 'MANUAL',
          detail: 'Disconnected manually',
        });
        logger.music(`Manual disconnect from "${this.guildName}".`, 'disconnected');
        this.destroy();
        return;
      }

      const closeCode =
        newState.reason === VoiceConnectionDisconnectReason.WebSocketClose
          ? newState.closeCode
          : undefined;
      const closeInfo = describeVoiceCloseCode(closeCode);

      recordVoiceEvent({
        guildName: this.guildName,
        status: 'disconnected',
        closeCode: closeInfo.code >= 0 ? closeInfo.code : null,
        label: closeInfo.label,
        detail: closeInfo.description,
      });

      logger.warn(
        `Disconnected in "${this.guildName}" | reason=${VoiceConnectionDisconnectReason[newState.reason]} | closeCode=${closeInfo.code} (${closeInfo.label}) — ${closeInfo.description}`,
        'VOICE'
      );

      if (!closeInfo.shouldReconnect) {
        if (closeInfo.userHint) {
          void this.notifyTextChannel(`❌ ${closeInfo.userHint}`);
        }
        this.destroy();
        return;
      }

      if (this.connection.rejoinAttempts >= MAX_REJOIN_ATTEMPTS) {
        logger.warn(
          `Max rejoin attempts (${MAX_REJOIN_ATTEMPTS}) exceeded in "${this.guildName}". Cleaning up.`,
          'VOICE'
        );
        void this.notifyTextChannel('❌ Mất kết nối thoại nhiều lần, bot đã tự rời kênh.');
        this.destroy();
        return;
      }

      const delayMs = 1500 * (this.connection.rejoinAttempts + 1);
      logger.info(`Scheduling voice rejoin attempt ${this.connection.rejoinAttempts + 1}/${MAX_REJOIN_ATTEMPTS} in ${delayMs}ms...`, 'VOICE');
      if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = setTimeout(() => {
        if (this.isDisconnecting) return;
        try {
          if (this.connection.state.status === VoiceConnectionStatus.Disconnected) {
            this.connection.rejoin();
          }
        } catch (err: any) {
          logger.error(`Failed to rejoin voice in "${this.guildName}": ${err?.message || err}`, undefined, 'VOICE');
        }
      }, delayMs);
      return;
    }

    if (newState.status === VoiceConnectionStatus.Destroyed) {
      this.destroy();
      return;
    }

    recordVoiceEvent({
      guildName: this.guildName,
      status: newState.status,
      closeCode: null,
      label: null,
      detail: `${oldState.status} -> ${newState.status}`,
    });

    if (newState.status === VoiceConnectionStatus.Ready) {
      this.isEnteringState = false;
      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = undefined;
      }
      this.emitChange();
      return;
    }

    if (
      newState.status === VoiceConnectionStatus.Connecting ||
      newState.status === VoiceConnectionStatus.Signalling
    ) {
      if (this.isEnteringState) return;
      this.isEnteringState = true;
      try {
        await entersState(this.connection, VoiceConnectionStatus.Ready, 15_000);
      } catch {
        if (!this.isDisconnecting && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
          logger.warn(
            `Voice signaling timed out (15s) in "${this.guildName}" (state=${this.connection.state.status}). Check @snazzah/davey (DAVE E2EE) and network/UDP access.`,
            'VOICE'
          );
          this.destroy();
        }
      } finally {
        this.isEnteringState = false;
      }
    }
  }

  private cleanupActiveStream(): void {
    if (this.activeStreamHandle) {
      try {
        this.activeStreamHandle.kill();
      } catch {
        // ignore
      }
      this.activeStreamHandle = null;
    }
    this.currentResource = null;
    this.currentAudioMeta = null;
  }

  private getVoiceChannelBitrateBps(): number | null {
    try {
      const client = getBotClient();
      const guild = client?.guilds.cache.get(this.guildId);
      const channel = guild?.channels.cache.get(this.voiceChannelId) as { bitrate?: number } | undefined;
      return typeof channel?.bitrate === 'number' && channel.bitrate > 0 ? channel.bitrate : null;
    } catch {
      return null;
    }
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
      logger.warn(`Failed to send notification to text channel ${this.textChannelId}: ${err?.message || err}`, 'QUEUE');
    }
  }

  public async setNowPlayingMessage(message: Message | null): Promise<void> {
    const prev = this.nowPlayingMessage;
    this.nowPlayingMessage = message;
    if (prev) {
      await prev.delete().catch(() => null);
    }
  }

  public async play(): Promise<void> {
    if (this.isDisconnecting || this.isProcessing) return;

    // Only treat Paused as "resume" when the SAME current track is still active.
    // After stop(), currentTrack is null — even if the player lingered in Paused,
    // we must force-stop and start the newly queued track instead of returning early!
    if (
      this.player.state.status === AudioPlayerStatus.Paused &&
      this.currentTrack !== null &&
      this.tracks[0] === this.currentTrack
    ) {
      this.player.unpause();
      logger.music(`Unpaused queue in "${this.guildName}"`, 'resume');
      this.emitChange();
      return;
    }

    if (this.tracks.length === 0) {
      logger.music(`Queue is empty for "${this.guildName}".`, 'info');
      if (!this.is247) this.startIdleLeaveTimer();
      this.emitChange();
      return;
    }

    if (this.player.state.status === AudioPlayerStatus.Paused) {
      this.player.stop(true);
    }

    this.isProcessing = true;
    try {
      this.currentTrack = this.tracks[0];
      this.emitChange();
      await this.playTrack(this.currentTrack);
    } finally {
      this.isProcessing = false;
    }
  }

  private async playTrack(track: Track): Promise<void> {
    if (this.isDisconnecting) return;

    this.cleanupActiveStream();
    this.playbackDuration = 0;

    try {
      const channelBitrateBps = this.getVoiceChannelBitrateBps();
      logger.music(`Generating stream for: "${track.title}"`, 'play');
      const { resource, streamHandle, sourceUsed, audioMeta } = await track.createAudioResourceWithHandle(0, {
        volume: this.volume,
        bassBoostDb: this.bassBoostDb,
        normalize: this.normalize,
        channelBitrateBps,
      });

      // If queue was destroyed/stopped/skipped while resolving stream, immediately kill child processes
      if (this.isDisconnecting || this.currentTrack !== track) {
        streamHandle.kill();
        return;
      }

      this.activeStreamHandle = streamHandle;
      this.currentResource = resource;
      this.currentAudioMeta = audioMeta;

      this.setVolume(this.volume);
      this.player.play(resource);
      logger.success(`Now playing "${track.title}" [${sourceUsed.toUpperCase()} / ${audioMeta.mode}] in "${this.guildName}"`);
      this.emitChange();

      await this.sendNowPlayingEmbed(track, sourceUsed);
    } catch (err: any) {
      if (this.isDisconnecting) return;

      const rawReason = err?.message || String(err);
      // Strip verbose yt-dlp wiki links so Discord does not generate a noisy FAQ preview card
      const cleanReason = rawReason
        .replace(/See\s+https?:\/\/\S+/gi, '')
        .replace(/Use --cookies-from-browser or --cookies for the authentication\.?/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 260);
      logger.error(`Playback failed for "${track.title}" in "${this.guildName}": ${rawReason}`);

      this.cleanupActiveStream();
      this.isMessaging = false;
      this.lastMessageTrackUrl = null;

      await this.notifyTextChannel(
        `⚠️ Không thể phát **${track.title}**\n> Lý do: ${cleanReason}\nĐang tự động chuyển sang bài tiếp theo...`
      );

      // Remove failed track and advance cleanly without stalling the queue
      if (this.tracks[0] === track) {
        this.tracks.shift();
      }
      this.currentTrack = null;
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
      }, 1000);
    }
  }

  private async sendNowPlayingEmbed(track: Track, sourceUsed: string): Promise<void> {
    const now = Date.now();
    if (
      this.isMessaging ||
      (this.lastMessageTrackUrl === track.url && now - this.lastMessageTime < 8000)
    ) {
      return;
    }

    this.isMessaging = true;
    this.lastMessageTrackUrl = track.url;
    this.lastMessageTime = now;

    await this.setNowPlayingMessage(null);

    try {
      const client = getBotClient();
      if (client && this.textChannelId && !this.isDisconnecting) {
        const channel =
          client.channels.cache.get(this.textChannelId) ||
          (await client.channels.fetch(this.textChannelId).catch(() => null));
        if (channel && channel.isTextBased() && 'send' in channel) {
          const sourceLabel =
            sourceUsed === 'soundcloud' && track.source === 'youtube'
              ? 'YOUTUBE → SOUNDCLOUD'
              : sourceUsed.toUpperCase();

          const embed = new EmbedBuilder()
            .setColor(0xff0000)
            .setAuthor({
              name: '🎶 Đang phát ngay bây giờ',
              iconURL: track.requestedBy.avatarUrl,
            })
            .setTitle(track.title)
            .setURL(track.url)
            .setDescription(`⏱️ \`${track.durationString}\``)
            .addFields(
              { name: 'Yêu cầu bởi', value: `👤 ${track.requestedBy.username}`, inline: true },
              { name: 'Nguồn', value: `🔌 ${sourceLabel}`, inline: true }
            );

          if (track.thumbnail) {
            embed.setThumbnail(track.thumbnail);
          }

          const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId('control_previous').setLabel('⏮️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('control_pause_resume').setLabel('⏸️/▶️').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('control_skip').setLabel('⏭️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('control_loop').setLabel('🔁').setStyle(ButtonStyle.Secondary)
          );

          const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId('control_volume_down').setLabel('🔉').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('control_volume_up').setLabel('🔊').setStyle(ButtonStyle.Secondary)
          );

          const msg = await (channel as any).send({ embeds: [embed], components: [row1, row2] });
          this.nowPlayingMessage = msg;
        }
      }
    } catch (msgErr: any) {
      logger.warn(`Failed to send Now Playing embed: ${msgErr?.message || msgErr}`, 'QUEUE');
    } finally {
      if (this.messagingResetTimer) clearTimeout(this.messagingResetTimer);
      this.messagingResetTimer = setTimeout(() => {
        this.isMessaging = false;
        this.messagingResetTimer = undefined;
      }, 5000);
    }
  }

  private async handleTrackFinished(): Promise<void> {
    if (this.isDisconnecting || !this.currentTrack) return;

    this.cleanupActiveStream();
    await this.setNowPlayingMessage(null);

    if (this.isTransitioningPrevious) {
      this.isTransitioningPrevious = false;
      this.lastMessageTrackUrl = null;
      await this.play();
      return;
    }

    this.previousTracks.push(this.currentTrack);
    if (this.previousTracks.length > MAX_PREVIOUS_TRACKS) {
      this.previousTracks.shift();
    }

    this.lastMessageTrackUrl = null;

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
      this.playbackDuration = 0;
      logger.music(`Queue ended for "${this.guildName}".`, 'ended');
      if (!this.is247) {
        logger.info(`Starting idle leave timer (${Math.round(config.idleLeaveMs / 1000)}s) for "${this.guildName}"`, 'QUEUE');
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

  /**
   * Single tracked timer for empty voice channel auto-leave (prevents duplicate timers on voiceStateUpdate).
   */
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
    if (this.isDisconnecting) return;
    this.clearIdleLeaveTimer();
    this.tracks.push(...newTracks);
    this.emitChange();

    const status = this.player.state.status;
    const needsStart =
      status === AudioPlayerStatus.Idle ||
      ((status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused) &&
        this.currentTrack === null);

    if (needsStart && !this.isProcessing) {
      await this.play();
    }
  }

  public skip(): boolean {
    if (!this.currentTrack) return false;
    logger.music(`Skipping: "${this.currentTrack.title}"`, 'skip');
    this.cleanupActiveStream();
    this.player.stop(true);
    this.emitChange();
    return true;
  }

  public pause(): boolean {
    if (this.player.state.status === AudioPlayerStatus.Paused) return false;
    this.player.pause();
    logger.music(`Paused playback in "${this.guildName}"`, 'pause');
    this.emitChange();
    return true;
  }

  public resume(): boolean {
    if (this.player.state.status !== AudioPlayerStatus.Paused) return false;
    this.player.unpause();
    logger.music(`Resumed playback in "${this.guildName}"`, 'resume');
    this.emitChange();
    return true;
  }

  public previous(): boolean {
    if (this.previousTracks.length === 0) return false;
    const lastTrack = this.previousTracks.pop();
    if (!lastTrack) return false;

    logger.music(`Re-playing previous track: "${lastTrack.title}"`, 'previous');
    this.isTransitioningPrevious = true;

    if (this.currentTrack) {
      this.tracks.unshift(lastTrack, this.currentTrack);
    } else {
      this.tracks.unshift(lastTrack);
    }

    this.cleanupActiveStream();
    this.player.stop(true);
    this.emitChange();
    return true;
  }

  public setLoopMode(mode: 'off' | 'track' | 'queue'): void {
    this.loopMode = mode;
    this.emitChange();
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(120, Math.round(vol)));
    if (this.currentResource?.volume) {
      this.currentResource.volume.setVolumeLogarithmic(this.volume / 100);
    }
    this.emitChange();
  }

  public setBassBoost(db: number): void {
    const clean = Math.max(0, Math.min(6, Math.round(db)));
    this.bassBoostDb = clean;
    this.emitChange();
  }

  public setNormalize(enable: boolean): void {
    this.normalize = Boolean(enable);
    this.emitChange();
  }

  public shuffle(): void {
    if (this.tracks.length <= 1) return;
    const [playing, ...remaining] = this.tracks;
    for (let i = remaining.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
    }
    this.tracks = [playing, ...remaining];
    logger.music(`Shuffled queue for "${this.guildName}"`, 'shuffle');
    this.emitChange();
  }

  public removeTrack(index: number): Track | null {
    if (index <= 0 || index >= this.tracks.length) return null;
    const removed = this.tracks.splice(index, 1)[0];
    if (removed) {
      logger.music(`Removed "${removed.title}" at index ${index} in "${this.guildName}"`, 'remove');
      this.emitChange();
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
    this.isProcessing = false;
    this.isTransitioningPrevious = false;
    this.lastMessageTrackUrl = null;
    void this.setNowPlayingMessage(null);
    this.cleanupActiveStream();
    // force=true ensures a Paused/Buffering AudioPlayer immediately returns to Idle
    this.player.stop(true);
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
  }

  public async seek(_seconds: number): Promise<boolean> {
    logger.warn('Seek is not implemented on the live yt-dlp -> ffmpeg pipe.');
    return false;
  }

  public destroy(): void {
    if (this.isDisconnecting) return;
    this.isDisconnecting = true;

    logger.music(`Destroying GuildQueue for "${this.guildName}"`, 'destroy');
    this.clearIdleLeaveTimer();
    this.cancelEmptyChannelLeave();
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }
    if (this.messagingResetTimer) {
      clearTimeout(this.messagingResetTimer);
      this.messagingResetTimer = undefined;
    }
    if (this.errorAdvanceTimer) {
      clearTimeout(this.errorAdvanceTimer);
      this.errorAdvanceTimer = undefined;
    }
    if (this.playbackInterval) {
      clearInterval(this.playbackInterval);
      this.playbackInterval = null;
    }

    this.playbackDuration = 0;
    this.tracks = [];
    this.previousTracks = [];
    this.currentTrack = null;

    this.cleanupActiveStream();

    try {
      this.player.stop(true);
      this.player.off(AudioPlayerStatus.Idle, this.handlePlayerIdle);
      this.player.off('error', this.handlePlayerError);
    } catch {
      // ignore
    }

    this.unbindConnectionListeners(this.connection);
    try {
      if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection.destroy();
      }
    } catch {
      // ignore
    }

    if (this.onDestroy) {
      this.onDestroy();
    }
  }

  public getQueueState(): QueueState {
    const channelBitrateBps = this.getVoiceChannelBitrateBps();
    return {
      guildId: this.guildId,
      guildName: this.guildName,
      currentTrack: this.currentTrack ? this.currentTrack.toJSON() : null,
      tracks: this.tracks.map((t) => t.toJSON()),
      previousTracks: this.previousTracks.map((t) => t.toJSON()),
      isPlaying: this.player.state.status === AudioPlayerStatus.Playing,
      isPaused: this.player.state.status === AudioPlayerStatus.Paused,
      loopMode: this.loopMode,
      volume: this.volume,
      bassBoostDb: this.bassBoostDb,
      normalize: this.normalize,
      audioMode: this.currentAudioMeta?.mode || null,
      audioMeta: this.currentAudioMeta,
      channelBitrateKbps: channelBitrateBps ? Math.round(channelBitrateBps / 1000) : null,
      is247: this.is247,
      channelName: this.channelName,
      voiceChannelId: this.voiceChannelId,
      playbackDuration: this.playbackDuration,
    };
  }
}
