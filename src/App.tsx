import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Music,
  Pause,
  Play,
  RefreshCw,
  Shuffle,
  SkipBack,
  SkipForward,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import {
  buildApiUrl,
  createAuthHeaders,
  DEFAULT_RENDER_URL,
  getEnvironmentBadge,
  isAiStudioHost,
  isRenderHost,
  loadStoredBackendUrl,
  loadStoredDashboardKey,
  normalizeBaseUrl,
  parseJsonSafe,
  saveStoredBackendUrl,
  saveStoredDashboardKey,
} from './lib/api';
import { BotStatus, LavalinkNodeStatus, QueueState } from './types';

type TabKey = 'player' | 'settings' | 'deploy';
type SyncMode = 'sse' | 'polling' | 'offline';

interface ConfigInfo {
  isConfigured: boolean;
  clientId: string;
  tokenSet: boolean;
  dashboardUrl?: string;
  keyProtected?: boolean;
  searchSource?: string;
  nodesCount?: number;
}

interface GuildInfo {
  id: string;
  name: string;
  channels: Array<{ id: string; name: string }>;
  textChannels: Array<{ id: string; name: string }>;
}

interface RuntimeDiagnostics {
  environment?: {
    nodeEnv: string;
    runtimeHost: 'ai-studio' | 'render' | 'local';
  };
  nodeVersion: string;
  audioEngine?: string;
  searchSource?: string;
  secrets?: {
    BOT_TOKEN: boolean;
    CLIENT_ID: boolean;
    NODELINK_NODES: boolean;
    DASHBOARD_API_KEY: boolean;
    SPOTIFY_CLIENT_ID: boolean;
    SPOTIFY_CLIENT_SECRET: boolean;
  };
  nodes?: LavalinkNodeStatus[];
  discord?: {
    online: boolean;
    username: string | null;
    tag: string | null;
    guildsCount: number;
    latency: number;
  };
}

interface StateSnapshot {
  timestamp?: number;
  status?: BotStatus;
  queues?: QueueState[];
  config?: ConfigInfo;
  guilds?: GuildInfo[];
  nodes?: LavalinkNodeStatus[];
}

const EXAMPLE_NODES_JSON = `[
  {
    "name": "render-primary",
    "host": "my-nodelink.onrender.com",
    "port": 443,
    "password": "change-me",
    "secure": true
  },
  {
    "name": "backup-1",
    "host": "backup.example.com",
    "port": 2333,
    "password": "change-me",
    "secure": false
  }
]`;

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function TrackThumb({ src, alt }: { src?: string; alt: string }) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div className="w-16 h-16 shrink-0 rounded-md bg-[#1a1e25] border border-[#252a33] flex items-center justify-center text-[#707a8a]">
        <Music className="w-5 h-5" aria-hidden="true" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-16 h-16 shrink-0 rounded-md object-cover border border-[#252a33] bg-[#1a1e25]"
    />
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('player');

  const [apiBase, setApiBase] = useState<string>(() => loadStoredBackendUrl());
  const [draftApiBase, setDraftApiBase] = useState<string>(() => loadStoredBackendUrl());
  const [dashboardKey, setDashboardKey] = useState<string>(() => loadStoredDashboardKey());
  const [draftDashboardKey, setDraftDashboardKey] = useState<string>(() => loadStoredDashboardKey());
  const [syncMode, setSyncMode] = useState<SyncMode>('polling');
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);

  const [status, setStatus] = useState<BotStatus | null>(null);
  const [queues, setQueues] = useState<QueueState[]>([]);
  const [config, setConfig] = useState<ConfigInfo | null>(null);
  const [guilds, setGuilds] = useState<GuildInfo[]>([]);
  const [nodes, setNodes] = useState<LavalinkNodeStatus[]>([]);
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnostics | null>(null);

  const [selectedGuildId, setSelectedGuildId] = useState('');
  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [selectedTextId, setSelectedTextId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [testingHealth, setTestingHealth] = useState(false);
  const [healthResult, setHealthResult] = useState<string | null>(null);

  const noticeTimerRef = useRef<number | null>(null);
  const selectedGuild = useMemo(
    () => guilds.find((g) => g.id === selectedGuildId) || null,
    [guilds, selectedGuildId]
  );

  const showNotice = useCallback((type: 'success' | 'error', message: string) => {
    setNotice({ type, message });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 4500);
  }, []);

  const applySnapshot = useCallback((snap: StateSnapshot) => {
    if (snap.status) setStatus(snap.status);
    if (Array.isArray(snap.queues)) setQueues(snap.queues);
    if (snap.config) setConfig(snap.config);
    if (Array.isArray(snap.guilds)) setGuilds(snap.guilds);
    if (Array.isArray(snap.nodes)) setNodes(snap.nodes);
    setLastSyncAt(snap.timestamp || Date.now());
  }, []);

  const fetchSnapshot = useCallback(async () => {
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/state'), {
        headers: createAuthHeaders(dashboardKey),
      });
      if (res.ok) {
        const snap = await parseJsonSafe<StateSnapshot>(res);
        if (snap) {
          applySnapshot(snap);
          return true;
        }
      }
      setSyncMode('offline');
      return false;
    } catch {
      setSyncMode('offline');
      return false;
    }
  }, [apiBase, applySnapshot, dashboardKey]);

  const fetchDiagnostics = useCallback(async () => {
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/diagnostics'));
      if (res.ok) {
        const data = await parseJsonSafe<RuntimeDiagnostics>(res);
        if (data) {
          setDiagnostics(data);
          if (Array.isArray(data.nodes)) setNodes(data.nodes);
        }
      } else {
        setDiagnostics(null);
      }
    } catch {
      setDiagnostics(null);
    }
  }, [apiBase]);

  useEffect(() => {
    setSelectedGuildId('');
    setSelectedVoiceId('');
    setSelectedTextId('');
    setDiagnostics(null);
    setNodes([]);
  }, [apiBase]);

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let pollTimer: number | null = null;

    const startPolling = () => {
      if (pollTimer !== null || closed) return;
      setSyncMode((prev) => (prev === 'sse' ? prev : 'polling'));
      pollTimer = window.setInterval(() => {
        void fetchSnapshot();
      }, 4000);
    };

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    void fetchSnapshot();
    void fetchDiagnostics();

    try {
      const sseUrl = buildApiUrl(apiBase, '/api/events');
      source = new EventSource(sseUrl);

      source.addEventListener('state', (event: MessageEvent) => {
        if (closed) return;
        try {
          const parsed = JSON.parse(event.data) as StateSnapshot;
          applySnapshot(parsed);
          setSyncMode('sse');
          stopPolling();
        } catch {
          // ignore malformed event frame
        }
      });

      source.onopen = () => {
        if (closed) return;
        setSyncMode('sse');
        stopPolling();
        void fetchSnapshot();
      };

      source.onerror = () => {
        if (closed) return;
        setSyncMode('polling');
        startPolling();
      };
    } catch {
      startPolling();
    }

    const handleVisibilityChange = () => {
      if (closed || document.visibilityState !== 'visible') return;
      void fetchSnapshot();
      void fetchDiagnostics();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const metaTimer = window.setInterval(() => {
      void fetchDiagnostics();
    }, 20_000);

    const clockTimer = window.setInterval(() => {
      setQueues((prev) =>
        prev.map((q) => {
          if (q.isPlaying && !q.isPaused && q.currentTrack && !q.currentTrack.isStream) {
            const cap = q.currentTrack.duration > 0 ? q.currentTrack.duration : q.playbackDuration + 1;
            return { ...q, playbackDuration: Math.min(q.playbackDuration + 1, cap) };
          }
          return q;
        })
      );
    }, 1000);

    return () => {
      closed = true;
      source?.close();
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(metaTimer);
      window.clearInterval(clockTimer);
    };
  }, [apiBase, applySnapshot, fetchDiagnostics, fetchSnapshot]);

  const handleSaveBackend = (nextUrl: string, nextKey?: string) => {
    const cleanUrl = normalizeBaseUrl(nextUrl);
    const cleanKey = nextKey !== undefined ? nextKey.trim() : dashboardKey;
    saveStoredBackendUrl(cleanUrl);
    saveStoredDashboardKey(cleanKey);
    setApiBase(cleanUrl);
    setDraftApiBase(cleanUrl);
    setDashboardKey(cleanKey);
    setDraftDashboardKey(cleanKey);
    setHealthResult(null);
    showNotice('success', cleanUrl ? `Đã chuyển kết nối tới ${cleanUrl}` : 'Đã chuyển về máy chủ hiện tại.');
  };

  const handleTestBackend = async () => {
    setTestingHealth(true);
    setHealthResult(null);
    const target = normalizeBaseUrl(draftApiBase);
    try {
      const start = performance.now();
      const res = await fetch(buildApiUrl(target, '/health'), {
        signal: AbortSignal.timeout(5000),
      });
      const ms = Math.round(performance.now() - start);
      const data = await parseJsonSafe<{
        botOnline?: boolean;
        connectedNodes?: number;
        totalNodes?: number;
        activeQueues?: number;
      }>(res);
      if (res.ok && data) {
        setHealthResult(
          `OK (${ms} ms) · Bot: ${data.botOnline ? 'Online' : 'Offline'} · NodeLink: ${data.connectedNodes ?? 0}/${data.totalNodes ?? 0} · ${data.activeQueues ?? 0} phòng`
        );
      } else {
        setHealthResult(`HTTP ${res.status}`);
      }
    } catch (err: any) {
      setHealthResult(`Không kết nối được: ${err?.message || 'Timeout / CORS'}`);
    } finally {
      setTestingHealth(false);
    }
  };

  const handlePlay = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedGuildId || !searchQuery.trim()) return;
    const existingQueue = queues.find((q) => q.guildId === selectedGuildId);
    if (!existingQueue && !selectedVoiceId) {
      showNotice('error', 'Chọn kênh thoại trước khi phát bài đầu tiên.');
      return;
    }

    setBusyAction('play');
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/music/play'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          guildId: selectedGuildId,
          query: searchQuery.trim(),
          voiceChannelId: selectedVoiceId || existingQueue?.voiceChannelId || undefined,
          textChannelId: selectedTextId || undefined,
        }),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        setSearchQuery('');
        showNotice('success', data.message || 'Đã thêm bài hát vào hàng chờ.');
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || 'Không thể phát nhạc.');
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleControl = async (guildId: string, action: string, value?: string | number | boolean) => {
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/control'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ guildId, action, value }),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        if (action !== 'volume') {
          showNotice('success', data.message || 'Đã thực hiện thao tác.');
        }
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || 'Thao tác thất bại.');
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    }
  };

  const handleDeployCommands = async () => {
    setBusyAction('deploy');
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/deploy-commands'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) showNotice('success', data.message || 'Đã đồng bộ slash commands.');
      else showNotice('error', data?.message || 'Không thể đồng bộ lệnh.');
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestartBot = async () => {
    setBusyAction('restart');
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/restart-bot'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        showNotice('success', 'Đã khởi động lại bot & kết nối NodeLink.');
        void fetchSnapshot();
        void fetchDiagnostics();
      } else {
        showNotice('error', data?.message || 'Không thể khởi động lại bot.');
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const copyText = (value: string, key: string) => {
    navigator.clipboard.writeText(value).catch(() => null);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1800);
  };

  const inviteUrl = config?.clientId
    ? `https://discord.com/api/oauth2/authorize?client_id=${config.clientId}&permissions=3233856&scope=bot%20applications.commands`
    : '';

  const activeTargetLabel = apiBase
    ? apiBase.replace(/^https?:\/\//, '')
    : isRenderHost()
      ? 'Render (máy chủ hiện tại)'
      : 'Máy chủ hiện tại';

  const envBadge = getEnvironmentBadge(apiBase);
  const selectedHasQueue = selectedGuildId ? queues.some((q) => q.guildId === selectedGuildId) : false;
  const connectedNodes = status?.connectedNodes ?? nodes.filter((n) => n.state === 'connected').length;
  const totalNodes = status?.totalNodes ?? nodes.length;

  return (
    <div className="min-h-screen bg-[#0d0f12] text-[#f1f3f5] font-sans">
      <header className="sticky top-0 z-30 h-16 bg-[#0d0f12] border-b border-[#252a33]">
        <div className="max-w-[1200px] mx-auto h-full px-6 flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('player')}
              className="text-base font-semibold tracking-tight text-[#f1f3f5] whitespace-nowrap cursor-pointer"
            >
              BaoMusic
            </button>
            {isRenderHost() && !apiBase ? (
              <span className="px-2 py-0.5 text-[11px] font-mono rounded border border-[#22c55e]/50 text-[#22c55e] bg-[#14171c] whitespace-nowrap">
                {envBadge.label}
              </span>
            ) : (
              <div
                role="group"
                aria-label="Chuyển môi trường backend"
                className="inline-flex items-center p-0.5 rounded border border-[#252a33] bg-[#14171c]"
              >
                <button
                  type="button"
                  onClick={() => handleSaveBackend('')}
                  className={`px-2 py-0.5 text-[11px] font-mono rounded-sm transition-colors whitespace-nowrap cursor-pointer ${
                    !apiBase ? 'bg-[#3b82f6]/20 text-[#93c5fd]' : 'text-[#9aa3b2] hover:text-[#f1f3f5]'
                  }`}
                >
                  DEV
                </button>
                <button
                  type="button"
                  onClick={() => handleSaveBackend(DEFAULT_RENDER_URL)}
                  className={`px-2 py-0.5 text-[11px] font-mono rounded-sm transition-colors whitespace-nowrap cursor-pointer ${
                    apiBase === DEFAULT_RENDER_URL
                      ? 'bg-[#f59e0b]/20 text-[#fbbf24]'
                      : 'text-[#9aa3b2] hover:text-[#f1f3f5]'
                  }`}
                >
                  Render
                </button>
              </div>
            )}
          </div>

          <nav className="flex items-center gap-6" aria-label="Điều hướng chính">
            {(
              [
                { id: 'player', label: 'Trình phát' },
                { id: 'settings', label: 'Cấu hình' },
                { id: 'deploy', label: 'Triển khai' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`h-16 px-1 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === item.id
                    ? 'border-[#3b82f6] text-[#f1f3f5]'
                    : 'border-transparent text-[#9aa3b2] hover:text-[#f1f3f5]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center shrink-0">
            {inviteUrl ? (
              <a
                href={inviteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-[#3b82f6] hover:bg-[#2563eb] text-white rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                Mời bot
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] text-[#f1f3f5] border border-[#252a33] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Cấu hình
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-[1200px] mx-auto px-6 py-8 space-y-8">
        {notice && (
          <div
            role="status"
            className={`fixed bottom-6 right-6 z-50 max-w-sm flex items-center gap-3 px-4 py-3 rounded-md border text-sm ${
              notice.type === 'success'
                ? 'bg-[#14171c] border-[#22c55e]/50 text-[#f1f3f5]'
                : 'bg-[#14171c] border-[#ef4444]/60 text-[#f1f3f5]'
            }`}
          >
            <span className="flex-1">{notice.message}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-[#9aa3b2] hover:text-[#f1f3f5] cursor-pointer"
              aria-label="Đóng thông báo"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {isAiStudioHost() && apiBase && (
          <div className="bg-[#14171c] border border-[#f59e0b]/50 rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <p className="text-sm text-[#f1f3f5]">
              Đang điều khiển backend từ xa <code className="font-mono text-xs">{apiBase}</code>.
            </p>
            <button
              type="button"
              onClick={() => handleSaveBackend('')}
              className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Chuyển về AI Studio
            </button>
          </div>
        )}

        {/* KPI summary */}
        <section className="bg-[#14171c] border border-[#252a33] rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#252a33]">
          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">Bot</div>
            <div className="text-base font-semibold text-[#f1f3f5] truncate">
              {status === null ? 'Đang tải...' : status.online ? `@${status.username}` : 'Offline'}
            </div>
            <div className="text-xs text-[#707a8a]">
              {syncMode === 'sse' ? 'Đồng bộ SSE' : syncMode === 'polling' ? 'Polling 4s' : 'Mất kết nối'}
            </div>
          </div>

          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">NodeLink (Lavalink v4)</div>
            <div
              className={`text-xl font-semibold font-mono tabular-nums ${
                connectedNodes > 0 ? 'text-[#22c55e]' : 'text-[#f59e0b]'
              }`}
            >
              {totalNodes > 0 ? `${connectedNodes}/${totalNodes}` : '0/0'}
            </div>
            <div className="text-xs text-[#707a8a]">
              {status?.online && status.latency >= 0 ? `Gateway ${status.latency} ms` : '—'}
            </div>
          </div>

          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">Máy chủ</div>
            <div className="text-xl font-semibold font-mono tabular-nums text-[#f1f3f5]">
              {status?.guildsCount ?? 0}
            </div>
            <div className="text-xs text-[#707a8a] truncate">{activeTargetLabel}</div>
          </div>

          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">Phòng đang hoạt động</div>
            <div className="text-xl font-semibold font-mono tabular-nums text-[#f1f3f5]">
              {queues.length}
            </div>
            <div className="text-xs text-[#707a8a] font-mono tabular-nums">
              {lastSyncAt ? `Cập nhật ${new Date(lastSyncAt).toLocaleTimeString('vi-VN')}` : '—'}
            </div>
          </div>
        </section>

        {/* === TAB 1: PLAYER === */}
        {activeTab === 'player' && (
          <div className="space-y-8">
            {totalNodes === 0 && status !== null && (
              <div className="bg-[#14171c] border border-[#f59e0b]/40 rounded-lg px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <p className="text-sm text-[#f1f3f5]">
                  Chưa cấu hình node NodeLink / Lavalink v4 (`NODELINK_NODES` hoặc `NODELINK_HOST`).
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('deploy')}
                  className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Xem hướng dẫn cấu hình
                </button>
              </div>
            )}

            <section className="bg-[#14171c] border border-[#252a33] rounded-lg p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Phát nhanh</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDeployCommands}
                    disabled={busyAction !== null || !config?.isConfigured}
                    className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-[#1a1e25] hover:bg-[#252a33] disabled:opacity-40 text-[#f1f3f5] border border-[#252a33] rounded-md transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'deploy' ? 'animate-spin' : ''}`} />
                    Đồng bộ lệnh
                  </button>
                  <button
                    type="button"
                    onClick={handleRestartBot}
                    disabled={busyAction !== null || !config?.isConfigured}
                    className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-[#1a1e25] hover:bg-[#252a33] disabled:opacity-40 text-[#f1f3f5] border border-[#252a33] rounded-md transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'restart' ? 'animate-spin' : ''}`} />
                    Khởi động lại bot
                  </button>
                </div>
              </div>

              <form onSubmit={handlePlay} className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <select
                    value={selectedGuildId}
                    onChange={(e) => {
                      setSelectedGuildId(e.target.value);
                      setSelectedVoiceId('');
                      setSelectedTextId('');
                    }}
                    className="h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5]"
                    aria-label="Chọn server Discord"
                  >
                    <option value="">Chọn server</option>
                    {guilds.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value={selectedVoiceId}
                    onChange={(e) => setSelectedVoiceId(e.target.value)}
                    disabled={!selectedGuild}
                    className="h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5] disabled:opacity-50"
                    aria-label="Chọn kênh thoại"
                  >
                    <option value="">
                      {selectedHasQueue ? 'Dùng kênh thoại hiện tại' : 'Chọn kênh thoại'}
                    </option>
                    {selectedGuild?.channels.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value={selectedTextId}
                    onChange={(e) => setSelectedTextId(e.target.value)}
                    disabled={!selectedGuild}
                    className="h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5] disabled:opacity-50"
                    aria-label="Chọn kênh thông báo"
                  >
                    <option value="">Kênh văn bản (tùy chọn)</option>
                    {selectedGuild?.textChannels.map((c) => (
                      <option key={c.id} value={c.id}>
                        #{c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Tên bài hát, link YouTube, SoundCloud hoặc Spotify..."
                    className="flex-1 h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5] placeholder:text-[#707a8a]"
                  />
                  <button
                    type="submit"
                    disabled={
                      busyAction === 'play' ||
                      !selectedGuildId ||
                      !searchQuery.trim() ||
                      (!selectedHasQueue && !selectedVoiceId)
                    }
                    className="h-10 px-6 bg-[#3b82f6] hover:bg-[#2563eb] disabled:opacity-40 text-white text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {busyAction === 'play' ? 'Đang tìm...' : 'Phát'}
                  </button>
                </div>
              </form>
            </section>

            {/* Active rooms */}
            <section className="space-y-4">
              <div className="flex items-baseline justify-between gap-4">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Phòng thoại</h2>
                <span className="text-xs text-[#9aa3b2] font-mono tabular-nums">
                  {queues.length} đang mở
                </span>
              </div>

              {queues.length === 0 ? (
                <div className="bg-[#14171c] border border-[#252a33] rounded-lg px-6 py-12 text-center space-y-2">
                  <p className="text-sm font-medium text-[#f1f3f5]">Chưa có phòng nào đang phát nhạc</p>
                  <p className="text-sm text-[#9aa3b2]">
                    Dùng mục Phát nhanh ở trên hoặc lệnh /play trong Discord.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {queues.map((room) => {
                    const track = room.currentTrack;
                    const pct =
                      track && track.duration > 0 && !track.isStream
                        ? Math.min(100, Math.max(0, (room.playbackDuration / track.duration) * 100))
                        : 0;
                    const upcoming = room.tracks.slice(1);

                    return (
                      <article
                        key={room.guildId}
                        className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden"
                      >
                        <div className="p-6 space-y-5">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-[#9aa3b2]">
                              <span className="font-medium text-[#f1f3f5]">{room.guildName}</span>
                              <span aria-hidden="true">·</span>
                              <span>{room.channelName || 'Kênh thoại'}</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {room.isPaused ? 'Tạm dừng' : room.isPlaying ? 'Đang phát' : 'Chờ'}
                              </span>
                              {room.nodeName && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono text-[#93c5fd]">
                                    {room.nodeName}
                                    {room.playerPing >= 0 ? ` · ${room.playerPing} ms` : ''}
                                  </span>
                                </>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-3">
                              <label className="inline-flex items-center gap-2 text-xs text-[#9aa3b2]">
                                <span>Bass</span>
                                <select
                                  value={room.bassBoostDb ?? 0}
                                  onChange={(e) =>
                                    handleControl(room.guildId, 'bassboost', Number(e.target.value))
                                  }
                                  className="h-8 bg-[#1a1e25] border border-[#252a33] rounded px-2 text-xs text-[#f1f3f5]"
                                >
                                  <option value={0}>Tắt</option>
                                  <option value={3}>+3 dB</option>
                                  <option value={6}>+6 dB</option>
                                </select>
                              </label>

                              <label className="inline-flex items-center gap-2 text-xs text-[#9aa3b2]">
                                <span>Lặp</span>
                                <select
                                  value={room.loopMode}
                                  onChange={(e) => handleControl(room.guildId, 'loop', e.target.value)}
                                  className="h-8 bg-[#1a1e25] border border-[#252a33] rounded px-2 text-xs text-[#f1f3f5]"
                                >
                                  <option value="off">Tắt</option>
                                  <option value="track">1 bài</option>
                                  <option value="queue">Hàng chờ</option>
                                </select>
                              </label>

                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, '247', !room.is247)}
                                className={`h-8 px-3 rounded text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                                  room.is247
                                    ? 'bg-[#3b82f6] border-[#3b82f6] text-white'
                                    : 'bg-[#1a1e25] border-[#252a33] text-[#9aa3b2] hover:text-[#f1f3f5]'
                                }`}
                              >
                                24/7: {room.is247 ? 'Bật' : 'Tắt'}
                              </button>
                            </div>
                          </div>

                          {track ? (
                            <div className="flex items-start gap-4">
                              <TrackThumb src={track.thumbnail} alt={track.title} />
                              <div className="flex-1 min-w-0 space-y-2">
                                <div className="space-y-1">
                                  <a
                                    href={track.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="block text-base font-semibold text-[#f1f3f5] hover:text-[#3b82f6] truncate transition-colors"
                                  >
                                    {track.title}
                                  </a>
                                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#9aa3b2]">
                                    {track.author && (
                                      <>
                                        <span>{track.author}</span>
                                        <span aria-hidden="true">·</span>
                                      </>
                                    )}
                                    <span>{track.requestedBy.username}</span>
                                    <span aria-hidden="true">·</span>
                                    <span className="uppercase">{track.source}</span>
                                  </div>
                                </div>

                                <div className="space-y-1">
                                  <div className="w-full h-1 bg-[#252a33] rounded-full overflow-hidden">
                                    <div
                                      className="h-full bg-[#3b82f6] transition-transform duration-300 origin-left"
                                      style={{ transform: `scaleX(${pct / 100})` }}
                                    />
                                  </div>
                                  <div className="flex justify-between text-xs font-mono tabular-nums text-[#707a8a]">
                                    <span>{formatClock(room.playbackDuration)}</span>
                                    <span>{track.durationString}</span>
                                  </div>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <p className="text-sm text-[#9aa3b2]">Hàng chờ đang trống.</p>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'previous')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] cursor-pointer"
                                aria-label="Bài trước"
                              >
                                <SkipBack className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  handleControl(room.guildId, room.isPaused ? 'resume' : 'pause')
                                }
                                className="h-9 px-4 inline-flex items-center gap-2 rounded-md bg-[#3b82f6] hover:bg-[#2563eb] text-white text-sm font-medium cursor-pointer"
                              >
                                {room.isPaused ? (
                                  <>
                                    <Play className="w-4 h-4" />
                                    Phát tiếp
                                  </>
                                ) : (
                                  <>
                                    <Pause className="w-4 h-4" />
                                    Tạm dừng
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'skip')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] cursor-pointer"
                                aria-label="Bỏ qua"
                              >
                                <SkipForward className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'shuffle')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] cursor-pointer"
                                aria-label="Trộn hàng chờ"
                              >
                                <Shuffle className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'stop')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#ef4444]/20 border border-[#252a33] text-[#ef4444] cursor-pointer"
                                aria-label="Dừng phát"
                              >
                                <Square className="w-4 h-4" />
                              </button>
                            </div>

                            <label className="flex items-center gap-3 text-xs text-[#9aa3b2]">
                              <Volume2 className="w-4 h-4" aria-hidden="true" />
                              <input
                                type="range"
                                min={0}
                                max={120}
                                value={room.volume}
                                onChange={(e) =>
                                  handleControl(room.guildId, 'volume', Number(e.target.value))
                                }
                                className="w-28 accent-[#3b82f6] cursor-pointer"
                              />
                              <span className="font-mono tabular-nums text-[#f1f3f5] w-10 text-right">
                                {room.volume}%
                              </span>
                            </label>
                          </div>
                        </div>

                        {upcoming.length > 0 && (
                          <div className="border-t border-[#252a33] px-6 py-4 space-y-2 bg-[#111419]">
                            <div className="text-xs text-[#9aa3b2]">
                              Tiếp theo ({upcoming.length} bài)
                            </div>
                            <ul className="divide-y divide-[#252a33]">
                              {upcoming.slice(0, 6).map((item, idx) => (
                                <li
                                  key={`${item.url}-${idx}`}
                                  className="py-2 flex items-center justify-between gap-4 text-sm"
                                >
                                  <div className="flex items-center gap-3 min-w-0">
                                    <span className="font-mono tabular-nums text-xs text-[#707a8a] w-5">
                                      {idx + 1}.
                                    </span>
                                    <span className="text-[#f1f3f5] truncate">{item.title}</span>
                                  </div>
                                  <span className="font-mono tabular-nums text-xs text-[#707a8a] shrink-0">
                                    {item.durationString}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* === TAB 2: SETTINGS === */}
        {activeTab === 'settings' && (
          <div className="space-y-8 max-w-3xl">
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Đồng bộ Backend</h2>
                <p className="text-sm text-[#9aa3b2]">
                  Chuyển giữa backend AI Studio nội bộ và server Render.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  value={draftApiBase}
                  onChange={(e) => setDraftApiBase(e.target.value)}
                  placeholder="Để trống = máy chủ hiện tại"
                  className="h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm font-mono text-[#f1f3f5] placeholder:text-[#707a8a]"
                />
                <input
                  type="password"
                  value={draftDashboardKey}
                  onChange={(e) => setDraftDashboardKey(e.target.value)}
                  placeholder="DASHBOARD_API_KEY (tùy chọn)"
                  className="h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm font-mono text-[#f1f3f5] placeholder:text-[#707a8a]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSaveBackend(draftApiBase, draftDashboardKey)}
                  className="px-4 py-2 text-sm font-medium bg-[#3b82f6] hover:bg-[#2563eb] text-white rounded-md cursor-pointer"
                >
                  Lưu kết nối
                </button>
                <button
                  type="button"
                  onClick={handleTestBackend}
                  disabled={testingHealth}
                  className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] rounded-md cursor-pointer"
                >
                  {testingHealth ? 'Đang kiểm tra...' : 'Kiểm tra /health'}
                </button>
                {healthResult && (
                  <span className="text-xs font-mono text-[#9aa3b2]">{healthResult}</span>
                )}
              </div>
            </section>

            {/* NodeLink Nodes Status */}
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33] flex items-center justify-between gap-4">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Danh sách NodeLink / Lavalink v4</h2>
                <button
                  type="button"
                  onClick={() => void fetchDiagnostics()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] rounded-md text-[#f1f3f5] cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Làm mới
                </button>
              </div>
              {nodes.length === 0 ? (
                <div className="px-6 py-8 text-sm text-[#9aa3b2]">
                  Chưa có node nào được cấu hình. Thiết lập biến <code className="font-mono text-[#f1f3f5]">NODELINK_NODES</code> hoặc <code className="font-mono text-[#f1f3f5]">NODELINK_HOST</code> trên server.
                </div>
              ) : (
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-[#252a33] text-xs text-[#9aa3b2]">
                    <tr>
                      <th className="px-6 py-3 font-medium">Node</th>
                      <th className="px-6 py-3 font-medium">Endpoint</th>
                      <th className="px-6 py-3 font-medium">Trạng thái</th>
                      <th className="px-6 py-3 font-medium">Players</th>
                      <th className="px-6 py-3 font-medium text-right">CPU / RAM</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#252a33]">
                    {nodes.map((node) => (
                      <tr key={node.name}>
                        <td className="px-6 py-3 font-medium text-[#f1f3f5]">{node.name}</td>
                        <td className="px-6 py-3 font-mono text-xs text-[#9aa3b2]">{node.url}</td>
                        <td
                          className={`px-6 py-3 font-mono text-xs ${
                            node.state === 'connected'
                              ? 'text-[#22c55e]'
                              : node.state === 'connecting'
                                ? 'text-[#f59e0b]'
                                : 'text-[#ef4444]'
                          }`}
                        >
                          {node.state}
                        </td>
                        <td className="px-6 py-3 font-mono text-xs text-[#f1f3f5]">
                          {node.playingPlayers}/{node.players}
                        </td>
                        <td className="px-6 py-3 font-mono text-xs text-[#9aa3b2] text-right">
                          {node.cpuLoad !== null ? `${node.cpuLoad}%` : '—'} /{' '}
                          {node.memoryUsedMb !== null ? `${node.memoryUsedMb} MB` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            {/* Runtime Diagnostics */}
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Chẩn đoán hệ thống</h2>
              </div>
              <dl className="divide-y divide-[#252a33] text-sm">
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Audio Engine</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics?.audioEngine || 'NodeLink / Lavalink v4 (Shoukaku)'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Nguồn tìm kiếm mặc định</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics?.searchSource || config?.searchSource || 'ytsearch'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Node.js / Môi trường</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics
                      ? `${diagnostics.nodeVersion} · ${diagnostics.environment?.runtimeHost || '—'}`
                      : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Discord Bot</dt>
                  <dd
                    className={`font-mono text-xs ${
                      diagnostics?.discord?.online ? 'text-[#22c55e]' : 'text-[#ef4444]'
                    }`}
                  >
                    {diagnostics?.discord
                      ? diagnostics.discord.online
                        ? `Online · ${diagnostics.discord.tag || diagnostics.discord.username} · ${diagnostics.discord.guildsCount} guild`
                        : 'Offline'
                      : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Secrets (chỉ trạng thái)</dt>
                  <dd className="font-mono text-xs text-right space-x-2">
                    {diagnostics?.secrets ? (
                      <>
                        <span className={diagnostics.secrets.BOT_TOKEN ? 'text-[#22c55e]' : 'text-[#ef4444]'}>
                          BOT_TOKEN:{diagnostics.secrets.BOT_TOKEN ? 'OK' : 'THIẾU'}
                        </span>
                        <span className={diagnostics.secrets.CLIENT_ID ? 'text-[#22c55e]' : 'text-[#ef4444]'}>
                          CLIENT_ID:{diagnostics.secrets.CLIENT_ID ? 'OK' : 'THIẾU'}
                        </span>
                        <span
                          className={
                            diagnostics.secrets.NODELINK_NODES ? 'text-[#22c55e]' : 'text-[#f59e0b]'
                          }
                        >
                          NODES:{diagnostics.secrets.NODELINK_NODES ? 'OK' : 'THIẾU'}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        )}

        {/* === TAB 3: DEPLOY === */}
        {activeTab === 'deploy' && (
          <div className="space-y-8 max-w-3xl">
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Triển khai Render Blueprint (Bot + NodeLink)</h2>
              </div>
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-[#252a33]">
                  {[
                    { k: 'Blueprint', v: 'render.yaml (tạo tự động 2 service: baomusic-nodelink + baomusic-discord-bot)' },
                    { k: 'NodeLink Docker', v: './nodelink/Dockerfile (ghcr.io/performanc/nodelink:latest)' },
                    { k: 'Bot Docker', v: './Dockerfile (không còn ffmpeg/yt-dlp)' },
                    { k: 'Health Check (Bot)', v: '/health' },
                    { k: 'URL công khai', v: DEFAULT_RENDER_URL },
                  ].map((row) => (
                    <tr key={row.k}>
                      <th className="px-6 py-3 font-medium text-[#9aa3b2] w-48">{row.k}</th>
                      <td className="px-6 py-3 font-mono text-xs text-[#f1f3f5]">{row.v}</td>
                      <td className="px-6 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => copyText(row.v, row.k)}
                          className="inline-flex items-center gap-1 text-xs text-[#9aa3b2] hover:text-[#f1f3f5] cursor-pointer"
                        >
                          {copiedKey === row.k ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-[#22c55e]" />
                              Đã chép
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              Chép
                            </>
                          )}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33] flex items-center justify-between">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Mẫu NODELINK_NODES (nhiều node)</h2>
                <button
                  type="button"
                  onClick={() => copyText(EXAMPLE_NODES_JSON.replace(/\s+/g, ' '), 'nodes_json')}
                  className="inline-flex items-center gap-1 text-xs text-[#9aa3b2] hover:text-[#f1f3f5] cursor-pointer"
                >
                  {copiedKey === 'nodes_json' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#22c55e]" />
                      Đã chép
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Chép 1 dòng
                    </>
                  )}
                </button>
              </div>
              <pre className="p-5 text-xs font-mono text-[#f1f3f5] overflow-x-auto bg-[#111419]">
                {EXAMPLE_NODES_JSON}
              </pre>
            </section>

            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Biến môi trường</h2>
              </div>
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-[#252a33]">
                  {[
                    { name: 'BOT_TOKEN', desc: 'Token Discord Bot (bắt buộc)' },
                    { name: 'CLIENT_ID', desc: 'Application ID của bot (bắt buộc)' },
                    { name: 'NODELINK_NODES', desc: 'Mảng JSON danh sách node NodeLink / Lavalink v4 (alias: LAVALINK_NODES)' },
                    { name: 'NODELINK_HOST', desc: 'Host đơn lẻ nếu không dùng NODELINK_NODES (alias: LAVALINK_HOST)' },
                    { name: 'NODELINK_PORT', desc: 'Cổng node đơn lẻ (443 cho TLS, 2333 cho WS)' },
                    { name: 'NODELINK_PASSWORD', desc: 'Mật khẩu node đơn lẻ (alias: LAVALINK_PASSWORD)' },
                    { name: 'NODELINK_SECURE', desc: 'true nếu dùng wss:// / https:// (mặc định false)' },
                    { name: 'NODELINK_SEARCH_SOURCE', desc: 'ytsearch (mặc định), ytmsearch, scsearch, spsearch' },
                    { name: 'DASHBOARD_URL', desc: 'URL trả về cho lệnh /dashboard' },
                    { name: 'DASHBOARD_API_KEY', desc: 'Khóa bảo vệ các API điều khiển (tùy chọn)' },
                    { name: 'SPOTIFY_CLIENT_ID', desc: 'Fallback metadata Spotify nếu NodeLink không hỗ trợ trực tiếp' },
                    { name: 'SPOTIFY_CLIENT_SECRET', desc: 'Fallback metadata Spotify nếu NodeLink không hỗ trợ trực tiếp' },
                  ].map((env) => (
                    <tr key={env.name}>
                      <td className="px-6 py-3 font-mono text-xs text-[#f1f3f5] whitespace-nowrap">
                        {env.name}
                      </td>
                      <td className="px-6 py-3 text-xs text-[#9aa3b2]">{env.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
