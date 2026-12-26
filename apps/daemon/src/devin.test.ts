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

test('DevinExecutor delivers long (>16KB, threshold+1, multiline) and leading-dash prompts via stdin', () => {
  const exec = new DevinExecutor({ command: { command: process.execPath, args: [] } });

  const exactThreshold = 'a'.repeat(8_000);
  const boundaryRun = exec.prepare(makeTask({ prompt: exactThreshold }), () => undefined);
  assert.equal(boundaryRun.stdin, undefined);
  assert.equal(boundaryRun.args[boundaryRun.args.indexOf('-p') + 1], exactThreshold);

  const overThreshold = 'b'.repeat(8_001);
  const overRun = exec.prepare(makeTask({ prompt: overThreshold }), () => undefined);
  assert.equal(overRun.stdin, overThreshold);
  assert.equal(overRun.args[overRun.args.indexOf('-p') + 1], '');

  const longPrompt = 'x'.repeat(20_000);
  const longRun = exec.prepare(makeTask({ prompt: longPrompt }), () => undefined);
  assert.equal(longRun.stdin, longPrompt);
  assert.equal(longRun.args[longRun.args.indexOf('-p') + 1], '');

  const longMultiline = Array.from({ length: 400 }, (_, i) => `line-${i}: ${'m'.repeat(40)}`).join('\n');
  assert.ok(longMultiline.length > 16_384);
  const longMultilineRun = exec.prepare(makeTask({ prompt: longMultiline }), () => undefined);
  assert.equal(longMultilineRun.stdin, longMultiline);
  assert.equal(longMultilineRun.args[longMultilineRun.args.indexOf('-p') + 1], '');

  for (const prompt of ['--help', '-p foo', '--json', '-', '-v\nsecond line']) {
    const run = exec.prepare(makeTask({ prompt }), () => undefined);
    assert.equal(run.stdin, prompt, `leading-dash prompt must go via stdin: ${JSON.stringify(prompt)}`);
    const pIndex = run.args.indexOf('-p');
    assert.ok(pIndex >= 0);
    assert.equal(run.args[pIndex + 1], '');
    assert.deepEqual(run.args.slice(pIndex), ['-p', ''], `leading-dash prompt must not leak after -p: ${JSON.stringify(prompt)}`);
  }

  // Current implementation only switches to stdin for length > 8000 or leading '-'.
  const shortMultiline = 'first line\nsecond line';
  const shortMultilineRun = exec.prepare(makeTask({ prompt: shortMultiline }), () => undefined);
  assert.equal(shortMultilineRun.stdin, undefined);
  assert.equal(shortMultilineRun.args[shortMultilineRun.args.indexOf('-p') + 1], shortMultiline);
});

test('DevinExecutor blocks restricted env overrides case-insensitively and rejects invalid keys/values', (t) => {
  const blockedKeys = [
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'PATH',
    'PATHEXT',
    'COMSPEC',
    'SHELL',
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'DEVIN_API_KEY',
  ] as const;

  const savedEnv = new Map<string, string | undefined>();
  for (const key of blockedKeys) {
    savedEnv.set(key, process.env[key]);
  }
  t.after(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  for (const key of ['DEVIN_API_KEY', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
    delete process.env[key];
  }

  const exec = new DevinExecutor({ command: { command: process.execPath, args: [] } });
  const poisoned = 'POISONED_VALUE_SHOULD_NOT_PASS';
  const extraEnv: Record<string, string> = {
    DEVIN_API_KEY: poisoned,
    devin_api_key: poisoned,
    NODE_OPTIONS: '--require=/tmp/evil.js',
    node_options: '--require=/tmp/evil.js',
    LD_PRELOAD: '/tmp/evil.so',
    ld_preload: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/evil-lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dylib',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    PATH: '/tmp/evil-bin',
    path: '/tmp/evil-bin',
    PATHEXT: '.EVIL',
    COMSPEC: 'evil.exe',
    SHELL: '/tmp/evil-sh',
    '': poisoned,
    'BAD=KEY': poisoned,
    'BAD\nKEY': poisoned,
    'BAD\rKEY': poisoned,
    'BAD\x00KEY': poisoned,
    'BAD\x7fKEY': poisoned,
    NULL_BYTE_VAL: `ok\0${poisoned}`,
    CUSTOM_SAFE_FLAG: 'allowed',
  };
  (extraEnv as Record<string, unknown>).NON_STRING_VAL = 12345;

  const run = exec.prepare(
    makeTask({ effort: 'high;rm -rf /' }),
    () => undefined,
    undefined,
    undefined,
    { mcpConfig: { args: [], env: extraEnv } },
  );

  const env = run.env ?? {};
  for (const key of ['DEVIN_API_KEY', 'devin_api_key', 'NODE_OPTIONS', 'node_options', 'LD_PRELOAD', 'ld_preload', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
    assert.equal(env[key], undefined, `blocked env key must not be injected: ${key}`);
  }
  assert.notEqual(env.PATH, '/tmp/evil-bin');
  assert.equal(env.path, undefined);
  assert.notEqual(env.PATHEXT, '.EVIL');
  assert.notEqual(env.COMSPEC, 'evil.exe');
  assert.notEqual(env.SHELL, '/tmp/evil-sh');
  assert.equal(env[''], undefined);
  assert.equal(env['BAD=KEY'], undefined);
  assert.equal(env['BAD\nKEY'], undefined);
  assert.equal(env['BAD\rKEY'], undefined);
  assert.equal(env['BAD\x00KEY'], undefined);
  assert.equal(env['BAD\x7fKEY'], undefined);
  assert.equal(env.NULL_BYTE_VAL, undefined);
  assert.equal(env.NON_STRING_VAL, undefined);
  assert.equal(env.DEVIN_REASONING_EFFORT, undefined);
  assert.equal(env.CUSTOM_SAFE_FLAG, 'allowed');
});
