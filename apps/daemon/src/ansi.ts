import { stripVTControlCharacters } from 'node:util';
import type { RunResult } from './executors/types.ts';
import { parseRetryAfterMs } from './orchestration-policy.ts';

const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;

const AUTH_STRONG_PATTERN =
  /\b(?:not logged in|not authenticated|unauthenticated|logged out|sign in to view|please (?:run|use)[^\n]{0,120}(?:\/?log ?in|sign in)|please (?:\/login|log ?in|sign in)|unauthorized|status[:=\s]+401|http[:=\s]+401|403\s+forbidden|(?:invalid|incorrect|missing)[_ ]api[_ ]key|invalid token|authentication failed|auth(?:entication)? (?:has )?(?:expired|required)|(?:token|session|credentials?) (?:has |have )?expired|expired token|login required|re-?authenticate|oauth[^\n]{0,80}expired)\b|не авторизован|войдите/i;

const BARE_401_PATTERN = /\b401\b/;

const RATE_LIMIT_PATTERN =
  /\b(?:rate[ _-]?limit|too many requests|resource[ _-]?exhausted|quota (?:exceeded|exhausted)|insufficient[ _-]?quota|credit balance|usage limit|billing|status[:=\s]+429|429\b)/i;

const MODEL_NOT_FOUND_PATTERN =
  /\b(?:model[ _-]?not[ _-]?found|unknown model|invalid model|unsupported model|no such model|model[^\n]{0,60}(?:not found|does not exist|doesn't exist|is not available|is unavailable|is not supported|not supported)|do(?:es)? not have access to[^\n]{0,40}model)\b/i;

const CONTEXT_LENGTH_PATTERN =
  /\b(?:context[ _-]?(?:length|window|limit)[ _-]?(?:exceeded|overflow|reached|full)|maximum context length|exceeds (?:the )?(?:model(?:'s)? )?context(?: window| length)?|prompt (?:is )?too long|input (?:is )?too long|too many tokens|token limit exceeded|maximum number of tokens)\b/i;

export function stripAnsi(text: string): string {
  const withoutOscAndCsi = text
    .replace(OSC_PATTERN, '')
    .replace(CSI_PATTERN, '');
  return stripVTControlCharacters(withoutOscAndCsi)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');
}

function normalizeParts(parts: readonly (string | undefined)[]): string {
  return parts
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map(stripAnsi)
    .join('\n')
    .trim();
}

function authFailure(hint: string): RunResult {
  const loginHint = hint.trim() || 'cli';
  return {
    ok: false,
    signedOut: true,
    text: `CLI не авторизован: сессия авторизации истекла. Выполните ${loginHint} login`,
  };
}

export function cliFailure(hint: string, ...parts: (string | undefined)[]): RunResult | undefined {
  const text = normalizeParts(parts);
  if (!text) return undefined;
  if (AUTH_STRONG_PATTERN.test(text)) return authFailure(hint);
  if (RATE_LIMIT_PATTERN.test(text)) {
    const retryAfterMs = parseRetryAfterMs(text);
    const waitHint = retryAfterMs !== undefined
      ? ` (пауза ~${retryAfterMs >= 60_000 ? `${Math.ceil(retryAfterMs / 60_000)} мин` : `${Math.ceil(retryAfterMs / 1000)} с`})`
      : '';
    return {
      ok: false,
      rateLimited: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      text: `Исчерпан лимит запросов${waitHint}`,
    };
  }
  if (MODEL_NOT_FOUND_PATTERN.test(text)) return { ok: false, text: 'Модель не найдена или недоступна для вашего аккаунта' };
  if (CONTEXT_LENGTH_PATTERN.test(text)) return { ok: false, text: 'Превышено окно контекста модели' };
  if (BARE_401_PATTERN.test(text)) return authFailure(hint);
  return undefined;
}

/** Classifies failures from structured error and stderr streams only, excluding stdout tool logs. */
export function cliFailureFromError(hint: string, error?: string, stderr?: string): RunResult | undefined {
  return cliFailure(hint, error, stderr);
}
