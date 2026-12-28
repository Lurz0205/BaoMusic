import {
  ChatInputCommandInteraction,
  AutocompleteInteraction,
  GuildMember,
  SlashCommandBuilder,
} from 'discord.js';
import { getSearchSuggestions } from '../music/lavalink.js';
import { playerManager } from '../music/PlayerManager.js';
import { Track } from '../music/Track.js';
import { buildPlaylistAddedEmbed, buildTrackAddedEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';

export const playCommand = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Phát nhạc từ YouTube, SoundCloud, Spotify qua NodeLink (Lavalink v4).')
    .addStringOption((option) =>
      option
        .setName('input')
        .setDescription('Tên bài hát hoặc link nhạc/playlist.')
        .setRequired(true)
        .setAutocomplete(true)
    ),

  async autocomplete(interaction: AutocompleteInteraction) {
    const focusedValue = interaction.options.getFocused();
    if (!focusedValue || focusedValue.trim().length === 0) {
      try {
        if (!interaction.responded) await interaction.respond([]);
      } catch {
        // ignore
      }
      return;
    }

    try {
      const timeoutPromise = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1500));
      const suggestions = await Promise.race([getSearchSuggestions(focusedValue), timeoutPromise]);

      const choices = suggestions.slice(0, 25).map((title) => ({
        name: title.length > 95 ? `${title.slice(0, 92)}...` : title,
        value: title,
      }));

      if (!interaction.responded) {
        await interaction.respond(choices);
      }
    } catch (err: any) {
      logger.warn('Autocomplete suggestions failed:', err?.message || err);
      try {
        if (!interaction.responded) await interaction.respond([]);
      } catch {
        // ignore
      }
    }
  },

  async execute(interaction: ChatInputCommandInteraction) {
    const member = interaction.member as GuildMember;
    const voiceChannel = member?.voice?.channel;

    if (!voiceChannel) {
      return interaction.editReply({
        content: '❌ Bạn phải ở trong một kênh thoại (voice channel) để yêu cầu phát nhạc!',
      });
    }

    const botMember = interaction.guild?.members.me;
    if (botMember && !voiceChannel.permissionsFor(botMember).has(['Connect', 'Speak'])) {
      return interaction.editReply({
        content: '❌ Bot không có quyền truy cập (`Connect`) hoặc quyền nói (`Speak`) trong kênh thoại của bạn!',
      });
    }

    const input = interaction.options.getString('input', true);

    try {
      const requester = {
        username: interaction.user.username,
        avatarUrl: interaction.user.displayAvatarURL() || undefined,
      };

      const { tracks, playlistName } = await Track.from(input, requester);

      if (tracks.length === 0) {
        return interaction.editReply('❌ Không tìm thấy bài hát phù hợp từ yêu cầu của bạn.');
      }

      const queue = await playerManager.connect({
        guildId: voiceChannel.guild.id,
        guildName: voiceChannel.guild.name,
        shardId: voiceChannel.guild.shardId,
        voiceChannelId: voiceChannel.id,
        channelName: voiceChannel.name,
        textChannelId: interaction.channelId || undefined,
      });

      const insertIndex = queue.tracks.length;
      await queue.addTracks(tracks);

      if (tracks.length === 1) {
        const embed = buildTrackAddedEmbed(tracks[0], queue, insertIndex);
        await interaction.editReply({ content: '', embeds: [embed] });
      } else {
        const embed = buildPlaylistAddedEmbed(
          playlistName || 'Playlist',
          tracks,
          voiceChannel.name,
          requester
        );
        await interaction.editReply({ content: '', embeds: [embed] });
      }
    } catch (err: any) {
      logger.error('Error in /play command execution:', err);
      await interaction.editReply(`❌ Gặp sự cố khi xử lý bài hát: **${err.message || err}**`);
    }
  },
};
