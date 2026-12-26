// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, EXECUTOR_IDS, type LandSettings, type RateLimitWindow } from '@land/protocol';
import { CodexAdapter } from './adapters/codex.ts';
import { QuotaService } from './quota.ts';
import { Store } from './store.ts';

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

test('QuotaService redacts secrets, bearer tokens, env vars, URL creds, and JWTs in usage.json and cooldowns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-redact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage.json');
  const now = Date.parse('2026-12-26T08:00:00Z');

  const apiKey = 'sk-proj-TestKeyValue1234567890';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SigValue12345';
  const envSecret = 'devin_secret_987654321';
  const urlPass = 'SuperSecretPass99';
  const openaiEnvSecret = 'openai_env_secret_555666';

  const quota = new QuotaService({ file, now: () => now });
  quota.recordRun({
    executor: 'devin',
    model: 'swe-2.1',
    ok: false,
    error: `HTTP 401\n\tBearer ${jwt}\nkey=${apiKey} DEVIN_API_KEY=${envSecret} https://admin:${urlPass}@example.com/v1`,
    at: now,
  });
  quota.recordRun({
    executor: 'codex',
    model: 'gpt-5.4',
    ok: true,
    error: 'should-not-persist-on-ok',
    at: now,
  });
  quota.recordRateLimit(
    'claude',
    'claude-sonnet-4-6',
    `HTTP 429 Bearer ${jwt} OPENAI_API_KEY=${openaiEnvSecret}`,
    30_000,
    now,
  );

  const raw = readFileSync(file, 'utf8');
  for (const secret of [apiKey, jwt, envSecret, urlPass, openaiEnvSecret]) {
    assert.equal(raw.includes(secret), false, `raw secret must not persist in usage.json: ${secret}`);
  }
  assert.ok(raw.includes('[СЕКРЕТ СКРЫТ]'));
  assert.equal(raw.includes('should-not-persist-on-ok'), false);

  const devinSnap = quota.snapshots(now).find((q) => q.executor === 'devin')!;
  assert.equal(devinSnap.models[0].lastError?.includes(apiKey), false);
  assert.equal(devinSnap.models[0].lastError?.includes(jwt), false);
  assert.equal(devinSnap.models[0].lastError?.includes('\n'), false);
  assert.equal(devinSnap.models[0].lastError?.includes('\t'), false);

  const claudeSnap = quota.snapshots(now).find((q) => q.executor === 'claude')!;
  assert.equal(claudeSnap.cooldownReason?.includes(jwt), false);
  assert.equal(claudeSnap.cooldownReason?.includes(openaiEnvSecret), false);
  assert.equal(claudeSnap.note?.includes(jwt), false);

  // Oversized multiline error is collapsed and capped at 200 characters.
  const longError = `ERR\r\n\t${'x'.repeat(350)}`;
  quota.recordRun({ executor: 'gemini', model: 'gemini-2.5-pro', ok: false, error: longError, at: now });
  const geminiSnap = quota.snapshots(now).find((q) => q.executor === 'gemini')!;
  assert.ok((geminiSnap.models[0].lastError?.length ?? 0) <= 200);
  assert.equal(geminiSnap.models[0].lastError?.includes('\r'), false);
  assert.equal(geminiSnap.models[0].lastError?.includes('\n'), false);
  assert.equal(geminiSnap.models[0].lastError?.includes('\t'), false);

  // Unredacted legacy entries/cooldowns on disk are masked when loaded.
  const seededFile = join(dir, 'seeded-usage.json');
  writeFileSync(seededFile, JSON.stringify({
    version: 1,
    entries: [
      {
        at: now,
        executor: 'codex',
        model: 'gpt-5.4',
        ok: false,
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 0,
        costUsd: 0,
        error: `Bearer ${jwt}`,
      },
      {
        at: now,
        executor: 'gemini',
        model: 'gemini-2.5-flash',
        ok: true,
        inputTokens: 1,
        outputTokens: 1,
        cachedTokens: 0,
        costUsd: 0,
        error: 'dropped-on-ok-load',
      },
    ],
    cooldowns: {
      codex: { until: now + 60_000, reason: `leak ${apiKey}`, model: 'gpt-5.4' },
    },
  }));
  const reloaded = new QuotaService({ file: seededFile, now: () => now });
  const codexSnap = reloaded.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(codexSnap.models[0].lastError?.includes(jwt), false);
  assert.ok(codexSnap.models[0].lastError?.includes('[СЕКРЕТ СКРЫТ]'));
  assert.equal(codexSnap.cooldownReason?.includes(apiKey), false);
  assert.ok(codexSnap.cooldownReason?.includes('[СЕКРЕТ СКРЫТ]'));
  const reloadedGemini = reloaded.snapshots(now).find((q) => q.executor === 'gemini')!;
  assert.equal(reloadedGemini.models[0].lastError, undefined);
});

test('QuotaService clamps retryAfterMs to 24h cap, 32-bit timer safety, 5s floor, and fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-26T08:00:00Z');
  const DAY_MS = 24 * 60 * 60_000;
  const INT32_MAX = 2_147_483_647;
  const settings: LandSettings = structuredClone(DEFAULT_SETTINGS);
  settings.orchestration.defaultCooldownSec = 60;

  const quota = new QuotaService({ file: join(dir, 'usage.json'), settings: () => settings, now: () => now });

  for (const huge of [7 * DAY_MS, INT32_MAX + 1, Number.MAX_SAFE_INTEGER]) {
    quota.reset('devin');
    quota.recordRateLimit('devin', 'swe-2.1', 'HTTP 429', huge, now);
    const remaining = quota.cooldownRemainingMs('devin', now);
    assert.equal(remaining, DAY_MS);
    assert.ok(remaining < INT32_MAX);
  }

  // Shorter cooldown must not overwrite a longer active cooldown.
  quota.recordRateLimit('devin', 'swe-2.1', 'HTTP 429 short', 10_000, now);
  assert.equal(quota.cooldownRemainingMs('devin', now), DAY_MS);

  // Tiny positive value is floored at 5s.
  quota.reset('codex');
  quota.recordRateLimit('codex', 'gpt-5.4', 'HTTP 429', 500, now);
  assert.equal(quota.cooldownRemainingMs('codex', now), 5_000);

  // Non-finite, zero, and negative values fall back to defaultCooldownSec (60s).
  for (const invalid of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0, -5_000]) {
    quota.reset('gemini');
    quota.recordRateLimit('gemini', 'gemini-2.5-pro', 'HTTP 429', invalid, now);
    assert.equal(quota.cooldownRemainingMs('gemini', now), 60_000);
  }

  // Excessive custom defaultCooldownSec fallback is clamped to 1h (3_600s) by orchestration policy.
  settings.orchestration.policy = 'custom';
  settings.orchestration.defaultCooldownSec = 999_999;
  quota.reset('claude');
  quota.recordRateLimit('claude', 'claude-sonnet-4-6', 'HTTP 429', Number.NaN, now);
  assert.equal(quota.cooldownRemainingMs('claude', now), 3_600 * 1_000);
});

test('QuotaService.reset rejects invalid executor IDs without wiping existing cooldowns or data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-reset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage.json');
  const now = Date.parse('2026-12-26T08:00:00Z');
  const quota = new QuotaService({ file, now: () => now });

  quota.recordRun({
    executor: 'codex',
    model: 'gpt-5.4',
    ok: false,
    rateLimited: true,
    retryAfterMs: 120_000,
    windows: [{ id: 'codex-5h', label: 'Окно 5 ч', usedPercent: 90, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' }],
    at: now,
  });
  quota.recordRun({
    executor: 'devin',
    model: 'swe-2.1',
    ok: false,
    rateLimited: true,
    retryAfterMs: 90_000,
    windows: [{ id: 'devin-5h', label: 'Окно 5 ч', usedPercent: 75, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' }],
    at: now,
  });

  const beforeRaw = readFileSync(file, 'utf8');
  for (const invalid of ['invalid', '', '__proto__', 'constructor', 'toString', null, 123, {}]) {
    assert.throws(() => quota.reset(invalid as never), /Неизвестный исполнитель/);
  }

  assert.equal(quota.cooldownRemainingMs('codex', now), 120_000);
  assert.equal(quota.cooldownRemainingMs('devin', now), 90_000);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'codex')?.windows.length, 1);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'devin')?.windows.length, 1);
  assert.equal(readFileSync(file, 'utf8'), beforeRaw);

  // Valid single-executor reset clears only that executor.
  quota.reset('codex');
  assert.equal(quota.cooldownRemainingMs('codex', now), 0);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'codex')?.requestsDay, 0);
  assert.equal(quota.cooldownRemainingMs('devin', now), 90_000);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'devin')?.requestsDay, 1);

  // Reset without arguments clears all executors.
  quota.reset();
  assert.equal(quota.cooldownRemainingMs('devin', now), 0);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'devin')?.requestsDay, 0);
});

test('QuotaService prunes expired and excess modelWindows entries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-26T08:00:00Z');
  const quota = new QuotaService({ file: join(dir, 'usage.json'), now: () => now });

  // Expired window is pruned while live window stays.
  quota.recordRun({ executor: 'codex', model: 'exp-model', ok: true, at: now });
  quota.recordCliWindows('codex', [
    { id: 'old-win', label: 'Старое', usedPercent: 95, unit: 'percent', resetsAt: now - 1, source: 'cli-live' },
    { id: 'live-win', label: 'Актуальное', usedPercent: 30, unit: 'percent', resetsAt: now + 60_000, source: 'cli-live' },
  ], 'exp-model', now);
  const expSnap = quota.snapshots(now).find((q) => q.executor === 'codex')!.models.find((m) => m.model === 'exp-model')!;
  assert.deepEqual(expSnap.windows?.map((w) => w.id), ['live-win']);

  // Reset removes modelWindows for that executor.
  quota.reset('codex');

  // Insert 200 distinct models (model-0..model-199), refresh model-0, then add model-200..model-219.
  // Cap is 200, so model-1..model-20 must be evicted while model-0, model-21, and model-219 survive.
  for (let i = 0; i < 200; i++) {
    quota.recordCliWindows('gemini', [
      { id: `w-${i}`, label: `W${i}`, usedPercent: 10, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' },
    ], `model-${i}`, now);
  }
  quota.recordCliWindows('gemini', [
    { id: 'w-0', label: 'W0', usedPercent: 42, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' },
  ], 'model-0', now);
  for (let i = 200; i < 220; i++) {
    quota.recordCliWindows('gemini', [
      { id: `w-${i}`, label: `W${i}`, usedPercent: 10, unit: 'percent', resetsAt: now + 3_600_000, source: 'cli-live' },
    ], `model-${i}`, now);
  }

  for (const model of ['model-0', 'model-1', 'model-20', 'model-21', 'model-219']) {
    quota.recordRun({ executor: 'gemini', model, ok: true, at: now });
  }
  const models = quota.snapshots(now).find((q) => q.executor === 'gemini')!.models;
  const winCount = (name: string) => models.find((m) => m.model === name)?.windows?.length ?? 0;

  assert.equal(winCount('model-1'), 0);
  assert.equal(winCount('model-20'), 0);
  assert.equal(winCount('model-0'), 1);
  assert.equal(winCount('model-21'), 1);
  assert.equal(winCount('model-219'), 1);
});

test('QuotaService recovers safely from corrupted usage.json, bad schemas, malformed items, and .bak/.tmp fallbacks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-26T08:00:00Z');

  // Unparseable JSON and invalid schema wrappers start cleanly with empty state.
  const badPayloads = [
    '{ truncated json',
    '[]',
    'null',
    JSON.stringify({ version: 2, entries: [] }),
    JSON.stringify({ version: 1, entries: 'not-an-array' }),
    JSON.stringify({ version: 1, entries: [], windows: [] }),
    JSON.stringify({ version: 1, entries: [], cooldowns: [] }),
  ];
  for (let i = 0; i < badPayloads.length; i++) {
    const file = join(dir, `bad-${i}.json`);
    writeFileSync(file, badPayloads[i]);
    const quota = new QuotaService({ file, now: () => now });
    assert.ok(quota.snapshots(now).every((s) => s.requestsDay === 0));
  }

  // Subsequent writes after corrupted primary file produce a valid reloadable usage.json.
  const healFile = join(dir, 'heal.json');
  writeFileSync(healFile, '{ broken');
  const healed = new QuotaService({ file: healFile, now: () => now });
  healed.recordRun({ executor: 'devin', model: 'swe-2.1', ok: true, usage: { inputTokens: 100 }, at: now });
  const reloadedHealed = new QuotaService({ file: healFile, now: () => now });
  assert.equal(reloadedHealed.snapshots(now).find((s) => s.executor === 'devin')?.inputTokensDay, 100);

  // Corrupted primary recovers from valid .bak and restores primary.
  const bakFile = join(dir, 'recover-bak.json');
  writeFileSync(bakFile, '{ corrupted primary');
  writeFileSync(`${bakFile}.bak`, JSON.stringify({
    version: 1,
    entries: [{ at: now, executor: 'codex', model: 'gpt-5.4', ok: true, inputTokens: 321, outputTokens: 12, cachedTokens: 0, costUsd: 0 }],
    cooldowns: { codex: { until: now + 60_000, reason: 'recovered' } },
  }));
  const fromBak = new QuotaService({ file: bakFile, now: () => now });
  assert.equal(fromBak.snapshots(now).find((s) => s.executor === 'codex')?.inputTokensDay, 321);
  assert.equal(fromBak.cooldownRemainingMs('codex', now), 60_000);
  assert.equal(JSON.parse(readFileSync(bakFile, 'utf8')).version, 1);

  // Corrupted primary recovers from legacy .tmp and cleans it up.
  const tmpFile = join(dir, 'recover-tmp.json');
  writeFileSync(tmpFile, 'not json');
  writeFileSync(`${tmpFile}.tmp`, JSON.stringify({
    version: 1,
    entries: [{ at: now, executor: 'gemini', model: 'gemini-2.5-pro', ok: true, inputTokens: 77, outputTokens: 9, cachedTokens: 0, costUsd: 0 }],
  }));
  const fromTmp = new QuotaService({ file: tmpFile, now: () => now });
  assert.equal(fromTmp.snapshots(now).find((s) => s.executor === 'gemini')?.inputTokensDay, 77);
  assert.equal(existsSync(`${tmpFile}.tmp`), false);

  // Valid wrapper with malformed inner records drops invalid items and clamps bad numbers.
  const mixedFile = join(dir, 'mixed.json');
  writeFileSync(mixedFile, JSON.stringify({
    version: 1,
    entries: [
      null,
      { at: 'bad', executor: 'codex', model: 'gpt-5.4', ok: true },
      { at: now, executor: 'unknown', model: 'm', ok: true },
      { at: now, executor: 'codex', model: 'gpt-5.4', ok: true, inputTokens: -50, outputTokens: 'oops', cachedTokens: 0, costUsd: -1 },
    ],
    windows: {
      codex: [null, { id: { bad: true } }, { id: 'ok-win', label: 'OK', usedPercent: 145, unit: 'percent', resetsAt: now + 60_000, source: 'cli-live' }],
    },
    cooldowns: {
      codex: { until: 'tomorrow' },
      devin: { until: now - 10, reason: 'expired' },
    },
  }));
  const mixed = new QuotaService({ file: mixedFile, now: () => now });
  const mixedCodex = mixed.snapshots(now).find((s) => s.executor === 'codex')!;
  assert.equal(mixedCodex.requestsDay, 1);
  assert.equal(mixedCodex.inputTokensDay, 0);
  assert.equal(mixedCodex.outputTokensDay, 0);
  assert.equal(mixedCodex.windows.length, 1);
  assert.equal(mixedCodex.windows[0].usedPercent, 100);
  assert.equal(mixed.isCoolingDown('codex', now), false);
  assert.equal(mixed.isCoolingDown('devin', now), false);
});

test('QuotaService.recordCliWindows enforces monotonic observedAt per window', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-quota-mono-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-26T08:00:00Z');
  const t1 = now - 60_000;
  const t2 = now - 30_000;
  const t3 = now - 10_000;
  const quota = new QuotaService({ file: join(dir, 'usage.json'), now: () => now });

  quota.recordRun({ executor: 'codex', model: 'gpt-5.4', ok: true, at: now });
  const win = (id: string, pct: number, resetsAt = now + 3_600_000): RateLimitWindow => ({
    id,
    label: id,
    usedPercent: pct,
    unit: 'percent',
    resetsAt,
    source: 'cli-live',
  });

  quota.recordCliWindows('codex', [win('codex-5h', 60)], 'gpt-5.4', now, t2);
  // Stale snapshot for codex-5h is ignored; new codex-7d in same batch is accepted.
  quota.recordCliWindows('codex', [win('codex-5h', 15), win('codex-7d', 25)], 'gpt-5.4', now, t1);
  let snap = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 60);
  assert.equal(snap.windows.find((w) => w.id === 'codex-7d')?.usedPercent, 25);
  assert.equal(snap.models[0].windows?.find((w) => w.id === 'codex-5h')?.usedPercent, 60);

  // Equal observedAt is accepted.
  quota.recordCliWindows('codex', [win('codex-5h', 62)], 'gpt-5.4', now, t2);
  snap = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 62);

  // Strictly newer observedAt is accepted.
  quota.recordCliWindows('codex', [win('codex-5h', 75)], 'gpt-5.4', now, t3);
  snap = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 75);

  // Older recordRun window does not overwrite newer CLI observation.
  quota.recordRun({ executor: 'codex', model: 'gpt-5.4', ok: true, windows: [win('codex-5h', 5)], at: t1 });
  snap = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 75);

  // Non-finite observedAt falls back to now (>= t3) and updates the window.
  quota.recordCliWindows('codex', [win('codex-5h', 78)], 'gpt-5.4', now, Number.NaN);
  snap = quota.snapshots(now).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 78);

  // After window expiration clears observedAt tracking, an earlier timestamp can seed a new window.
  const future = now + 4_000_000;
  quota.recordCliWindows('codex', [win('codex-5h', 11, future + 3_600_000)], 'gpt-5.4', future, t1);
  snap = quota.snapshots(future).find((q) => q.executor === 'codex')!;
  assert.equal(snap.windows.find((w) => w.id === 'codex-5h')?.usedPercent, 11);
});

test('CodexAdapter suppresses stale onQuota replays in apply() and batched poll()', async (t) => {
  const prevHome = process.env.CODEX_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'land-codex-quota-'));
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  // Direct apply() monotonicity check.
  const directReceived: number[] = [];
  const directAdapter = new CodexAdapter(new Store(), {
    onQuota: (windows) => {
      if (windows[0]?.usedPercent !== undefined) directReceived.push(windows[0].usedPercent);
    },
  }) as unknown as {
    apply: (tracked: { id: string; titled: boolean }, rec: Record<string, unknown>) => void;
    poll: () => Promise<void>;
  };

  const now = Date.now();
  const tokenCountRec = (ts: number, pct: number) => ({
    type: 'event_msg',
    timestamp: new Date(ts).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: pct, resets_at: Math.floor((ts + 3_600_000) / 1000) } },
    },
  });
  const tracked = { id: 'codex:quota-test', titled: true };
  directAdapter.apply(tracked, tokenCountRec(now - 20_000, 70));
  directAdapter.apply(tracked, tokenCountRec(now - 60_000, 10)); // stale: suppressed
  directAdapter.apply(tracked, tokenCountRec(now - 20_000, 72)); // equal: accepted
  directAdapter.apply(tracked, tokenCountRec(now - 5_000, 80)); // newer: accepted
  assert.deepEqual(directReceived, [70, 72, 80]);

  // Batched poll() across two rollout files suppresses older entries and feeds QuotaService.
  process.env.CODEX_HOME = dir;
  const sessionsDir = join(dir, 'sessions', '2026', '12', '26');
  mkdirSync(sessionsDir, { recursive: true });
  const fileA = join(sessionsDir, 'rollout-11111111-1111-1111-1111-111111111111.jsonl');
  const fileB = join(sessionsDir, 'rollout-22222222-2222-2222-2222-222222222222.jsonl');
  const metaLine = (ts: number) => JSON.stringify({
    type: 'session_meta',
    timestamp: new Date(ts).toISOString(),
    payload: { cwd: dir },
  }) + '\n';

  writeFileSync(fileA, metaLine(now - 90_000) + JSON.stringify(tokenCountRec(now - 60_000, 15)) + '\n');
  writeFileSync(fileB, metaLine(now - 90_000) + JSON.stringify(tokenCountRec(now - 10_000, 65)) + '\n');

  const quota = new QuotaService({ file: null, now: () => now });
  const polledBatches: number[] = [];
  const pollAdapter = new CodexAdapter(new Store(), {
    onQuota: (windows) => {
      if (windows[0]?.usedPercent !== undefined) polledBatches.push(windows[0].usedPercent);
      quota.recordCliWindows('codex', windows);
    },
  }) as unknown as { poll: () => Promise<void> };

  await pollAdapter.poll();
  assert.deepEqual(polledBatches, [65]);

  // Appending a stale token_count does not trigger onQuota.
  appendFileSync(fileA, JSON.stringify(tokenCountRec(now - 30_000, 20)) + '\n');
  await pollAdapter.poll();
  assert.deepEqual(polledBatches, [65]);

  // Appending a fresher token_count updates QuotaService.
  appendFileSync(fileA, JSON.stringify(tokenCountRec(now - 1_000, 82)) + '\n');
  await pollAdapter.poll();
  assert.deepEqual(polledBatches, [65, 82]);
  assert.equal(quota.snapshots(now).find((q) => q.executor === 'codex')?.windows[0]?.usedPercent, 82);
});
