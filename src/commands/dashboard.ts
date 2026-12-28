import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  SlashCommandBuilder,
} from 'discord.js';
import { config } from '../config/index.js';
import { EMBED_COLORS } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction) {
  const dashboardUrl = config.dashboardUrl || 'https://baomusic-4rk8.onrender.com';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.primary)
    .setAuthor({
      name: 'BaoMusic  •  Web Dashboard',
      iconURL: interaction.client.user?.displayAvatarURL() || undefined,
    })
    .setTitle('Bảng điều khiển thời gian thực')
    .setDescription(
      'Điều khiển nhạc, sắp xếp hàng chờ, chỉnh âm lượng/Bass và theo dõi trạng thái các node **NodeLink (Lavalink v4)** trực tiếp trên trình duyệt.'
    )
    .setFooter({ text: 'Đồng bộ hai chiều qua SSE' });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel('Mở Web Dashboard')
      .setEmoji('🌐')
      .setURL(dashboardUrl)
  );

  await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
}

export const dashboardCommand = {
  data: new SlashCommandBuilder()
    .setName('dashboard')
    .setDescription('Lấy link truy cập vào bảng điều khiển Web của Bot'),
  execute,
};
