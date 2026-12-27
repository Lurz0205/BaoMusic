export const DEFAULT_RENDER_URL = 'https://baomusic-4rk8.onrender.com';

const STORAGE_BACKEND_KEY = 'baomusic_api_base';
const STORAGE_API_KEY = 'baomusic_dashboard_key';

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

export function loadStoredBackendUrl(): string {
  try {
    return normalizeBaseUrl(localStorage.getItem(STORAGE_BACKEND_KEY) || '');
  } catch {
    return '';
  }
}

export function saveStoredBackendUrl(url: string): void {
  try {
    const clean = normalizeBaseUrl(url);
    if (clean) localStorage.setItem(STORAGE_BACKEND_KEY, clean);
    else localStorage.removeItem(STORAGE_BACKEND_KEY);
  } catch {
    // ignore storage quota / sandbox errors
  }
}

export function loadStoredDashboardKey(): string {
  try {
    return localStorage.getItem(STORAGE_API_KEY) || '';
  } catch {
    return '';
  }
}

export function saveStoredDashboardKey(key: string): void {
  try {
    const clean = key.trim();
    if (clean) localStorage.setItem(STORAGE_API_KEY, clean);
    else localStorage.removeItem(STORAGE_API_KEY);
  } catch {
    // ignore
  }
}

export function isAiStudioHost(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname.endsWith('.run.app');
}

export function isRenderHost(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname.endsWith('.onrender.com');
}

export function getEnvironmentBadge(apiBase: string): {
  label: string;
  isRemote: boolean;
  tone: 'dev' | 'prod' | 'remote';
} {
  const cleanBase = normalizeBaseUrl(apiBase);
  if (cleanBase) {
    if (cleanBase.includes('.onrender.com')) {
      return { label: 'REMOTE / Render', isRemote: true, tone: 'remote' };
    }
    try {
      const host = new URL(cleanBase).hostname;
      return { label: `REMOTE / ${host}`, isRemote: true, tone: 'remote' };
    } catch {
      return { label: 'REMOTE', isRemote: true, tone: 'remote' };
    }
  }
  if (isRenderHost()) {
    return { label: 'PROD / Render', isRemote: false, tone: 'prod' };
  }
  if (isAiStudioHost()) {
    return { label: 'DEV / AI Studio', isRemote: false, tone: 'dev' };
  }
  return { label: 'LOCAL / Dev', isRemote: false, tone: 'dev' };
}

export function buildApiUrl(baseUrl: string, path: string): string {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${normalizedPath}`;
}

export async function parseJsonSafe<T = any>(res: Response): Promise<T | null> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function createAuthHeaders(dashboardKey: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  const cleanKey = dashboardKey.trim();
  if (cleanKey) {
    headers['X-Dashboard-Key'] = cleanKey;
  }
  return headers;
}
