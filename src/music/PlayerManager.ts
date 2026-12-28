import { GuildQueue } from './GuildQueue.js';
import { getShoukaku, hasConnectedNode } from './lavalink.js';
import { logger } from '../utils/logger.js';
import { QueueState } from '../types.js';

export interface ConnectQueueOptions {
  guildId: string;
  guildName: string;
  shardId: number;
  voiceChannelId: string;
  channelName: string;
  textChannelId?: string;
}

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

  /**
   * Connects to a voice channel via Shoukaku / NodeLink and creates or updates the GuildQueue.
   */
  public async connect(options: ConnectQueueOptions): Promise<GuildQueue> {
    const existing = this.queues.get(options.guildId);
    if (existing) {
      if (existing.voiceChannelId !== options.voiceChannelId) {
        existing.moveToChannel(options.voiceChannelId, options.channelName);
      }
      if (options.textChannelId) {
        existing.textChannelId = options.textChannelId;
      }
      return existing;
    }

    const shoukaku = getShoukaku();
    if (!shoukaku || !hasConnectedNode()) {
      throw new Error(
        'Chưa có NodeLink / Lavalink v4 node nào đang kết nối! Vui lòng kiểm tra cấu hình NODELINK_NODES hoặc NODELINK_HOST.'
      );
    }

    const player = await shoukaku.joinVoiceChannel({
      guildId: options.guildId,
      channelId: options.voiceChannelId,
      shardId: options.shardId,
      deaf: true,
      mute: false,
    });

    const queue = new GuildQueue(
      options.guildId,
      options.guildName,
      player,
      options.voiceChannelId,
      options.channelName,
      options.textChannelId,
      () => {
        this.queues.delete(options.guildId);
        logger.info(`Removed GuildQueue for guild: ${options.guildId}`, 'QUEUE');
        this.notifyChange();
      },
      () => {
        this.notifyChange();
      }
    );

    this.queues.set(options.guildId, queue);
    logger.success(
      `Created NodeLink GuildQueue for "${options.guildName}" (${options.guildId}) in "${options.channelName}" on node "${player.node.name}"`,
      'QUEUE'
    );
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
