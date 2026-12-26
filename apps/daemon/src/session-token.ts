import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTES = 32;
const MIN_BOOTSTRAP_LENGTH = 32;
const MAX_REQUEST_URL_LENGTH = 4096;
const LOOPBACK_ORIGIN = 'http://127.0.0.1';
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export interface SessionTokenOptions {
  initialToken?: string;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function resolveInitialToken(candidate: unknown): string {
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.length >= MIN_BOOTSTRAP_LENGTH) return trimmed;
    if (trimmed.length > 0) {
      console.warn(`[land] LAND_BOOTSTRAP_SECRET короче ${MIN_BOOTSTRAP_LENGTH} символов — сгенерирован случайный токен сессии.`);
    }
  }
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export class SessionToken {
  private token: string;
  private tokenDigest: Buffer;

  constructor(options?: SessionTokenOptions) {
    this.token = resolveInitialToken(options?.initialToken ?? process.env.LAND_BOOTSTRAP_SECRET);
    this.tokenDigest = digest(this.token);
  }

  current(): string { return this.token; }

  rotate(): void {
    this.token = randomBytes(TOKEN_BYTES).toString('base64url');
    this.tokenDigest = digest(this.token);
  }

  matches(candidate: unknown): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    return timingSafeEqual(digest(candidate), this.tokenDigest);
  }
}

export function requestUrl(raw?: string): URL | undefined {
  if (
    typeof raw !== 'string'
    || raw.length === 0
    || raw.length > MAX_REQUEST_URL_LENGTH
    || !raw.startsWith('/')
    || raw.startsWith('//')
    || raw.includes('\\')
    || CONTROL_CHAR_PATTERN.test(raw)
  ) return undefined;
  try {
    const parsed = new URL(raw, LOOPBACK_ORIGIN);
    return parsed.origin === LOOPBACK_ORIGIN ? parsed : undefined;
  } catch {
    return undefined;
  }
}
