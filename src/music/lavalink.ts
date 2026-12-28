import { Client } from 'discord.js';
import {
  Connectors,
  Constants,
  LavalinkResponse,
  LoadType,
  Node,
  NodeOption,
  Shoukaku,
} from 'shoukaku';
import { YouTube } from 'youtube-sr';
import { config } from '../config/index.js';
import { LavalinkNodeStatus } from '../types.js';
import { logger } from '../utils/logger.js';

let shoukakuInstance: Shoukaku | null = null;
let onNodesChange: (() => void) | null = null;

export function setLavalinkStateListener(listener: (() => void) | null): void {
  onNodesChange = listener;
}

function notifyNodesChange(): void {
  try {
    onNodesChange?.();
  } catch {
    // ignore listener errors
  }
}

function mapNodeState(state: number): LavalinkNodeStatus['state'] {
  switch (state) {
    case Constants.State.CONNECTED:
      return 'connected';
    case Constants.State.CONNECTING:
      return 'connecting';
    case Constants.State.DISCONNECTING:
      return 'disconnecting';
    default:
      return 'disconnected';
  }
}

function toShoukakuNodeOptions(): NodeOption[] {
  return config.lavalinkNodes.map((n) => ({
    name: n.name,
    url: `${n.host}:${n.port}`,
    auth: n.password,
    secure: n.secure,
    group: n.group,
  }));
}

export function getShoukaku(): Shoukaku | null {
  return shoukakuInstance;
}

export function initShoukaku(client: Client): Shoukaku {
  if (shoukakuInstance) {
    return shoukakuInstance;
  }

  config.refreshNodes();
  const nodeOptions = toShoukakuNodeOptions();

  if (nodeOptions.length === 0) {
    logger.warn(
      'Chưa cấu hình NodeLink/Lavalink v4 node nào (NODELINK_NODES hoặc NODELINK_HOST/PORT/PASSWORD). Bot vẫn online nhưng chưa thể phát nhạc.',
      'NODELINK'
    );
  }

  const shoukaku = new Shoukaku(new Connectors.DiscordJS(client), nodeOptions, {
    resume: true,
    resumeTimeout: 30,
    resumeByLibrary: true,
    reconnectTries: 10,
    reconnectInterval: 5,
    restTimeout: 15_000,
    moveOnDisconnect: true,
    userAgent: 'BaoMusic/2.0 (Shoukaku-Lavalink-v4)',
  });

  shoukaku.on('ready', (name, lavalinkResume, libraryResume) => {
    logger.success(
      `[NODELINK] Node "${name}" connected! (lavalinkResume=${lavalinkResume}, libraryResume=${libraryResume})`,
      'NODELINK'
    );
    notifyNodesChange();
  });

  shoukaku.on('error', (name, error) => {
    logger.error(`[NODELINK] Node "${name}" error: ${error?.message || error}`, undefined, 'NODELINK');
    notifyNodesChange();
  });

  shoukaku.on('close', (name, code, reason) => {
    logger.warn(
      `[NODELINK] Node "${name}" closed | code=${code} | reason=${reason || 'none'}`,
      'NODELINK'
    );
    notifyNodesChange();
  });

  shoukaku.on('disconnect', (name, count) => {
    logger.warn(
      `[NODELINK] Node "${name}" disconnected (affected players=${count}).`,
      'NODELINK'
    );
    notifyNodesChange();
  });

  shoukaku.on('reconnecting', (name, reconnectsLeft, reconnectInterval) => {
    logger.info(
      `[NODELINK] Node "${name}" reconnecting (${reconnectsLeft} tries left, interval=${reconnectInterval}s)...`,
      'NODELINK'
    );
    notifyNodesChange();
  });

  shoukakuInstance = shoukaku;
  return shoukaku;
}

export function destroyShoukaku(): void {
  if (!shoukakuInstance) return;
  try {
    for (const node of shoukakuInstance.nodes.values()) {
      try {
        node.disconnect(1000, 'Bot shutdown');
      } catch {
        // ignore
      }
    }
    shoukakuInstance.removeAllListeners();
  } catch {
    // ignore
  }
  shoukakuInstance = null;
  notifyNodesChange();
}

export function getConnectedNode(): Node | undefined {
  const manager = shoukakuInstance;
  if (!manager) return undefined;
  return manager.getIdealNode();
}

export function getLavalinkNodesStatus(): LavalinkNodeStatus[] {
  const manager = shoukakuInstance;

  if (!manager) {
    return config.lavalinkNodes.map((n) => ({
      name: n.name,
      host: n.host,
      port: n.port,
      url: `${n.secure ? 'wss' : 'ws'}://${n.host}:${n.port}`,
      secure: n.secure,
      state: 'disconnected',
      players: 0,
      playingPlayers: 0,
      cpuLoad: null,
      memoryUsedMb: null,
      uptimeSec: null,
      penalties: 0,
    }));
  }

  return config.lavalinkNodes.map((cfg) => {
    const node = manager.nodes.get(cfg.name);
    const stats = node?.stats;
    return {
      name: cfg.name,
      host: cfg.host,
      port: cfg.port,
      url: `${cfg.secure ? 'wss' : 'ws'}://${cfg.host}:${cfg.port}`,
      secure: cfg.secure,
      state: node ? mapNodeState(node.state) : 'disconnected',
      players: stats?.players ?? 0,
      playingPlayers: stats?.playingPlayers ?? 0,
      cpuLoad:
        typeof stats?.cpu?.lavalinkLoad === 'number'
          ? Math.round(stats.cpu.lavalinkLoad * 1000) / 10
          : typeof stats?.cpu?.systemLoad === 'number'
            ? Math.round(stats.cpu.systemLoad * 1000) / 10
            : null,
      memoryUsedMb:
        typeof stats?.memory?.used === 'number'
          ? Math.round(stats.memory.used / (1024 * 1024))
          : null,
      uptimeSec: typeof stats?.uptime === 'number' ? Math.floor(stats.uptime / 1000) : null,
      penalties: node ? Math.round(node.penalties) : 0,
    };
  });
}

export function hasConnectedNode(): boolean {
  return Boolean(getConnectedNode());
}

/**
 * Resolves a URL or search query via the active NodeLink / Lavalink v4 node.
 * Automatically falls back from primary search prefix (default ytsearch) to scsearch if empty/error.
 */
export async function resolveWithNodeLink(
  input: string,
  options?: { allowFallbackSearch?: boolean; forcePrefix?: string }
): Promise<LavalinkResponse> {
  const node = getConnectedNode();
  if (!node) {
    throw new Error(
      'Chưa có NodeLink / Lavalink v4 node nào đang kết nối! Vui lòng kiểm tra cấu hình NODELINK_NODES hoặc NODELINK_HOST.'
    );
  }

  const trimmed = input.trim();
  const isUrl = /^https?:\/\//i.test(trimmed);
  const hasExplicitPrefix = /^(ytsearch|ytmsearch|scsearch|spsearch|amsearch|dzsearch|bcsearch):/i.test(trimmed);

  const primaryIdentifier =
    isUrl || hasExplicitPrefix
      ? trimmed
      : `${options?.forcePrefix || config.searchSource}:${trimmed}`;

  const result = await node.rest.resolve(primaryIdentifier);
  if (
    result &&
    result.loadType !== LoadType.EMPTY &&
    result.loadType !== LoadType.ERROR
  ) {
    return result;
  }

  // Smart fallback: if a plain keyword search fails on primary source (e.g. ytsearch), try SoundCloud
  const shouldTryScFallback =
    options?.allowFallbackSearch !== false &&
    !isUrl &&
    !hasExplicitPrefix &&
    (options?.forcePrefix || config.searchSource).toLowerCase() !== 'scsearch';

  if (shouldTryScFallback) {
    logger.info(
      `[NODELINK] "${primaryIdentifier}" returned ${result?.loadType || 'empty'}; trying scsearch fallback...`,
      'NODELINK'
    );
    const scResult = await node.rest.resolve(`scsearch:${trimmed}`);
    if (
      scResult &&
      scResult.loadType !== LoadType.EMPTY &&
      scResult.loadType !== LoadType.ERROR
    ) {
      return scResult;
    }
  }

  return result || { loadType: LoadType.EMPTY, data: {} };
}

/**
 * Lightweight autocomplete suggestions for /play (does not stress NodeLink nodes).
 */
export async function getSearchSuggestions(query: string): Promise<string[]> {
  try {
    const sr = await YouTube.getSuggestions(query);
    return sr
      .map((item: any) => (typeof item === 'string' ? item : item?.title || ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function formatDurationMs(ms: number, isStream = false): string {
  if (isStream) return 'LIVE';
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}
