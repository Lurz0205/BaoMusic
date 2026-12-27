import { Client, VoiceState } from 'discord.js';
import { playerManager } from '../music/PlayerManager.js';
import { logger } from '../utils/logger.js';

export function registerVoiceStateUpdateEvent(client: Client) {
  client.on('voiceStateUpdate', (oldState: VoiceState, newState: VoiceState) => {
    const guildId = oldState.guild.id;
    const queue = playerManager.get(guildId);
    if (!queue) return;

    const botId = client.user?.id;
    if (!botId) return;

    // Case 1: Bot was disconnected/kicked from voice channel
    if (oldState.member?.id === botId && oldState.channelId && !newState.channelId) {
      logger.music(
        `Bot disconnected from "${oldState.channel?.name || oldState.channelId}". Cleaning up queue.`,
        'disconnected'
      );
      playerManager.delete(guildId);
      return;
    }

    // Case 2: Bot was moved to another voice channel
    if (
      oldState.member?.id === botId &&
      newState.channelId &&
      oldState.channelId !== newState.channelId
    ) {
      queue.voiceChannelId = newState.channelId;
      queue.channelName = newState.channel?.name || queue.channelName;
      logger.info(`Bot moved to voice channel "${queue.channelName}" in "${queue.guildName}".`, 'VOICE');
    }

    // Case 3: Check if bot is alone (no human members left in the voice channel)
    const voiceChannel = queue.voiceChannelId
      ? oldState.guild.channels.cache.get(queue.voiceChannelId)
      : null;

    if (!voiceChannel || !voiceChannel.isVoiceBased()) return;

    const humanMembers = voiceChannel.members.filter((m) => !m.user.bot);
    if (humanMembers.size === 0 && !queue.is247) {
      queue.scheduleEmptyChannelLeave(() => {
        const updatedChannel = oldState.guild.channels.cache.get(queue.voiceChannelId);
        if (!updatedChannel || !updatedChannel.isVoiceBased()) return true;
        return updatedChannel.members.filter((m) => !m.user.bot).size === 0;
      });
    } else if (humanMembers.size > 0) {
      queue.cancelEmptyChannelLeave();
    }
  });
}
