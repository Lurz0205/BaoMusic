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
  Trash2,
  Upload,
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
import { BotStatus, QueueState } from './types';

type TabKey = 'player' | 'settings' | 'deploy';
type SyncMode = 'sse' | 'polling' | 'offline';

interface ConfigInfo {
  isConfigured: boolean;
  hasCookies: boolean;
  clientId: string;
  cookiePath: string;
  tokenSet: boolean;
  dashboardUrl?: string;
  keyProtected?: boolean;
}

interface GuildInfo {
  id: string;
  name: string;
  channels: Array<{ id: string; name: string }>;
  textChannels: Array<{ id: string; name: string }>;
}

interface CookieFileInfo {
  path: string;
  exists: boolean;
  sizeBytes: number;
  validBasic: boolean;
  lastUpdated: string | null;
}

interface CookieInfo {
  exists: boolean;
  source?: 'base64' | 'file' | 'none';
  lastUpdated: string | null;
  path?: string;
  hasBase64?: boolean;
  cookieFile?: CookieFileInfo;
  priority?: string;
}

interface LastVoiceEvent {
  timestamp: string;
  guildName: string;
  status: string;
  closeCode: number | null;
  label: string | null;
  detail: string | null;
}

interface RuntimeDiagnostics {
  environment?: {
    nodeEnv: string;
    runtimeHost: 'ai-studio' | 'render' | 'local';
  };
  nodeVersion: string;
  jsRuntime?: string;
  ytDlpPath: string | null;
  ytDlpVersion: string;
  ffmpegPath: string | null;
  ffmpegVersion: string;
  dave: { loaded: boolean; version: string | null; protocolVersion: number | null };
  voice?: {
    discordJsVersion: string | null;
    voiceLibVersion: string | null;
    dave: { loaded: boolean; version: string | null; protocolVersion: number | null };
  };
  secrets?: {
    BOT_TOKEN: boolean;
    CLIENT_ID: boolean;
    YTDLP_COOKIES_BASE64: boolean;
    DASHBOARD_API_KEY: boolean;
    SPOTIFY_CLIENT_ID: boolean;
    SPOTIFY_CLIENT_SECRET: boolean;
    YTDLP_PROXY: boolean;
  };
  cookieFile?: CookieFileInfo;
  cookiePriority?: string;
  cookiesSource: 'base64' | 'file' | 'none';
  proxyConfigured: boolean;
  discord?: {
    online: boolean;
    username: string | null;
    tag: string | null;
    guildsCount: number;
    latency: number;
    lastVoiceEvent: LastVoiceEvent | null;
  };
}

interface StateSnapshot {
  timestamp?: number;
  status?: BotStatus;
  queues?: QueueState[];
  config?: ConfigInfo;
  guilds?: GuildInfo[];
}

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

  // Shared backend target so Render & AI Studio dashboards sync to one bot instance
  const [apiBase, setApiBase] = useState<string>(() => loadStoredBackendUrl());
  const [draftApiBase, setDraftApiBase] = useState<string>(() => loadStoredBackendUrl());
  const [dashboardKey, setDashboardKey] = useState<string>(() => loadStoredDashboardKey());
  const [draftDashboardKey, setDraftDashboardKey] = useState<string>(() => loadStoredDashboardKey());
  const [syncMode, setSyncMode] = useState<SyncMode>('polling');
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);

  // Live bot state
  const [status, setStatus] = useState<BotStatus | null>(null);
  const [queues, setQueues] = useState<QueueState[]>([]);
  const [config, setConfig] = useState<ConfigInfo | null>(null);
  const [guilds, setGuilds] = useState<GuildInfo[]>([]);
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnostics | null>(null);
  const [cookieInfo, setCookieInfo] = useState<CookieInfo | null>(null);
  const [ytDlpVersion, setYtDlpVersion] = useState<string>('—');

  // Quick play form state
  const [selectedGuildId, setSelectedGuildId] = useState('');
  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [selectedTextId, setSelectedTextId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Action states
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [uploadingCookie, setUploadingCookie] = useState(false);
  const [cookieTextDraft, setCookieTextDraft] = useState('');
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

      // Fallback for older backends that do not expose /api/state yet
      const [statusRes, queuesRes, configRes, guildsRes] = await Promise.all([
        fetch(buildApiUrl(apiBase, '/api/status')),
        fetch(buildApiUrl(apiBase, '/api/queues')),
        fetch(buildApiUrl(apiBase, '/api/config')),
        fetch(buildApiUrl(apiBase, '/api/guilds')),
      ]);

      const next: StateSnapshot = {};
      if (statusRes.ok) next.status = (await parseJsonSafe<BotStatus>(statusRes)) || undefined;
      if (queuesRes.ok) next.queues = (await parseJsonSafe<QueueState[]>(queuesRes)) || undefined;
      if (configRes.ok) next.config = (await parseJsonSafe<ConfigInfo>(configRes)) || undefined;
      if (guildsRes.ok) next.guilds = (await parseJsonSafe<GuildInfo[]>(guildsRes)) || undefined;

      if (next.status || next.config || next.queues) {
        applySnapshot(next);
        return true;
      }
      setSyncMode('offline');
      return false;
    } catch {
      setSyncMode('offline');
      return false;
    }
  }, [apiBase, applySnapshot, dashboardKey]);

  const fetchSettingsMeta = useCallback(async () => {
    try {
      const [cookieRes, verRes, diagRes] = await Promise.all([
        fetch(buildApiUrl(apiBase, '/api/settings/cookies')),
        fetch(buildApiUrl(apiBase, '/api/settings/ytdlp-version')),
        fetch(buildApiUrl(apiBase, '/api/diagnostics')),
      ]);
      if (cookieRes.ok) {
        const data = await parseJsonSafe<CookieInfo>(cookieRes);
        if (data) setCookieInfo(data);
      }
      if (verRes.ok) {
        const data = await parseJsonSafe<{ version?: string }>(verRes);
        if (data?.version) setYtDlpVersion(data.version);
      }
      if (diagRes.ok) {
        const data = await parseJsonSafe<RuntimeDiagnostics>(diagRes);
        if (data) setDiagnostics(data);
      } else {
        setDiagnostics(null);
      }
    } catch {
      setDiagnostics(null);
    }
  }, [apiBase]);

  // Reset cached guild selection when switching backend target
  useEffect(() => {
    setSelectedGuildId('');
    setSelectedVoiceId('');
    setSelectedTextId('');
    setDiagnostics(null);
    setCookieInfo(null);
  }, [apiBase]);

  // Real-time two-way SSE sync + clean polling fallback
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
    void fetchSettingsMeta();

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
      void fetchSettingsMeta();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Safety refresh every 20s even when SSE is healthy (keeps settings fresh)
    const metaTimer = window.setInterval(() => {
      void fetchSettingsMeta();
    }, 20_000);

    // Lightweight local elapsed-time tick for smooth playback clock
    const clockTimer = window.setInterval(() => {
      setQueues((prev) =>
        prev.map((q) => {
          if (q.isPlaying && !q.isPaused && q.currentTrack) {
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
  }, [apiBase, applySnapshot, fetchSettingsMeta, fetchSnapshot]);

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
      const data = await parseJsonSafe<{ botOnline?: boolean; daveLoaded?: boolean; activeQueues?: number }>(res);
      if (res.ok && data) {
        setHealthResult(
          `OK (${ms} ms) · Bot: ${data.botOnline ? 'Online' : 'Offline'} · DAVE: ${data.daveLoaded ? 'OK' : 'Thiếu'} · ${data.activeQueues ?? 0} phòng`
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
        showNotice('success', 'Đã khởi động lại kết nối Discord.');
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || 'Không thể khởi động lại bot.');
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateYtDlp = async () => {
    setBusyAction('ytdlp');
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/settings/update-ytdlp'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string; version?: string }>(res);
      if (res.ok && data?.success) {
        if (data.version) setYtDlpVersion(data.version);
        showNotice('success', data.message || 'Đã cập nhật yt-dlp.');
        void fetchSettingsMeta();
      } else {
        showNotice('error', data?.message || 'Lỗi cập nhật yt-dlp.');
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCookieUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadingCookie(true);
    const formData = new FormData();
    formData.append('cookieFile', file);

    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/settings/cookies'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey),
        body: formData,
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        showNotice('success', data.message || 'Đã cập nhật cookies.txt.');
        void fetchSettingsMeta();
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || `Tải file cookies thất bại (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      const target = apiBase || 'máy chủ hiện tại';
      const detail = err?.message || 'Lỗi mạng/CORS';
      const hint = apiBase ? ' (thử chuyển Đồng bộ Backend về Máy chủ hiện tại).' : '';
      showNotice('error', `Không gửi được cookies tới ${target}: ${detail}${hint}`);
    } finally {
      setUploadingCookie(false);
      e.target.value = '';
    }
  };

  const handleSaveCookieText = async () => {
    if (!cookieTextDraft.trim()) return;
    setUploadingCookie(true);
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/cookie'), {
        method: 'POST',
        headers: createAuthHeaders(dashboardKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ cookieText: cookieTextDraft }),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        setCookieTextDraft('');
        showNotice('success', data.message || 'Đã lưu cookies.txt.');
        void fetchSettingsMeta();
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || `Không thể lưu nội dung cookie (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      const target = apiBase || 'máy chủ hiện tại';
      const detail = err?.message || 'Lỗi mạng/CORS';
      const hint = apiBase ? ' (thử chuyển Đồng bộ Backend về Máy chủ hiện tại).' : '';
      showNotice('error', `Không gửi được cookies tới ${target}: ${detail}${hint}`);
    } finally {
      setUploadingCookie(false);
    }
  };

  const handleDeleteCookieFile = async () => {
    setUploadingCookie(true);
    try {
      const res = await fetch(buildApiUrl(apiBase, '/api/settings/cookies'), {
        method: 'DELETE',
        headers: createAuthHeaders(dashboardKey),
      });
      const data = await parseJsonSafe<{ success?: boolean; message?: string }>(res);
      if (res.ok && data?.success) {
        showNotice('success', data.message || 'Đã xóa cookies/cookie.txt.');
        void fetchSettingsMeta();
        void fetchSnapshot();
      } else {
        showNotice('error', data?.message || `Không xóa được file cookie (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      showNotice('error', `Lỗi kết nối: ${err?.message || err}`);
    } finally {
      setUploadingCookie(false);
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

  return (
    <div className="min-h-screen bg-[#0d0f12] text-[#f1f3f5] font-sans">
      {/* Top Bar: strict 3-zone contract */}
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
                    !apiBase
                      ? 'bg-[#3b82f6]/20 text-[#93c5fd]'
                      : 'text-[#9aa3b2] hover:text-[#f1f3f5]'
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
                Kết nối backend
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-[1200px] mx-auto px-6 py-8 space-y-8">
        {/* Toast feedback (flat, hairline, no thick left bar) */}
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

        {/* Warn explicitly if AI Studio preview is still pointed at remote Render */}
        {isAiStudioHost() && apiBase && (
          <div className="bg-[#14171c] border border-[#f59e0b]/50 rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <p className="text-sm text-[#f1f3f5]">
              Đang điều khiển backend từ xa <code className="font-mono text-xs">{apiBase}</code> thay vì container AI Studio nội bộ.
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

        {/* Primary KPI summary row: flat hairline dividers, unboxed metadata */}
        <section className="bg-[#14171c] border border-[#252a33] rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#252a33]">
          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">Bot</div>
            <div className="text-base font-semibold text-[#f1f3f5] truncate">
              {status === null ? 'Đang tải...' : status.online ? `@${status.username}` : 'Offline'}
            </div>
            <div className="text-xs text-[#707a8a]">
              {syncMode === 'sse'
                ? 'Đồng bộ SSE'
                : syncMode === 'polling'
                  ? 'Polling 4s'
                  : 'Mất kết nối'}
            </div>
          </div>

          <div className="p-5 space-y-1">
            <div className="text-xs text-[#9aa3b2]">Độ trễ Gateway</div>
            <div className="text-xl font-semibold font-mono tabular-nums text-[#f1f3f5]">
              {status?.online && status.latency >= 0 ? `${status.latency} ms` : '—'}
            </div>
            <div className="text-xs text-[#707a8a]">
              DAVE: {status?.daveLoaded ? 'Đã tải' : status === null ? '—' : 'Thiếu'}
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

        {/* === TAB 1: PLAYER & QUEUES === */}
        {activeTab === 'player' && (
          <div className="space-y-8">
            {/* Offline warning when configured */}
            {config?.isConfigured && status && !status.online && (
              <div className="bg-[#14171c] border border-[#ef4444]/40 rounded-lg px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <p className="text-sm text-[#f1f3f5]">
                  Backend đã có cấu hình nhưng bot chưa online trên Discord.
                </p>
                <button
                  type="button"
                  onClick={handleRestartBot}
                  disabled={busyAction === 'restart'}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-[#ef4444] hover:bg-[#dc2626] disabled:opacity-50 text-white rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 ${busyAction === 'restart' ? 'animate-spin' : ''}`} />
                  Kết nối lại
                </button>
              </div>
            )}

            {/* Quick Play & Bot Actions */}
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

            {/* Active Voice Rooms */}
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
                      track && track.duration > 0
                        ? Math.min(100, Math.max(0, (room.playbackDuration / track.duration) * 100))
                        : 0;
                    const upcoming = room.tracks.slice(1);

                    return (
                      <article
                        key={room.guildId}
                        className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden"
                      >
                        <div className="p-6 space-y-5">
                          {/* Room meta row (zero pills) */}
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-[#9aa3b2]">
                              <span className="font-medium text-[#f1f3f5]">{room.guildName}</span>
                              <span aria-hidden="true">·</span>
                              <span>{room.channelName || 'Kênh thoại'}</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {room.isPaused ? 'Tạm dừng' : room.isPlaying ? 'Đang phát' : 'Chờ'}
                              </span>
                              {room.audioMode && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span
                                    className={`font-mono ${
                                      room.audioMode === 'passthrough-opus'
                                        ? 'text-[#22c55e]'
                                        : 'text-[#93c5fd]'
                                    }`}
                                  >
                                    {room.audioMode === 'passthrough-opus'
                                      ? 'Opus Gốc (Sạch nhất)'
                                      : room.audioMode === 'ffmpeg-libopus'
                                        ? 'FFmpeg Re-encode (libopus)'
                                        : 'FFmpeg Raw PCM'}
                                  </span>
                                </>
                              )}
                              {room.audioMeta && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono text-[#707a8a]">
                                    {room.audioMeta.formatId} · {room.audioMeta.acodec}
                                    {room.audioMeta.asr ? ` · ${Math.round(room.audioMeta.asr / 1000)}kHz` : ''}
                                    {room.channelBitrateKbps ? ` · ch ${room.channelBitrateKbps}kbps` : ''}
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

                              <button
                                type="button"
                                onClick={() =>
                                  handleControl(room.guildId, 'normalize', !room.normalize)
                                }
                                className={`h-8 px-3 rounded text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                                  room.normalize
                                    ? 'bg-[#3b82f6] border-[#3b82f6] text-white'
                                    : 'bg-[#1a1e25] border-[#252a33] text-[#9aa3b2] hover:text-[#f1f3f5]'
                                }`}
                              >
                                Chuẩn hóa: {room.normalize ? 'Bật' : 'Tắt'}
                              </button>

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

                          {/* Current track */}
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
                                    <span>{track.requestedBy.username}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{track.source}</span>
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

                          {/* Transport controls */}
                          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'previous')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] cursor-pointer"
                                title="Bài trước"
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
                                    Tiếp tục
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
                                title="Bỏ qua"
                                aria-label="Bỏ qua"
                              >
                                <SkipForward className="w-4 h-4" />
                              </button>

                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'shuffle')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] cursor-pointer"
                                title="Xáo trộn hàng chờ"
                                aria-label="Xáo trộn hàng chờ"
                              >
                                <Shuffle className="w-4 h-4" />
                              </button>

                              <button
                                type="button"
                                onClick={() => handleControl(room.guildId, 'stop')}
                                className="h-9 w-9 inline-flex items-center justify-center rounded-md bg-[#1a1e25] hover:bg-[#ef4444]/20 border border-[#252a33] text-[#ef4444] cursor-pointer"
                                title="Dừng và xóa hàng chờ"
                                aria-label="Dừng và xóa hàng chờ"
                              >
                                <Square className="w-4 h-4" />
                              </button>
                            </div>

                            <div className="flex flex-col items-end gap-1">
                              <div className="flex items-center gap-3">
                                <Volume2 className="w-4 h-4 text-[#9aa3b2]" aria-hidden="true" />
                                <input
                                  type="range"
                                  min={0}
                                  max={120}
                                  value={room.volume}
                                  onChange={(e) =>
                                    handleControl(room.guildId, 'volume', Number(e.target.value))
                                  }
                                  className="w-28 accent-[#3b82f6] cursor-pointer"
                                  aria-label="Âm lượng"
                                />
                                <span
                                  className={`w-11 text-right text-xs font-mono tabular-nums ${
                                    room.volume > 100 ? 'text-[#f59e0b]' : 'text-[#9aa3b2]'
                                  }`}
                                >
                                  {room.volume}%
                                </span>
                              </div>
                              {(room.volume !== 100 || (room.bassBoostDb ?? 0) > 0 || room.normalize) && (
                                <span className="text-[11px] text-[#707a8a]">
                                  {room.volume > 100
                                    ? 'Qua alimiter chống vỡ tiếng · khuyến nghị 80–100%'
                                    : 'Đổi filter/volume chuyển sang FFmpeg Re-encode từ bài sau'}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Upcoming queue table separated by hairline */}
                        {upcoming.length > 0 && (
                          <div className="border-t border-[#252a33]">
                            <div className="px-6 py-2.5 flex items-center justify-between text-xs text-[#707a8a]">
                              <span>Tiếp theo</span>
                              <span className="font-mono tabular-nums">{upcoming.length} bài</span>
                            </div>
                            <ul className="divide-y divide-[#252a33]">
                              {upcoming.slice(0, 8).map((item, idx) => (
                                <li
                                  key={`${item.url}-${idx}`}
                                  className="px-6 py-2.5 flex items-center gap-4 text-sm"
                                >
                                  <span className="w-6 text-xs font-mono tabular-nums text-[#707a8a]">
                                    {idx + 1}
                                  </span>
                                  <span className="flex-1 min-w-0 truncate text-[#f1f3f5]">
                                    {item.title}
                                  </span>
                                  <span className="text-xs text-[#707a8a] hidden sm:inline truncate max-w-[160px]">
                                    {item.requestedBy.username}
                                  </span>
                                  <span className="text-xs font-mono tabular-nums text-[#9aa3b2] shrink-0">
                                    {item.durationString}
                                  </span>
                                </li>
                              ))}
                              {upcoming.length > 8 && (
                                <li className="px-6 py-2.5 text-xs text-[#707a8a]">
                                  +{upcoming.length - 8} bài khác trong hàng chờ
                                </li>
                              )}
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

        {/* === TAB 2: SETTINGS & SYNC === */}
        {activeTab === 'settings' && (
          <div className="space-y-8 max-w-3xl">
            {/* Two-dashboard backend sync */}
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg p-6 space-y-5">
              <div className="space-y-1">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Đồng bộ Backend</h2>
                <p className="text-sm text-[#9aa3b2]">
                  Mở cùng lúc Render và AI Studio bằng cách trỏ cả hai về chung một backend bot (SSE đồng bộ tức thì, tránh 2 bot tranh nhau Gateway Discord).
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handleSaveBackend('')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                    !apiBase
                      ? 'bg-[#3b82f6] border-[#3b82f6] text-white'
                      : 'bg-[#1a1e25] border-[#252a33] text-[#9aa3b2] hover:text-[#f1f3f5]'
                  }`}
                >
                  Máy chủ hiện tại
                </button>
                <button
                  type="button"
                  onClick={() => handleSaveBackend(DEFAULT_RENDER_URL)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                    apiBase === DEFAULT_RENDER_URL
                      ? 'bg-[#3b82f6] border-[#3b82f6] text-white'
                      : 'bg-[#1a1e25] border-[#252a33] text-[#9aa3b2] hover:text-[#f1f3f5]'
                  }`}
                >
                  Render ({DEFAULT_RENDER_URL.replace(/^https?:\/\//, '')})
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-xs text-[#9aa3b2]">URL Backend tùy chỉnh</span>
                  <input
                    type="url"
                    value={draftApiBase}
                    onChange={(e) => setDraftApiBase(e.target.value)}
                    placeholder={DEFAULT_RENDER_URL}
                    className="w-full h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5] placeholder:text-[#707a8a]"
                  />
                </label>

                <label className="space-y-1.5 block">
                  <span className="text-xs text-[#9aa3b2]">DASHBOARD_API_KEY (nếu bật)</span>
                  <input
                    type="password"
                    value={draftDashboardKey}
                    onChange={(e) => setDraftDashboardKey(e.target.value)}
                    placeholder="Để trống nếu không đặt"
                    className="w-full h-10 bg-[#1a1e25] border border-[#252a33] rounded-md px-3 text-sm text-[#f1f3f5] placeholder:text-[#707a8a]"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => handleSaveBackend(draftApiBase, draftDashboardKey)}
                  className="px-4 py-2 text-sm font-medium bg-[#3b82f6] hover:bg-[#2563eb] text-white rounded-md transition-colors cursor-pointer"
                >
                  Lưu kết nối
                </button>
                <button
                  type="button"
                  onClick={handleTestBackend}
                  disabled={testingHealth}
                  className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] border border-[#252a33] text-[#f1f3f5] rounded-md transition-colors cursor-pointer"
                >
                  {testingHealth ? 'Đang kiểm tra...' : 'Kiểm tra /health'}
                </button>
                {healthResult && (
                  <span className="text-xs font-mono tabular-nums text-[#9aa3b2]">{healthResult}</span>
                )}
              </div>
            </section>

            {/* Live 2026 runtime diagnostics */}
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 flex items-center justify-between gap-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Chẩn đoán hệ thống</h2>
                <button
                  type="button"
                  onClick={handleUpdateYtDlp}
                  disabled={busyAction === 'ytdlp'}
                  className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-[#1a1e25] hover:bg-[#252a33] disabled:opacity-50 border border-[#252a33] text-[#f1f3f5] rounded-md transition-colors whitespace-nowrap cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'ytdlp' ? 'animate-spin' : ''}`} />
                  {busyAction === 'ytdlp' ? 'Đang cập nhật...' : 'Cập nhật yt-dlp'}
                </button>
              </div>

              <dl className="divide-y divide-[#252a33] text-sm">
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Môi trường</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics?.environment
                      ? `${diagnostics.environment.nodeEnv} (${diagnostics.environment.runtimeHost})`
                      : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Node.js / JS runtime</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5] truncate max-w-[380px]">
                    {diagnostics?.nodeVersion || '—'}
                    {diagnostics?.jsRuntime ? ` · ${diagnostics.jsRuntime}` : ''}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">yt-dlp</dt>
                  <dd className="font-mono tabular-nums text-xs text-[#f1f3f5]">
                    {diagnostics?.ytDlpVersion || ytDlpVersion}
                    {diagnostics?.ytDlpPath ? ` (${diagnostics.ytDlpPath})` : ''}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">ffmpeg</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5] truncate max-w-[380px]">
                    {diagnostics?.ffmpegVersion || '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">discord.js / @discordjs/voice</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics?.voice
                      ? `${diagnostics.voice.discordJsVersion || '?'} / ${diagnostics.voice.voiceLibVersion || '?'}`
                      : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">DAVE E2EE (@snazzah/davey)</dt>
                  <dd
                    className={`font-mono text-xs ${
                      diagnostics?.dave?.loaded
                        ? 'text-[#22c55e]'
                        : diagnostics
                          ? 'text-[#ef4444]'
                          : 'text-[#9aa3b2]'
                    }`}
                  >
                    {diagnostics?.dave?.loaded
                      ? `v${diagnostics.dave.version || '?'} (protocol v${diagnostics.dave.protocolVersion ?? '?'})`
                      : diagnostics
                        ? 'Chưa tải (lỗi 4017)'
                        : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Discord Gateway</dt>
                  <dd
                    className={`font-mono text-xs ${
                      diagnostics?.discord?.online ? 'text-[#22c55e]' : 'text-[#9aa3b2]'
                    }`}
                  >
                    {diagnostics?.discord
                      ? diagnostics.discord.online
                        ? `Online · ${diagnostics.discord.tag || diagnostics.discord.username || '?'} · ${diagnostics.discord.guildsCount} guild`
                        : 'Offline'
                      : '—'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Sự kiện Voice gần nhất</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5] text-right truncate max-w-[380px]">
                    {diagnostics?.discord?.lastVoiceEvent
                      ? `${diagnostics.discord.lastVoiceEvent.status}${
                          diagnostics.discord.lastVoiceEvent.closeCode !== null
                            ? ` (code ${diagnostics.discord.lastVoiceEvent.closeCode} ${diagnostics.discord.lastVoiceEvent.label || ''})`
                            : ''
                        } · ${diagnostics.discord.lastVoiceEvent.guildName}`
                      : 'Chưa có phiên thoại nào'}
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
                        <span className={diagnostics.secrets.YTDLP_COOKIES_BASE64 ? 'text-[#22c55e]' : 'text-[#9aa3b2]'}>
                          COOKIES_B64:{diagnostics.secrets.YTDLP_COOKIES_BASE64 ? 'OK' : 'Không'}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Nguồn cookies đang dùng</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics?.cookiesSource || cookieInfo?.source || 'none'}
                  </dd>
                </div>
                <div className="px-6 py-3 flex items-center justify-between gap-4">
                  <dt className="text-[#9aa3b2]">Proxy yt-dlp</dt>
                  <dd className="font-mono text-xs text-[#f1f3f5]">
                    {diagnostics ? (diagnostics.proxyConfigured ? 'Đã bật' : 'Không') : '—'}
                  </dd>
                </div>
              </dl>
            </section>

            {/* Cookies management */}
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg p-6 space-y-5">
              <div className="flex flex-wrap items-baseline justify-between gap-4">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Cookies YouTube</h2>
                <span className="text-xs text-[#9aa3b2] font-mono tabular-nums">
                  {cookieInfo?.exists
                    ? `Đang dùng: ${cookieInfo.source || 'file'}${
                        cookieInfo.lastUpdated
                          ? ` · ${new Date(cookieInfo.lastUpdated).toLocaleString('vi-VN')}`
                          : ''
                      }`
                    : 'Chưa có cookies'}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 bg-[#1a1e25] border border-[#252a33] rounded-md px-4 py-3 text-xs">
                <div className="text-[#9aa3b2] space-y-0.5">
                  <div>
                    File tạm <code className="font-mono text-[#f1f3f5]">{cookieInfo?.cookieFile?.path || 'cookies/cookie.txt'}</code>:{' '}
                    {cookieInfo?.cookieFile?.exists ? (
                      <span className="font-mono text-[#f1f3f5]">
                        Có ({cookieInfo.cookieFile.sizeBytes} bytes ·{' '}
                        {cookieInfo.cookieFile.validBasic ? 'đúng định dạng Netscape' : 'cần kiểm tra định dạng'})
                      </span>
                    ) : (
                      <span className="font-mono text-[#707a8a]">Không có</span>
                    )}
                  </div>
                  <div className="text-[#707a8a]">
                    Ưu tiên: file cookies/cookie.txt nếu mới hơn lúc khởi động, ngược lại dùng YTDLP_COOKIES_BASE64.
                  </div>
                </div>
                {cookieInfo?.cookieFile?.exists && (
                  <button
                    type="button"
                    onClick={handleDeleteCookieFile}
                    disabled={uploadingCookie}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-[#ef4444]/50 text-[#ef4444] hover:bg-[#ef4444]/10 disabled:opacity-40 whitespace-nowrap cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Xóa file tạm
                  </button>
                )}
              </div>

              <label className="block border border-dashed border-[#252a33] hover:border-[#3b82f6] bg-[#1a1e25] rounded-md px-5 py-6 text-center cursor-pointer transition-colors">
                <input
                  type="file"
                  accept=".txt"
                  onChange={handleCookieUpload}
                  disabled={uploadingCookie}
                  className="sr-only"
                />
                <div className="inline-flex items-center gap-2 text-sm text-[#f1f3f5]">
                  <Upload className="w-4 h-4 text-[#9aa3b2]" aria-hidden="true" />
                  <span>{uploadingCookie ? 'Đang tải lên...' : 'Chọn file cookies.txt (Netscape)'}</span>
                </div>
                <p className="mt-1.5 text-xs text-[#707a8a]">
                  Đích tải lên: {activeTargetLabel}
                </p>
              </label>

              <div className="space-y-2">
                <textarea
                  value={cookieTextDraft}
                  onChange={(e) => setCookieTextDraft(e.target.value)}
                  rows={4}
                  placeholder="Hoặc dán trực tiếp nội dung cookies.txt tại đây..."
                  className="w-full bg-[#1a1e25] border border-[#252a33] rounded-md p-3 text-xs font-mono text-[#f1f3f5] placeholder:text-[#707a8a]"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleSaveCookieText}
                    disabled={uploadingCookie || !cookieTextDraft.trim()}
                    className="px-4 py-2 text-sm font-medium bg-[#1a1e25] hover:bg-[#252a33] disabled:opacity-40 border border-[#252a33] text-[#f1f3f5] rounded-md transition-colors cursor-pointer"
                  >
                    Lưu nội dung cookie
                  </button>
                </div>
              </div>

              <ol className="list-decimal list-inside space-y-1.5 text-sm text-[#9aa3b2] pt-3 border-t border-[#252a33]">
                <li>Mở cửa sổ ẩn danh mới và đăng nhập bằng tài khoản Google phụ.</li>
                <li>Truy cập youtube.com/robots.txt trong cùng tab đó.</li>
                <li>Xuất file cookies.txt và đóng ngay cửa sổ ẩn danh.</li>
                <li>Trên Render nên mã hóa bằng <code className="font-mono text-xs text-[#f1f3f5]">base64 -w 0 cookies/cookie.txt</code> rồi đặt vào <code className="font-mono text-xs text-[#f1f3f5]">YTDLP_COOKIES_BASE64</code>.</li>
              </ol>
            </section>
          </div>
        )}

        {/* === TAB 3: DEPLOY GUIDE === */}
        {activeTab === 'deploy' && (
          <div className="space-y-8 max-w-3xl">
            <section className="bg-[#14171c] border border-[#252a33] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Cấu hình Render (Docker)</h2>
              </div>
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-[#252a33]">
                  {[
                    { k: 'Runtime', v: 'Docker (./Dockerfile)' },
                    { k: 'Health Check Path', v: '/health' },
                    { k: 'Start Command', v: 'node dist/server.cjs' },
                    { k: 'URL công khai', v: DEFAULT_RENDER_URL },
                    { k: 'UptimeRobot ping', v: `${DEFAULT_RENDER_URL}/health` },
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
              <div className="px-6 py-4 border-b border-[#252a33]">
                <h2 className="text-lg font-semibold text-[#f1f3f5]">Biến môi trường</h2>
              </div>
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-[#252a33]">
                  {[
                    { name: 'BOT_TOKEN', desc: 'Token Discord Bot (bắt buộc)' },
                    { name: 'CLIENT_ID', desc: 'Application ID của bot (bắt buộc)' },
                    { name: 'PORT', desc: 'Cổng HTTP (Render tự cấp, mặc định 3000)' },
                    { name: 'YTDLP_COOKIES_BASE64', desc: 'Cookies YouTube mã hóa base64' },
                    { name: 'YTDLP_PROXY', desc: 'Proxy residential/ISP tùy chọn cho yt-dlp' },
                    { name: 'AUDIO_SOURCE_PRIORITY', desc: 'youtube (mặc định) hoặc soundcloud (tránh đốt cookies)' },
                    { name: 'PIPED_API_URL', desc: 'Endpoint Piped tự host tùy chọn để lấy audio YouTube' },
                    { name: 'INVIDIOUS_URL', desc: 'Endpoint Invidious tự host tùy chọn để lấy audio YouTube' },
                    { name: 'COBALT_API_URL', desc: 'Endpoint Cobalt tự host tùy chọn để lấy audio YouTube' },
                    { name: 'DASHBOARD_URL', desc: 'URL trả về cho lệnh /dashboard' },
                    { name: 'DASHBOARD_ALLOWED_ORIGINS', desc: 'Origin bổ sung được phép CORS' },
                    { name: 'DASHBOARD_API_KEY', desc: 'Khóa bảo vệ các API điều khiển (tùy chọn)' },
                    { name: 'SPOTIFY_CLIENT_ID', desc: 'Tùy chọn để đọc metadata Spotify' },
                    { name: 'SPOTIFY_CLIENT_SECRET', desc: 'Tùy chọn để đọc metadata Spotify' },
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
