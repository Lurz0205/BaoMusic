/**
 * Backwards-compatibility shim pointing to the modular 2026 extractor layer (src/extractor/*).
 */
import {
  ensureYtDlp,
  getYtDlpVersion,
  getSuggestions,
  searchMedia,
  createAudioStream,
  runYtDlp,
  MediaMetadata,
} from '../extractor/index.js';

export type YouTubeSearchResult = MediaMetadata;

export { ensureYtDlp, runYtDlp };

export async function searchYouTube(query: string, limit = 5): Promise<YouTubeSearchResult[]> {
  return searchMedia(query, limit);
}

export async function ytDlpGetMetadata(url: string): Promise<YouTubeSearchResult[]> {
  return searchMedia(url, 50);
}

export async function spawnStream(url: string, fallbackTitle?: string) {
  const handle = await createAudioStream(url, fallbackTitle);
  return handle.stream;
}

export const YouTubeSearch = {
  getVersion: getYtDlpVersion,
  getSuggestions,
  async search(query: string, options?: { limit?: number }) {
    const limit = options?.limit || 5;
    const results = await searchMedia(query, limit);
    return results.map((r) => ({
      title: r.title,
      url: r.url,
      thumbnail: { url: r.thumbnail },
      duration: r.duration * 1000,
      durationFormatted: r.durationString,
    }));
  },
  async searchOne(query: string) {
    const results = await this.search(query, { limit: 1 });
    return results.length > 0 ? results[0] : null;
  },
  spawnStream,
};
