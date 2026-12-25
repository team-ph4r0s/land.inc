// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computePacedDelayMs,
  isRateLimitText,
  parseRetryAfterMs,
  resolveEffectiveOrchestration,
} from './orchestration-policy.ts';

test('resolveEffectiveOrchestration enforces safe, balanced, and clamped custom rules', () => {
  const safe = resolveEffectiveOrchestration();
  assert.equal(safe.policy, 'safe');
  assert.equal(safe.maxConcurrentPerProvider, 1);
  assert.equal(safe.minStepDelayMs, 3_000);
  assert.equal(safe.stopOnRateLimit, true);
  assert.equal(safe.pauseBeforeWrite, true);
  assert.equal(safe.maxStepsPerRun, 8);
  assert.equal(safe.defaultCooldownSec, 60);

  const balanced = resolveEffectiveOrchestration({
    orchestration: {
      policy: 'balanced',
      maxConcurrentPerProvider: 8,
      minStepDelayMs: 0,
      stopOnRateLimit: false,
      pauseBeforeWrite: true,
      maxStepsPerRun: 12,
      defaultCooldownSec: 15,
      softBudgets: { gemini: { hourlyRequests: 20, dailyRequests: 200 }, devin: { hourlyRequests: 0, dailyRequests: -5 } },
    },
  });
  assert.equal(balanced.policy, 'balanced');
  assert.equal(balanced.maxConcurrentPerProvider, 2);
  assert.equal(balanced.minStepDelayMs, 1_500);
  assert.deepEqual(balanced.softBudgets, { gemini: { hourlyRequests: 20, dailyRequests: 200 } });

  const custom = resolveEffectiveOrchestration({
    orchestration: {
      policy: 'custom',
      maxConcurrentPerProvider: 99,
      minStepDelayMs: 999_999,
      stopOnRateLimit: false,
      pauseBeforeWrite: false,
      maxStepsPerRun: 1,
      defaultCooldownSec: 5,
      softBudgets: {},
    },
  });
  assert.equal(custom.maxConcurrentPerProvider, 8);
  assert.equal(custom.minStepDelayMs, 30_000);
  assert.equal(custom.maxStepsPerRun, 2);
  assert.equal(custom.defaultCooldownSec, 15);
});

test('computePacedDelayMs stays within bounded ±15% jitter', () => {
  assert.equal(computePacedDelayMs(0), 0);
  assert.equal(computePacedDelayMs(-100), 0);
  assert.equal(computePacedDelayMs(3_000, () => 0), 2_550);
  assert.equal(computePacedDelayMs(3_000, () => 0.5), 3_000);
  assert.equal(computePacedDelayMs(3_000, () => 1), 3_450);
});

test('isRateLimitText recognizes English, Russian, and HTTP 429 limit errors', () => {
  assert.equal(isRateLimitText('HTTP 429 Too Many Requests'), true);
  assert.equal(isRateLimitText('RESOURCE_EXHAUSTED: quota exceeded'), true);
  assert.equal(isRateLimitText('Достигнут лимит запросов на сегодня'), true);
  assert.equal(isRateLimitText('Исчерпан лимит запросов'), true);
  assert.equal(isRateLimitText('syntax error in file.ts'), false);
  assert.equal(isRateLimitText(''), false);
});

test('parseRetryAfterMs extracts header, phrase, and ISO timestamp with bounds', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  assert.equal(parseRetryAfterMs('Retry-After: 45', now), 45_000);
  assert.equal(parseRetryAfterMs('Retry-After: 1', now), 5_000);
  assert.equal(parseRetryAfterMs('Please try again in 2 min', now), 120_000);
  assert.equal(parseRetryAfterMs('Подождите 30 сек', now), 30_000);
  assert.equal(parseRetryAfterMs('resets_at: "2026-12-25T12:03:00Z"', now), 180_000);
  assert.equal(parseRetryAfterMs('no retry info here', now), undefined);
});
