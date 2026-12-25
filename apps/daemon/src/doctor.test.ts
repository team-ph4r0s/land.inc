import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_SETTINGS, type Executor as ExecutorId, type LandSettings, type McpStatus, type ModelOption } from '@land/protocol';
import { DoctorService, providerExecutors } from './doctor.ts';
import type { AuthCheckResult, Command, Executor, ExecutorStatus, PreparedRun } from './executors/types.ts';
import type { McpService } from './mcp.ts';
import type { ModelCatalogService } from './model-catalog.ts';

const ALL_EXECUTORS: readonly ExecutorId[] = ['claude', 'codex', 'antigravity', 'gemini', 'ollama', 'devin'];
const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;

function createTempDir(t: TestContext, prefix = 'land-doctor-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeCli(dir: string, filename: string, version: string): Command {
  const scriptPath = join(dir, filename);
  writeFileSync(scriptPath, `console.log(${JSON.stringify(version)});\n`, 'utf8');
  return { command: process.execPath, args: [scriptPath] };
}

function cloneSettings(overrides?: {
  antigravityPath?: string;
  ollamaBaseUrl?: string;
}): LandSettings {
  return {
    ...DEFAULT_SETTINGS,
    providers: {
      ...DEFAULT_SETTINGS.providers,
      claude: { ...DEFAULT_SETTINGS.providers.claude },
      codex: { ...DEFAULT_SETTINGS.providers.codex },
      antigravity: {
        ...DEFAULT_SETTINGS.providers.antigravity,
        ...(overrides?.antigravityPath !== undefined ? { pathOverride: overrides.antigravityPath } : {}),
      },
      gemini: { ...DEFAULT_SETTINGS.providers.gemini },
      ollama: {
        ...DEFAULT_SETTINGS.providers.ollama,
        ...(overrides?.ollamaBaseUrl !== undefined ? { baseUrl: overrides.ollamaBaseUrl } : {}),
      },
    },
  };
}

interface MockExecutorOverrides {
  command?: () => Command | undefined;
  status?: () => ExecutorStatus;
  statusAsync?: () => Promise<ExecutorStatus>;
  checkAuthAsync?: () => Promise<AuthCheckResult>;
  capabilities?: () => string[];
  refresh?: () => void;
}

function createMockExecutor(id: ExecutorId, overrides: MockExecutorOverrides = {}): Executor {
  const fallbackStatus: ExecutorStatus = { available: true, models: [] };
  return {
    id,
    command: overrides.command ?? (() => undefined),
    status: overrides.status ?? (() => fallbackStatus),
    ...(overrides.statusAsync ? { statusAsync: overrides.statusAsync } : {}),
    ...(overrides.checkAuthAsync ? { checkAuthAsync: overrides.checkAuthAsync } : {}),
    ...(overrides.capabilities ? { capabilities: overrides.capabilities } : {}),
    ...(overrides.refresh ? { refresh: overrides.refresh } : {}),
    prepare(): PreparedRun {
      throw new Error('prepare не должен вызываться в тестах DoctorService');
    },
  };
}

function createMockCatalog(
  models: ModelOption[] = [],
  notes: Partial<Record<ExecutorId, string>> = {},
): ModelCatalogService {
  let rescans = 0;
  return {
    get: () => ({ models, notes, updatedAt: Date.now() }),
    rescan: async () => {
      rescans += 1;
      return { models, notes, updatedAt: Date.now() };
    },
    get rescanCount() {
      return rescans;
    },
  } as unknown as ModelCatalogService;
}

function createMockMcp(statuses: McpStatus[] = []): McpService {
  return {
    status: () => statuses,
    install: async () => undefined,
  } as unknown as McpService;
}

test('providerExecutors returns all five executor IDs and forwards catalogNote', async (t) => {
  const dir = createTempDir(t, 'land-doctor-exec-');
  const fakeAgy = createFakeCli(dir, 'agy.mjs', '1.4.2');
  const agyPath = fakeAgy.args[0];

  let catalogNoteCalls = 0;
  const expectedNote = 'Каталог моделей временно недоступен';
  let ollamaFetchCalls = 0;
  const ollamaFetch: typeof fetch = async () => {
    ollamaFetchCalls += 1;
    return new Response(JSON.stringify({ models: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const settings = cloneSettings({
    antigravityPath: agyPath,
    ollamaBaseUrl: 'http://127.0.0.1:11434',
  });

  const executors = providerExecutors(() => settings, {
    catalogNote: () => {
      catalogNoteCalls += 1;
      return expectedNote;
    },
    ollamaFetch,
  });

  assert.deepEqual(executors.map((item) => item.id), ALL_EXECUTORS);

  const antigravity = executors.find((item) => item.id === 'antigravity');
  assert.ok(antigravity, 'antigravity executor must exist');
  const agyStatus = antigravity.status();
  assert.equal(agyStatus.available, false);
  assert.equal(agyStatus.note, expectedNote);
  assert.ok(catalogNoteCalls >= 1, 'catalogNote callback must be invoked');

  const ollama = executors.find((item) => item.id === 'ollama');
  assert.ok(ollama?.statusAsync, 'ollama executor must expose statusAsync');
  const ollamaStatus = await ollama.statusAsync();
  assert.equal(ollamaStatus.available, true);
  assert.equal(ollamaFetchCalls, 1);
});

test('DoctorService.providersAsync returns all 6 providers with auth, authDetail, and capabilities', async (t) => {
  const dir = createTempDir(t, 'land-doctor-providers-');
  const fakeClaude = createFakeCli(dir, 'claude.mjs', '2.1.0');
  const claudeCaps = ['streaming', 'resume'];

  const executors: Executor[] = [
    createMockExecutor('claude', {
      command: () => fakeClaude,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', detail: 'Активная сессия' }),
      capabilities: () => claudeCaps,
    }),
    createMockExecutor('codex', {
      command: () => undefined,
      statusAsync: async () => ({ available: false, models: [], note: 'CLI не установлен' }),
      checkAuthAsync: async () => ({ state: 'unauthenticated', detail: 'Не должен вызываться' }),
      capabilities: () => ['resume'],
    }),
    createMockExecutor('antigravity', {
      command: () => fakeClaude,
      statusAsync: async () => ({ available: false, models: [], note: 'Требуется вход' }),
      checkAuthAsync: async () => ({ state: 'unauthenticated', detail: 'Выполните agy login' }),
      capabilities: () => ['streaming'],
    }),
    createMockExecutor('gemini', {
      command: () => fakeClaude,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'unknown', detail: 'Проверка не завершена' }),
      capabilities: () => ['streaming'],
    }),
    createMockExecutor('ollama', {
      command: () => undefined,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', authMode: 'local', detail: 'Локальный сервер доступен' }),
      capabilities: () => ['local-http'],
    }),
    createMockExecutor('devin', {
      command: () => fakeClaude,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', authMode: 'subscription-cli', detail: 'Локальный профиль Devin CLI' }),
      capabilities: () => ['stream', 'resume', 'cli'],
    }),
  ];

  const doctor = new DoctorService(dir, executors, createMockCatalog(), createMockMcp());
  const providers = await doctor.providersAsync();

  assert.deepEqual(providers.map((item) => item.executor), ALL_EXECUTORS);

  const byId = new Map(providers.map((item) => [item.executor, item]));
  const claude = byId.get('claude');
  assert.ok(claude);
  assert.equal(claude.available, true);
  assert.equal(claude.version, '2.1.0');
  assert.equal(claude.auth, 'authenticated');
  assert.equal(claude.authDetail, 'Активная сессия');
  assert.deepEqual(claude.capabilities, ['streaming', 'resume']);

  claude.capabilities?.push('mutated');
  assert.deepEqual(claudeCaps, ['streaming', 'resume']);

  const antigravity = byId.get('antigravity');
  assert.ok(antigravity);
  assert.equal(antigravity.auth, 'unauthenticated');
  assert.equal(antigravity.authDetail, 'Выполните agy login');
  assert.deepEqual(antigravity.capabilities, ['streaming']);

  const gemini = byId.get('gemini');
  assert.ok(gemini);
  assert.equal(gemini.auth, 'unknown');
  assert.equal(gemini.authDetail, 'Проверка не завершена');

  const ollama = byId.get('ollama');
  assert.ok(ollama);
  assert.equal(ollama.available, true);
  assert.equal(ollama.auth, 'authenticated');
  assert.equal(ollama.authDetail, 'Локальный сервер доступен');
  assert.deepEqual(ollama.capabilities, ['local-http']);
});

test('DoctorService.providersAsync caches results until force is true and deduplicates concurrent calls', async (t) => {
  const dir = createTempDir(t, 'land-doctor-cache-');
  const fakeCmd = createFakeCli(dir, 'claude.mjs', '1.0.0');
  let statusCalls = 0;
  let authCalls = 0;
  let releaseProbe: (() => void) | undefined;

  const executors: Executor[] = ALL_EXECUTORS.map((id) =>
    createMockExecutor(id, {
      command: () => (id === 'ollama' ? undefined : fakeCmd),
      statusAsync: async () => {
        if (id === 'claude') {
          statusCalls += 1;
          await new Promise<void>((resolve) => {
            releaseProbe = resolve;
          });
        }
        return { available: true, models: [] };
      },
      checkAuthAsync: async () => {
        if (id === 'claude') authCalls += 1;
        return { state: 'authenticated', detail: 'ok' };
      },
    }),
  );

  const doctor = new DoctorService(dir, executors, createMockCatalog(), createMockMcp(), {
    providersCacheTtlMs: 60_000,
  });

  const first = doctor.providersAsync();
  const second = doctor.providersAsync();

  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(releaseProbe, 'probe resolver should be captured');
  releaseProbe();

  const [res1, res2] = await Promise.all([first, second]);
  assert.equal(res1, res2);
  assert.equal(statusCalls, 1);
  assert.equal(authCalls, 1);

  const cached = await doctor.providersAsync();
  assert.equal(cached, res1);
  assert.equal(statusCalls, 1);
  assert.equal(authCalls, 1);

  const forcedPromise = doctor.providersAsync(true);
  await new Promise((resolve) => setImmediate(resolve));
  releaseProbe();
  await forcedPromise;

  assert.equal(statusCalls, 2);
  assert.equal(authCalls, 2);
});

test('DoctorService.providersAsync isolates throwing executors so healthy providers succeed', async (t) => {
  const dir = createTempDir(t, 'land-doctor-isolate-');
  const fakeCmd = createFakeCli(dir, 'ok.mjs', '3.0.0');

  const executors: Executor[] = [
    createMockExecutor('claude', {
      command: () => {
        throw new Error('boom in command()');
      },
      capabilities: () => ['streaming'],
    }),
    createMockExecutor('codex', {
      command: () => fakeCmd,
      statusAsync: async () => {
        throw new Error('boom in statusAsync()');
      },
      checkAuthAsync: async () => {
        throw new Error('boom in checkAuthAsync()');
      },
    }),
    createMockExecutor('antigravity', {
      command: () => fakeCmd,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', detail: 'Готов' }),
    }),
    createMockExecutor('gemini', {
      command: () => fakeCmd,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', detail: 'Готов' }),
    }),
    createMockExecutor('ollama', {
      command: () => undefined,
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', detail: 'Сервер работает' }),
    }),
  ];

  const doctor = new DoctorService(dir, executors, createMockCatalog(), createMockMcp());
  const providers = await doctor.providersAsync();
  const byId = new Map(providers.map((item) => [item.executor, item]));

  assert.equal(providers.length, 5);
  assert.equal(byId.get('claude')?.available, false);
  assert.equal(byId.get('claude')?.note, 'Не удалось проверить состояние провайдера');
  assert.deepEqual(byId.get('claude')?.capabilities, ['streaming']);

  assert.equal(byId.get('codex')?.available, true);
  assert.equal(byId.get('codex')?.auth, undefined);

  assert.equal(byId.get('antigravity')?.available, true);
  assert.equal(byId.get('antigravity')?.auth, 'authenticated');
  assert.equal(byId.get('gemini')?.available, true);
  assert.equal(byId.get('ollama')?.available, true);
});

test('DoctorService.providersAsync skips checkAuthAsync when a non-HTTP CLI is unavailable', async (t) => {
  const dir = createTempDir(t, 'land-doctor-skip-auth-');
  const cliAuthCalls = new Map<ExecutorId, number>();

  const executors: Executor[] = ALL_EXECUTORS.map((id) =>
    createMockExecutor(id, {
      command: () => undefined,
      statusAsync: async () => ({
        available: id === 'ollama',
        models: [],
        note: id === 'ollama' ? undefined : 'CLI не найден',
      }),
      checkAuthAsync: async () => {
        cliAuthCalls.set(id, (cliAuthCalls.get(id) ?? 0) + 1);
        return { state: 'authenticated', detail: 'Проверено' };
      },
    }),
  );

  const doctor = new DoctorService(dir, executors, createMockCatalog(), createMockMcp());
  const providers = await doctor.providersAsync();
  const byId = new Map(providers.map((item) => [item.executor, item]));

  for (const id of ['claude', 'codex', 'antigravity', 'gemini'] as const) {
    assert.equal(cliAuthCalls.get(id) ?? 0, 0, `${id} must skip checkAuthAsync when unavailable`);
    assert.equal(byId.get(id)?.available, false);
    assert.equal(byId.get(id)?.auth, undefined);
  }
  assert.equal(cliAuthCalls.get('ollama'), 1, 'HTTP provider ollama must still check auth');
  assert.equal(byId.get('ollama')?.auth, 'authenticated');
});

test('DoctorService.run passes Node >= 24.0, includes models and land-home fix keys, and has clean Russian labels without emojis', async (t) => {
  const dir = createTempDir(t, 'land-doctor-run-');
  const missingHome = join(dir, 'missing-land-home');
  const fakeCmd = createFakeCli(dir, 'cli.mjs', '1.0.0');

  const executors: Executor[] = ALL_EXECUTORS.map((id) =>
    createMockExecutor(id, {
      command: () => (id === 'ollama' ? undefined : fakeCmd),
      statusAsync: async () => ({ available: true, models: [] }),
      checkAuthAsync: async () => ({ state: 'authenticated', detail: 'ok' }),
    }),
  );

  const catalog = createMockCatalog(
    [{ id: 'claude-test', label: 'Claude Test' }],
    { antigravity: 'Не удалось обновить каталог моделей' },
  );

  const doctor = new DoctorService(missingHome, executors, catalog, createMockMcp(), {
    daemonPort: 59_123,
    officePort: 59_124,
  });

  const checks = await doctor.run();
  const byId = new Map(checks.map((item) => [item.id, item]));

  const nodeCheck = byId.get('node');
  assert.ok(nodeCheck, 'node check must be present');
  const [majorStr = '0'] = process.versions.node.split('.');
  if (Number(majorStr) >= 24) {
    assert.equal(nodeCheck.status, 'ok');
  }
  assert.match(nodeCheck.detail, /24\.0/);

  const homeCheck = byId.get('land-home');
  assert.ok(homeCheck, 'land-home check must be present');
  assert.equal(homeCheck.status, 'fail');
  assert.equal(homeCheck.fix, 'land-home');

  const modelsCheck = byId.get('models');
  assert.ok(modelsCheck, 'models check must be present');
  assert.equal(modelsCheck.status, 'warn');
  assert.equal(modelsCheck.fix, 'models');

  assert.equal(byId.get('daemon')?.title, 'Демон');
  assert.equal(byId.get('ports')?.title, 'Порты');
  assert.equal(byId.get('land-home')?.title, 'Права на папку данных');
  assert.equal(byId.get('models')?.title, 'Каталог моделей');
  assert.equal(byId.get('disk')?.title, 'Свободное место');
  assert.equal(byId.get('network')?.title, 'Доступность DNS провайдеров');

  for (const id of ALL_EXECUTORS) {
    assert.equal(byId.get(`cli-${id}`)?.status, 'ok');
  }

  for (const check of checks) {
    assert.ok(check.title.trim().length > 0, `check ${check.id} title must be non-empty`);
    assert.ok(check.detail.trim().length > 0, `check ${check.id} detail must be non-empty`);
    assert.equal(EMOJI_PATTERN.test(check.title), false, `check ${check.id} title must not contain emojis`);
    assert.equal(EMOJI_PATTERN.test(check.detail), false, `check ${check.id} detail must not contain emojis`);
  }

  await doctor.fix('land-home');
  const checksAfterFix = await doctor.run();
  const homeAfterFix = checksAfterFix.find((item) => item.id === 'land-home');
  assert.equal(homeAfterFix?.status, 'ok');
  assert.equal(homeAfterFix?.fix, undefined);

  await assert.rejects(() => doctor.fix('nonexistent-fix'), /Неизвестное исправление/);
});
