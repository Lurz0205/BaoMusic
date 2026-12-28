import { ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { getLavalinkNodesStatus } from '../music/lavalink.js';
import { EMBED_COLORS } from '../utils/embeds.js';

export const pingCommand = {
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Kiểm tra độ trễ Discord và trạng thái NodeLink (Lavalink v4).'),

  async execute(interaction: ChatInputCommandInteraction) {
    const start = Date.now();
    await interaction.editReply({ content: 'Đang đo độ trễ...' });
    const roundTrip = Math.max(0, Date.now() - start);
    const wsPing = interaction.client.ws.ping;

    const nodes = getLavalinkNodesStatus();
    const connected = nodes.filter((n) => n.state === 'connected').length;

    const nodeLines =
      nodes.length > 0
        ? nodes.map((n) => {
            const dot = n.state === 'connected' ? '🟢' : n.state === 'connecting' ? '🟡' : '🔴';
            const meta =
              n.state === 'connected'
                ? `${n.playingPlayers}/${n.players} player`
                : n.state;
            return `${dot} **${n.name}** — \`${meta}\``;
          })
        : ['🔴 Chưa cấu hình node nào (`NODELINK_NODES` / `NODELINK_HOST`).'];

    const embed = new EmbedBuilder()
      .setColor(connected > 0 ? EMBED_COLORS.success : EMBED_COLORS.warning)
      .setAuthor({ name: '🏓 Pong  •  Trạng thái hệ thống' })
      .addFields(
        { name: 'Phản hồi lệnh', value: `\`${roundTrip} ms\``, inline: true },
        { name: 'Discord Gateway', value: `\`${wsPing >= 0 ? wsPing : 0} ms\``, inline: true },
        { name: 'NodeLink Nodes', value: `\`${connected}/${nodes.length} online\``, inline: true },
        { name: 'Chi tiết nodes', value: nodeLines.join('\n') }
      )
      .setTimestamp();

    await interaction.editReply({ content: '', embeds: [embed] });
  },
};
