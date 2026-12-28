import { Client, Interaction, MessageFlags } from 'discord.js';
import { commandsMap } from '../commands/index.js';
import { playerManager } from '../music/PlayerManager.js';
import { buildQueueEmbedPayload } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';

export function registerInteractionCreateEvent(client: Client) {
  client.on('interactionCreate', async (interaction: Interaction) => {
    // 1. Interactive Button Handlers (Player controls + Paginated Queue)
    if (interaction.isButton()) {
      const id = interaction.customId;
      const queue = playerManager.get(interaction.guildId || '');

      // Paginated queue buttons update the queue message directly
      if (id.startsWith('queue_')) {
        await interaction.deferUpdate().catch(() => null);
        if (!queue || !queue.currentTrack) {
          await interaction.editReply({
            content: '❌ Hàng đợi hiện đã trống.',
            embeds: [],
            components: [],
          }).catch(() => null);
          return;
        }

        const [action, rawPage] = id.split(':');
        let page = parseInt(rawPage || '0', 10);
        if (!Number.isFinite(page) || page < 0) page = 0;

        if (action === 'queue_prev') page = Math.max(0, page - 1);
        else if (action === 'queue_next') page += 1;
        else if (action === 'queue_shuffle') {
          queue.shuffle();
          page = 0;
        }

        await interaction.editReply(buildQueueEmbedPayload(queue, page)).catch(() => null);
        return;
      }

      // Open live queue from Now Playing card
      if (id === 'control_queue') {
        if (!queue || !queue.currentTrack) {
          await interaction.reply({
            content: '❌ Hàng đợi hiện đang trống.',
            flags: [MessageFlags.Ephemeral],
          }).catch(() => null);
          return;
        }
        await interaction.reply({
          ...buildQueueEmbedPayload(queue, 0),
          flags: [MessageFlags.Ephemeral],
        }).catch(() => null);
        return;
      }

      await interaction.deferUpdate().catch(() => null);
      if (!queue) return;

      switch (id) {
        case 'control_skip':
          await queue.skip();
          break;
        case 'control_pause_resume':
          if (queue.isPaused) {
            await queue.resume();
          } else {
            await queue.pause();
          }
          break;
        case 'control_previous':
          await queue.previous();
          break;
        case 'control_stop':
          queue.stop();
          await interaction.followUp({
            content: '⏹️ Đã dừng phát và làm trống hàng đợi!',
            flags: [MessageFlags.Ephemeral],
          }).catch(() => null);
          break;
        case 'control_shuffle':
          queue.shuffle();
          await interaction.followUp({
            content: '🔀 Đã trộn ngẫu nhiên các bài trong hàng chờ!',
            flags: [MessageFlags.Ephemeral],
          }).catch(() => null);
          break;
        case 'control_volume_up':
          queue.setVolume(Math.min(queue.volume + 10, 120));
          break;
        case 'control_volume_down':
          queue.setVolume(Math.max(queue.volume - 10, 0));
          break;
        case 'control_bass_cycle': {
          const levels = [0, 3, 6];
          const idx = levels.indexOf(queue.bassBoostDb);
          const next = levels[(idx + 1) % levels.length];
          queue.setBassBoost(next);
          await interaction.followUp({
            content:
              next > 0
                ? `🎛️ Đã bật **Bass Boost +${next} dB** (EQ trực tiếp trên NodeLink)!`
                : '🎛️ Đã tắt **Bass Boost**.',
            flags: [MessageFlags.Ephemeral],
          }).catch(() => null);
          break;
        }
        case 'control_loop': {
          const modes: Array<'off' | 'track' | 'queue'> = ['off', 'track', 'queue'];
          const next = modes[(modes.indexOf(queue.loopMode) + 1) % modes.length];
          queue.setLoopMode(next);
          const modeLabel =
            next === 'track'
              ? 'Lặp 1 bài (Track)'
              : next === 'queue'
                ? 'Lặp cả hàng chờ (Queue)'
                : 'Tắt lặp';
          await interaction.followUp({
            content: `🔄 Chế độ lặp: **${modeLabel}**`,
            flags: [MessageFlags.Ephemeral],
          }).catch(() => null);
          break;
        }
      }
      return;
    }

    // 2. Slash Command Executions
    if (interaction.isChatInputCommand()) {
      const command = commandsMap.get(interaction.commandName);
      if (!command) {
        logger.warn(`No command found matching: ${interaction.commandName}`);
        return;
      }

      try {
        if (!interaction.deferred && !interaction.replied) {
          try {
            await interaction.deferReply({ ephemeral: false });
          } catch (deferErr: any) {
            logger.warn(`Failed to defer interaction for /${interaction.commandName}: ${deferErr.message}`);
          }
        }

        logger.info(
          `Executing command: /${interaction.commandName} by ${interaction.user.tag} in "${interaction.guild?.name || 'DM'}"`
        );

        const originalReply = interaction.reply.bind(interaction);
        const originalEditReply = interaction.editReply.bind(interaction);
        const wrappedInteraction = interaction as any;
        let hasResponded = interaction.replied || interaction.deferred;

        wrappedInteraction.reply = async (options: any) => {
          if (hasResponded) {
            try {
              return await originalEditReply(options);
            } catch (err: any) {
              if (err.code === 10062 || err.code === 40060) return;
              try {
                return await originalReply(options);
              } catch {
                return;
              }
            }
          }
          try {
            const res = await originalReply(options);
            hasResponded = true;
            return res;
          } catch (err: any) {
            if (err.code === 40060 || (err.message && err.message.includes('already been acknowledged'))) {
              hasResponded = true;
              try {
                return await originalEditReply(options);
              } catch {
                return;
              }
            }
            if (err.code === 10062) return;
            throw err;
          }
        };

        wrappedInteraction.editReply = async (options: any) => {
          if (!hasResponded) {
            try {
              const res = await originalReply(options);
              hasResponded = true;
              return res;
            } catch (err: any) {
              if (err.code === 40060 || (err.message && err.message.includes('already been acknowledged'))) {
                hasResponded = true;
                try {
                  return await originalEditReply(options);
                } catch {
                  return;
                }
              }
              if (err.code === 10062) return;
              throw err;
            }
          }
          try {
            return await originalEditReply(options);
          } catch (err: any) {
            if (err.code === 10062) return;
            if (
              err.code === 'InteractionNotReplied' ||
              (err.message && err.message.includes('not been sent or deferred'))
            ) {
              try {
                const res = await originalReply(options);
                hasResponded = true;
                return res;
              } catch {
                try {
                  return await originalEditReply(options);
                } catch {
                  return;
                }
              }
            }
            throw err;
          }
        };

        await command.execute(wrappedInteraction);
      } catch (err: any) {
        if (err.code === 10062) {
          logger.warn(`Command /${interaction.commandName} failed with Unknown Interaction (likely timed out)`);
          return;
        }
        logger.error(`Error executing command /${interaction.commandName}:`, err);

        const errorMessage = '❌ Có lỗi xảy ra khi thực hiện lệnh này!';
        try {
          if (interaction.replied || interaction.deferred) {
            await interaction.editReply({ content: errorMessage });
          } else {
            await interaction.reply({ content: errorMessage, ephemeral: true });
          }
        } catch (replyErr: any) {
          if (replyErr.code !== 10062 && replyErr.code !== 40060) {
            logger.error('Failed to reply to failed interaction:', replyErr);
          }
        }
      }
    }

    // 3. Autocomplete Suggestions
    else if (interaction.isAutocomplete()) {
      const command = commandsMap.get(interaction.commandName) as any;
      if (!command || !command.autocomplete) return;
      try {
        await command.autocomplete(interaction);
      } catch (err: any) {
        logger.error(`Autocomplete error for /${interaction.commandName}:`, err);
      }
    }
  });
}
