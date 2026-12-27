import { VoiceConnection } from '@discordjs/voice';
import { GuildQueue } from './GuildQueue.js';
import { logger } from '../utils/logger.js';
import { QueueState } from '../types.js';

export class PlayerManager {
  private static instance: PlayerManager;
  private queues: Map<string, GuildQueue> = new Map();
  private listeners: Set<() => void> = new Set();

  private constructor() {
    // Singleton
  }

  public static getInstance(): PlayerManager {
    if (!PlayerManager.instance) {
      PlayerManager.instance = new PlayerManager();
    }
    return PlayerManager.instance;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public notifyChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber error
      }
    }
  }

  public get(guildId: string): GuildQueue | undefined {
    return this.queues.get(guildId);
  }

  public has(guildId: string): boolean {
    return this.queues.has(guildId);
  }

  public create(
    guildId: string,
    guildName: string,
    connection: VoiceConnection,
    voiceChannelId: string,
    channelName: string,
    textChannelId?: string
  ): GuildQueue {
    const existing = this.queues.get(guildId);
    if (existing) {
      logger.warn(`Replacing existing GuildQueue for "${guildName}" (${guildId}).`, 'QUEUE');
      existing.destroy();
    }

    const queue = new GuildQueue(
      guildId,
      guildName,
      connection,
      voiceChannelId,
      channelName,
      textChannelId,
      () => {
        this.queues.delete(guildId);
        logger.info(`Removed GuildQueue for guild: ${guildId}`, 'QUEUE');
        this.notifyChange();
      },
      () => {
        this.notifyChange();
      }
    );

    this.queues.set(guildId, queue);
    logger.success(`Created GuildQueue for "${guildName}" (${guildId}) in "${channelName}"`, 'QUEUE');
    this.notifyChange();
    return queue;
  }

  public delete(guildId: string): boolean {
    const queue = this.queues.get(guildId);
    if (queue) {
      queue.destroy();
      this.queues.delete(guildId);
      this.notifyChange();
      return true;
    }
    return false;
  }

  public destroyAll(): void {
    const ids = Array.from(this.queues.keys());
    for (const id of ids) {
      this.delete(id);
    }
    if (ids.length > 0) {
      logger.info(`Destroyed ${ids.length} active GuildQueue(s) during shutdown.`, 'QUEUE');
    }
  }

  public get activeCount(): number {
    return this.queues.size;
  }

  public listStates(): QueueState[] {
    const states: QueueState[] = [];
    for (const queue of this.queues.values()) {
      try {
        states.push(queue.getQueueState());
      } catch (err) {
        logger.error(`Error serializing queue state for guild: ${queue.guildId}`, err);
      }
    }
    return states;
  }
}

export const playerManager = PlayerManager.getInstance();
