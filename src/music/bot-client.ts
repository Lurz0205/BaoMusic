import { Client, GatewayIntentBits } from 'discord.js';
import { config } from '../config/index.js';
import { registerAllEvents } from '../events/index.js';
import { logger } from '../utils/logger.js';
import { BotStatus } from '../types.js';
import {
  destroyShoukaku,
  getLavalinkNodesStatus,
  initShoukaku,
  setLavalinkStateListener,
} from './lavalink.js';
import { playerManager } from './PlayerManager.js';

type BotStateChangeListener = () => void;

let clientInstance: Client | null = null;
let botStartTime = 0;
let botStateChangeListener: BotStateChangeListener | null = null;

export function setBotStateChangeListener(listener: BotStateChangeListener | null): void {
  botStateChangeListener = listener;
  setLavalinkStateListener(listener);
}

function notifyBotStateChange(): void {
  try {
    botStateChangeListener?.();
  } catch {
    // ignore listener error
  }
}

export function getBotClient(): Client | null {
  return clientInstance;
}

export async function startBot(): Promise<boolean> {
  if (clientInstance) {
    logger.warn('Discord Bot client is already running!');
    return true;
  }

  if (!config.isConfigured) {
    logger.warn('BOT_TOKEN or CLIENT_ID is missing. Discord Bot will not start automatically.');
    return false;
  }

  try {
    logger.info('Initializing Discord Bot Client (NodeLink / Lavalink v4)...');

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
      ],
    });

    client.on('error', (err) => {
      logger.error(`[DISCORD] Client error: ${err.message}`, err, 'DISCORD');
    });
    client.on('warn', (msg) => {
      logger.warn(`[DISCORD] ${msg}`, 'DISCORD');
    });
    client.on('clientReady', () => {
      notifyBotStateChange();
    });
    client.on('guildCreate', () => {
      notifyBotStateChange();
    });
    client.on('guildDelete', () => {
      notifyBotStateChange();
    });
    client.on('shardDisconnect', (event, shardId) => {
      logger.warn(
        `[DISCORD] Shard ${shardId} disconnected | code=${event.code} | reason=${event.reason || 'none'}`,
        'DISCORD'
      );
      notifyBotStateChange();
    });
    client.on('shardReconnecting', (shardId) => {
      logger.info(`[DISCORD] Shard ${shardId} reconnecting...`, 'DISCORD');
      notifyBotStateChange();
    });
    client.on('shardError', (err, shardId) => {
      logger.error(`[DISCORD] Shard ${shardId} error: ${err.message}`, err, 'DISCORD');
    });

    // Initialize Shoukaku BEFORE login so it captures Discord READY & voice packets
    initShoukaku(client);
    registerAllEvents(client);

    logger.info('Logging in to Discord...');
    await client.login(config.token);

    clientInstance = client;
    botStartTime = Math.floor(Date.now() / 1000);
    logger.success('Discord Bot client connected and running!');
    notifyBotStateChange();
    return true;
  } catch (err: any) {
    logger.error('Failed to login or start Discord Bot client:', err);
    destroyShoukaku();
    clientInstance = null;
    return false;
  }
}

export async function stopBot(): Promise<void> {
  playerManager.destroyAll();
  destroyShoukaku();
  if (clientInstance) {
    logger.info('Stopping Discord Bot Client...');
    try {
      clientInstance.destroy();
    } catch (err) {
      logger.error('Error destroying bot client:', err);
    }
    clientInstance = null;
    botStartTime = 0;
    notifyBotStateChange();
    logger.info('Discord Bot Client stopped.');
  }
}

export function getBotStatus(): BotStatus {
  const isOnline = clientInstance !== null && clientInstance.readyAt !== null;
  const nodes = getLavalinkNodesStatus();
  const connectedNodes = nodes.filter((n) => n.state === 'connected').length;

  return {
    online: isOnline,
    username: clientInstance?.user?.username || null,
    avatarUrl: clientInstance?.user?.displayAvatarURL() || null,
    latency: clientInstance ? clientInstance.ws.ping : -1,
    guildsCount: clientInstance?.guilds.cache.size || 0,
    uptime: botStartTime > 0 ? Math.floor(Date.now() / 1000) - botStartTime : 0,
    activePlayersCount: playerManager.activeCount,
    isConfigured: config.isConfigured,
    connectedNodes,
    totalNodes: nodes.length,
  };
}
