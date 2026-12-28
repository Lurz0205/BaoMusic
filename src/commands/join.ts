import { ChatInputCommandInteraction, GuildMember, SlashCommandBuilder } from 'discord.js';
import { playerManager } from '../music/PlayerManager.js';
import { logger } from '../utils/logger.js';

export const joinCommand = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Mời bot tham gia vào kênh thoại (voice channel) của bạn.'),

  async execute(interaction: ChatInputCommandInteraction) {
    const member = interaction.member as GuildMember;
    const voiceChannel = member?.voice?.channel;

    if (!voiceChannel) {
      return interaction.reply({
        content: '❌ Bạn phải ở trong một kênh thoại (voice channel) để sử dụng lệnh này!',
        ephemeral: true,
      });
    }

    const botMember = interaction.guild?.members.me;
    if (botMember && !voiceChannel.permissionsFor(botMember).has(['Connect', 'Speak'])) {
      return interaction.reply({
        content: '❌ Bot không có quyền truy cập (`Connect`) hoặc quyền nói (`Speak`) trong kênh thoại của bạn!',
        ephemeral: true,
      });
    }

    try {
      const queue = await playerManager.connect({
        guildId: voiceChannel.guild.id,
        guildName: voiceChannel.guild.name,
        shardId: voiceChannel.guild.shardId,
        voiceChannelId: voiceChannel.id,
        channelName: voiceChannel.name,
        textChannelId: interaction.channelId || undefined,
      });

      await interaction.reply({
        content: `✅ Đã kết nối vào kênh thoại **${voiceChannel.name}** (node: \`${queue.nodeName || 'NodeLink'}\`)!`,
      });
    } catch (err: any) {
      logger.error('Error executing /join:', err);
      await interaction.reply({
        content: `❌ Gặp sự cố khi tham gia kênh thoại: ${err.message}`,
        ephemeral: true,
      });
    }
  },
};
