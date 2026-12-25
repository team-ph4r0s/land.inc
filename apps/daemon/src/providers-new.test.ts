import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_ADVANCED, DEFAULT_SETTINGS, type LandSettings, type Task } from '@land/protocol';
import { GeminiExecutor } from './executors/gemini.ts';
import { buildMcpLaunchConfig, escapeTomlString } from './executors/mcp-wire.ts';
import { DEFAULT_OLLAMA_BASE_URL, OllamaExecutor, validateOllamaUrl } from './executors/ollama.ts';
import { mcpEntry } from './mcp-runtime.ts';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    prompt: 'Hello world',
    cwd: tmpdir(),
    executor: 'gemini',
    model: 'gemini-2.5-pro',
    access: 'read',
    status: 'starting',
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeTempRuntime(t: { after: (fn: () => void) => void }): { runtimeDir: string; entryPath: string } {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'land-mcp-rt-'));
  t.after(() => {
    rmSync(runtimeDir, { recursive: true, force: true });
  });
  const entryPath = mcpEntry(runtimeDir);
  mkdirSync(join(entryPath, '..'), { recursive: true });
  writeFileSync(entryPath, '// stub mcp entry\n', 'utf8');
  return { runtimeDir, entryPath };
}

function makeSettings(enabledOverrides: Partial<LandSettings['mcp']['enabled']> = {}): LandSettings {
  return {
    ...DEFAULT_SETTINGS,
    mcp: {
      ...DEFAULT_SETTINGS.mcp,
      enabled: {
        ...DEFAULT_SETTINGS.mcp.enabled,
        ...enabledOverrides,
      },
    },
    security: { ...DEFAULT_SETTINGS.security },
  };
}

function ndjsonResponse(lines: string[], status = 200, splitSize?: number): Response {
  const payload = lines.join('\n') + '\n';
  const bytes = new TextEncoder().encode(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!splitSize || splitSize <= 0) {
        controller.enqueue(bytes);
      } else {
        for (let i = 0; i < bytes.byteLength; i += splitSize) {
          controller.enqueue(bytes.subarray(i, Math.min(i + splitSize, bytes.byteLength)));
        }
      }
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'Content-Type': 'application/x-ndjson' } });
}

test('GeminiExecutor metadata, prepare args, stdin fallback, and validation', () => {
  const executor = new GeminiExecutor({ command: { command: 'fake-gemini', args: [] } });
  assert.equal(executor.id, 'gemini');
  assert.equal(executor.streamMode, 'parsed');
  assert.deepEqual(executor.capabilities(), ['stream', 'resume', 'cli']);
  assert.equal(executor.sessionOf('gemini:abcd1234-5678'), 'abcd1234-5678');
  assert.equal(executor.sessionOf('codex:abcd1234-5678'), undefined);

  const shortRun = executor.prepare(
    makeTask({ prompt: 'Summarize code', access: 'write' }),
    () => undefined,
    'sess-12345678',
    10_000,
    { advanced: { ...DEFAULT_ADVANCED, cliFlags: ['--debug', '--unsafe-flag'] } },
  );
  assert.deepEqual(shortRun.args, [
    '-p', 'Summarize code',
    '--output-format', 'stream-json',
    '-m', 'gemini-2.5-pro',
    '--approval-mode', 'auto_edit',
    '--resume', 'sess-12345678',
    '--debug',
  ]);
  assert.equal(shortRun.stdin, undefined);
  assert.equal(shortRun.agentId, 'gemini:sess-12345678');

  const longPrompt = 'a'.repeat(8_001);
  const longRun = executor.prepare(makeTask({ prompt: longPrompt, access: 'read' }), () => undefined);
  assert.equal(longRun.args[1], '');
  assert.equal(longRun.stdin, longPrompt);
  assert.ok(longRun.args.includes('plan'));

  const dashPrompt = '-not-a-flag';
  const dashRun = executor.prepare(makeTask({ prompt: dashPrompt }), () => undefined);
  assert.equal(dashRun.args[1], '');
  assert.equal(dashRun.stdin, dashPrompt);

  assert.throws(() => executor.prepare(makeTask({ model: '' }), () => undefined), /модели/);
  assert.throws(() => executor.prepare(makeTask({ model: '-evil' }), () => undefined), /модели/);
  assert.throws(() => executor.prepare(makeTask({ model: 'gemini\0bad' }), () => undefined), /модели/);
  assert.throws(() => executor.prepare(makeTask(), () => undefined, '../bad'), /сессии/);
});

test('GeminiExecutor forwards safe mcpConfig, enforces env blocklist, and makes cleanup idempotent', () => {
  const executor = new GeminiExecutor({ command: { command: 'fake-gemini', args: [] } });
  let cleanupCalls = 0;
  const run = executor.prepare(
    makeTask(),
    () => undefined,
    undefined,
    10_000,
    {
      mcpConfig: {
        args: ['--safe-arg', 'bad\0arg', ''],
        env: {
          LAND_MCP_CONFIG_PATH: '/tmp/cfg.json',
          LAND_WORKSPACE_CWD: '/tmp/work',
          GEMINI_API_KEY: 'should-be-blocked',
          GOOGLE_API_KEY: 'should-be-blocked',
          NODE_OPTIONS: '--require /evil.js',
          node_options: '--require /evil-lower.js',
          LD_PRELOAD: '/evil.so',
          DYLD_INSERT_LIBRARIES: '/evil.dylib',
          PATH: '/evil/bin',
          CLAUDECODE: '1',
          BAD_VALUE: 'val\0ue',
          'BAD=KEY': '1',
        },
        cleanup: () => {
          cleanupCalls += 1;
          if (cleanupCalls === 1) throw new Error('ignore cleanup error');
        },
      },
    },
  );

  assert.ok(run.args.includes('--safe-arg'));
  assert.ok(!run.args.some((a) => a.includes('\0') || a === ''));
  assert.equal(run.env?.LAND_MCP_CONFIG_PATH, '/tmp/cfg.json');
  assert.equal(run.env?.LAND_WORKSPACE_CWD, '/tmp/work');
  assert.notEqual(run.env?.GEMINI_API_KEY, 'should-be-blocked');
  assert.notEqual(run.env?.GOOGLE_API_KEY, 'should-be-blocked');
  assert.notEqual(run.env?.NODE_OPTIONS, '--require /evil.js');
  assert.equal(run.env?.node_options, undefined);
  assert.notEqual(run.env?.LD_PRELOAD, '/evil.so');
  assert.notEqual(run.env?.DYLD_INSERT_LIBRARIES, '/evil.dylib');
  assert.notEqual(run.env?.PATH, '/evil/bin');
  assert.equal(run.env?.CLAUDECODE, undefined);
  assert.equal(run.env?.BAD_VALUE, undefined);
  assert.equal(run.env?.['BAD=KEY'], undefined);

  assert.ok(run.cleanup);
  assert.doesNotThrow(() => run.cleanup?.());
  assert.doesNotThrow(() => run.cleanup?.());
  assert.equal(cleanupCalls, 1);
});

test('GeminiExecutor parser handles stream-json deltas, warnings, errors, and plain fallback', () => {
  const executor = new GeminiExecutor({ command: { command: 'fake-gemini', args: [] } });
  const agents: string[] = [];
  const deltas: string[] = [];
  const run = executor.prepare(makeTask(), (id) => agents.push(id));
  run.output.bindStreamDelta?.((delta) => deltas.push(delta));

  run.output.onStdout(JSON.stringify({ type: 'init', session_id: 'session-abc12345' }) + '\n');
  run.output.onStdout(JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Hel' }));
  run.output.onStdout('\n' + JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'lo' }) + '\n');
  run.output.onStdout(JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello!' }) + '\n');
  run.output.onStdout(JSON.stringify({ type: 'error', severity: 'warning', message: 'soft warning' }) + '\n');
  run.output.onStdout(JSON.stringify({ type: 'result', status: 'success', response: 'Hello!' }) + '\n');

  assert.deepEqual(agents, ['gemini:session-abc12345']);
  assert.deepEqual(deltas, ['Hel', 'lo', '!']);
  assert.equal(run.output.last(), 'Hello!');
  assert.deepEqual(run.output.finish(0, '', ''), { ok: true, text: 'Hello!' });

  const errorRun = executor.prepare(makeTask(), () => undefined);
  errorRun.output.onStdout(JSON.stringify({ type: 'error', severity: 'error', message: 'rate limit hit' }) + '\n');
  const failed = errorRun.output.finish(0, '', '');
  assert.equal(failed.ok, false);
  assert.match(failed.text ?? '', /лимит/i);

  const rawErrorRun = executor.prepare(makeTask(), () => undefined);
  rawErrorRun.output.onStdout(JSON.stringify({ type: 'error', severity: 'error', message: 'custom backend failure' }) + '\n');
  const rawFailed = rawErrorRun.output.finish(0, '', '');
  assert.equal(rawFailed.ok, false);
  assert.match(rawFailed.text ?? '', /custom backend failure/i);

  const resultErrorRun = executor.prepare(makeTask(), () => undefined);
  resultErrorRun.output.onStdout(JSON.stringify({ type: 'result', status: 'error', error: { message: 'boom' } }) + '\n');
  const failedResult = resultErrorRun.output.finish(0, '', '');
  assert.equal(failedResult.ok, false);
  assert.match(failedResult.text ?? '', /boom/);

  const plainDeltas: string[] = [];
  const plainRun = executor.prepare(makeTask(), () => undefined);
  plainRun.output.bindStreamDelta?.((delta) => plainDeltas.push(delta));
  plainRun.output.onStdout('first line\nsecond line');
  assert.deepEqual(plainRun.output.finish(0, '', ''), { ok: true, text: 'first line\nsecond line' });
  assert.deepEqual(plainDeltas, ['first line', '\nsecond line']);
});

test('validateOllamaUrl enforces SSRF, scheme, credential, port, and query restrictions', () => {
  assert.equal(validateOllamaUrl(undefined), DEFAULT_OLLAMA_BASE_URL);
  assert.equal(validateOllamaUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(validateOllamaUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(validateOllamaUrl('https://ollama.example.com/api/'), 'https://ollama.example.com/api');

  const blocked = [
    'http://169.254.169.254/',
    'http://169.254.170.2/latest/meta-data',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://100.100.100.200/',
    'http://metadata.google.internal/',
    'http://metadata.azure.internal/',
    'http://[fd00:ec2::254]/',
    'file:///etc/passwd',
    'ftp://127.0.0.1:11434',
    'javascript:alert(1)',
    'http://user:pass@127.0.0.1:11434',
    'http://127.0.0.1:11434?token=secret',
    'http://127.0.0.1:11434#fragment',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'not-a-url',
  ];

  for (const url of blocked) {
    assert.throws(() => validateOllamaUrl(url), `expected URL to be rejected: ${url}`);
  }
});

test('OllamaExecutor streams NDJSON via mocked fetchImpl, respects captureLimit, and handles errors', async () => {
  let capturedUrl = '';
  let capturedRedirect: RequestRedirect | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedRedirect = init?.redirect;
    return ndjsonResponse([
      JSON.stringify({ message: { content: 'Привет, ' }, done: false }),
      JSON.stringify({ message: { content: 'мир!' }, done: false }),
      JSON.stringify({ done: true }),
    ], 200, 11);
  };

  const executor = new OllamaExecutor({ baseUrl: () => 'http://127.0.0.1:11434', fetchImpl });
  assert.equal(executor.id, 'ollama');
  assert.equal(executor.streamMode, 'parsed');
  assert.deepEqual(executor.capabilities(), ['http', 'stream', 'local', 'free']);

  const agents: string[] = [];
  const deltas: string[] = [];
  const run = executor.prepare(
    makeTask({ executor: 'ollama', model: 'qwen2.5-coder:7b', prompt: 'Hi' }),
    (id) => agents.push(id),
    undefined,
    100,
  );
  assert.ok(run.httpRun);

  const result = await new Promise<{ ok: boolean; text?: string }>((resolve) => {
    run.httpRun?.start((d) => deltas.push(d), resolve, new AbortController().signal);
  });

  assert.equal(capturedUrl, 'http://127.0.0.1:11434/api/chat');
  assert.equal(capturedRedirect, 'error');
  assert.deepEqual(agents, ['ollama:qwen2.5-coder:7b']);
  assert.equal(deltas.join(''), 'Привет, мир!');
  assert.deepEqual(result, { ok: true, text: 'Привет, мир!' });

  const errorExec = new OllamaExecutor({
    fetchImpl: async () => ndjsonResponse([JSON.stringify({ error: 'model missing not found' })]),
  });
  const errRun = errorExec.prepare(makeTask({ executor: 'ollama', model: 'missing' }), () => undefined);
  const errResult = await new Promise<{ ok: boolean; text?: string }>((resolve) => {
    errRun.httpRun?.start(() => undefined, resolve, new AbortController().signal);
  });
  assert.equal(errResult.ok, false);
  assert.match(errResult.text ?? '', /ollama pull missing/);

  const notFoundExec = new OllamaExecutor({
    fetchImpl: async () => new Response(JSON.stringify({ error: 'not found' }), { status: 404 }),
  });
  const nfRun = notFoundExec.prepare(makeTask({ executor: 'ollama', model: 'llama3' }), () => undefined);
  const nfResult = await new Promise<{ ok: boolean; text?: string }>((resolve) => {
    nfRun.httpRun?.start(() => undefined, resolve, new AbortController().signal);
  });
  assert.equal(nfResult.ok, false);
  assert.match(nfResult.text ?? '', /ollama pull llama3/);

  const blockedExec = new OllamaExecutor({ baseUrl: () => 'http://[::ffff:a9fe:a9fe]/' });
  assert.throws(() => blockedExec.prepare(makeTask({ executor: 'ollama', model: 'llama3' }), () => undefined));
  const blockedStatus = await blockedExec.statusAsync();
  assert.equal(blockedStatus.available, false);
});

test('OllamaExecutor supports AbortSignal cancellation before and during stream', async () => {
  const executor = new OllamaExecutor({
    fetchImpl: async () => assert.fail('fetch must not run when already aborted'),
  });
  const preAborted = new AbortController();
  preAborted.abort();
  const run1 = executor.prepare(makeTask({ executor: 'ollama', model: 'llama3' }), () => undefined);
  const res1 = await new Promise<{ ok: boolean; text?: string }>((resolve) => {
    run1.httpRun?.start(() => undefined, resolve, preAborted.signal);
  });
  assert.equal(res1.ok, false);
  assert.match(res1.text ?? '', /отмен/);

  const midController = new AbortController();
  const streamingExec = new OllamaExecutor({
    fetchImpl: async (_input, init) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ message: { content: 'part' } }) + '\n'));
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              controller.error(err);
            });
          },
        }),
        { status: 200 },
      );
    },
  });
  const run2 = streamingExec.prepare(makeTask({ executor: 'ollama', model: 'llama3' }), () => undefined);
  const res2 = await new Promise<{ ok: boolean; text?: string }>((resolve) => {
    run2.httpRun?.start(() => {
      midController.abort();
    }, resolve, midController.signal);
  });
  assert.equal(res2.ok, false);
  assert.match(res2.text ?? '', /отмен/);
});

test('OllamaExecutor statusAsync parses /api/tags models', async () => {
  const executor = new OllamaExecutor({
    fetchImpl: async () =>
      new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }, { model: 'llama3.2:3b' }, { name: 'qwen2.5:7b' }] }), {
        status: 200,
      }),
  });
  const status = await executor.statusAsync();
  assert.equal(status.available, true);
  assert.deepEqual(
    status.models.map((m) => m.id),
    ['qwen2.5:7b', 'llama3.2:3b'],
  );
  const auth = await executor.checkAuthAsync();
  assert.equal(auth.state, 'authenticated');
});

test('escapeTomlString escapes Windows backslashes, quotes, and control characters', () => {
  assert.equal(escapeTomlString('C:\\Users\\demo\\"proj"'), 'C:\\\\Users\\\\demo\\\\\\"proj\\"');
  assert.equal(escapeTomlString('a\nb\tc\rd\be\f'), 'a\\nb\\tc\\rd\\be\\f');
  assert.equal(escapeTomlString('\x00\x1f'), '\\u0000\\u001F');
});

test('buildMcpLaunchConfig builds provider configs without leaking secrets and cleans up temp files', (t) => {
  const { runtimeDir, entryPath } = makeTempRuntime(t);
  const workspace = mkdtempSync(join(tmpdir(), 'land-mcp-ws-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const savedSecrets: Record<string, string | undefined> = {};
  const secretKeys = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY'];
  for (const key of secretKeys) {
    savedSecrets[key] = process.env[key];
    process.env[key] = `top-secret-${key}`;
  }
  t.after(() => {
    for (const key of secretKeys) {
      if (savedSecrets[key] === undefined) delete process.env[key];
      else process.env[key] = savedSecrets[key];
    }
  });

  const settings = makeSettings();

  // Ollama never gets MCP launch config.
  assert.equal(buildMcpLaunchConfig('ollama', workspace, runtimeDir, settings), undefined);
  assert.equal(buildMcpLaunchConfig('claude', workspace, runtimeDir, settings, false), undefined);
  assert.equal(buildMcpLaunchConfig('claude', workspace, join(runtimeDir, 'missing'), settings), undefined);

  // Claude: inline JSON --mcp-config.
  const claude = buildMcpLaunchConfig('claude', workspace, runtimeDir, settings, ['markitdown']);
  assert.ok(claude?.args);
  assert.equal(claude.args[0], '--mcp-config');
  const claudeParsed = JSON.parse(claude.args[1]) as { mcpServers: { land: { command: string; args: string[]; env: Record<string, string> } } };
  assert.equal(claudeParsed.mcpServers.land.command, process.execPath);
  assert.deepEqual(claudeParsed.mcpServers.land.args, [entryPath, 'markitdown']);
  assert.equal(claudeParsed.mcpServers.land.env.LAND_WORKSPACE_CWD, workspace);
  assert.ok(!claude.args[1].includes('top-secret-'));

  // Codex: TOML-escaped -c flags.
  const trickyCwd = `${workspace}\\quote"dir`;
  const codex = buildMcpLaunchConfig('codex', trickyCwd, runtimeDir, settings);
  assert.ok(codex?.args);
  const joinedCodex = codex.args.join('\n');
  assert.ok(joinedCodex.includes(`mcp_servers.land.env.LAND_WORKSPACE_CWD="${escapeTomlString(trickyCwd)}"`));
  assert.ok(!joinedCodex.includes('top-secret-'));

  // Gemini & Antigravity: temp file created with 0o600 and idempotent cleanup.
  for (const provider of ['gemini', 'antigravity'] as const) {
    const cfg = buildMcpLaunchConfig(provider, workspace, runtimeDir, settings);
    assert.ok(cfg?.env?.LAND_MCP_CONFIG_PATH);
    assert.ok(cfg.cleanup);
    if (provider === 'gemini') {
      assert.equal(cfg.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, cfg.env.LAND_MCP_CONFIG_PATH);
    } else {
      assert.equal(cfg.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, undefined);
    }
    const tempPath = cfg.env.LAND_MCP_CONFIG_PATH;
    assert.equal(existsSync(tempPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(tempPath).mode & 0o777, 0o600);
    }
    const content = readFileSync(tempPath, 'utf8');
    assert.ok(!content.includes('top-secret-'));
    assert.ok(!JSON.stringify(cfg.env).includes('top-secret-'));
    const parsed = JSON.parse(content) as { mcpServers: { land: { env: Record<string, string> } } };
    assert.equal(parsed.mcpServers.land.env.LAND_WORKSPACE_CWD, workspace);

    cfg.cleanup();
    assert.equal(existsSync(tempPath), false);
    assert.doesNotThrow(() => cfg.cleanup?.());
  }
});
