import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { playerManager } from '../music/PlayerManager.js';
import { logger } from '../utils/logger.js';

export const skipCommand = {
  data: new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Bỏ qua bài hát đang phát hiện tại.'),

  async execute(interaction: ChatInputCommandInteraction) {
    logger.info(`skip command executed for guildId: ${interaction.guildId}`);
    const queue = playerManager.get(interaction.guildId || '');
    if (!queue || !queue.currentTrack) {
      logger.info(`Skip failed: queue exists? ${!!queue}, currentTrack exists? ${!!queue?.currentTrack}`);
      return interaction.reply({
        content: '❌ Không có bài hát nào đang phát để bỏ qua!',
        ephemeral: true,
      });
    }

    const title = queue.currentTrack.title;
    const skipped = await queue.skip();
    if (skipped) {
      await interaction.reply({
        content: `⏭️ Đã bỏ qua bài hát: **${title}**!`,
      });
    } else {
      await interaction.reply({
        content: '❌ Không thể bỏ qua bài hát hiện tại.',
        ephemeral: true,
      });
    }
  }
};
