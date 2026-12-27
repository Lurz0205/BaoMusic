import { ClassifiedYtDlpError, YtDlpErrorCategory } from './types.js';

const BOT_BLOCK_PATTERNS: RegExp[] = [
  /sign in to confirm/i,
  /not a bot/i,
  /http error 429/i,
  /too many requests/i,
  /http error 403/i,
  /\b403 forbidden\b/i,
  /login required/i,
  /confirm your age/i,
  /this content isn't available/i,
  /captcha/i,
  /rate[- ]?limit/i,
];

const TIMEOUT_NETWORK_PATTERNS: RegExp[] = [
  /timed out/i,
  /etimedout/i,
  /econnreset/i,
  /econnrefused/i,
  /enotfound/i,
  /temporary failure in name resolution/i,
  /network is unreachable/i,
  /unable to download webpage/i,
  /ssl[: ]/i,
  /certificate verify failed/i,
  /connection aborted/i,
  /socket hang up/i,
];

const EXTRACTION_PATTERNS: RegExp[] = [
  /requested format is not available/i,
  /no video formats found/i,
  /signature extraction failed/i,
  /nsig extraction failed/i,
  /javascript runtime/i,
  /unable to extract/i,
  /unsupported url/i,
  /private video/i,
  /video unavailable/i,
  /has been removed/i,
  /\bdrm\b/i,
  /copyright/i,
  /members[- ]only/i,
  /geo[- ]?restrict/i,
];

/**
 * Classifies verbatim yt-dlp error output into the 3 required diagnostic categories:
 *  (a) EXTRACTION       — format, signature/nsig, unavailable/private/DRM
 *  (b) BOT_OR_IP_BLOCK  — YouTube IP block, HTTP 403/429, "Sign in to confirm you're not a bot"
 *  (c) TIMEOUT_NETWORK  — socket timeout, DNS, connection reset/TLS failure
 */
export function classifyYtDlpError(rawInput: string): ClassifiedYtDlpError {
  const rawMessage = (rawInput || '').trim() || 'Unknown yt-dlp error';

  let category: YtDlpErrorCategory = 'UNKNOWN';
  if (BOT_BLOCK_PATTERNS.some((re) => re.test(rawMessage))) {
    category = 'BOT_OR_IP_BLOCK';
  } else if (TIMEOUT_NETWORK_PATTERNS.some((re) => re.test(rawMessage))) {
    category = 'TIMEOUT_NETWORK';
  } else if (EXTRACTION_PATTERNS.some((re) => re.test(rawMessage))) {
    category = 'EXTRACTION';
  }

  return {
    category,
    rawMessage,
    summary: summarizeCategory(category),
  };
}

function summarizeCategory(category: YtDlpErrorCategory): string {
  switch (category) {
    case 'BOT_OR_IP_BLOCK':
      return '(b) YouTube chặn IP / yêu cầu xác minh bot (403/429/Sign in)';
    case 'TIMEOUT_NETWORK':
      return '(c) Lỗi mạng / timeout khi tải nguồn âm thanh';
    case 'EXTRACTION':
      return '(a) Lỗi trích xuất / định dạng không khả dụng / DRM / video riêng tư';
    default:
      return 'Lỗi yt-dlp không xác định';
  }
}

export class ExtractorError extends Error {
  public readonly classified: ClassifiedYtDlpError;

  constructor(classified: ClassifiedYtDlpError) {
    super(`${classified.summary}: ${extractLastErrorLine(classified.rawMessage)}`);
    this.name = 'ExtractorError';
    this.classified = classified;
  }
}

export function extractLastErrorLine(rawMessage: string): string {
  const lines = rawMessage
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => l.toUpperCase().includes('ERROR:')) || lines[lines.length - 1] || rawMessage;
  return errorLine.length > 220 ? `${errorLine.slice(0, 217)}...` : errorLine;
}
