// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import {
  DEFAULT_ORCHESTRATION,
  EXECUTOR_IDS,
  type Executor,
  type LandSettings,
  type OrchestrationSettings,
  type ProviderSoftBudget,
} from '@land/protocol';

const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const JITTER_FACTOR = 0.15;

export const RATE_LIMIT_TEXT_RE =
  /\b(?:rate[ _-]?limit|too many requests|resource[ _-]?exhausted|quota (?:exceeded|exhausted)|insufficient[ _-]?quota|credit balance|usage limit|status[:=\s]+429|http[:=\s]+429|429\b)\b|исчерпан лимит запросов|достигнут лимит/i;

const RETRY_AFTER_HEADER_RE = /retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)/i;
const TRY_AGAIN_IN_RE =
  /(?:try again|retry|reset(?:s)?|wait|повторите через|подождите)\s+(?:in\s+|after\s+)?(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|с|сек|м|мин|ч|час)/i;
const ISO_RESET_RE = /(?:reset(?:s)?(?:_at|\s+at)?|retry[-_ ]at)\s*[:=]?\s*["']?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

export const ORCHESTRATION_PRESETS: Readonly<Record<'safe' | 'balanced', Omit<OrchestrationSettings, 'policy' | 'softBudgets'>>> = Object.freeze({
  safe: Object.freeze({
    maxConcurrentPerProvider: 1,
    minStepDelayMs: 3_000,
    stopOnRateLimit: true,
    pauseBeforeWrite: true,
    maxStepsPerRun: 8,
    defaultCooldownSec: 60,
  }),
  balanced: Object.freeze({
    maxConcurrentPerProvider: 2,
    minStepDelayMs: 1_500,
    stopOnRateLimit: true,
    pauseBeforeWrite: false,
    maxStepsPerRun: 10,
    defaultCooldownSec: 45,
  }),
});

export const ANTI_BAN_RULES_SUMMARY: readonly string[] = Object.freeze([
  'Запускаются только официальные локальные CLI (или локальный Ollama HTTP) — без извлечения и проксирования OAuth-токенов.',
  'По умолчанию выполняется не более 1 активной задачи на каждого провайдера с паузой между шагами конвейера.',
  'При ответе 429 или исчерпании квоты автоповтор сразу останавливается, включается период охлаждения провайдера.',
  'Перед этапом с правом записи файлов в кросс-ИИ конвейере ставится пауза до вашего явного подтверждения.',
]);

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeSoftBudgets(raw?: Partial<Record<Executor, ProviderSoftBudget>>): Partial<Record<Executor, ProviderSoftBudget>> {
  const out: Partial<Record<Executor, ProviderSoftBudget>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const id of EXECUTOR_IDS) {
    const entry = raw[id];
    if (!entry || typeof entry !== 'object') continue;
    const hourlyRaw = typeof entry.hourlyRequests === 'number' && Number.isFinite(entry.hourlyRequests) && entry.hourlyRequests > 0
      ? Math.min(10_000, Math.round(entry.hourlyRequests))
      : undefined;
    const hourly = hourlyRaw !== undefined && hourlyRaw > 0 ? hourlyRaw : undefined;
    const dailyRaw = typeof entry.dailyRequests === 'number' && Number.isFinite(entry.dailyRequests) && entry.dailyRequests > 0
      ? Math.min(100_000, Math.round(entry.dailyRequests))
      : undefined;
    const daily = dailyRaw !== undefined && dailyRaw > 0 ? dailyRaw : undefined;
    if (hourly !== undefined || daily !== undefined) {
      out[id] = {
        ...(hourly !== undefined ? { hourlyRequests: hourly } : {}),
        ...(daily !== undefined ? { dailyRequests: daily } : {}),
      };
    }
  }
  return out;
}

/** Resolve effective orchestration policy, enforcing preset defaults and hard safety clamps. */
export function resolveEffectiveOrchestration(settings?: Pick<LandSettings, 'orchestration'>): OrchestrationSettings {
  const raw = settings?.orchestration ?? DEFAULT_ORCHESTRATION;
  const policy = raw.policy === 'balanced' || raw.policy === 'custom' ? raw.policy : 'safe';
  const softBudgets = normalizeSoftBudgets(raw.softBudgets);

  if (policy === 'safe' || policy === 'balanced') {
    const preset = ORCHESTRATION_PRESETS[policy];
    return {
      policy,
      ...preset,
      softBudgets,
    };
  }

  return {
    policy: 'custom',
    maxConcurrentPerProvider: clampInt(raw.maxConcurrentPerProvider, DEFAULT_ORCHESTRATION.maxConcurrentPerProvider, 1, 8),
    minStepDelayMs: clampInt(raw.minStepDelayMs, DEFAULT_ORCHESTRATION.minStepDelayMs, 0, 30_000),
    stopOnRateLimit: typeof raw.stopOnRateLimit === 'boolean' ? raw.stopOnRateLimit : DEFAULT_ORCHESTRATION.stopOnRateLimit,
    pauseBeforeWrite: typeof raw.pauseBeforeWrite === 'boolean' ? raw.pauseBeforeWrite : DEFAULT_ORCHESTRATION.pauseBeforeWrite,
    maxStepsPerRun: clampInt(raw.maxStepsPerRun, DEFAULT_ORCHESTRATION.maxStepsPerRun, 2, 12),
    defaultCooldownSec: clampInt(raw.defaultCooldownSec, DEFAULT_ORCHESTRATION.defaultCooldownSec, 15, 3_600),
    softBudgets,
  };
}

/** Compute human-paced inter-step delay with bounded ±15% jitter. */
export function computePacedDelayMs(baseMs: number, rng: () => number = Math.random): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  const sample = rng();
  const clampedRng = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const factor = 1 + (clampedRng * 2 - 1) * JITTER_FACTOR;
  return Math.max(0, Math.round(baseMs * factor));
}

export function isRateLimitText(text: string): boolean {
  if (!text) return false;
  return RATE_LIMIT_TEXT_RE.test(text);
}

function unitToMs(unitRaw: string): number {
  const unit = unitRaw.toLowerCase();
  if (unit.startsWith('ms')) return 1;
  if (unit.startsWith('h') || unit.startsWith('ч')) return 3_600_000;
  if (unit === 'm' || unit.startsWith('min') || unit.startsWith('м')) return 60_000;
  return 1_000;
}

function clampRetryAfter(ms: number): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
}

/** Extract a bounded retry/cooldown wait duration from CLI error output. */
export function parseRetryAfterMs(text: string, now = Date.now()): number | undefined {
  if (!text) return undefined;

  const headerMatch = text.match(RETRY_AFTER_HEADER_RE);
  if (headerMatch) {
    const seconds = Number(headerMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0) return clampRetryAfter(seconds * 1_000);
  }

  const phraseMatch = text.match(TRY_AGAIN_IN_RE);
  if (phraseMatch) {
    const value = Number(phraseMatch[1]);
    if (Number.isFinite(value) && value > 0) return clampRetryAfter(value * unitToMs(phraseMatch[2]));
  }

  const isoMatch = text.match(ISO_RESET_RE);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > now) return clampRetryAfter(parsed - now);
  }

  return undefined;
}
