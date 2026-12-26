import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Executor, ScanCandidate } from '@land/protocol';
import { findFiles, pickOverrides, places, probeOllamaHttp } from './scanner.ts';

function withRoot(run: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'land-scan-'));
    try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };
}
const touch = (...parts: string[]) => {
  mkdirSync(join(...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(...parts), '');
};

describe('findFiles', () => {
  it('respects maxDepth', withRoot(async (root) => {
    touch(root, 'a', 'b', 'codex.exe');
    assert.deepEqual(await findFiles(root, ['codex.exe'], 2), [join(root, 'a', 'b', 'codex.exe')]);
    assert.deepEqual(await findFiles(root, ['codex.exe'], 1), []);
  }));

  it('matches names case-insensitively', withRoot(async (root) => {
    touch(root, 'CODEX.EXE');
    assert.deepEqual(await findFiles(root, ['codex.exe'], 0), [join(root, 'CODEX.EXE')]);
  }));

  it('does not look inside node_modules', withRoot(async (root) => {
    touch(root, 'node_modules', 'codex.exe');
    assert.deepEqual(await findFiles(root, ['codex.exe'], 2), []);
  }));

  it('stops at the limit', withRoot(async (root) => {
    for (let i = 0; i < 5; i++) touch(root, `folder${i}`, 'codex.exe');
    assert.equal((await findFiles(root, ['codex.exe'], 1, 2)).length, 2);
  }));

  it('ignores a missing root', async () => {
    assert.deepEqual(await findFiles(join(tmpdir(), 'land-scan-missing-' + Date.now()), ['codex.exe'], 3), []);
  });
});

describe('pickOverrides', () => {
  it('takes the first working candidate of each broken provider', () => {
    const candidates: ScanCandidate[] = [
      { executor: 'claude', path: '/claude1', source: 'PATH', works: true },
      { executor: 'codex', path: '/codex1', source: 'npm', works: false },
      { executor: 'antigravity', path: '/agy1', source: 'Antigravity', works: true },
      { executor: 'claude', path: '/claude2', source: 'npm', works: true },
      { executor: 'ollama', path: 'http://127.0.0.1:11434', source: 'Ollama HTTP', works: true },
    ];
    const broken: Executor[] = ['claude', 'codex', 'ollama'];
    assert.deepEqual(pickOverrides(candidates, broken), { claude: '/claude1' });
  });
});

describe('places', () => {
  it('looks in Codex Desktop and the PATH', () => {
    const env = { PATH: process.platform === 'win32' ? 'C:\\tools;relative' : '/tools:relative', LOCALAPPDATA: join(tmpdir(), 'local'), APPDATA: join(tmpdir(), 'roaming') };
    const list = places('codex', env, tmpdir());
    assert.ok(list.some((p) => p.source === 'PATH' && p.depth === 0));
    assert.ok(!list.some((p) => p.dir === 'relative'));
    if (process.platform === 'win32') assert.ok(list.some((p) => p.dir === join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') && p.depth > 0));
    // Generic program folders are not searched deeply: only the vendors' own ones.
    assert.ok(!list.some((p) => p.depth > 0 && /[\\/]Programs$|Program Files/i.test(p.dir)));
  });

  it('reads env.Path when env.PATH is absent and prefers env.PATH when both are set', () => {
    const firstDir = process.platform === 'win32' ? 'C:\\only-path-upper' : '/only-path-upper';
    const secondDir = process.platform === 'win32' ? 'C:\\only-path-mixed' : '/only-path-mixed';

    const fromMixed = places('claude', { Path: secondDir }, tmpdir());
    assert.ok(fromMixed.some((p) => p.source === 'PATH' && p.depth === 0 && p.dir === secondDir));

    const both = places('claude', { PATH: firstDir, Path: secondDir }, tmpdir());
    assert.ok(both.some((p) => p.source === 'PATH' && p.depth === 0 && p.dir === firstDir));
    assert.ok(!both.some((p) => p.source === 'PATH' && p.dir === secondDir));
  });

  it('strips surrounding double and single quotes from env vars before path.join', () => {
    if (process.platform === 'win32') {
      const env: NodeJS.ProcessEnv = {
        Path: ' "C:\\Quoted Bin" ; \'C:\\Single Quoted\' ; "" ; "relative\\dir" ; "C:\\Mismatch\'',
        LOCALAPPDATA: '  "C:\\Users\\tester\\AppData\\Local"  ',
        APPDATA: "'C:\\Users\\tester\\AppData\\Roaming'",
        ProgramFiles: '"C:\\Program Files"',
        VOLTA_HOME: '"C:\\Volta"',
        NVM_HOME: "'C:\\Nvm'",
        PNPM_HOME: ' "C:\\Pnpm" ',
      };
      const ollamaPlaces = places('ollama', env, 'C:\\Users\\tester');
      for (const entry of ollamaPlaces) {
        if (entry.dir.includes('Mismatch')) continue;
        assert.equal(entry.dir.includes('"'), false, `unexpected double quote in ${entry.dir}`);
        assert.equal(entry.dir.includes("'"), false, `unexpected single quote in ${entry.dir}`);
      }
      assert.ok(ollamaPlaces.some((p) => p.source === 'PATH' && p.dir === 'C:\\Quoted Bin'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'PATH' && p.dir === 'C:\\Single Quoted'));
      assert.ok(!ollamaPlaces.some((p) => p.source === 'PATH' && p.dir.includes('relative')));
      assert.ok(ollamaPlaces.some((p) => p.source === 'npm' && p.dir === 'C:\\Volta\\bin'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'npm' && p.dir === 'C:\\Pnpm'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'npm' && p.dir === 'C:\\Program Files\\nodejs'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'nvm' && p.dir === 'C:\\Nvm'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'Ollama' && p.dir === 'C:\\Users\\tester\\AppData\\Local\\Programs\\Ollama'));
      assert.ok(ollamaPlaces.some((p) => p.source === 'Ollama' && p.dir === 'C:\\Program Files\\Ollama'));
    } else {
      const env: NodeJS.ProcessEnv = {
        PATH: ' "/opt/quoted bin" : \'/opt/single quoted\' : "" : "relative/dir" ',
        VOLTA_HOME: '" /opt/volta "',
        NVM_DIR: "'/opt/nvm'",
        FNM_DIR: '"/opt/fnm"',
        ASDF_DATA_DIR: ' "/opt/asdf-data" ',
        XDG_DATA_HOME: "'/opt/xdg'",
        PNPM_HOME: '"/opt/pnpm"',
      };
      const list = places('claude', env, '/home/tester');
      for (const entry of list) {
        assert.equal(entry.dir.includes('"'), false, `unexpected double quote in ${entry.dir}`);
        assert.equal(entry.dir.includes("'"), false, `unexpected single quote in ${entry.dir}`);
      }
      assert.ok(list.some((p) => p.source === 'PATH' && p.dir === '/opt/quoted bin'));
      assert.ok(list.some((p) => p.source === 'PATH' && p.dir === '/opt/single quoted'));
      assert.ok(!list.some((p) => p.source === 'PATH' && p.dir.includes('relative')));
      assert.ok(list.some((p) => p.source === 'npm' && p.dir === join('/opt/asdf-data', 'shims')));
      assert.ok(list.some((p) => p.source === 'npm' && p.dir === join('/opt/xdg', 'pnpm')));
    }
  });

  it('includes ASDF_DATA_DIR shims (with quotes stripped) and default ~/.asdf/shims on POSIX', () => {
    const script = [
      "import { join } from 'node:path';",
      "Object.defineProperty(process, 'platform', { value: 'linux' });",
      "const { places } = await import('./apps/daemon/src/scanner.ts');",
      "const list = places('claude', { ASDF_DATA_DIR: ' \"/opt/asdf-data\" ', XDG_DATA_HOME: \"'/opt/xdg'\" }, '/home/tester');",
      "const emptyAsdf = places('claude', { ASDF_DATA_DIR: '\"   \"' }, '/home/tester');",
      "console.log(JSON.stringify({",
      "  hasCustom: list.some((p) => p.source === 'npm' && p.depth === 0 && p.dir === join('/opt/asdf-data', 'shims')),",
      "  hasDefault: list.some((p) => p.source === 'npm' && p.depth === 0 && p.dir === join('/home/tester', '.asdf', 'shims')),",
      "  hasXdgMise: list.some((p) => p.source === 'npm' && p.depth === 0 && p.dir === join('/opt/xdg', 'mise', 'shims')),",
      "  hasNoQuotes: list.every((p) => !p.dir.includes('\"') && !p.dir.includes(\"'\")),",
      "  emptyFallsBack: emptyAsdf.filter((p) => p.dir.includes('asdf')).map((p) => p.dir),",
      "  expectedDefault: join('/home/tester', '.asdf', 'shims'),",
      "}));",
    ].join('\n');
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module'], {
      input: script,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const parsed = JSON.parse(out.trim()) as {
      hasCustom: boolean;
      hasDefault: boolean;
      hasXdgMise: boolean;
      hasNoQuotes: boolean;
      emptyFallsBack: string[];
      expectedDefault: string;
    };
    assert.equal(parsed.hasCustom, true);
    assert.equal(parsed.hasDefault, true);
    assert.equal(parsed.hasXdgMise, true);
    assert.equal(parsed.hasNoQuotes, true);
    assert.deepEqual(parsed.emptyFallsBack, [parsed.expectedDefault]);
  });

  it('includes Windows Program Files\\Ollama candidate only for ollama', () => {
    const script = [
      "import { join } from 'node:path';",
      "Object.defineProperty(process, 'platform', { value: 'win32' });",
      "const { places } = await import('./apps/daemon/src/scanner.ts');",
      "const home = 'C:\\\\Users\\\\tester';",
      "const env = { LOCALAPPDATA: 'C:\\\\Users\\\\tester\\\\AppData\\\\Local', ProgramFiles: '\"C:\\\\Program Files\"' };",
      "const ollama = places('ollama', env, home);",
      "const ollamaNoPf = places('ollama', { LOCALAPPDATA: env.LOCALAPPDATA }, home);",
      "const codex = places('codex', env, home);",
      "console.log(JSON.stringify({",
      "  hasProgramFilesOllama: ollama.some((p) => p.source === 'Ollama' && p.depth === 2 && p.dir === join('C:\\\\Program Files', 'Ollama')),",
      "  hasLocalOllama: ollama.some((p) => p.source === 'Ollama' && p.depth === 2 && p.dir === join(env.LOCALAPPDATA, 'Programs', 'Ollama')),",
      "  noPfStillHasLocal: ollamaNoPf.some((p) => p.source === 'Ollama' && p.dir === join(env.LOCALAPPDATA, 'Programs', 'Ollama')),",
      "  noPfHasUndefined: ollamaNoPf.some((p) => p.dir.includes('undefined')),",
      "  codexHasOllama: codex.some((p) => /Ollama/i.test(p.dir)),",
      "}));",
    ].join('\n');
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module'], {
      input: script,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const parsed = JSON.parse(out.trim()) as {
      hasProgramFilesOllama: boolean;
      hasLocalOllama: boolean;
      noPfStillHasLocal: boolean;
      noPfHasUndefined: boolean;
      codexHasOllama: boolean;
    };
    assert.equal(parsed.hasProgramFilesOllama, true);
    assert.equal(parsed.hasLocalOllama, true);
    assert.equal(parsed.noPfStillHasLocal, true);
    assert.equal(parsed.noPfHasUndefined, false);
    assert.equal(parsed.codexHasOllama, false);
  });
});

describe('probeOllamaHttp', () => {
  it('rejects SSRF vectors without issuing fetch requests', async (t) => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called for blocked URLs');
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const blockedUrls = [
      'not-a-url',
      'file:///etc/passwd',
      'ftp://127.0.0.1:11434',
      'gopher://127.0.0.1:11434',
      'http://user:pass@127.0.0.1:11434',
      'http://127.0.0.1:11434?query=1',
      'http://127.0.0.1:11434#fragment',
      'http://169.254.169.254',
      'http://169.254.169.254/latest/meta-data/',
      'http://2852039166',
      'http://0xa9fea9fe',
      'http://metadata.google.internal',
      'http://metadata.azure.internal',
      'http://metadata.goog',
      'http://100.100.100.200',
      'http://[fd00:ec2::254]',
      'http://[::ffff:169.254.169.254]',
      'http://[::ffff:a9fe:a9fe]',
      'http://0.0.0.0:11434',
      'http://[::]:11434',
      'http://[fe80::1]:11434',
    ];

    for (const url of blockedUrls) {
      const candidate = await probeOllamaHttp(500, url);
      assert.equal(candidate, undefined, `expected undefined for ${url}`);
    }
    assert.equal(fetchCalls, 0);
  });

  it('accepts valid local responses and rejects redirects, oversized bodies, chunked overflows, bad JSON, and HTTP errors', async (t) => {
    let redirectHits = 0;
    let chunkedBytesSent = 0;
    const server = createServer((req, res) => {
      if (req.url === '/ok/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      if (req.url === '/redirect-target/api/tags' || req.url === '/redirect-target') {
        redirectHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      if (req.url === '/redirect/api/tags') {
        res.writeHead(302, { location: '/redirect-target/api/tags' });
        res.end();
        return;
      }
      if (req.url === '/oversized/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 1) });
        res.end('{}');
        return;
      }
      if (req.url === '/chunked-overflow/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 0x62);
        let sent = 0;
        const push = () => {
          while (sent < 33 && !res.destroyed) {
            sent += 1;
            chunkedBytesSent += chunk.byteLength;
            if (!res.write(chunk)) {
              res.once('drain', push);
              return;
            }
          }
          if (!res.destroyed) res.end();
        };
        push();
        return;
      }
      if (req.url === '/bad-json/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not json');
        return;
      }
      if (req.url === '/bad-shape/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: 'nope' }));
        return;
      }
      res.writeHead(500);
      res.end('err');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const ok = await probeOllamaHttp(2_000, `${base}/ok`);
    assert.deepEqual(ok, {
      executor: 'ollama',
      path: `${base}/ok`,
      source: 'Ollama HTTP',
      works: true,
    });

    assert.equal(await probeOllamaHttp(2_000, `${base}/redirect`), undefined);
    assert.equal(redirectHits, 0);
    assert.equal(await probeOllamaHttp(2_000, `${base}/oversized`), undefined);
    assert.equal(await probeOllamaHttp(2_000, `${base}/chunked-overflow`), undefined);
    assert.ok(chunkedBytesSent > 2 * 1024 * 1024, `expected >2 MiB sent, got ${chunkedBytesSent}`);
    assert.equal(await probeOllamaHttp(2_000, `${base}/bad-json`), undefined);
    assert.equal(await probeOllamaHttp(2_000, `${base}/bad-shape`), undefined);
    assert.equal(await probeOllamaHttp(2_000, `${base}/missing`), undefined);
  });
});
