export interface VoiceCloseCodeInfo {
  code: number;
  label: string;
  description: string;
  shouldReconnect: boolean;
  userHint?: string;
}

const VOICE_CLOSE_CODE_MAP: Record<number, Omit<VoiceCloseCodeInfo, 'code'>> = {
  4001: {
    label: 'UNKNOWN_OPCODE',
    description: 'Discord voice gateway received an unknown opcode.',
    shouldReconnect: false,
  },
  4002: {
    label: 'DECODE_ERROR',
    description: 'Failed to decode voice gateway payload.',
    shouldReconnect: false,
  },
  4003: {
    label: 'NOT_AUTHENTICATED',
    description: 'Voice payload sent before identifying.',
    shouldReconnect: false,
  },
  4004: {
    label: 'AUTHENTICATION_FAILED',
    description: 'Voice authentication token was invalid.',
    shouldReconnect: false,
  },
  4005: {
    label: 'ALREADY_AUTHENTICATED',
    description: 'Duplicate voice identify sent.',
    shouldReconnect: false,
  },
  4006: {
    label: 'SESSION_INVALID',
    description: 'Discord voice session is no longer valid.',
    shouldReconnect: false,
    userHint: 'Phiên thoại Discord không còn hợp lệ (mã 4006). Hãy dùng `/play` hoặc `/join` để kết nối lại.',
  },
  4009: {
    label: 'SESSION_TIMEOUT',
    description: 'Voice session timed out.',
    shouldReconnect: true,
  },
  4011: {
    label: 'SERVER_NOT_FOUND',
    description: 'Discord voice server could not be found.',
    shouldReconnect: false,
  },
  4012: {
    label: 'UNKNOWN_PROTOCOL',
    description: 'Unsupported voice protocol.',
    shouldReconnect: false,
  },
  4014: {
    label: 'DISCONNECTED',
    description: 'Bot was disconnected/kicked from the voice channel or channel was deleted.',
    shouldReconnect: false,
  },
  4015: {
    label: 'VOICE_SERVER_CRASHED',
    description: 'Discord voice server crashed — attempting reconnect.',
    shouldReconnect: true,
  },
  4016: {
    label: 'UNKNOWN_ENCRYPTION_MODE',
    description: 'Unsupported voice transport encryption mode.',
    shouldReconnect: false,
  },
  4017: {
    label: 'DAVE_E2EE_REQUIRED',
    description:
      'Discord rejected the voice connection because DAVE end-to-end encryption (E2EE) is mandatory (March 2026+). Ensure Node >=22.12.0, @discordjs/voice >=0.19.x, and @snazzah/davey are installed and loaded.',
    shouldReconnect: false,
    userHint:
      'Discord yêu cầu mã hóa đầu cuối DAVE E2EE (mã lỗi 4017). Vui lòng kiểm tra `@snazzah/davey` và phiên bản `@discordjs/voice` trên server.',
  },
  4020: {
    label: 'BAD_REQUEST',
    description: 'Invalid voice request payload.',
    shouldReconnect: false,
  },
  4021: {
    label: 'RATE_LIMITED',
    description: 'Discord voice gateway rate-limited.',
    shouldReconnect: false,
  },
  4022: {
    label: 'CALL_TERMINATED',
    description: 'Voice call terminated.',
    shouldReconnect: false,
  },
};

export function describeVoiceCloseCode(code?: number): VoiceCloseCodeInfo {
  if (typeof code !== 'number') {
    return {
      code: -1,
      label: 'NETWORK_OR_UNKNOWN',
      description: 'Disconnected without explicit Discord WebSocket close code (network drop / signaling issue).',
      shouldReconnect: true,
    };
  }

  const known = VOICE_CLOSE_CODE_MAP[code];
  if (known) {
    return { code, ...known };
  }

  return {
    code,
    label: `CLOSE_${code}`,
    description: `Discord voice WebSocket closed with code ${code}.`,
    shouldReconnect: code < 4000,
  };
}

export interface LastVoiceEvent {
  timestamp: string;
  guildName: string;
  status: string;
  closeCode: number | null;
  label: string | null;
  detail: string | null;
}

let lastVoiceEvent: LastVoiceEvent | null = null;

export function recordVoiceEvent(event: Omit<LastVoiceEvent, 'timestamp'>): void {
  lastVoiceEvent = {
    timestamp: new Date().toISOString(),
    ...event,
  };
}

export function getLastVoiceEvent(): LastVoiceEvent | null {
  return lastVoiceEvent;
}
