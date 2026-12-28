import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { playerManager } from '../music/PlayerManager.js';
import { buildQueueEmbedPayload } from '../utils/embeds.js';

export const queueCommand = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Xem danh sách nhạc đang chờ phát ở máy chủ.'),

  async execute(interaction: ChatInputCommandInteraction) {
    const queue = playerManager.get(interaction.guildId || '');
    if (!queue || !queue.currentTrack) {
      return interaction.reply({
        content: '❌ Hàng đợi nhạc đang trống! Nhập `/play` để thêm nhạc mới.',
        ephemeral: true,
      });
    }

    await interaction.reply(buildQueueEmbedPayload(queue, 0));
  },
};
