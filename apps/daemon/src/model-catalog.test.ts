import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelCatalogService, codexModels, geminiModels, ollamaModels } from './model-catalog.ts';

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await delay(15);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test('catalog joins provider caches, profile configuration and ANSI-coloured agy listing, and caches until rescan', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-catalog-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const [codexHome, claudeHome, antigravityHome, geminiHome] = ['codex', 'claude', 'agy', 'gemini'].map((name) => join(root, name));
  for (const home of [codexHome, claudeHome, antigravityHome, geminiHome]) mkdirSync(home);
  writeFileSync(join(claudeHome, 'settings.json'), JSON.stringify({ model: 'my-model', env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6', ANTHROPIC_MODEL: 'env-model' } }));
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-test', display_name: 'GPT Test', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'max' }], default_reasoning_level: 'max' },
    { slug: 'hidden', visibility: 'hide' },
  ] }));
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-test"\nmodel_reasoning_effort = "low"\n[profiles.deep]\nmodel = "my-provider"\nmodel_reasoning_effort = "xhigh"\n[profiles.hidden]\nmodel = "hidden"\n');
  writeFileSync(join(antigravityHome, 'models.json'), JSON.stringify({ models: [{ id: 'cache-model', efforts: ['low'] }] }));
  const agy = join(root, 'модели CLI.mjs');
  writeFileSync(agy, 'if(process.argv[2]==="models") console.log("\\x1b[32mremote-test\\x1b[0m\\tRemote model");');
  const service = new ModelCatalogService({
    codexHome,
    claudeHome,
    antigravityHome,
    geminiHome,
    ollamaBaseUrl: 'http://169.254.169.254',
    antigravityCommand: () => ({ command: process.execPath, args: [agy] }),
    timeoutMs: 4000,
  });
  const { models } = await service.rescan();
  const find = (id: string) => models.find((model) => model.id === id);
  assert.deepEqual(find('gpt-test')?.efforts, ['medium', 'max']);
  assert.equal(find('gpt-test')?.defaultEffort, 'max');
  assert.deepEqual(find('my-provider')?.efforts, ['xhigh']);
  assert.equal(find('hidden'), undefined);
  assert.equal(find('my-model')?.origin, 'config');
  assert.equal(find('env-model')?.origin, 'config');
  assert.ok(find('opus')?.badges?.includes('alias'));
  assert.deepEqual(find('opus')?.efforts, ['low', 'medium', 'high']);
  assert.equal(find('claude-haiku-4-5')?.efforts, undefined);
  assert.equal(find('remote-test')?.origin, 'cli');
  assert.deepEqual(find('cache-model')?.efforts, ['low']);
  assert.equal(find('gemini-3.1-pro-high'), undefined);
  writeFileSync(agy, 'console.error("Please sign in to view available models"); process.exitCode=1;');
  assert.ok(service.get().models.some((model) => model.id === 'remote-test'));
  const rescanned = await service.rescan();
  assert.ok(rescanned.models.some((model) => model.executor === 'antigravity' && model.origin === 'builtin' && model.id === 'gemini-3.1-pro-high'));
  assert.ok(rescanned.models.some((model) => model.executor === 'antigravity' && model.origin === 'builtin' && model.id === 'gemini-2.5-pro'));
  assert.ok(rescanned.models.some((model) => model.executor === 'antigravity' && model.origin === 'builtin' && model.id === 'gemini-2.5-flash'));
  assert.match(rescanned.notes.antigravity ?? '', /agy login/);
});

test('codexModels keeps ChatGPT OAuth models visible and preserves root effort', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-codex-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const emptyHome = join(root, 'empty');
  mkdirSync(emptyHome);
  const builtins = codexModels(emptyHome);
  assert.ok(builtins.length > 0);
  assert.ok(builtins.every((entry) => entry.origin === 'builtin'));

  const oauthHome = join(root, 'oauth');
  mkdirSync(oauthHome);
  writeFileSync(join(oauthHome, 'models_cache.json'), JSON.stringify({
    models: [
      {
        slug: 'oauth-codex',
        display_name: 'OAuth Codex',
        supported_in_api: false,
        visibility: 'list',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        default_reasoning_level: 'high',
      },
      { slug: 'oauth-default-vis', supported_in_api: false },
      { slug: 'hidden-oauth', supported_in_api: false, visibility: 'hide' },
    ],
  }));
  writeFileSync(join(oauthHome, 'config.toml'), [
    'model = "root-custom"',
    'model_reasoning_effort = "high"',
    '[profiles.inherit-effort]',
    'model_reasoning_effort = "xhigh"',
    '[profiles.explicit-model]',
    'model = "explicit-custom"',
    '[profiles.hidden]',
    'model = "hidden-oauth"',
  ].join('\n'));
  const models = codexModels(oauthHome);
  const byId = new Map(models.map((entry) => [entry.id, entry]));

  assert.equal(byId.get('oauth-codex')?.origin, 'cache');
  assert.deepEqual(byId.get('oauth-codex')?.efforts, ['low', 'high']);
  assert.equal(byId.get('oauth-codex')?.defaultEffort, 'high');
  assert.equal(byId.get('oauth-default-vis')?.origin, 'cache');
  assert.equal(byId.get('hidden-oauth'), undefined);
  assert.equal(byId.get('root-custom')?.origin, 'config');
  assert.deepEqual(byId.get('root-custom')?.efforts, ['high', 'xhigh']);
  assert.equal(byId.get('explicit-custom')?.origin, 'config');
  assert.equal(byId.get('explicit-custom')?.efforts, undefined);

  const rootOnlyHome = join(root, 'root-only');
  mkdirSync(rootOnlyHome);
  writeFileSync(join(rootOnlyHome, 'config.toml'), 'model = "solo-root"\nmodel_reasoning_effort = "medium"\n');
  const rootOnly = codexModels(rootOnlyHome);
  assert.equal(rootOnly.length, 1);
  assert.equal(rootOnly[0].id, 'solo-root');
  assert.equal(rootOnly[0].origin, 'config');
  assert.deepEqual(rootOnly[0].efforts, ['medium']);
});

test('geminiModels returns builtins and appends valid configured models without duplicates', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-gemini-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const emptyHome = join(root, 'empty');
  mkdirSync(emptyHome);
  const builtins = geminiModels(emptyHome);
  assert.deepEqual(builtins.map((entry) => entry.id), ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  assert.ok(builtins.every((entry) => entry.executor === 'gemini' && entry.origin === 'builtin'));

  const nestedHome = join(root, 'nested');
  mkdirSync(nestedHome);
  writeFileSync(join(nestedHome, 'settings.json'), JSON.stringify({ model: { name: 'gemini-custom-exp' } }));
  const nested = geminiModels(nestedHome);
  const customNested = nested.find((entry) => entry.id === 'gemini-custom-exp');
  assert.equal(customNested?.executor, 'gemini');
  assert.equal(customNested?.origin, 'config');

  const flatHome = join(root, 'flat');
  mkdirSync(flatHome);
  writeFileSync(join(flatHome, 'settings.json'), JSON.stringify({ model: 'gemini-flat-custom' }));
  assert.equal(geminiModels(flatHome).find((entry) => entry.id === 'gemini-flat-custom')?.origin, 'config');

  const duplicateHome = join(root, 'dup');
  mkdirSync(duplicateHome);
  writeFileSync(join(duplicateHome, 'settings.json'), JSON.stringify({ model: 'gemini-2.5-pro' }));
  const dup = geminiModels(duplicateHome);
  assert.equal(dup.filter((entry) => entry.id === 'gemini-2.5-pro').length, 1);
  assert.equal(dup.find((entry) => entry.id === 'gemini-2.5-pro')?.origin, 'builtin');

  const invalidHome = join(root, 'invalid');
  mkdirSync(invalidHome);
  writeFileSync(join(invalidHome, 'settings.json'), JSON.stringify({ model: 'invalid model slug!' }));
  assert.equal(geminiModels(invalidHome).length, builtins.length);
});

test('ollamaModels enforces SSRF-safe baseUrl validation and handles HTTP discovery responses', async (t) => {
  const rejectedUrls = [
    'not-a-url',
    'file:///etc/passwd',
    'ftp://127.0.0.1:11434',
    'http://user:pass@127.0.0.1:11434',
    'http://127.0.0.1:11434?query=1',
    'http://127.0.0.1:11434#fragment',
    'http://169.254.169.254',
    'http://169.254.10.20',
    'http://metadata.google.internal',
    'http://sub.metadata.google.internal',
    'http://metadata.google.internal.',
    'http://metadata.goog',
    'http://100.100.100.200',
    'http://[fd00:ec2::254]',
    'http://[::ffff:169.254.169.254]',
  ];
  for (const url of rejectedUrls) {
    const result = await ollamaModels(url, 500);
    assert.deepEqual(result.models, [], `expected empty models for ${url}`);
    assert.ok(result.note && result.note.length > 0, `expected note for ${url}`);
  }

  let redirectTargetHits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/ok/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'qwen3:latest', details: { parameter_size: '8B' } },
          { name: 'codellama:7b', details: { parameter_size: '7B' } },
          { name: 'invalid slug' },
        ],
      }));
      return;
    }
    if (req.url === '/redirect-target/api/tags' || req.url === '/redirect-target') {
      redirectTargetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'leaked-model' }] }));
      return;
    }
    if (req.url === '/redirect/api/tags') {
      res.writeHead(302, { location: '/redirect-target/api/tags' });
      res.end();
      return;
    }
    if (req.url === '/error/api/tags') {
      res.writeHead(503);
      res.end('down');
      return;
    }
    if (req.url === '/empty/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/badshape/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ notModels: true }));
      return;
    }
    if (req.url === '/oversized/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 10) });
      res.end('{}');
      return;
    }
    if (req.url === '/slow/api/tags') {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'too-late' }] }));
      }, 400);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const ok = await ollamaModels(`${base}/ok/`, 2000);
  assert.equal(ok.note, undefined);
  assert.deepEqual(
    ok.models.map((entry) => ({ id: entry.id, label: entry.label, executor: entry.executor, origin: entry.origin })),
    [
      { id: 'qwen3:latest', label: 'qwen3 (8B)', executor: 'ollama', origin: 'cli' },
      { id: 'codellama:7b', label: 'codellama:7b', executor: 'ollama', origin: 'cli' },
    ],
  );

  const redirected = await ollamaModels(`${base}/redirect`, 2000);
  assert.deepEqual(redirected.models, []);
  assert.ok(redirected.note);
  assert.equal(redirectTargetHits, 0);

  for (const path of ['/error', '/empty', '/badshape', '/oversized']) {
    const res = await ollamaModels(`${base}${path}`, 2000);
    assert.deepEqual(res.models, [], `expected empty models for ${path}`);
    assert.ok(res.note, `expected note for ${path}`);
  }

  const timedOut = await ollamaModels(`${base}/slow`, 80);
  assert.deepEqual(timedOut.models, []);
  assert.ok(timedOut.note);
});

test('rescan uses monotonic generation so an older slower scan never overwrites a newer result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-catalog-race-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const [codexHome, claudeHome, antigravityHome, geminiHome] = ['codex', 'claude', 'agy', 'gemini'].map((name) => join(root, name));
  for (const home of [codexHome, claudeHome, antigravityHome, geminiHome]) mkdirSync(home);

  const startedFile = join(root, 'started');
  const releaseFile = join(root, 'release');
  const fastScript = join(root, 'fast.mjs');
  writeFileSync(fastScript, 'console.log("fresh-model\\tFresh Model");');

  let calls = 0;
  const service = new ModelCatalogService({
    codexHome,
    claudeHome,
    antigravityHome,
    geminiHome,
    ollamaBaseUrl: 'http://169.254.169.254',
    timeoutMs: 6000,
    antigravityCommand: () => {
      calls += 1;
      if (calls === 1) {
        return {
          command: process.execPath,
          args: [
            '-e',
            `import { existsSync, writeFileSync } from "node:fs";
             writeFileSync(${JSON.stringify(startedFile)}, "1");
             const deadline = Date.now() + 5000;
             while (!existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
               await new Promise((resolve) => setTimeout(resolve, 15));
             }
             console.log("stale-model\\tStale Model");`,
          ],
        };
      }
      return { command: process.execPath, args: [fastScript] };
    },
  });

  const scan1 = service.rescan();
  assert.equal(service.rescan(), scan1);
  await waitForFile(startedFile);

  const scan2 = service.rescan(true);
  const fresh = await scan2;
  assert.ok(fresh.models.some((entry) => entry.id === 'fresh-model'));
  assert.ok(!fresh.models.some((entry) => entry.id === 'stale-model'));

  writeFileSync(releaseFile, '1');
  const staleResult = await scan1;
  assert.ok(staleResult.models.some((entry) => entry.id === 'fresh-model'));
  assert.ok(!staleResult.models.some((entry) => entry.id === 'stale-model'));
  assert.ok(service.get().models.some((entry) => entry.id === 'fresh-model'));
  assert.ok(!service.get().models.some((entry) => entry.id === 'stale-model'));
});
