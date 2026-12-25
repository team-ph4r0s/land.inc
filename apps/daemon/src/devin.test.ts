// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Task } from '@land/protocol';
import { DevinExecutor } from './executors/devin.ts';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-devin-1',
    prompt: 'Implement helper',
    cwd: process.cwd(),
    executor: 'devin',
    model: 'swe-2.1',
    access: 'read',
    status: 'starting',
    createdAt: Date.now(),
    conversationId: 'conv-1',
    ...overrides,
  };
}

test('DevinExecutor prepares read/write/resume args, DEVIN_REASONING_EFFORT, and rejects bad inputs', () => {
  const exec = new DevinExecutor({ command: { command: process.execPath, args: [] } });
  const readRun = exec.prepare(makeTask({ access: 'read', effort: 'max' }), () => undefined);
  assert.deepEqual(readRun.args, ['--json', '--model', 'swe-2.1', '--permission-mode', 'normal', '-p', 'Implement helper']);
  assert.equal(readRun.env?.DEVIN_REASONING_EFFORT, 'max');

  const writeRun = exec.prepare(makeTask({ access: 'write', effort: 'high' }), () => undefined, 'sess_12345678');
  assert.deepEqual(writeRun.args, ['--json', '--model', 'swe-2.1', '--permission-mode', 'accept-edits', '--resume', 'sess_12345678', '-p', 'Implement helper']);
  assert.equal(writeRun.env?.DEVIN_REASONING_EFFORT, 'high');
  assert.equal(writeRun.agentId, 'devin:sess_12345678');

  assert.equal(exec.sessionOf('devin:sess_12345678'), 'sess_12345678');
  assert.equal(exec.sessionOf('codex:sess_12345678'), undefined);

  assert.throws(() => exec.prepare(makeTask({ model: '--evil' }), () => undefined), /модели Devin/);
  assert.throws(() => exec.prepare(makeTask(), () => undefined, 'bad'), /сессии Devin/);
});

test('DevinExecutor detects authMode without reading credentials.toml secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'land-devin-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevKey = process.env.DEVIN_API_KEY;
  delete process.env.DEVIN_API_KEY;
  t.after(() => {
    if (prevKey === undefined) delete process.env.DEVIN_API_KEY;
    else process.env.DEVIN_API_KEY = prevKey;
  });

  const exec = new DevinExecutor({ command: { command: process.execPath, args: [] }, dataDir: dir });
  const missingAuth = await exec.checkAuthAsync();
  assert.equal(missingAuth.state, 'unauthenticated');
  assert.equal(missingAuth.authMode, 'unknown');

  const secretValue = 'SECRET_TOKEN_SHOULD_NEVER_BE_READ_12345';
  writeFileSync(join(dir, 'credentials.toml'), `token = "${secretValue}"\n`);
  const fileAuth = await exec.checkAuthAsync();
  assert.equal(fileAuth.state, 'authenticated');
  assert.equal(fileAuth.authMode, 'subscription-cli');
  assert.equal(fileAuth.detail?.includes(secretValue), false);

  process.env.DEVIN_API_KEY = 'devin-env-key-test';
  const envAuth = await exec.checkAuthAsync();
  assert.equal(envAuth.state, 'authenticated');
  assert.equal(envAuth.authMode, 'api-key');
});

test('DevinExecutor parses JSONL session, usage, rate-limit windows, and 429 failures', () => {
  const exec = new DevinExecutor({ command: { command: process.execPath, args: [] } });
  let seenAgent = '';
  const okRun = exec.prepare(makeTask(), (id) => { seenAgent = id; });
  okRun.output.onStdout(JSON.stringify({ session_id: 'devin_sess_98765', delta: 'Готово: ' }) + '\n');
  okRun.output.onStdout(JSON.stringify({
    type: 'result',
    result: 'Готово: изменения внесены.',
    usage: { input_tokens: 1200, output_tokens: 450, cached_tokens: 200 },
    rate_limit: { id: 'devin-5h', label: 'Лимит 5 ч', used_percent: 42 },
  }) + '\n');
  assert.equal(seenAgent, 'devin:devin_sess_98765');
  const finished = okRun.output.finish(0, '', '');
  assert.equal(finished.ok, true);
  assert.equal(finished.text, 'Готово: изменения внесены.');
  assert.deepEqual(finished.usage, { inputTokens: 1200, outputTokens: 450, cachedTokens: 200 });
  assert.equal(finished.rateLimitWindows?.[0]?.usedPercent, 42);
  assert.equal(finished.rateLimitWindows?.[0]?.source, 'cli-live');

  const rlRun = exec.prepare(makeTask(), () => undefined);
  rlRun.output.onStdout(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests. Retry after 45s' }) + '\n');
  const rlRes = rlRun.output.finish(1, '', '');
  assert.equal(rlRes.ok, false);
  assert.equal(rlRes.rateLimited, true);
});
