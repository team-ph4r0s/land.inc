// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, EXECUTOR_IDS, type LandSettings } from '@land/protocol';
import { QuotaService } from './quota.ts';

test('QuotaService tracks rolling 1h/24h counters, persists without prompt text, and enforces soft budgets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage.json');
  let now = Date.parse('2026-12-25T12:00:00Z');
  const settings: LandSettings = structuredClone(DEFAULT_SETTINGS);
  settings.orchestration.softBudgets = { gemini: { hourlyRequests: 2, dailyRequests: 5 } };

  const quota = new QuotaService({ file, settings: () => settings, now: () => now });
  quota.setProviderAuthMode('gemini', 'subscription-cli');
  quota.recordRun({
    executor: 'gemini',
    model: 'gemini-2.5-pro',
    ok: true,
    usage: { inputTokens: 1_000, outputTokens: 400 },
    at: now - 90 * 60_000, // 1.5h ago: counts in day, not hour
  });
  quota.recordRun({
    executor: 'gemini',
    model: 'gemini-2.5-pro',
    ok: true,
    usage: { inputTokens: 500, outputTokens: 200 },
    at: now - 10 * 60_000,
  });
  quota.recordRun({
    executor: 'gemini',
    model: 'gemini-2.5-pro',
    ok: true,
    usage: { inputTokens: 300, outputTokens: 100 },
    at: now,
  });

  const snap = quota.snapshots(now).find((q) => q.executor === 'gemini')!;
  assert.equal(snap.requestsHour, 2);
  assert.equal(snap.requestsDay, 3);
  assert.equal(snap.inputTokensDay, 1_800);
  assert.equal(snap.outputTokensDay, 700);
  assert.equal(snap.status, 'near-limit');
  assert.equal(snap.models.length, 1);

  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes('prompt'), 'usage.json must never store prompts');

  const reloaded = new QuotaService({ file, settings: () => settings, now: () => now });
  const reloadedSnap = reloaded.snapshots(now).find((q) => q.executor === 'gemini')!;
  assert.equal(reloadedSnap.requestsDay, 3);
});

test('QuotaService handles cooldowns, expiry, reset, and demo seeding', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-cd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-25T12:00:00Z');
  const quota = new QuotaService({ file: join(dir, 'usage.json'), now: () => now });

  quota.recordCliWindows('codex', [{ id: 'codex-5h', label: 'Окно 5 ч', usedPercent: 55, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' }], 'gpt-5.4', now);
  quota.recordRateLimit('devin', 'swe-2.1', 'HTTP 429 Too Many Requests', 30_000, now);
  assert.equal(quota.isCoolingDown('devin', now), true);
  assert.equal(quota.cooldownRemainingMs('devin', now), 30_000);

  now += 31_000;
  assert.equal(quota.isCoolingDown('devin', now), false);

  quota.reset('codex');
  const codex = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(codex.windows.length, 0);

  const demo = new QuotaService({ file: null, demo: true, now: () => now });
  const demoSnaps = demo.snapshots(now);
  assert.equal(demoSnaps.length, EXECUTOR_IDS.length);
  assert.ok(demoSnaps.find((q) => q.executor === 'ollama')?.status === 'unlimited');
  assert.ok((demoSnaps.find((q) => q.executor === 'codex')?.windows.length ?? 0) >= 2);
});
