import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { playerManager } from '../music/PlayerManager.js';
import { buildNowPlayingEmbed, buildPlayerControls } from '../utils/embeds.js';

export const nowplayingCommand = {
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Xem chi tiết bài hát đang được phát hiện tại.'),

  async execute(interaction: ChatInputCommandInteraction) {
    const queue = playerManager.get(interaction.guildId || '');
    if (!queue || !queue.currentTrack) {
      return interaction.reply({
        content: '❌ Hiện không có bài hát nào đang được phát!',
        ephemeral: true,
      });
    }

    await interaction.reply({
      embeds: [buildNowPlayingEmbed(queue, queue.currentTrack, { largeArtwork: true })],
      components: buildPlayerControls(queue),
    });
  },
};
