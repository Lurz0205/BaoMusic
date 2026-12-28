import { ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { EMBED_COLORS } from '../utils/embeds.js';

export const helpCommand = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Xem danh sách tất cả các lệnh và hướng dẫn sử dụng bot.'),

  async execute(interaction: ChatInputCommandInteraction) {
    const embed = new EmbedBuilder()
      .setColor(EMBED_COLORS.primary)
      .setAuthor({
        name: 'BaoMusic  •  Hướng dẫn sử dụng',
        iconURL: interaction.client.user?.displayAvatarURL() || undefined,
      })
      .setTitle('Điều khiển nhạc qua NodeLink (Lavalink v4)')
      .setDescription(
        'Hỗ trợ **YouTube · SoundCloud · Spotify** với nút bấm tương tác trực tiếp, thanh tiến trình thời gian thực và Bass Boost EQ tức thì.'
      )
      .addFields(
        {
          name: '🎵 Phát & Điều khiển',
          value: [
            '`/play` — Tìm kiếm hoặc dán link nhạc/playlist (có gợi ý tự động)',
            '`/pause` · `/resume` — Tạm dừng / tiếp tục bài đang phát',
            '`/skip` · `/stop` — Bỏ qua bài / dừng phát và xóa hàng chờ',
            '`/volume` — Chỉnh âm lượng tức thì (0–120%)',
          ].join('\n'),
        },
        {
          name: '📋 Hàng đợi & Trải nghiệm',
          value: [
            '`/nowplaying` — Thẻ bài đang phát kèm đầy đủ nút điều khiển',
            '`/queue` — Xem hàng chờ có phân trang, trộn & làm mới',
            '`/loop` — Chế độ lặp: Tắt / 1 bài / Hàng chờ',
            '`/shuffle` · `/remove` · `/clear` — Sắp xếp danh sách phát',
          ].join('\n'),
        },
        {
          name: '⚙️ Hệ thống',
          value: [
            '`/join` · `/leave` — Gọi bot vào / rời kênh thoại',
            '`/247` — Bật/tắt chế độ treo phòng 24/7',
            '`/dashboard` — Mở bảng điều khiển Web đồng bộ thời gian thực',
            '`/ping` — Kiểm tra độ trễ Discord & NodeLink nodes',
          ].join('\n'),
        }
      )
      .setFooter({ text: 'Mẹo: Bấm nút 🎛️ Bass trên thẻ Đang phát để tăng EQ mà không gián đoạn nhạc.' })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  },
};
