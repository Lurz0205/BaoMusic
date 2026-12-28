import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import type { GuildQueue } from '../music/GuildQueue.js';
import type { Track } from '../music/Track.js';
import { TrackSource } from '../types.js';

export const EMBED_COLORS = {
  youtube: 0xff3b30,
  soundcloud: 0xff7a00,
  spotify: 0x1db954,
  primary: 0x3b82f6,
  success: 0x22c55e,
  warning: 0xf59e0b,
  danger: 0xef4444,
  neutral: 0x1e293b,
} as const;

export function getSourceColor(source: TrackSource, isPaused = false): number {
  if (isPaused) return EMBED_COLORS.warning;
  switch (source) {
    case 'youtube':
      return EMBED_COLORS.youtube;
    case 'soundcloud':
      return EMBED_COLORS.soundcloud;
    case 'spotify':
      return EMBED_COLORS.spotify;
    default:
      return EMBED_COLORS.primary;
  }
}

export function getSourceLabel(source: TrackSource): string {
  switch (source) {
    case 'youtube':
      return 'YouTube';
    case 'soundcloud':
      return 'SoundCloud';
    case 'spotify':
      return 'Spotify';
    default:
      return 'Audio';
  }
}

export function formatTimeSec(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function truncateText(text: string, maxLen = 64): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function buildProgressBar(currentSec: number, totalSec: number, isStream = false, length = 14): string {
  if (isStream || totalSec <= 0) {
    return `🔴 **LIVE** · \`${formatTimeSec(currentSec)}\``;
  }
  const clamped = Math.max(0, Math.min(currentSec, totalSec));
  const ratio = clamped / totalSec;
  const filled = Math.max(0, Math.min(length, Math.round(ratio * length)));
  const bar = `${'▰'.repeat(filled)}${'▱'.repeat(length - filled)}`;
  return `\`${formatTimeSec(clamped)}\`  ${bar}  \`${formatTimeSec(totalSec)}\``;
}

export function formatLoopLabel(loopMode: 'off' | 'track' | 'queue'): string {
  if (loopMode === 'track') return '🔂 1 bài';
  if (loopMode === 'queue') return '🔁 Hàng chờ';
  return 'Tắt';
}

export function buildNowPlayingEmbed(
  queue: GuildQueue,
  track: Track,
  options?: { largeArtwork?: boolean }
): EmbedBuilder {
  const isPaused = queue.isPaused;
  const progress = buildProgressBar(
    queue.playbackDuration,
    track.duration,
    track.isStream,
    options?.largeArtwork ? 16 : 14
  );

  const upcomingCount = Math.max(0, queue.tracks.length - 1);
  const nextTrack = queue.tracks[1];

  const descriptionLines = [
    track.author ? `*${truncateText(track.author, 56)}*` : '',
    progress,
    nextTrack ? `\n**Tiếp theo:** [${truncateText(nextTrack.title, 48)}](${nextTrack.url}) \`${nextTrack.durationString}\`` : '',
  ].filter(Boolean);

  const statusText = isPaused ? '⏸ Đang tạm dừng' : '🎵 Đang phát';
  const bassLabel = queue.bassBoostDb > 0 ? `+${queue.bassBoostDb} dB` : 'Tắt';
  const modeBits = [formatLoopLabel(queue.loopMode)];
  if (queue.is247) modeBits.push('24/7');

  const nodeTag = queue.nodeName || 'NodeLink';
  const pingPart = queue.playerPing >= 0 ? ` · ${queue.playerPing} ms` : '';

  const embed = new EmbedBuilder()
    .setColor(getSourceColor(track.source, isPaused))
    .setAuthor({
      name: `${statusText}  •  ${getSourceLabel(track.source)}`,
      iconURL: track.requestedBy.avatarUrl,
    })
    .setTitle(truncateText(track.title, 80))
    .setURL(track.url)
    .setDescription(descriptionLines.join('\n'))
    .addFields(
      {
        name: 'Yêu cầu bởi',
        value: track.requestedBy.username,
        inline: true,
      },
      {
        name: 'Âm thanh',
        value: `🔊 \`${queue.volume}%\` · Bass \`${bassLabel}\``,
        inline: true,
      },
      {
        name: 'Chế độ',
        value: modeBits.join(' · '),
        inline: true,
      }
    )
    .setFooter({
      text: `${nodeTag}${pingPart}  •  ${upcomingCount > 0 ? `Còn ${upcomingCount} bài chờ` : 'Hết hàng chờ'}  •  #${queue.channelName}`,
    })
    .setTimestamp();

  if (track.thumbnail) {
    if (options?.largeArtwork) {
      embed.setImage(track.thumbnail);
    } else {
      embed.setThumbnail(track.thumbnail);
    }
  }

  return embed;
}

export function buildPlayerControls(queue: GuildQueue): ActionRowBuilder<ButtonBuilder>[] {
  const isPaused = queue.isPaused;
  const loopLabel =
    queue.loopMode === 'track' ? 'Lặp: 1' : queue.loopMode === 'queue' ? 'Lặp: All' : 'Lặp';
  const loopStyle =
    queue.loopMode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success;
  const bassLabel = queue.bassBoostDb > 0 ? `Bass +${queue.bassBoostDb}` : 'Bass';
  const bassStyle = queue.bassBoostDb > 0 ? ButtonStyle.Success : ButtonStyle.Secondary;

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('control_previous')
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(queue.previousTracks.length === 0),
    new ButtonBuilder()
      .setCustomId('control_pause_resume')
      .setEmoji(isPaused ? '▶️' : '⏸️')
      .setLabel(isPaused ? 'Phát tiếp' : 'Tạm dừng')
      .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('control_skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('control_stop')
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('control_loop')
      .setEmoji('🔁')
      .setLabel(loopLabel)
      .setStyle(loopStyle)
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('control_shuffle')
      .setEmoji('🔀')
      .setLabel('Trộn')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(queue.tracks.length <= 2),
    new ButtonBuilder()
      .setCustomId('control_volume_down')
      .setEmoji('🔉')
      .setLabel('-10%')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('control_volume_up')
      .setEmoji('🔊')
      .setLabel('+10%')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('control_bass_cycle')
      .setEmoji('🎛️')
      .setLabel(bassLabel)
      .setStyle(bassStyle),
    new ButtonBuilder()
      .setCustomId('control_queue')
      .setEmoji('📋')
      .setLabel(`Chờ (${Math.max(0, queue.tracks.length - 1)})`)
      .setStyle(ButtonStyle.Secondary)
  );

  return [row1, row2];
}

export function buildQueueEmbedPayload(
  queue: GuildQueue,
  page = 0
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const PAGE_SIZE = 10;
  const upcoming = queue.tracks.slice(1);
  const totalPages = Math.max(1, Math.ceil(upcoming.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = upcoming.slice(start, start + PAGE_SIZE);

  const totalSec = queue.tracks.reduce((sum, t) => sum + (t.isStream ? 0 : t.duration), 0);
  const current = queue.currentTrack;

  const sections: string[] = [];
  if (current) {
    sections.push(
      `**${queue.isPaused ? '⏸ Tạm dừng' : '🎵 Đang phát'}**\n` +
        `[${truncateText(current.title, 62)}](${current.url}) · \`${current.durationString}\`\n` +
        `└ ${buildProgressBar(queue.playbackDuration, current.duration, current.isStream, 12)}`
    );
  }

  if (pageItems.length === 0) {
    sections.push('\n*Không có bài hát nào tiếp theo trong hàng chờ. Dùng `/play` để thêm nhạc.*');
  } else {
    const lines = pageItems.map((track, idx) => {
      const pos = start + idx + 1;
      return `\`${String(pos).padStart(2, '0')}.\` [${truncateText(track.title, 52)}](${track.url}) · \`${track.durationString}\` · *${track.requestedBy.username}*`;
    });
    sections.push(`\n**Tiếp theo (${upcoming.length} bài)**\n${lines.join('\n')}`);
  }

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.primary)
    .setAuthor({ name: `📋 Hàng đợi  •  ${queue.guildName}` })
    .setDescription(sections.join('\n'))
    .addFields(
      { name: 'Tổng thời lượng', value: `\`${formatTimeSec(totalSec)}\``, inline: true },
      { name: 'Lặp lại', value: formatLoopLabel(queue.loopMode), inline: true },
      { name: 'Âm lượng / 24/7', value: `\`${queue.volume}%\` · ${queue.is247 ? '🟢 24/7' : 'Tắt'}`, inline: true }
    )
    .setFooter({
      text: `Trang ${safePage + 1}/${totalPages}  •  Tổng ${queue.tracks.length} bài  •  ${queue.nodeName || 'NodeLink'}`,
    })
    .setTimestamp();

  if (current?.thumbnail) {
    embed.setThumbnail(current.thumbnail);
  }

  const components: ActionRowBuilder<ButtonBuilder>[] = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`queue_prev:${safePage}`)
        .setEmoji('⬅️')
        .setLabel('Trước')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 0),
      new ButtonBuilder()
        .setCustomId(`queue_refresh:${safePage}`)
        .setEmoji('🔄')
        .setLabel('Làm mới')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`queue_shuffle:${safePage}`)
        .setEmoji('🔀')
        .setLabel('Trộn')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(upcoming.length < 2),
      new ButtonBuilder()
        .setCustomId(`queue_next:${safePage}`)
        .setEmoji('➡️')
        .setLabel('Sau')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    ),
  ];

  return { embeds: [embed], components };
}

export function buildTrackAddedEmbed(
  track: Track,
  queue: GuildQueue,
  positionIndex: number
): EmbedBuilder {
  const isPlayingNow = positionIndex === 0;
  const waitSec = isPlayingNow
    ? 0
    : queue.tracks
        .slice(0, positionIndex)
        .reduce((sum, t, idx) => {
          if (t.isStream) return sum;
          if (idx === 0) return sum + Math.max(0, t.duration - queue.playbackDuration);
          return sum + t.duration;
        }, 0);

  const embed = new EmbedBuilder()
    .setColor(getSourceColor(track.source))
    .setAuthor({
      name: isPlayingNow ? '▶ Chuẩn bị phát ngay' : `＋ Đã thêm vào hàng chờ (#${positionIndex})`,
      iconURL: track.requestedBy.avatarUrl,
    })
    .setTitle(truncateText(track.title, 80))
    .setURL(track.url)
    .addFields(
      { name: 'Thời lượng', value: `\`${track.durationString}\``, inline: true },
      { name: 'Nguồn', value: getSourceLabel(track.source), inline: true },
      {
        name: isPlayingNow ? 'Kênh thoại' : 'Dự kiến phát sau',
        value: isPlayingNow ? `🔊 ${queue.channelName}` : `\`${formatTimeSec(waitSec)}\``,
        inline: true,
      }
    )
    .setFooter({ text: `Yêu cầu bởi ${track.requestedBy.username} • Hàng chờ: ${queue.tracks.length} bài` });

  if (track.thumbnail) {
    embed.setThumbnail(track.thumbnail);
  }

  return embed;
}

export function buildPlaylistAddedEmbed(
  playlistName: string,
  tracks: Track[],
  voiceChannelName: string,
  requester: { username: string; avatarUrl?: string }
): EmbedBuilder {
  const totalSec = tracks.reduce((sum, t) => sum + (t.isStream ? 0 : t.duration), 0);
  const preview = tracks
    .slice(0, 3)
    .map((t, i) => `\`${i + 1}.\` ${truncateText(t.title, 48)} \`${t.durationString}\``)
    .join('\n');

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.success)
    .setAuthor({
      name: '📚 Đã nạp Playlist',
      iconURL: requester.avatarUrl,
    })
    .setTitle(truncateText(playlistName, 80))
    .setDescription(
      `${preview}${tracks.length > 3 ? `\n*…và ${tracks.length - 3} bài khác*` : ''}`
    )
    .addFields(
      { name: 'Số lượng', value: `\`${tracks.length} bài\``, inline: true },
      { name: 'Tổng thời lượng', value: `\`${formatTimeSec(totalSec)}\``, inline: true },
      { name: 'Kênh thoại', value: `🔊 ${voiceChannelName}`, inline: true }
    )
    .setFooter({ text: `Yêu cầu bởi ${requester.username}` })
    .setTimestamp();

  if (tracks[0]?.thumbnail) {
    embed.setThumbnail(tracks[0].thumbnail);
  }

  return embed;
}
