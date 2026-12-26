// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Executor, type ProviderSoftBudget } from '@land/protocol';
import { fakeExecutors } from './fake-executors.ts';
import {
  computePacedDelayMs,
  isRateLimitText,
  parseRetryAfterMs,
  resolveEffectiveOrchestration,
} from './orchestration-policy.ts';
import type { QuotaService } from './quota.ts';
import { Store } from './store.ts';
import { TaskBoard } from './tasks.ts';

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

test('normalizeSoftBudgets handles rounding, negatives, null, non-finite, and upper clamps via resolveEffectiveOrchestration', () => {
  const softBudgets = {
    claude: { hourlyRequests: 0.4, dailyRequests: 0.49 },
    codex: { hourlyRequests: 0.5, dailyRequests: 19.6 },
    gemini: { hourlyRequests: -5, dailyRequests: -0.1 },
    antigravity: { hourlyRequests: Number.NaN, dailyRequests: Number.POSITIVE_INFINITY },
    devin: { hourlyRequests: Number.NEGATIVE_INFINITY, dailyRequests: 100_001 },
    ollama: { hourlyRequests: 10_001, dailyRequests: null as unknown as number },
    unknownProvider: { hourlyRequests: 10, dailyRequests: 20 },
  } as unknown as Partial<Record<Executor, ProviderSoftBudget>>;

  const resolved = resolveEffectiveOrchestration({
    orchestration: {
      ...structuredClone(DEFAULT_SETTINGS.orchestration),
      softBudgets,
    },
  });

  assert.deepEqual(resolved.softBudgets, {
    codex: { hourlyRequests: 1, dailyRequests: 20 },
    devin: { dailyRequests: 100_000 },
    ollama: { hourlyRequests: 10_000 },
  });

  const nullRoot = resolveEffectiveOrchestration({
    orchestration: {
      ...structuredClone(DEFAULT_SETTINGS.orchestration),
      softBudgets: null as unknown as Partial<Record<Executor, ProviderSoftBudget>>,
    },
  });
  assert.deepEqual(nullRoot.softBudgets, {});

  const nullEntries = resolveEffectiveOrchestration({
    orchestration: {
      ...structuredClone(DEFAULT_SETTINGS.orchestration),
      softBudgets: {
        claude: null as unknown as ProviderSoftBudget,
        codex: { hourlyRequests: '12' as unknown as number, dailyRequests: 20.4 },
      },
    },
  });
  assert.deepEqual(nullEntries.softBudgets, { codex: { dailyRequests: 20 } });
});

test('TaskBoard scheduleCooldownDrain preserves earlier deadline and clamps delays to 32-bit signed max', (t) => {
  const MAX_TIMER_MS = 2_147_483_647;
  const cwd = mkdtempSync(join(tmpdir(), 'land-cooldown-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const cooldowns = new Map<Executor, number>();
  const fakeQuota = {
    cooldownRemainingMs: (ex: Executor) => cooldowns.get(ex) ?? 0,
  } as unknown as QuotaService;

  const board = new TaskBoard(new Store(), {
    executors: fakeExecutors(),
    file: null,
    quota: fakeQuota,
  });

  type FakeTimer = { id: number; delay: number; unreffed: boolean; cleared: boolean };
  const scheduled: FakeTimer[] = [];
  const cleared: number[] = [];
  let nextId = 1;

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const queuedIds: string[] = [];

  try {
    globalThis.setTimeout = ((_fn: (...args: unknown[]) => void, delay?: number) => {
      const entry: FakeTimer = { id: nextId++, delay: Number(delay), unreffed: false, cleared: false };
      scheduled.push(entry);
      return {
        unref() {
          entry.unreffed = true;
          return this;
        },
        ref() {
          return this;
        },
        __fakeId: entry.id,
      } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      const fakeId = (handle as unknown as { __fakeId?: number } | undefined)?.__fakeId;
      if (typeof fakeId === 'number') {
        cleared.push(fakeId);
        const found = scheduled.find((item) => item.id === fakeId);
        if (found) found.cleared = true;
      }
    }) as typeof clearTimeout;

    // Delay larger than signed 32-bit max must clamp instead of overflowing.
    cooldowns.set('claude', 5_000_000_000);
    queuedIds.push(board.createQueued({ prompt: 't1', cwd, executor: 'claude', model: 'claude-sonnet-4-6', access: 'read' }).id);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, MAX_TIMER_MS);
    assert.equal(scheduled[0].unreffed, true);

    // An earlier deadline replaces the longer timer.
    cooldowns.set('codex', 60_000);
    queuedIds.push(board.createQueued({ prompt: 't2', cwd, executor: 'codex', model: 'gpt-5.4', access: 'read' }).id);
    assert.equal(scheduled.length, 2);
    assert.deepEqual(cleared, [1]);
    assert.equal(scheduled[1].delay, 60_050);

    // A later deadline must preserve the existing earlier timer untouched.
    cooldowns.set('gemini', 120_000);
    queuedIds.push(board.createQueued({ prompt: 't3', cwd, executor: 'gemini', model: 'gemini-2.5-pro', access: 'read' }).id);
    assert.equal(scheduled.length, 2);
    assert.deepEqual(cleared, [1]);

    // A strictly earlier deadline replaces timer #2.
    cooldowns.set('devin', 10_000);
    queuedIds.push(board.createQueued({ prompt: 't4', cwd, executor: 'devin', model: 'swe-2.1', access: 'read' }).id);
    assert.equal(scheduled.length, 3);
    assert.deepEqual(cleared, [1, 2]);
    assert.equal(scheduled[2].delay, 10_050);

    // Cancelling all queued tasks clears the active cooldown drain timer.
    for (const id of queuedIds) board.cancel(id);
    assert.deepEqual(cleared, [1, 2, 3]);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
